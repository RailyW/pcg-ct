export { embedMission, embedPass, embedScore, EMBED_NODE_BUDGET, EMBED_WEIGHTS } from './embed';
export { footprintPass } from './footprint';
export { enclosePass, computeEnclosures, coveredByDefault, enclosureRejection, maximumEnclosureChoice, pruneIneffectiveShortcuts, shortcutsRemainEffective } from './isolation';
export { canCoarselyReach, coarseHorizontalGap, coarseJumpDistance, CoarseWorld } from '../validation/coarse';
export type {
  CoarseCheckpoint,
  CoarseEdge,
  CoarseGate,
  CoarseLock,
  CoarseNode,
  CoarseNodeDraft,
  CoarseNodeKind,
} from '../validation/coarse';
export { buildCoarseWorld, addCoarseConnection, addCoarseZone, coarseLocks, zoneCoarseId } from './coarse';
export type { CoarseDecisions, EnclosureChoiceFor, ZoneEnclosureChoice } from './coarse';
export { createMissionMarkers, markersPass } from './markers';
export { CYCLE_PATTERNS, planInitialMission, planMission } from './mission';
export { availableTierCount, planPass } from './plan';
export {
  GENERATION_PASSES,
  contextToLayout,
  createGenerationContext,
  generateDiorama,
  type GenerationResult,
  type GenerationTrace,
  type PlanAttemptTrace,
  type PassTrace,
} from './pipeline';
export { realizePass } from './realize';
export { shortcutsPass } from './shortcuts';
export { solidifyPass } from './solidify';
export {
  BASE_FLOOR,
  GUTTER,
  PLOT_SIZE,
  PLOT_STRIDE,
  createConnectionTemplates,
  createPort,
  instantiatePlacedConnection,
  placeTemplate,
} from './templates';
export type { ConnectionTemplate, OccupancyBox, PlacedConnection, TemplatePlacement, TemplatePort } from './templates';
export { validatePass } from './validate';
export type {
  ConnectionCandidate,
  EmbedAttemptRecord,
  EmbedPreflightRejection,
  EmbedRejectionCounts,
  EmbedSearchReport,
  EnclosureReport,
  GenContext,
  GenerationHooks,
  GenerationPass,
  PassId,
  StageTimingRecord,
  ZonePlacement,
} from './types';
