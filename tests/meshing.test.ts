import { describe, expect, it } from 'vitest';
import { decodeVoxels, gridToWorld } from '../src/core';
import type { DioramaLayout } from '../src/core';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh, meshTriangleCount } from '../src/meshing';
import type { DioramaMesh, MeshData, MeshNode } from '../src/meshing';

function visualMeshes(node: MeshNode): MeshData[] {
  const own = node.mesh !== undefined && node.kind !== 'collision' && node.kind !== 'navigation'
    ? [node.mesh]
    : [];
  return [...own, ...node.children.flatMap(visualMeshes)];
}

function expectHealthyMesh(mesh: MeshData): void {
  expect(mesh.positions.length).toBe(mesh.normals.length);
  expect(mesh.indices.length % 3).toBe(0);
  for (const values of [mesh.positions, mesh.normals]) {
    expect(values.every((value) => Number.isFinite(value))).toBe(true);
  }
  for (let index = 0; index < mesh.indices.length; index += 3) {
    const offsets = [mesh.indices[index], mesh.indices[index + 1], mesh.indices[index + 2]] as const;
    if (offsets.some((offset) => offset === undefined)) throw new Error('Incomplete triangle index.');
    const points = offsets.map((offset) => {
      const base = (offset as number) * 3;
      return [
        mesh.positions[base] as number,
        mesh.positions[base + 1] as number,
        mesh.positions[base + 2] as number,
      ] as const;
    });
    const first = [0, 1, 2].map((axis) =>
      ((points[1] as readonly [number, number, number])[axis] as number) - ((points[0] as readonly [number, number, number])[axis] as number),
    ) as [number, number, number];
    const second = [0, 1, 2].map((axis) =>
      ((points[2] as readonly [number, number, number])[axis] as number) - ((points[0] as readonly [number, number, number])[axis] as number),
    ) as [number, number, number];
    const cross = [
      (first[1] as number) * (second[2] as number) - (first[2] as number) * (second[1] as number),
      (first[2] as number) * (second[0] as number) - (first[0] as number) * (second[2] as number),
      (first[0] as number) * (second[1] as number) - (first[1] as number) * (second[0] as number),
    ];
    const area = Math.hypot(...cross);
    expect(area, `degenerate triangle at index ${index}`).toBeGreaterThan(1e-9);
    const normal = [0, 1, 2].map((axis) =>
      offsets.reduce<number>((sum, offset) => sum + (mesh.normals[(offset as number) * 3 + axis] as number), 0) / 3,
    );
    const alignment = cross.reduce<number>((sum, value, axis) => sum + value * (normal[axis] as number), 0);
    expect(alignment, `triangle winding does not match outward normal at ${index}`).toBeGreaterThan(0);
  }
}

function expectConnectorSlopes(bundle: DioramaMesh, layout: DioramaLayout): void {
  for (const surface of bundle.walkSurfaces) {
    if (!surface.smooth) continue;
    const { x, z } = surface.support;
    const points = [
      gridToWorld({ x, y: surface.heights[0], z }, layout.units),
      gridToWorld({ x, y: surface.heights[1], z: z + 1 }, layout.units),
      gridToWorld({ x: x + 1, y: surface.heights[2], z: z + 1 }, layout.units),
      gridToWorld({ x: x + 1, y: surface.heights[3], z }, layout.units),
    ] as const;
    const options = [
      [[0, 1, 2], [0, 2, 3]],
      [[0, 1, 3], [1, 2, 3]],
    ] as const;
    const slopes = options.map((triangles) => Math.max(...triangles.map(([a, b, c]) => {
      const first = points[b].x - points[a].x;
      const firstY = points[b].y - points[a].y;
      const firstZ = points[b].z - points[a].z;
      const second = points[c].x - points[a].x;
      const secondY = points[c].y - points[a].y;
      const secondZ = points[c].z - points[a].z;
      const cross = {
        x: firstY * secondZ - firstZ * secondY,
        y: firstZ * second - first * secondZ,
        z: first * secondY - firstY * second,
      };
      expect(Math.abs(cross.y)).toBeGreaterThan(0);
      return Math.hypot(cross.x, cross.z) / Math.abs(cross.y);
    })));
    expect(
      Math.min(...slopes),
      `${layout.seed} steep connector surface at ${JSON.stringify(surface.support)}: ${JSON.stringify(surface.heights)}`,
    ).toBeLessThanOrEqual(0.500001);
  }
}

