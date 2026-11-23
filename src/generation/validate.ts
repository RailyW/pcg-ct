import { validateScene } from '../validation';
import { buildConnectionCandidates, connectionPairKey, createConnector } from './connect';
import { realizeConnector } from './realize';
import type { GenContext, GenerationPass } from './types';

function reportFor(ctx: GenContext) {
  return validateScene({
    dims: ctx.dims,
    grid: ctx.grid,
    zones: ctx.zones,
    connectors: ctx.connectors,
    markers: ctx.markers,
    agent: ctx.agent,
  });
}

export const validatePass: GenerationPass = {
  id: 'validate',
  run(ctx): void {
    let report = reportFor(ctx);
    let repairs = 0;
    const rejectedPairs = new Set<string>();

    while (!report.reachable && repairs < ctx.params.maxRepairConnections) {
      const existingPairs = new Set(
        ctx.connectors.map((connector) => connectionPairKey(connector.from, connector.to)),
      );
      const candidate = buildConnectionCandidates(ctx).find((candidate) => {
        const pair = connectionPairKey(candidate.from, candidate.to);
        if (existingPairs.has(pair) || rejectedPairs.has(pair)) return false;
        const fromReached = report.reachableZoneIds.includes(candidate.from);
        const toReached = report.reachableZoneIds.includes(candidate.to);
        const fromDead = report.deadZones.includes(candidate.from);
        const toDead = report.deadZones.includes(candidate.to);
        return (fromReached && toDead) || (toReached && fromDead);
      });
      if (candidate === undefined) break;

      const connector = createConnector(ctx, candidate, ctx.connectors.length);
      if (!realizeConnector(ctx, connector)) {
        rejectedPairs.add(connectionPairKey(candidate.from, candidate.to));
        ctx.diagnostics.push({
          code: 'repair-route-unavailable',
          severity: 'warning',
          message: `补建连接 ${candidate.from} -> ${candidate.to} 没有安全路线，尝试其他候选。`,
          zoneId: candidate.to,
        });
        continue;
      }
      ctx.connectors.push(connector);
      repairs += 1;
      report = reportFor(ctx);
    }

    ctx.validation = { reachable: report.reachable, deadZones: [...report.deadZones] };
    ctx.diagnostics = [...ctx.diagnostics, ...report.diagnostics];
    if (repairs > 0) {
      ctx.diagnostics.unshift({
        code: 'repair-connections',
        severity: 'info',
        message: `校验后补建了 ${repairs} 条连接，并重新校验最终体素。`,
      });
    }
  },
};
