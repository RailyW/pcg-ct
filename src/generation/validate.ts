import { validateScene } from '../validation';
import { validationScene } from './scene';
import type { GenContext, GenerationPass } from './types';

export const validatePass: GenerationPass = {
  id: 'validate',
  run(ctx: GenContext): void {
    const report = validateScene(validationScene(ctx));
    ctx.validationReport = report;
    ctx.validation = {
      reachable: report.reachable,
      deadZones: [...report.deadZones],
      progression: report.progression,
      degradations: ctx.validation.degradations,
      issues: report.issues,
    };
    for (const zone of ctx.zones) {
      const stage = report.progression.zoneStages[zone.id];
      if (stage !== undefined && Number.isFinite(stage)) zone.stage = stage;
    }
  },
};
