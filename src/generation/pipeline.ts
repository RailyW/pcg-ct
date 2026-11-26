import {
  DEFAULT_AGENT_SPEC,
  DEFAULT_UNITS,
  LAYOUT_VERSION,
  VoxelGrid,
  createDioramaParams,
  createRng,
  encodeVoxels,
  validateLayout,
} from '../core';
import type { Degradation, Diagnostic, DioramaLayout, DioramaParams, Rng } from '../core';
import { validateScene, type ValidationReport } from '../validation';
import { solveMissionStages } from '../validation/progression';
import { embedMission, embedPass } from './embed';
import { enclosePass } from './isolation';
import { footprintPass } from './footprint';
import { markersPass } from './markers';
import { planMission, type MissionPlanParams } from './mission';
import { availableTierCount, planPass } from './plan';
import { realizePass } from './realize';
import { shortcutsPass } from './shortcuts';
import { solidifyPass } from './solidify';
import { validatePass } from './validate';
import { validationScene } from './scene';
import type { GenContext, GenerationPass, PassId } from './types';

export const GENERATION_PASSES: readonly GenerationPass[] = [
  footprintPass,
  planPass,
  embedPass,
  shortcutsPass,
  solidifyPass,
  realizePass,
  enclosePass,
  markersPass,
  validatePass,
];

export interface PassTrace {
  id: PassId;
  state: string;
}

export interface GenerationResult {
  layout: DioramaLayout;
  report: ValidationReport;
  diagnostics: Diagnostic[];
  trace: PassTrace[];
}

export function createGenerationContext(seed: string, overrides: Partial<DioramaParams> = {}): GenContext {
  const params = createDioramaParams(overrides);
  const dims = { x: params.width, y: params.heightLayers, z: params.depth };
  return {
    params,
    rng: createRng(seed),
    dims,
    grid: new VoxelGrid(dims),
    footprint: new Uint8Array(params.width * params.depth),
    mission: { nodes: [], edges: [] },
    missionStages: new Map(),
    appliedPatterns: [],
    zones: [],
    placements: new Map(),
    connections: new Map(),
    connectors: [],
    locks: [],
    markers: [],
    diagnostics: [],
    agent: { ...DEFAULT_AGENT_SPEC },
    validation: {
      reachable: false,
      deadZones: [],
      progression: {
        cellStages: [],
        keyOrder: [],
        criticalPath: [],
        zoneStages: {},
        metrics: { cyclomaticNumber: 0, verticalOverlap: 0, shortcutGain: 0, criticalPathRatio: 1 },
      },
      degradations: [],
      issues: [],
    },
  };
}

function snapshot(ctx: GenContext): string {
  return JSON.stringify({
    footprint: Array.from(ctx.footprint).join(''),
    voxels: encodeVoxels(ctx.grid),
    mission: ctx.mission,
    appliedPatterns: ctx.appliedPatterns,
    zones: ctx.zones,
    connectors: ctx.connectors,
    locks: ctx.locks,
    markers: ctx.markers,
    diagnostics: ctx.diagnostics,
    validation: ctx.validation,
  });
}

export function contextToLayout(ctx: GenContext, seed: string): DioramaLayout {
  return validateLayout({
    version: LAYOUT_VERSION,
    seed,
    params: ctx.params,
    units: { ...DEFAULT_UNITS },
    dims: ctx.dims,
    voxels: encodeVoxels(ctx.grid),
    zones: ctx.zones,
    connectors: ctx.connectors,
    locks: ctx.locks,
    markers: ctx.markers,
    agent: ctx.agent,
    mission: ctx.mission,
    validation: ctx.validation,
  });
}

function applyPlan(ctx: GenContext, rng: Rng, controls: MissionPlanParams): void {
  const plan = planMission(rng, controls);
  ctx.mission = plan.graph;
  ctx.appliedPatterns = plan.appliedPatterns;
  ctx.missionStages = new Map(solveMissionStages(ctx.mission).stages);
  ctx.diagnostics.push(...plan.diagnostics);
}

function planAndEmbed(ctx: GenContext): string {
  const initial: MissionPlanParams = {
    cycleCount: ctx.params.cycleCount,
    lockCount: ctx.params.lockCount,
    tierCount: availableTierCount(ctx.params, ctx.agent),
  };
  applyPlan(ctx, ctx.rng, initial);
  const initialPlanState = snapshot(ctx);
  if (embedMission(ctx, ctx.rng)) return initialPlanState;
  const limits = { vista: 0, altRoute: 0, shortcutLoop: 0 };
  for (const feature of Object.keys(limits) as (keyof typeof limits)[]) {
    limits[feature] = ctx.appliedPatterns.filter((id) => id === feature).length;
  }
  const configurations: { controls: MissionPlanParams; degradation: Degradation }[] = [];
  const current = { ...initial, patternLimits: { ...limits } };
  for (const feature of ['vista', 'altRoute', 'shortcutLoop'] as const) {
    while ((current.patternLimits?.[feature] ?? 0) > 0) {
      const requested = current.patternLimits?.[feature] as number;
      current.patternLimits = { ...current.patternLimits, [feature]: requested - 1 };
      configurations.push({
        controls: { ...current, patternLimits: { ...current.patternLimits } },
        degradation: { feature, requested, realized: requested - 1, reason: 'Embedding exceeded the node budget or had no complete solution.' },
      });
    }
  }
  while (current.lockCount > 0) {
    const requested = current.lockCount;
    current.lockCount -= 1;
    configurations.push({
      controls: { ...current, patternLimits: { ...current.patternLimits } },
      degradation: { feature: 'lock', requested, realized: current.lockCount, reason: 'Embedding could not realize the requested lock count.' },
    });
  }
  while (current.cycleCount > 1) {
    const requested = current.cycleCount;
    current.cycleCount -= 1;
    configurations.push({
      controls: { ...current, patternLimits: { ...current.patternLimits } },
      degradation: { feature: 'cycle', requested, realized: current.cycleCount, reason: 'Embedding could not realize the requested cycle count.' },
    });
  }
  for (const [index, attempt] of configurations.entries()) {
    const rng = ctx.rng.fork('degrade').fork(String(index + 1));
    applyPlan(ctx, rng, attempt.controls);
    const attemptPlanState = snapshot(ctx);
    ctx.validation.degradations.push(attempt.degradation);
    if (embedMission(ctx, rng)) return attemptPlanState;
  }
  throw new Error(`Unable to embed mission after explicit degradations within the node budget; params=${JSON.stringify(ctx.params)}.`);
}

export function generateDiorama(seed: string, overrides: Partial<DioramaParams> = {}): GenerationResult {
  const ctx = createGenerationContext(seed, overrides);
  const trace: PassTrace[] = [];
  footprintPass.run(ctx);
  trace.push({ id: 'footprint', state: snapshot(ctx) });
  const planState = planAndEmbed(ctx);
  trace.push({ id: 'plan', state: planState });
  trace.push({ id: 'embed', state: snapshot(ctx) });
  for (const pass of [shortcutsPass, solidifyPass, realizePass, enclosePass, markersPass, validatePass]) {
    pass.run(ctx);
    trace.push({ id: pass.id, state: snapshot(ctx) });
  }
  const report = ctx.validationReport ?? validateScene(validationScene(ctx));
  return { layout: contextToLayout(ctx, seed), report, diagnostics: ctx.diagnostics, trace };
}
