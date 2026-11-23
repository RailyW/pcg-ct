import type { Connector, Zone } from '../core';
import { directionBetweenPlots } from './massing';
import { placementById, zoneById, type ConnectionCandidate, type GenContext, type GenerationPass } from './types';

export function connectionPairKey(from: string, to: string): string {
  return [from, to].sort().join('::');
}

export function buildConnectionCandidates(ctx: GenContext): ConnectionCandidate[] {
  const candidates: ConnectionCandidate[] = [];
  for (let leftIndex = 0; leftIndex < ctx.zones.length; leftIndex += 1) {
    const left = ctx.zones[leftIndex] as Zone;
    const leftPlacement = placementById(ctx, left.id);
    for (let rightIndex = leftIndex + 1; rightIndex < ctx.zones.length; rightIndex += 1) {
      const right = ctx.zones[rightIndex] as Zone;
      const rightPlacement = placementById(ctx, right.id);
      const columnDistance = Math.abs(leftPlacement.column - rightPlacement.column);
      const rowDistance = Math.abs(leftPlacement.row - rightPlacement.row);
      if (columnDistance + rowDistance !== 1) continue;
      const id = `edge_${connectionPairKey(left.id, right.id)}`;
      candidates.push({ id, from: left.id, to: right.id });
    }

    const stacked = ctx.zones.find((zone, index) => {
      if (index <= leftIndex) return false;
      const placement = placementById(ctx, zone.id);
      return placement.column === leftPlacement.column && placement.row === leftPlacement.row;
    });
    if (stacked !== undefined) {
      const [from, to] = left.floorY < stacked.floorY ? [left, stacked] : [stacked, left];
      candidates.push({ id: `edge_${connectionPairKey(from.id, to.id)}`, from: from.id, to: to.id });
    }
  }
  return candidates.sort((left, right) => left.id.localeCompare(right.id));
}

export function createConnector(
  ctx: GenContext,
  candidate: ConnectionCandidate,
  index: number,
): Connector {
  const from = zoneById(ctx, candidate.from);
  const to = zoneById(ctx, candidate.to);
  const fromPlacement = placementById(ctx, from.id);
  const toPlacement = placementById(ctx, to.id);
  const samePlot = fromPlacement.column === toPlacement.column && fromPlacement.row === toPlacement.row;
  return {
    id: `connector_${String(index).padStart(2, '0')}_${from.id}_${to.id}`,
    kind: samePlot ? 'ladder' : from.floorY === to.floorY ? 'bridge' : 'ramp',
    from: from.id,
    to: to.id,
    cells: [],
    dir: samePlot ? 'up' : directionBetweenPlots(fromPlacement, toPlacement),
  };
}

function candidateWeight(ctx: GenContext, candidate: ConnectionCandidate): number {
  const from = zoneById(ctx, candidate.from);
  const to = zoneById(ctx, candidate.to);
  const fromPlacement = placementById(ctx, from.id);
  const toPlacement = placementById(ctx, to.id);
  const gridDistance =
    Math.abs(fromPlacement.column - toPlacement.column) +
    Math.abs(fromPlacement.row - toPlacement.row);
  const jitter = ctx.rng.fork('connect').fork(candidate.id).next();
  return gridDistance * 10 + Math.abs(from.floorY - to.floorY) + jitter;
}

export const connectPass: GenerationPass = {
  id: 'connect',
  run(ctx): void {
    const entry = ctx.zones[0];
    if (entry === undefined) throw new Error('Connect requires at least one zone.');
    const candidates = buildConnectionCandidates(ctx);
    const stackCandidate = candidates.find((candidate) => {
      const fromPlacement = placementById(ctx, candidate.from);
      const toPlacement = placementById(ctx, candidate.to);
      return fromPlacement.column === toPlacement.column && fromPlacement.row === toPlacement.row;
    });
    if (stackCandidate === undefined) throw new Error('The stacked zones need a vertical connection candidate.');
    const connected = new Set([entry.id, stackCandidate.from, stackCandidate.to]);
    const selected = new Set([stackCandidate.id]);
    ctx.connectors.push(createConnector(ctx, stackCandidate, 0));

    while (connected.size < ctx.zones.length) {
      const options = candidates
        .filter((candidate) => {
          const fromConnected = connected.has(candidate.from);
          const toConnected = connected.has(candidate.to);
          return fromConnected !== toConnected;
        })
        .sort((left, right) => {
          const weightDifference = candidateWeight(ctx, left) - candidateWeight(ctx, right);
          return weightDifference || left.id.localeCompare(right.id);
        });
      const next = options[0];
      if (next === undefined) throw new Error('The zone candidate graph is disconnected.');
      selected.add(next.id);
      ctx.connectors.push(createConnector(ctx, next, ctx.connectors.length));
      connected.add(next.from);
      connected.add(next.to);
    }

    const requiredBridges = Math.min(
      ctx.params.bridgeCount,
      candidates.filter((candidate) => zoneById(ctx, candidate.from).floorY === zoneById(ctx, candidate.to).floorY).length,
    );
    let bridgeCount = ctx.connectors.filter((connector) => connector.kind === 'bridge').length;
    for (const candidate of candidates) {
      if (bridgeCount >= requiredBridges) break;
      if (selected.has(candidate.id)) continue;
      if (zoneById(ctx, candidate.from).floorY !== zoneById(ctx, candidate.to).floorY) continue;
      selected.add(candidate.id);
      ctx.connectors.push(createConnector(ctx, candidate, ctx.connectors.length));
      bridgeCount += 1;
    }
  },
};
