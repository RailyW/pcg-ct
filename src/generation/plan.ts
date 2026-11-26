import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS } from '../core';
import type { AgentSpec, DioramaParams, LayoutUnits } from '../core';
import { headroomLayers } from '../validation/physics';
import { solveMissionStages } from '../validation/progression';
import { planMission } from './mission';
import { BASE_FLOOR } from './templates';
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

export function applyMissionStages(ctx: GenContext): void {
  const solve = solveMissionStages(ctx.mission);
  if (!solve.reachable) throw new Error('Mission graph progression is not solvable.');
  ctx.missionStages = new Map(solve.stages);
}

export const planPass: GenerationPass = {
  id: 'plan',
  run(ctx: GenContext): void {
    const plan = planMission(ctx.rng, {
      cycleCount: ctx.params.cycleCount,
      lockCount: ctx.params.lockCount,
      tierCount: availableTierCount(ctx.params, ctx.agent),
    });
    ctx.mission = plan.graph;
    ctx.appliedPatterns = plan.appliedPatterns;
    ctx.diagnostics.push(...plan.diagnostics);
    applyMissionStages(ctx);
  },
};
