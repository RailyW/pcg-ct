import type { Connector, Direction, GridPoint, Zone } from '../core';
import { sameZoneFootprint } from './massing';
import { placementById, zoneById, type GenContext, type GenerationPass } from './types';

const HEADROOM_LAYERS = 4;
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

function insideZoneHeadroom(point: GridPoint, zone: Zone): boolean {
  return (
    point.x >= zone.aabb.min.x &&
    point.x < zone.aabb.max.x &&
    point.z >= zone.aabb.min.z &&
    point.z < zone.aabb.max.z &&
    point.y >= zone.floorY &&
    point.y < zone.floorY + HEADROOM_LAYERS
  );
}

function reservedByOtherElement(ctx: GenContext, point: GridPoint): boolean {
  for (const zone of ctx.zones) {
    if (insideZoneBody(point, zone) || insideZoneHeadroom(point, zone)) return true;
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

function canTraverse(ctx: GenContext, surface: GridPoint): boolean {
  const support = { x: surface.x, y: surface.y - 1, z: surface.z };
  if (!insideGrid(ctx, support) || ctx.grid.get(support) !== 'empty' || reservedByOtherElement(ctx, support)) {
    return false;
  }
  for (let offset = 0; offset < HEADROOM_LAYERS; offset += 1) {
    const cell = { x: surface.x, y: surface.y + offset, z: surface.z };
    if (!insideGrid(ctx, cell) || ctx.grid.get(cell) !== 'empty' || reservedByOtherElement(ctx, cell)) {
      return false;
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
  for (const cell of path) {
    const horizontalDistance = Math.abs(cell.x - next.x) + Math.abs(cell.z - next.z);
    if (horizontalDistance === 0) return false;
    if (horizontalDistance === 1 && Math.abs(cell.y - next.y) > 1) return false;
  }
  return true;
}

function searchPathAttempt(ctx: GenContext, from: Zone, to: Zone, prune: boolean): GridPoint[] | undefined {
  const starts = boundaryCells(from).filter((point) => canTraverse(ctx, point));
  const goals = new Set(boundaryCells(to).filter((point) => canTraverse(ctx, point)).map(cellKey));
  const open = new MinHeap();
  const costs = new Map<string, number>();
  let order = 0;

  for (const start of starts) {
    const key = cellKey(start);
    costs.set(key, 0);
    open.push({ point: start, path: [start], cost: 0, score: heuristic(start, to), order: order++ });
  }

  let iterations = 0;
  const maximumIterations = ctx.grid.size * (prune ? 4 : 16);
  while (open.size > 0 && iterations < maximumIterations) {
    const current = open.pop() as QueueNode;
    const currentKey = cellKey(current.point);
    if (prune && costs.get(currentKey) !== current.cost) continue;
    if (goals.has(currentKey)) return current.path;
    iterations += 1;

    for (const direction of SEARCH_DIRECTIONS) {
      for (const heightOffset of [-1, 0, 1]) {
        const next = {
          x: current.point.x + direction.x,
          y: current.point.y + heightOffset,
          z: current.point.z + direction.z,
        };
        if (!canTraverse(ctx, next) || !compatibleWithPath(current.path, next)) continue;
        // Both edges touching a bend are level. This gives the mesher a three-cell landing
        // instead of a twisted quad, and keeps every sloped triangle at or below 0.5 m / 1 m.
        const previous = current.path.at(-2);
        if (
          current.direction !== undefined &&
          current.direction !== direction.name &&
          (heightOffset !== 0 || previous?.y !== current.point.y)
        ) continue;
        const nextKey = cellKey(next);
        const turnCost = current.direction !== undefined && current.direction !== direction.name ? 2 : 0;
        const nextCost = current.cost + 10 + turnCost + (heightOffset === 0 ? 0 : 1);
        if (prune && nextCost >= (costs.get(nextKey) ?? Number.POSITIVE_INFINITY)) continue;
        if (prune) costs.set(nextKey, nextCost);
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

function searchPath(ctx: GenContext, from: Zone, to: Zone): GridPoint[] | undefined {
  return searchPathAttempt(ctx, from, to, true) ?? searchPathAttempt(ctx, from, to, false);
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
  const direction = pathDirection(path[0] as GridPoint, path[1] as GridPoint);
  const offsets = direction === 'east' || direction === 'west'
    ? [{ x: 0, z: -1 }, { x: 0, z: 1 }]
    : [{ x: -1, z: 0 }, { x: 1, z: 0 }];
  for (const offset of offsets) {
    const lane = cells.map((cell) => ({ x: cell.x + offset.x, y: cell.y, z: cell.z + offset.z }));
    if (lane.every((cell) => canTraverse(ctx, { x: cell.x, y: cell.y + 1, z: cell.z }))) return lane;
  }
  return [];
}

function realizeHorizontal(ctx: GenContext, connector: Connector): void {
  const from = zoneById(ctx, connector.from);
  const to = zoneById(ctx, connector.to);
  connector.cells = [];
  const path = searchPath(ctx, from, to);
  if (path === undefined || path.length < 2) {
    throw new Error(`No headroom-safe, one-layer-step route from ${from.id} to ${to.id}.`);
  }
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
}

export function realizeConnector(ctx: GenContext, connector: Connector): void {
  if (sameZoneFootprint(zoneById(ctx, connector.from), zoneById(ctx, connector.to))) {
    connector.kind = ctx.rng.fork('realize').fork(connector.id).next() < 0.5 ? 'ladder' : 'shaft';
    realizeVertical(ctx, connector);
  } else {
    realizeHorizontal(ctx, connector);
  }
}

export const realizePass: GenerationPass = {
  id: 'realize',
  run(ctx): void {
    for (const connector of ctx.connectors) realizeConnector(ctx, connector);
  },
};
