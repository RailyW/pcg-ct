import { describe, expect, it } from 'vitest';
import { decodeVoxels, shortcutDoorCells } from '../../src/core';
import type { LayoutUnits } from '../../src/core';
import { generateDiorama } from '../../src/generation';
import { buildDioramaMesh } from '../../src/meshing';
import type { MeshData } from '../../src/meshing';
import type { WalkSurface } from '../../src/meshing/types';
import { buildNavigationQuads } from '../../src/meshing/navigation';
import { CollisionWorld } from '../../src/app/collision-world';
import { buildPreviewScene } from '../../src/app/preview-scene';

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

interface OwnedTriangle {
  owner: Point3;
  triangle: Triangle;
  normal: Point3;
}

function triangleOwnerCells(mesh: MeshData, units: LayoutUnits): OwnedTriangle[] {
  const owners: OwnedTriangle[] = [];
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
    const [a, b, c] = triangle;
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
      owner: {
        x: Math.floor(centroid.x - normal.x / length * 0.01 + 1e-4),
        y: Math.floor((centroid.y - normal.y / length * 0.01) / units.layerHeight + 1e-4),
        z: Math.floor(centroid.z - normal.z / length * 0.01 + 1e-4),
      },
      triangle,
      normal: { x: normal.x / length, y: normal.y / length, z: normal.z / length },
    });
  }
  return owners;
}

function walkHeightAt(surface: WalkSurface, point: Point3, units: LayoutUnits): number | undefined {
  const localX = point.x / units.cellSize - surface.support.x;
  const localZ = point.z / units.cellSize - surface.support.z;
  if (localX < -1e-6 || localX > 1 + 1e-6 || localZ < -1e-6 || localZ > 1 + 1e-6) return undefined;
  const x = Math.max(0, Math.min(1, localX));
  const z = Math.max(0, Math.min(1, localZ));
  const [northwest, southwest, southeast, northeast] = surface.heights;
  return (
    (northwest as number) * (1 - x) * (1 - z) +
    (southwest as number) * (1 - x) * z +
    (southeast as number) * x * z +
    (northeast as number) * x * (1 - z)
  ) * units.layerHeight;
}

function matchesWalkSurface(
  owned: OwnedTriangle,
  surface: WalkSurface,
  units: LayoutUnits,
): boolean {
  if (owned.normal.y <= 0) return false;
  if (owned.triangle.some((point) => point.y >= (owned.owner.y + 1) * units.layerHeight)) return false;
  return owned.triangle.every((point) => {
    const height = walkHeightAt(surface, point, units);
    return height !== undefined && Math.abs(point.y - height) <= 1e-4;
  });
}

