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
import type { GenerationHooks } from './types';
import { validateScene, type ValidationReport } from '../validation';
import { solveMissionStages } from '../validation/progression';
import { buildCoarseWorld, coarseLocks } from './coarse';
import { embedMission, embedPass } from './embed';
import { enclosePass } from './isolation';
import { footprintPass } from './footprint';
import { markersPass } from './markers';
import { planMission, type MissionPlanParams } from './mission';
import { availableTierCount, planPass } from './plan';
import { realizePass } from './realize';
import { selectShortcuts, shortcutsPass, type ShortcutSelectionStatus } from './shortcuts';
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

export interface PlanAttemptTrace {
  index: number;
  status: ShortcutSelectionStatus | 'embed';
  plan: string;
  controls: MissionPlanParams;
  degradation?: Degradation;
  planDegradations: Degradation[];
}

export interface GenerationTrace {
  /** Final successful plan; identical to the `plan` entry in `passes`. */
  plan: string;
  passes: PassTrace[];
  attempts: PlanAttemptTrace[];
}

export interface GenerationResult {
  layout: DioramaLayout;
  report: ValidationReport;
  diagnostics: Diagnostic[];
  trace: GenerationTrace;
}

export function createGenerationContext(
  seed: string,
  overrides: Partial<DioramaParams> = {},
  hooks?: GenerationHooks,
): GenContext {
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
    planDegradations: [],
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
    embedVisits: 0,
    ...(hooks === undefined ? {} : { hooks }),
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
  ctx.planDegradations = plan.degradations;
  ctx.missionStages = new Map(solveMissionStages(ctx.mission).stages);
  ctx.diagnostics.push(...plan.diagnostics);
}

const TERMINAL_FALLBACK_REASON =
  'Terminal fallback: no requested mission plan was embeddable; emitted a minimal entrance-to-goal layout.';

/**
 * The last-resort plan: two Zones and one open edge. It carries no patterns
 * and no locks, but it is always recorded as an explicit degradation rather
 * than pretending the requested structure was realized.
 */
function applyTerminalPlan(ctx: GenContext): void {
  ctx.mission = {
    nodes: [
      { id: 'zone_000', role: 'entrance', progress: 0, tier: 0 },
      { id: 'zone_001', role: 'goal', progress: 0, tier: 0 },
    ],
    edges: [{ id: 'edge_001_open', from: 'zone_000', to: 'zone_001', kind: 'open' }],
  };
  ctx.appliedPatterns = [];
  ctx.planDegradations = [];
  ctx.missionStages = new Map(solveMissionStages(ctx.mission).stages);
  ctx.validation.degradations.push({
    feature: 'cycle',
    requested: ctx.params.cycleCount,
    realized: 0,
    reason: TERMINAL_FALLBACK_REASON,
  });
  if (ctx.params.lockCount > 0) {
    ctx.validation.degradations.push({
      feature: 'lock',
      requested: ctx.params.lockCount,
      realized: 0,
      reason: TERMINAL_FALLBACK_REASON,
    });
  }
  ctx.diagnostics.push({
    code: 'embed-terminal-fallback',
    severity: 'warning',
    message: 'Requested mission patterns could not be embedded; generated a minimal entrance-to-goal layout.',
  });
}

interface CoarsePlanResult {
  plan: string;
  embed: string;
  shortcuts: string;
}

interface PlanAttempt {
  status: ShortcutSelectionStatus | 'embed';
  plan: string;
  embed?: string;
  shortcuts?: string;
}

