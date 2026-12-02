import type { GridPoint, MissionEdge, MissionGraph, MissionNode, Rng, Zone } from '../core';
import { searchCovered } from './coverage';
import { availableTierCount } from './plan';
import { addCoarseConnection, addCoarseZone, coarseLocks } from './coarse';
import type { CoarseConnectionCache, EnclosureChoiceFor } from './coarse';
import { canCoarselyReach, CoarseWorld, zoneStandingFace } from '../validation/coarse';
import type { CoarseCheckpoint, CoarseNode } from '../validation/coarse';
import {
  BASE_FLOOR,
  GUTTER,
  PLOT_SIZE,
  PLOT_STRIDE,
  createConnectionTemplates,
  createPort,
  directionBetween,
  oppositeDirection,
  placeTemplate,
  pointKey,
  portKey,
} from './templates';
import type { PlacedConnection, PortSide, TemplatePlacement } from './templates';
import { headroomLayers, stackGapLayers } from '../validation/physics';
import type { EmbedPreflightRejection, EmbedRejectionCounts, EmbedSearchReport, GenContext, GenerationPass } from './types';

// B-2: the largest successful default attempt uses 3859 visits; 5000 leaves
// headroom while bounding failed-attempt cost before explicit degradation.
export const EMBED_NODE_BUDGET = 5000;
export const EMBED_WEIGHTS = Object.freeze({
  stackedPair: 1,
  risingEdge: 1,
  goalHighestTier: 2,
  usedColumn: -1,
});

interface Column {
  plotX: number;
  plotZ: number;
  minX: number;
  minZ: number;
}

export interface EmbedSlot {
  column: Column;
  tier: number;
}

export type EmbedAssignment = ReadonlyMap<string, EmbedSlot>;

function columns(ctx: GenContext): Column[] {
  let minX = ctx.dims.x;
  let minZ = ctx.dims.z;
  let maxX = 0;
  let maxZ = 0;
  for (let z = 0; z < ctx.dims.z; z += 1) {
    for (let x = 0; x < ctx.dims.x; x += 1) {
      if (ctx.footprint[x + ctx.dims.x * z] === 0) continue;
      minX = Math.min(minX, x);
      minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x + 1);
      maxZ = Math.max(maxZ, z + 1);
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
      const column = { plotX, plotZ, minX: startX + plotX * PLOT_STRIDE, minZ: startZ + plotZ * PLOT_STRIDE };
      let valid = true;
      for (let z = column.minZ; z < column.minZ + PLOT_SIZE && valid; z += 1) {
        for (let x = column.minX; x < column.minX + PLOT_SIZE; x += 1) {
          if (ctx.footprint[x + ctx.dims.x * z] === 0) {
            valid = false;
            break;
          }
        }
      }
      if (valid) result.push(column);
    }
  }
  return result;
}

function sameColumn(left: EmbedSlot, right: EmbedSlot): boolean {
  return left.column === right.column;
}

function adjacent(left: EmbedSlot, right: EmbedSlot): boolean {
  return Math.abs(left.column.plotX - right.column.plotX) +
    Math.abs(left.column.plotZ - right.column.plotZ) === 1;
}

function makeZone(ctx: GenContext, node: MissionNode, slot: EmbedSlot): Zone {
  const floorY = BASE_FLOOR + slot.tier * ctx.params.heightStepLayers;
  return {
    id: node.id,
    tier: slot.tier,
    role: node.role,
    stage: ctx.missionStages.get(node.id) ?? 0,
    support: 'overhang',
    enclosure: 'none',
    floorY,
    aabb: {
      min: { x: slot.column.minX, y: floorY - 1, z: slot.column.minZ },
      max: { x: slot.column.minX + PLOT_SIZE, y: floorY, z: slot.column.minZ + PLOT_SIZE },
    },
  };
}

function insideZoneVolume(ctx: GenContext, cell: { x: number; y: number; z: number }, zone: Zone): boolean {
  if (cell.x < zone.aabb.min.x || cell.x >= zone.aabb.max.x ||
    cell.z < zone.aabb.min.z || cell.z >= zone.aabb.max.z) return false;
  const minimum = zone.support === 'ground' ? 0 : zone.floorY - 1;
  return cell.y >= minimum && cell.y < zone.floorY + headroomLayers(ctx.agent);
}

function withGroundSupports(zones: Zone[]): void {
  for (const zone of zones) {
    zone.support = zones.every((other) => other === zone ||
      other.aabb.min.x !== zone.aabb.min.x || other.aabb.min.z !== zone.aabb.min.z ||
      other.floorY >= zone.floorY) ? 'ground' : 'overhang';
    zone.aabb.min.y = zone.support === 'ground' ? 0 : zone.floorY - 1;
  }
}

/**
 * Zone geometry only depends on (node, slot), so both the zone itself and its
 * conservative surfaces are memoized for the duration of one embed search.
 * Slots are stable objects, so they key the inner maps directly.
 */
interface ZoneCache {
  zones: Map<string, Map<EmbedSlot, Zone>>;
}

function cachedZone(ctx: GenContext, node: MissionNode, slot: EmbedSlot, cache: ZoneCache): Zone {
  let bySlot = cache.zones.get(node.id);
  if (bySlot === undefined) {
    bySlot = new Map();
    cache.zones.set(node.id, bySlot);
  }
  let zone = bySlot.get(slot);
  if (zone === undefined) {
    zone = makeZone(ctx, node, slot);
    bySlot.set(slot, zone);
  }
  return zone;
}

function zoneList(ctx: GenContext, assignment: EmbedAssignment, cache?: ZoneCache): Zone[] {
  const zones: Zone[] = [];
  for (const node of ctx.mission.nodes) {
    const slot = assignment.get(node.id);
    if (slot === undefined) continue;
    zones.push(cache === undefined ? makeZone(ctx, node, slot) : cachedZone(ctx, node, slot, cache));
  }
  withGroundSupports(zones);
  return zones;
}

function compatibleZoneGeometry(ctx: GenContext, assignment: EmbedAssignment): boolean {
  const zones = zoneList(ctx, assignment);
  for (const zone of zones) {
    for (const connection of ctx.connections.values()) {
      for (const cell of connection.cells) {
        if (insideZoneVolume(ctx, cell, zone) && !connection.portCells.has(pointKey(cell))) return false;
      }
    }
  }
  return true;
}

interface PlacementCache {
  zones: Zone[];
  raw: Map<string, PlacedConnection[]>;
  templates: ReturnType<typeof createConnectionTemplates>;
  zoneCache: ZoneCache;
}

interface PlacementConflict {
  edgeIds: Set<string>;
  zoneIds: Set<string>;
  conservative: boolean;
}

type ClearanceFace = Pick<CoarseNode, 'y' | 'yTop' | 'minX' | 'minZ' | 'maxX' | 'maxZ' | 'aperture'>;

interface ClearanceConflict {
  owners: Set<string>;
  conservative: boolean;
}

function overlapsBox(aabb: PlacedConnection['aabb'], zone: Zone, headroom: number): boolean {
  return aabb.min.x < zone.aabb.max.x && aabb.max.x > zone.aabb.min.x &&
    aabb.min.z < zone.aabb.max.z && aabb.max.z > zone.aabb.min.z &&
    aabb.min.y < zone.floorY + headroom &&
    aabb.max.y > zone.aabb.min.y;
}

