import { Triangle, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { decodeVoxels, gridToWorld } from '../../src/core';
import type { DioramaLayout, Marker } from '../../src/core';
import { generateDiorama } from '../../src/generation';
import { buildDioramaMesh } from '../../src/meshing';
import type { MeshData } from '../../src/meshing';
import { buildTraversalGraph } from '../../src/validation';
import type { TraversalGraph } from '../../src/validation';

function markerPoint(marker: Marker, layout: DioramaLayout): Vector3 {
  const point = gridToWorld(
    { x: marker.position.x + 0.5, y: marker.position.y, z: marker.position.z + 0.5 },
    layout.units,
  );
  return new Vector3(point.x, point.y, point.z);
}

function zoneIdForMarker(layout: DioramaLayout, marker: Marker): string {
  return layout.zones.find((zone) =>
    marker.position.y === zone.floorY &&
    marker.position.x >= zone.aabb.min.x && marker.position.x < zone.aabb.max.x &&
    marker.position.z >= zone.aabb.min.z && marker.position.z < zone.aabb.max.z,
  )?.id ?? 'missing';
}

function reachableZonesWithoutVertical(graph: TraversalGraph, from: string): Set<string> {
  const visited = new Set<string>(graph.zoneNodes.get(from) ?? []);
  const queue = [...visited];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index] as string;
    const currentPoint = graph.nodes.get(current)?.point;
    if (currentPoint === undefined) continue;
    for (const edge of graph.edges.get(current) ?? []) {
      // Navigation doors are passable, matching the original test's door model.
      // Only horizontal walks and one-layer steps participate; no vertical links.
      if (edge.kind !== 'walk' && edge.kind !== 'shortcut') continue;
      const targetPoint = graph.nodes.get(edge.to)?.point;
      if (targetPoint === undefined || Math.abs(targetPoint.y - currentPoint.y) > 1 || visited.has(edge.to)) continue;
      visited.add(edge.to);
      queue.push(edge.to);
    }
  }
  return new Set([...graph.zoneNodes.entries()]
    .filter(([, nodes]) => [...nodes].some((node) => visited.has(node)))
    .map(([zoneId]) => zoneId));
}

function navigationGraph(mesh: MeshData): { triangles: Triangle[]; adjacency: Set<number>[] } {
  const vertices = Array.from({ length: mesh.positions.length / 3 }, (_, index) => new Vector3(
    mesh.positions[index * 3] as number,
    mesh.positions[index * 3 + 1] as number,
    mesh.positions[index * 3 + 2] as number,
  ));
  const triangles: Triangle[] = [];
  const edges = new Map<string, number[]>();
  for (let index = 0; index < mesh.indices.length; index += 3) {
    const ids = [mesh.indices[index], mesh.indices[index + 1], mesh.indices[index + 2]] as const;
    const triangleIndex = triangles.length;
    triangles.push(new Triangle(vertices[ids[0] as number], vertices[ids[1] as number], vertices[ids[2] as number]));
    for (const [left, right] of [[0, 1], [1, 2], [2, 0]] as const) {
      const a = ids[left] as number;
      const b = ids[right] as number;
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      const values = edges.get(key) ?? [];
      values.push(triangleIndex);
      edges.set(key, values);
    }
  }
  const adjacency = Array.from({ length: triangles.length }, () => new Set<number>());
  for (const values of edges.values()) {
    for (const left of values) for (const right of values) {
      if (left !== right) adjacency[left]?.add(right);
    }
  }
  return { triangles, adjacency };
}

function nearestTriangle(triangles: Triangle[], point: Vector3): number {
  let nearest = -1;
  let distance = Number.POSITIVE_INFINITY;
  const target = new Vector3();
  for (const [index, triangle] of triangles.entries()) {
    triangle.closestPointToPoint(point, target);
    const candidate = target.distanceToSquared(point);
    if (candidate < distance) {
      distance = candidate;
      nearest = index;
    }
  }
  return nearest;
}

describe('navigation shared-edge graph', () => {
  it('reaches every non-ladder marker across 10 export acceptance seeds', () => {
    for (let seed = 0; seed < 10; seed += 1) {
      const { layout } = generateDiorama(`godot-${String(seed).padStart(3, '0')}`);
      const bundle = buildDioramaMesh(layout);
      const { triangles, adjacency } = navigationGraph(bundle.navigation);
      const entrance = layout.markers.find((marker) => marker.kind === 'entrance');
      if (entrance === undefined) throw new Error('Missing entrance.');
      const traversal = buildTraversalGraph({
        dims: layout.dims,
        grid: decodeVoxels(layout.voxels, layout.dims),
        zones: layout.zones,
        connectors: layout.connectors,
        locks: layout.locks,
        markers: layout.markers,
        agent: layout.agent,
        mission: layout.mission,
      }, 'strict');
      const expectedZones = reachableZonesWithoutVertical(traversal, zoneIdForMarker(layout, entrance));
      const start = nearestTriangle(triangles, markerPoint(entrance, layout));
      const reached = new Set([start]);
      const queue = [start];
      for (let index = 0; index < queue.length; index += 1) {
        for (const neighbor of adjacency[queue[index] as number] ?? []) {
          if (!reached.has(neighbor)) {
            reached.add(neighbor);
            queue.push(neighbor);
          }
        }
      }
      for (const marker of layout.markers) {
        const expected = expectedZones.has(zoneIdForMarker(layout, marker));
        const target = nearestTriangle(triangles, markerPoint(marker, layout));
        expect(
          reached.has(target),
          `${layout.seed} ${marker.id} nav/G_min reachability mismatch (G_min=${expected})`,
        ).toBe(expected);
      }
    }
  }, 300_000);
});
