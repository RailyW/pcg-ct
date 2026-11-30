import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { CapsuleController, DEFAULT_JUMP_HEIGHT, markerFeetPosition } from '../src/app/walker';
import {
  DEFAULT_UNITS,
  LAYOUT_VERSION,
  VoxelGrid,
  createDioramaParams,
  createRng,
  encodeVoxels,
} from '../src/core';
import type { Connector, DioramaLayout, GridPoint, MissionEdge, Zone } from '../src/core';
import {
  createConnectionTemplates,
  createPort,
  generateDiorama,
  instantiatePlacedConnection,
  placeTemplate,
} from '../src/generation';
import { verticalEndpoints } from '../src/meshing';
import { buildPreviewScene } from '../src/app/preview-scene';
import { CollisionWorld } from '../src/app/collision-world';

const worldCache = new WeakMap<DioramaLayout, Partial<Record<'open' | 'closed', CollisionWorld>>>();

/** Closed door groups by default, optionally opened to test connector traversal. */
function buildWorld(layout: DioramaLayout, openDoors = true): CollisionWorld {
  const key = openDoors ? 'open' : 'closed';
  const cached = worldCache.get(layout)?.[key];
  if (cached !== undefined) return cached;
  const scene = buildPreviewScene(layout);
  const world = new CollisionWorld(layout, scene.bundle, scene.doors, scene.wallCells);
  if (openDoors) {
    for (const lock of layout.locks) world.setLockOpen(lock.id, true);
    for (const connector of layout.connectors) {
      if (connector.shortcut !== undefined) world.setShortcutOpen(connector.id, true);
    }
  }
  const states = worldCache.get(layout) ?? {};
  states[key] = world;
  worldCache.set(layout, states);
  return world;
}

function settle(controller: CapsuleController, frames = 120): void {
  for (let index = 0; index < frames; index += 1) {
    controller.update(1 / 60, { direction: new Vector3(), jump: false });
  }
}

function spawnOnSurface(controller: CapsuleController, cell: GridPoint, layout: DioramaLayout): void {
  const feet = markerFeetPosition({ x: cell.x, y: cell.y + 1, z: cell.z }, layout);
  feet.y = controller.surfaceHeight(feet.x, feet.z, feet.y) ?? feet.y;
  controller.spawn(feet);
  settle(controller, 30);
}

function followPath(controller: CapsuleController, layout: DioramaLayout, cells: GridPoint[], label = ''): void {
  spawnOnSurface(controller, cells[0] as GridPoint, layout);
  for (const cell of cells.slice(1)) {
    const target = markerFeetPosition({ x: cell.x, y: cell.y + 1, z: cell.z }, layout);
    let reached = false;
    for (let frame = 0; frame < 180; frame += 1) {
      const feet = controller.feet;
      const direction = target.clone().sub(feet);
      direction.y = 0;
      if (direction.length() < 0.11) {
        reached = true;
        break;
      }
      controller.update(1 / 60, { direction: direction.normalize(), jump: false });
      expect(controller.respawns).toBe(0);
    }
    expect(reached, `${label} capsule could not reach ${JSON.stringify(cell)} from ${JSON.stringify(controller.feet)}`).toBe(true);
  }
  settle(controller);
  expect(controller.grounded, `${label} did not finish grounded at ${JSON.stringify(controller.feet)} climbing=${controller.climbing}`).toBe(true);
}

