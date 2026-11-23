import type { GenerationPass } from './types';

export const footprintPass: GenerationPass = {
  id: 'footprint',
  run(ctx): void {
    const { width, depth, edgeRoughness } = ctx.params;
    const rng = ctx.rng.fork('footprint');
    ctx.footprint = new Uint8Array(width * depth);

    for (let z = 0; z < depth; z += 1) {
      for (let x = 0; x < width; x += 1) {
        if (x < 1 || z < 1 || x >= width - 1 || z >= depth - 1) continue;

        const nearestX = x < width / 2 ? 4 : width - 5;
        const nearestZ = z < depth / 2 ? 4 : depth - 5;
        const inCornerQuadrant = (x < 4 || x >= width - 4) && (z < 4 || z >= depth - 4);
        if (inCornerQuadrant && (x - nearestX) ** 2 + (z - nearestZ) ** 2 > 16) continue;

        const outerRing = x === 1 || z === 1 || x === width - 2 || z === depth - 2;
        if (
          outerRing &&
          edgeRoughness > 0 &&
          rng.fork(`edge_${x}_${z}`).next() < edgeRoughness * 0.12
        ) {
          continue;
        }

        ctx.footprint[x + width * z] = 1;
        ctx.grid.set({ x, y: 0, z }, 'base');
      }
    }
  },
};