function planEmbedAndShortcuts(ctx: GenContext, attempts: PlanAttemptTrace[]): CoarsePlanResult {
  const initial: MissionPlanParams = {
    cycleCount: ctx.params.cycleCount,
    lockCount: ctx.params.lockCount,
    tierCount: availableTierCount(ctx.params, ctx.agent),
  };
  let attemptIndex = 0;
  const attempt = (rng: Rng, controls: MissionPlanParams, degradation?: Degradation, terminal = false): PlanAttempt => {
    const index = (attemptIndex += 1);
    if (terminal) applyTerminalPlan(ctx);
    else applyPlan(ctx, rng, controls);
    const plan = snapshot(ctx);
    const planDegradations = [...(ctx.planDegradations ?? [])];
    const attemptTrace = {
      index: attempts.length,
      plan,
      controls: {
        ...controls,
        ...(controls.patternLimits === undefined ? {} : { patternLimits: { ...controls.patternLimits } }),
      },
      ...(degradation === undefined ? {} : { degradation: { ...degradation } }),
      planDegradations: planDegradations.map((shortfall) => ({ ...shortfall })),
    };
    if (degradation !== undefined) ctx.validation.degradations.push(degradation);
    const embedStarted = ctx.hooks?.now?.() ?? 0;
    const embedded = embedMission(ctx, rng);
    const embedMs = (ctx.hooks?.now?.() ?? 0) - embedStarted;
    ctx.hooks?.onStageTiming?.({ id: 'embed', ms: embedMs });
    if (!embedded) {
      ctx.hooks?.onAttempt?.({
        index,
        status: 'embed',
        visits: ctx.embedVisits,
        ms: embedMs,
        embedMs,
        ...(degradation === undefined ? {} : { degradation: degradation.feature }),
      });
      attempts.push({ ...attemptTrace, status: 'embed' });
      return { status: 'embed', plan };
    }
    const embed = snapshot(ctx);
    const selection = selectShortcuts(ctx);
    if (selection.status === 'shortcut-count') {
      // A shortfall is a recorded outcome, not a planning failure: keep the
      // layout with the shortcuts that could be realized instead of retrying.
      ctx.validation.degradations.push({
        feature: 'shortcut',
        requested: ctx.params.shortcutCount,
        realized: selection.selected,
        reason: 'Not enough independent shortcut edges could be selected under the fixed generation rules.',
      });
    }
    ctx.hooks?.onAttempt?.({
      index,
      status: selection.status,
      visits: ctx.embedVisits,
      ms: (ctx.hooks?.now?.() ?? 0) - embedStarted,
      embedMs,
      ...(degradation === undefined ? {} : { degradation: degradation.feature }),
    });
    const effective = selection.status === 'shortcut-count' ? 'ok' : selection.status;
    attempts.push({ ...attemptTrace, status: effective });
    if (effective === 'ok') {
      // Plan shortfalls are recorded where the plan is produced. A retry that
      // already degraded the same feature owns the record for this attempt.
      for (const shortfall of planDegradations) {
        if (shortfall.feature !== degradation?.feature) ctx.validation.degradations.push(shortfall);
      }
    }
    return {
      status: effective,
      plan,
      embed,
      shortcuts: snapshot(ctx),
    };
  };

  const first = attempt(ctx.rng, initial);
  if (first.status === 'ok') {
    return { plan: first.plan, embed: first.embed as string, shortcuts: first.shortcuts as string };
  }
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
        degradation: { feature, requested, realized: requested - 1, reason: 'Embedding or shortcut selection failed under the fixed generation rules.' },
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
  const firstConfiguration = first.status === 'pattern-shortcut'
    ? configurations.findIndex((configuration) => configuration.degradation.feature === 'shortcutLoop')
    : 0;
  for (let index = Math.max(0, firstConfiguration); index < configurations.length; index += 1) {
    const configuration = configurations[index] as { controls: MissionPlanParams; degradation: Degradation };
    const rng = ctx.rng.fork('degrade').fork(String(index + 1));
    const result = attempt(rng, configuration.controls, configuration.degradation);
    if (result.status === 'ok') {
      return { plan: result.plan, embed: result.embed as string, shortcuts: result.shortcuts as string };
    }
  }
  const terminal = attempt(
    ctx.rng.fork('degrade').fork('terminal'),
    {
      cycleCount: 0,
      lockCount: 0,
      tierCount: initial.tierCount,
      patternLimits: { vista: 0, altRoute: 0, shortcutLoop: 0 },
    },
    undefined,
    true,
  );
  if (terminal.status === 'ok') {
    return { plan: terminal.plan, embed: terminal.embed as string, shortcuts: terminal.shortcuts as string };
  }
  const preflight = ctx.embedPreflightRejection === undefined
    ? ''
    : `; the terminal preflight rejected even the minimal layout: ${ctx.embedPreflightRejection}`;
  throw new Error(`Unable to embed mission and select shortcuts after explicit degradations within the node budget${preflight}; params=${JSON.stringify(ctx.params)}.`);
}

export function generateDiorama(
  seed: string,
  overrides: Partial<DioramaParams> = {},
  hooks?: GenerationHooks,
): GenerationResult {
  const ctx = createGenerationContext(seed, overrides, hooks);
  const passes: PassTrace[] = [];
  const attempts: PlanAttemptTrace[] = [];
  footprintPass.run(ctx);
  passes.push({ id: 'footprint', state: snapshot(ctx) });
  const coarse = planEmbedAndShortcuts(ctx, attempts);
  passes.push({ id: 'plan', state: coarse.plan });
  passes.push({ id: 'embed', state: coarse.embed });
  passes.push({ id: 'shortcuts', state: coarse.shortcuts });
  for (const pass of [solidifyPass, realizePass, enclosePass, markersPass, validatePass]) {
    const started = ctx.hooks?.now?.() ?? 0;
    pass.run(ctx);
    ctx.hooks?.onStageTiming?.({ id: pass.id, ms: (ctx.hooks?.now?.() ?? 0) - started });
    passes.push({ id: pass.id, state: snapshot(ctx) });
  }
  if (ctx.hooks?.onCoarseReport !== undefined || ctx.hooks?.onCoarseWorld !== undefined) {
    const world = buildCoarseWorld(ctx, {
      enclosure: ctx.enclosureDecisions ?? new Map(ctx.zones.map((zone) => [zone.id, { kind: zone.enclosure, wallHeight: 0 }])),
      covered: new Set([...ctx.connections.values()]
        .filter((connection) => connection.placement.covered === true)
        .map((connection) => connection.placement.edge.id)),
    });
    const locks = coarseLocks(ctx);
    ctx.hooks.onCoarseWorld?.(world);
    ctx.hooks.onCoarseReport?.({
      isolated: world.allLocksIsolated(),
      locks: locks.map((lock, index) => ({
        edgeId: lock.id,
        stage: lock.stage,
        violated: world.isViolated(index),
      })),
    });
  }
  const report = ctx.validationReport ?? validateScene(validationScene(ctx));
  return {
    layout: contextToLayout(ctx, seed),
    report,
    diagnostics: ctx.diagnostics,
    trace: { plan: coarse.plan, passes, attempts },
  };
}
