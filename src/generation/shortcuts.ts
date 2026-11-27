import { zoneAnchor } from '../core';
import type { GridPoint, MissionEdge, Zone } from '../core';
import { headroomLayers } from '../validation/physics';
import { buildCoarseWorld } from './coarse';
import { searchCovered } from './coverage';
import { shortcutPlacements } from './embed';
import { maximumEnclosureChoice } from './isolation';
import { assertShortcutEdgesIndependent } from './mission';
import type { PlacedConnection } from './templates';
import { BASE_FLOOR, pointKey } from './templates';
import type { GenContext, GenerationPass } from './types';

interface CoarseEdge {
  to: string;
  weight: number;
  /** Set for template edges, so a single shortcut can be closed during measurement. */
  shortcutId?: string;
}

interface CoarseGraph {
  adjacency: Map<string, CoarseEdge[]>;
  anchors: Map<string, string>;
}

function manhattan(left: GridPoint, right: GridPoint): number {
  return Math.abs(left.x - right.x) + Math.abs(left.z - right.z);
}

function addDirected(adjacency: Map<string, CoarseEdge[]>, from: string, to: string, weight: number, shortcutId?: string): void {
  const edges = adjacency.get(from) ?? [];
  edges.push({ to, weight, ...(shortcutId === undefined ? {} : { shortcutId }) });
  adjacency.set(from, edges);
}

function addUndirected(adjacency: Map<string, CoarseEdge[]>, from: string, to: string, weight: number): void {
  addDirected(adjacency, from, to, weight);
  addDirected(adjacency, to, from, weight);
}

/**
 * Coarse walk graph of the same shape as `invariants.ts` measures on: zone
 * anchors plus port-inside cells, Manhattan weights inside a zone, template
 * edges weighted by `walkSteps`, and the base plaza between ground zones.
 * All locks are open; oneWay templates stay one-way.
 */
function buildCoarseGraph(ctx: GenContext, extra?: PlacedConnection): CoarseGraph {
  const adjacency = new Map<string, CoarseEdge[]>();
  const anchors = new Map<string, string>();
  const points = new Map<string, GridPoint>();
  const register = (id: string, point: GridPoint): void => {
    if (!points.has(id)) points.set(id, point);
  };
  for (const zone of ctx.zones) {
    const anchor = zoneAnchor(zone);
    const id = pointKey(anchor);
    anchors.set(zone.id, id);
    register(id, anchor);
  }
  const connections = extra === undefined ? [...ctx.connections.values()] : [...ctx.connections.values(), extra];
  const zonePorts = new Map<string, string[]>();
  for (const connection of connections) {
    for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
      const cell = port.inside[0] as GridPoint;
      const id = pointKey(cell);
      register(id, cell);
      const ports = zonePorts.get(port.zoneId) ?? [];
      if (!ports.includes(id)) ports.push(id);
      zonePorts.set(port.zoneId, ports);
    }
  }
  for (const zone of ctx.zones) {
    const anchor = anchors.get(zone.id) as string;
    const ports = zonePorts.get(zone.id) ?? [];
    for (const port of ports) {
      addUndirected(adjacency, anchor, port, manhattan(points.get(anchor) as GridPoint, points.get(port) as GridPoint));
    }
    for (let left = 0; left < ports.length; left += 1) {
      for (let right = left + 1; right < ports.length; right += 1) {
        addUndirected(
          adjacency,
          ports[left] as string,
          ports[right] as string,
          manhattan(points.get(ports[left] as string) as GridPoint, points.get(ports[right] as string) as GridPoint),
        );
      }
    }
  }
  for (let left = 0; left < ctx.zones.length; left += 1) {
    const a = ctx.zones[left] as Zone;
    if (a.floorY !== BASE_FLOOR) continue;
    for (let right = left + 1; right < ctx.zones.length; right += 1) {
      const b = ctx.zones[right] as Zone;
      if (b.floorY !== BASE_FLOOR) continue;
      addUndirected(
        adjacency,
        anchors.get(a.id) as string,
        anchors.get(b.id) as string,
        manhattan(zoneAnchor(a), zoneAnchor(b)),
      );
    }
  }
  for (const connection of connections) {
    const from = pointKey(connection.placement.fromPort.inside[0] as GridPoint);
    const to = pointKey(connection.placement.toPort.inside[0] as GridPoint);
    const shortcutId = connection.placement.edge.kind === 'shortcut' ? connection.placement.edge.id : undefined;
    addDirected(adjacency, from, to, connection.walkSteps, shortcutId);
    if (connection.placement.edge.kind !== 'oneWay') {
      addDirected(adjacency, to, from, connection.walkSteps, shortcutId);
    }
  }
  return { adjacency, anchors };
}

function coarseDistance(
  graph: CoarseGraph,
  from: string,
  to: string,
  openShortcuts: ReadonlySet<string>,
): number {
  if (from === to) return 0;
  const distances = new Map<string, number>([[from, 0]]);
  const settled = new Set<string>();
  for (;;) {
    let current: string | undefined;
    let best = Number.POSITIVE_INFINITY;
    for (const [node, distance] of distances) {
      if (settled.has(node) || distance >= best) continue;
      current = node;
      best = distance;
    }
    if (current === undefined) return Number.POSITIVE_INFINITY;
    if (current === to) return best;
    settled.add(current);
    for (const edge of graph.adjacency.get(current) ?? []) {
      if (edge.shortcutId !== undefined && !openShortcuts.has(edge.shortcutId)) continue;
      const next = best + edge.weight;
      if (next < (distances.get(edge.to) ?? Number.POSITIVE_INFINITY)) distances.set(edge.to, next);
    }
  }
}

