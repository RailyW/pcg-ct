import type { MissionEdge, MissionGraph } from '../core';
import { shortcutPlacements } from './embed';
import { computeEnclosures } from './isolation';
import { assertShortcutEdgesIndependent } from './mission';
import type { PlacedConnection } from './templates';
import type { GenContext, GenerationPass } from './types';

function weightedDistance(
  graph: MissionGraph,
  from: string,
  to: string,
  connections: ReadonlyMap<string, PlacedConnection>,
  excludedEdgeId?: string,
): number {
  const distances = new Map<string, number>([[from, 0]]);
  const pending = new Set(graph.nodes.map((node) => node.id));
  while (pending.size > 0) {
    const current = [...pending].sort((left, right) =>
      (distances.get(left) ?? Number.POSITIVE_INFINITY) - (distances.get(right) ?? Number.POSITIVE_INFINITY) ||
      left.localeCompare(right))[0] as string;
    pending.delete(current);
    const distance = distances.get(current);
    if (distance === undefined) break;
    for (const edge of graph.edges) {
      if (edge.id === excludedEdgeId) continue;
      const next = edge.from === current ? edge.to : edge.kind !== 'oneWay' && edge.to === current ? edge.from : undefined;
      if (next === undefined || !pending.has(next)) continue;
      const length = connections.get(edge.id)?.walkLength ?? 1;
      distances.set(next, Math.min(distances.get(next) ?? Number.POSITIVE_INFINITY, distance + length));
    }
  }
  return distances.get(to) ?? Number.POSITIVE_INFINITY;
}

export type ShortcutSelectionStatus = 'ok' | 'pattern-shortcut' | 'shortcut-count';

export function selectShortcuts(ctx: GenContext): ShortcutSelectionStatus {
  for (const edge of ctx.mission.edges.filter((candidate) => candidate.kind === 'shortcut')) {
    const placed = ctx.connections.get(edge.id);
    if (placed === undefined) return 'pattern-shortcut';
    const distance = weightedDistance(ctx.mission, edge.from, edge.to, ctx.connections, edge.id);
    const gain = distance / (placed.walkLength + 1);
    if (!Number.isFinite(gain) || gain < 2) {
      assertShortcutEdgesIndependent(ctx.mission);
      return 'pattern-shortcut';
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
      const distance = weightedDistance(ctx.mission, a.id, b.id, ctx.connections);
      for (const placed of options) {
        const gain = distance / (placed.walkLength + 1);
        if (Number.isFinite(gain) && gain >= 2) candidates.push({ edge, placed, gain });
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
    ctx.mission.edges.push(candidate.edge);
    ctx.connections.set(candidate.edge.id, fresh);
    usedPairs.add(pair);
    selected += 1;
    computeEnclosures(ctx);
  }
  assertShortcutEdgesIndependent(ctx.mission);
  return selected < ctx.params.shortcutCount ? 'shortcut-count' : 'ok';
}

export const shortcutsPass: GenerationPass = {
  id: 'shortcuts',
  run(ctx): void {
    selectShortcuts(ctx);
  },
};
