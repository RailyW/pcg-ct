import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { CapsuleController, DEFAULT_JUMP_HEIGHT, markerFeetPosition } from '../src/app/walker';
import {
  DEFAULT_UNITS,
  LAYOUT_VERSION,
  VoxelGrid,
  createDioramaParams,
  encodeVoxels,
} from '../src/core';
import type { Connector, DioramaLayout, GridPoint, Zone } from '../src/core';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh, verticalEndpoints } from '../src/meshing';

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

function followPath(controller: CapsuleController, layout: DioramaLayout, cells: GridPoint[]): void {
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
    expect(reached, `capsule could not reach ${JSON.stringify(cell)} from ${JSON.stringify(controller.feet)}`).toBe(true);
  }
  settle(controller, 30);
  expect(controller.grounded).toBe(true);
}

function primaryConnectorPath(connector: Connector): GridPoint[] {
  const cells = connector.cells;
  const half = cells.length / 2;
  if (Number.isInteger(half) && half >= 2) {
    const first = cells[0] as GridPoint;
    const laneFirst = cells[half] as GridPoint;
    const offset = { x: laneFirst.x - first.x, z: laneFirst.z - first.z };
    if (
      Math.abs(offset.x) + Math.abs(offset.z) === 1 &&
      Array.from({ length: half }, (_, index) => {
        const primary = cells[index] as GridPoint;
        const lane = cells[index + half] as GridPoint;
        return lane.x - primary.x === offset.x && lane.z - primary.z === offset.z && lane.y === primary.y;
      }).every(Boolean)
    ) return cells.slice(0, half);
  }
  return cells;
}

function zoneStart(layout: DioramaLayout, connector: Connector, path: GridPoint[]): { support: GridPoint; zone: Zone } {
  const endpoint = path[0] as GridPoint;
  const next = path[1] as GridPoint;
  const direction = { x: Math.sign(next.x - endpoint.x), z: Math.sign(next.z - endpoint.z) };
  const preferred = { x: endpoint.x - direction.x, y: endpoint.y, z: endpoint.z - direction.z };
  const candidates = [
    preferred,
    { x: endpoint.x + 1, y: endpoint.y, z: endpoint.z },
    { x: endpoint.x - 1, y: endpoint.y, z: endpoint.z },
    { x: endpoint.x, y: endpoint.y, z: endpoint.z + 1 },
    { x: endpoint.x, y: endpoint.y, z: endpoint.z - 1 },
  ];
  for (const zoneId of [connector.from, connector.to]) {
    const zone = layout.zones.find((candidate) => candidate.id === zoneId) as Zone;
    const support = candidates.find((candidate) =>
      candidate.y === zone.floorY - 1 &&
      candidate.x >= zone.aabb.min.x && candidate.x < zone.aabb.max.x &&
      candidate.z >= zone.aabb.min.z && candidate.z < zone.aabb.max.z
    );
    if (support !== undefined) return { support, zone };
  }
  throw new Error(`${connector.id} has no Zone cell beside ${JSON.stringify(endpoint)}.`);
}

