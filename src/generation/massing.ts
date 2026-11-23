import type { Direction, Rng, Zone } from '../core';
import type { GenerationPass, ZonePlacement } from './types';

const GRID_MARGIN = 3;
const BASE_FLOOR = 2;
const HEADROOM_LAYERS = 4;
const MIN_ZONE_SIZE = 4;
const MAX_ZONE_SIZE = 8;

interface Plot {
  column: number;
  row: number;
}

const SERPENTINE_PLOTS: readonly Plot[] = [
  { column: 0, row: 0 },
  { column: 1, row: 0 },
  { column: 2, row: 0 },
  { column: 2, row: 1 },
  { column: 1, row: 1 },
  { column: 0, row: 1 },
  { column: 0, row: 2 },
  { column: 1, row: 2 },
  { column: 2, row: 2 },
];

function regionStart(total: number, index: number): number {
  return GRID_MARGIN + Math.floor((index * (total - GRID_MARGIN * 2)) / 3);
}

function regionSize(total: number, index: number): number {
  return regionStart(total, index + 1) - regionStart(total, index);
}

function randomSpan(total: number, index: number, rng: Rng): number {
  const maximum = Math.min(MAX_ZONE_SIZE, regionSize(total, index) - 2);
  return rng.int(MIN_ZONE_SIZE, maximum + 1);
}

function transformPlot(plot: Plot, rotation: number, mirror: boolean): Plot {
  const source = mirror ? { column: 2 - plot.column, row: plot.row } : plot;
  switch (rotation) {
    case 0:
      return source;
    case 1:
      return { column: 2 - source.row, row: source.column };
    case 2:
      return { column: 2 - source.column, row: 2 - source.row };
    default:
      return { column: source.row, row: 2 - source.column };
  }
}

function outwardSide(plot: Plot): ZonePlacement['verticalSide'] {
  if (plot.column === 0) return 'west';
  if (plot.column === 2) return 'east';
  return plot.row === 0 ? 'north' : 'south';
}

export function directionBetweenPlots(from: Plot, to: Plot): Direction {
  if (from.column !== to.column) return from.column < to.column ? 'east' : 'west';
  if (from.row !== to.row) return from.row < to.row ? 'south' : 'north';
  return 'up';
}

export const massingPass: GenerationPass = {
  id: 'massing',
  run(ctx): void {
    const rng = ctx.rng.fork('massing');
    const { width, depth, heightLayers, zoneCount, tierCount, heightStepLayers } = ctx.params;
    const plotCount = zoneCount - 1;
    const rotation = rng.fork('layout_rotation').int(0, 4);
    const mirror = rng.fork('layout_mirror').next() < 0.5;
    const columnWidths = [0, 1, 2].map((column) =>
      randomSpan(width, column, rng.fork(`column_${column}`)),
    );
    const rowDepths = [0, 1, 2].map((row) =>
      randomSpan(depth, row, rng.fork(`row_${row}`)),
    );
    const availableTierCount = Math.max(
      1,
      Math.min(
        tierCount,
        Math.floor((heightLayers - HEADROOM_LAYERS - BASE_FLOOR) / heightStepLayers) + 1,
      ),
    );
    const maxTier = availableTierCount - 1;
    const side = outwardSide(transformPlot(SERPENTINE_PLOTS[0] as Plot, rotation, mirror));

    for (let index = 0; index < plotCount; index += 1) {
      const plot = transformPlot(SERPENTINE_PLOTS[index] as Plot, rotation, mirror);
      const id = `zone_${String(index).padStart(2, '0')}`;
      const tier = Math.min(maxTier, Math.floor((index + 1) / 2));
      const floorY = BASE_FLOOR + tier * heightStepLayers;
      const support = index > 0 && rng.fork(id).next() < 0.42 ? 'overhang' : 'ground';
      const minX = regionStart(width, plot.column);
      const minZ = regionStart(depth, plot.row);
      const maxX = minX + (columnWidths[plot.column] as number);
      const maxZ = minZ + (rowDepths[plot.row] as number);
      const zone: Zone = {
        id,
        tier,
        support,
        floorY,
        aabb: {
          min: { x: minX, y: support === 'ground' ? 1 : floorY - 1, z: minZ },
          max: { x: maxX, y: floorY, z: maxZ },
        },
      };
      ctx.zones.push(zone);
      ctx.placements.set(id, {
        zoneId: id,
        column: plot.column,
        row: plot.row,
        ...(index === 0 ? { verticalSide: side } : {}),
      });
    }

    const lower = ctx.zones[0];
    if (lower === undefined) throw new Error('Massing requires an entry zone.');
    const stackId = `zone_${String(plotCount).padStart(2, '0')}`;
    const stackFloor = lower.floorY + 5 + rng.fork('zone_stack').int(0, 2);
    const stack: Zone = {
      id: stackId,
      tier: Math.min(maxTier, 1),
      support: 'overhang',
      floorY: stackFloor,
      aabb: {
        min: { ...lower.aabb.min, y: stackFloor - 1 },
        max: { ...lower.aabb.max, y: stackFloor },
      },
    };
    ctx.zones.push(stack);
    ctx.placements.set(stackId, {
      zoneId: stackId,
      column: placementColumn(ctx.placements, lower.id),
      row: placementRow(ctx.placements, lower.id),
      verticalSide: side,
    });
  },
};

function placementColumn(placements: Map<string, ZonePlacement>, zoneId: string): number {
  const placement = placements.get(zoneId);
  if (placement === undefined) throw new Error(`Missing placement for ${zoneId}.`);
  return placement.column;
}

function placementRow(placements: Map<string, ZonePlacement>, zoneId: string): number {
  const placement = placements.get(zoneId);
  if (placement === undefined) throw new Error(`Missing placement for ${zoneId}.`);
  return placement.row;
}
