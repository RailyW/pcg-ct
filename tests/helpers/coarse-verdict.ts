import { expect } from 'vitest';
import type { DioramaParams } from '../../src/core';
import { generateDiorama, type GenerationResult } from '../../src/generation';
import type { CoarseReport } from '../../src/generation/types';
import { buildTraversalGraph, findLockBreaches, validationSceneFromLayout } from '../../src/validation';
import type { CoarseWorld } from '../../src/validation/coarse';

/**
 * R3-2: the coarse flood must cover every G_max cell, and every voxel lock
 * breach must have a matching coarse verdict. Shared by the fast regression
 * seeds and the slow ones kept in tests/scale (RIN-414 F1).
 */
export function expectCoarseMatchesRelaxed(
  seed: string,
  overrides: Partial<DioramaParams> = {},
): GenerationResult {
  let coarse: CoarseReport | undefined;
  let world: CoarseWorld | undefined;
  const result = generateDiorama(seed, overrides, {
    onCoarseReport(report) {
      coarse = report;
    },
    onCoarseWorld(candidate) {
      world = candidate;
    },
  });
  if (coarse === undefined || world === undefined) throw new Error('Generation did not report a coarse verdict.');
  const scene = validationSceneFromLayout(result.layout);
  const relaxed = buildTraversalGraph(scene, 'relaxed');
  const lockEdges = new Map(result.layout.locks.map((lock) => [
    lock.id,
    result.layout.connectors.find((connector) => connector.id === lock.connectorId)?.edgeId,
  ]));
  const connectorEdges = new Map(result.layout.connectors.map((connector) => [connector.id, connector.edgeId]));
  const coarseNodes = [...world.nodes.values()];
  const uncovered = [...relaxed.nodes.values()].filter((node) => !coarseNodes.some((candidate) => {
    if (node.point.y < candidate.y || node.point.y > (candidate.yTop ?? candidate.y) ||
      node.point.x < candidate.minX || node.point.x >= candidate.maxX ||
      node.point.z < candidate.minZ || node.point.z >= candidate.maxZ) return false;
    const lockMatch = node.closedLocks.length === 0 || (candidate.gate?.kind === 'lock' &&
      node.closedLocks.every((id) => lockEdges.get(id) === candidate.gate?.edgeId));
    const shortcutMatch = node.closedShortcuts.length === 0 || (candidate.gate?.kind === 'shortcut' &&
      node.closedShortcuts.every((id) => connectorEdges.get(id) === candidate.gate?.edgeId));
    return lockMatch && shortcutMatch;
  }));
  expect(uncovered.slice(0, 20).map((node) => ({
    point: node.point,
    zoneId: node.zoneId,
    connectorIds: node.connectorIds,
    closedLocks: node.closedLocks,
    closedShortcuts: node.closedShortcuts,
  })), `${seed} has ${uncovered.length} G_max cells missing from the CSG`).toEqual([]);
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
  return result;
}
