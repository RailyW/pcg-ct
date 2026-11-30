import { describe, expect, it } from 'vitest';
import { generateDiorama } from '../src/generation';
import type { CoarseReport } from '../src/generation/types';
import { buildTraversalGraph, findLockBreaches, validationSceneFromLayout } from '../src/validation';

const SEEDS = ['exp-0', 'exp-2', 'exp-3', 'exp-4'] as const;

describe('R4-3 voxel and CSG lock verdicts agree', () => {
  it.each(SEEDS)('%s reports no bypass the CSG misses', (seed) => {
    let coarse: CoarseReport | undefined;
    const result = generateDiorama(seed, {}, {
      onCoarseReport(report) {
        coarse = report;
      },
    });
    if (coarse === undefined) throw new Error('Generation did not report a coarse verdict.');
    const scene = validationSceneFromLayout(result.layout);
    if (seed === 'exp-0') {
      expect(result.layout.connectors.some((connector) => connector.kind === 'drop' && connector.covered)).toBe(true);
    }
    const relaxed = buildTraversalGraph(scene, 'relaxed');
    const breaches = findLockBreaches(scene, relaxed);
    for (const breach of breaches) {
      const lock = result.layout.locks.find((candidate) => candidate.id === breach.lockId);
      const connector = lock === undefined
        ? undefined
        : result.layout.connectors.find((candidate) => candidate.id === lock.connectorId);
      const verdict = coarse.locks.find((candidate) => candidate.edgeId === connector?.edgeId);
      expect(verdict?.violated, `${seed} ${breach.lockId} at ${breach.to.x},${breach.to.y},${breach.to.z}`).toBe(true);
    }
    // The generator itself must never hand out a layout whose CSG is broken.
    expect(coarse.isolated).toBe(true);
  }, 60_000);
});
