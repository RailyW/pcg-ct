import { expect } from 'vitest';
import { decodeVoxels, type DioramaLayout } from '../../src/core';
import { buildDioramaMesh } from '../../src/meshing';

export function expectConnectorContinuity(layout: DioramaLayout): void {
  const bundle = buildDioramaMesh(layout);
  const surfaces = new Map(bundle.walkSurfaces.map((surface) => [
    `${surface.support.x},${surface.support.y},${surface.support.z}`,
    surface,
  ]));
  const grid = decodeVoxels(layout.voxels, layout.dims);
  for (const connector of layout.connectors) {
    // Drops are standing-space links, never walk supports.
    if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') continue;
    for (const cell of connector.cells) {
      const surface = surfaces.get(`${cell.x},${cell.y},${cell.z}`);
      expect(surface, `${layout.seed} ${connector.id} lost walking surface ${JSON.stringify(cell)}`).toBeDefined();
      for (const [dx, dz, own, neighbor] of [
        [1, 0, [2, 3], [1, 0]],
        [0, 1, [1, 2], [0, 3]],
      ] as const) {
        const other = connector.cells.find((candidate) =>
          candidate.x === cell.x + dx && candidate.z === cell.z + dz && Math.abs(candidate.y - cell.y) <= 1,
        );
        if (other === undefined) continue;
        const next = surfaces.get(`${other.x},${other.y},${other.z}`);
        expect(next, `${layout.seed} ${connector.id} lost adjacent walking surface ${JSON.stringify(other)}`).toBeDefined();
        for (let edge = 0; edge < 2; edge += 1) {
          expect(
            surface?.heights[own[edge] as number],
            `${layout.seed} ${connector.id} ${JSON.stringify(cell)} -> ${JSON.stringify(other)}`,
          ).toBe(next?.heights[neighbor[edge] as number]);
        }
      }
      expect(grid.get(cell)).toBe(connector.kind);
    }
  }
}