function placementsForEdge(
  ctx: GenContext,
  edge: MissionEdge,
  assignment: EmbedAssignment,
  connections: ReadonlyMap<string, PlacedConnection>,
  usedPorts: ReadonlySet<string>,
  rng: Rng,
  cached?: PlacementCache,
  occupied?: ReadonlyMap<number, number>,
  extraPorts?: ReadonlySet<string>,
  rejections?: EmbedRejectionCounts,
  conflict?: PlacementConflict,
  clearance?: (candidate: PlacedConnection) => ClearanceConflict | undefined,
): PlacedConnection[] {
  const fromSlot = assignment.get(edge.from);
  const toSlot = assignment.get(edge.to);
  if (fromSlot === undefined || toSlot === undefined) {
    if (rejections !== undefined) rejections.noTemplate += 1;
    if (conflict !== undefined) conflict.conservative = true;
    return [];
  }
  const relation = sameColumn(fromSlot, toSlot) ? 'same-column' : adjacent(fromSlot, toSlot) ? 'adjacent' : undefined;
  if (relation === undefined) {
    if (rejections !== undefined) rejections.noTemplate += 1;
    if (conflict !== undefined) conflict.conservative = true;
    return [];
  }
  if (edge.kind === 'oneWay' && fromSlot.tier <= toSlot.tier) {
    if (rejections !== undefined) rejections.noTemplate += 1;
    if (conflict !== undefined) conflict.conservative = true;
    return [];
  }
  const from = cached === undefined
    ? makeZone(ctx, ctx.mission.nodes.find((node) => node.id === edge.from) as MissionNode, fromSlot)
    : cachedZone(ctx, ctx.mission.nodes.find((node) => node.id === edge.from) as MissionNode, fromSlot, cached.zoneCache);
  const to = cached === undefined
    ? makeZone(ctx, ctx.mission.nodes.find((node) => node.id === edge.to) as MissionNode, toSlot)
    : cachedZone(ctx, ctx.mission.nodes.find((node) => node.id === edge.to) as MissionNode, toSlot, cached.zoneCache);
  const deltaLayers = Math.abs(from.floorY - to.floorY);
  const covered = searchCovered(edge, from.stage, to.stage);
  const cacheKey = `${edge.id}:${fromSlot.column.minX},${fromSlot.column.minZ},${fromSlot.tier}:${toSlot.column.minX},${toSlot.column.minZ},${toSlot.tier}`;
  let options = cached?.raw.get(cacheKey);
  if (options === undefined) {
    const templates = (cached?.templates ?? createConnectionTemplates(ctx.agent)).filter((template) => template.applies({
      relation,
      deltaLayers,
      edgeKind: edge.kind,
    }));
    const sides: PortSide[] = relation === 'adjacent'
      ? [directionBetween(from, to)]
      : ['north', 'east', 'south', 'west'];
    options = [];
    for (const side of sides) {
      for (const slot of [0, 1] as const) {
        const fromPort = createPort(from, side, slot, ctx.params.connectorWidth);
        const toPort = createPort(to, relation === 'adjacent' ? oppositeDirection(side) : side, slot, ctx.params.connectorWidth);
        for (const template of templates) {
          const placement: TemplatePlacement = {
            edge,
            from,
            to,
            fromPort,
            toPort,
            relation,
            deltaLayers,
            direction: relation === 'same-column' ? 'up' : side,
            connectorWidth: ctx.params.connectorWidth,
            covered,
            agent: ctx.agent,
            units: { cellSize: 1, layerHeight: 0.5, up: 'Y' },
            dims: ctx.dims,
            rng,
          };
          try {
            options.push(placeTemplate(template, placement));
          } catch {
            // A port outside the grid is not a candidate for this slot pair.
          }
        }
      }
    }
    cached?.raw.set(cacheKey, options);
  }
  if (options.length === 0) {
    if (rejections !== undefined) rejections.noTemplate += 1;
    if (conflict !== undefined) conflict.conservative = true;
    return [];
  }
  const result: PlacedConnection[] = [];
  const clearanceRejected = new Set<PlacedConnection>();
  const zones = cached?.zones ?? zoneList(ctx, assignment);
  const headroom = headroomLayers(ctx.agent);
  for (const candidate of options) {
    const { fromPort, toPort } = candidate.placement;
    if (usedPorts.has(portKey(fromPort)) || usedPorts.has(portKey(toPort))) {
      if (rejections !== undefined) rejections.occupied += 1;
      continue;
    }
    if (extraPorts !== undefined &&
      (extraPorts.has(portKey(fromPort)) || extraPorts.has(portKey(toPort)))) {
      if (rejections !== undefined) rejections.occupied += 1;
      continue;
    }
    let valid = true;
    if (occupied !== undefined) {
      for (const code of candidate.cellCodeList) {
        if (occupied.has(code)) {
          valid = false;
          break;
        }
      }
    } else {
      for (const other of connections.values()) {
        for (const code of candidate.cellCodeList) {
          if (other.cellCodes.has(code)) {
            valid = false;
            break;
          }
        }
        if (!valid) break;
      }
    }
    if (!valid) {
      if (rejections !== undefined) rejections.occupied += 1;
      continue;
    }
    for (const zone of zones) {
      if (!overlapsBox(candidate.aabb, zone, headroom)) continue;
      for (let index = 0; index < candidate.cells.length; index += 1) {
        const cell = candidate.cells[index] as GridPoint;
        if (insideZoneVolume(ctx, cell, zone) && !candidate.portCodes.has(candidate.cellCodeList[index] as number)) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
    }
    if (!valid) {
      if (rejections !== undefined) rejections.occupied += 1;
      continue;
    }
    if (clearance !== undefined) {
      const rejection = clearance(candidate);
      if (rejection !== undefined) {
        clearanceRejected.add(candidate);
        if (conflict !== undefined) {
          for (const owner of rejection.owners) conflict.zoneIds.add(owner);
          conflict.conservative ||= rejection.conservative;
        }
        continue;
      }
    }
    result.push(candidate);
  }
  if (result.length === 0 && conflict !== undefined) {
    for (const candidate of options) {
      if (clearanceRejected.has(candidate)) continue;
      let attributed = false;
      for (const zone of zones) {
        if (!overlapsBox(candidate.aabb, zone, headroom)) continue;
        for (let index = 0; index < candidate.cells.length; index += 1) {
          const cell = candidate.cells[index] as GridPoint;
          if (insideZoneVolume(ctx, cell, zone) && !candidate.portCodes.has(candidate.cellCodeList[index] as number)) {
            conflict.zoneIds.add(zone.id);
            attributed = true;
            break;
          }
        }
        if (attributed) break;
      }
      for (const other of connections.values()) {
        const portsOverlap = [other.placement.fromPort, other.placement.toPort].some((port) => {
          const key = portKey(port);
          return key === portKey(candidate.placement.fromPort) || key === portKey(candidate.placement.toPort);
        });
        const cellsOverlap = portsOverlap || candidate.cellCodeList.some((code) => other.cellCodes.has(code));
        if (!cellsOverlap) continue;
        conflict.edgeIds.add(other.placement.edge.id);
        attributed = true;
      }
      if (!attributed) conflict.conservative = true;
    }
  }
  return result;
}

export function embedScore(
  graph: MissionGraph,
  assignment: EmbedAssignment,
  connections: ReadonlyMap<string, PlacedConnection>,
  verticality: number,
  highestTier: number,
): number {
  const slots = [...assignment.values()];
  let stackedPairs = 0;
  for (let left = 0; left < slots.length; left += 1) {
    for (let right = left + 1; right < slots.length; right += 1) {
      if (sameColumn(slots[left] as EmbedSlot, slots[right] as EmbedSlot)) stackedPairs += 1;
    }
  }
  let risingEdges = 0;
  for (const edge of graph.edges) {
    if (!connections.has(edge.id)) continue;
    const from = assignment.get(edge.from);
    const to = assignment.get(edge.to);
    const fromNode = graph.nodes.find((node) => node.id === edge.from);
    const toNode = graph.nodes.find((node) => node.id === edge.to);
    if (from !== undefined && to !== undefined && fromNode !== undefined && toNode !== undefined &&
      toNode.progress > fromNode.progress && to.tier > from.tier) risingEdges += 1;
  }
  const goal = graph.nodes.find((node) => node.role === 'goal');
  const goalTier = goal === undefined ? undefined : assignment.get(goal.id)?.tier;
  const columnsUsed = new Set(slots.map((slot) => slot.column)).size;
  return EMBED_WEIGHTS.stackedPair * verticality * stackedPairs +
    EMBED_WEIGHTS.risingEdge * risingEdges +
    (goalTier === highestTier ? EMBED_WEIGHTS.goalHighestTier : 0) +
    EMBED_WEIGHTS.usedColumn * columnsUsed;
}

interface SearchState {
  assignment: Map<string, EmbedSlot>;
  connections: Map<string, PlacedConnection>;
  usedPorts: Set<string>;
  /** Assigned zones in mission order, maintained with `assignment`. */
  zones: Zone[];
  enclosedZoneIds: Set<string>;
  /** Reference counts of every cell written by `connections`, for O(cells) conflict checks. */
  occupied: Map<number, number>;
  /** Occupied tiers per column, for O(1) stack-gap checks. */
  columnTiers: Map<Column, Map<number, number>>;
  /** Assignment depth of each permanently assigned node in this search frame. */
  depths: Map<string, number>;
}

interface SlotCandidate {
  slot: EmbedSlot;
  added: PlacedConnection[];
  score: number;
  tie: number;
  order: string;
}

interface StructuralDomain {
  slots: EmbedSlot[];
  complete: boolean;
  conflict: Set<string>;
  conservative: boolean;
}

type VisitResult = { solved: true } | { solved: false; conflict: Set<string> };

interface SlotCandidates {
  candidates: SlotCandidate[];
  /** Feasible slots in enumeration order, before score/tie sorting. */
  feasibleSlots: EmbedSlot[];
  /** False when MRV stopped after proving this list cannot be the minimum. */
  complete: boolean;
  conflict: Set<string>;
  conservative: boolean;
  rejections?: EmbedRejectionCounts;
}

function emptyRejectionCounts(): EmbedRejectionCounts {
  return { isolation: 0, occupied: 0, noTemplate: 0 };
}

function emptySearchReport(): EmbedSearchReport {
  return {
    visits: 0,
    frontierDomainEmpty: 0,
    completeCandidatesEmpty: 0,
    rejections: emptyRejectionCounts(),
    backjumps: 0,
    backjumpLevels: 0,
    conflictSets: 0,
    conservativeConflictSets: 0,
    coveredDropIsolation: 0,
    coveredDropSources: {},
    coveredDropLocations: {},
    coveredDropStages: {},
    coveredDropEqualSolidOwners: {},
    f2StructuralRejections: 0,
    r3ConflictSets: 0,
    r3ConflictSetSize: 0,
    r3PathFallbacks: 0,
  };
}

/** Exact CBJ conflict from one monotone R3-2 violation path. */
export function coarseViolationConflict(
  world: CoarseWorld,
  edges: ReadonlyMap<string, MissionEdge>,
  depths: ReadonlyMap<string, number>,
  currentNode: string,
): Set<string> | undefined {
  for (let lockIndex = 0; lockIndex < world.locks.length; lockIndex += 1) {
    if (!world.isViolated(lockIndex)) continue;
    const path = world.violationPath(lockIndex);
    if (path.length === 0) return undefined;
    const conflict = new Set<string>();
    for (const id of path) {
      const node = world.nodes.get(id);
      if (node === undefined) return undefined;
      if (node.kind === 'base' || node.entrance === true) continue;
      let owner: string | undefined;
      if (node.edgeId !== undefined) {
        const edge = edges.get(node.edgeId);
        if (edge === undefined) return undefined;
        const fromDepth = edge.from === currentNode ? Number.POSITIVE_INFINITY : depths.get(edge.from);
        const toDepth = edge.to === currentNode ? Number.POSITIVE_INFINITY : depths.get(edge.to);
        if (fromDepth === undefined || toDepth === undefined) return undefined;
        owner = fromDepth >= toDepth ? edge.from : edge.to;
      } else if (node.zoneId === currentNode) {
        owner = currentNode;
      } else if (node.zoneId !== undefined && depths.has(node.zoneId)) {
        owner = node.zoneId;
      } else {
        return undefined;
      }
      if (owner !== currentNode) conflict.add(owner);
    }
    return conflict;
  }
  return undefined;
}

function assignmentPathKey(assignment: EmbedAssignment): string {
  const signature = [...assignment.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, slot]) => `${id}@${slot.column.plotX},${slot.column.plotZ},${slot.tier}`)
    .join('|');
  let hash = 0x811c9dc5;
  for (let index = 0; index < signature.length; index += 1) {
    hash = Math.imul(hash ^ signature.charCodeAt(index), 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function bfsDepths(graph: MissionGraph): Map<string, number> {
  const entrance = graph.nodes.find((node) => node.role === 'entrance');
  const depths = new Map<string, number>();
  if (entrance === undefined) return depths;
  depths.set(entrance.id, 0);
  const queue = [entrance.id];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor] as string;
    for (const edge of graph.edges) {
      const next = edge.from === current ? edge.to : edge.to === current ? edge.from : undefined;
      if (next === undefined || depths.has(next)) continue;
      depths.set(next, (depths.get(current) as number) + 1);
      queue.push(next);
    }
  }
  for (const node of graph.nodes) if (!depths.has(node.id)) depths.set(node.id, graph.nodes.length);
  return depths;
}

