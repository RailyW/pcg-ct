import { describe, expect, it } from 'vitest';
import { gridToWorld } from '../../src/core';
import type { DioramaLayout, WorldPoint } from '../../src/core';
import { generateDiorama } from '../../src/generation';
import { buildDioramaMesh } from '../../src/meshing';
import type { MeshData, WalkSurface } from '../../src/meshing';
import { buildNavigationQuads } from '../../src/meshing/navigation';
import type { NavigationEdge } from '../../src/meshing/navigation';

const CORNER_OFFSETS = [
  { x: 0, z: 0 },
  { x: 0, z: 1 },
  { x: 1, z: 1 },
  { x: 1, z: 0 },
] as const;

const EDGE_CORNERS: Record<NavigationEdge, readonly [number, number]> = {
  north: [0, 3],
  east: [3, 2],
  south: [2, 1],
  west: [1, 0],
};

function pointKey(point: WorldPoint): string {
  return `${point.x.toFixed(5)},${point.y.toFixed(5)},${point.z.toFixed(5)}`;
}

function verticesByKey(mesh: MeshData): Map<string, WorldPoint> {
  const vertices = new Map<string, WorldPoint>();
  for (let index = 0; index < mesh.positions.length; index += 3) {
    const point = {
      x: mesh.positions[index] as number,
      y: mesh.positions[index + 1] as number,
      z: mesh.positions[index + 2] as number,
    };
    vertices.set(pointKey(point), point);
  }
  return vertices;
}

function horizontalDistanceToEdge(
  point: WorldPoint,
  layout: DioramaLayout,
  surface: WalkSurface,
  edge: NavigationEdge,
): number {
  const [first, second] = EDGE_CORNERS[edge].map((corner) => {
    const offset = CORNER_OFFSETS[corner] as { x: number; z: number };
    return gridToWorld({
      x: surface.support.x + offset.x,
      y: surface.heights[corner] as number,
      z: surface.support.z + offset.z,
    }, layout.units);
  }) as [WorldPoint, WorldPoint];
  const dx = second.x - first.x;
  const dz = second.z - first.z;
  const lengthSquared = dx * dx + dz * dz;
  const t = lengthSquared === 0
    ? 0
    : Math.max(0, Math.min(1, ((point.x - first.x) * dx + (point.z - first.z) * dz) / lengthSquared));
  return Math.hypot(point.x - (first.x + t * dx), point.z - (first.z + t * dz));
}

describe('navigation agent-radius inset', () => {
  it('keeps navigation vertices away from every open edge', () => {
    const seeds = ['arch-r3-005', ...Array.from({ length: 9 }, (_, index) => `navigation-inset-${index}`)];
    for (const seed of seeds) {
      const { layout } = generateDiorama(seed);
      const bundle = buildDioramaMesh(layout);
      const vertices = verticesByKey(bundle.navigation);
      const failures: string[] = [];
      for (const quad of buildNavigationQuads(layout, bundle.walkSurfaces)) {
        for (const [corner, point] of quad.points.entries()) {
          const vertex = vertices.get(pointKey(point));
          if (vertex === undefined) throw new Error(`Navigation vertex is missing near ${JSON.stringify(point)}.`);
          for (const edge of quad.openEdges) {
            const distance = horizontalDistanceToEdge(vertex, layout, quad.surface, edge);
            if (distance < layout.agent.radius - 1e-6) {
              failures.push(`${JSON.stringify(quad.surface.support)} corner=${corner} edge=${edge} distance=${distance}`);
            }
          }
        }
      }
      expect(failures.slice(0, 10), seed).toEqual([]);
    }
  }, 300_000);
});
