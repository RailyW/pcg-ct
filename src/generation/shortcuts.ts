import type { MissionEdge } from '../core';
import type { CoarseWorld } from '../validation/coarse';
import { headroomLayers } from '../validation/physics';
import { buildCoarseWorld, zoneCoarseId } from './coarse';
import type { CoarseConnectionCache } from './coarse';
import { searchCovered } from './coverage';
import { shortcutPlacements } from './embed';
import { maximumEnclosureChoice } from './isolation';
import { assertShortcutEdgesIndependent } from './mission';
import type { PlacedConnection } from './templates';
import type { GenContext, GenerationPass } from './types';

interface CoarseGraph {
  world: CoarseWorld;
  anchors: Map<string, string>;
}

/** Shortcut distances always use the maximum search-time enclosure (Q3-5). */
function buildCoarseGraph(
  ctx: GenContext,
  extra?: PlacedConnection,
  forIsolation = false,
  cache?: CoarseConnectionCache,
): CoarseGraph {
  const connections = new Map(ctx.connections);
  if (extra !== undefined) connections.set(extra.placement.edge.id, extra);
  const enclosure = new Map(ctx.zones.map((zone) => [zone.id, maximumEnclosureChoice(zone, headroomLayers(ctx.agent))]));
  const covered = new Set([...connections.values()]
    .filter((connection) => {
      const { edge, from, to } = connection.placement;
      return searchCovered(edge, from.stage, to.stage);
    })
    .map((connection) => connection.placement.edge.id));
  const world = buildCoarseWorld({ ...ctx, connections }, { enclosure, covered }, { distanceOnly: !forIsolation, connectionCache: cache });
  return {
    world,
    anchors: new Map(ctx.zones.map((zone) => [zone.id, zoneCoarseId(zone.id)])),
  };
}

function coarseDistance(
  graph: CoarseGraph,
  from: string,
  to: string,
  openShortcuts: ReadonlySet<string>,
): number {
  return graph.world.walkDistance(from, to, openShortcuts);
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

/** A new shortcut must not break R3-2 under the same maximum enclosure. */
function keepsLockIsolation(ctx: GenContext, placed: PlacedConnection, cache?: CoarseConnectionCache): boolean {
  return buildCoarseGraph(ctx, placed, true, cache).world.allLocksIsolated();
}

export function selectShortcuts(ctx: GenContext): ShortcutSelection {
  const distanceCache: CoarseConnectionCache = new WeakMap();
  const isolationCache: CoarseConnectionCache = new WeakMap();
  const pattern = [...ctx.connections.values()].filter((connection) => connection.placement.edge.kind === 'shortcut');
  const openIds = new Set(pattern.map((connection) => connection.placement.edge.id));
  const patternGraph = buildCoarseGraph(ctx, undefined, false, distanceCache);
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
        const gain = shortcutGain(buildCoarseGraph(ctx, placed, false, distanceCache), edge, openWithEdge);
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
    const graph = buildCoarseGraph(ctx, fresh, false, distanceCache);
    const selectedEdges = [
      ...pattern.map((connection) => connection.placement.edge),
      ...[...ctx.connections.values()]
        .filter((connection) => connection.placement.edge.kind === 'shortcut' && !openIds.has(connection.placement.edge.id))
        .map((connection) => connection.placement.edge),
      fresh.placement.edge,
    ];
    if (selectedEdges.some((edge) => shortcutGain(graph, edge, trial) < 2)) continue;
    if (!keepsLockIsolation(ctx, fresh, isolationCache)) continue;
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
