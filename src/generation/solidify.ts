import type { GridPoint, Zone } from '../core';
import type { GenContext, GenerationPass } from './types';

const HEADROOM_LAYERS = 4;

function insideZoneFootprint(point: GridPoint, zone: Zone): boolean {
  return (
    point.x >= zone.aabb.min.x &&
    point.x < zone.aabb.max.x &&
    point.z >= zone.aabb.min.z &&
    point.z < zone.aabb.max.z
  );
}

function insideZoneBody(point: GridPoint, zone: Zone): boolean {
  return insideZoneFootprint(point, zone) && point.y >= zone.aabb.min.y && point.y < zone.aabb.max.y;
}

function reservedByOtherElement(ctx: GenContext, point: GridPoint, ownerId: string): boolean {
  for (const zone of ctx.zones) {
    if (zone.id === ownerId) continue;
    if (insideZoneBody(point, zone)) return true;
    if (
      insideZoneFootprint(point, zone) &&
      point.y >= zone.floorY &&
      point.y < zone.floorY + HEADROOM_LAYERS
    ) {
      return true;
    }
  }

  for (const connector of ctx.connectors) {
    if (connector.id === ownerId) continue;
    for (const cell of connector.cells) {
      if (point.x === cell.x && point.y === cell.y && point.z === cell.z) return true;
      if (
        connector.kind !== 'ladder' &&
        connector.kind !== 'shaft' &&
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

export const solidifyPass: GenerationPass = {
  id: 'solidify',
  run(ctx): void {
    for (const zone of ctx.zones) {
      if (zone.support === 'ground') {
        for (let z = zone.aabb.min.z + ctx.params.cliffInset; z < zone.aabb.max.z - ctx.params.cliffInset; z += 1) {
          for (let x = zone.aabb.min.x + ctx.params.cliffInset; x < zone.aabb.max.x - ctx.params.cliffInset; x += 1) {
            for (let y = 1; y < zone.floorY - 1; y += 1) {
              const cell = { x, y, z };
              if (!reservedByOtherElement(ctx, cell, zone.id)) ctx.grid.set(cell, 'cliff');
            }
          }
        }
      }

      const y = zone.floorY - 1;
      for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
        for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
          const cell = { x, y, z };
          if (!reservedByOtherElement(ctx, cell, zone.id)) ctx.grid.set(cell, 'platform');
        }
      }
    }
  },
};
