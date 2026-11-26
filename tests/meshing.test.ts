import { describe, expect, it } from 'vitest';
import { decodeVoxels, gridToWorld, shortcutDoorCells } from '../src/core';
import type { DioramaLayout, GridPoint, LayoutUnits, VoxelGrid } from '../src/core';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh, meshTriangleCount } from '../src/meshing';
import type { DioramaMesh, MeshData, MeshNode } from '../src/meshing';

function padded(index: number): string {
  return String(index).padStart(2, '0');
}

function meeta(mesh: MeshData, units: LayoutUnits): [number, number, number][] {
  const points: [number, number, number][] = [];
  for (let index = 0; index < mesh.indices.length; index += 3) {
    const corners = [0, 1, 2].map((corner) => {
      const offset = (mesh.indices[index + corner] as number) * 3;
      return [
        mesh.positions[offset] as number,
        mesh.positions[offset + 1] as number,
        mesh.positions[offset + 2] as number,
      ] as [number, number, number];
    }) as [number, number, number][];
    const p0 = corners[0] as [number, number, number];
    const p1 = corners[1] as [number, number, number];
    const p2 = corners[2] as [number, number, number];
    const totals = [0, 1, 2].map((axis) =>
      (p0[axis] as number) + (p1[axis] as number) + (p2[axis] as number)
    );
    const centroid = totals.map((total) => total / 3) as [number, number, number];
    const first = [0, 1, 2].map((axis) => (p1[axis] as number) - (p0[axis] as number));
    const second = [0, 1, 2].map((axis) => (p2[axis] as number) - (p0[axis] as number));
    const normal = [
      (first[1] as number) * (second[2] as number) - (first[2] as number) * (second[1] as number),
      (first[2] as number) * (second[0] as number) - (first[0] as number) * (second[2] as number),
      (first[0] as number) * (second[1] as number) - (first[1] as number) * (second[0] as number),
    ];
    const length = Math.hypot(...normal) || 1;
    points.push([
      Math.floor(centroid[0] - (normal[0] as number) / length * 0.01 + 1e-4),
      Math.floor((centroid[1] - (normal[1] as number) / length * 0.01) / units.layerHeight + 1e-4),
      Math.floor(centroid[2] - (normal[2] as number) / length * 0.01 + 1e-4),
    ]);
  }
  return points;
}

function isDoor(grid: VoxelGrid, cell: readonly [number, number, number]): boolean {
  const point = { x: cell[0], y: cell[1], z: cell[2] };
  if (point.x < 0 || point.y < 0 || point.z < 0 ||
    point.x >= grid.dims.x || point.y >= grid.dims.y || point.z >= grid.dims.z) return false;
  return grid.get(point) === 'door';
}

function nodeByName(bundle: DioramaMesh, name: string): MeshNode | undefined {
  return bundle.root.children.find((node) => node.name === name);
}

function allNodes(node: MeshNode): MeshNode[] {
  return [node, ...node.children.flatMap(allNodes)];
}

