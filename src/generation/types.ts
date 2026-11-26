import type {
  AgentSpec,
  Connector,
  Diagnostic,
  DioramaParams,
  Direction,
  GridDimensions,
  LayoutLock,
  Marker,
  MissionGraph,
  Rng,
  ValidationSummary,
  VoxelGrid,
  Zone,
} from '../core';

export type PassId =
  | 'footprint'
  | 'plan'
  | 'embed'
  | 'solidify'
  | 'realize'
  | 'shortcuts'
  | 'seal'
  | 'markers'
  | 'validate';

export interface ZonePlacement {
  zoneId: string;
  plotX: number;
  plotZ: number;
  verticalSide?: Extract<Direction, 'north' | 'south' | 'east' | 'west'>;
}

export interface ConnectionCandidate {
  id: string;
  from: string;
  to: string;
}

export interface GenContext {
  params: DioramaParams;
  rng: Rng;
  dims: GridDimensions;
  grid: VoxelGrid;
  footprint: Uint8Array;
  mission: MissionGraph;
  appliedPatterns: string[];
  zones: Zone[];
  placements: Map<string, ZonePlacement>;
  connectors: Connector[];
  locks: LayoutLock[];
  unrealized: Connector[];
  unrealizedLocks: LayoutLock[];
  markers: Marker[];
  diagnostics: Diagnostic[];
  agent: AgentSpec;
  validation: ValidationSummary;
}

export interface GenerationPass {
  id: PassId;
  run(ctx: GenContext): void;
}

export function zoneById(ctx: GenContext, zoneId: string): Zone {
  const zone = ctx.zones.find((candidate) => candidate.id === zoneId);
  if (zone === undefined) throw new Error(`Unknown generated zone ${zoneId}.`);
  return zone;
}

export function placementById(ctx: GenContext, zoneId: string): ZonePlacement {
  const placement = ctx.placements.get(zoneId);
  if (placement === undefined) throw new Error(`Missing placement for zone ${zoneId}.`);
  return placement;
}
