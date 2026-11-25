import type { Connector } from '../core';
import { validateScene } from '../validation';
import { realizeConnector } from './realize';
import { validationScene } from './scene';
import { pruneIneffectiveShortcuts } from './shortcuts';
import { placementById, type GenContext, type GenerationPass } from './types';

function repairOriginalEdge(ctx: GenContext, deadZoneId: string): boolean {
  const candidates = ctx.unrealized.filter((connector) => connector.from === deadZoneId || connector.to === deadZoneId);
  for (const connector of candidates) {
    const locks = ctx.unrealizedLocks.filter((lock) => lock.connectorId === connector.id);
    ctx.locks.push(...locks);
    if (realizeConnector(ctx, connector, true)) {
      ctx.connectors.push(connector);
      ctx.unrealized = ctx.unrealized.filter((candidate) => candidate.id !== connector.id);
      ctx.unrealizedLocks = ctx.unrealizedLocks.filter((lock) => lock.connectorId !== connector.id);
      ctx.diagnostics.push({ code: 'repair-original-edge', severity: 'info', message: `Restored original mission edge ${connector.from} -> ${connector.to}.` });
      return true;
    }
    ctx.locks = ctx.locks.filter((lock) => lock.connectorId !== connector.id);
  }
  return false;
}

function repairSameStage(ctx: GenContext, deadZoneId: string, reachableZoneIds: readonly string[], repair: number): boolean {
  const dead = ctx.zones.find((zone) => zone.id === deadZoneId);
  if (dead === undefined) return false;
  const candidates = ctx.zones.filter((zone) => zone.stage === dead.stage && reachableZoneIds.includes(zone.id)).sort((left, right) => {
    const a = placementById(ctx, dead.id);
    const leftPlacement = placementById(ctx, left.id);
    const rightPlacement = placementById(ctx, right.id);
    return Math.abs(a.plotX - leftPlacement.plotX) + Math.abs(a.plotZ - leftPlacement.plotZ) -
      Math.abs(a.plotX - rightPlacement.plotX) - Math.abs(a.plotZ - rightPlacement.plotZ) || left.id.localeCompare(right.id);
  });
  for (const target of candidates) {
    const a = placementById(ctx, dead.id);
    const b = placementById(ctx, target.id);
    const plotDistance = Math.abs(a.plotX - b.plotX) + Math.abs(a.plotZ - b.plotZ);
    const connector: Connector = {
      id: `repair_${repair + 1}_${dead.id}_${target.id}`,
      kind: plotDistance === 0 ? 'ladder' : 'bridge',
      from: target.id,
      to: dead.id,
      cells: [],
      dir: plotDistance === 0 ? 'up' : 'east',
      traversal: 'both',
    };
    if (!realizeConnector(ctx, connector)) continue;
    ctx.connectors.push(connector);
    ctx.mission.edges.push({ id: connector.id, from: connector.from, to: connector.to, kind: 'open' });
    ctx.diagnostics.push({ code: 'repair-connection', severity: 'info', message: `Added same-stage repair ${target.id} -> ${dead.id}.` });
    return true;
  }
  return false;
}

export const validatePass: GenerationPass = {
  id: 'validate',
  run(ctx): void {
    pruneIneffectiveShortcuts(ctx);
    for (let repair = 0; repair < ctx.params.maxRepairConnections; repair += 1) {
      const report = validateScene(validationScene(ctx));
      if (report.deadZones.length === 0) break;
      const deadZoneId = report.deadZones[0] as string;
      if (!repairOriginalEdge(ctx, deadZoneId) && !repairSameStage(ctx, deadZoneId, report.reachableZoneIds, repair)) break;
    }
    // Unrealized optional edges stay out of the delivered mission. Their locks
    // were never delivered either, so all references remain exact.
    const unrealizedIds = new Set(ctx.unrealized.map((connector) => connector.id));
    ctx.mission.edges = ctx.mission.edges.filter((edge) => !unrealizedIds.has(edge.id));
    ctx.unrealized = [];
    ctx.unrealizedLocks = [];
    const report = validateScene(validationScene(ctx));
    ctx.validation = { reachable: report.reachable, deadZones: report.deadZones, progression: report.progression };
    ctx.diagnostics.push(...report.diagnostics);
  },
};
