import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC } from '../src/core';
import { CoarseWorld, generateDiorama, zoneCoarseId } from '../src/generation';
import type { CoarseObstacle, CoarseWalkingCell } from '../src/validation/coarse';
import {
  buildTraversalGraph,
  validationSceneFromLayout,
  walkingDistance,
} from '../src/validation';

const SEEDS = ['exp-0', 'exp-1', 'exp-2'] as const;

function obstacle(x: number, z: number, door = false): CoarseObstacle {
  return { minX: x, minY: 1, minZ: z, maxX: x + 1, maxY: 2, maxZ: z + 1, ...(door ? { door: true } : {}) };
}

function planeDistance(
  from: { x: number; z: number },
  to: { x: number; z: number },
  cells: readonly CoarseWalkingCell[],
  obstacles: readonly CoarseObstacle[],
): number {
  const world = new CoarseWorld({ x: 40, z: 40 }, [], DEFAULT_AGENT_SPEC);
  for (const [id, point] of [['a', from], ['b', to]] as const) {
    world.addNode({
      id: `zone:${id}`,
      kind: 'zone',
      ownerId: id,
      y: 1,
      minX: point.x,
      minZ: point.z,
      maxX: point.x + 1,
      maxZ: point.z + 1,
    });
  }
  world.setWalkingPlanes([{
    id: 'ground',
    y: 1,
    cells,
    attachments: [
      { id: 'zone:a', x: from.x, z: from.z },
      { id: 'zone:b', x: to.x, z: to.z },
    ],
  }], obstacles);
  return world.walkDistance('zone:a', 'zone:b');
}


describe('Q3 CSG walking distances equal voxel G_min', () => {
  it.each(SEEDS)('%s matches every Zone anchor pair', (seed) => {
    let coarse: CoarseWorld | undefined;
    const { layout } = generateDiorama(seed, {}, {
      onCoarseWorld(world) { coarse = world; },
    });
    if (coarse === undefined) throw new Error('Generation did not expose its final CSG.');
    const graph = buildTraversalGraph(validationSceneFromLayout(layout), 'strict');
    const openLocks = new Set(layout.locks.map((lock) => lock.id));
    const openShortcuts = new Set(layout.connectors
      .filter((connector) => connector.shortcut !== undefined)
      .map((connector) => connector.id));
    for (const from of layout.zones) {
      for (const to of layout.zones) {
        const voxel = walkingDistance(graph, from.id, to.id, openLocks, openShortcuts);
        const csg = coarse.walkDistance(zoneCoarseId(from.id), zoneCoarseId(to.id));
        expect(csg, `${seed} ${from.id} -> ${to.id}`).toBe(voxel);
      }
    }
  }, 60_000);
});

describe('Q3 coarse walking-plane counterexamples', () => {
  it('walks around a ground obstacle instead of taking the Manhattan shortcut', () => {
    const cells: CoarseWalkingCell[] = [];
    for (let z = 15; z <= 16; z += 1) {
      for (let x = 15; x <= 24; x += 1) cells.push({ x, z });
    }
    expect(planeDistance(
      { x: 24, z: 15 },
      { x: 15, z: 15 },
      cells,
      [obstacle(20, 15), obstacle(21, 15)],
    )).toBe(11);
  });

  it('detours around a courtyard wall between same-side ports', () => {
    const cells: CoarseWalkingCell[] = [];
    for (let z = 0; z <= 2; z += 1) {
      for (let x = 0; x <= 3; x += 1) cells.push({ x, z });
    }
    expect(planeDistance(
      { x: 0, z: 0 },
      { x: 3, z: 0 },
      cells,
      [obstacle(1, 0), obstacle(2, 0)],
    )).toBe(5);
  });

  it('treats door boxes as open when measuring walking distance', () => {
    const cells: CoarseWalkingCell[] = [];
    for (let z = 0; z <= 2; z += 1) {
      for (let x = 0; x <= 3; x += 1) cells.push({ x, z });
    }
    expect(planeDistance(
      { x: 0, z: 0 },
      { x: 3, z: 0 },
      cells,
      [obstacle(1, 0, true), obstacle(2, 0, true)],
    )).toBe(3);
  });
});
