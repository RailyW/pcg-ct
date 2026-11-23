import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { CapsuleController, markerFeetPosition } from '../src/app/walker';
import type { DioramaLayout, GridPoint } from '../src/core';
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
