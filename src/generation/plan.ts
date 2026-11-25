import type { DioramaParams } from '../core';
import { planMission } from './mission';
import type { GenContext, GenerationPass } from './types';

export function availableTierCount(params: DioramaParams): number {
  const fitting = Math.floor((params.heightLayers - 6) / 5) + 1;
  return Math.max(1, Math.min(params.tierCount, fitting));
}

export const planPass: GenerationPass = {
  id: 'plan',
  run(ctx: GenContext): void {
    const tierCount = availableTierCount(ctx.params);
    const lockCount = Math.min(ctx.params.lockCount, Math.max(0, tierCount - 2), ctx.params.cycleCount);
    if (lockCount < ctx.params.lockCount) {
      ctx.diagnostics.push({
        code: 'plan-lock-cap',
        severity: 'warning',
        message: `The available ${tierCount} tiers and ${ctx.params.cycleCount} cycles support ${lockCount} of ${ctx.params.lockCount} requested locks.`,
      });
    }
    const plan = planMission(ctx.rng, {
      cycleCount: ctx.params.cycleCount,
      lockCount,
      tierCount,
    });
    ctx.mission = plan.graph;
    ctx.appliedPatterns = plan.appliedPatterns;
    ctx.diagnostics.push(...plan.diagnostics);
  },
};
