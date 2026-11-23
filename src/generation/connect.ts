import type { Connector, Direction, Zone } from '../core';
import { sameZoneFootprint } from './massing';
import { zoneById, type ConnectionCandidate, type GenContext, type GenerationPass } from './types';

export function connectionPairKey(from: string, to: string): string {
  return [from, to].sort().join('::');
}

function zoneDirection(from: Zone, to: Zone): Direction {
  if (sameZoneFootprint(from, to)) return 'up';
  const fromX = (from.aabb.min.x + from.aabb.max.x) / 2;
  const toX = (to.aabb.min.x + to.aabb.max.x) / 2;
  const fromZ = (from.aabb.min.z + from.aabb.max.z) / 2;
  const toZ = (to.aabb.min.z + to.aabb.max.z) / 2;
  return Math.abs(toX - fromX) >= Math.abs(toZ - fromZ)
    ? toX >= fromX ? 'east' : 'west'
    : toZ >= fromZ ? 'south' : 'north';
}

export function buildConnectionCandidates(ctx: GenContext): ConnectionCandidate[] {
  const candidates: ConnectionCandidate[] = [];
  for (let leftIndex = 0; leftIndex < ctx.zones.length; leftIndex += 1) {
    const left = ctx.zones[leftIndex] as Zone;
    for (let rightIndex = leftIndex + 1; rightIndex < ctx.zones.length; rightIndex += 1) {
      const right = ctx.zones[rightIndex] as Zone;
      const [from, to] = sameZoneFootprint(left, right) && left.floorY > right.floorY
        ? [right, left]
        : [left, right];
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
  const vertical = sameZoneFootprint(from, to);
  return {
    id: `connector_${String(index).padStart(2, '0')}_${from.id}_${to.id}`,
    kind: vertical ? 'ladder' : from.floorY === to.floorY ? 'bridge' : 'stair',
    from: from.id,
    to: to.id,
    cells: [],
    dir: zoneDirection(from, to),
  };
}

function candidateWeight(ctx: GenContext, candidate: ConnectionCandidate): number {
  const from = zoneById(ctx, candidate.from);
  const to = zoneById(ctx, candidate.to);
  const horizontalDistance =
    Math.abs((from.aabb.min.x + from.aabb.max.x - to.aabb.min.x - to.aabb.max.x) / 2) +
    Math.abs((from.aabb.min.z + from.aabb.max.z - to.aabb.min.z - to.aabb.max.z) / 2);
  const jitter = ctx.rng.fork('connect').fork(candidate.id).next();
  return horizontalDistance + Math.abs(from.floorY - to.floorY) * 0.25 + jitter;
}

export const connectPass: GenerationPass = {
  id: 'connect',
  run(ctx): void {
    const entry = ctx.zones[0];
    if (entry === undefined) throw new Error('Connect requires at least one zone.');
    const candidates = buildConnectionCandidates(ctx);
    const stackCandidate = candidates.find((candidate) =>
      sameZoneFootprint(zoneById(ctx, candidate.from), zoneById(ctx, candidate.to)),
    );
    if (stackCandidate === undefined) throw new Error('The stacked zones need a vertical connection candidate.');
    const selected = new Set([stackCandidate.id]);
    const parents = new Map(ctx.zones.map((zone) => [zone.id, zone.id]));
    const find = (zoneId: string): string => {
      const parent = parents.get(zoneId);
      if (parent === undefined) throw new Error(`Missing union-find parent for ${zoneId}.`);
      if (parent === zoneId) return zoneId;
      const root = find(parent);
      parents.set(zoneId, root);
      return root;
    };
    const union = (left: string, right: string): boolean => {
      const leftRoot = find(left);
      const rightRoot = find(right);
      if (leftRoot === rightRoot) return false;
      parents.set(rightRoot, leftRoot);
      return true;
    };

    let components = ctx.zones.length;
    ctx.connectors.push(createConnector(ctx, stackCandidate, 0));
    if (union(stackCandidate.from, stackCandidate.to)) components -= 1;
    const orderedCandidates = [...candidates].sort((left, right) => {
      const weightDifference = candidateWeight(ctx, left) - candidateWeight(ctx, right);
      return weightDifference || left.id.localeCompare(right.id);
    });
    for (const candidate of orderedCandidates) {
      if (components === 1) break;
      if (selected.has(candidate.id) || !union(candidate.from, candidate.to)) continue;
      selected.add(candidate.id);
      ctx.connectors.push(createConnector(ctx, candidate, ctx.connectors.length));
      components -= 1;
    }
    if (components !== 1) throw new Error('The zone candidate graph is disconnected.');

    const sameLevelCandidates = candidates
      .filter((candidate) => zoneById(ctx, candidate.from).floorY === zoneById(ctx, candidate.to).floorY)
      .sort((left, right) => candidateWeight(ctx, left) - candidateWeight(ctx, right));
    const requiredBridges = Math.min(ctx.params.bridgeCount, sameLevelCandidates.length);
    let bridgeCount = ctx.connectors.filter((connector) => connector.kind === 'bridge').length;
    for (const candidate of sameLevelCandidates) {
      if (bridgeCount >= requiredBridges) break;
      if (selected.has(candidate.id)) continue;
      selected.add(candidate.id);
      ctx.connectors.push(createConnector(ctx, candidate, ctx.connectors.length));
      bridgeCount += 1;
    }
  },
};