/**
 * Necessary feasibility checks that no search order can avoid: the total
 * per-column stacking capacity, and — when same-column templates cannot span
 * the required gap — bipartiteness of the mission graph, because every usable
 * template can then only connect adjacent columns.
 */
function embedPreflight(ctx: GenContext): EmbedPreflightRejection | undefined {
  const columnCount = columns(ctx).length;
  const tiers = availableTierCount(ctx.params, ctx.agent);
  const stackGap = stackGapLayers(ctx.agent);
  const tierWindow = Math.max(0, Math.ceil(stackGap / ctx.params.heightStepLayers) - 1);
  const capacity = columnCount * Math.ceil(tiers / (tierWindow + 1));
  if (ctx.mission.nodes.length > capacity) return 'capacity';
  if ((tiers - 1) * ctx.params.heightStepLayers >= stackGap) return undefined;

  const adjacency = new Map<string, string[]>(ctx.mission.nodes.map((node) => [node.id, []]));
  for (const edge of ctx.mission.edges) {
    if (edge.from === edge.to) return 'odd-cycle';
    adjacency.get(edge.from)?.push(edge.to);
    adjacency.get(edge.to)?.push(edge.from);
  }
  const colors = new Map<string, number>();
  for (const node of ctx.mission.nodes) {
    if (colors.has(node.id)) continue;
    colors.set(node.id, 0);
    const queue = [node.id];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as string;
      const currentColor = colors.get(current) as number;
      const nextColor = 1 - currentColor;
      for (const target of adjacency.get(current) ?? []) {
        const existing = colors.get(target);
        if (existing === undefined) {
          colors.set(target, nextColor);
          queue.push(target);
        } else if (existing === currentColor) {
          return 'odd-cycle';
        }
      }
    }
  }
  return undefined;
}

