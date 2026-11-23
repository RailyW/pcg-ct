import type { Connector, Direction, GridPoint, Zone } from '../core';
import { buildConnectionCandidates, connectionPairKey, createConnector } from './connect';
import { sameZoneFootprint } from './massing';
import { placementById, zoneById, type GenContext, type GenerationPass } from './types';

const HEADROOM_LAYERS = 5;
const FLAT_HEADROOM_LAYERS = 4;
const SEARCH_DIRECTIONS = [
  { name: 'north', x: 0, z: -1 },
  { name: 'east', x: 1, z: 0 },
  { name: 'south', x: 0, z: 1 },
  { name: 'west', x: -1, z: 0 },
] as const;

interface QueueNode {
  point: GridPoint;
  path: GridPoint[];
  direction?: Direction;
  cost: number;
  score: number;
  order: number;
}

class MinHeap {
  private readonly values: QueueNode[] = [];

  public get size(): number {
    return this.values.length;
  }

  public push(value: QueueNode): void {
    this.values.push(value);
    let index = this.values.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (!this.before(index, parent)) break;
      [this.values[index], this.values[parent]] = [this.values[parent] as QueueNode, this.values[index] as QueueNode];
      index = parent;
    }
  }

  public pop(): QueueNode | undefined {
    const first = this.values[0];
    const last = this.values.pop();
    if (first === undefined || last === undefined) return first;
    if (this.values.length > 0) {
      this.values[0] = last;
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < this.values.length && this.before(left, smallest)) smallest = left;
        if (right < this.values.length && this.before(right, smallest)) smallest = right;
        if (smallest === index) break;
        [this.values[index], this.values[smallest]] = [this.values[smallest] as QueueNode, this.values[index] as QueueNode];
        index = smallest;
      }
    }
    return first;
  }

  private before(left: number, right: number): boolean {
    const leftValue = this.values[left] as QueueNode;
    const rightValue = this.values[right] as QueueNode;
    return (
      leftValue.score < rightValue.score ||
      (leftValue.score === rightValue.score && leftValue.order < rightValue.order)
    );
  }
}

function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

function insideZoneBody(point: GridPoint, zone: Zone): boolean {
  return (
    point.x >= zone.aabb.min.x &&
    point.x < zone.aabb.max.x &&
    point.y >= zone.aabb.min.y &&
    point.y < zone.aabb.max.y &&
    point.z >= zone.aabb.min.z &&
    point.z < zone.aabb.max.z
  );
}

function insideZoneHeadroom(point: GridPoint, zone: Zone, headroomLayers: number): boolean {
  return (
    point.x >= zone.aabb.min.x &&
    point.x < zone.aabb.max.x &&
    point.z >= zone.aabb.min.z &&
    point.z < zone.aabb.max.z &&
    point.y >= zone.floorY &&
    point.y < zone.floorY + headroomLayers
  );
}

function reservedByOtherElement(ctx: GenContext, point: GridPoint): boolean {
  for (const zone of ctx.zones) {
    if (insideZoneBody(point, zone) || insideZoneHeadroom(point, zone, HEADROOM_LAYERS)) return true;
  }
  for (const connector of ctx.connectors) {
    const vertical = connector.kind === 'ladder' || connector.kind === 'shaft';
    for (const cell of connector.cells) {
      if (vertical && point.x === cell.x && point.z === cell.z) return true;
      if (point.x === cell.x && point.y === cell.y && point.z === cell.z) return true;
      if (
        !vertical &&
        point.x === cell.x &&
        point.z === cell.z &&
        point.y > cell.y &&
        point.y <= cell.y + HEADROOM_LAYERS
      ) {
        return true;
      }
    }
  }
  return false;
}

function insideGrid(ctx: GenContext, point: GridPoint): boolean {
  return (
    point.x >= 0 &&
    point.y >= 0 &&
    point.z >= 0 &&
    point.x < ctx.dims.x &&
    point.y < ctx.dims.y &&
    point.z < ctx.dims.z
  );
}