function verticalZoneEndpoint(
  layout: DioramaLayout,
  connector: Connector,
  endpoint: GridPoint,
): { support: GridPoint; zone: Zone } {
  for (const zoneId of [connector.from, connector.to]) {
    const zone = layout.zones.find((candidate) => candidate.id === zoneId) as Zone;
    if (zone.floorY !== endpoint.y) continue;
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

function horizontalDistance(left: Vector3, right: Vector3): number {
  return Math.hypot(left.x - right.x, left.z - right.z);
}

function createStepLayout(seed: string, riseLayers = 2, overhead = false): DioramaLayout {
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
    zones.push({ id, tier, support: 'ground', aabb: { min, max }, floorY });
  };
  addGroundZone('zone_low', 2, 5, 2, 0);
  addGroundZone('zone_high', 5, 8, 2 + riseLayers, 1);
  if (overhead) {
    grid.set({ x: 3, y: 6, z: 4 }, 'platform');
    zones.push({
      id: 'zone_overhead',
      tier: 2,
      support: 'overhang',
      aabb: { min: { x: 3, y: 6, z: 4 }, max: { x: 4, y: 7, z: 5 } },
      floorY: 7,
    });
  }
  return {
    version: LAYOUT_VERSION,
    seed,
    params,
    units: { ...DEFAULT_UNITS },
    dims,
    voxels: encodeVoxels(grid),
    zones,
    connectors: [],
    markers: [{ id: 'marker_entrance', kind: 'entrance', position: { x: 3, y: 2, z: 4 } }],
    agent: { height: 1.8, radius: 0.3, stepHeight: 0.5 },
    validation: { reachable: true, deadZones: [] },
  };
}

function followPathContinuously(
  controller: CapsuleController,
  layout: DioramaLayout,
  connector: Connector,
  path: GridPoint[],
  lateralOffset: number,
): void {
  const start = zoneStart(layout, connector, path);
  const finish = zoneStart(layout, connector, [...path].reverse());
  const first = path[0] as GridPoint;
  const second = path[1] as GridPoint;
  const direction = { x: Math.sign(second.x - first.x), z: Math.sign(second.z - first.z) };
  const feet = markerFeetPosition({ x: start.support.x, y: start.support.y + 1, z: start.support.z }, layout);
  feet.x -= direction.z * lateralOffset;
  feet.z += direction.x * lateralOffset;
  feet.y = controller.surfaceHeight(feet.x, feet.z, feet.y) ?? feet.y;
  controller.spawn(feet);

  const targets = [...path.slice(1), finish.support].map((cell) =>
    markerFeetPosition({ x: cell.x, y: cell.y + 1, z: cell.z }, layout)
  );
  let targetIndex = 0;
  const maximumFrames = Math.max(1200, targets.length * 360);
  for (let frame = 0; frame < maximumFrames && targetIndex < targets.length; frame += 1) {
    const target = targets[targetIndex] as Vector3;
    const directionToTarget = target.clone().sub(controller.feet);
    directionToTarget.y = 0;
    if (directionToTarget.length() < 0.16) {
      targetIndex += 1;
      continue;
    }
    const previous = controller.feet;
    const delta = 1 / 120;
    controller.update(delta, { direction: directionToTarget.normalize(), jump: false });
    const displacement = controller.feet.distanceTo(previous);
    expect(
      displacement,
      `${layout.seed} ${connector.id} substep teleport: ${displacement}m`,
    ).toBeLessThanOrEqual(4.5 * delta + layout.agent.radius + 1e-6);
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned`).toBe(0);
  }
  expect(targetIndex, `${layout.seed} ${connector.id} stopped at ${JSON.stringify(controller.feet)}`).toBe(targets.length);
  settle(controller, 30);
  expect(controller.grounded).toBe(true);
  expect(controller.feet.y).toBeCloseTo(finish.zone.floorY * layout.units.layerHeight, 1);
}

function climbBothWays(layout: DioramaLayout, connector: Connector): void {
  const endpoints = verticalEndpoints(connector);
  if (endpoints === undefined) throw new Error(`${connector.id} has no vertical endpoints.`);
  const lower = verticalZoneEndpoint(layout, connector, endpoints.lower);
  const upper = verticalZoneEndpoint(layout, connector, endpoints.upper);
  const bundle = buildDioramaMesh(layout);
  const controller = new CapsuleController(layout, bundle.collision);
  spawnOnSurface(controller, lower.support, layout);
  const lowerTarget = markerFeetPosition(endpoints.lower, layout);
  const forward = lowerTarget.clone().sub(controller.feet);
  forward.y = 0;
  forward.normalize();
  let reachedUpper = false;
  for (let frame = 0; frame < 900; frame += 1) {
    if (
      !controller.climbing && controller.grounded &&
      Math.abs(controller.feet.y - upper.zone.floorY * layout.units.layerHeight) < 0.08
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

  const upperTarget = markerFeetPosition(endpoints.upper, layout);
  const backward = upperTarget.clone().sub(controller.feet);
  backward.y = 0;
  if (backward.lengthSq() > 1e-10) backward.normalize().negate();
  else backward.copy(forward).negate();
  let reachedLower = false;
  for (let frame = 0; frame < 900; frame += 1) {
    if (
      !controller.climbing && controller.grounded &&
      Math.abs(controller.feet.y - lower.zone.floorY * layout.units.layerHeight) < 0.08
    ) {
      reachedLower = true;
      break;
    }
    controller.update(1 / 60, { direction: backward, jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned while climbing down`).toBe(0);
  }
  expect(
    reachedLower,
    `${layout.seed} ${connector.id} could not descend to ${JSON.stringify(lower.zone.id)}; ` +
      `feet=${JSON.stringify(controller.feet)} climbing=${controller.climbing} grounded=${controller.grounded}`,
  ).toBe(true);

  let climbingAgain = false;
  for (let frame = 0; frame < 180; frame += 1) {
    controller.update(1 / 60, { direction: forward, jump: false });
    if (controller.climbing && controller.feet.y > lower.zone.floorY * layout.units.layerHeight + 0.3) {
      climbingAgain = true;
      break;
    }
  }
  expect(climbingAgain, `${layout.seed} ${connector.id} could not re-enter its ladder`).toBe(true);
  const beforeDetach = controller.feet;
  for (let frame = 0; frame < 12; frame += 1) {
    controller.update(1 / 60, { direction: new Vector3(), jump: frame === 0 });
  }
  const detachDisplacement = controller.feet.clone().sub(beforeDetach);
  expect(controller.climbing).toBe(false);
  expect(detachDisplacement.dot(forward)).toBeLessThan(-0.1);
  controller.dispose();
}

