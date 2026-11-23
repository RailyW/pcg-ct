import type { Connector, GridPoint, Zone } from '../core';
import { placementById, zoneById, type GenContext, type GenerationPass } from './types';

function isVertical(ctx: GenContext, connector: Connector): boolean {
  const from = placementById(ctx, connector.from);
  const to = placementById(ctx, connector.to);
  return from.column === to.column && from.row === to.row;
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

interface HorizontalRoute {
  axis: 'x' | 'z';
  perpendicular: 'x' | 'z';
  sign: 1 | -1;
  start: number;
  gap: number;
  laneStart: number;
  laneCount: number;
}

function horizontalRoute(from: Zone, to: Zone, width: number): HorizontalRoute {
  let axis: 'x' | 'z';
  let sign: 1 | -1;
  let start: number;
  let gap: number;

  if (from.aabb.max.x <= to.aabb.min.x || to.aabb.max.x <= from.aabb.min.x) {
    axis = 'x';
    sign = from.aabb.max.x <= to.aabb.min.x ? 1 : -1;
    start = sign === 1 ? from.aabb.max.x : from.aabb.min.x - 1;
    gap = sign === 1 ? to.aabb.min.x - from.aabb.max.x : from.aabb.min.x - to.aabb.max.x;
  } else {
    axis = 'z';
    sign = from.aabb.max.z <= to.aabb.min.z ? 1 : -1;
    start = sign === 1 ? from.aabb.max.z : from.aabb.min.z - 1;
    gap = sign === 1 ? to.aabb.min.z - from.aabb.max.z : from.aabb.min.z - to.aabb.max.z;
  }
  if (gap <= 0) throw new Error(`Zones ${from.id} and ${to.id} have no connector gap.`);

  const perpendicular = axis === 'x' ? 'z' : 'x';
  const overlapMin = Math.max(from.aabb.min[perpendicular], to.aabb.min[perpendicular]);
  const overlapMax = Math.min(from.aabb.max[perpendicular], to.aabb.max[perpendicular]);
  const overlap = overlapMax - overlapMin;
  if (overlap <= 0) throw new Error(`Zones ${from.id} and ${to.id} have no aligned connector lane.`);
  const laneCount = Math.min(width, overlap);
  return {
    axis,
    perpendicular,
    sign,
    start,
    gap,
    laneStart: overlapMin + Math.floor((overlap - laneCount) / 2),
    laneCount,
  };
}

function realizeHorizontal(ctx: GenContext, connector: Connector): void {
  const from = zoneById(ctx, connector.from);
  const to = zoneById(ctx, connector.to);
  const route = horizontalRoute(from, to, ctx.params.connectorWidth);
  connector.cells = [];
  for (let step = 0; step < route.gap; step += 1) {
    const surfaceY = route.gap === 1
      ? Math.round((from.floorY + to.floorY) / 2)
      : Math.round(from.floorY + ((to.floorY - from.floorY) * step) / (route.gap - 1));
    for (let lane = 0; lane < route.laneCount; lane += 1) {
      const cell = { x: 0, y: surfaceY - 1, z: 0 };
      cell[route.axis] = route.start + route.sign * step;
      cell[route.perpendicular] = route.laneStart + lane;
      setConnectorVoxel(ctx, cell, connector.kind);
      connector.cells.push(cell);
    }
  }
}

export function realizeConnector(ctx: GenContext, connector: Connector): void {
  const vertical = isVertical(ctx, connector);
  if (vertical) {
    connector.kind = ctx.rng.fork('realize').fork(connector.id).next() < 0.5 ? 'ladder' : 'shaft';
  } else if (zoneById(ctx, connector.from).floorY === zoneById(ctx, connector.to).floorY) {
    connector.kind = 'bridge';
  } else {
    connector.kind = ctx.rng.fork('realize').fork(connector.id).next() < 0.5 ? 'ramp' : 'stair';
  }

  if (vertical) realizeVertical(ctx, connector);
  else realizeHorizontal(ctx, connector);
}

export const realizePass: GenerationPass = {
  id: 'realize',
  run(ctx): void {
    for (const connector of ctx.connectors) realizeConnector(ctx, connector);
  },
};
