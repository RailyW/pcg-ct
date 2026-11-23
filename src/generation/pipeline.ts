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
import { connectPass } from './connect';
import { footprintPass } from './footprint';
import { markersPass } from './markers';
import { massingPass } from './massing';
import { realizePass } from './realize';
import { solidifyPass } from './solidify';
import { validatePass } from './validate';
import type { GenContext, GenerationPass, PassId } from './types';

export const GENERATION_PASSES: readonly GenerationPass[] = [
  footprintPass,
  massingPass,
  solidifyPass,
  connectPass,
  realizePass,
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
    zones: [],
    placements: new Map(),
    connectors: [],
    markers: [],
    diagnostics: [],
    agent: { height: 1.8, radius: 0.3, stepHeight: 0.5 },
    validation: { reachable: false, deadZones: [] },
  };
}

function snapshot(ctx: GenContext): string {
  return JSON.stringify({
    footprint: Array.from(ctx.footprint).join(''),
    voxels: encodeVoxels(ctx.grid),
    zones: ctx.zones,
    connectors: ctx.connectors,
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
    markers: ctx.markers,
    agent: ctx.agent,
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
  const report = validateScene({
    dims: ctx.dims,
    grid: ctx.grid,
    zones: ctx.zones,
    connectors: ctx.connectors,
    markers: ctx.markers,
    agent: ctx.agent,
  });
  ctx.validation = { reachable: report.reachable, deadZones: [...report.deadZones] };
  return {
    layout: contextToLayout(ctx, seed),
    report,
    diagnostics: ctx.diagnostics,
    trace,
  };
}
