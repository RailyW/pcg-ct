import { DEFAULT_UNITS } from '../core';
import type { GridPoint, MissionEdge, Zone, ZoneEnclosure } from '../core';
import { CoarseWorld, canCoarselyReach } from '../validation/coarse';
import { headroomLayers } from '../validation/physics';
import type { CoarseDecisions, ZoneEnclosureChoice } from './coarse';
import { searchCovered } from './coverage';
import { buildCoarseWorld, connectionOpeningHeight, enclosureVoxelWrites, zoneCoarseId } from './coarse';
import { connectionWithCoverage } from './templates';
import type { GenContext, GenerationPass } from './types';

export interface EnclosureDecision {
  kind: ZoneEnclosure;
  wallHeight: number;
}

const NONE: ZoneEnclosureChoice = { kind: 'none', wallHeight: 0 };

export function maximumEnclosureChoice(zone: Zone, headroom: number): ZoneEnclosureChoice {
  return zone.stage > 0 ? { kind: 'hall', wallHeight: headroom + 1 } : NONE;
}

export function coveredByDefault(ctx: GenContext): Set<string> {
  const covered = new Set<string>();
  for (const connection of ctx.connections.values()) {
    const { edge, from, to } = connection.placement;
    if (searchCovered(edge, from.stage, to.stage)) covered.add(edge.id);
  }
  return covered;
}

function decisionsFor(
  enclosure: Map<string, ZoneEnclosureChoice>,
  covered: ReadonlySet<string>,
): CoarseDecisions {
  return { enclosure, covered: new Set(covered) };
}

function worldFor(ctx: GenContext, decisions: CoarseDecisions): CoarseWorld {
  return buildCoarseWorld(ctx, decisions);
}

function shortcutGain(world: CoarseWorld, edge: MissionEdge, open: ReadonlySet<string>): number {
  if (edge.opensFrom === undefined) return 0;
  const from = zoneCoarseId(edge.opensFrom);
  const to = zoneCoarseId(edge.to);
  const before = world.walkDistance(from, to, new Set([...open].filter((id) => id !== edge.id)));
  const after = world.walkDistance(from, to, open);
  if (!Number.isFinite(before) || !Number.isFinite(after) || after <= 0) return 0;
  return before / after;
}

export function shortcutsRemainEffective(world: CoarseWorld, ctx: Pick<GenContext, 'mission'>): boolean {
  const shortcuts = ctx.mission.edges.filter((edge) => edge.kind === 'shortcut');
  const open = new Set(shortcuts.map((edge) => edge.id));
  return shortcuts.every((edge) => shortcutGain(world, edge, open) >= 2);
}

export function enclosureRejection(world: CoarseWorld, ctx: Pick<GenContext, 'mission'>): 'lock' | 'shortcut' | undefined {
  if (!world.allLocksIsolated()) return 'lock';
  if (!shortcutsRemainEffective(world, ctx)) return 'shortcut';
  return undefined;
}

/** Extra shortcuts are named after the zone pair they join; pattern shortcuts are not. */
function isExtraShortcut(edge: MissionEdge): boolean {
  return edge.id.startsWith('edge_shortcut_');
}

/**
 * R4-5: enclose can leave a shortcut worth less than the factor of two it was
 * selected for. Drop the weakest such shortcut instead of searching for a
 * replacement; each removal is reported as a degradation by `computeEnclosures`.
 */
export function pruneIneffectiveShortcuts(
  ctx: GenContext,
  enclosure: Map<string, ZoneEnclosureChoice>,
  covered: Set<string>,
): number {
  let removed = 0;
  for (;;) {
    const shortcuts = ctx.mission.edges.filter((edge) => edge.kind === 'shortcut');
    if (shortcuts.length === 0) return removed;
    const world = worldFor(ctx, decisionsFor(enclosure, covered));
    const open = new Set(shortcuts.map((edge) => edge.id));
    let weakest: { edge: MissionEdge; gain: number } | undefined;
    for (const edge of shortcuts) {
      const gain = shortcutGain(world, edge, open);
      if (weakest === undefined || gain < weakest.gain ||
        (gain === weakest.gain && edge.id.localeCompare(weakest.edge.id) < 0)) {
        weakest = { edge, gain };
      }
    }
    if (weakest === undefined || weakest.gain >= 2) return removed;
    ctx.mission.edges.splice(ctx.mission.edges.indexOf(weakest.edge), 1);
    ctx.connections.delete(weakest.edge.id);
    covered.delete(weakest.edge.id);
    removed += 1;
  }
}

