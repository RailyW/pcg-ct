import type { MissionEdge } from '../core';
import type { CoarseWorld } from '../validation/coarse';
import { headroomLayers } from '../validation/physics';
import {
  addCoarseConnection,
  buildCoarseWorld,
  cachedConnectionCoverage,
  coarseLocks,
  configureWalkingDistances,
  connectionOpeningHeight,
  zoneCoarseId,
} from './coarse';
import type { CoarseConnectionCache, CoarseDecisions, CoverageConnectionCache, ZoneEnclosureChoice } from './coarse';
import { searchCovered } from './coverage';
import { PLOT_STRIDE } from './templates';
import { shortcutPlacements } from './embed';
import { maximumEnclosureChoice } from './isolation';
import { assertShortcutEdgesIndependent } from './mission';
import type { PlacedConnection } from './templates';
import type { GenContext, GenerationPass } from './types';

interface CoarseGraph {
  world: CoarseWorld;
  anchors: Map<string, string>;
}

/** Shortcut distances always use the maximum search-time enclosure (Q3-5). */
function buildCoarseGraph(
  ctx: GenContext,
  enclosure: Map<string, ZoneEnclosureChoice>,
  anchors: Map<string, string>,
  extra?: PlacedConnection,
  forIsolation = false,
  cache?: CoarseConnectionCache,
  coverageCache?: CoverageConnectionCache,
): CoarseGraph {
  const connections = extra === undefined ? ctx.connections : new Map(ctx.connections);
  if (extra !== undefined && connections !== ctx.connections) {
    connections.set(extra.placement.edge.id, extra);
  }
  const covered = new Set<string>();
  for (const connection of connections.values()) {
    const { edge, from, to } = connection.placement;
    if (searchCovered(edge, from.stage, to.stage)) covered.add(edge.id);
  }
  const world = buildCoarseWorld(
    extra === undefined ? ctx : { ...ctx, connections },
    { enclosure, covered },
    {
      distanceOnly: !forIsolation,
      skipWalkingDistances: forIsolation,
      connectionCache: cache,
      coverageCache,
    },
  );
  return { world, anchors };
}

function shortcutGain(graph: CoarseGraph, edge: MissionEdge, open: ReadonlySet<string>): number {
  if (edge.opensFrom === undefined) return 0;
  const from = graph.anchors.get(edge.opensFrom);
  const to = graph.anchors.get(edge.to);
  if (from === undefined || to === undefined) return 0;
  const withoutEdge = new Set(open);
  withoutEdge.delete(edge.id);
  const before = graph.world.walkDistance(from, to, withoutEdge);
  const after = graph.world.walkDistance(from, to, open);
  if (!Number.isFinite(before) || !Number.isFinite(after) || after <= 0) return 0;
  return before / after;
}

export type ShortcutSelectionStatus = 'ok' | 'pattern-shortcut' | 'shortcut-count';

export interface ShortcutSelection {
  status: ShortcutSelectionStatus;
  /** Selected extra shortcuts, excluding shortcuts that came from mission patterns. */
  selected: number;
}

function touchesGroundPlane(placed: PlacedConnection, headroom: number): boolean {
  return placed.aabb.min.y < 1 + headroom + 2;
}

