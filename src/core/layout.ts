export const LAYOUT_VERSION = 1 as const;

export const VOXEL_KINDS = [
  'empty',
  'base',
  'platform',
  'cliff',
  'ramp',
  'stair',
  'bridge',
  'ladder',
  'shaft',
] as const;
export type VoxelKind = (typeof VOXEL_KINDS)[number];

export const CONNECTOR_KINDS = ['ramp', 'stair', 'bridge', 'ladder', 'shaft'] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

export const MARKER_KINDS = ['entrance', 'goal', 'poi'] as const;
export type MarkerKind = (typeof MARKER_KINDS)[number];

export const ZONE_SUPPORTS = ['ground', 'overhang'] as const;
export type ZoneSupport = (typeof ZONE_SUPPORTS)[number];

export const DIRECTIONS = ['north', 'south', 'east', 'west', 'up', 'down'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export interface GridPoint {
  x: number;
  y: number;
  z: number;
}

export interface WorldPoint {
  x: number;
  y: number;
  z: number;
}

export interface GridDimensions {
  x: number;
  y: number;
  z: number;
}

export interface LayoutUnits {
  cellSize: 1;
  layerHeight: 0.5;
  up: 'Y';
}

export interface DioramaParams {
  width: number;
  depth: number;
  heightLayers: number;
  edgeRoughness: number;
  zoneCount: number;
  tierCount: number;
  heightStepLayers: number;
  cliffInset: number;
  bridgeCount: number;
  connectorWidth: number;
  poiCount: number;
  maxRepairConnections: number;
}

export interface SerializedVoxels {
  encoding: 'rle';
  kinds: VoxelKind[];
  data: string;
}

export interface Aabb {
  min: GridPoint;
  max: GridPoint;
}

export interface Zone {
  id: string;
  tier: number;
  aabb: Aabb;
  floorY: number;
  support: ZoneSupport;
}

export interface Connector {
  id: string;
  kind: ConnectorKind;
  from: string;
  to: string;
  cells: GridPoint[];
  dir: Direction;
}

export interface Marker {
  id: string;
  kind: MarkerKind;
  /** Integer cell above the supporting solid voxel; its y cell must be empty. */
  position: GridPoint;
}

export interface AgentSpec {
  height: number;
  radius: number;
  stepHeight: number;
}

export interface ValidationSummary {
  reachable: boolean;
  deadZones: string[];
}

export interface DioramaLayout {
  version: typeof LAYOUT_VERSION;
  seed: string;
  params: DioramaParams;
  units: LayoutUnits;
  dims: GridDimensions;
  voxels: SerializedVoxels;
  zones: Zone[];
  connectors: Connector[];
  markers: Marker[];
  agent: AgentSpec;
  validation: ValidationSummary;
}
