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
import {
  approachZoneEndpoint,
  buildWorld,
  climbBothWays,
  followPath,
  horizontalDistance,
  settle,
  spawnOnSurface,
  templateWalkKind,
  verticalZoneEndpoint,
} from './helpers/walker';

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

/**
 * Minimal exp-1 relative geometry: a flat lower floor, a vertical ladder cell,
 * and an upper slab whose side face is flush with the ladder cell's entry face.
 * The slab underside sits at world y=3.0 (feet 0.5 + agent height 1.8 + the
 * 0.7 m the capsule can rise before its top reaches the slab).
 */
function createLadderSlabLayout(seed: string): DioramaLayout {
  const params = createDioramaParams();
  const dims = { x: 16, y: 16, z: 16 };
  const grid = new VoxelGrid(dims);
  for (let z = 1; z <= 12; z += 1) {
    for (let x = 1; x <= 12; x += 1) grid.set({ x, y: 0, z }, 'base');
  }
  for (let z = 2; z <= 6; z += 1) {
    for (let x = 2; x <= 7; x += 1) grid.set({ x, y: 0, z }, 'platform');
  }
  const cells: GridPoint[] = [];
  for (let y = 1; y <= 7; y += 1) {
    grid.set({ x: 4, y, z: 7 }, 'ladder');
    cells.push({ x: 4, y, z: 7 });
  }
  // Upper slab at voxel y=6: top world 3.5 (upper feet), underside world 3.0.
  // It covers z < 7, so its +z side plane is the ladder's -z entry face.
  for (let z = 2; z <= 6; z += 1) {
    for (let x = 2; x <= 7; x += 1) grid.set({ x, y: 6, z }, 'platform');
  }
  const zones: Zone[] = [
    {
      id: 'zone_low', role: 'normal', stage: 0, tier: 0, support: 'ground', enclosure: 'none',
      aabb: { min: { x: 2, y: 0, z: 2 }, max: { x: 8, y: 1, z: 7 } }, floorY: 1,
    },
    {
      id: 'zone_high', role: 'normal', stage: 1, tier: 1, support: 'overhang', enclosure: 'none',
      aabb: { min: { x: 2, y: 6, z: 2 }, max: { x: 8, y: 8, z: 8 } }, floorY: 7,
    },
  ];
  const connectors: Connector[] = [{
    id: 'ladder_clearance', edgeId: 'ladder_clearance', kind: 'ladder',
    from: 'zone_low', to: 'zone_high', cells, dir: 'up', traversal: 'both', covered: false,
    endpoints: { lower: { x: 4, y: 1, z: 6 }, upper: { x: 4, y: 7, z: 6 } },
  }];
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
    markers: [{ id: 'marker_entrance', kind: 'entrance', position: { x: 4, y: 1, z: 4 } }],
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
    mission: { nodes: zones.map((zone) => ({ id: zone.id, role: zone.role, progress: zone.stage, tier: zone.tier })), edges: [] },
    validation: {
      reachable: true,
      deadZones: [],
      progression: {
        cellStages: [],
        keyOrder: [],
        criticalPath: [],
        zoneStages: Object.fromEntries(zones.map((zone) => [zone.id, zone.stage])),
        metrics: { cyclomaticNumber: 0, verticalOverlap: 0, shortcutGain: 0, criticalPathRatio: 0 },
      },
      degradations: [],
      issues: [],
    },
  };
}

interface ClimbApproachRun {
  reachedUpper: boolean;
  everClimbed: boolean;
  exitClimbFrame: number;
  longestClimbStall: number;
  climbedWhileOverlapping: boolean;
  maxFeetY: number;
  maxEyeY: number;
  respawns: number;
  finalFeet: { x: number; y: number; z: number };
}

