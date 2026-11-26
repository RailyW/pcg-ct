import type { GridPoint, ProgressionMetrics } from '../core';
import { walkingDistance } from './search';
import type { TraversalGraph, ValidationScene } from './types';

export function computeMetrics(
  graph: TraversalGraph,
  scene: ValidationScene,
  reached: ReadonlySet<string>,
  criticalPath: GridPoint[],
): ProgressionMetrics {
  const columns = new Map<string, number>();
  for (const node of graph.nodes.values()) {
    const key = `${node.point.x},${node.point.z}`;
    columns.set(key, (columns.get(key) ?? 0) + 1);
  }
  const overlapped = [...columns.values()].reduce((sum, count) => sum + (count > 1 ? count : 0), 0);
  const allLocks = new Set(scene.locks.map((lock) => lock.id));
  const gains: number[] = [];
  for (const connector of scene.connectors) {
    if (connector.shortcut === undefined) continue;
    const before = walkingDistance(graph, connector.shortcut.opensFrom, connector.to, allLocks);
    const after = walkingDistance(graph, connector.shortcut.opensFrom, connector.to, allLocks, new Set([connector.id]));
    if (Number.isFinite(before) && Number.isFinite(after) && after > 0) gains.push(before / after);
  }
  return {
    cyclomaticNumber: Math.max(0, scene.mission.edges.length - scene.mission.nodes.length + 1),
    verticalOverlap: graph.nodes.size === 0 ? 0 : overlapped / graph.nodes.size,
    shortcutGain: gains.length === 0 ? 1 : Math.min(...gains),
    criticalPathRatio: reached.size === 0 ? 1 : criticalPath.length / reached.size,
  };
}
