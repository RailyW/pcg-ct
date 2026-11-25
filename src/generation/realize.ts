import type { Connector, Direction, GridPoint, Zone } from '../core';
import { shortcutDoorCells, VoxelGrid } from '../core';
import { placementById, zoneById, type GenContext, type GenerationPass } from './types';
import { horizontalJumpReach, validateScene } from '../validation';
import { validationScene } from './scene';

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
  parent?: QueueNode;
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

let reservationCache: { ctx: GenContext; cells: Set<string> } | undefined;

function rebuildReservationIndex(ctx: GenContext): Set<string> {
  const cells = new Set<string>();
  for (const zone of ctx.zones) {
    for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
      for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
        for (let y = zone.aabb.min.y; y < zone.floorY + FLAT_HEADROOM_LAYERS; y += 1) {
          cells.add(cellKey({ x, y, z }));
        }
      }
    }
  }
  for (const connector of ctx.connectors) {
    const vertical = connector.kind === 'ladder' || connector.kind === 'shaft';
    for (const cell of connector.cells) {
      if (vertical) {
        for (let y = 0; y < ctx.dims.y; y += 1) cells.add(cellKey({ x: cell.x, y, z: cell.z }));
      } else {
        for (let y = cell.y; y <= cell.y + HEADROOM_LAYERS; y += 1) cells.add(cellKey({ x: cell.x, y, z: cell.z }));
      }
    }
  }
  reservationCache = { ctx, cells };
  return cells;
}