function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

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
      if (connector.kind === 'drop') {
        expect(node, `${connector.id} must not generate an entity`).toBeUndefined();
        continue;
      }
      expect(node?.extras).toMatchObject({ kind: connector.kind, id: connector.id, from: connector.from, to: connector.to });
      if (connector.kind === 'ladder' || connector.kind === 'shaft') {
        expect(node?.extras.endpoints).toHaveLength(2);
      }
    }

    const grid = decodeVoxels(layout.voxels, layout.dims);
    for (const [index, lock] of layout.locks.entries()) {
      const name = `Door_${padded(index + 1)}`;
      const door = nodeByName(bundle, name);
      expect(door?.kind).toBe('door');
      expect(door?.voxelKind).toBe('door');
      expect(door?.mesh).toBeDefined();
      expect(door?.extras).toMatchObject({
        kind: 'door',
        id: lock.id,
        lockId: lock.id,
        keyId: lock.keyId,
        color: lock.color,
        connectorId: lock.connectorId,
      });
      expect(door?.extras.gridCells).toEqual(lock.cells);
      const collision = nodeByName(bundle, `${name}-colonly`);
      expect(collision?.kind).toBe('collision');
      expect(collision?.mesh).toBeDefined();
      expect(collision?.extras).toMatchObject({
        kind: 'collision',
        lockId: lock.id,
        keyId: lock.keyId,
        connectorId: lock.connectorId,
      });
      expect(collision?.extras.gridCells).toEqual(lock.cells);
      expect(meshTriangleCount(collision?.mesh as MeshData)).toBeGreaterThan(0);
    }

    let shortcutIndex = 0;
    for (const connector of layout.connectors) {
      if (connector.shortcut === undefined) continue;
      const cells = shortcutDoorCells(connector).filter((cell) => grid.get(cell) === 'door');
      if (cells.length === 0) continue;
      shortcutIndex += 1;
      const name = `Door_Shortcut_${padded(shortcutIndex)}`;
      const door = nodeByName(bundle, name);
      expect(door?.kind).toBe('door');
      expect(door?.extras).toMatchObject({
        kind: 'door',
        connectorId: connector.id,
        opensFrom: connector.shortcut.opensFrom,
      });
      const collision = nodeByName(bundle, `${name}-colonly`);
      expect(collision?.kind).toBe('collision');
      expect(collision?.extras).toMatchObject({
        kind: 'collision',
        connectorId: connector.id,
        opensFrom: connector.shortcut.opensFrom,
      });
      expect(collision?.mesh).toBeDefined();
    }

    const markers = bundle.root.children.find((node) => node.kind === 'markers');
    const markerNames = (markers?.children ?? []).map((node) => node.name);
    expect(new Set(markerNames).size).toBe(markerNames.length);
    for (const [index, marker] of layout.markers.entries()) {
      const node = markers?.children[index];
      expect(node?.extras.id).toBe(marker.id);
      if (marker.kind === 'key') expect(node?.extras.keyId).toBe(marker.keyId);
    }

    const wallCells: GridPoint[] = [];
    for (let z = 0; z < layout.dims.z; z += 1) {
      for (let y = 0; y < layout.dims.y; y += 1) {
        for (let x = 0; x < layout.dims.x; x += 1) {
          const point = { x, y, z };
          if (grid.get(point) === 'wall') wallCells.push(point);
        }
      }
    }
    const wallNodes = bundle.root.children.filter((node) => node.kind === 'wall');
    const wallNodeCells = wallNodes.flatMap((node) =>
      (node.extras.gridCells as GridPoint[]).map(cellKey),
    );
    expect(wallNodeCells.sort()).toEqual(wallCells.map(cellKey).sort());
    for (const node of wallNodes) {
      expect(node.name).toMatch(/^Wall_\d+$/);
      expect(node.extras).toMatchObject({ kind: 'wall' });
      expect(node.voxelKind).toBe('wall');
    }

    // Static collision must never contain door voxels; each door owns its own node.
    const staticOwners = meeta(bundle.collision, layout.units);
    expect(staticOwners.filter((cell) => isDoor(grid, cell))).toEqual([]);

    const visual = allNodes(bundle.root).filter((node) => node.kind === 'door');
    expect(visual).toHaveLength(layout.locks.length + layout.connectors.filter((connector) => {
      if (connector.shortcut === undefined) return false;
      return shortcutDoorCells(connector).some((cell) => grid.get(cell) === 'door');
    }).length);
  }, 60000);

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
        // Drops are standing-space links, never walk supports.
        if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') continue;
        for (const cell of connector.cells) {
          const surface = surfaces.get(`${cell.x},${cell.y},${cell.z}`);
          if (surface === undefined) {
            // A connector cell may legitimately have no surface when another
            // realized connector passes through its capsule headroom. Assert that
            // the omission is explained by a blocker instead of a seam bug.
            const headroomLayers = Math.ceil(layout.agent.height / layout.units.layerHeight);
            const blocked = cell.y + 1 + headroomLayers > layout.dims.y || Array.from(
              { length: headroomLayers },
              (_, offset) => grid.get({ x: cell.x, y: cell.y + 1 + offset, z: cell.z }),
            ).some((kind) => kind !== 'empty' && kind !== 'door');
            expect(blocked, `${layout.seed} ${connector.id} lost ${JSON.stringify(cell)} without a headroom blocker`).toBe(true);
            continue;
          }
          for (const [dx, dz, own, neighbor] of [
            [1, 0, [2, 3], [1, 0]],
            [0, 1, [1, 2], [0, 3]],
          ] as const) {
            const other = connector.cells.find((candidate) =>
              candidate.x === cell.x + dx && candidate.z === cell.z + dz && Math.abs(candidate.y - cell.y) <= 1,
            );
            if (other === undefined) continue;
            const next = surfaces.get(`${other.x},${other.y},${other.z}`);
            // Both endpoints must be standable for a seam to exist; blocked cells
            // were already asserted above when visited as the current cell.
            if (next === undefined) continue;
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
  }, 300_000);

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
