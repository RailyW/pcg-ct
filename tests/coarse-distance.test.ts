import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC } from '../src/core';
import type { DioramaParams } from '../src/core';
import { CoarseWorld, generateDiorama, zoneCoarseId } from '../src/generation';
import type { CoarseObstacle, CoarseWalkingCell } from '../src/validation/coarse';
import {
  buildTraversalGraph,
  validationSceneFromLayout,
  walkingDistance,
} from '../src/validation';

const CASES: Array<{ seed: string; overrides: Partial<DioramaParams> }> = [
  ...['exp-0', 'exp-1', 'exp-2'].map((seed) => ({ seed, overrides: {} })),
  // RIN-414 F3: these full-range seeds reported ineffective shortcuts because
  // the coarse distance model could not step down to base terrain and back up.
  {
    seed: 'full-range-6e0634c0-262',
    overrides: { width: 38, depth: 29, heightLayers: 26, edgeRoughness: 2, cycleCount: 4, lockCount: 4, shortcutCount: 1, verticality: 0, tierCount: 3, heightStepLayers: 1, cliffInset: 0, connectorWidth: 2, poiCount: 3 },
  },
  {
    seed: 'full-range-580274ab-140',
    overrides: { width: 32, depth: 39, heightLayers: 22, edgeRoughness: 1, cycleCount: 1, lockCount: 0, shortcutCount: 4, verticality: 0, tierCount: 5, heightStepLayers: 1, cliffInset: 1, connectorWidth: 2, poiCount: 2 },
  },
  {
    seed: 'full-range-7106f1bb-16',
    overrides: { width: 46, depth: 25, heightLayers: 36, edgeRoughness: 2, cycleCount: 4, lockCount: 4, shortcutCount: 3, verticality: 1, tierCount: 6, heightStepLayers: 2, cliffInset: 1, connectorWidth: 1, poiCount: 2 },
  },
];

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
  it.each(CASES)('$seed matches every Zone anchor pair', ({ seed, overrides }) => {
    let coarse: CoarseWorld | undefined;
    const { layout } = generateDiorama(seed, overrides, {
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
