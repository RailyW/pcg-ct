import type { GridPoint, ProgressionMetrics } from '../core';
import { walkingDistance } from './search';
import type { TraversalGraph, ValidationScene } from './types';

export function computeMetrics(
  graph: TraversalGraph,
  scene: ValidationScene,
  reached: ReadonlySet<string>,
  criticalPath: GridPoint[],
): ProgressionMetrics {
  const sizeX = scene.dims.x;
  const colCounts = new Int32Array(sizeX * scene.dims.z);
  for (const node of graph.nodes.values()) {
    const colIdx = node.point.x + sizeX * node.point.z;
    colCounts[colIdx] = (colCounts[colIdx] ?? 0) + 1;
  }
  let overlapped = 0;
  for (let i = 0; i < colCounts.length; i += 1) {
    const count = colCounts[i] as number;
    if (count > 1) overlapped += count;
  }
  const allLocks = new Set(scene.locks.map((lock) => lock.id));
  const allShortcuts = new Set(scene.connectors.filter((connector) => connector.shortcut !== undefined).map((connector) => connector.id));
  const gains: number[] = [];
  for (const connector of scene.connectors) {
    if (connector.shortcut === undefined) continue;
    const withoutSet = new Set(allShortcuts);
    withoutSet.delete(connector.id);
    const without = walkingDistance(graph, connector.shortcut.opensFrom, connector.to, allLocks,
      withoutSet, new Set([connector.id]));
    const after = walkingDistance(graph, connector.shortcut.opensFrom, connector.to, allLocks, allShortcuts);
    if (Number.isFinite(without) && Number.isFinite(after) && after > 0) gains.push(without / after);
  }
  return {
    cyclomaticNumber: Math.max(0, scene.mission.edges.length - scene.mission.nodes.length + 1),
    verticalOverlap: graph.nodes.size === 0 ? 0 : overlapped / graph.nodes.size,
    shortcutGain: gains.length === 0 ? 1 : Math.min(...gains),
    criticalPathRatio: reached.size === 0 ? 1 : criticalPath.length / reached.size,
  };
}
