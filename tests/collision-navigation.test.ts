import { describe, expect, it } from 'vitest';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh } from '../src/meshing';
import type { MeshData } from '../src/meshing';

interface Point3 {
  x: number;
  y: number;
  z: number;
}

type Triangle = readonly [Point3, Point3, Point3];

interface HeightField {
  triangles: Triangle[];
  buckets: Map<string, number[]>;
}

function heightField(mesh: MeshData): HeightField {
  const triangles: Triangle[] = [];
  const buckets = new Map<string, number[]>();
  const point = (index: number): Point3 => ({
    x: mesh.positions[index * 3] as number,
    y: mesh.positions[index * 3 + 1] as number,
    z: mesh.positions[index * 3 + 2] as number,
  });
  for (let index = 0; index < mesh.indices.length; index += 3) {
    const triangle = [
      point(mesh.indices[index] as number),
      point(mesh.indices[index + 1] as number),
      point(mesh.indices[index + 2] as number),
    ] as const;
    const triangleIndex = triangles.length;
    triangles.push(triangle);
    const minX = Math.floor(Math.min(...triangle.map((vertex) => vertex.x)) - 1e-5);
    const maxX = Math.floor(Math.max(...triangle.map((vertex) => vertex.x)) + 1e-5);
    const minZ = Math.floor(Math.min(...triangle.map((vertex) => vertex.z)) - 1e-5);
    const maxZ = Math.floor(Math.max(...triangle.map((vertex) => vertex.z)) + 1e-5);
    for (let x = minX; x <= maxX; x += 1) {
      for (let z = minZ; z <= maxZ; z += 1) {
        const key = `${x},${z}`;
        const values = buckets.get(key) ?? [];
        values.push(triangleIndex);
        buckets.set(key, values);
      }
    }
  }
  return { triangles, buckets };
}

function heightsAt(field: HeightField, x: number, z: number): number[] {
  const heights: number[] = [];
  for (const index of field.buckets.get(`${Math.floor(x)},${Math.floor(z)}`) ?? []) {
    const [a, b, c] = field.triangles[index] as Triangle;
    const denominator = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
    if (Math.abs(denominator) <= 1e-10) continue;
    const weightA = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / denominator;
    const weightB = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / denominator;
    const weightC = 1 - weightA - weightB;
    if (weightA < -1e-5 || weightB < -1e-5 || weightC < -1e-5) continue;
    heights.push(weightA * a.y + weightB * b.y + weightC * c.y);
  }
  return heights;
}

function closest(heights: number[], target: number): number | undefined {
  let result: number | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const height of heights) {
    const candidate = Math.abs(height - target);
    if (candidate < distance) {
      distance = candidate;
      result = height;
    }
  }
  return result;
}

describe('collision and navigation surface contract', () => {
  it('matches walk heights and preserves capsule headroom at corners and centers across 200 seeds', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      const { layout } = generateDiorama(`collision-navigation-${seed}`);
      const bundle = buildDioramaMesh(layout);
      const collision = heightField(bundle.collision);
      const navigation = heightField(bundle.navigation);
      const failures: string[] = [];
      for (const surface of bundle.walkSurfaces) {
        const { x, z } = surface.support;
        const size = layout.units.cellSize;
        const layer = layout.units.layerHeight;
        const epsilon = size * 1e-4;
        const samples = [
          { x: x * size + epsilon, z: z * size + epsilon, expected: surface.heights[0] * layer, label: 'NW' },
          { x: x * size + epsilon, z: (z + 1) * size - epsilon, expected: surface.heights[1] * layer, label: 'SW' },
          { x: (x + 1) * size - epsilon, z: (z + 1) * size - epsilon, expected: surface.heights[2] * layer, label: 'SE' },
          { x: (x + 1) * size - epsilon, z: z * size + epsilon, expected: surface.heights[3] * layer, label: 'NE' },
          { x: (x + 0.5) * size, z: (z + 0.5) * size, expected: surface.heights.reduce((sum, height) => sum + height, 0) * layer / 4, label: 'center' },
        ];
        for (const sample of samples) {
          const navigationHeight = closest(heightsAt(navigation, sample.x, sample.z), sample.expected);
          if (navigationHeight === undefined) {
            failures.push(`missing navigation at ${JSON.stringify(surface.support)} ${sample.label}`);
            continue;
          }
          const collisionHeights = heightsAt(collision, sample.x, sample.z);
          const collisionHeight = closest(collisionHeights, navigationHeight);
          const difference = collisionHeight === undefined ? Number.POSITIVE_INFINITY : Math.abs(collisionHeight - navigationHeight);
          const ceiling = collisionHeights
            .filter((height) => height > navigationHeight + 0.02)
            .reduce<number>((minimum, height) => Math.min(minimum, height), Number.POSITIVE_INFINITY);
          const clearance = ceiling - navigationHeight;
          if (difference > 0.050001 || clearance < layout.agent.height - 1e-4) {
            if (failures.length < 5) failures.push(
              `${JSON.stringify(surface.support)} ${sample.label}: nav=${navigationHeight.toFixed(4)} collision=${collisionHeight?.toFixed(4) ?? 'missing'} difference=${difference.toFixed(4)} clearance=${clearance.toFixed(4)}`,
            );
          }
        }
      }
      expect(failures, `collision-navigation-${seed}`).toEqual([]);
    }
  }, 120000);
});
