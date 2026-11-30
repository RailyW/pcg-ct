import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC } from '../src/core';
import type { Zone } from '../src/core';
import { generateDiorama } from '../src/generation';
import type { CoarseReport } from '../src/generation/types';
import { buildTraversalGraph, findLockBreaches, validationSceneFromLayout, zoneStandingFace } from '../src/validation';
import { CoarseWorld } from '../src/validation/coarse';

const SEEDS = ['exp-0', 'exp-2', 'exp-3', 'exp-4', 'exp-5'] as const;

describe('R4-3 voxel and CSG lock verdicts agree', () => {
  it.each(SEEDS)('%s reports no bypass the CSG misses', (seed) => {
    let coarse: CoarseReport | undefined;
    let world: CoarseWorld | undefined;
    const result = generateDiorama(seed, {}, {
      onCoarseReport(report) {
        coarse = report;
      },
      onCoarseWorld(candidate) {
        world = candidate;
      },
    });
    if (coarse === undefined || world === undefined) throw new Error('Generation did not report a coarse verdict.');
    const scene = validationSceneFromLayout(result.layout);
    if (seed === 'exp-0') {
      expect(result.layout.connectors.some((connector) => connector.kind === 'drop' && connector.covered)).toBe(true);
    }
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
