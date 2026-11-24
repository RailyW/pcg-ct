import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { CapsuleController, markerFeetPosition } from '../src/app/walker';
import type { Connector, DioramaLayout, GridPoint, Zone } from '../src/core';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh } from '../src/meshing';

function settle(controller: CapsuleController, frames = 120): void {
  for (let index = 0; index < frames; index += 1) {
    controller.update(1 / 60, { direction: new Vector3(), jump: false });
  }
}

function spawnOnSurface(controller: CapsuleController, cell: GridPoint, layout: DioramaLayout): void {
  const feet = markerFeetPosition({ x: cell.x, y: cell.y + 1, z: cell.z }, layout);
  feet.y = controller.surfaceHeight(feet.x, feet.z) ?? feet.y;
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
  feet.y = controller.surfaceHeight(feet.x, feet.z) ?? feet.y;
  controller.spawn(feet);

  const targets = [...path.slice(1), finish.support].map((cell) =>
    markerFeetPosition({ x: cell.x, y: cell.y + 1, z: cell.z }, layout)
  );
  let targetIndex = 0;
  const maximumFrames = Math.max(600, targets.length * 180);
  for (let frame = 0; frame < maximumFrames && targetIndex < targets.length; frame += 1) {
    const target = targets[targetIndex] as Vector3;
    const directionToTarget = target.clone().sub(controller.feet);
    directionToTarget.y = 0;
    if (directionToTarget.length() < 0.16) {
      targetIndex += 1;
      continue;
    }
    controller.update(1 / 60, { direction: directionToTarget.normalize(), jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned`).toBe(0);
  }
  expect(targetIndex, `${layout.seed} ${connector.id} stopped at ${JSON.stringify(controller.feet)}`).toBe(targets.length);
  settle(controller, 30);
  expect(controller.grounded).toBe(true);
  expect(controller.feet.y).toBeCloseTo(finish.zone.floorY * layout.units.layerHeight, 1);
}

describe('capsule roaming on exported collision data', () => {
  it('lands at the entrance without tunnelling or falling', () => {
    const { layout } = generateDiorama('garden-001');
    const bundle = buildDioramaMesh(layout);
    const controller = new CapsuleController(layout, bundle.collision);
    const entrance = layout.markers.find((marker) => marker.kind === 'entrance');
    if (entrance === undefined) throw new Error('Missing entrance.');
    const feet = markerFeetPosition(entrance.position, layout);
    feet.y = controller.surfaceHeight(feet.x, feet.z) ?? feet.y;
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
});