function canTraverse(ctx: GenContext, surface: GridPoint, headroomLayers = HEADROOM_LAYERS): boolean {
  const support = { x: surface.x, y: surface.y - 1, z: surface.z };
  if (!insideGrid(ctx, support) || ctx.grid.get(support) !== 'empty' || reservedByOtherElement(ctx, support)) {
    return false;
  }
  for (let offset = 0; offset < headroomLayers; offset += 1) {
    const cell = { x: surface.x, y: surface.y + offset, z: surface.z };
    if (!insideGrid(ctx, cell) || ctx.grid.get(cell) !== 'empty' || reservedByOtherElement(ctx, cell)) {
      return false;
    }
  }
  return true;
}

function clearOfSideSolids(ctx: GenContext, surface: GridPoint): boolean {
  for (const direction of SEARCH_DIRECTIONS) {
    const x = surface.x + direction.x;
    const z = surface.z + direction.z;
    if (x < 0 || z < 0 || x >= ctx.dims.x || z >= ctx.dims.z) return false;
    // A floor at or below this surface does not obstruct the capsule. Only solids
    // rising above it can become a wall beside the optimized navigation path.
    const maximumY = Math.min(ctx.dims.y - 1, surface.y + HEADROOM_LAYERS - 1);
    for (let y = surface.y; y <= maximumY; y += 1) {
      if (ctx.grid.get({ x, y, z }) !== 'empty') return false;
    }
  }
  return true;
}

function boundaryCells(zone: Zone): GridPoint[] {
  const cells: GridPoint[] = [];
  for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
    cells.push({ x: zone.aabb.min.x - 1, y: zone.floorY, z });
    cells.push({ x: zone.aabb.max.x, y: zone.floorY, z });
  }
  for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
    cells.push({ x, y: zone.floorY, z: zone.aabb.min.z - 1 });
    cells.push({ x, y: zone.floorY, z: zone.aabb.max.z });
  }
  return cells;
}

function outwardDirections(zone: Zone, point: GridPoint): Direction[] {
  const directions: Direction[] = [];
  if (point.x < zone.aabb.min.x) directions.push('west');
  if (point.x >= zone.aabb.max.x) directions.push('east');
  if (point.z < zone.aabb.min.z) directions.push('north');
  if (point.z >= zone.aabb.max.z) directions.push('south');
  return directions;
}

function oppositeDirection(direction: Direction): Direction {
  switch (direction) {
    case 'north': return 'south';
    case 'east': return 'west';
    case 'south': return 'north';
    case 'west': return 'east';
    case 'up': return 'down';
    case 'down': return 'up';
  }
}

function heuristic(point: GridPoint, goal: Zone): number {
  const dx = point.x < goal.aabb.min.x
    ? goal.aabb.min.x - point.x
    : point.x >= goal.aabb.max.x
      ? point.x - goal.aabb.max.x + 1
      : 0;
  const dz = point.z < goal.aabb.min.z
    ? goal.aabb.min.z - point.z
    : point.z >= goal.aabb.max.z
      ? point.z - goal.aabb.max.z + 1
      : 0;
  return (dx + dz + Math.abs(point.y - goal.floorY)) * 10;
}

function compatibleWithPath(path: GridPoint[], next: GridPoint): boolean {
  const current = path.at(-1);
  for (const cell of path) {
    const horizontalDistance = Math.abs(cell.x - next.x) + Math.abs(cell.z - next.z);
    if (horizontalDistance === 0) return false;
    // Only the consecutive path cell may touch the next one. A later fold touching
    // an earlier ramp would create a second, differently sloped navigation seam.
    if (horizontalDistance === 1 && cell !== current) return false;
  }
  return true;
}