function reservedByOtherElement(ctx: GenContext, point: GridPoint): boolean {
  const cells = reservationCache?.ctx === ctx ? reservationCache.cells : rebuildReservationIndex(ctx);
  return cells.has(cellKey(point));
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

function canRouteBetween(
  ctx: GenContext,
  surface: GridPoint,
  headroomLayers: number,
  from: Zone,
  to: Zone,
): boolean {
  if (!canTraverse(ctx, surface, headroomLayers)) return false;
  for (const zone of ctx.zones) {
    if (zone.role !== 'lock' || zone.id === from.id || zone.id === to.id ||
      Math.abs(surface.y - zone.floorY) > Math.ceil(ctx.agent.stepHeight / 0.5)) continue;
    const besideX = (surface.x === zone.aabb.min.x - 1 || surface.x === zone.aabb.max.x) &&
      surface.z >= zone.aabb.min.z && surface.z < zone.aabb.max.z;
    const besideZ = (surface.z === zone.aabb.min.z - 1 || surface.z === zone.aabb.max.z) &&
      surface.x >= zone.aabb.min.x && surface.x < zone.aabb.max.x;
    if (besideX || besideZ) return false;
  }
  return true;
}

function clearOfSideSolids(ctx: GenContext, surface: GridPoint, headroomLayers = HEADROOM_LAYERS): boolean {
  for (const direction of SEARCH_DIRECTIONS) {
    const x = surface.x + direction.x;
    const z = surface.z + direction.z;
    if (x < 0 || z < 0 || x >= ctx.dims.x || z >= ctx.dims.z) return false;
    // A floor at or below this surface does not obstruct the capsule. Only solids
    // rising above it can become a wall beside the optimized navigation path.
    const maximumY = Math.min(ctx.dims.y - 1, surface.y + headroomLayers - 1);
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

function compatibleWithPath(current: QueueNode, next: GridPoint): boolean {
  for (let node: QueueNode | undefined = current; node !== undefined; node = node.parent) {
    const cell = node.point;
    const horizontalDistance = Math.abs(cell.x - next.x) + Math.abs(cell.z - next.z);
    if (horizontalDistance === 0) return false;
    // Only the consecutive path cell may touch the next one. A later fold touching
    // an earlier ramp would create a second, differently sloped navigation seam.
    if (horizontalDistance === 1 && node !== current) return false;
  }
  return true;
}

function reconstructPath(node: QueueNode): GridPoint[] {
  const path: GridPoint[] = [];
  for (let current: QueueNode | undefined = node; current !== undefined; current = current.parent) {
    path.unshift(current.point);
  }
  return path;
}

export function hasSlopeHeadroom(ctx: GenContext, path: GridPoint[]): boolean {
  const landings = new Set<string>();
  for (let index = 1; index < path.length - 1; index += 1) {
    if (pathDirection(path[index - 1] as GridPoint, path[index] as GridPoint) !==
      pathDirection(path[index] as GridPoint, path[index + 1] as GridPoint)) {
      landings.add(cellKey(path[index] as GridPoint));
    }
  }
  for (const [index, point] of path.entries()) {
    let highest = point.y;
    for (const adjacent of [path[index - 1], path[index + 1]]) {
      if (adjacent === undefined) continue;
      const edgeHeight = landings.has(cellKey(point)) ? point.y : landings.has(cellKey(adjacent))
        ? adjacent.y
        : (point.y + adjacent.y) / 2;
      highest = Math.max(highest, edgeHeight);
    }
    const requiredTop = Math.ceil(highest + ctx.agent.height / 0.5 - 1e-9);
    for (let y = point.y; y < requiredTop && y < ctx.dims.y; y += 1) {
      const kind = ctx.grid.get({ x: point.x, y, z: point.z });
      if (kind !== 'empty' && kind !== 'door') return false;
    }
  }
  return true;
}

export function hasConnectorHeadroom(ctx: GenContext, connector: Connector): boolean {
  if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') return true;
  const half = connector.cells.length / 2;
  const first = connector.cells[0];
  const laneFirst = connector.cells[half];
  const separateLanes = Number.isInteger(half) && half >= 2 && first !== undefined && laneFirst !== undefined &&
    Math.abs(laneFirst.x - first.x) + Math.abs(laneFirst.z - first.z) === 1 &&
    Array.from({ length: half }, (_, index) => {
      const primary = connector.cells[index] as GridPoint;
      const lane = connector.cells[index + half] as GridPoint;
      return lane.x - primary.x === laneFirst.x - first.x && lane.z - primary.z === laneFirst.z - first.z && lane.y === primary.y;
    }).every(Boolean);
  const paths = separateLanes ? [connector.cells.slice(0, half), connector.cells.slice(half)] : [connector.cells];
  return paths.every((path) => hasSlopeHeadroom(ctx, path.map((cell) => ({ x: cell.x, y: cell.y + 1, z: cell.z }))));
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
  const starts = boundaryCells(from).filter((point) => canRouteBetween(ctx, point, headroomLayers, from, to));
  const startExits = new Map(starts.map((point) => [cellKey(point), outwardDirections(from, point)]));
  const goals = new Set(boundaryCells(to).filter((point) => canRouteBetween(ctx, point, FLAT_HEADROOM_LAYERS, from, to)).map(cellKey));
  const open = new MinHeap();
  const costs = new Map<string, number>();
  let order = 0;

  for (const start of starts) {
    const key = cellKey(start);
    costs.set(`${key}||0`, 0);
    open.push({ point: start, cost: 0, score: heuristic(start, to), order: order++ });
  }

  let iterations = 0;
  const maximumIterations = ctx.grid.size * iterationScale;
  while (open.size > 0 && iterations < maximumIterations) {
    const current = open.pop() as QueueNode;
    const currentKey = cellKey(current.point);
    const previous = current.parent?.point;
    const currentState = `${currentKey}|${current.direction ?? ''}|${previous === undefined ? 0 : current.point.y - previous.y}`;
    if (prune && costs.get(currentState) !== current.cost) continue;
    if (goals.has(currentKey) && previous !== undefined) {
      const inward = pathDirection(previous, current.point);
      if (outwardDirections(to, current.point).some((direction) => oppositeDirection(direction) === inward)) {
        const path = reconstructPath(current);
        if (hasSlopeHeadroom(ctx, path)) return path;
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
        if (current.parent === undefined && !(startExits.get(currentKey) ?? []).includes(direction.name)) continue;
        const nextKey = cellKey(next);
        const nextHeadroom = goals.has(nextKey) ? Math.min(headroomLayers, FLAT_HEADROOM_LAYERS) : headroomLayers;
        if (!canRouteBetween(ctx, next, nextHeadroom, from, to) || !compatibleWithPath(current, next)) continue;
        // Both edges touching a bend are level. This gives the mesher a three-cell landing
        // instead of a twisted quad, and keeps every sloped triangle at or below 0.5 m / 1 m.
        if (
          current.direction !== undefined &&
          current.direction !== direction.name &&
          (heightOffset !== 0 || previous?.y !== current.point.y)
        ) continue;
        if (!goals.has(nextKey) && !clearOfSideSolids(ctx, next, nextHeadroom)) continue;
        const turnCost = current.direction !== undefined && current.direction !== direction.name ? 2 : 0;
        const nextCost = current.cost + 10 + turnCost + (heightOffset === 0 ? 0 : 1);
        const nextState = `${nextKey}|${direction.name}|${heightOffset}`;
        if (prune && nextCost >= (costs.get(nextState) ?? Number.POSITIVE_INFINITY)) continue;
        if (prune) costs.set(nextState, nextCost);
        open.push({
          point: next,
          parent: current,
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

function directLevelPath(ctx: GenContext, from: Zone, to: Zone): GridPoint[] | undefined {
  if (from.floorY !== to.floorY) return undefined;
  const candidates: GridPoint[][] = [];
  const overlap = (leftMin: number, leftMax: number, rightMin: number, rightMax: number): number[] => {
    const values: number[] = [];
    for (let value = Math.max(leftMin, rightMin); value < Math.min(leftMax, rightMax); value += 1) values.push(value);
    return values.sort((left, right) => Math.abs(left - (leftMax - 1)) - Math.abs(right - (leftMax - 1)));
  };
  const build = (start: GridPoint, goal: GridPoint): GridPoint[] => {
    const path: GridPoint[] = [];
    const dx = Math.sign(goal.x - start.x);
    const dz = Math.sign(goal.z - start.z);
    let current = { ...start };
    path.push(current);
    while (current.x !== goal.x || current.z !== goal.z) {
      current = { x: current.x + dx, y: current.y, z: current.z + dz };
      path.push(current);
    }
    return path;
  };
  if (from.aabb.max.x <= to.aabb.min.x || to.aabb.max.x <= from.aabb.min.x) {
    const forward = from.aabb.max.x <= to.aabb.min.x;
    for (const z of overlap(from.aabb.min.z, from.aabb.max.z, to.aabb.min.z, to.aabb.max.z)) {
      candidates.push(build(
        { x: forward ? from.aabb.max.x : from.aabb.min.x - 1, y: from.floorY, z },
        { x: forward ? to.aabb.min.x - 1 : to.aabb.max.x, y: to.floorY, z },
      ));
    }
  }
  if (from.aabb.max.z <= to.aabb.min.z || to.aabb.max.z <= from.aabb.min.z) {
    const forward = from.aabb.max.z <= to.aabb.min.z;
    for (const x of overlap(from.aabb.min.x, from.aabb.max.x, to.aabb.min.x, to.aabb.max.x)) {
      candidates.push(build(
        { x, y: from.floorY, z: forward ? from.aabb.max.z : from.aabb.min.z - 1 },
        { x, y: to.floorY, z: forward ? to.aabb.min.z - 1 : to.aabb.max.z },
      ));
    }
  }
  return candidates.find((path) => path.length >= 2 && path.every((point, index) =>
    canRouteBetween(ctx, point, FLAT_HEADROOM_LAYERS, from, to) &&
    (index === 0 || index === path.length - 1 || clearOfSideSolids(ctx, point, FLAT_HEADROOM_LAYERS)),
  ));
}

function searchPath(ctx: GenContext, from: Zone, to: Zone, exhaustive: boolean): GridPoint[] | undefined {
  // The first attempt is bounded; a second attempt gets a wider but still fixed
  // search budget so one difficult edge cannot stall the whole generation run.
  const iterationScale = exhaustive ? 4 : 1;
  if (from.floorY === to.floorY) {
    const direct = directLevelPath(ctx, from, to);
    if (direct !== undefined) return direct;
    // A level bridge never raises its walk surface, so the original capsule headroom is enough.
    const flat = searchPathAttempt(ctx, from, to, true, FLAT_HEADROOM_LAYERS, true, iterationScale);
    if (flat !== undefined) return flat;
  }
  const pruned = searchPathAttempt(ctx, from, to, true, HEADROOM_LAYERS, false, iterationScale);
  if (pruned !== undefined || !exhaustive) return pruned;
  const exhaustivePath = searchPathAttempt(ctx, from, to, false, HEADROOM_LAYERS, false);
  if (exhaustivePath !== undefined) return exhaustivePath;
  return searchPathAttempt(ctx, from, to, true, FLAT_HEADROOM_LAYERS, false, iterationScale);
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
  if (kind === 'drop') return;
  if (ctx.grid.get(cell) !== 'empty') {
    throw new Error(`Connector route intersects occupied cell (${cell.x}, ${cell.y}, ${cell.z}).`);
  }
  ctx.grid.set(cell, kind);
}

function realizeVertical(ctx: GenContext, connector: Connector): boolean {
  const from = zoneById(ctx, connector.from);
  const to = zoneById(ctx, connector.to);
  const lower = from.floorY < to.floorY ? from : to;
  const upper = from.floorY < to.floorY ? to : from;
  const positions: GridPoint[] = [];
  const minZ = Math.max(lower.aabb.min.z, upper.aabb.min.z);
  const maxZ = Math.min(lower.aabb.max.z, upper.aabb.max.z);
  for (let z = minZ; z < maxZ; z += 1) {
    positions.push({ x: lower.aabb.min.x - 1, y: lower.floorY, z });
    positions.push({ x: Math.min(lower.aabb.max.x, upper.aabb.max.x), y: lower.floorY, z });
  }
  const minX = Math.max(lower.aabb.min.x, upper.aabb.min.x);
  const maxX = Math.min(lower.aabb.max.x, upper.aabb.max.x);
  for (let x = minX; x < maxX; x += 1) {
    positions.push({ x, y: lower.floorY, z: lower.aabb.min.z - 1 });
    positions.push({ x, y: lower.floorY, z: Math.min(lower.aabb.max.z, upper.aabb.max.z) });
  }
  connector.dir = 'up';
  connector.cells = [];
  for (const position of positions) {
    const cells: GridPoint[] = [];
    for (let y = lower.floorY; y <= upper.floorY; y += 1) cells.push({ x: position.x, y, z: position.z });
    if (cells.some((cell) => !insideGrid(ctx, cell) || ctx.grid.get(cell) !== 'empty' || reservedByOtherElement(ctx, cell))) continue;
    for (const cell of cells) {
      setConnectorVoxel(ctx, cell, connector.kind);
      connector.cells.push(cell);
    }
    return true;
  }
  return false;
}

function realizeAdjacentVertical(ctx: GenContext, connector: Connector): boolean {
  const from = zoneById(ctx, connector.from);
  const to = zoneById(ctx, connector.to);
  const lower = from.floorY < to.floorY ? from : to;
  const upper = from.floorY < to.floorY ? to : from;
  const positions: { point: GridPoint; axis: 'x' | 'z' }[] = [];
  if (lower.aabb.max.x <= upper.aabb.min.x || upper.aabb.max.x <= lower.aabb.min.x) {
    const first = lower.aabb.max.x <= upper.aabb.min.x ? lower : upper;
    const second = first === lower ? upper : lower;
    for (let z = Math.max(lower.aabb.min.z, upper.aabb.min.z); z < Math.min(lower.aabb.max.z, upper.aabb.max.z); z += 1) {
      for (let x = first.aabb.max.x; x < second.aabb.min.x; x += 1) positions.push({ point: { x, y: lower.floorY, z }, axis: 'x' });
    }
  }
  if (lower.aabb.max.z <= upper.aabb.min.z || upper.aabb.max.z <= lower.aabb.min.z) {
    const first = lower.aabb.max.z <= upper.aabb.min.z ? lower : upper;
    const second = first === lower ? upper : lower;
    for (let x = Math.max(lower.aabb.min.x, upper.aabb.min.x); x < Math.min(lower.aabb.max.x, upper.aabb.max.x); x += 1) {
      for (let z = first.aabb.max.z; z < second.aabb.min.z; z += 1) positions.push({ point: { x, y: lower.floorY, z }, axis: 'z' });
    }
  }

  const approach = (zone: Zone, position: GridPoint, axis: 'x' | 'z'): GridPoint[] | undefined => {
    const coordinate = position[axis];
    const boundary = zone.aabb.max[axis] <= coordinate ? zone.aabb.max[axis] : zone.aabb.min[axis] > coordinate ? zone.aabb.min[axis] - 1 : coordinate;
    if (boundary === coordinate) return [];
    const step = Math.sign(coordinate - boundary);
    const cells: GridPoint[] = [];
    for (let value = boundary; value !== coordinate; value += step) {
      cells.push(axis === 'x'
        ? { x: value, y: zone.floorY - 1, z: position.z }
        : { x: position.x, y: zone.floorY - 1, z: value });
    }
    return cells;
  };

  for (const { point, axis } of positions) {
    const lowerApproach = approach(lower, point, axis);
    const upperApproach = approach(upper, point, axis);
    if (lowerApproach === undefined || upperApproach === undefined) continue;
    const ladderCells = Array.from({ length: upper.floorY - lower.floorY + 1 }, (_, index) => ({
      x: point.x,
      y: lower.floorY + index,
      z: point.z,
    }));
    const supportCells = [...lowerApproach, ...upperApproach];
    const occupied = [...ladderCells, ...supportCells].some((cell) =>
      !insideGrid(ctx, cell) || ctx.grid.get(cell) !== 'empty' || reservedByOtherElement(ctx, cell));
    const blockedHeadroom = supportCells.some((cell) => {
      for (let offset = 1; offset <= 4; offset += 1) {
        const above = { x: cell.x, y: cell.y + offset, z: cell.z };
        if (!insideGrid(ctx, above) || ctx.grid.get(above) !== 'empty') return true;
      }
      return false;
    });
    if (occupied || blockedHeadroom) continue;
    for (const cell of ladderCells) setConnectorVoxel(ctx, cell, connector.kind);
    connector.cells = ladderCells;
    connector.dir = 'up';
    for (const [zone, cells] of [[lower, lowerApproach], [upper, upperApproach]] as const) {
      if (cells.length === 0) continue;
      for (const cell of cells) ctx.grid.set(cell, 'bridge');
      const first = cells[0] as GridPoint;
      const last = cells.at(-1) as GridPoint;
      ctx.connectors.push({
        id: `${connector.id}_approach_${zone.id}`,
        kind: 'bridge',
        from: connector.from,
        to: connector.to,
        cells,
        dir: pathDirection(first, last),
        traversal: 'both',
      });
    }
    return true;
  }
  return false;
}

function insideZoneFootprint(point: GridPoint, zone: Zone): boolean {
  return point.x >= zone.aabb.min.x && point.x < zone.aabb.max.x &&
    point.z >= zone.aabb.min.z && point.z < zone.aabb.max.z;
}

function placeLockDoor(ctx: GenContext, connector: Connector): boolean {
  if (connector.lockId === undefined) {
    const cells = shortcutDoorCells(connector);
    if (cells.length === 0) return true;
    if (cells.some((cell) => !insideGrid(ctx, cell) || ctx.grid.get(cell) !== 'empty')) return false;
    for (const cell of cells) ctx.grid.set(cell, 'door');
    return true;
  }
  const lock = ctx.locks.find((candidate) => candidate.id === connector.lockId);
  const zone = zoneById(ctx, connector.to);
  if (lock === undefined) return false;
  const endpoint = connector.kind === 'ladder' || connector.kind === 'shaft'
    ? connector.cells.at(-1)
    : connector.cells.at(-1) === undefined ? undefined : { ...connector.cells.at(-1) as GridPoint, y: connector.cells.at(-1)!.y + 1 };
  if (endpoint === undefined) return false;
  const entrance = [
    { x: endpoint.x + 1, y: zone.floorY, z: endpoint.z },
    { x: endpoint.x - 1, y: zone.floorY, z: endpoint.z },
    { x: endpoint.x, y: zone.floorY, z: endpoint.z + 1 },
    { x: endpoint.x, y: zone.floorY, z: endpoint.z - 1 },
  ].find((point) => insideZoneFootprint(point, zone) && insideGrid(ctx, point) && ctx.grid.get(point) === 'empty');
  if (entrance === undefined) return false;
  const cells = Array.from({ length: 4 }, (_, offset) => ({ x: entrance.x, y: entrance.y + offset, z: entrance.z }));
  if (cells.some((cell) => !insideGrid(ctx, cell) || ctx.grid.get(cell) !== 'empty')) return false;
  for (const cell of cells) ctx.grid.set(cell, 'door');
  lock.cells = cells;
  return true;
}

function exposedLockDropSource(ctx: GenContext, upper: Zone, source: GridPoint): boolean {
  if (upper.role !== 'lock') return false;
  for (const direction of SEARCH_DIRECTIONS) {
    const x = source.x + direction.x;
    const z = source.z + direction.z;
    for (let y = Math.max(1, source.y - ctx.agent.jumpLayers); y <= ctx.dims.y - 4; y += 1) {
      const point = { x, y, z };
      if (!insideGrid(ctx, point) || insideZoneFootprint(point, upper) || ctx.grid.get(point) !== 'empty') continue;
      const support = ctx.grid.get({ x, y: y - 1, z });
      if (support === 'empty' || support === 'ladder' || support === 'shaft') continue;
      let clear = true;
      for (let offset = 0; offset < 4; offset += 1) {
        if (ctx.grid.get({ x, y: y + offset, z }) !== 'empty') {
          clear = false;
          break;
        }
      }
      if (clear) return true;
    }
  }
  return false;
}

function realizeDrop(ctx: GenContext, connector: Connector): boolean {
  const upper = zoneById(ctx, connector.from);
  const lower = zoneById(ctx, connector.to);
  if (upper.floorY <= lower.floorY) return false;
  const candidates: { source: GridPoint; target: GridPoint; dir: Direction }[] = [];
  const maximumDistance = horizontalJumpReach(upper.floorY - lower.floorY, ctx.agent);
  for (let z = upper.aabb.min.z; z < upper.aabb.max.z; z += 1) {
    for (let x = upper.aabb.min.x; x < upper.aabb.max.x; x += 1) {
      if (x !== upper.aabb.min.x && x !== upper.aabb.max.x - 1 &&
        z !== upper.aabb.min.z && z !== upper.aabb.max.z - 1) continue;
      const source = { x, y: upper.floorY, z };
      for (const direction of SEARCH_DIRECTIONS) {
        for (let distance = 1; distance <= maximumDistance; distance += 1) {
          const target = {
            x: source.x + direction.x * distance,
            y: lower.floorY,
            z: source.z + direction.z * distance,
          };
          candidates.push({ source, target, dir: direction.name });
        }
      }
    }
  }
  const selected = candidates.find(({ source, target }) =>
    insideGrid(ctx, source) && insideGrid(ctx, target) && insideZoneFootprint(target, lower) &&
    !insideZoneFootprint(target, upper) && ctx.grid.get(source) === 'empty' && ctx.grid.get(target) === 'empty' &&
    !exposedLockDropSource(ctx, upper, source) &&
    ctx.grid.get({ x: target.x, y: target.y - 1, z: target.z }) !== 'empty',
  );
  if (selected === undefined) return false;
  connector.kind = 'drop';
  connector.cells = [selected.source, selected.target];
  connector.dir = selected.dir;
  return true;
}

function samePlot(ctx: GenContext, left: Zone, right: Zone): boolean {
  const a = placementById(ctx, left.id);
  const b = placementById(ctx, right.id);
  return a.plotX === b.plotX && a.plotZ === b.plotZ;
}

function rollbackConnector(ctx: GenContext, connector: Connector): void {
  const helpers = ctx.connectors.filter((candidate) => candidate.id.startsWith(`${connector.id}_approach_`));
  for (const helper of helpers) for (const cell of helper.cells) if (ctx.grid.get(cell) === helper.kind) ctx.grid.set(cell, 'empty');
  ctx.connectors = ctx.connectors.filter((candidate) => !helpers.includes(candidate));
  for (const cell of connector.cells) {
    if (insideGrid(ctx, cell) && ctx.grid.get(cell) === connector.kind) ctx.grid.set(cell, 'empty');
  }
  const lock = ctx.locks.find((candidate) => candidate.id === connector.lockId);
  for (const cell of shortcutDoorCells(connector)) if (insideGrid(ctx, cell) && ctx.grid.get(cell) === 'door') ctx.grid.set(cell, 'empty');
  if (lock !== undefined) {
    for (const cell of lock.cells) if (ctx.grid.get(cell) === 'door') ctx.grid.set(cell, 'empty');
    lock.cells = [];
  }
  connector.cells = [];
}

function parallelLane(ctx: GenContext, path: GridPoint[], cells: GridPoint[], from: Zone, to: Zone): GridPoint[] {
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
      return canRouteBetween(ctx, standing, headroomLayers, from, to) &&
        (index === 0 || index === lane.length - 1 || clearOfSideSolids(ctx, standing, headroomLayers));
    })) return lane;
  }
  return [];
}

function realizeHorizontal(ctx: GenContext, connector: Connector, exhaustive: boolean): boolean {
  const from = zoneById(ctx, connector.from);
  const to = zoneById(ctx, connector.to);
  connector.cells = [];
  rebuildReservationIndex(ctx);
  const preferRamp = from.floorY !== to.floorY && ctx.rng.fork('realize').fork(connector.id).next() < 0.5;
  const path = searchPath(ctx, from, to, exhaustive);
  if (path === undefined || path.length < 2) return false;
  // Sloped walk surfaces have horizontal landings at bends; a ramp need not be axis-straight.
  connector.kind = from.floorY === to.floorY ? 'bridge' : preferRamp ? 'ramp' : 'stair';
  connector.dir = pathDirection(path[0] as GridPoint, path[1] as GridPoint);
  const cells = path.map((point) => ({ x: point.x, y: point.y - 1, z: point.z }));
  const lane = parallelLane(ctx, path, cells, from, to);
  for (const cell of [...cells, ...lane]) {
    setConnectorVoxel(ctx, cell, connector.kind);
    connector.cells.push(cell);
  }
  return true;
}

function tryRealizeConnector(ctx: GenContext, connector: Connector, exhaustive = true): boolean {
  rebuildReservationIndex(ctx);
  if (connector.kind === 'drop') return realizeDrop(ctx, connector);
  let realized: boolean;
  if (samePlot(ctx, zoneById(ctx, connector.from), zoneById(ctx, connector.to))) {
    connector.kind = ctx.rng.fork('realize').fork(connector.id).next() < 0.5 ? 'ladder' : 'shaft';
    realized = realizeVertical(ctx, connector);
    if (!realized) realized = realizeHorizontal(ctx, connector, exhaustive);
  } else {
    realized = realizeHorizontal(ctx, connector, exhaustive);
    if (!realized && zoneById(ctx, connector.from).floorY !== zoneById(ctx, connector.to).floorY) {
      connector.kind = ctx.rng.fork('realize').fork(connector.id).next() < 0.5 ? 'ladder' : 'shaft';
      realized = realizeAdjacentVertical(ctx, connector);
    }
  }
  if (!realized) return false;
  if (!placeLockDoor(ctx, connector)) {
    rollbackConnector(ctx, connector);
    return false;
  }
  return true;
}

export function realizeConnector(ctx: GenContext, connector: Connector, exhaustive = false): boolean {
  return tryRealizeConnector(ctx, connector, exhaustive);
}

function realizationOrder(ctx: GenContext, connectors: Connector[], preferCritical = true): Connector[] {
  const parents = new Map(ctx.zones.map((zone) => [zone.id, zone.id]));
  const find = (id: string): string => {
    const parent = parents.get(id) as string;
    if (parent === id) return id;
    const root = find(parent);
    parents.set(id, root);
    return root;
  };
  const tree = new Set<string>();
  const prioritized = [...connectors].sort((left, right) => Number(left.lockId === undefined) - Number(right.lockId === undefined));
  for (const connector of prioritized) {
    if (connector.kind === 'drop' || connector.shortcut !== undefined) continue;
    const left = find(connector.from);
    const right = find(connector.to);
    if (left === right) continue;
    parents.set(right, left);
    tree.add(connector.id);
  }
  const flatFirst = (connector: Connector): number =>
    connector.kind !== 'drop' && zoneById(ctx, connector.from).floorY === zoneById(ctx, connector.to).floorY ? 0 : 1;
  const criticalFirst = (connector: Connector): number =>
    [connector.from, connector.to].some((zoneId) => ['key', 'lock'].includes(zoneById(ctx, zoneId).role)) ? 0 : 1;
  if (!preferCritical) {
    return prioritized.sort((left, right) =>
      Number(tree.has(right.id)) - Number(tree.has(left.id)) ||
      Number(left.kind === 'drop') - Number(right.kind === 'drop') ||
      Number(left.lockId === undefined) - Number(right.lockId === undefined) ||
      flatFirst(left) - flatFirst(right));
  }
  return prioritized.sort((left, right) =>
    Number(left.kind === 'drop') - Number(right.kind === 'drop') ||
    criticalFirst(left) - criticalFirst(right) ||
    Number(tree.has(right.id)) - Number(tree.has(left.id)) ||
    Number(left.lockId === undefined) - Number(right.lockId === undefined) ||
    flatFirst(left) - flatFirst(right));
}

function realizeOne(ctx: GenContext, connector: Connector): boolean {
  const from = zoneById(ctx, connector.from);
  const to = zoneById(ctx, connector.to);
  const sameFloor = from.floorY === to.floorY;
  const shouldRetry = sameFloor || connector.shortcut === undefined;
  if (tryRealizeConnector(ctx, connector, false) || (shouldRetry && tryRealizeConnector(ctx, connector, true))) {
    ctx.connectors.push(connector);
    return true;
  }
  rollbackConnector(ctx, connector);
  ctx.unrealizedLocks.push(...ctx.locks.filter((lock) => lock.connectorId === connector.id));
  ctx.locks = ctx.locks.filter((lock) => lock.connectorId !== connector.id);
  ctx.unrealized.push(connector);
  ctx.diagnostics.push({
    code: 'realize-connection',
    severity: 'error',
    message: `Mission edge ${connector.from} -> ${connector.to} has no safe realization and was removed.`,
    zoneId: connector.to,
  });
  return false;
}

export const realizePass: GenerationPass = {
  id: 'realize',
  run(ctx): void {
    const initialGrid = new VoxelGrid(ctx.dims, ctx.grid.toUint8Array());
    const initialConnectors = structuredClone(ctx.connectors);
    const initialLocks = structuredClone(ctx.locks);
    const initialUnrealized = structuredClone(ctx.unrealized);
    const initialUnrealizedLocks = structuredClone(ctx.unrealizedLocks);
    const diagnosticCount = ctx.diagnostics.length;
    const connectorById = new Map(initialConnectors.map((connector) => [connector.id, connector]));
    const orderVariants = [
      realizationOrder(ctx, ctx.connectors).map((connector) => connector.id),
      realizationOrder(ctx, ctx.connectors, false).map((connector) => connector.id),
    ];
    const priority: string[] = [];
    const attemptsPerOrder = Math.min(12, orderVariants[0]?.length ?? 0);
    const maximumAttempts = attemptsPerOrder * orderVariants.length;
    const capture = () => ({
      grid: new VoxelGrid(ctx.dims, ctx.grid.toUint8Array()),
      connectors: structuredClone(ctx.connectors),
      locks: structuredClone(ctx.locks),
      unrealized: structuredClone(ctx.unrealized),
      unrealizedLocks: structuredClone(ctx.unrealizedLocks),
      diagnostics: structuredClone(ctx.diagnostics),
    });
    let best: { score: number; state: ReturnType<typeof capture> } | undefined;

    for (let attempt = 0; attempt < maximumAttempts; attempt += 1) {
      if (attempt > 0) {
        ctx.grid = new VoxelGrid(ctx.dims, initialGrid.toUint8Array());
        ctx.locks = structuredClone(initialLocks);
        ctx.unrealized = structuredClone(initialUnrealized);
        ctx.unrealizedLocks = structuredClone(initialUnrealizedLocks);
        ctx.diagnostics.length = diagnosticCount;
      }
      const baseOrder = orderVariants[Math.floor(attempt / attemptsPerOrder)] as string[];
      ctx.connectors = [];
      const ordered = baseOrder.map((id) => structuredClone(connectorById.get(id) as Connector));
      ordered.sort((left, right) => {
        const leftPriority = priority.indexOf(left.id);
        const rightPriority = priority.indexOf(right.id);
        return (leftPriority < 0 ? priority.length : leftPriority) - (rightPriority < 0 ? priority.length : rightPriority);
      });
      let failedIndex = -1;
      for (const [index, connector] of ordered.entries()) {
        if (realizeOne(ctx, connector)) continue;
        failedIndex = index;
        break;
      }
      if (failedIndex < 0) return;
      if ((attempt + 1) % attemptsPerOrder === 0) {
        for (const connector of ordered.slice(failedIndex + 1)) realizeOne(ctx, connector);
        const unrealizedIds = new Set(ctx.unrealized.map((connector) => connector.id));
        const scene = validationScene(ctx);
        scene.mission = { ...scene.mission, edges: scene.mission.edges.filter((edge) => !unrealizedIds.has(edge.id)) };
        const report = validateScene(scene);
        if (report.reachable && report.breaches.length === 0) return;
        // Seal can remove bypasses, but it cannot reliably reconnect dead zones.
        // Prefer a state with more sealable breaches over one with missing zones.
        const score = (report.reachable ? 0 : 1000000) + report.deadZones.length * 10000 + report.breaches.length * 100 + ctx.unrealized.length;
        if (best === undefined || score < best.score) best = { score, state: capture() };
        if (attempt + 1 === maximumAttempts) {
          const state = (best as { state: ReturnType<typeof capture> }).state;
          ctx.grid = new VoxelGrid(ctx.dims, state.grid.toUint8Array());
          ctx.connectors = structuredClone(state.connectors);
          ctx.locks = structuredClone(state.locks);
          ctx.unrealized = structuredClone(state.unrealized);
          ctx.unrealizedLocks = structuredClone(state.unrealizedLocks);
          ctx.diagnostics = structuredClone(state.diagnostics);
          return;
        }
        continue;
      }
      const failed = ordered[failedIndex] as Connector;
      const reroute = failed.kind === 'drop'
        ? [...ordered.slice(0, failedIndex)].reverse().find((connector) => connector.kind !== 'drop')
        : failed;
      const priorityId = (reroute ?? failed).id;
      const previousPriority = priority.indexOf(priorityId);
      if (previousPriority >= 0) priority.splice(previousPriority, 1);
      priority.unshift(priorityId);
    }
  },
};