function shortcutCounts(ctx: GenContext): { extra: number; pattern: number } {
  let extra = 0;
  let pattern = 0;
  for (const edge of ctx.mission.edges) {
    if (edge.kind !== 'shortcut') continue;
    if (isExtraShortcut(edge)) extra += 1;
    else pattern += 1;
  }
  return { extra, pattern };
}

function recordShortcutPruning(
  ctx: GenContext,
  before: { extra: number; pattern: number },
  after: { extra: number; pattern: number },
): void {
  const extra = before.extra - after.extra;
  const pattern = before.pattern - after.pattern;
  if (extra > 0) {
    const reason = `Enclose: removed ${extra} shortcut(s) whose coarse gain fell below 2.`;
    const existing = ctx.validation.degradations.find((degradation) => degradation.feature === 'shortcut');
    if (existing === undefined) {
      ctx.validation.degradations.push({
        feature: 'shortcut',
        requested: ctx.params.shortcutCount,
        realized: after.extra,
        reason,
      });
    } else {
      existing.realized = after.extra;
      existing.reason = `${existing.reason} ${reason}`;
    }
  }
  if (pattern > 0) {
    const requested = ctx.appliedPatterns.filter((id) => id === 'shortcutLoop').length;
    ctx.validation.degradations.push({
      feature: 'shortcutLoop',
      requested,
      realized: requested - pattern,
      reason: 'Enclose: removed pattern shortcut(s) whose coarse gain fell below 2.',
    });
  }
}

function threatenedHeight(
  ctx: GenContext,
  decisions: CoarseDecisions,
  zone: Zone,
  headroom: number,
): number {
  const world = worldFor(ctx, decisions);
  const reached = world.reachableAtStage(zone.stage);
  const boundary = {
    y: zone.floorY,
    minX: zone.aabb.min.x,
    minZ: zone.aabb.min.z,
    maxX: zone.aabb.max.x,
    maxZ: zone.aabb.max.z,
  };
  let maximum = zone.floorY;
  for (const id of reached) {
    const node = world.nodes.get(id);
    if (node === undefined) continue;
    if (node.ownerId === zone.id) continue;
    if (!canCoarselyReach(node, boundary, ctx.agent, DEFAULT_UNITS)) continue;
    maximum = Math.max(maximum, node.yTop ?? node.y);
  }
  const wallHeight = Math.max(
    ctx.agent.jumpLayers + 1,
    maximum - zone.floorY + ctx.agent.jumpLayers + 1,
  );
  return Math.min(wallHeight, headroom + 1);
}

/**
 * R3-4: start from the maximum enclosure assumed during embed, then relax every
 * object in (stage, id) order to the first setting that still satisfies the
 * coarse lock flood. This is a deterministic monotone minimization: each step
 * only accepts a setting that passes, and the worst case is keeping the current
 * one, so there is no retry and no rollback.
 */
