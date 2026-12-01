import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC } from '../src/core';
import type { DioramaParams, Zone } from '../src/core';
import { zoneStandingFace } from '../src/validation';
import { CoarseWorld } from '../src/validation/coarse';
import { expectCoarseMatchesRelaxed } from './helpers/coarse-verdict';

const CASES: Array<{ seed: string; overrides: Partial<DioramaParams> }> = [
  ...['exp-0', 'exp-2', 'exp-3', 'exp-4', 'exp-5'].map((seed) => ({ seed, overrides: {} })),
  // RIN-414 F1: these full-range seeds used to let the voxel G_max graph walk
  // around a closed lock while the coarse flood missed the route. The
  // regression keeps both verdicts in agreement on their exact parameters.
  {
    seed: 'full-range-d79bc51c-30',
    overrides: { width: 48, depth: 41, heightLayers: 38, edgeRoughness: 0, cycleCount: 1, lockCount: 3, shortcutCount: 3, verticality: 0, tierCount: 6, heightStepLayers: 3, cliffInset: 1, connectorWidth: 1, poiCount: 3 },
  },
  {
    seed: 'full-range-076c190c-96',
    overrides: { width: 27, depth: 41, heightLayers: 33, edgeRoughness: 0, cycleCount: 5, lockCount: 2, shortcutCount: 3, verticality: 3, tierCount: 5, heightStepLayers: 3, cliffInset: 0, connectorWidth: 1, poiCount: 1 },
  },
  {
    seed: 'full-range-2b2065ae-212',
    overrides: { width: 43, depth: 48, heightLayers: 31, edgeRoughness: 1, cycleCount: 6, lockCount: 1, shortcutCount: 3, verticality: 3, tierCount: 6, heightStepLayers: 3, cliffInset: 1, connectorWidth: 1, poiCount: 2 },
  },
];

describe('R4-3 voxel and CSG lock verdicts agree', () => {
  it.each(CASES)('$seed reports no bypass the CSG misses', ({ seed, overrides }) => {
    const result = expectCoarseMatchesRelaxed(seed, overrides);
    if (seed === 'exp-0') {
      expect(result.layout.connectors.some((connector) => connector.kind === 'drop' && connector.covered)).toBe(true);
    }
  }, 60_000);
});

describe('G-1 open Zone standing faces', () => {
  it('keeps the perimeter that can jump through an open high port into a stage-1 Zone', () => {
    const open: Zone = {
      id: 'open', tier: 2, role: 'entrance', stage: 0, support: 'overhang', enclosure: 'none', floorY: 5,
      aabb: { min: { x: 1, y: 4, z: 1 }, max: { x: 7, y: 5, z: 7 } },
    };
    const hall: Zone = {
      id: 'hall', tier: 2, role: 'lock', stage: 1, support: 'overhang', enclosure: 'hall', floorY: 5,
      aabb: { min: { x: 8, y: 4, z: 1 }, max: { x: 14, y: 5, z: 7 } },
    };
    const world = new CoarseWorld({ x: 30, z: 30 }, [{ id: 'lock', stage: 1 }], DEFAULT_AGENT_SPEC);
    world.addNode({
      id: 'zone:open', kind: 'zone', ownerId: open.id, zoneId: open.id, zoneStage: 0, entrance: true,
      ...zoneStandingFace(open, 'none'),
    });
    world.addNode({
      id: 'zone:hall', kind: 'zone', ownerId: hall.id, zoneId: hall.id, zoneStage: 1, enclosed: true,
      ...zoneStandingFace(hall, 'hall'),
    });
    world.addNode({
      id: 'high-port', kind: 'port', ownerId: 'oneWay', zoneId: hall.id, edgeId: 'oneWay',
      y: 5, minX: 8, minZ: 3, maxX: 9, maxZ: 4, zoneStage: 1, fromStage: 1, toStage: 0,
    });
    world.link('high-port', 'zone:hall', 1);
    expect(world.edgesFrom('zone:open').some((edge) => edge.to === 'high-port' && edge.kind === 'jump')).toBe(true);
    expect(world.allLocksIsolated()).toBe(false);
  });
});
