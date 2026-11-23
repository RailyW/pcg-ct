import { gridToWorld } from '../core';
import type { DioramaLayout, WorldPoint } from '../core';
import { MeshBuilder } from './mesh-builder';
import type { MeshData, WalkSurface } from './types';

export type NavigationEdge = 'north' | 'east' | 'south' | 'west';

export interface NavigationQuad {
  surface: WalkSurface;
  points: [WorldPoint, WorldPoint, WorldPoint, WorldPoint];
  openEdges: NavigationEdge[];
}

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

const EDGE_NEIGHBORS: Record<NavigationEdge, { x: number; z: number }> = {
  north: { x: 0, z: -1 },
  east: { x: 1, z: 0 },
  south: { x: 0, z: 1 },
  west: { x: -1, z: 0 },
};

const EDGES = Object.keys(EDGE_CORNERS) as NavigationEdge[];

function columnKey(x: number, z: number): string {
  return `${x},${z}`;
}

function sharesEdge(surface: WalkSurface, other: WalkSurface, edge: NavigationEdge): boolean {
  return EDGE_CORNERS[edge].every((corner) => {
    const offset = CORNER_OFFSETS[corner] as { x: number; z: number };
    const x = surface.support.x + offset.x;
    const z = surface.support.z + offset.z;
    const otherCorner = CORNER_OFFSETS.findIndex((candidate) =>
      other.support.x + candidate.x === x && other.support.z + candidate.z === z,
    );
    return otherCorner >= 0 && Math.abs((surface.heights[corner] as number) - (other.heights[otherCorner] as number)) <= 1e-9;
  });
}

function connected(
  surface: WalkSurface,
  edge: NavigationEdge,
  columns: ReadonlyMap<string, WalkSurface[]>,
): boolean {
  const neighbor = EDGE_NEIGHBORS[edge];
  const candidates = columns.get(columnKey(surface.support.x + neighbor.x, surface.support.z + neighbor.z)) ?? [];
  return candidates.some((other) => sharesEdge(surface, other, edge));
}

function pointAt(layout: DioramaLayout, surface: WalkSurface, x: number, z: number): WorldPoint {
  const [northwest, southwest, southeast, northeast] = surface.heights;
  const height =
    northwest * (1 - x) * (1 - z) +
    southwest * (1 - x) * z +
    southeast * x * z +
    northeast * x * (1 - z);
  return gridToWorld({ x: surface.support.x + x, y: height, z: surface.support.z + z }, layout.units);
}

function quadAt(
  layout: DioramaLayout,
  surface: WalkSurface,
  openEdges: NavigationEdge[],
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): NavigationQuad {
  return {
    surface,
    openEdges,
    points: [
      pointAt(layout, surface, minX, minZ),
      pointAt(layout, surface, minX, maxZ),
      pointAt(layout, surface, maxX, maxZ),
      pointAt(layout, surface, maxX, minZ),
    ],
  };
}

/**
 * Each cell has an inset center quad and a fixed-width portal per connected edge.
 * Portals meet at identical positions even when the neighboring cell has different open edges.
 */
export function buildNavigationQuads(layout: DioramaLayout, walkSurfaces: WalkSurface[]): NavigationQuad[] {
  const columns = new Map<string, WalkSurface[]>();
  for (const surface of walkSurfaces) {
    const key = columnKey(surface.support.x, surface.support.z);
    const values = columns.get(key) ?? [];
    values.push(surface);
    columns.set(key, values);
  }
  const inset = layout.agent.radius / layout.units.cellSize;
  const result: NavigationQuad[] = [];
  for (const surface of walkSurfaces) {
    const openEdges = EDGES.filter((edge) => !connected(surface, edge, columns));
    result.push(quadAt(layout, surface, openEdges, inset, inset, 1 - inset, 1 - inset));
    for (const edge of EDGES) {
      if (openEdges.includes(edge)) continue;
      switch (edge) {
        case 'north':
          result.push(quadAt(layout, surface, openEdges, inset, 0, 1 - inset, inset));
          break;
        case 'east':
          result.push(quadAt(layout, surface, openEdges, 1 - inset, inset, 1, 1 - inset));
          break;
        case 'south':
          result.push(quadAt(layout, surface, openEdges, inset, 1 - inset, 1 - inset, 1));
          break;
        case 'west':
          result.push(quadAt(layout, surface, openEdges, 0, inset, inset, 1 - inset));
          break;
      }
    }
  }
  return result;
}

export function buildNavigationMesh(layout: DioramaLayout, walkSurfaces: WalkSurface[]): MeshData {
  const builder = new MeshBuilder(true);
  for (const quad of buildNavigationQuads(layout, walkSurfaces)) {
    builder.addQuad(quad.points, [0, 1, 0], true);
  }
  return builder.build();
}
