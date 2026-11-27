import type { GenContext, GenerationPass } from './types';

export const solidifyPass: GenerationPass = {
  id: 'solidify',
  run(ctx: GenContext): void {
    for (const zone of ctx.zones) {
      if (zone.support === 'ground') {
        for (let z = zone.aabb.min.z + ctx.params.cliffInset; z < zone.aabb.max.z - ctx.params.cliffInset; z += 1) {
          for (let x = zone.aabb.min.x + ctx.params.cliffInset; x < zone.aabb.max.x - ctx.params.cliffInset; x += 1) {
            for (let y = 1; y < zone.floorY - 1; y += 1) {
              const cell = { x, y, z };
              if (ctx.grid.get(cell) !== 'empty') throw new Error(`Zone ${zone.id} cliff conflicts at ${x},${y},${z}.`);
              ctx.grid.set(cell, 'cliff');
            }
          }
        }
      }
      for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
        for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
          const cell = { x, y: zone.floorY - 1, z };
          const current = ctx.grid.get(cell);
          if (current !== 'empty' && !(zone.support === 'ground' && current === 'base')) {
            throw new Error(`Zone ${zone.id} floor conflicts at ${x},${cell.y},${z}.`);
          }
          ctx.grid.set(cell, 'platform');
        }
      }
    }
  },
};