function searchPathAttempt(
  ctx: GenContext,
  from: Zone,
  to: Zone,
  prune: boolean,
  headroomLayers: number,
  forceLevel: boolean,
  iterationScale = 16,
): GridPoint[] | undefined {
  const starts = boundaryCells(from).filter((point) => canTraverse(ctx, point, headroomLayers));
  const startExits = new Map(starts.map((point) => [cellKey(point), outwardDirections(from, point)]));
  const goals = new Set(boundaryCells(to).filter((point) => canTraverse(ctx, point, headroomLayers)).map(cellKey));
  const open = new MinHeap();
  const costs = new Map<string, number>();
  let order = 0;

  for (const start of starts) {
    const key = cellKey(start);
    costs.set(`${key}||0`, 0);
    open.push({ point: start, path: [start], cost: 0, score: heuristic(start, to), order: order++ });
  }

  let iterations = 0;
  const maximumIterations = ctx.grid.size * iterationScale;
  while (open.size > 0 && iterations < maximumIterations) {
    const current = open.pop() as QueueNode;
    const currentKey = cellKey(current.point);
    const previous = current.path.at(-2);
    const currentState = `${currentKey}|${current.direction ?? ''}|${previous === undefined ? 0 : current.point.y - previous.y}`;
    if (prune && costs.get(currentState) !== current.cost) continue;
    if (goals.has(currentKey) && previous !== undefined) {
      const inward = pathDirection(previous, current.point);
      if (outwardDirections(to, current.point).some((direction) => oppositeDirection(direction) === inward)) {
        return current.path;
      }
    }
    iterations += 1;

    for (const direction of SEARCH_DIRECTIONS) {
      for (const heightOffset of [-1, 0, 1]) {
        const next = {
          x: current.point.x + direction.x,
          y: current.point.y + heightOffset,
          z: current.point.z + direction.z,
        };
        if (forceLevel && heightOffset !== 0) continue;
        if (current.path.length === 1 && !(startExits.get(currentKey) ?? []).includes(direction.name)) continue;
        if (!canTraverse(ctx, next, headroomLayers) || !compatibleWithPath(current.path, next)) continue;
        // Both edges touching a bend are level. This gives the mesher a three-cell landing
        // instead of a twisted quad, and keeps every sloped triangle at or below 0.5 m / 1 m.
        if (
          current.direction !== undefined &&
          current.direction !== direction.name &&
          (heightOffset !== 0 || previous?.y !== current.point.y)
        ) continue;
        const nextKey = cellKey(next);
        if (!goals.has(nextKey) && !clearOfSideSolids(ctx, next)) continue;
        const turnCost = current.direction !== undefined && current.direction !== direction.name ? 2 : 0;
        const nextCost = current.cost + 10 + turnCost + (heightOffset === 0 ? 0 : 1);
        const nextState = `${nextKey}|${direction.name}|${heightOffset}`;
        if (prune && nextCost >= (costs.get(nextState) ?? Number.POSITIVE_INFINITY)) continue;
        if (prune) costs.set(nextState, nextCost);
        open.push({
          point: next,
          path: [...current.path, next],
          direction: direction.name,
          cost: nextCost,
          score: nextCost + heuristic(next, to),
          order: order++,
        });
      }
    }
  }
  return undefined;
}

function searchPath(ctx: GenContext, from: Zone, to: Zone, exhaustive: boolean): GridPoint[] | undefined {
  // Optional loops can try deterministic replacement edges, so each attempt is bounded.
  // Mandatory spanning-tree and validation-repair edges retain the exhaustive fallback.
  const iterationScale = exhaustive ? 16 : 1;
  if (from.floorY === to.floorY) {
    // A level bridge never raises its walk surface, so the original capsule headroom is enough.
    const flat = searchPathAttempt(ctx, from, to, true, FLAT_HEADROOM_LAYERS, true, iterationScale);
    if (flat !== undefined) return flat;
  }
  const pruned = searchPathAttempt(ctx, from, to, true, HEADROOM_LAYERS, false, iterationScale);
  if (pruned !== undefined || !exhaustive) return pruned;
  return searchPathAttempt(ctx, from, to, false, HEADROOM_LAYERS, false);
}

function pathDirection(from: GridPoint, to: GridPoint): Direction {
  if (to.x > from.x) return 'east';
  if (to.x < from.x) return 'west';
  if (to.z > from.z) return 'south';
  return 'north';
}

function isStraightPath(path: GridPoint[]): boolean {
  const first = path[0];
  const second = path[1];
  if (first === undefined || second === undefined) return false;
  const direction = pathDirection(first, second);
  for (let index = 1; index < path.length; index += 1) {
    if (pathDirection(path[index - 1] as GridPoint, path[index] as GridPoint) !== direction) return false;
  }
  return true;
}