function matchesWalkSkirt(
  owned: OwnedTriangle,
  surface: WalkSurface,
  units: LayoutUnits,
): boolean {
  if (Math.abs(owned.normal.y) > 1e-6) return false;
  const x0 = surface.support.x * units.cellSize;
  const x1 = (surface.support.x + 1) * units.cellSize;
  const z0 = surface.support.z * units.cellSize;
  const z1 = (surface.support.z + 1) * units.cellSize;
  const onXBoundary = [x0, x1].some((boundary) =>
    owned.triangle.every((point) => Math.abs(point.x - boundary) <= 1e-6) &&
    Math.abs(owned.normal.z) <= 1e-6 && Math.abs(owned.normal.x) > 0 &&
    owned.triangle.every((point) => point.z >= z0 - 1e-6 && point.z <= z1 + 1e-6));
  const onZBoundary = [z0, z1].some((boundary) =>
    owned.triangle.every((point) => Math.abs(point.z - boundary) <= 1e-6) &&
    Math.abs(owned.normal.x) <= 1e-6 && Math.abs(owned.normal.z) > 0 &&
    owned.triangle.every((point) => point.x >= x0 - 1e-6 && point.x <= x1 + 1e-6));
  if (!onXBoundary && !onZBoundary) return false;
  const bottom = surface.support.y * units.layerHeight;
  let touchesSurface = false;
  for (const point of owned.triangle) {
    const height = walkHeightAt(surface, point, units);
    if (height === undefined || point.y < bottom - 1e-4 || point.y > height + 1e-4) return false;
    if (Math.abs(point.y - height) <= 1e-4) touchesSurface = true;
  }
  return touchesSurface;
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
      const doorOwners = new Map<string, string>();
      for (const lock of layout.locks) {
        for (const cell of lock.cells) doorOwners.set(`${cell.x},${cell.y},${cell.z}`, lock.connectorId);
      }
      for (const connector of layout.connectors) {
        if (connector.shortcut === undefined) continue;
        for (const cell of shortcutDoorCells(
          connector,
          layout.zones,
          Math.ceil(layout.agent.stepHeight / layout.units.layerHeight),
          layout.connectors.filter((part) => part.edgeId === connector.edgeId),
        )) {
          doorOwners.set(`${cell.x},${cell.y},${cell.z}`, connector.id);
        }
      }
      const doorSlopeTriangles: { owned: OwnedTriangle; surface: WalkSurface; walkTop: boolean }[] = [];
      for (const owned of triangleOwnerCells(bundle.collision, layout.units)) {
        const { owner } = owned;
        const key = `${owner.x},${owner.y},${owner.z}`;
        if (!doorCells.has(key)) continue;
        const connectorId = doorOwners.get(key);
        const surface = bundle.walkSurfaces.find((candidate) =>
          candidate.connectorId !== undefined && candidate.connectorId === connectorId &&
          candidate.support.x === owner.x && candidate.support.z === owner.z &&
          (matchesWalkSurface(owned, candidate, layout.units) || matchesWalkSkirt(owned, candidate, layout.units)));
        expect(
          surface,
          `${seed} static triangle in door voxel ${key} has no matching connector walk surface: ${JSON.stringify(owned)}`,
        ).toBeDefined();
        if (surface !== undefined) {
          doorSlopeTriangles.push({ owned, surface, walkTop: matchesWalkSurface(owned, surface, layout.units) });
        }
      }
      for (const node of bundle.root.children) {
        const connectorId = typeof node.extras.connectorId === 'string' ? node.extras.connectorId : undefined;
        if (node.kind !== 'collision' || connectorId === undefined || node.mesh === undefined) continue;
        for (const owned of triangleOwnerCells(node.mesh, layout.units)) {
          const matchesDoorUnderlyingGeometry = bundle.walkSurfaces.some((candidate) =>
            candidate.connectorId === connectorId &&
            candidate.support.x === owned.owner.x && candidate.support.z === owned.owner.z &&
            (matchesWalkSurface(owned, candidate, layout.units) || matchesWalkSkirt(owned, candidate, layout.units)));
          expect(
            matchesDoorUnderlyingGeometry,
            `${seed} ${node.name} dynamic door triangle matched walk top/skirt: ${JSON.stringify(owned)}`,
          ).toBe(false);
        }
      }
      const navQuads = buildNavigationQuads(layout, bundle.walkSurfaces);
      for (const lock of layout.locks) world.setLockOpen(lock.id, true);
      for (const connector of layout.connectors) {
        if (connector.shortcut !== undefined) world.setShortcutOpen(connector.id, true);
      }
      const enabled = world.enabledTriangles();
      for (const surface of new Set(doorSlopeTriangles.map((entry) => entry.surface))) {
        expect(
          doorSlopeTriangles.some((entry) => entry.surface === surface && entry.walkTop),
          `${seed} ${surface.connectorId} has a skirt but no retained walk-top triangle`,
        ).toBe(true);
      }
      for (const { owned, surface, walkTop } of doorSlopeTriangles) {
        const retained = enabled.some((candidate) =>
          [candidate.a, candidate.b, candidate.c].every((point, index) => {
            const expected = owned.triangle[index] as Point3;
            return Math.abs(point.x - expected.x) <= 1e-6 &&
              Math.abs(point.y - expected.y) <= 1e-6 && Math.abs(point.z - expected.z) <= 1e-6;
          }));
        expect(retained, `${seed} removed door-underlying walk surface after dynamic doors opened`).toBe(true);
        if (!walkTop) continue;
        const quad = navQuads.find((candidate) => candidate.surface === surface);
        expect(
          quad !== undefined && 4 - quad.openEdges.length >= 2,
          `${seed} ${surface.connectorId} lacks portals on both sides of its door-underlying slope`,
        ).toBe(true);
      }
      const surfaces = new Map(bundle.walkSurfaces.map((surface) => [
        `${surface.support.x},${surface.support.y},${surface.support.z}`,
        surface,
      ]));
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
