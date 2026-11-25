import {
  DEFAULT_UNITS,
  LAYOUT_VERSION,
  VoxelGrid,
  createDioramaParams,
  createRng,
  encodeVoxels,
  validateLayout,
} from '../core';
import type { Diagnostic, DioramaLayout, DioramaParams } from '../core';
import { validateScene, type ValidationReport } from '../validation';
import { embedPass } from './embed';
import { footprintPass } from './footprint';
import { markersPass } from './markers';
import { planPass } from './plan';
import { realizePass } from './realize';
import { sealPass } from './seal';
import { shortcutsPass } from './shortcuts';
import { solidifyPass } from './solidify';
import { validatePass } from './validate';
import { validationScene } from './scene';
import type { GenContext, GenerationPass, PassId } from './types';

export const GENERATION_PASSES: readonly GenerationPass[] = [
  footprintPass,
  planPass,
  embedPass,
  solidifyPass,
  realizePass,
  shortcutsPass,
  sealPass,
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
    appliedPatterns: [],
    zones: [],
    placements: new Map(),
    connectors: [],
    locks: [],
    unrealized: [],
    unrealizedLocks: [],
    markers: [],
    diagnostics: [],
    agent: {
      height: 1.8,
      radius: 0.3,
      stepHeight: 0.5,
      jumpLayers: 2,
      maxDropLayers: 8,
      jumpHeight: 1.25,
      moveSpeed: 4.5,
      gravity: 30,
    },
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

export function generateDiorama(
  seed: string,
  overrides: Partial<DioramaParams> = {},
): GenerationResult {
  const ctx = createGenerationContext(seed, overrides);
  const trace: PassTrace[] = [];
  for (const pass of GENERATION_PASSES) {
    pass.run(ctx);
    trace.push({ id: pass.id, state: snapshot(ctx) });
  }
  const report = validateScene(validationScene(ctx));
  ctx.validation = { reachable: report.reachable, deadZones: [...report.deadZones], progression: report.progression };
  return {
    layout: contextToLayout(ctx, seed),
    report,
    diagnostics: ctx.diagnostics,
    trace,
  };
}