function setConnectorVoxel(ctx: GenContext, cell: GridPoint, kind: Connector['kind']): void {
  if (ctx.grid.get(cell) !== 'empty') {
    throw new Error(`Connector route intersects occupied cell (${cell.x}, ${cell.y}, ${cell.z}).`);
  }
  ctx.grid.set(cell, kind);
}

function realizeVertical(ctx: GenContext, connector: Connector): void {
  const from = zoneById(ctx, connector.from);
  const to = zoneById(ctx, connector.to);
  const lower = from.floorY < to.floorY ? from : to;
  const upper = from.floorY < to.floorY ? to : from;
  const placement = placementById(ctx, lower.id);
  const side = placement.verticalSide ?? 'west';
  const x = side === 'west'
    ? lower.aabb.min.x - 1
    : side === 'east'
      ? lower.aabb.max.x
      : Math.floor((lower.aabb.min.x + lower.aabb.max.x - 1) / 2);
  const z = side === 'north'
    ? lower.aabb.min.z - 1
    : side === 'south'
      ? lower.aabb.max.z
      : Math.floor((lower.aabb.min.z + lower.aabb.max.z - 1) / 2);
  connector.dir = 'up';
  connector.cells = [];
  for (let y = lower.floorY; y <= upper.floorY; y += 1) {
    const cell = { x, y, z };
    setConnectorVoxel(ctx, cell, connector.kind);
    connector.cells.push(cell);
  }
}

function parallelLane(ctx: GenContext, path: GridPoint[], cells: GridPoint[]): GridPoint[] {
  if (ctx.params.connectorWidth < 2 || !isStraightPath(path)) return [];
  const headroomLayers = path.every((cell) => cell.y === path[0]?.y) ? FLAT_HEADROOM_LAYERS : HEADROOM_LAYERS;
  const direction = pathDirection(path[0] as GridPoint, path[1] as GridPoint);
  const offsets = direction === 'east' || direction === 'west'
    ? [{ x: 0, z: -1 }, { x: 0, z: 1 }]
    : [{ x: -1, z: 0 }, { x: 1, z: 0 }];
  for (const offset of offsets) {
    const lane = cells.map((cell) => ({ x: cell.x + offset.x, y: cell.y, z: cell.z + offset.z }));
    if (lane.every((cell, index) => {
      const standing = { x: cell.x, y: cell.y + 1, z: cell.z };
      return canTraverse(ctx, standing, headroomLayers) &&
        (index === 0 || index === lane.length - 1 || clearOfSideSolids(ctx, standing));
    })) return lane;
  }
  return [];
}

function realizeHorizontal(ctx: GenContext, connector: Connector, exhaustive: boolean): boolean {
  const from = zoneById(ctx, connector.from);
  const to = zoneById(ctx, connector.to);
  connector.cells = [];
  const path = searchPath(ctx, from, to, exhaustive);
  if (path === undefined || path.length < 2) return false;
  const straight = isStraightPath(path);
  connector.kind = from.floorY === to.floorY
    ? 'bridge'
    : straight && ctx.rng.fork('realize').fork(connector.id).next() < 0.5
      ? 'ramp'
      : 'stair';
  connector.dir = pathDirection(path[0] as GridPoint, path[1] as GridPoint);
  const cells = path.map((point) => ({ x: point.x, y: point.y - 1, z: point.z }));
  const lane = parallelLane(ctx, path, cells);
  for (const cell of [...cells, ...lane]) {
    setConnectorVoxel(ctx, cell, connector.kind);
    connector.cells.push(cell);
  }
  return true;
}

function tryRealizeConnector(ctx: GenContext, connector: Connector, exhaustive = true): boolean {
  if (sameZoneFootprint(zoneById(ctx, connector.from), zoneById(ctx, connector.to))) {
    connector.kind = ctx.rng.fork('realize').fork(connector.id).next() < 0.5 ? 'ladder' : 'shaft';
    realizeVertical(ctx, connector);
    return true;
  }
  return realizeHorizontal(ctx, connector, exhaustive);
}