/** before / after with every shortcut in `open` enabled; `before` closes just this one. */
function shortcutGain(graph: CoarseGraph, edge: MissionEdge, open: ReadonlySet<string>): number {
  if (edge.opensFrom === undefined) return 0;
  const from = graph.anchors.get(edge.opensFrom);
  const to = graph.anchors.get(edge.to);
  if (from === undefined || to === undefined) return 0;
  const before = coarseDistance(graph, from, to, new Set([...open].filter((id) => id !== edge.id)));
  const after = coarseDistance(graph, from, to, open);
  if (!Number.isFinite(before) || !Number.isFinite(after) || after <= 0) return 0;
  return before / after;
}

export type ShortcutSelectionStatus = 'ok' | 'pattern-shortcut' | 'shortcut-count';

export interface ShortcutSelection {
  status: ShortcutSelectionStatus;
  /** Selected extra shortcuts, excluding shortcuts that came from mission patterns. */
  selected: number;
}

/**
 * A new shortcut must not break R3-2. The check uses the maximum enclosure
 * assumed during embed, because enclose minimization may only relax it later.
 */
function keepsLockIsolation(ctx: GenContext, placed: PlacedConnection): boolean {
  const edgeId = placed.placement.edge.id;
  const previous = ctx.connections.get(edgeId);
  ctx.connections.set(edgeId, placed);
  const headroom = headroomLayers(ctx.agent);
  const enclosure = new Map(ctx.zones.map((zone) => [zone.id, maximumEnclosureChoice(zone, headroom)]));
  const covered = new Set([...ctx.connections.values()]
    .filter((connection) => {
      const { edge, from, to } = connection.placement;
      return searchCovered(edge, from.stage, to.stage);
    })
    .map((connection) => connection.placement.edge.id));
  const ok = buildCoarseWorld(ctx, { enclosure, covered }).allLocksIsolated();
  if (previous === undefined) ctx.connections.delete(edgeId);
  else ctx.connections.set(edgeId, previous);
  return ok;
}

export function selectShortcuts(ctx: GenContext): ShortcutSelection {
  const pattern = [...ctx.connections.values()].filter((connection) => connection.placement.edge.kind === 'shortcut');
  const openIds = new Set(pattern.map((connection) => connection.placement.edge.id));
  const patternGraph = buildCoarseGraph(ctx);
  for (const connection of pattern) {
    const gain = shortcutGain(patternGraph, connection.placement.edge, openIds);
    if (gain < 2) {
      assertShortcutEdgesIndependent(ctx.mission);
      return { status: 'pattern-shortcut', selected: 0 };
    }
  }

  interface Candidate {
    edge: MissionEdge;
    placed: PlacedConnection;
    gain: number;
  }
  const candidates: Candidate[] = [];
  for (const a of ctx.zones) {
    for (const b of ctx.zones) {
      if (a.id === b.id || a.stage < b.stage) continue;
      if (ctx.mission.edges.some((edge) =>
        (edge.from === a.id && edge.to === b.id) || (edge.from === b.id && edge.to === a.id))) continue;
      const id = `edge_shortcut_${a.id}_${b.id}`;
      const edge: MissionEdge = { id, from: a.id, to: b.id, kind: 'shortcut', opensFrom: a.id };
      const options = shortcutPlacements(ctx, edge, ctx.rng.fork('shortcuts').fork(id));
      const openWithEdge = new Set(openIds);
      openWithEdge.add(edge.id);
      for (const placed of options) {
        const gain = shortcutGain(buildCoarseGraph(ctx, placed), edge, openWithEdge);
        candidates.push({ edge, placed, gain });
      }
    }
  }
  candidates.sort((left, right) => right.gain - left.gain || left.edge.id.localeCompare(right.edge.id));
  let selected = 0;
  const usedPairs = new Set<string>();
  for (const candidate of candidates) {
    if (selected >= ctx.params.shortcutCount) break;
    const pair = [candidate.edge.from, candidate.edge.to].sort().join(':');
    if (usedPairs.has(pair)) continue;
    const fresh = shortcutPlacements(ctx, candidate.edge, ctx.rng.fork('shortcuts').fork(candidate.edge.id))
      .find((option) => option.template.id === candidate.placed.template.id &&
        option.placement.fromPort.side === candidate.placed.placement.fromPort.side &&
        option.placement.fromPort.slot === candidate.placed.placement.fromPort.slot);
    if (fresh === undefined) continue;
    const trial = new Set(openIds);
    trial.add(candidate.edge.id);
    const graph = buildCoarseGraph(ctx, fresh);
    const selectedEdges = [
      ...pattern.map((connection) => connection.placement.edge),
      ...[...ctx.connections.values()]
        .filter((connection) => connection.placement.edge.kind === 'shortcut' && !openIds.has(connection.placement.edge.id))
        .map((connection) => connection.placement.edge),
      fresh.placement.edge,
    ];
    if (selectedEdges.some((edge) => shortcutGain(graph, edge, trial) < 2)) continue;
    if (!keepsLockIsolation(ctx, fresh)) continue;
    ctx.mission.edges.push(candidate.edge);
    ctx.connections.set(candidate.edge.id, fresh);
    openIds.add(candidate.edge.id);
    usedPairs.add(pair);
    selected += 1;
  }
  assertShortcutEdgesIndependent(ctx.mission);
  return { status: selected < ctx.params.shortcutCount ? 'shortcut-count' : 'ok', selected };
}

export const shortcutsPass: GenerationPass = {
  id: 'shortcuts',
  run(ctx): void {
    selectShortcuts(ctx);
  },
};