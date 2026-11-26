import type { Connector } from '../core';
import type { ConnectionCandidate, GenContext } from './types';

export { realizePass as connectPass } from './realize';

export function connectionPairKey(left: string, right: string): string {
  return [left, right].sort().join('|');
}

export function buildConnectionCandidates(ctx: GenContext): ConnectionCandidate[] {
  const candidates: ConnectionCandidate[] = [];
  for (let left = 0; left < ctx.zones.length; left += 1) {
    for (let right = left + 1; right < ctx.zones.length; right += 1) {
      const from = ctx.zones[left];
      const to = ctx.zones[right];
      if (from === undefined || to === undefined || from.stage !== to.stage) continue;
      candidates.push({ id: `candidate_${from.id}_${to.id}`, from: from.id, to: to.id });
    }
  }
  return candidates;
}

export function createConnector(ctx: GenContext, candidate: ConnectionCandidate, index: number): Connector {
  const a = ctx.placements.get(candidate.from);
  const b = ctx.placements.get(candidate.to);
  const samePlot = a !== undefined && b !== undefined && a.plotX === b.plotX && a.plotZ === b.plotZ;
  return {
    id: `connector_${String(index + 1).padStart(3, '0')}`,
    kind: samePlot ? 'ladder' : 'bridge',
    from: candidate.from,
    to: candidate.to,
    cells: [],
    dir: samePlot ? 'up' : 'east',
    traversal: 'both',
  };
}