describe('semantic greedy meshing', () => {
  it('reduces the default voxel-box triangle count by more than 60 percent', () => {
    const { layout } = generateDiorama('garden-001');
    const bundle = buildDioramaMesh(layout);
    const reduction = 1 - bundle.visualTriangles / bundle.voxelBoxTriangles;
    console.log(`MESH_STATS ${JSON.stringify({
      visualTriangles: bundle.visualTriangles,
      voxelBoxTriangles: bundle.voxelBoxTriangles,
      reduction,
      navigationTriangles: meshTriangleCount(bundle.navigation),
      collisionTriangles: meshTriangleCount(bundle.collision),
    })}`);
    expect(reduction).toBeGreaterThanOrEqual(0.6);
    expect(bundle.root.children.map((node) => node.name)).toContain('Collision-colonly');
    expect(bundle.root.children.map((node) => node.name)).toContain('NavMesh-navmesh');
    for (const zone of layout.zones) {
      const node = bundle.root.children.find((candidate) => candidate.extras.id === zone.id);
      expect(node?.extras).toMatchObject({ kind: 'zone', id: zone.id, tier: zone.tier });
    }
    for (const connector of layout.connectors) {
      const node = bundle.root.children.find((candidate) => candidate.extras.id === connector.id);
      expect(node?.extras).toMatchObject({ kind: connector.kind, id: connector.id, from: connector.from, to: connector.to });
      if (connector.kind === 'ladder' || connector.kind === 'shaft') {
        expect(node?.extras.endpoints).toHaveLength(2);
      }
    }
  });

  it('keeps every adjacent non-vertical connector edge continuous and gently sloped', () => {
    for (let seedIndex = 0; seedIndex < 20; seedIndex += 1) {
      const { layout } = generateDiorama(`mesh-continuity-${seedIndex}`);
      const bundle = buildDioramaMesh(layout);
      const surfaces = new Map(bundle.walkSurfaces.map((surface) => [
        `${surface.support.x},${surface.support.y},${surface.support.z}`,
        surface,
      ]));
      const grid = decodeVoxels(layout.voxels, layout.dims);
      for (const connector of layout.connectors) {
        if (connector.kind === 'ladder' || connector.kind === 'shaft') continue;
        for (const cell of connector.cells) {
          const surface = surfaces.get(`${cell.x},${cell.y},${cell.z}`);
          expect(surface, `${connector.id} lacks a walk surface`).toBeDefined();
          for (const [dx, dz, own, neighbor] of [
            [1, 0, [2, 3], [1, 0]],
            [0, 1, [1, 2], [0, 3]],
          ] as const) {
            const other = connector.cells.find((candidate) =>
              candidate.x === cell.x + dx && candidate.z === cell.z + dz && Math.abs(candidate.y - cell.y) <= 1,
            );
            if (other === undefined) continue;
            const next = surfaces.get(`${other.x},${other.y},${other.z}`);
            expect(next).toBeDefined();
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
  });

  it('has no degenerate or inward-wound visual triangles across 200 seeds', () => {
    for (let index = 0; index < 200; index += 1) {
      const { layout } = generateDiorama(`mesh-health-${index}`);
      const bundle = buildDioramaMesh(layout);
      expectConnectorSlopes(bundle, layout);
      for (const mesh of visualMeshes(bundle.root)) expectHealthyMesh(mesh);
      expectHealthyMesh(bundle.collision);
      expectHealthyMesh(bundle.navigation);
    }
  }, 60000);
});
