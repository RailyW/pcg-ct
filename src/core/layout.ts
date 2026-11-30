import type { MissionGraph, MissionNodeRole } from './mission';

export const LAYOUT_VERSION = 2 as const;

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
  'door',
  'wall',
] as const;
export type VoxelKind = (typeof VOXEL_KINDS)[number];

export const CONNECTOR_KINDS = ['ramp', 'stair', 'bridge', 'ladder', 'shaft', 'drop'] as const;
export type ConnectorKind = (typeof CONNECTOR_KINDS)[number];

export const CONNECTOR_TRAVERSALS = ['both', 'oneWay'] as const;
export type ConnectorTraversal = (typeof CONNECTOR_TRAVERSALS)[number];

export const MARKER_KINDS = ['entrance', 'goal', 'poi', 'key'] as const;
export type MarkerKind = (typeof MARKER_KINDS)[number];

export const ZONE_SUPPORTS = ['ground', 'overhang'] as const;
export type ZoneSupport = (typeof ZONE_SUPPORTS)[number];

export const ZONE_ENCLOSURES = ['none', 'courtyard', 'hall'] as const;
export type ZoneEnclosure = (typeof ZONE_ENCLOSURES)[number];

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
  cycleCount: number;
  lockCount: number;
  shortcutCount: number;
  verticality: number;
  tierCount: number;
  heightStepLayers: number;
  cliffInset: number;
  connectorWidth: number;
  poiCount: number;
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
  role: MissionNodeRole;
  stage: number;
  enclosure: ZoneEnclosure;
}

export interface Connector {
  id: string;
  edgeId: string;
  kind: ConnectorKind;
  /** Mission-edge owners; a horizontal part need not itself connect both Zones. */
  from: string;
  to: string;
  cells: GridPoint[];
  dir: Direction;
  traversal: ConnectorTraversal;
  /** The template's walking corridor is walled and roofed (R3-3). */
  covered: boolean;
  /** Template-provided standable endpoints for ladder/shaft traversal. */
  endpoints?: { lower: GridPoint; upper: GridPoint };
  /** Exact per-edge standing heights for a template-declared sloped profile. */
  profile?: { edgeHeights: number[] };
  /** Exact door-column output on the primary locked/shortcut connector. */
  doorCells?: GridPoint[];
  lockId?: string;
  shortcut?: { opensFrom: string };
}

export interface LayoutLock {
  id: string;
  keyId: string;
  color: number;
  connectorId: string;
  cells: GridPoint[];
}

export interface Marker {
  id: string;
  kind: MarkerKind;
  /** Integer cell above the supporting solid voxel; its y cell must be empty. */
  position: GridPoint;
  keyId?: string;
}

export interface AgentSpec {
  height: number;
  radius: number;
  stepHeight: number;
  jumpLayers: number;
  maxDropLayers: number;
  jumpHeight: number;
  moveSpeed: number;
  gravity: number;
}

export const DEFAULT_AGENT_SPEC: Readonly<AgentSpec> = Object.freeze({
  height: 1.8,
  radius: 0.3,
  stepHeight: 0.5,
  jumpLayers: 2,
  maxDropLayers: 8,
  jumpHeight: 1.25,
  moveSpeed: 4.5,
  gravity: 30,
});

export interface CellStage {
  cell: GridPoint;
  stage: number;
}

export interface ProgressionMetrics {
  cyclomaticNumber: number;
  verticalOverlap: number;
  shortcutGain: number;
  criticalPathRatio: number;
}

export interface ProgressionReport {
  cellStages: CellStage[];
  keyOrder: string[];
  criticalPath: GridPoint[];
  zoneStages: Record<string, number>;
  metrics: ProgressionMetrics;
}

export interface ValidationIssue {
  code: 'unreachable' | 'lock-bypass' | 'one-way-trap' | 'key-behind-lock' | 'ineffective-shortcut';
  message: string;
  cells?: GridPoint[];
}

export interface Degradation {
  feature: 'vista' | 'altRoute' | 'shortcutLoop' | 'lock' | 'cycle' | 'shortcut';
  requested: number;
  realized: number;
  reason: string;
}

export interface ValidationSummary {
  reachable: boolean;
  deadZones: string[];
  progression: ProgressionReport;
  degradations: Degradation[];
  issues: ValidationIssue[];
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
  locks: LayoutLock[];
  markers: Marker[];
  agent: AgentSpec;
  mission: MissionGraph;
  validation: ValidationSummary;
}
