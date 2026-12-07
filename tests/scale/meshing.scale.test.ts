import { describe, expect, it } from 'vitest';
import { gridToWorld } from '../../src/core';
import type { DioramaLayout } from '../../src/core';
import { generateDiorama } from '../../src/generation';
import { buildDioramaMesh } from '../../src/meshing';
import { expectConnectorContinuity } from '../helpers/meshing';
import type { DioramaMesh, MeshData, MeshNode } from '../../src/meshing';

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

describe('mesh health seed sweep (scale)', () => {
  it('keeps every adjacent non-vertical connector edge continuous across 20 seeds', () => {
    for (let seedIndex = 0; seedIndex < 20; seedIndex += 1) {
      expectConnectorContinuity(generateDiorama(`mesh-continuity-${seedIndex}`).layout);
    }
  }, 300_000);

  // Moved from tests/meshing.test.ts to keep the fast suite inside its budget;
  // assertions and the 1800s timeout are unchanged.
  it('has no degenerate or inward-wound visual triangles across 200 seeds', () => {
    for (let index = 0; index < 200; index += 1) {
      const { layout } = generateDiorama(`mesh-health-${index}`);
      const bundle = buildDioramaMesh(layout);
      expectConnectorSlopes(bundle, layout);
      for (const mesh of visualMeshes(bundle.root)) expectHealthyMesh(mesh);
      expectHealthyMesh(bundle.collision);
      expectHealthyMesh(bundle.navigation);
    }
  }, 1_800_000);
});
