import type {
  AgentSpec,
  Connector,
  Diagnostic,
  DioramaLayout,
  GridDimensions,
  GridPoint,
  LayoutLock,
  Marker,
  MissionGraph,
  ProgressionReport,
  ValidationIssue,
  VoxelGrid,
  Zone,
} from '../core';

export interface ValidationScene {
  dims: GridDimensions;
  grid: VoxelGrid;
  zones: Zone[];
  connectors: Connector[];
  locks: LayoutLock[];
  markers: Marker[];
  agent: AgentSpec;
  mission: MissionGraph;
}

export interface DoorOwner {
  lockId?: string;
  shortcutId?: string;
  connectorId: string;
}

export interface WalkNode {
  key: string;
  point: GridPoint;
  zoneId?: string;
  openLocks: string[];
  closedLocks: string[];
  openShortcuts: string[];
  closedShortcuts: string[];
  connectorIds: string[];
}

export interface WalkEdge {
  from: string;
  to: string;
  kind: 'walk' | 'climb' | 'jump' | 'drop' | 'shortcut';
  connectorId?: string;
  lockId?: string;
  shortcut?: boolean;
}

export interface TraversalGraph {
  mode: 'strict' | 'relaxed';
  nodes: Map<string, WalkNode>;
  edges: Map<string, WalkEdge[]>;
  zoneNodes: Map<string, Set<string>>;
  zones: Map<string, Zone>;
  connectorNodes: Set<string>;
  diagnostics: Diagnostic[];
  entranceKey?: string;
}

export interface LockBreach {
  lockId: string;
  from: GridPoint;
  to: GridPoint;
}

export interface ProgressionSolve {
  report: ProgressionReport;
  reached: Set<string>;
  openLocks: Set<string>;
  openShortcuts: Set<string>;
}

export interface ValidationReport {
  reachable: boolean;
  deadZones: string[];
  deadMarkers: string[];
  deadCells: GridPoint[];
  reachableCells: GridPoint[];
  orphanCells: GridPoint[];
  reachableZoneIds: string[];
  standableZoneIds: string[];
  diagnostics: Diagnostic[];
  progression: ProgressionReport;
  breaches: LockBreach[];
  issues: ValidationIssue[];
}

export type LayoutScene = Pick<DioramaLayout, 'dims' | 'zones' | 'connectors' | 'locks' | 'markers' | 'agent' | 'mission'>;