/** Holds one horizontal input until the capsule reaches the upper floor. */
function runClimbApproach(
  layout: DioramaLayout,
  start: Vector3,
  direction: Vector3,
  dt: number,
  upperFeetY: number,
  maxFrames: number,
  overlap: (controller: CapsuleController) => boolean = () => false,
  stallCeilingY = Number.POSITIVE_INFINITY,
): ClimbApproachRun {
  const controller = new CapsuleController(layout, buildWorld(layout, true));
  controller.spawn(start);
  for (let frame = 0; frame < 30; frame += 1) {
    controller.update(dt, { direction: new Vector3(), jump: false });
  }
  let longestClimbStall = 0;
  let climbStall = 0;
  let lastY = controller.feet.y;
  let exitClimbFrame = -1;
  let everClimbed = false;
  let climbedWhileOverlapping = false;
  let maxFeetY = controller.feet.y;
  let maxEyeY = controller.eye.y;
  let reachedUpper = false;
  for (let frame = 0; frame < maxFrames; frame += 1) {
    controller.update(dt, { direction, jump: false });
    const feet = controller.feet;
    maxFeetY = Math.max(maxFeetY, feet.y);
    maxEyeY = Math.max(maxEyeY, controller.eye.y);
    if (controller.climbing) {
      everClimbed = true;
      if (overlap(controller)) climbedWhileOverlapping = true;
      // Above the landing the controller translates horizontally to its upper
      // standing cell with velocity.y held at zero by design, so only frames
      // still below the landing can count as an ascent stall.
      if (feet.y < stallCeilingY) {
        climbStall = Math.abs(feet.y - lastY) < 1e-4 ? climbStall + 1 : 0;
        longestClimbStall = Math.max(longestClimbStall, climbStall);
      }
    } else {
      if (everClimbed && exitClimbFrame < 0) exitClimbFrame = frame;
      climbStall = 0;
      if (controller.grounded && Math.abs(feet.y - upperFeetY) < 0.12) {
        reachedUpper = true;
        break;
      }
    }
    lastY = feet.y;
  }
  const final = controller.feet;
  const result: ClimbApproachRun = {
    reachedUpper,
    everClimbed,
    exitClimbFrame,
    longestClimbStall,
    climbedWhileOverlapping,
    maxFeetY,
    maxEyeY,
    respawns: controller.respawns,
    finalFeet: { x: final.x, y: final.y, z: final.z },
  };
  controller.dispose();
  return result;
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

  it.each([1 / 60, 1 / 15])(
    'clears a slab flush with the ladder face instead of pinning (dt=%s)',
    (dt) => {
      const layout = createLadderSlabLayout(`walker-climb-clearance-${dt}`);
      const upperFeetY = 7 * layout.units.layerHeight;
      const run = runClimbApproach(
        layout,
        new Vector3(4.5, 0.5, 7.0),
        new Vector3(0, 0, 1),
        dt,
        upperFeetY,
        dt === 1 / 60 ? 1800 : 900,
        (controller) => controller.feet.y < 3.0 &&
          controller.feet.z < 7 + layout.agent.radius - 1e-6,
      );
      console.log(`CLIMB_CLEARANCE ${JSON.stringify({ seed: layout.seed, dt, ...run })}`);
      expect(run.climbedWhileOverlapping, 'grabbed while the capsule still overlapped the slab').toBe(false);
      // Grazing the slab's side plane may still cost a few frames of side-ejection,
      // but the ascent must never hold climbing for 30 frames without rising.
      expect(run.longestClimbStall, 'climbing stalled with no vertical progress').toBeLessThan(30);
      expect(run.reachedUpper, `never reached the upper floor; final=${JSON.stringify(run.finalFeet)}`).toBe(true);
      expect(run.exitClimbFrame).toBeGreaterThanOrEqual(0);
      expect(run.maxFeetY).toBeLessThanOrEqual(upperFeetY + 0.15);
      expect(run.maxEyeY).toBeLessThanOrEqual(upperFeetY + layout.agent.height + 0.2);
      expect(run.respawns).toBe(0);
      expect(Math.hypot(run.finalFeet.x - 4.5, run.finalFeet.z - 6.5)).toBeLessThan(1);
    },
    30_000,
  );

  it('does not stall on the slab-covered ladder from any of four approaches', () => {
    const layout = createLadderSlabLayout('walker-climb-clearance-four-ways');
    const upperFeetY = 7 * layout.units.layerHeight;
    const approaches = [
      // The slab side: the capsule starts under the slab and must walk past the
      // slab footprint before the upward grab is legal.
      { name: 'north-under-slab', start: new Vector3(4.5, 0.5, 3.0), direction: new Vector3(0, 0, 1), expectsClimb: true },
      { name: 'south-open', start: new Vector3(4.5, 0.5, 11.0), direction: new Vector3(0, 0, -1), expectsClimb: false },
      { name: 'west-open', start: new Vector3(1.5, 0.5, 7.5), direction: new Vector3(1, 0, 0), expectsClimb: false },
      { name: 'east-open', start: new Vector3(8.5, 0.5, 7.5), direction: new Vector3(-1, 0, 0), expectsClimb: false },
    ];
    for (const approach of approaches) {
      const run = runClimbApproach(
        layout,
        approach.start,
        approach.direction,
        1 / 60,
        upperFeetY,
        // The open approaches only need to cross the ladder cell and prove they
        // never grabbed; a long run would walk off the far edge of the floor.
        approach.expectsClimb ? 900 : 90,
        (controller) => controller.feet.y < 3.0 &&
          controller.feet.z < 7 + layout.agent.radius - 1e-6,
      );
      console.log(`CLIMB_CLEARANCE_FOUR ${JSON.stringify({ name: approach.name, ...run })}`);
      expect(run.longestClimbStall, `${approach.name} held climbing without rising`).toBeLessThan(30);
      if (approach.expectsClimb) {
        expect(run.reachedUpper, `${approach.name} could not summit; final=${JSON.stringify(run.finalFeet)}`).toBe(true);
        expect(run.longestClimbStall, `${approach.name} stalled while climbing`).toBeLessThan(30);
        expect(run.climbedWhileOverlapping, `${approach.name} grabbed inside the slab footprint`).toBe(false);
        expect(run.maxFeetY).toBeLessThanOrEqual(upperFeetY + 0.15);
        expect(run.maxEyeY).toBeLessThanOrEqual(upperFeetY + layout.agent.height + 0.2);
        expect(run.respawns).toBe(0);
      } else {
        expect(run.everClimbed, `${approach.name} must not enter climbing`).toBe(false);
        expect(run.respawns).toBe(0);
      }
    }
  }, 60_000);

  it('climbs exp-1 edge_009_open from the Zone beside its lower endpoint at both frame sizes', () => {
    const params = createDioramaParams({ lockCount: 1, shortcutCount: 1, cycleCount: 3 });
    const { layout } = generateDiorama('exp-1', params);
    const connector = layout.connectors.find((candidate) => candidate.id === 'edge_009_open');
    expect(connector).toBeDefined();
    const endpoints = verticalEndpoints(connector as Connector);
    if (endpoints === undefined) throw new Error('edge_009_open has no vertical endpoints.');
    const upperFeetY = endpoints.upper.y * layout.units.layerHeight;
    const upperFeet = markerFeetPosition(endpoints.upper, layout);
    // RIN-424: keeping the initial mission cycle even moves this seed's ladder
    // to a side-ladder between adjacent columns. Approach it from the Zone
    // beside its lower endpoint instead of pinning the old world coordinates.
    const lower = verticalZoneEndpoint(layout, connector as Connector, endpoints.lower);
    const startFeet = markerFeetPosition({ x: lower.support.x, y: lower.support.y + 1, z: lower.support.z }, layout);
    const approach = markerFeetPosition(endpoints.lower, layout).sub(startFeet);
    approach.y = 0;
    approach.normalize();
    for (const dt of [1 / 60, 1 / 15]) {
      for (const offset of [0, 0.075]) {
        const start = startFeet.clone().addScaledVector(approach, offset);
        const run = runClimbApproach(
          layout,
          start,
          approach,
          dt,
          upperFeetY,
          dt === 1 / 60 ? 1800 : 900,
          undefined,
          upperFeetY,
        );
        console.log(`EXP1_CLIMB ${JSON.stringify({ dt, start, ...run })}`);
        expect(run.reachedUpper, `dt=${dt} start=${JSON.stringify(start)} never summited; final=${JSON.stringify(run.finalFeet)}`).toBe(true);
        expect(run.longestClimbStall, `dt=${dt} start=${JSON.stringify(start)} stalled while climbing`).toBeLessThan(30);
        expect(run.respawns, `dt=${dt} start=${JSON.stringify(start)} respawned`).toBe(0);
        expect(run.maxFeetY).toBeLessThanOrEqual(upperFeetY + 0.15);
        expect(run.maxEyeY).toBeLessThanOrEqual(upperFeetY + layout.agent.height + 0.2);
        expect(
          Math.hypot(run.finalFeet.x - upperFeet.x, run.finalFeet.z - upperFeet.z),
          `dt=${dt} start=${JSON.stringify(start)} landed away from the upper endpoint`,
        ).toBeLessThan(1);
      }
    }
  }, 120_000);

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