function traverseDrop(layout: DioramaLayout, connector: Connector): void {
  const half = connector.cells.length / 2;
  const source = connector.cells[0] as GridPoint;
  const target = connector.cells[half] as GridPoint;
  const controller = new CapsuleController(layout, buildWorld(layout, true));
  spawnOnSurface(controller, { ...source, y: source.y - 1 }, layout);
  const targetFeet = markerFeetPosition(target, layout);
  const sourceFeet = markerFeetPosition(source, layout);
  const highZone = layout.zones.find((zone) =>
    (zone.id === connector.from || zone.id === connector.to) && zone.floorY === source.y) as Zone;
  const outward = source.x < highZone.aabb.min.x ? new Vector3(-1, 0, 0)
    : source.x >= highZone.aabb.max.x ? new Vector3(1, 0, 0)
      : source.z < highZone.aabb.min.z ? new Vector3(0, 0, -1)
        : new Vector3(0, 0, 1);
  let reached = false;
  for (let frame = 0; frame < 900; frame += 1) {
    const leaving = controller.feet.y > sourceFeet.y - 0.25;
    const direction = leaving
      ? outward.clone()
      : targetFeet.clone().sub(controller.feet);
    direction.y = 0;
    if (
      controller.grounded &&
      Math.abs(controller.feet.y - targetFeet.y) < 0.08 &&
      direction.length() < 0.15
    ) {
      reached = true;
      break;
    }
    controller.update(1 / 60, { direction: direction.normalize(), jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned during a drop`).toBe(0);
  }
  expect(reached, `${layout.seed} ${connector.id} did not complete its drop at ${JSON.stringify(controller.feet)}`).toBe(true);
  controller.dispose();
}

function verticalZoneEndpoint(
  layout: DioramaLayout,
  connector: Connector,
  endpoint: GridPoint,
): { support: GridPoint; zone: Zone } {
  for (const zoneId of [connector.from, connector.to]) {
    const zone = layout.zones.find((candidate) => candidate.id === zoneId) as Zone;
    if (zone.floorY !== endpoint.y) continue;
    const direct = { x: endpoint.x, y: endpoint.y - 1, z: endpoint.z };
    if (
      direct.x >= zone.aabb.min.x && direct.x < zone.aabb.max.x &&
      direct.z >= zone.aabb.min.z && direct.z < zone.aabb.max.z
    ) return { support: direct, zone };
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const support = { x: endpoint.x + dx, y: endpoint.y - 1, z: endpoint.z + dz };
      if (
        support.x >= zone.aabb.min.x && support.x < zone.aabb.max.x &&
        support.z >= zone.aabb.min.z && support.z < zone.aabb.max.z
      ) return { support, zone };
    }
  }
  throw new Error(`${connector.id} has no Zone beside ${JSON.stringify(endpoint)}.`);
}

type TemplateWalkKind = 'bridge' | 'straightStair' | 'sideLadder' | 'stackLadder' | 'dropLedge' | 'stackDrop';

function templateWalkKind(layout: DioramaLayout, parts: readonly Connector[]): TemplateWalkKind {
  const from = layout.zones.find((zone) => zone.id === parts[0]?.from) as Zone;
  const to = layout.zones.find((zone) => zone.id === parts[0]?.to) as Zone;
  const stacked = from.aabb.min.x === to.aabb.min.x && from.aabb.min.z === to.aabb.min.z;
  if (parts.some((part) => part.kind === 'drop')) return stacked ? 'stackDrop' : 'dropLedge';
  if (parts.some((part) => part.kind === 'ladder' || part.kind === 'shaft')) {
    return stacked ? 'stackLadder' : 'sideLadder';
  }
  if (parts.some((part) => part.kind === 'ramp' || part.kind === 'stair')) return 'straightStair';
  return 'bridge';
}

function approachZoneEndpoint(
  layout: DioramaLayout,
  connector: Connector,
  endpoint: GridPoint,
): { support: GridPoint; zone: Zone } {
  for (const zoneId of [connector.from, connector.to]) {
    const zone = layout.zones.find((candidate) => candidate.id === zoneId) as Zone;
    for (const part of layout.connectors.filter((candidate) => candidate.edgeId === connector.edgeId)) {
      if (part.kind !== 'bridge' && part.kind !== 'ramp' && part.kind !== 'stair') continue;
      for (const support of part.cells) {
        if (support.y + 1 !== endpoint.y) continue;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const x = support.x + dx;
          const z = support.z + dz;
          if (x >= zone.aabb.min.x && x < zone.aabb.max.x &&
            z >= zone.aabb.min.z && z < zone.aabb.max.z) return { support, zone };
        }
      }
    }
  }
  throw new Error(`${connector.id} has no approach from a Zone beside ${JSON.stringify(endpoint)}.`);
}

function horizontalDistance(left: Vector3, right: Vector3): number {
  return Math.hypot(left.x - right.x, left.z - right.z);
}

function createStepLayout(
  seed: string,
  riseLayers = 2,
  overhead = false,
  sealedWall = false,
  withShaftExit = false,
): DioramaLayout {
  const params = createDioramaParams();
  const dims = { x: params.width, y: params.heightLayers, z: params.depth };
  const grid = new VoxelGrid(dims);
  for (let z = 1; z < 10; z += 1) {
    for (let x = 1; x < 10; x += 1) grid.set({ x, y: 0, z }, 'base');
  }
  const zones: Zone[] = [];
  const addGroundZone = (id: string, minX: number, maxX: number, floorY: number, tier: number): void => {
    const min = { x: minX, y: 1, z: 3 };
    const max = { x: maxX, y: floorY, z: 7 };
    for (let z = min.z; z < max.z; z += 1) {
      for (let x = min.x; x < max.x; x += 1) {
        for (let y = min.y; y < floorY - 1; y += 1) grid.set({ x, y, z }, 'cliff');
        grid.set({ x, y: floorY - 1, z }, 'platform');
      }
    }
    zones.push({ id, role: 'normal', stage: 0, tier, support: 'ground', enclosure: 'none', aabb: { min, max }, floorY });
  };
  addGroundZone('zone_low', 2, 5, 2, 0);
  addGroundZone('zone_high', 5, 8, 2 + riseLayers, 1);
  if (overhead) {
    grid.set({ x: 3, y: 6, z: 4 }, 'platform');
    zones.push({
      id: 'zone_overhead',
      role: 'normal',
      stage: 1,
      tier: 2,
      support: 'overhang', enclosure: 'none',
      aabb: { min: { x: 3, y: 6, z: 4 }, max: { x: 4, y: 7, z: 5 } },
      floorY: 7,
    });
  }
  if (sealedWall) {
    for (let y = 1; y <= 4; y += 1) {
      for (let z = 3; z < 7; z += 1) grid.set({ x: 5, y, z }, 'wall');
    }
  }
  const connectors: Connector[] = [];
  if (withShaftExit) {
    // Carve a two-cell shaft in the cliff between the zones. Its top cell sits
    // one layer below the upper floor, so the landing is a step above the shaft.
    for (const y of [2, 3]) grid.set({ x: 5, y, z: 4 }, 'empty');
    connectors.push({
      id: 'connector_shaft_step_exit',
      edgeId: 'connector_shaft_step_exit',
      kind: 'shaft',
      from: 'zone_low',
      to: 'zone_high',
      cells: [{ x: 5, y: 2, z: 4 }, { x: 5, y: 3, z: 4 }],
      dir: 'up',
      traversal: 'both',
      covered: false,
      endpoints: {
        lower: { x: 4, y: 2, z: 4 },
        upper: { x: 6, y: 2 + riseLayers, z: 4 },
      },
    });
  }
  const missionNodes = zones.map((zone) => ({
    id: zone.id,
    role: zone.role,
    progress: zone.stage,
    tier: zone.tier,
  }));
  const zoneStages = Object.fromEntries(zones.map((zone) => [zone.id, zone.stage]));
  return {
    version: LAYOUT_VERSION,
    seed,
    params,
    units: { ...DEFAULT_UNITS },
    dims,
    voxels: encodeVoxels(grid),
    zones,
    connectors,
    locks: [],
    markers: [{ id: 'marker_entrance', kind: 'entrance', position: { x: 3, y: 2, z: 4 } }],
    agent: {
      height: 1.8,
      radius: 0.3,
      stepHeight: 0.5,
      jumpLayers: 2,
      maxDropLayers: 8,
      jumpHeight: 1.25,
      moveSpeed: 4.5,
      gravity: 30,
    },
    mission: { nodes: missionNodes, edges: [] },
    validation: {
      reachable: true,
      deadZones: [],
      progression: {
        cellStages: [],
        keyOrder: [],
        criticalPath: [],
        zoneStages,
        metrics: { cyclomaticNumber: 0, verticalOverlap: 0, shortcutGain: 0, criticalPathRatio: 0 },
      },
      degradations: [],
      issues: [],
    },
  };
}

function createStairProfileLayout(delta: number, covered: boolean): DioramaLayout {
  const base = createStepLayout(`walker-stair-profile-${delta}-${covered}`);
  const makeZone = (id: string, minX: number, floorY: number): Zone => ({
    id,
    tier: Math.round((floorY - 1) / 2),
    role: 'normal',
    stage: 0,
    support: 'overhang',
    enclosure: 'none',
    floorY,
    aabb: {
      min: { x: minX, y: floorY - 1, z: 0 },
      max: { x: minX + 6, y: floorY, z: 6 },
    },
  });
  const from = makeZone('zone_low', 0, 5);
  const to = makeZone('zone_high', 9, 5 + delta);
  const edge: MissionEdge = { id: `edge_stair_${delta}`, from: from.id, to: to.id, kind: 'open' };
  const template = createConnectionTemplates(base.agent, base.units)
    .find((candidate) => candidate.id === 'straightStair');
  if (template === undefined) throw new Error('Missing straightStair template.');
  const placed = placeTemplate(template, {
    edge,
    from,
    to,
    fromPort: createPort(from, 'east', 0, 2),
    toPort: createPort(to, 'west', 0, 2),
    relation: 'adjacent',
    deltaLayers: delta,
    direction: 'east',
    connectorWidth: 2,
    covered,
    agent: base.agent,
    units: base.units,
    dims: base.dims,
    rng: createRng(`walker-stair-${delta}`),
  });
  const grid = new VoxelGrid(base.dims);
  for (const zone of [from, to]) {
    for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
      for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
        grid.set({ x, y: zone.floorY - 1, z }, 'platform');
      }
    }
  }
  const connectors = instantiatePlacedConnection(placed, grid);
  return {
    ...base,
    seed: `walker-stair-profile-${delta}-${covered}`,
    voxels: encodeVoxels(grid),
    zones: [from, to],
    connectors,
    markers: [{ id: 'marker_entrance', kind: 'entrance', position: { x: 1, y: from.floorY, z: 1 } }],
    mission: {
      nodes: [from, to].map((zone) => ({ id: zone.id, role: zone.role, progress: zone.stage, tier: zone.tier })),
      edges: [edge],
    },
  };
}

function climbBothWays(
  layout: DioramaLayout,
  connector: Connector,
  lowerOverride?: { support: GridPoint; zone: Zone },
  verifyReentry = true,
  upperOverride?: { support: GridPoint; zone: Zone },
): void {
  const endpoints = verticalEndpoints(connector);
  if (endpoints === undefined) throw new Error(`${connector.id} has no vertical endpoints.`);
  const lower = lowerOverride ?? verticalZoneEndpoint(layout, connector, endpoints.lower);
  const upper = upperOverride ?? verticalZoneEndpoint(layout, connector, endpoints.upper);
  const lowerCell = connector.cells.reduce((lowest, cell) => cell.y < lowest.y ? cell : lowest, connector.cells[0] as GridPoint);
  const upperCell = connector.cells.reduce((highest, cell) => cell.y > highest.y ? cell : highest, connector.cells[0] as GridPoint);
  const controller = new CapsuleController(layout, buildWorld(layout, true));
  spawnOnSurface(controller, lower.support, layout);
  const lowerTarget = markerFeetPosition(lowerCell, layout);
  const forward = lowerTarget.clone().sub(controller.feet);
  forward.y = 0;
  forward.normalize();
  let reachedUpper = false;
  for (let frame = 0; frame < 900; frame += 1) {
    if (
      !controller.climbing && controller.grounded &&
      Math.abs(controller.feet.y - endpoints.upper.y * layout.units.layerHeight) < 0.08 &&
      horizontalDistance(controller.feet, markerFeetPosition(endpoints.upper, layout)) < 0.65
    ) {
      reachedUpper = true;
      break;
    }
    const direction = controller.climbing ? forward : lowerTarget.clone().sub(controller.feet);
    direction.y = 0;
    if (direction.lengthSq() > 1e-10) direction.normalize();
    controller.update(1 / 60, { direction, jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned while climbing up`).toBe(0);
  }
  expect(
    reachedUpper,
    `${layout.seed} ${connector.id} could not climb to ${JSON.stringify(upper.zone.id)}; ` +
      `feet=${JSON.stringify(controller.feet)} climbing=${controller.climbing} grounded=${controller.grounded}`,
  ).toBe(true);

  const upperTarget = markerFeetPosition(upperCell, layout);
  // Step onto the ladder's top cell; S only means "down" from there.
  for (let frame = 0; frame < 180; frame += 1) {
    const toCell = upperTarget.clone().sub(controller.feet);
    toCell.y = 0;
    if (toCell.length() < 0.15) break;
    controller.update(1 / 60, { direction: toCell.normalize(), jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned stepping onto the ladder`).toBe(0);
  }
  const backward = upperTarget.clone().sub(controller.feet);
  backward.y = 0;
  if (backward.lengthSq() > 1e-10) backward.normalize().negate();
  else backward.copy(forward).negate();
  let reachedLower = false;
  let descentCaptured = false;
  const lowerExitTarget = markerFeetPosition(endpoints.lower, layout);
  for (let frame = 0; frame < 900; frame += 1) {
    if (
      !controller.climbing && controller.grounded &&
      Math.abs(controller.feet.y - endpoints.lower.y * layout.units.layerHeight) < 0.08 &&
      horizontalDistance(controller.feet, markerFeetPosition(endpoints.lower, layout)) < 0.65
    ) {
      reachedLower = true;
      break;
    }
    if (controller.climbing) descentCaptured = true;
    const direction = descentCaptured && !controller.climbing
      ? lowerExitTarget.clone().sub(controller.feet)
      : backward;
    direction.y = 0;
    if (direction.lengthSq() > 1e-10) direction.normalize();
    controller.update(1 / 60, { direction, jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned while climbing down`).toBe(0);
  }
  expect(
    reachedLower,
    `${layout.seed} ${connector.id} could not descend to ${JSON.stringify(lower.zone.id)}; ` +
      `feet=${JSON.stringify(controller.feet)} climbing=${controller.climbing} grounded=${controller.grounded}`,
  ).toBe(true);

  if (!verifyReentry) {
    controller.dispose();
    return;
  }
  spawnOnSurface(controller, lower.support, layout);
  let climbingAgain = false;
  for (let frame = 0; frame < 180; frame += 1) {
    controller.update(1 / 60, { direction: forward, jump: false });
    if (controller.climbing && controller.feet.y > lower.zone.floorY * layout.units.layerHeight + 0.3) {
      climbingAgain = true;
      break;
    }
  }
  expect(
    climbingAgain,
    `${layout.seed} ${connector.id} could not re-enter its ladder; ` +
      `feet=${JSON.stringify(controller.feet)} forward=${JSON.stringify(forward)}`,
  ).toBe(true);
  const beforeDetach = controller.feet;
  for (let frame = 0; frame < 12; frame += 1) {
    controller.update(1 / 60, { direction: new Vector3(), jump: frame === 0 });
  }
  const detachDisplacement = controller.feet.clone().sub(beforeDetach);
  expect(controller.climbing).toBe(false);
  expect(detachDisplacement.dot(forward)).toBeLessThan(-0.1);
  for (let frame = 0; frame < 30; frame += 1) {
    controller.update(1 / 60, { direction: forward, jump: true });
    expect(controller.climbing, `${layout.seed} ${connector.id} re-captured a ladder during a held jump`).toBe(false);
  }
  controller.dispose();
}

describe('capsule roaming on exported collision data', () => {
  it('lands at the entrance without tunnelling or falling', () => {
    const { layout } = generateDiorama('garden-001');
    const controller = new CapsuleController(layout, buildWorld(layout, true));
    const entrance = layout.markers.find((marker) => marker.kind === 'entrance');
    if (entrance === undefined) throw new Error('Missing entrance.');
    const feet = markerFeetPosition(entrance.position, layout);
    feet.y = controller.surfaceHeight(feet.x, feet.z, feet.y) ?? feet.y;
    controller.spawn(feet);
    settle(controller);
    expect(controller.grounded).toBe(true);
    expect(controller.respawns).toBe(0);
    expect(controller.feet.y).toBeCloseTo(feet.y, 2);
    controller.dispose();
  }, 30_000);

  it('walks both ways along stairs and bridges', () => {
    let layout: DioramaLayout | undefined;
    for (let index = 0; index < 20; index += 1) {
      const candidate = generateDiorama(`walker-connectors-${index}`, { connectorWidth: 1 }).layout;
      const kinds = new Set(candidate.connectors.map((connector) => connector.kind));
      if (kinds.has('stair') && (kinds.has('bridge') || kinds.has('ramp'))) {
        layout = candidate;
        break;
      }
    }
    if (layout === undefined) throw new Error('No seed with both stairs and a flat connector.');
    let tested = 0;
    const verticalEdges = new Set(layout.connectors
      .filter((connector) => connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop')
      .map((connector) => connector.edgeId));
    for (const connector of layout.connectors) {
      if (connector.kind !== 'stair' && connector.kind !== 'bridge' && connector.kind !== 'ramp') continue;
      // Horizontal landing parts of a vertical template are disjoint platforms,
      // not a path between their mission-edge Zones. Vertical tests traverse them
      // together with their ladder/drop; only pure horizontal edges form a path.
      if (verticalEdges.has(connector.edgeId)) continue;
      const controller = new CapsuleController(layout, buildWorld(layout, true));
      followPath(controller, layout, connector.cells, `${layout.seed} ${connector.id} forward`);
      followPath(controller, layout, [...connector.cells].reverse(), `${layout.seed} ${connector.id} reverse`);
      controller.dispose();
      tested += 1;
    }
    console.log(`WALKER_CONNECTORS ${JSON.stringify({ seed: layout.seed, tested })}`);
    expect(tested).toBeGreaterThanOrEqual(2);
  }, 30000);

  it.each([1, 2, 3])('walks the declared stair profile both ways for delta %i', (delta) => {
    for (const covered of [false, true]) {
      const layout = createStairProfileLayout(delta, covered);
      const stairs = layout.connectors.filter((connector) => connector.profile !== undefined);
      expect(stairs).toHaveLength(1);
      for (const stair of stairs) {
        const laneLength = stair.cells.length / 2;
        for (let lane = 0; lane < 2; lane += 1) {
          const cells = stair.cells.slice(lane * laneLength, (lane + 1) * laneLength);
          const controller = new CapsuleController(layout, buildWorld(layout, true));
          const label = `${layout.seed} lane ${lane}`;
          followPath(controller, layout, cells, `${label} forward`);
          followPath(controller, layout, [...cells].reverse(), `${label} reverse`);
          controller.dispose();
        }
      }
    }
  }, 30000);

  it('walks every connector on five fixed seeds and covers every template', () => {
    const required: TemplateWalkKind[] = [
      'bridge',
      'straightStair',
      'sideLadder',
      'stackLadder',
      'dropLedge',
      'stackDrop',
    ];
    const covered = new Set<TemplateWalkKind>();
    let tested = 0;
    for (let seedIndex = 0; seedIndex < 5; seedIndex += 1) {
      const { layout } = generateDiorama(`exp-${seedIndex}`);
      const groups = new Map<string, Connector[]>();
      for (const connector of layout.connectors) {
        const parts = groups.get(connector.edgeId) ?? [];
        parts.push(connector);
        groups.set(connector.edgeId, parts);
      }
      for (const parts of groups.values()) {
        const kind = templateWalkKind(layout, parts);
        covered.add(kind);
        tested += 1;
        for (const drop of parts.filter((part) => part.kind === 'drop')) traverseDrop(layout, drop);
        for (const vertical of parts.filter((part) => part.kind === 'ladder' || part.kind === 'shaft')) {
          const endpoints = verticalEndpoints(vertical);
          const lower = kind === 'sideLadder' && endpoints !== undefined
            ? approachZoneEndpoint(layout, vertical, endpoints.lower)
            : undefined;
          const upper = kind === 'sideLadder' && endpoints !== undefined
            ? approachZoneEndpoint(layout, vertical, endpoints.upper)
            : undefined;
          climbBothWays(layout, vertical, lower, false, upper);
        }
        for (const horizontal of parts.filter((part) =>
          part.kind === 'bridge' || part.kind === 'ramp' || part.kind === 'stair')) {
          const laneLength = horizontal.cells.length / layout.params.connectorWidth;
          expect(Number.isInteger(laneLength), `${layout.seed} ${horizontal.id} lane count`).toBe(true);
          for (let lane = 0; lane < layout.params.connectorWidth; lane += 1) {
            const cells = horizontal.cells.slice(lane * laneLength, (lane + 1) * laneLength);
            const controller = new CapsuleController(layout, buildWorld(layout, true));
            followPath(controller, layout, cells, `${layout.seed} ${horizontal.id} lane ${lane} forward`);
            followPath(controller, layout, [...cells].reverse(), `${layout.seed} ${horizontal.id} lane ${lane} reverse`);
            controller.dispose();
          }
        }
      }
    }
    expect(tested).toBeGreaterThan(0);
    expect([...covered].sort(), 'five-seed template coverage').toEqual([...required].sort());
  }, 120000);

  it('walks a 1m stair continuously in both directions with jump assist', () => {
    const layout = createStepLayout('walker-continuous-stair', 2);
    const controller = new CapsuleController(layout, buildWorld(layout, true));
    const walk = (start: GridPoint, target: Vector3): void => {
      spawnOnSurface(controller, start, layout);
      let jumpCooldown = 0;
      let groundedAtTarget = false;
      for (let frame = 0; frame < 900; frame += 1) {
        const delta = 1 / 120;
        const directionToTarget = target.clone().sub(controller.feet);
        directionToTarget.y = 0;
        if (directionToTarget.length() < 0.16) {
          for (let settleFrame = 0; settleFrame < 60; settleFrame += 1) {
            controller.update(delta, { direction: new Vector3(), jump: false });
          }
          groundedAtTarget = controller.grounded &&
            Math.abs(controller.feet.y - target.y) < 0.2;
          break;
        }
        jumpCooldown = Math.max(0, jumpCooldown - delta);
        const jump = target.y > controller.feet.y + 0.25 &&
          directionToTarget.length() < 2.4 &&
          controller.grounded &&
          jumpCooldown <= 0;
        if (jump) jumpCooldown = 0.4;
        const previous = controller.feet;
        controller.update(delta, { direction: directionToTarget.normalize(), jump });
        const displacement = controller.feet.distanceTo(previous);
        expect(
          displacement,
          `${layout.seed} substep teleport: ${displacement}m`,
        ).toBeLessThanOrEqual(layout.agent.moveSpeed * delta + 0.05);
        expect(controller.respawns, `${layout.seed} respawned on the stair`).toBe(0);
      }
      expect(
        groundedAtTarget,
        `${layout.seed} stopped at ${JSON.stringify(controller.feet)}`,
      ).toBe(true);
    };

    walk({ x: 3, y: 1, z: 4 }, markerFeetPosition({ x: 6, y: 4, z: 5 }, layout));
    walk({ x: 6, y: 3, z: 4 }, markerFeetPosition({ x: 3, y: 2, z: 5 }, layout));
    controller.dispose();
  }, 30000);

  it('mantles out of a shaft whose landing is one layer above its top cell', () => {
    // Regression: the exit cell is the empty cell above the neighbouring
    // platform, not a cell at the shaft top's own level (which is solid there).
    const layout = createStepLayout('walker-shaft-step-exit', 2, false, false, true);
    const controller = new CapsuleController(layout, buildWorld(layout, true));
    spawnOnSurface(controller, { x: 4, y: 1, z: 4 }, layout);
    const shaft = markerFeetPosition({ x: 5, y: 2, z: 4 }, layout);
    let exited = false;
    for (let frame = 0; frame < 900; frame += 1) {
      const direction = shaft.clone().sub(controller.feet);
      direction.y = 0;
      if (direction.lengthSq() < 0.01) direction.set(1, 0, 0);
      controller.update(1 / 60, { direction: direction.normalize(), jump: false });
      expect(controller.respawns, `${layout.seed} respawned in the shaft`).toBe(0);
      if (!controller.climbing && controller.grounded && controller.feet.y > 1.9) {
        exited = true;
        break;
      }
    }
    expect(
      exited,
      `${layout.seed} never left the shaft; feet=${JSON.stringify(controller.feet)} climbing=${controller.climbing}`,
    ).toBe(true);
    expect(controller.feet.x).toBeGreaterThan(5.4);
    expect(controller.feet.y).toBeCloseTo(2, 1);
    controller.dispose();
  }, 30000);

  it('applies coyote time and jump buffering for 0.1 seconds', () => {
    const coyoteLayout = createStepLayout('walker-coyote-time');
    const coyoteController = new CapsuleController(coyoteLayout, buildWorld(coyoteLayout, true));
    spawnOnSurface(coyoteController, { x: 3, y: 1, z: 6 }, coyoteLayout);
    let airborne = false;
    for (let frame = 0; frame < 600 && !airborne; frame += 1) {
      coyoteController.update(1 / 60, { direction: new Vector3(0, 0, 1), jump: false });
      airborne = !coyoteController.grounded && coyoteController.feet.y < 0.49;
    }
    expect(airborne).toBe(true);
    const airborneHeight = coyoteController.feet.y;
    let coyoteMaximum = airborneHeight;
    for (let frame = 0; frame < 20; frame += 1) {
      coyoteController.update(1 / 60, { direction: new Vector3(), jump: frame === 0 });
      coyoteMaximum = Math.max(coyoteMaximum, coyoteController.feet.y);
    }
    expect(coyoteMaximum - airborneHeight).toBeGreaterThan(0.5);
    coyoteController.dispose();

    const bufferLayout = createStepLayout('walker-jump-buffer');
    const bufferController = new CapsuleController(bufferLayout, buildWorld(bufferLayout, true));
    const entrance = bufferLayout.markers[0];
    if (entrance === undefined) throw new Error('Missing entrance.');
    const feet = markerFeetPosition(entrance.position, bufferLayout);
    feet.y += 0.1;
    bufferController.spawn(feet);
    let bufferMaximum = feet.y;
    for (let frame = 0; frame < 90; frame += 1) {
      bufferController.update(1 / 60, { direction: new Vector3(), jump: frame === 0 });
      bufferMaximum = Math.max(bufferMaximum, bufferController.feet.y);
    }
    expect(bufferMaximum - 1).toBeCloseTo(DEFAULT_JUMP_HEIGHT, 1);
    expect(bufferController.grounded).toBe(true);
    bufferController.dispose();
  });

  it('does not pass through a sealed wall taller than the step limit', () => {
    const layout = createStepLayout('walker-wall', 0, false, true);
    const controller = new CapsuleController(layout, buildWorld(layout, false));
    spawnOnSurface(controller, { x: 3, y: 1, z: 4 }, layout);
    const start = controller.feet;
    const direction = new Vector3(1, 0, 0);
    for (let frame = 0; frame < 120; frame += 1) {
      controller.update(1 / 60, { direction, jump: false });
    }
    const displacement = controller.feet.clone().sub(start).dot(direction);
    expect(controller.feet.x).toBeLessThan(5);
    expect(displacement).toBeLessThan(1.6);
    expect(controller.respawns).toBe(0);
    controller.dispose();
  });

  it('climbs ladders and shafts both ways with W and S in at least three seeds', () => {
    const cases: { layout: DioramaLayout; connector: Connector }[] = [];
    const kinds = new Set<Connector['kind']>();
    for (let index = 0; index < 40 && (cases.length < 3 || kinds.size < 2); index += 1) {
      const { layout } = generateDiorama(`walker-climb-${index}`);
      const vertical = layout.connectors.filter((connector) => {
        if (connector.kind !== 'ladder' && connector.kind !== 'shaft') return false;
        const endpoints = verticalEndpoints(connector);
        if (endpoints === undefined) return false;
        // A ladder on the outer wall has no lower landing; walking off it would
        // drop into the void, so it cannot be descended in place.
        const edge = (point: GridPoint): boolean =>
          point.x === 0 || point.z === 0 ||
          point.x >= layout.dims.x - 1 || point.z >= layout.dims.z - 1;
        return !edge(endpoints.lower) && !edge(endpoints.upper);
      });
      const connector = vertical.find((candidate) => !kinds.has(candidate.kind)) ?? vertical[0];
      if (connector === undefined) continue;
      cases.push({ layout, connector });
      kinds.add(connector.kind);
    }
    expect(cases.length).toBeGreaterThanOrEqual(3);
    expect(kinds).toEqual(new Set(['ladder', 'shaft']));
    for (const testCase of cases) {
      const endpoints = verticalEndpoints(testCase.connector);
      const lower = templateWalkKind(testCase.layout, [testCase.connector]) === 'sideLadder' && endpoints !== undefined
        ? approachZoneEndpoint(testCase.layout, testCase.connector, endpoints.lower)
        : undefined;
      const upper = templateWalkKind(testCase.layout, [testCase.connector]) === 'sideLadder' && endpoints !== undefined
        ? approachZoneEndpoint(testCase.layout, testCase.connector, endpoints.upper)
        : undefined;
      climbBothWays(testCase.layout, testCase.connector, lower, true, upper);
    }
    console.log(`WALKER_CLIMB ${JSON.stringify({
      seeds: cases.map((testCase) => testCase.layout.seed),
      kinds: [...kinds],
    })}`);
  }, 120000);

  it('stays grounded against a 1m wall and can jump while holding W', () => {
    const layout = createStepLayout('walker-wall-jump');
    const controller = new CapsuleController(layout, buildWorld(layout, true));
    spawnOnSurface(controller, { x: 4, y: 1, z: 4 }, layout);
    for (let frame = 0; frame < 60; frame += 1) {
      controller.update(1 / 60, { direction: new Vector3(1, 0, 0), jump: false });
    }
    expect(controller.grounded).toBe(true);
    expect(controller.feet.y).toBeCloseTo(1, 1);
    const start = controller.feet;
    let maximumHeight = start.y;
    for (let frame = 0; frame < 90; frame += 1) {
      controller.update(1 / 60, { direction: new Vector3(1, 0, 0), jump: frame === 0 });
      maximumHeight = Math.max(maximumHeight, controller.feet.y);
    }
    expect(maximumHeight - start.y).toBeGreaterThan(0.8);
    expect(controller.respawns).toBe(0);
    controller.dispose();
  });

  it('can mount a 1.0m step but not a 1.5m step with the default jump ability', () => {
    for (const { riseLayers, expected } of [{ riseLayers: 2, expected: true }, { riseLayers: 3, expected: false }]) {
      const layout = createStepLayout(`walker-jump-${riseLayers}`, riseLayers);
      const controller = new CapsuleController(layout, buildWorld(layout, true));
      spawnOnSurface(controller, { x: 4, y: 1, z: 4 }, layout);
      const startHeight = controller.feet.y;
      const upperHeight = (2 + riseLayers) * layout.units.layerHeight;
      let maximumHeight = startHeight;
      let mounted = false;
      for (let frame = 0; frame < 180; frame += 1) {
        controller.update(1 / 60, { direction: new Vector3(1, 0, 0), jump: frame === 0 });
        maximumHeight = Math.max(maximumHeight, controller.feet.y);
        if (controller.grounded && controller.feet.y >= upperHeight - 0.05 && controller.feet.x >= 5) {
          mounted = true;
          break;
        }
      }
      expect(mounted, `${riseLayers * 0.5}m step; maximum height=${maximumHeight}; feet=${JSON.stringify(controller.feet)}`).toBe(expected);
      expect(DEFAULT_JUMP_HEIGHT).toBe(1.25);
      controller.dispose();
    }
  });

  it('uses the entrance support height instead of an overhead platform', () => {
    const layout = createStepLayout('walker-spawn-overhead', 2, true);
    const controller = new CapsuleController(layout, buildWorld(layout, true));
    const entrance = layout.markers[0];
    if (entrance === undefined) throw new Error('Missing entrance.');
    const feet = markerFeetPosition(entrance.position, layout);
    expect(controller.surfaceHeight(feet.x, feet.z)).toBeGreaterThan(feet.y + 1);
    const supportHeight = feet.y;
    feet.y = controller.surfaceHeight(feet.x, feet.z, supportHeight) ?? supportHeight;
    controller.spawn(feet);
    settle(controller);
    expect(controller.grounded).toBe(true);
    expect(controller.feet.y).toBeCloseTo(supportHeight, 2);
    expect(controller.respawns).toBe(0);
    controller.dispose();
  });

  it('respawns at the last safe point near a fall instead of the entrance', () => {
    const layout = createStepLayout('walker-last-safe-point');
    const controller = new CapsuleController(layout, buildWorld(layout, true));
    spawnOnSurface(controller, { x: 3, y: 1, z: 4 }, layout);
    settle(controller, 60);
    const entrance = controller.feet;
    const beforeRespawn = entrance.clone();
    for (let frame = 0; frame < 600 && controller.respawns === 0; frame += 1) {
      beforeRespawn.copy(controller.feet);
      const direction = controller.feet.y < 0.45 ? new Vector3() : new Vector3(0, 0, -1);
      controller.update(1 / 60, { direction, jump: false });
    }
    expect(controller.respawns).toBe(1);
    expect(horizontalDistance(controller.feet, entrance)).toBeGreaterThan(1);
    expect(horizontalDistance(controller.feet, beforeRespawn)).toBeLessThanOrEqual(3);
    controller.dispose();
  });
});