describe('capsule roaming on exported collision data', () => {
  it('lands at the entrance without tunnelling or falling', () => {
    const { layout } = generateDiorama('garden-001');
    const bundle = buildDioramaMesh(layout);
    const controller = new CapsuleController(layout, bundle.collision);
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
  });

  it('walks both ways along ramps and continuous stairs', () => {
    let layout: DioramaLayout | undefined;
    for (let index = 0; index < 20; index += 1) {
      const candidate = generateDiorama(`walker-connectors-${index}`, { connectorWidth: 1 }).layout;
      const kinds = new Set(candidate.connectors.map((connector) => connector.kind));
      if (kinds.has('ramp') && kinds.has('stair')) {
        layout = candidate;
        break;
      }
    }
    if (layout === undefined) throw new Error('No seed with both ramps and stairs.');
    const bundle = buildDioramaMesh(layout);
    let tested = 0;
    for (const connector of layout.connectors) {
      if (connector.kind !== 'ramp' && connector.kind !== 'stair') continue;
      const controller = new CapsuleController(layout, bundle.collision);
      followPath(controller, layout, connector.cells);
      followPath(controller, layout, [...connector.cells].reverse());
      controller.dispose();
      tested += 1;
    }
    console.log(`WALKER_CONNECTORS ${JSON.stringify({ seed: layout.seed, tested })}`);
    expect(tested).toBeGreaterThanOrEqual(2);
  }, 30000);

  it('walks continuously across every ramp and stair in 20 seeds with lateral offsets', () => {
    let tested = 0;
    const seeds: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const { layout } = generateDiorama(`continuous-walker-${index}`);
      const bundle = buildDioramaMesh(layout);
      let seedConnectors = 0;
      for (const connector of layout.connectors) {
        if (connector.kind !== 'ramp' && connector.kind !== 'stair') continue;
        const path = primaryConnectorPath(connector);
        const ascending = (path.at(-1) as GridPoint).y >= (path[0] as GridPoint).y
          ? path
          : [...path].reverse();
        const controller = new CapsuleController(layout, bundle.collision);
        followPathContinuously(controller, layout, connector, ascending, 0.3);
        followPathContinuously(controller, layout, connector, [...ascending].reverse(), -0.3);
        controller.dispose();
        tested += 2;
        seedConnectors += 1;
      }
      expect(seedConnectors, `${layout.seed} has no ramp or stair`).toBeGreaterThan(0);
      seeds.push(layout.seed);
    }
    console.log(`WALKER_CONTINUOUS ${JSON.stringify({ seeds: seeds.length, walks: tested, lateralOffsets: [-0.3, 0.3] })}`);
    expect(seeds).toHaveLength(20);
    expect(tested).toBeGreaterThanOrEqual(40);
  }, 120000);

  it('limits every substep displacement in the continuous walk across 20 default seeds', () => {
    for (let index = 0; index < 20; index += 1) {
      const { layout } = generateDiorama(`continuous-walker-${index}`);
      const bundle = buildDioramaMesh(layout);
      let seedConnectors = 0;
      for (const connector of layout.connectors) {
        if (connector.kind !== 'ramp' && connector.kind !== 'stair') continue;
        const path = primaryConnectorPath(connector);
        const ascending = (path.at(-1) as GridPoint).y >= (path[0] as GridPoint).y
          ? path
          : [...path].reverse();
        const controller = new CapsuleController(layout, bundle.collision);
        followPathContinuously(controller, layout, connector, ascending, 0.3);
        controller.dispose();
        seedConnectors += 1;
      }
      expect(seedConnectors, `${layout.seed} has no ramp or stair`).toBeGreaterThan(0);
    }
  }, 120000);

  it('applies coyote time and jump buffering for 0.1 seconds', () => {
    const coyoteLayout = createStepLayout('walker-coyote-time');
    const coyoteController = new CapsuleController(coyoteLayout, buildDioramaMesh(coyoteLayout).collision);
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
    const bufferController = new CapsuleController(bufferLayout, buildDioramaMesh(bufferLayout).collision);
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

  it('does not pass through a wall that is taller than the step limit', () => {
    const { layout } = generateDiorama('walker-wall');
    const bundle = buildDioramaMesh(layout);
    const surfaces = bundle.walkSurfaces;
    let probe: { low: GridPoint; direction: Vector3 } | undefined;
    for (const surface of surfaces) {
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const higher = surfaces.find((candidate) =>
          candidate.support.x === surface.support.x + dx &&
          candidate.support.z === surface.support.z + dz &&
          candidate.support.y - surface.support.y > layout.agent.stepHeight / layout.units.layerHeight,
        );
        if (higher !== undefined) {
          probe = { low: surface.support, direction: new Vector3(dx, 0, dz) };
          break;
        }
      }
      if (probe !== undefined) break;
    }
    if (probe === undefined) throw new Error('No wall probe found.');
    const controller = new CapsuleController(layout, bundle.collision);
    spawnOnSurface(controller, probe.low, layout);
    const start = controller.feet;
    for (let frame = 0; frame < 120; frame += 1) {
      controller.update(1 / 60, { direction: probe.direction, jump: false });
    }
    const displacement = controller.feet.clone().sub(start).dot(probe.direction);
    expect(displacement).toBeLessThan(0.85);
    expect(controller.respawns).toBe(0);
    controller.dispose();
  });

  it('climbs ladders and shafts both ways with W and S in at least three seeds', () => {
    const cases: { layout: DioramaLayout; connector: Connector }[] = [];
    const kinds = new Set<Connector['kind']>();
    for (let index = 0; index < 40 && (cases.length < 3 || kinds.size < 2); index += 1) {
      const { layout } = generateDiorama(`walker-climb-${index}`);
      const vertical = layout.connectors.filter((connector) => connector.kind === 'ladder' || connector.kind === 'shaft');
      const connector = vertical.find((candidate) => !kinds.has(candidate.kind)) ?? vertical[0];
      if (connector === undefined) continue;
      cases.push({ layout, connector });
      kinds.add(connector.kind);
    }
    expect(cases.length).toBeGreaterThanOrEqual(3);
    expect(kinds).toEqual(new Set(['ladder', 'shaft']));
    for (const testCase of cases) climbBothWays(testCase.layout, testCase.connector);
    console.log(`WALKER_CLIMB ${JSON.stringify({
      seeds: cases.map((testCase) => testCase.layout.seed),
      kinds: [...kinds],
    })}`);
  }, 120000);

  it('stays grounded against a 1m wall and can jump while holding W', () => {
    const layout = createStepLayout('walker-wall-jump');
    const bundle = buildDioramaMesh(layout);
    const controller = new CapsuleController(layout, bundle.collision);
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
      const bundle = buildDioramaMesh(layout);
      const controller = new CapsuleController(layout, bundle.collision);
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
    const bundle = buildDioramaMesh(layout);
    const controller = new CapsuleController(layout, bundle.collision);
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
    const bundle = buildDioramaMesh(layout);
    const controller = new CapsuleController(layout, bundle.collision);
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