export function selectShortcuts(ctx: GenContext): ShortcutSelection {
  const distanceCache: CoarseConnectionCache = new WeakMap();
  const isolationCache: CoarseConnectionCache = new WeakMap();
  const coverageCache: CoverageConnectionCache = new WeakMap();
  const headroom = headroomLayers(ctx.agent);
  const enclosure = new Map(ctx.zones.map((zone) => [zone.id, maximumEnclosureChoice(zone, headroom)]));
  const enclosedZones = new Set<string>();
  for (const [id, choice] of enclosure) {
    if (choice.kind === 'hall') enclosedZones.add(id);
  }
  const anchors = new Map(ctx.zones.map((zone) => [zone.id, zoneCoarseId(zone.id)]));

  const choiceFor = (zone: { id: string; enclosure: ZoneEnclosureChoice['kind'] }): ZoneEnclosureChoice =>
    enclosure.get(zone.id) ?? { kind: zone.enclosure, wallHeight: 0 };

  const pattern = [...ctx.connections.values()].filter((connection) => connection.placement.edge.kind === 'shortcut');
  const openIds = new Set(pattern.map((connection) => connection.placement.edge.id));
  const patternGraph = buildCoarseGraph(ctx, enclosure, anchors, undefined, false, distanceCache, coverageCache);
  for (const connection of pattern) {
    const gain = shortcutGain(patternGraph, connection.placement.edge, openIds);
    if (gain < 2) {
      assertShortcutEdgesIndependent(ctx.mission);
      return { status: 'pattern-shortcut', selected: 0 };
    }
  }

  if (ctx.params.shortcutCount <= 0) {
    assertShortcutEdgesIndependent(ctx.mission);
    return { status: 'ok', selected: 0 };
  }

  const baseCovered = new Set<string>();
  const baseEffectiveConns = new Map<string, PlacedConnection>();
  for (const placed of ctx.connections.values()) {
    const covered = searchCovered(placed.placement.edge, placed.placement.from.stage, placed.placement.to.stage);
    if (covered) baseCovered.add(placed.placement.edge.id);
    const openingHeight = connectionOpeningHeight(ctx, choiceFor(placed.placement.to), covered);
    baseEffectiveConns.set(placed.placement.edge.id, cachedConnectionCoverage(placed, covered, openingHeight, coverageCache));
  }
  const baseDecisions: CoarseDecisions = { enclosure, covered: baseCovered };

  const existingPair = new Set<string>();
  for (const edge of ctx.mission.edges) {
    existingPair.add(`${edge.from}:${edge.to}`);
    existingPair.add(`${edge.to}:${edge.from}`);
  }

  const baseBeforeCache = new Map<string, number>();
  const getBaseBefore = (fromZoneId: string, toZoneId: string): number => {
    const key = `${fromZoneId}:${toZoneId}`;
    let d = baseBeforeCache.get(key);
    if (d === undefined) {
      const from = anchors.get(fromZoneId);
      const to = anchors.get(toZoneId);
      d = from === undefined || to === undefined ? 0 : patternGraph.world.walkDistance(from, to, openIds);
      baseBeforeCache.set(key, d);
    }
    return d;
  };

  interface Candidate {
    edge: MissionEdge;
    placed: PlacedConnection;
    gain: number;
  }
  const baseWd = patternGraph.world.getWalkingDistances();
  const candidates: Candidate[] = [];
  for (const a of ctx.zones) {
    for (const b of ctx.zones) {
      if (a.id === b.id || a.stage < b.stage) continue;
      if (existingPair.has(`${a.id}:${b.id}`)) continue;
      const dist = Math.abs(a.aabb.min.x - b.aabb.min.x) + Math.abs(a.aabb.min.z - b.aabb.min.z);
      if (dist !== 0 && dist !== PLOT_STRIDE) continue;
      const id = `edge_shortcut_${a.id}_${b.id}`;
      const edge: MissionEdge = { id, from: a.id, to: b.id, kind: 'shortcut', opensFrom: a.id };
      const options = shortcutPlacements(ctx, edge, ctx.rng.fork('shortcuts').fork(id));
      if (options.length === 0) continue;
      const baseBefore = getBaseBefore(a.id, b.id);
      const openWithEdge = new Set(openIds);
      openWithEdge.add(edge.id);
      for (const placed of options) {
        if (!touchesGroundPlane(placed, headroom) && baseBefore < 2 * placed.walkSteps) {
          continue;
        }
        const placedCovered = searchCovered(edge, placed.placement.from.stage, placed.placement.to.stage);
        const openingHeight = connectionOpeningHeight(ctx, choiceFor(placed.placement.to), placedCovered);
        const effectivePlaced = cachedConnectionCoverage(placed, placedCovered, openingHeight, coverageCache);
        if (placedCovered) baseCovered.add(edge.id);
        baseEffectiveConns.set(edge.id, effectivePlaced);
        const cp = patternGraph.world.begin();
        addCoarseConnection(patternGraph.world, effectivePlaced, placedCovered, enclosedZones, distanceCache, false);
        configureWalkingDistances(patternGraph.world, ctx, baseDecisions, baseEffectiveConns);
        const gain = shortcutGain(patternGraph, edge, openWithEdge);
        patternGraph.world.setWalkingDistances(baseWd);
        patternGraph.world.rollback(cp);
        baseEffectiveConns.delete(edge.id);
        if (placedCovered) baseCovered.delete(edge.id);
        if (gain >= 2) candidates.push({ edge, placed, gain });
      }
    }
  }
  candidates.sort((left, right) => right.gain - left.gain || left.edge.id.localeCompare(right.edge.id));

  const hasLocks = coarseLocks(ctx).length > 0;
  const isolationWorld = hasLocks
    ? buildCoarseGraph(ctx, enclosure, anchors, undefined, true, isolationCache, coverageCache).world
    : undefined;

  let selected = 0;
  const usedPairs = new Set<string>();
  for (const candidate of candidates) {
    if (selected >= ctx.params.shortcutCount) break;
    const pair = candidate.edge.from < candidate.edge.to
      ? `${candidate.edge.from}:${candidate.edge.to}`
      : `${candidate.edge.to}:${candidate.edge.from}`;
    if (usedPairs.has(pair)) continue;

    const fresh = selected === 0
      ? candidate.placed
      : shortcutPlacements(ctx, candidate.edge, ctx.rng.fork('shortcuts').fork(candidate.edge.id))
        .find((option) => option.template.id === candidate.placed.template.id &&
          option.placement.fromPort.side === candidate.placed.placement.fromPort.side &&
          option.placement.fromPort.slot === candidate.placed.placement.fromPort.slot);
    if (fresh === undefined) continue;

    const freshCovered = searchCovered(fresh.placement.edge, fresh.placement.from.stage, fresh.placement.to.stage);
    const freshOpening = connectionOpeningHeight(ctx, choiceFor(fresh.placement.to), freshCovered);
    const effectiveFresh = cachedConnectionCoverage(fresh, freshCovered, freshOpening, coverageCache);
    let distCp = undefined as ReturnType<CoarseWorld['begin']> | undefined;
    let prevDistWd = undefined as ReturnType<CoarseWorld['getWalkingDistances']>;

    if (selected > 0 || pattern.length > 0) {
      const trial = new Set(openIds);
      trial.add(candidate.edge.id);
      prevDistWd = patternGraph.world.getWalkingDistances();
      distCp = patternGraph.world.begin();
      if (freshCovered) baseCovered.add(candidate.edge.id);
      baseEffectiveConns.set(candidate.edge.id, effectiveFresh);
      addCoarseConnection(patternGraph.world, effectiveFresh, freshCovered, enclosedZones, distanceCache, false);
      configureWalkingDistances(patternGraph.world, ctx, baseDecisions, baseEffectiveConns);
      const selectedEdges = [
        ...pattern.map((connection) => connection.placement.edge),
        ...[...ctx.connections.values()]
          .filter((connection) => connection.placement.edge.kind === 'shortcut' && !openIds.has(connection.placement.edge.id))
          .map((connection) => connection.placement.edge),
        fresh.placement.edge,
      ];
      if (selectedEdges.some((edge) => shortcutGain(patternGraph, edge, trial) < 2)) {
        patternGraph.world.setWalkingDistances(prevDistWd);
        patternGraph.world.rollback(distCp);
        baseEffectiveConns.delete(candidate.edge.id);
        if (freshCovered) baseCovered.delete(candidate.edge.id);
        continue;
      }
    }

    if (isolationWorld !== undefined) {
      const covered = freshCovered;
      const cp = isolationWorld.begin();
      addCoarseConnection(isolationWorld, effectiveFresh, covered, enclosedZones, isolationCache, true);
      const isolated = isolationWorld.allLocksIsolated();
      if (!isolated) {
        isolationWorld.rollback(cp);
        if (distCp !== undefined) {
          patternGraph.world.setWalkingDistances(prevDistWd);
          patternGraph.world.rollback(distCp);
          baseEffectiveConns.delete(candidate.edge.id);
          if (freshCovered) baseCovered.delete(candidate.edge.id);
        }
        continue;
      }
    }

    if (distCp === undefined) {
      prevDistWd = patternGraph.world.getWalkingDistances();
      if (freshCovered) baseCovered.add(candidate.edge.id);
      baseEffectiveConns.set(candidate.edge.id, effectiveFresh);
      addCoarseConnection(patternGraph.world, effectiveFresh, freshCovered, enclosedZones, distanceCache, false);
      configureWalkingDistances(patternGraph.world, ctx, baseDecisions, baseEffectiveConns);
    }

    ctx.mission.edges.push(candidate.edge);
    ctx.connections.set(candidate.edge.id, fresh);
    openIds.add(candidate.edge.id);
    usedPairs.add(pair);
    selected += 1;
  }
  assertShortcutEdgesIndependent(ctx.mission);
  return { status: selected < ctx.params.shortcutCount ? 'shortcut-count' : 'ok', selected };
}

export const shortcutsPass: GenerationPass = {
  id: 'shortcuts',
  run(ctx): void {
    selectShortcuts(ctx);
  },
};
