import type {
  AgentSpec,
  Connector,
  Degradation,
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

import type { PlacedConnection } from './templates';
import type { ValidationReport } from '../validation';
import type { CoarseWorld } from '../validation/coarse';

export type PassId =
  | 'footprint'
  | 'plan'
  | 'embed'
  | 'shortcuts'
  | 'solidify'
  | 'realize'
  | 'enclose'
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

export interface EmbedAttemptRecord {
  index: number;
  status: 'ok' | 'embed' | 'shortcut-count' | 'pattern-shortcut';
  visits: number;
  ms: number;
  embedMs: number;
  degradation?: string;
}

export interface CoarseLockReport {
  edgeId: string;
  stage: number;
  violated: boolean;
}

export interface CoarseReport {
  isolated: boolean;
  locks: CoarseLockReport[];
}

export interface EnclosureReport {
  shortcutRetained: number;
  shortcutPruned: number;
}

export interface EmbedRejectionCounts {
  isolation: number;
  occupied: number;
  noTemplate: number;
}

export type EmbedPreflightRejection = 'capacity' | 'odd-cycle';

export interface EmbedSearchReport {
  visits: number;
  frontierDomainEmpty: number;
  completeCandidatesEmpty: number;
  rejections: EmbedRejectionCounts;
  backjumps: number;
  backjumpLevels: number;
  conflictSets: number;
  conservativeConflictSets: number;
  coveredDropIsolation: number;
  coveredDropSources: Record<string, number>;
  coveredDropLocations: Record<string, number>;
  coveredDropStages: Record<string, number>;
  coveredDropEqualSolidOwners: Record<string, number>;
  f2StructuralRejections: number;
  r3ConflictSets: number;
  r3ConflictSetSize: number;
  r3PathFallbacks: number;
  /** Set when a necessary feasibility check rejected the mission before search. */
  preflightRejection?: EmbedPreflightRejection;
}

export interface StageTimingRecord {
  id: PassId;
  ms: number;
}

/** Observation hooks used by development tooling; they never alter generation. */
export interface GenerationHooks {
  /** Observation-only clock supplied by development tooling; defaults to zero. */
  now?(): number;
  onAttempt?(record: EmbedAttemptRecord): void;
  /** Final CSG verdict, after enclosure minimization, for cross-checks. */
  onCoarseReport?(report: CoarseReport): void;
  /** The same final CSG, exposed read-only for exact-distance cross-checks. */
  onCoarseWorld?(world: CoarseWorld): void;
  /** R3-4 minimization counters, including shortcut-driven enclosure retention. */
  onEnclosureReport?(report: EnclosureReport): void;
  /** Backtrack and rejection counters for one embed search. */
  onEmbedSearch?(report: EmbedSearchReport): void;
  onStageTiming?(record: StageTimingRecord): void;
}

export interface GenContext {
  params: DioramaParams;
  rng: Rng;
  dims: GridDimensions;
  grid: VoxelGrid;
  footprint: Uint8Array;
  mission: MissionGraph;
  missionStages: Map<string, number>;
  appliedPatterns: string[];
  /** Shortfalls of the most recently applied mission plan. */
  planDegradations?: Degradation[];
  zones: Zone[];
  placements: Map<string, ZonePlacement>;
  connections: Map<string, PlacedConnection>;
  connectors: Connector[];
  locks: LayoutLock[];
  markers: Marker[];
  diagnostics: Diagnostic[];
  agent: AgentSpec;
  validation: ValidationSummary;
  validationReport?: ValidationReport;
  /** Resolved by `computeEnclosures` before realize; read by enclose. */
  enclosureDecisions?: Map<string, { kind: Zone['enclosure']; wallHeight: number }>;
  /** Objects kept more enclosed solely to preserve every selected shortcut's gain. */
  enclosureShortcutRetained?: number;
  /** Shortcuts dropped by `computeEnclosures` because their coarse gain fell below two. */
  enclosureShortcutPruned?: number;
  hooks?: GenerationHooks;
  /** Node expansions used by the last embed search; observation only. */
  embedVisits: number;
  /** Preflight rejection of the last embed attempt; observation only. */
  embedPreflightRejection?: EmbedPreflightRejection;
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