export function computeEnclosures(ctx: GenContext): Map<string, EnclosureDecision> {
  const headroom = headroomLayers(ctx.agent);
  const enclosure = new Map<string, ZoneEnclosureChoice>(
    ctx.zones.map((zone) => [zone.id, maximumEnclosureChoice(zone, headroom)]),
  );
  const covered = coveredByDefault(ctx);
  // A shortcut the initial maximum enclosure already weakens cannot survive the
  // relaxation below, so drop it before the minimization items are collected.
  const shortcutsBefore = shortcutCounts(ctx);
  const prunedBefore = pruneIneffectiveShortcuts(ctx, enclosure, covered);
  const items: Array<{ stage: number; id: string; zone?: Zone; edgeId?: string }> = [
    ...ctx.zones.filter((zone) => zone.stage > 0)
      .map((zone) => ({ stage: zone.stage, id: zone.id, zone })),
    ...[...ctx.connections.values()]
      .filter((connection) => covered.has(connection.placement.edge.id))
      .map((connection) => ({
        stage: connection.stage,
        id: connection.placement.edge.id,
        edgeId: connection.placement.edge.id,
      })),
  ].sort((left, right) => left.stage - right.stage || left.id.localeCompare(right.id));

  ctx.enclosureShortcutRetained = 0;
  for (const item of items) {
    let retainedForShortcut = false;
    if (item.zone !== undefined) {
      const zone = item.zone;
      const candidates: ZoneEnclosureChoice[] = [NONE];
      const threatHeight = threatenedHeight(ctx, decisionsFor(enclosure, covered), zone, headroom);
      if (threatHeight <= headroom) candidates.push({ kind: 'courtyard', wallHeight: threatHeight });
      candidates.push({ kind: 'hall', wallHeight: headroom + 1 });
      for (const candidate of candidates) {
        enclosure.set(zone.id, candidate);
        const world = worldFor(ctx, decisionsFor(enclosure, covered));
        const rejection = enclosureRejection(world, ctx);
        if (rejection === 'lock') continue;
        if (rejection === 'shortcut') {
          retainedForShortcut = true;
          continue;
        }
        break;
      }
    } else {
      const edgeId = item.edgeId as string;
      // Try the cheapest setting first (R3-4): drop the cover and keep it only
      // when the uncovered template exposes a behind surface or weakens a shortcut.
      covered.delete(edgeId);
      const world = worldFor(ctx, decisionsFor(enclosure, covered));
      const rejection = enclosureRejection(world, ctx);
      if (rejection === 'lock') covered.add(edgeId);
      else if (rejection === 'shortcut') {
        covered.add(edgeId);
        retainedForShortcut = true;
      }
    }
    if (retainedForShortcut) ctx.enclosureShortcutRetained += 1;
  }

  // The relaxed enclosure is the one that ships, so measure gains once more on
  // it; the loop above already refused any step that lowered a gain below two.
  const prunedAfter = pruneIneffectiveShortcuts(ctx, enclosure, covered);
  const shortcutsAfter = shortcutCounts(ctx);
  ctx.enclosureShortcutPruned = prunedBefore + prunedAfter;
  recordShortcutPruning(ctx, shortcutsBefore, shortcutsAfter);

  for (const connection of [...ctx.connections.values()]) {
    const coveredEdge = covered.has(connection.placement.edge.id);
    const choice = enclosure.get(connection.placement.to.id) as ZoneEnclosureChoice;
    const openingHeight = connectionOpeningHeight(ctx, choice, coveredEdge);
    ctx.connections.set(
      connection.placement.edge.id,
      connectionWithCoverage(connection, coveredEdge, openingHeight),
    );
  }
  const result = new Map<string, EnclosureDecision>();
  for (const zone of ctx.zones) {
    const choice = enclosure.get(zone.id) as ZoneEnclosureChoice;
    result.set(zone.id, { kind: choice.kind, wallHeight: choice.wallHeight });
  }
  ctx.enclosureDecisions = result;
  ctx.hooks?.onEnclosureReport?.({
    shortcutRetained: ctx.enclosureShortcutRetained ?? 0,
    shortcutPruned: ctx.enclosureShortcutPruned ?? 0,
  });
  return result;
}

function writeEmpty(ctx: GenContext, cell: GridPoint, kind: 'wall' | 'door'): void {
  if (ctx.grid.get(cell) !== 'empty') {
    throw new Error(`Enclosure ${kind} conflicts at ${cell.x},${cell.y},${cell.z}.`);
  }
  ctx.grid.set(cell, kind);
}

export const enclosePass: GenerationPass = {
  id: 'enclose',
  run(ctx): void {
    const decisions = ctx.enclosureDecisions ?? computeEnclosures(ctx);
    for (const zone of ctx.zones) {
      zone.enclosure = (decisions.get(zone.id) as EnclosureDecision).kind;
    }
    const writes = enclosureVoxelWrites(ctx, decisions, (cell) => ctx.grid.get(cell) !== 'empty');
    for (const { cell, kind } of writes) {
      if (kind === 'wall') {
        writeEmpty(ctx, cell, kind);
        continue;
      }
      const current = ctx.grid.get(cell);
      if (current === 'door') continue;
      if (current !== 'empty' && current !== 'ladder' && current !== 'shaft') {
        throw new Error(`Door fill conflicts at ${cell.x},${cell.y},${cell.z}.`);
      }
      ctx.grid.set(cell, 'door');
    }
  },
};

