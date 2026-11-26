import type { GridPoint, VoxelKind, WorldPoint } from '../core';

export type SolidVoxelKind = Exclude<VoxelKind, 'empty'>;

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

export type MeshNodeKind =
  | 'diorama'
  | 'base'
  | 'zone'
  | 'zone_floor'
  | 'zone_cliff'
  | 'connector'
  | 'door'
  | 'wall'
  | 'markers'
  | 'marker'
  | 'collision'
  | 'navigation';

export interface MeshNode {
  name: string;
  kind: MeshNodeKind;
  extras: Record<string, unknown>;
  voxelKind?: SolidVoxelKind;
  mesh?: MeshData;
  /** Local transform. Geometry vertices use the same world coordinates as Layout. */
  position?: WorldPoint;
  children: MeshNode[];
}

export interface WalkSurface {
  /** Solid voxel below the empty standing cell. */
  support: GridPoint;
  /** Whether this surface belongs to a non-vertical Connector and may smooth its seams. */
  smooth: boolean;
  connectorId?: string;
  /** Connector ids for which this ordinary platform/base cell is a declared endpoint seam. */
  seamConnectorIds: string[];
  /** Top heights at north-west, south-west, south-east and north-east corners, in grid units. */
  heights: [number, number, number, number];
}

export interface DioramaMesh {
  root: MeshNode;
  collision: MeshData;
  navigation: MeshData;
  walkSurfaces: WalkSurface[];
  visualTriangles: number;
  voxelBoxTriangles: number;
}

export function meshTriangleCount(mesh: MeshData): number {
  return mesh.indices.length / 3;
}