function searchEmbed(ctx: GenContext, rng: Rng, backjump: boolean): boolean {
  const allColumns = columns(ctx);
  const tierCount = availableTierCount(ctx.params, ctx.agent);
  const slots = allColumns.flatMap((column) => Array.from({ length: tierCount }, (_, tier) => ({ column, tier })));
  if (slots.length === 0) {
    ctx.embedVisits = 0;
    return false;
  }
  const state: SearchState = {
    assignment: new Map(),
    connections: new Map(),
    usedPorts: new Set(),
    zones: [],
    enclosedZoneIds: new Set(),
    occupied: new Map(),
    columnTiers: new Map(),
    depths: new Map(),
  };
  const raw = new Map<string, PlacedConnection[]>();
  const depths = bfsDepths(ctx.mission);
  const stackGap = stackGapLayers(ctx.agent);
  const embedRng = rng.fork('embed');
  const connectionTemplates = createConnectionTemplates(ctx.agent);
  const zoneCache: ZoneCache = { zones: new Map() };
  const world = new CoarseWorld({ x: ctx.dims.x, z: ctx.dims.z }, coarseLocks(ctx), ctx.agent);
  const coarseConnections: CoarseConnectionCache = new WeakMap();
  // Search-time assumption (R3-3): every stage>0 zone is a hall and every
  // template between two stage>0 zones is covered.
  const choiceFor: EnclosureChoiceFor = (zone) => (zone.stage > 0
    ? { kind: 'hall', wallHeight: stackGap }
    : { kind: 'none', wallHeight: 0 });
  const incident = new Map<string, MissionEdge[]>(ctx.mission.nodes.map((node) => [node.id, []]));
  const edgeById = new Map(ctx.mission.edges.map((edge) => [edge.id, edge]));
  const missionOrder = new Map(ctx.mission.nodes.map((node, index) => [node.id, index]));
  for (const edge of ctx.mission.edges) {
    (incident.get(edge.from) as MissionEdge[]).push(edge);
    (incident.get(edge.to) as MissionEdge[]).push(edge);
  }
  let visits = 0;
  const trackRejections = ctx.hooks?.onEmbedSearch !== undefined;
  const searchReport: EmbedSearchReport = emptySearchReport();
  const tierWindow = Math.max(0, Math.ceil(stackGap / ctx.params.heightStepLayers) - 1);

  const addTier = (slot: EmbedSlot): void => {
    const tiers = state.columnTiers.get(slot.column);
    if (tiers === undefined) state.columnTiers.set(slot.column, new Map([[slot.tier, 1]]));
    else tiers.set(slot.tier, (tiers.get(slot.tier) ?? 0) + 1);
  };
  const removeTier = (slot: EmbedSlot): void => {
    const tiers = state.columnTiers.get(slot.column);
    if (tiers === undefined) return;
    const count = (tiers.get(slot.tier) ?? 0) - 1;
    if (count <= 0) tiers.delete(slot.tier);
    else tiers.set(slot.tier, count);
    if (tiers.size === 0) state.columnTiers.delete(slot.column);
  };

  const addOccupied = (connection: PlacedConnection): void => {
    for (const code of connection.cellCodeList) state.occupied.set(code, (state.occupied.get(code) ?? 0) + 1);
  };
  const removeOccupied = (connection: PlacedConnection): void => {
    for (const code of connection.cellCodeList) {
      const count = (state.occupied.get(code) ?? 0) - 1;
      if (count <= 0) state.occupied.delete(code);
      else state.occupied.set(code, count);
    }
  };

  const assignZone = (node: MissionNode, slot: EmbedSlot): Zone => {
    state.assignment.set(node.id, slot);
    const zone = cachedZone(ctx, node, slot, zoneCache);
    const order = missionOrder.get(node.id) as number;
    let index = 0;
    while (index < state.zones.length && (missionOrder.get((state.zones[index] as Zone).id) as number) < order) index += 1;
    state.zones.splice(index, 0, zone);
    if (choiceFor(zone).kind === 'hall') state.enclosedZoneIds.add(zone.id);
    withGroundSupports(state.zones);
    return zone;
  };
  const unassignZone = (node: MissionNode): void => {
    state.assignment.delete(node.id);
    const index = state.zones.findIndex((zone) => zone.id === node.id);
    if (index >= 0) state.zones.splice(index, 1);
    state.enclosedZoneIds.delete(node.id);
    withGroundSupports(state.zones);
  };

  const addLaterAssignment = (conflict: Set<string>, edgeId: string): boolean => {
    const edge = edgeById.get(edgeId);
    if (edge === undefined) return false;
    const fromDepth = state.depths.get(edge.from);
    const toDepth = state.depths.get(edge.to);
    if (fromDepth === undefined || toDepth === undefined) return false;
    conflict.add(fromDepth >= toDepth ? edge.from : edge.to);
    return true;
  };

  const placementFaces = (placed: PlacedConnection): ClearanceFace[] => [
    ...placed.walkSurfaces,
    ...placed.solidSurfaces,
    ...placed.doorSurfaces,
    ...placed.columnSurfaces,
  ].map((surface) => ({
    y: surface.y,
    ...('yTop' in surface && typeof surface.yTop === 'number' ? { yTop: surface.yTop } : {}),
    minX: surface.aabb.min.x,
    minZ: surface.aabb.min.z,
    maxX: surface.aabb.max.x,
    maxZ: surface.aabb.max.z,
  }));
  const coveredDropApertures = (placed: PlacedConnection): ClearanceFace[] => {
    if (!placed.covered) return [];
    const drop = placed.connectors.find((connector) => connector.kind === 'drop');
    if (drop === undefined) return [];
    const half = drop.cells.length / 2;
    const sources = drop.cells.slice(0, half);
    const highPort = (sources[0] as GridPoint).y === placed.placement.from.floorY
      ? placed.placement.fromPort
      : placed.placement.toPort;
    const aperture = highPort.side === 'east' ? { axis: 'x', sign: 1 } as const
      : highPort.side === 'west' ? { axis: 'x', sign: -1 } as const
        : highPort.side === 'south' ? { axis: 'z', sign: 1 } as const
          : { axis: 'z', sign: -1 } as const;
    return placed.bodyWalkSurfaces.filter((surface) => sources.some((source) =>
      source.y === surface.y && source.x >= surface.aabb.min.x && source.x < surface.aabb.max.x &&
      source.z >= surface.aabb.min.z && source.z < surface.aabb.max.z)).map((surface) => ({
      y: surface.y,
      minX: surface.aabb.min.x,
      minZ: surface.aabb.min.z,
      maxX: surface.aabb.max.x,
      maxZ: surface.aabb.max.z,
      aperture,
    }));
  };
  const sameFace = (left: ClearanceFace, right: ClearanceFace): boolean => left.y === right.y &&
    (left.yTop ?? left.y) === (right.yTop ?? right.y) &&
    left.minX === right.minX && left.minZ === right.minZ && left.maxX === right.maxX && left.maxZ === right.maxZ;
  const addClearanceOwner = (node: CoarseNode, currentNode: string, conflict: ClearanceConflict): void => {
    if (node.kind === 'base' || node.entrance === true) return;
    let owner: string | undefined;
    if (node.edgeId !== undefined) {
      const edge = edgeById.get(node.edgeId);
      if (edge === undefined) {
        conflict.conservative = true;
        return;
      }
      const fromDepth = edge.from === currentNode ? Number.POSITIVE_INFINITY : state.depths.get(edge.from);
      const toDepth = edge.to === currentNode ? Number.POSITIVE_INFINITY : state.depths.get(edge.to);
      if (fromDepth === undefined || toDepth === undefined) {
        conflict.conservative = true;
        return;
      }
      owner = fromDepth >= toDepth ? edge.from : edge.to;
    } else if (node.zoneId !== undefined) {
      owner = node.zoneId;
    } else {
      conflict.conservative = true;
      return;
    }
    if (owner !== currentNode) conflict.owners.add(owner);
  };
  const reverseClearanceConflict = (
    faces: readonly ClearanceFace[],
    currentNode: string,
  ): ClearanceConflict | undefined => {
    const conflict: ClearanceConflict = { owners: new Set(), conservative: false };
    let rejected = false;
    for (const face of faces) {
      const nearby = world.nodesNear(
        face,
        face.y - ctx.agent.maxDropLayers,
        (face.yTop ?? face.y) + ctx.agent.jumpLayers,
      );
      for (const target of nearby) {
        if (target.aperture === undefined || !canCoarselyReach(face, target, ctx.agent)) continue;
        rejected = true;
        addClearanceOwner(target, currentNode, conflict);
      }
    }
    if (rejected && trackRejections) searchReport.f2StructuralRejections += 1;
    return rejected ? conflict : undefined;
  };
  const zoneClearanceConflict = (zone: Zone, currentNode: string): ClearanceConflict | undefined => {
    const faces: ClearanceFace[] = [zoneStandingFace(zone, choiceFor(zone).kind)];
    if (choiceFor(zone).kind === 'hall') {
      faces.push({
        y: zone.floorY + headroomLayers(ctx.agent) + 1,
        minX: zone.aabb.min.x,
        minZ: zone.aabb.min.z,
        maxX: zone.aabb.max.x,
        maxZ: zone.aabb.max.z,
      });
    }
    return reverseClearanceConflict(faces, currentNode);
  };
  const placementClearanceConflict = (
    placed: PlacedConnection,
    currentNode: string,
  ): ClearanceConflict | undefined => {
    const faces = placementFaces(placed);
    const conflict: ClearanceConflict = { owners: new Set(), conservative: false };
    let rejected = false;
    for (const source of coveredDropApertures(placed)) {
      for (const face of faces) {
        if (!sameFace(face, source) && canCoarselyReach(face, source, ctx.agent)) {
          throw new Error(`F-1 covered drop ${placed.placement.edge.id} has a template face inside its source clearance.`);
        }
      }
      const nearby = world.nodesNear(
        source,
        source.y - ctx.agent.jumpLayers,
        source.y + ctx.agent.maxDropLayers,
      );
      for (const node of nearby) {
        if (node.zoneId === placed.placement.edge.to && node.edgeId === undefined) continue;
        if (!canCoarselyReach(node, source, ctx.agent)) continue;
        rejected = true;
        addClearanceOwner(node, currentNode, conflict);
      }
    }
    const reverse = reverseClearanceConflict(faces, currentNode);
    if (reverse !== undefined) {
      rejected = true;
      for (const owner of reverse.owners) conflict.owners.add(owner);
      conflict.conservative ||= reverse.conservative;
    }
    if (rejected && trackRejections && reverse === undefined) searchReport.f2StructuralRejections += 1;
    return rejected ? conflict : undefined;
  };

  const boxesOverlap = (
    left: PlacedConnection['aabb'],
    right: PlacedConnection['aabb'],
  ): boolean => left.min.x < right.max.x && left.max.x > right.min.x &&
    left.min.y < right.max.y && left.max.y > right.min.y &&
    left.min.z < right.max.z && left.max.z > right.min.z;
  const slotVolume = (slot: EmbedSlot): PlacedConnection['aabb'] => {
    const floorY = BASE_FLOOR + slot.tier * ctx.params.heightStepLayers;
    return {
      min: { x: slot.column.minX, y: 0, z: slot.column.minZ },
      max: { x: slot.column.minX + PLOT_SIZE, y: floorY + headroomLayers(ctx.agent), z: slot.column.minZ + PLOT_SIZE },
    };
  };
  const templateEnvelope = (left: EmbedSlot, right: EmbedSlot): PlacedConnection['aabb'] => {
    const low = Math.min(left.tier, right.tier) * ctx.params.heightStepLayers + BASE_FLOOR;
    const high = Math.max(left.tier, right.tier) * ctx.params.heightStepLayers + BASE_FLOOR;
    return {
      min: {
        x: Math.min(left.column.minX, right.column.minX) - GUTTER,
        y: low - 1,
        z: Math.min(left.column.minZ, right.column.minZ) - GUTTER,
      },
      max: {
        x: Math.max(left.column.minX, right.column.minX) + PLOT_SIZE + GUTTER,
        y: high + headroomLayers(ctx.agent) + 1,
        z: Math.max(left.column.minZ, right.column.minZ) + PLOT_SIZE + GUTTER,
      },
    };
  };

  const structuralDomainFor = (
    node: MissionNode,
    inherited?: StructuralDomain,
    stopAfter?: number,
  ): StructuralDomain => {
    const domain: EmbedSlot[] = [];
    const allAssigned = new Set(state.assignment.keys());
    const conflict = new Set(inherited?.conflict ?? []);
    let conservative = inherited?.conservative ?? false;
    let complete = true;
    const includeAllAssigned = (): void => {
      for (const id of allAssigned) conflict.add(id);
      conservative = true;
    };
    const assignedSlots: EmbedSlot[] = [];
    for (const edge of incident.get(node.id) as MissionEdge[]) {
      const otherId = edge.from === node.id ? edge.to : edge.from;
      const other = state.assignment.get(otherId);
      if (other === undefined) continue;
      assignedSlots.push(other);
      conflict.add(otherId);
    }
    const nodeSlots = inherited?.slots ?? (assignedSlots.length === 0
      ? slots
      : slots.filter((slot) => assignedSlots.every((other) => sameColumn(slot, other) || adjacent(slot, other))));
    const latestNode = inherited === undefined
      ? undefined
      : ctx.mission.nodes.find((candidate) => state.depths.get(candidate.id) === state.assignment.size);
    const latestSlot = latestNode === undefined ? undefined : state.assignment.get(latestNode.id);
    const latestVolume = latestSlot === undefined ? undefined : slotVolume(latestSlot);
    const latestConnections = latestNode === undefined
      ? []
      : [...state.connections.values()].filter((connection) =>
        connection.placement.edge.from === latestNode.id || connection.placement.edge.to === latestNode.id);
    const newNeighbour = latestNode !== undefined && (incident.get(node.id) as MissionEdge[])
      .some((edge) => (edge.from === node.id ? edge.to : edge.from) === latestNode.id);
    const needsRecheck = (slot: EmbedSlot): boolean => {
      if (latestSlot === undefined || latestVolume === undefined || newNeighbour) return true;
      if (slot.column === latestSlot.column && Math.abs(slot.tier - latestSlot.tier) <= tierWindow) return true;
      const candidateVolume = slotVolume(slot);
      if (latestConnections.some((connection) => boxesOverlap(connection.aabb, candidateVolume))) return true;
      for (const other of assignedSlots) {
        const envelope = templateEnvelope(slot, other);
        if (boxesOverlap(latestVolume, envelope) ||
          latestConnections.some((connection) => boxesOverlap(connection.aabb, envelope))) return true;
      }
      return false;
    };
    for (const slot of nodeSlots) {
      if (!needsRecheck(slot)) {
        domain.push(slot);
        if (stopAfter !== undefined && domain.length > stopAfter) {
          complete = false;
          break;
        }
        continue;
      }
      const tiers = state.columnTiers.get(slot.column);
      let rejected = false;
      if (tiers !== undefined) {
        for (let delta = -tierWindow; delta <= tierWindow; delta += 1) {
          if (tiers.has(slot.tier + delta)) {
            rejected = true;
            break;
          }
        }
      }
      if (rejected) {
        for (const [id, assigned] of state.assignment) {
          if (assigned.column === slot.column && Math.abs(assigned.tier - slot.tier) <= tierWindow) conflict.add(id);
        }
        continue;
      }
      for (const edge of incident.get(node.id) as MissionEdge[]) {
        const otherId = edge.from === node.id ? edge.to : edge.from;
        const other = state.assignment.get(otherId);
        if (other === undefined) continue;
        const relation = sameColumn(slot, other) ? 'same-column' : adjacent(slot, other) ? 'adjacent' : undefined;
        const fromTier = edge.from === node.id ? slot.tier : other.tier;
        const toTier = edge.to === node.id ? slot.tier : other.tier;
        if (relation === undefined || (edge.kind === 'oneWay' && fromTier <= toTier) ||
          !connectionTemplates.some((template) => template.applies({
            relation,
            deltaLayers: Math.abs(slot.tier - other.tier) * ctx.params.heightStepLayers,
            edgeKind: edge.kind,
          }))) {
          conflict.add(otherId);
          rejected = true;
          break;
        }
      }
      if (rejected) continue;
      const clearance = zoneClearanceConflict(cachedZone(ctx, node, slot, zoneCache), node.id);
      if (clearance !== undefined) {
        for (const owner of clearance.owners) conflict.add(owner);
        if (clearance.conservative) includeAllAssigned();
        continue;
      }
      const zone = assignZone(node, slot);
      rejected = false;
      for (const connection of state.connections.values()) {
        for (const cell of connection.cells) {
          if (insideZoneVolume(ctx, cell, zone) && !connection.portCells.has(pointKey(cell))) {
            if (!addLaterAssignment(conflict, connection.placement.edge.id)) includeAllAssigned();
            rejected = true;
            break;
          }
        }
        if (rejected) break;
      }
      if (!rejected) {
        const cached: PlacementCache = { zones: state.zones, raw, templates: connectionTemplates, zoneCache };
        for (const edge of incident.get(node.id) as MissionEdge[]) {
          const otherId = edge.from === node.id ? edge.to : edge.from;
          if (!state.assignment.has(otherId)) continue;
          const placementConflict: PlacementConflict = {
            edgeIds: new Set(),
            zoneIds: new Set(),
            conservative: false,
          };
          const plans = placementsForEdge(
            ctx, edge, state.assignment, state.connections, state.usedPorts, rng, cached, state.occupied,
            undefined, undefined, placementConflict,
            (candidate) => placementClearanceConflict(candidate, node.id),
          );
          if (plans.length === 0) {
            for (const zoneId of placementConflict.zoneIds) conflict.add(zoneId);
            for (const edgeId of placementConflict.edgeIds) {
              if (!addLaterAssignment(conflict, edgeId)) includeAllAssigned();
            }
            if (placementConflict.conservative ||
              (placementConflict.edgeIds.size === 0 && placementConflict.zoneIds.size === 0)) includeAllAssigned();
            rejected = true;
            break;
          }
        }
      }
      if (!rejected) domain.push(slot);
      unassignZone(node);
      if (stopAfter !== undefined && domain.length > stopAfter) {
        complete = false;
        break;
      }
    }
    if (domain.length === 0 && conflict.size === 0) includeAllAssigned();
    return { slots: domain, complete, conflict, conservative };
  };

  const recordCompleteEmpty = (result: SlotCandidates, inheritedConservative = false): void => {
    if (!trackRejections) return;
    searchReport.completeCandidatesEmpty += 1;
    searchReport.conflictSets += 1;
    if (result.conservative || inheritedConservative) searchReport.conservativeConflictSets += 1;
    const rejections = result.rejections;
    if (rejections === undefined) return;
    searchReport.rejections.isolation += rejections.isolation;
    searchReport.rejections.occupied += rejections.occupied;
    searchReport.rejections.noTemplate += rejections.noTemplate;
  };

  const recordCoveredDropRejection = (world: CoarseWorld, plan: PlacedConnection): void => {
    const drop = plan.connectors.find((connector) => connector.kind === 'drop');
    if (!plan.covered || drop === undefined) return;
    const edgeId = plan.placement.edge.id;
    const source = drop.cells[0] as GridPoint;
    const lowZone = source.y === plan.placement.from.floorY ? plan.placement.to : plan.placement.from;
    const highZone = source.y === plan.placement.from.floorY ? plan.placement.from : plan.placement.to;
    const stageOf = (node: CoarseNode): number => {
      if (node.edgeId !== undefined) {
        const edge = edgeById.get(node.edgeId);
        if (edge !== undefined) {
          return Math.max(ctx.missionStages.get(edge.from) ?? 0, ctx.missionStages.get(edge.to) ?? 0);
        }
      }
      return node.zoneId === undefined ? 0 : ctx.missionStages.get(node.zoneId) ?? 0;
    };
    let counted = false;
    const sources = new Set<string>();
    const locations = new Set<string>();
    const stages = new Set<string>();
    const equalSolidOwners = new Set<string>();
    for (let lockIndex = 0; lockIndex < coarseLocks(ctx).length; lockIndex += 1) {
      if (!world.isViolated(lockIndex)) continue;
      const path = world.violationPath(lockIndex);
      const entry = path.findIndex((id) => {
        const node = world.nodes.get(id);
        return node?.edgeId === edgeId && node.aperture !== undefined;
      });
      if (entry < 0) continue;
      counted = true;
      const external = entry === 0 ? undefined : world.nodes.get(path[entry - 1] as string);
      sources.add(external?.kind ?? 'entrance');
      if (external === undefined) continue;
      const oppositePlot = external.minX < lowZone.aabb.max.x && external.maxX > lowZone.aabb.min.x &&
        external.minZ < lowZone.aabb.max.z && external.maxZ > lowZone.aabb.min.z;
      locations.add(oppositePlot ? 'oppositePlot' : 'connectionBand');
      const stage = stageOf(external);
      const lockStage = (world.locks[lockIndex] as { stage: number }).stage;
      stages.add(stage < lockStage ? 'below' : stage === lockStage ? 'equal' : 'above');
      if (external.kind === 'solid' && stage === lockStage) {
        if (external.edgeId === edgeId) equalSolidOwners.add('self');
        else {
          const ownerEdge = external.edgeId === undefined ? undefined : edgeById.get(external.edgeId);
          equalSolidOwners.add(ownerEdge !== undefined && (ownerEdge.from === highZone.id || ownerEdge.to === highZone.id)
            ? 'lockZoneOtherEdge'
            : 'other');
        }
      }
    }
    if (!counted) return;
    searchReport.coveredDropIsolation += 1;
    for (const sourceKind of sources) {
      searchReport.coveredDropSources[sourceKind] = (searchReport.coveredDropSources[sourceKind] ?? 0) + 1;
    }
    for (const location of locations) {
      searchReport.coveredDropLocations[location] = (searchReport.coveredDropLocations[location] ?? 0) + 1;
    }
    for (const stage of stages) {
      searchReport.coveredDropStages[stage] = (searchReport.coveredDropStages[stage] ?? 0) + 1;
    }
    for (const owner of equalSolidOwners) {
      searchReport.coveredDropEqualSolidOwners[owner] = (searchReport.coveredDropEqualSolidOwners[owner] ?? 0) + 1;
    }
  };

  const candidatesFor = (
    node: MissionNode,
    inherited?: readonly EmbedSlot[],
    stopAfter?: number,
  ): SlotCandidates => {
    const pathKey = assignmentPathKey(state.assignment);
    const candidates: SlotCandidate[] = [];
    const feasibleSlots: EmbedSlot[] = [];
    const rejections = trackRejections ? emptyRejectionCounts() : undefined;
    let complete = true;
    const allAssigned = new Set(state.assignment.keys());
    const conflict = new Set<string>();
    let conservative = false;
    const includeAllAssigned = (target: Set<string>): void => {
      for (const id of allAssigned) target.add(id);
    };
    const includeIsolationConflict = (target: Set<string>): boolean => {
      const exact = coarseViolationConflict(world, edgeById, state.depths, node.id);
      if (trackRejections) {
        searchReport.r3ConflictSets += 1;
        searchReport.r3ConflictSetSize += (exact ?? allAssigned).size;
        if (exact === undefined) searchReport.r3PathFallbacks += 1;
      }
      if (exact !== undefined) {
        for (const id of exact) target.add(id);
        return false;
      }
      includeAllAssigned(target);
      return true;
    };
    // A node with assigned neighbours only needs slots that can carry every
    // edge to them; without one, every slot is still possible (2-E).
    const assignedSlots: EmbedSlot[] = [];
    for (const edge of incident.get(node.id) as MissionEdge[]) {
      const other = state.assignment.get(edge.from === node.id ? edge.to : edge.from);
      if (other !== undefined) assignedSlots.push(other);
    }
    const nodeSlots = inherited ?? (assignedSlots.length === 0
      ? slots
      : slots.filter((slot) => assignedSlots.every((other) => sameColumn(slot, other) || adjacent(slot, other))));
    for (const slot of nodeSlots) {
      const slotConflict = new Set<string>();
      let slotConservative = false;
      const mergeSlotConflict = (): void => {
        if (slotConflict.size === 0) {
          includeAllAssigned(slotConflict);
          slotConservative = true;
        }
        for (const id of slotConflict) conflict.add(id);
        conservative ||= slotConservative;
      };
      const rejectConservatively = (): void => {
        includeAllAssigned(slotConflict);
        slotConservative = true;
        mergeSlotConflict();
      };
      const tiers = state.columnTiers.get(slot.column);
      let occupied = false;
      if (tiers !== undefined) {
        for (let delta = -tierWindow; delta <= tierWindow; delta += 1) {
          if (tiers.has(slot.tier + delta)) {
            occupied = true;
            break;
          }
        }
      }
      if (occupied) {
        if (rejections !== undefined) rejections.occupied += 1;
        rejectConservatively();
        continue;
      }
      for (const edge of incident.get(node.id) as MissionEdge[]) {
        const otherId = edge.from === node.id ? edge.to : edge.from;
        const other = state.assignment.get(otherId);
        if (other === undefined) continue;
        const relation = sameColumn(slot, other) ? 'same-column' : adjacent(slot, other) ? 'adjacent' : undefined;
        const fromTier = edge.from === node.id ? slot.tier : other.tier;
        const toTier = edge.to === node.id ? slot.tier : other.tier;
        if (relation === undefined || (edge.kind === 'oneWay' && fromTier <= toTier) ||
          !connectionTemplates.some((template) => template.applies({
            relation,
            deltaLayers: Math.abs(slot.tier - other.tier) * ctx.params.heightStepLayers,
            edgeKind: edge.kind,
          }))) {
          occupied = true;
          break;
        }
      }
      if (occupied) {
        if (rejections !== undefined) rejections.noTemplate += 1;
        rejectConservatively();
        continue;
      }
      const zoneConflict = zoneClearanceConflict(cachedZone(ctx, node, slot, zoneCache), node.id);
      if (zoneConflict !== undefined) {
        for (const owner of zoneConflict.owners) slotConflict.add(owner);
        slotConservative ||= zoneConflict.conservative;
        mergeSlotConflict();
        continue;
      }
      const zone = assignZone(node, slot);
      const assignedZones = state.zones;
      const enclosedZoneIds = state.enclosedZoneIds;
      const zoneCheckpoint = world.begin();
      addCoarseZone(world, ctx, zone, choiceFor(zone));
      if (!world.allLocksIsolated()) {
        if (rejections !== undefined) rejections.isolation += 1;
        slotConservative = includeIsolationConflict(slotConflict) || slotConservative;
        world.rollback(zoneCheckpoint);
        unassignZone(node);
        mergeSlotConflict();
        continue;
      }
      let edges = incident.get(node.id) as MissionEdge[];
      edges = edges.filter((edge) =>
        (edge.from === node.id && state.assignment.has(edge.to)) ||
        (edge.to === node.id && state.assignment.has(edge.from)));
      if (edges.length === 0) {
        // Without an assigned neighbour no template is instantiated: score only.
        feasibleSlots.push(slot);
        candidates.push({
          slot,
          added: [],
          score: embedScore(ctx.mission, state.assignment, state.connections, ctx.params.verticality, tierCount - 1),
          tie: embedRng.fork(`tie_${pathKey}_${node.id}_${slot.column.plotX}_${slot.column.plotZ}_${slot.tier}`).next(),
          order: `${slot.column.plotZ}:${slot.column.plotX}:${slot.tier}`,
        });
        world.rollback(zoneCheckpoint);
        unassignZone(node);
        if (stopAfter !== undefined && candidates.length > stopAfter) {
          complete = false;
          break;
        }
        continue;
      }
      const cached: PlacementCache = {
        zones: assignedZones,
        raw,
        templates: connectionTemplates,
        zoneCache,
      };
      const added: PlacedConnection[] = [];
      const localPorts = new Set<string>();
      let selectedAdded: PlacedConnection[] | undefined;
      const connectionsCheckpoint = world.begin();
      const combine = (index: number): boolean => {
        if (index === edges.length) {
          selectedAdded = [...added];
          return true;
        }
        const edge = edges[index] as MissionEdge;
        const plans = placementsForEdge(ctx, edge, state.assignment, state.connections,
          state.usedPorts, rng, cached, state.occupied, localPorts, rejections, undefined,
          (candidate) => {
            const clearance = placementClearanceConflict(candidate, node.id);
            if (clearance !== undefined) {
              for (const owner of clearance.owners) slotConflict.add(owner);
              slotConservative ||= clearance.conservative;
            }
            return clearance;
          });
        const ordered = (() => {
          const ranked = plans.map((plan) => {
            const signature = `${plan.template.id}:${plan.placement.fromPort.side}:${plan.placement.fromPort.slot}:${plan.placement.toPort.side}:${plan.placement.toPort.slot}`;
            return {
              plan,
              signature,
              tie: embedRng.fork(`plan_${pathKey}_${node.id}_${slot.column.plotX}_${slot.column.plotZ}_${slot.tier}_${edge.id}_${signature}`).next(),
            };
          }).sort((left, right) => left.tie - right.tie || left.signature.localeCompare(right.signature));
          return ranked.map((entry) => entry.plan);
        })();
        if (ordered.length === 0) {
          includeAllAssigned(slotConflict);
          slotConservative = true;
        }
        for (const plan of ordered) {
          const planCheckpoint = world.begin();
          added.push(plan);
          addOccupied(plan);
          state.connections.set(edge.id, plan);
          localPorts.add(portKey(plan.placement.fromPort));
          localPorts.add(portKey(plan.placement.toPort));
          addCoarseConnection(world, plan, plan.covered, enclosedZoneIds, coarseConnections);
          const isolated = world.allLocksIsolated();
          if (!isolated) {
            if (rejections !== undefined) {
              rejections.isolation += 1;
              recordCoveredDropRejection(world, plan);
            }
            slotConservative = includeIsolationConflict(slotConflict) || slotConservative;
          }
          if (isolated && combine(index + 1)) return true;
          localPorts.delete(portKey(plan.placement.fromPort));
          localPorts.delete(portKey(plan.placement.toPort));
          state.connections.delete(edge.id);
          removeOccupied(plan);
          added.pop();
          world.rollback(planCheckpoint);
        }
        return false;
      };
      const accepted = combine(0) && selectedAdded !== undefined;
      if (accepted) {
        const chosen = selectedAdded as PlacedConnection[];
        const connectionMap = new Map(state.connections);
        for (const connection of chosen) connectionMap.set(connection.placement.edge.id, connection);
        const score = embedScore(ctx.mission, state.assignment, connectionMap, ctx.params.verticality, tierCount - 1);
        feasibleSlots.push(slot);
        candidates.push({
          slot,
          added: chosen,
          score,
          tie: embedRng.fork(`tie_${pathKey}_${node.id}_${slot.column.plotX}_${slot.column.plotZ}_${slot.tier}`).next(),
          order: `${slot.column.plotZ}:${slot.column.plotX}:${slot.tier}`,
        });
      }
      // A successful combine leaves its plans on the stack; drop them again.
      for (const plan of added) {
        state.connections.delete(plan.placement.edge.id);
        removeOccupied(plan);
      }
      localPorts.clear();
      world.rollback(connectionsCheckpoint);
      world.rollback(zoneCheckpoint);
      unassignZone(node);
      if (!accepted) mergeSlotConflict();
      if (stopAfter !== undefined && candidates.length > stopAfter) {
        complete = false;
        break;
      }
    }
    candidates.sort((left, right) => right.score - left.score || left.tie - right.tie || left.order.localeCompare(right.order));
    return { candidates, feasibleSlots, complete, conflict, conservative, ...(rejections === undefined ? {} : { rejections }) };
  };

  const apply = (node: MissionNode, candidate: SlotCandidate): CoarseCheckpoint => {
    const zone = assignZone(node, candidate.slot);
    state.depths.set(node.id, state.assignment.size);
    addTier(candidate.slot);
    for (const connection of candidate.added) {
      state.connections.set(connection.placement.edge.id, connection);
      state.usedPorts.add(portKey(connection.placement.fromPort));
      state.usedPorts.add(portKey(connection.placement.toPort));
      addOccupied(connection);
    }
    const checkpoint = world.begin();
    addCoarseZone(world, ctx, zone, choiceFor(zone));
    for (const connection of candidate.added) {
      addCoarseConnection(world, connection, connection.covered, state.enclosedZoneIds, coarseConnections);
    }
    return checkpoint;
  };
  const undo = (node: MissionNode, candidate: SlotCandidate, checkpoint: CoarseCheckpoint): void => {
    world.rollback(checkpoint);
    unassignZone(node);
    state.depths.delete(node.id);
    removeTier(candidate.slot);
    for (const connection of candidate.added) {
      state.connections.delete(connection.placement.edge.id);
      state.usedPorts.delete(portKey(connection.placement.fromPort));
      state.usedPorts.delete(portKey(connection.placement.toPort));
      removeOccupied(connection);
    }
  };

  const hasAssignedNeighbour = (node: MissionNode): boolean => {
    for (const edge of incident.get(node.id) as MissionEdge[]) {
      const otherId = edge.from === node.id ? edge.to : edge.from;
      if (state.assignment.has(otherId)) return true;
    }
    return false;
  };

  // B-3 global dynamic MRV (2-E): frontier domains contain structurally valid
  // slots only. Full template combinations and R3-2 run for the selected node.
  // B-4a keys ties by assignment path; B-4b returns conflict sets so failed
  // subtrees can jump past assignments that cannot repair the conflict.
  const visit = (inherited?: ReadonlyMap<string, StructuralDomain>): VisitResult => {
    const assignedConflict = (): Set<string> => new Set(state.assignment.keys());
    if (state.assignment.size === ctx.mission.nodes.length) {
      ctx.zones = zoneList(ctx, state.assignment, zoneCache);
      ctx.connections = new Map(state.connections);
      const compatible = compatibleZoneGeometry(ctx, state.assignment);
      if (!compatible && trackRejections) searchReport.rejections.occupied += 1;
      return compatible ? { solved: true } : { solved: false, conflict: assignedConflict() };
    }
    if (visits >= EMBED_NODE_BUDGET) return { solved: false, conflict: assignedConflict() };
    visits += 1;
    const unassigned = ctx.mission.nodes.filter((node) => !state.assignment.has(node.id));
    const nextInherited = new Map<string, StructuralDomain>();
    let chosen: MissionNode | undefined;
    let chosenDomain: StructuralDomain | undefined;
    let chosenResult: SlotCandidates | undefined;
    let chosenCandidates: SlotCandidate[] = [];
    if (state.assignment.size === 0) {
      chosen = unassigned.find((node) => node.role === 'entrance') ?? unassigned[0];
      if (chosen === undefined) return { solved: false, conflict: new Set() };
      chosenResult = candidatesFor(chosen, inherited?.get(chosen.id)?.slots);
      chosenCandidates = chosenResult.candidates;
      if (chosenCandidates.length === 0) recordCompleteEmpty(chosenResult);
    } else {
      let bestDepth = Number.POSITIVE_INFINITY;
      for (const node of unassigned) {
        if (!hasAssignedNeighbour(node)) continue;
        const stopAfter = chosenDomain === undefined ? undefined : chosenDomain.slots.length;
        const domain = structuralDomainFor(node, inherited?.get(node.id), stopAfter);
        if (domain.complete) nextInherited.set(node.id, domain);
        if (domain.slots.length === 0) {
          if (trackRejections) {
            searchReport.frontierDomainEmpty += 1;
            searchReport.conflictSets += 1;
            if (domain.conservative) searchReport.conservativeConflictSets += 1;
          }
          return { solved: false, conflict: domain.conflict };
        }
        const depth = depths.get(node.id) ?? ctx.mission.nodes.length;
        if (chosenDomain === undefined || domain.slots.length < chosenDomain.slots.length ||
          (domain.slots.length === chosenDomain.slots.length &&
            (depth < bestDepth || (depth === bestDepth && node.id.localeCompare((chosen as MissionNode).id) < 0)))) {
          chosen = node;
          chosenDomain = domain;
          bestDepth = depth;
        }
      }
      if (chosen === undefined || chosenDomain === undefined) return { solved: false, conflict: assignedConflict() };
      chosenResult = candidatesFor(chosen, chosenDomain.slots);
      chosenCandidates = chosenResult.candidates;
      if (chosenCandidates.length === 0) recordCompleteEmpty(chosenResult, chosenDomain.conservative);
    }
    if (chosenCandidates.length === 0) {
      const conflict = new Set(chosenDomain?.conflict ?? []);
      for (const id of chosenResult?.conflict ?? []) conflict.add(id);
      return { solved: false, conflict: conflict.size === 0 ? assignedConflict() : conflict };
    }
    const conflict = new Set(chosenDomain?.conflict ?? []);
    for (const candidate of chosenCandidates) {
      const checkpoint = apply(chosen, candidate);
      const depth = state.depths.get(chosen.id) ?? state.assignment.size;
      const result = visit(nextInherited);
      if (result.solved) return result;
      undo(chosen, candidate, checkpoint);
      if (backjump && !result.conflict.has(chosen.id)) {
        let targetDepth = 0;
        for (const id of result.conflict) targetDepth = Math.max(targetDepth, state.depths.get(id) ?? 0);
        searchReport.backjumps += 1;
        searchReport.backjumpLevels += Math.max(1, depth - targetDepth);
        return result;
      }
      for (const id of result.conflict) {
        if (id !== chosen.id) conflict.add(id);
      }
      if (visits >= EMBED_NODE_BUDGET) break;
    }
    return { solved: false, conflict };
  };
  const solved = visit();
  ctx.embedVisits = visits;
  searchReport.visits = visits;
  ctx.hooks?.onEmbedSearch?.(searchReport);
  return solved.solved;
}

