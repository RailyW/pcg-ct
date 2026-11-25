import type { Connector, Zone } from '../core';
import { shortcutDoorCells } from '../core';
import { buildTraversalGraph, validateScene, walkingDistance } from '../validation';
import { realizeConnector } from './realize';
import { validationScene } from './scene';
import type { GenContext, GenerationPass } from './types';

interface ShortcutCandidate {
  from: Zone;
  to: Zone;
  gain: number;
  distance: number;
}

function samePlot(ctx: GenContext, left: Zone, right: Zone): boolean {
  const a = ctx.placements.get(left.id);
  const b = ctx.placements.get(right.id);
  return a !== undefined && b !== undefined && a.plotX === b.plotX && a.plotZ === b.plotZ;
}

function spatialDistance(left: Zone, right: Zone): number {
  return horizontalGap(left, right);
}

function horizontalGap(left: Zone, right: Zone): number {
  const dx = Math.max(0, left.aabb.min.x - right.aabb.max.x, right.aabb.min.x - left.aabb.max.x);
  const dz = Math.max(0, left.aabb.min.z - right.aabb.max.z, right.aabb.min.z - left.aabb.max.z);
  return Math.max(dx, dz);
}

export function pruneIneffectiveShortcuts(ctx: GenContext): number {
  const report = validateScene(validationScene(ctx));
  const ids = new Set(report.diagnostics.filter((diagnostic) => diagnostic.code === 'ineffective-shortcut').map((diagnostic) => {
    return /^Shortcut (.+) does not/.exec(diagnostic.message)?.[1];
  }).filter((id): id is string => id !== undefined));
  if (ids.size === 0) return 0;
  for (const connector of ctx.connectors) {
    if (!ids.has(connector.id)) continue;
    for (const helper of ctx.connectors.filter((candidate) => candidate.id.startsWith(`${connector.id}_approach_`))) {
      for (const cell of helper.cells) ctx.grid.set(cell, 'empty');
    }
    for (const cell of connector.cells) ctx.grid.set(cell, 'empty');
    for (const cell of shortcutDoorCells(connector)) ctx.grid.set(cell, 'empty');
  }
  ctx.connectors = ctx.connectors.filter((connector) => !ids.has(connector.id) &&
    ![...ids].some((id) => connector.id.startsWith(`${id}_approach_`)));
  ctx.mission.edges = ctx.mission.edges.filter((edge) => !ids.has(edge.id));
  ctx.diagnostics.push({
    code: 'shortcut-pattern-pruned',
    severity: 'warning',
    message: `Removed ${ids.size} shortcuts that did not halve walking distance.`,
  });
  return ids.size;
}

export const shortcutsPass: GenerationPass = {
  id: 'shortcuts',
  run(ctx): void {
    pruneIneffectiveShortcuts(ctx);
    const initialReport = validateScene(validationScene(ctx));
    ctx.diagnostics.push(...initialReport.diagnostics.filter((diagnostic) => diagnostic.code === 'broken-connector'));
    const scene = validationScene(ctx);
    const { graph } = buildTraversalGraph(scene, 'strict');
    const openLocks = new Set(ctx.locks.map((lock) => lock.id));
    const openShortcuts = new Set(ctx.connectors.filter((connector) => connector.shortcut !== undefined).map((connector) => connector.id));
    const existingPairs = new Set(ctx.connectors.map((connector) => [connector.from, connector.to].sort().join('|')));
    const candidates: ShortcutCandidate[] = [];
    for (const from of ctx.zones) {
      for (const to of ctx.zones) {
        if (from.id === to.id || from.role === 'lock' || to.role === 'lock' || from.stage < to.stage || existingPairs.has([from.id, to.id].sort().join('|'))) continue;
        const vertical = samePlot(ctx, from, to) && from.floorY !== to.floorY;
        const horizontal = from.floorY === to.floorY && horizontalGap(from, to) <= 2;
        if (!vertical && !horizontal) continue;
        const distance = walkingDistance(scene, graph, from.id, to.id, openLocks, openShortcuts);
        const spatial = spatialDistance(from, to);
        if (distance === undefined || distance / (spatial + 1) < 4) continue;
        candidates.push({ from, to, gain: distance / (spatial + 1), distance });
      }
    }
    candidates.sort((left, right) => right.gain - left.gain || left.from.id.localeCompare(right.from.id) || left.to.id.localeCompare(right.to.id));
    const usedPlots = new Set<string>();
    let created = 0;
    for (const candidate of candidates) {
      if (created >= ctx.params.shortcutCount) break;
      const fromPlacement = ctx.placements.get(candidate.from.id);
      const toPlacement = ctx.placements.get(candidate.to.id);
      if (fromPlacement === undefined || toPlacement === undefined) continue;
      const plotKeys = [`${fromPlacement.plotX},${fromPlacement.plotZ}`, `${toPlacement.plotX},${toPlacement.plotZ}`];
      if (plotKeys.some((key) => usedPlots.has(key))) continue;
      const connector: Connector = {
        id: `shortcut_auto_${created + 1}`,
        kind: samePlot(ctx, candidate.from, candidate.to) ? 'ladder' : 'bridge',
        from: candidate.from.id,
        to: candidate.to.id,
        cells: [],
        dir: 'up',
        traversal: 'both',
        shortcut: { opensFrom: candidate.from.id },
      };
      if (!realizeConnector(ctx, connector)) {
        ctx.diagnostics.push({ code: 'shortcut-realize', severity: 'warning', message: `Skipped unrealizable shortcut ${connector.from} -> ${connector.to}.` });
        continue;
      }
      ctx.connectors.push(connector);
      const withScene = validationScene(ctx);
      const withGraph = buildTraversalGraph(withScene, 'strict').graph;
      const newDistance = walkingDistance(
        withScene,
        withGraph,
        connector.from,
        connector.to,
        openLocks,
        new Set([...openShortcuts, connector.id]),
      );
      if (newDistance === undefined || newDistance === 0 || candidate.distance / newDistance < 2) {
        ctx.connectors.pop();
        for (const cell of connector.cells) ctx.grid.set(cell, 'empty');
        for (const cell of shortcutDoorCells(connector)) ctx.grid.set(cell, 'empty');
        ctx.diagnostics.push({ code: 'shortcut-ineffective', severity: 'warning', message: `Skipped ineffective shortcut ${connector.from} -> ${connector.to}.` });
        continue;
      }
      ctx.mission.edges.push({
        id: connector.id,
        from: connector.from,
        to: connector.to,
        kind: 'shortcut',
        opensFrom: candidate.from.id,
      });
      plotKeys.forEach((key) => usedPlots.add(key));
      ctx.diagnostics.push({
        code: 'shortcut-created',
        severity: 'info',
        message: `Shortcut ${connector.id} reduces walking distance from ${candidate.distance} to ${newDistance}.`,
      });
      created += 1;
    }
    if (created < ctx.params.shortcutCount) {
      ctx.diagnostics.push({
        code: 'shortcut-budget-unmet',
        severity: 'warning',
        message: `Created ${created} of ${ctx.params.shortcutCount} requested Brogue shortcuts.`,
      });
    }
  },
};
