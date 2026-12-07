import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS } from '../core';
import type { AgentSpec, DioramaParams, LayoutUnits } from '../core';
import { headroomLayers, stackGapLayers } from '../validation/physics';
import { solveMissionStages } from '../validation/progression';
import { planMission } from './mission';
import type { MissionPlanParams } from './mission';
import { BASE_FLOOR, PLOT_SIZE, PLOT_STRIDE } from './templates';
import type { GenContext, GenerationPass } from './types';

export function availableTierCount(
  params: DioramaParams,
  agent: AgentSpec = DEFAULT_AGENT_SPEC,
  units: LayoutUnits = DEFAULT_UNITS,
): number {
  const fitting = Math.floor(
    (params.heightLayers - headroomLayers(agent, units) - BASE_FLOOR) / params.heightStepLayers,
  ) + 1;
  return Math.max(0, Math.min(params.tierCount, fitting));
}

export function maxColumnZones(
  tierCount: number,
  heightStepLayers: number,
  agent: AgentSpec = DEFAULT_AGENT_SPEC,
  units: LayoutUnits = DEFAULT_UNITS,
): number {
  if (tierCount <= 0) return 0;
  const tierWindow = Math.max(0, Math.ceil(stackGapLayers(agent, units) / heightStepLayers) - 1);
  return Math.ceil(tierCount / (tierWindow + 1));
}

export interface Column {
  index: number;
  plotX: number;
  plotZ: number;
  minX: number;
  minZ: number;
}

export function columns(ctx: GenContext): Column[] {
  let minX = ctx.dims.x;
  let minZ = ctx.dims.z;
  let maxX = 0;
  let maxZ = 0;
  for (let z = 0; z < ctx.dims.z; z += 1) {
    const row = ctx.dims.x * z;
    for (let x = 0; x < ctx.dims.x; x += 1) {
      if (ctx.footprint[x + row] === 0) continue;
      if (x < minX) minX = x;
      if (z < minZ) minZ = z;
      if (x + 1 > maxX) maxX = x + 1;
      if (z + 1 > maxZ) maxZ = z + 1;
    }
  }
  const countX = Math.floor((maxX - minX - PLOT_SIZE) / PLOT_STRIDE) + 1;
  const countZ = Math.floor((maxZ - minZ - PLOT_SIZE) / PLOT_STRIDE) + 1;
  if (countX <= 0 || countZ <= 0) return [];
  const startX = minX + Math.floor((maxX - minX - ((countX - 1) * PLOT_STRIDE + PLOT_SIZE)) / 2);
  const startZ = minZ + Math.floor((maxZ - minZ - ((countZ - 1) * PLOT_STRIDE + PLOT_SIZE)) / 2);
  const result: Column[] = [];
  for (let plotZ = 0; plotZ < countZ; plotZ += 1) {
    for (let plotX = 0; plotX < countX; plotX += 1) {
      const colMinX = startX + plotX * PLOT_STRIDE;
      const colMinZ = startZ + plotZ * PLOT_STRIDE;
      let valid = true;
      for (let z = colMinZ; z < colMinZ + PLOT_SIZE && valid; z += 1) {
        const row = ctx.dims.x * z;
        for (let x = colMinX; x < colMinX + PLOT_SIZE; x += 1) {
          if (ctx.footprint[x + row] === 0) {
            valid = false;
            break;
          }
        }
      }
      if (valid) {
        result.push({ index: result.length, plotX, plotZ, minX: colMinX, minZ: colMinZ });
      }
    }
  }
  return result;
}

export function missionPlanControls(ctx: GenContext): MissionPlanParams {
  const tierCount = availableTierCount(ctx.params, ctx.agent);
  const controls: MissionPlanParams = {
    cycleCount: ctx.params.cycleCount,
    lockCount: ctx.params.lockCount,
    tierCount,
  };
  if (maxColumnZones(tierCount, ctx.params.heightStepLayers, ctx.agent) > 1) return controls;

  const available = columns(ctx);
  const coordinates = new Set(available.map((column) => column.plotX * 64 + column.plotZ));
  const hasSquare = available.some((column) =>
    coordinates.has((column.plotX + 1) * 64 + column.plotZ) &&
    coordinates.has(column.plotX * 64 + column.plotZ + 1) &&
    coordinates.has((column.plotX + 1) * 64 + column.plotZ + 1));
  const seen = new Uint8Array(available.length);
  let maxComponent = 0;
  for (let index = 0; index < available.length; index += 1) {
    if (seen[index] !== 0) continue;
    seen[index] = 1;
    const queue = [index];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = available[queue[cursor] as number] as Column;
      for (let other = 0; other < available.length; other += 1) {
        if (seen[other] !== 0) continue;
        const candidate = available[other] as Column;
        if (Math.abs(current.plotX - candidate.plotX) + Math.abs(current.plotZ - candidate.plotZ) !== 1) continue;
        seen[other] = 1;
        queue.push(other);
      }
    }
    maxComponent = Math.max(maxComponent, queue.length);
  }
  return {
    ...controls,
    requireBipartite: true,
    maxNodeCount: maxComponent,
    ...(hasSquare ? {} : { requireAcyclic: true }),
  };
}

export function applyMissionStages(ctx: GenContext): void {
  const solve = solveMissionStages(ctx.mission);
  if (!solve.reachable) throw new Error('Mission graph progression is not solvable.');
  ctx.missionStages = new Map(solve.stages);
}

export const planPass: GenerationPass = {
  id: 'plan',
  run(ctx: GenContext): void {
    const plan = planMission(ctx.rng, missionPlanControls(ctx));
    ctx.mission = plan.graph;
    ctx.appliedPatterns = plan.appliedPatterns;
    ctx.diagnostics.push(...plan.diagnostics);
    applyMissionStages(ctx);
  },
};
