import { describe, expect, it } from 'vitest';
import { decodeVoxels } from '../src/core';
import type { LayoutUnits } from '../src/core';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh } from '../src/meshing';
import type { MeshData } from '../src/meshing';
import { buildNavigationQuads } from '../src/meshing/navigation';
import { CollisionWorld } from '../src/app/collision-world';
import { buildPreviewScene } from '../src/app/preview-scene';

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

function triangleOwnerCells(mesh: MeshData, units: LayoutUnits): Point3[] {
  const owners: Point3[] = [];
  const point = (index: number): Point3 => ({
    x: mesh.positions[index * 3] as number,
    y: mesh.positions[index * 3 + 1] as number,
    z: mesh.positions[index * 3 + 2] as number,
  });
  for (let index = 0; index < mesh.indices.length; index += 3) {
    const [a, b, c] = [
      point(mesh.indices[index] as number),
      point(mesh.indices[index + 1] as number),
      point(mesh.indices[index + 2] as number),
    ] as const;
    const centroid = {
      x: (a.x + b.x + c.x) / 3,
      y: (a.y + b.y + c.y) / 3,
      z: (a.z + b.z + c.z) / 3,
    };
    const first = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
    const second = { x: c.x - a.x, y: c.y - a.y, z: c.z - a.z };
    const normal = {
      x: first.y * second.z - first.z * second.y,
      y: first.z * second.x - first.x * second.z,
      z: first.x * second.y - first.y * second.x,
    };
    const length = Math.hypot(normal.x, normal.y, normal.z) || 1;
    owners.push({
      x: Math.floor(centroid.x - normal.x / length * 0.01 + 1e-4),
      y: Math.floor((centroid.y - normal.y / length * 0.01) / units.layerHeight + 1e-4),
      z: Math.floor(centroid.z - normal.z / length * 0.01 + 1e-4),
    });
  }
  return owners;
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
      for (const quad of buildNavigationQuads(layout, bundle.walkSurfaces)) {
        const samples = quad.points.map((point, index) => ({
          x: point.x,
          z: point.z,
          expected: point.y,
          label: ['NW', 'SW', 'SE', 'NE'][index] as string,
        }));
        samples.push({
          x: quad.points.reduce((sum, point) => sum + point.x, 0) / 4,
          z: quad.points.reduce((sum, point) => sum + point.z, 0) / 4,
          expected: quad.points.reduce((sum, point) => sum + point.y, 0) / 4,
          label: 'center',
        });
        for (const sample of samples) {
          const navigationHeight = closest(heightsAt(navigation, sample.x, sample.z), sample.expected);
          if (navigationHeight === undefined) {
            failures.push(`missing navigation at ${JSON.stringify(quad.surface.support)} ${sample.label}`);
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
              `${JSON.stringify(quad.surface.support)} ${sample.label}: nav=${navigationHeight.toFixed(4)} collision=${collisionHeight?.toFixed(4) ?? 'missing'} difference=${difference.toFixed(4)} clearance=${clearance.toFixed(4)}`,
            );
          }
        }
      }
      expect(failures, `collision-navigation-${seed}`).toEqual([]);
    }
  }, 1_800_000);

  it('keeps doors out of static collision while navigation stays open through them', () => {
    for (const seed of ['garden-001', 'v2-batch-0', 'godot-000']) {
      const { layout } = generateDiorama(seed);
      const bundle = buildDioramaMesh(layout);
      const scene = buildPreviewScene(layout);
      const world = new CollisionWorld(layout, scene.bundle, scene.doors, scene.wallCells);
      for (const lock of layout.locks) {
        const closedCount = world.enabledTriangles().length;
        const doorCount = world.doorStates().find((door) => door.lockId === lock.id)?.triangleCount ?? 0;
        expect(doorCount).toBeGreaterThan(0);
        world.setLockOpen(lock.id, true);
        expect(world.enabledTriangles().length).toBe(closedCount - doorCount);
        world.setLockOpen(lock.id, false);
        expect(world.enabledTriangles().length).toBe(closedCount);
      }
      const grid = decodeVoxels(layout.voxels, layout.dims);
      const doorCells = new Set<string>();
      for (let z = 0; z < layout.dims.z; z += 1) {
        for (let y = 0; y < layout.dims.y; y += 1) {
          for (let x = 0; x < layout.dims.x; x += 1) {
            if (grid.get({ x, y, z }) === 'door') doorCells.add(`${x},${y},${z}`);
          }
        }
      }
      for (const owner of triangleOwnerCells(bundle.collision, layout.units)) {
        expect(doorCells.has(`${owner.x},${owner.y},${owner.z}`), `${seed} static collision owns a door voxel`).toBe(false);
      }
      const surfaces = new Map(bundle.walkSurfaces.map((surface) => [
        `${surface.support.x},${surface.support.y},${surface.support.z}`,
        surface,
      ]));
      const navQuads = buildNavigationQuads(layout, bundle.walkSurfaces);
      for (const [index, lock] of layout.locks.entries()) {
        const column = [...lock.cells].sort((left, right) => left.y - right.y);
        const bottom = column[0] as { x: number; y: number; z: number };
        const support = { x: bottom.x, y: bottom.y - 1, z: bottom.z };
        expect(
          surfaces.get(`${support.x},${support.y},${support.z}`),
          `${seed} lock ${lock.id} has no nav surface below its door`,
        ).toBeDefined();
        const doorQuad = navQuads.find((quad) =>
          quad.surface.support.x === support.x &&
          quad.surface.support.y === support.y &&
          quad.surface.support.z === support.z,
        );
        expect(doorQuad).toBeDefined();
        // The doorway must join at least one neighbouring surface, otherwise the
        // nav mesh would report a permanent break at an unlockable door.
        expect(doorQuad?.openEdges.length, `${seed} lock ${lock.id} doorway is isolated`).toBeLessThan(4);
        const name = `Door_${String(index + 1).padStart(2, '0')}`;
        const collisionNode = bundle.root.children.find((node) => node.name === `${name}-colonly`);
        expect(collisionNode?.kind).toBe('collision');
        expect(collisionNode?.mesh).toBeDefined();
      }
      for (const connector of layout.connectors) {
        if (connector.kind !== 'drop') continue;
        expect(bundle.walkSurfaces.some((surface) => surface.connectorId === connector.id)).toBe(false);
        for (const cell of connector.cells) {
          expect(surfaces.has(`${cell.x},${cell.y},${cell.z}`)).toBe(false);
        }
      }
    }
  }, 60000);
});
