import { zoneAnchor } from '../core';
import type { GridPoint } from '../core';
import type { TraversalGraph, WalkEdge, WalkNode } from './types';

export interface FloodOptions {
  openLocks?: ReadonlySet<string>;
  openShortcuts?: ReadonlySet<string>;
  stopZones?: ReadonlySet<string>;
  onStop?: (from: WalkNode, to: WalkNode, edge: WalkEdge) => void;
}

export function nodeActive(
  node: WalkNode,
  openLocks: ReadonlySet<string>,
  openShortcuts: ReadonlySet<string>,
): boolean {
  return node.openLocks.every((id) => openLocks.has(id)) &&
    node.closedLocks.every((id) => !openLocks.has(id)) &&
    node.openShortcuts.every((id) => openShortcuts.has(id)) &&
    node.closedShortcuts.every((id) => !openShortcuts.has(id));
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();

export function flood(graph: TraversalGraph, start: string | undefined, options: FloodOptions = {}): Set<string> {
  const reached = new Set<string>();
  if (start === undefined || !graph.nodes.has(start)) return reached;
  const openLocks = options.openLocks ?? EMPTY_SET;
  const openShortcuts = options.openShortcuts ?? EMPTY_SET;
  const queue = [start];
  reached.add(start);
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const fromKey = queue[cursor] as string;
    const from = graph.nodes.get(fromKey) as WalkNode;
    for (const edge of graph.edges.get(fromKey) ?? []) {
      const to = graph.nodes.get(edge.to);
      if (to === undefined || reached.has(to.key)) continue;
      if (!nodeActive(to, openLocks, openShortcuts)) continue;
      if (options.stopZones !== undefined && to.zoneId !== undefined && options.stopZones.has(to.zoneId)) {
        options.onStop?.(from, to, edge);
        continue;
      }
      reached.add(to.key);
      queue.push(to.key);
    }
  }
  return reached;
}

export function shortestPath(
  graph: TraversalGraph,
  start: string | undefined,
  goal: string | undefined,
  openLocks: ReadonlySet<string> = EMPTY_SET,
  openShortcuts: ReadonlySet<string> = EMPTY_SET,
  disabledConnectors: ReadonlySet<string> = EMPTY_SET,
): string[] {
  const enabled = (node: WalkNode): boolean => node.connectorIds.length === 0 ||
    node.connectorIds.some((id) => !disabledConnectors.has(id));
  if (start === undefined || goal === undefined || !graph.nodes.has(start) || !graph.nodes.has(goal)) return [];
  const startNode = graph.nodes.get(start) as WalkNode;
  const goalNode = graph.nodes.get(goal) as WalkNode;
  if (!enabled(startNode) || !enabled(goalNode)) return [];
  const previous = new Map<string, string>();
  const queue = [start];
  const seen = new Set([start]);
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor] as string;
    if (current === goal) break;
    for (const edge of graph.edges.get(current) ?? []) {
      const target = graph.nodes.get(edge.to);
      if (target === undefined || seen.has(edge.to) || !enabled(target) || !nodeActive(target, openLocks, openShortcuts)) continue;
      seen.add(edge.to);
      previous.set(edge.to, current);
      queue.push(edge.to);
    }
  }
  if (!seen.has(goal)) return [];
  const path = [goal];
  let current = goal;
  while (current !== start) {
    const parent = previous.get(current);
    if (parent === undefined) return [];
    path.push(parent);
    current = parent;
  }
  path.reverse();
  return path;
}

export function zoneAnchorCell(graph: TraversalGraph, zoneId: string): string | undefined {
  const zone = graph.zones.get(zoneId);
  if (zone === undefined) return undefined;
  const anchor = zoneAnchor(zone);
  return `${anchor.x},${anchor.y},${anchor.z}`;
}

export function walkingPathBetweenZones(
  graph: TraversalGraph,
  from: string,
  to: string,
  openLocks: ReadonlySet<string> = EMPTY_SET,
  openShortcuts: ReadonlySet<string> = EMPTY_SET,
): GridPoint[] {
  return shortestPath(graph, zoneAnchorCell(graph, from), zoneAnchorCell(graph, to), openLocks, openShortcuts)
    .map((key) => (graph.nodes.get(key) as WalkNode).point);
}

export function walkingDistance(
  graph: TraversalGraph,
  from: string,
  to: string,
  openLocks: ReadonlySet<string> = EMPTY_SET,
  openShortcuts: ReadonlySet<string> = EMPTY_SET,
  disabledConnectors: ReadonlySet<string> = EMPTY_SET,
): number {
  const path = shortestPath(graph, zoneAnchorCell(graph, from), zoneAnchorCell(graph, to), openLocks, openShortcuts, disabledConnectors);
  return path.length === 0 ? Number.POSITIVE_INFINITY : path.length - 1;
}