export function embedMission(ctx: GenContext, rng: Rng, backjump = true): boolean {
  const preflightRejection = embedPreflight(ctx);
  ctx.embedPreflightRejection = preflightRejection;
  if (preflightRejection !== undefined) {
    ctx.embedVisits = 0;
    // The zero counts stay accurate; the reason is what the trace needs.
    ctx.hooks?.onEmbedSearch?.({ ...emptySearchReport(), preflightRejection });
    return false;
  }
  if (!searchEmbed(ctx, rng, backjump)) return false;
  ctx.placements.clear();
  for (const zone of ctx.zones) {
    ctx.placements.set(zone.id, {
      zoneId: zone.id,
      plotX: (zone.aabb.min.x - Math.min(...ctx.zones.map((candidate) => candidate.aabb.min.x))) / PLOT_STRIDE,
      plotZ: (zone.aabb.min.z - Math.min(...ctx.zones.map((candidate) => candidate.aabb.min.z))) / PLOT_STRIDE,
    });
  }
  for (const node of ctx.mission.nodes) node.tier = ctx.zones.find((zone) => zone.id === node.id)?.tier ?? 0;
  ctx.connectors = [];
  ctx.locks = [];
  return true;
}

export function shortcutPlacements(ctx: GenContext, edge: MissionEdge, rng: Rng): PlacedConnection[] {
  const availableColumns = columns(ctx);
  const assignment = new Map<string, EmbedSlot>();
  for (const zone of ctx.zones) {
    const column = availableColumns.find((candidate) => candidate.minX === zone.aabb.min.x && candidate.minZ === zone.aabb.min.z);
    if (column !== undefined) assignment.set(zone.id, { column, tier: zone.tier });
  }
  const usedPorts = new Set<string>();
  for (const connection of ctx.connections.values()) {
    usedPorts.add(portKey(connection.placement.fromPort));
    usedPorts.add(portKey(connection.placement.toPort));
  }
  return placementsForEdge(ctx, edge, assignment, ctx.connections, usedPorts, rng);
}

export const embedPass: GenerationPass = {
  id: 'embed',
  run(ctx): void {
    if (!embedMission(ctx, ctx.rng)) throw new Error(`Unable to embed mission within ${EMBED_NODE_BUDGET} node expansions.`);
  },
};