export function realizeConnector(ctx: GenContext, connector: Connector): boolean {
  return tryRealizeConnector(ctx, connector);
}

export const realizePass: GenerationPass = {
  id: 'realize',
  run(ctx): void {
    const mandatoryCount = ctx.zones.length - 1;
    const mandatory = ctx.connectors.slice(0, mandatoryCount);
    const optional = ctx.connectors.slice(mandatoryCount);
    const candidates = buildConnectionCandidates(ctx);
    const existingPairs = new Set<string>();
    const parents = new Map(ctx.zones.map((zone) => [zone.id, zone.id]));
    const find = (zoneId: string): string => {
      const parent = parents.get(zoneId) as string;
      if (parent === zoneId) return zoneId;
      const root = find(parent);
      parents.set(zoneId, root);
      return root;
    };
    const union = (left: string, right: string): void => {
      parents.set(find(right), find(left));
    };
    ctx.connectors = [];

    for (const original of mandatory) {
      const fromRoot = find(original.from);
      const toRoot = find(original.to);
      const originalPair = connectionPairKey(original.from, original.to);
      let connector = tryRealizeConnector(ctx, original, false) ? original : undefined;
      // Replace a blocked MST edge only with an edge joining the same two components.
      // This preserves every later MST merge while keeping the generated graph connected.
      for (const exhaustive of [false, true]) {
        if (connector === undefined && exhaustive && tryRealizeConnector(ctx, original)) connector = original;
        for (const candidate of candidates) {
          if (connector !== undefined) break;
          const pair = connectionPairKey(candidate.from, candidate.to);
          if (pair === originalPair || existingPairs.has(pair)) continue;
          const candidateFromRoot = find(candidate.from);
          const candidateToRoot = find(candidate.to);
          const joinsComponents =
            (candidateFromRoot === fromRoot && candidateToRoot === toRoot) ||
            (candidateFromRoot === toRoot && candidateToRoot === fromRoot);
          if (!joinsComponents) continue;
          const replacement = createConnector(ctx, candidate, ctx.connectors.length);
          if (tryRealizeConnector(ctx, replacement, exhaustive)) connector = replacement;
        }
        if (connector !== undefined) break;
      }
      if (connector === undefined) {
        ctx.diagnostics.push({
          code: 'realize-connection',
          severity: 'error',
          message: `连接 ${original.from} -> ${original.to} 及替代边均无安全路线，已跳过并交由最终校验处理。`,
          zoneId: original.to,
        });
        continue;
      }
      ctx.connectors.push(connector);
      existingPairs.add(connectionPairKey(connector.from, connector.to));
      union(connector.from, connector.to);
    }

    const sameLevelCandidates = candidates.filter((candidate) =>
      zoneById(ctx, candidate.from).floorY === zoneById(ctx, candidate.to).floorY,
    );
    const requiredBridges = Math.min(ctx.params.bridgeCount, sameLevelCandidates.length);
    let bridgeCount = ctx.connectors.filter((connector) => connector.kind === 'bridge').length;
    for (const original of optional) {
      if (bridgeCount >= requiredBridges) break;
      const originalPair = connectionPairKey(original.from, original.to);
      if (existingPairs.has(originalPair)) continue;
      let connector = original;
      let realized = tryRealizeConnector(ctx, connector, false);
      if (!realized) {
        for (const candidate of sameLevelCandidates) {
          const pair = connectionPairKey(candidate.from, candidate.to);
          if (pair === originalPair || existingPairs.has(pair)) continue;
          const replacement = createConnector(ctx, candidate, ctx.connectors.length);
          if (!tryRealizeConnector(ctx, replacement, false)) continue;
          connector = replacement;
          realized = true;
          break;
        }
      }
      if (!realized) {
        ctx.diagnostics.push({
          code: 'optional-connection',
          severity: 'warning',
          message: `可选连接 ${original.from} -> ${original.to} 及替代边均无安全路线，已跳过。`,
          zoneId: original.to,
        });
        continue;
      }
      ctx.connectors.push(connector);
      existingPairs.add(connectionPairKey(connector.from, connector.to));
      if (connector.kind === 'bridge') bridgeCount += 1;
    }
  },
};
