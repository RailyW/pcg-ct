import type {
  MissionEdge,
  MissionGraph,
  MissionNode,
  Rng,
} from '../core';
import { availableTierCount } from './plan';
import type { GenContext, GenerationPass } from './types';

const PLOT_SIZE = 6;
const FLOOR_CLEARANCE = 5;
const LOCK_COLORS = [0xe74c3c, 0x3498db, 0xf1c40f, 0x9b59b6] as const;

interface Slot {
  plotX: number;
  plotZ: number;
  tier: number;
}

function slotKey(slot: Slot): string {
  return `${slot.plotX},${slot.plotZ},${slot.tier}`;
}

function plotKey(slot: Slot): string {
  return `${slot.plotX},${slot.plotZ}`;
}

class DisjointSets {
  private readonly parents = new Map<string, string>();

  public constructor(ids: readonly string[]) {
    for (const id of ids) this.parents.set(id, id);
  }

  public find(id: string): string {
    const parent = this.parents.get(id) as string;
    if (parent === id) return id;
    const root = this.find(parent);
    this.parents.set(id, root);
    return root;
  }

  public union(left: string, right: string): void {
    this.parents.set(this.find(right), this.find(left));
  }
}

function shuffled<T>(values: readonly T[], rng: Rng): T[] {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = rng.int(0, index + 1);
    [result[index], result[other]] = [result[other] as T, result[index] as T];
  }
  return result;
}

function fixedTiers(graph: MissionGraph, tierCount: number): Map<string, number> | undefined {
  const fixed = new Map<string, number>();
  const set = (id: string, tier: number): boolean => {
    if (tier >= tierCount) return false;
    const previous = fixed.get(id);
    if (previous !== undefined && previous !== tier) return false;
    fixed.set(id, tier);
    return true;
  };
  const entrance = graph.nodes.find((candidate) => candidate.role === 'entrance');
  const goal = graph.nodes.find((candidate) => candidate.role === 'goal');
  if (entrance !== undefined && !set(entrance.id, 0)) return undefined;
  if (goal !== undefined && !set(goal.id, tierCount - 1)) return undefined;
  return fixed;
}

function incidentEdges(graph: MissionGraph, nodeId: string): MissionEdge[] {
  return graph.edges.filter((edge) => edge.from === nodeId || edge.to === nodeId);
}

function assignTiers(graph: MissionGraph, tierCount: number, rng: Rng): Map<string, number> | undefined {
  const assignment = fixedTiers(graph, tierCount);
  if (assignment === undefined) return undefined;
  const lockTriples = graph.edges.filter((edge) => edge.kind === 'locked' && edge.keyId !== undefined).map((edge) => ({
    base: edge.from,
    key: edge.keyId as string,
    lock: edge.to,
  }));
  let visits = 0;
  const canAssign = (current: MissionNode, tier: number): boolean => {
    for (const edge of incidentEdges(graph, current.id)) {
      const other = assignment.get(edge.from === current.id ? edge.to : edge.from);
      if (other === undefined) continue;
      const source = edge.from === current.id ? tier : other;
      const target = edge.to === current.id ? tier : other;
      if (edge.kind === 'oneWay' && source <= target) return false;
      if (edge.kind === 'shortcut' && source !== target + 1) return false;
    }
    for (const triple of lockTriples) {
      if (current.id !== triple.base && current.id !== triple.key && current.id !== triple.lock) continue;
      const base = current.id === triple.base ? tier : assignment.get(triple.base);
      const key = current.id === triple.key ? tier : assignment.get(triple.key);
      const lock = current.id === triple.lock ? tier : assignment.get(triple.lock);
      if (base !== undefined && key !== undefined && base >= key) return false;
      if (key !== undefined && lock !== undefined && key >= lock) return false;
    }
    return true;
  };
  const tiers = Array.from({ length: tierCount }, (_, tier) => tier);
  const visit = (): boolean => {
    if (assignment.size === graph.nodes.length) return true;
    if (visits >= 10000) return false;
    visits += 1;
    const unassigned = graph.nodes.filter((candidate) => !assignment.has(candidate.id));
    unassigned.sort((left, right) => {
      const leftConnections = incidentEdges(graph, left.id).filter((edge) => assignment.has(edge.from === left.id ? edge.to : edge.from)).length;
      const rightConnections = incidentEdges(graph, right.id).filter((edge) => assignment.has(edge.from === right.id ? edge.to : edge.from)).length;
      const leftLock = lockTriples.some((triple) => triple.base === left.id || triple.key === left.id || triple.lock === left.id) ? 1 : 0;
      const rightLock = lockTriples.some((triple) => triple.base === right.id || triple.key === right.id || triple.lock === right.id) ? 1 : 0;
      return rightConnections - leftConnections || rightLock - leftLock || left.progress - right.progress || left.id.localeCompare(right.id);
    });
    const current = unassigned[0] as MissionNode;
    const candidates = shuffled(tiers, rng.fork(`tier_${current.id}_${visits}`));
    candidates.sort((left, right) => Math.abs(left - current.tier) - Math.abs(right - current.tier));
    for (const tier of candidates) {
      if (!canAssign(current, tier)) continue;
      assignment.set(current.id, tier);
      const deadEnd = graph.nodes.some((candidate) =>
        !assignment.has(candidate.id) && !tiers.some((candidateTier) => canAssign(candidate, candidateTier)));
      if (!deadEnd && visit()) return true;
      assignment.delete(current.id);
    }
    return false;
  };
  return visit() ? assignment : undefined;
}

function assignmentScore(graph: MissionGraph, assignment: ReadonlyMap<string, Slot>, verticality: number): number {
  const slots = [...assignment.values()];
  if (slots.length === 0) return Number.NEGATIVE_INFINITY;
  const plots = new Set(slots.map(plotKey));
  let stackedPairs = 0;
  for (let left = 0; left < slots.length; left += 1) {
    for (let right = left + 1; right < slots.length; right += 1) {
      if (plotKey(slots[left] as Slot) === plotKey(slots[right] as Slot)) stackedPairs += 1;
    }
  }
  const minX = Math.min(...slots.map((slot) => slot.plotX));
  const maxX = Math.max(...slots.map((slot) => slot.plotX));
  const minZ = Math.min(...slots.map((slot) => slot.plotZ));
  const maxZ = Math.max(...slots.map((slot) => slot.plotZ));
  const area = Math.max(1, (maxX - minX + 1) * (maxZ - minZ + 1));
  let spiral = 0;
  let longEdges = 0;
  for (const edge of graph.edges) {
    const from = assignment.get(edge.from);
    const to = assignment.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (plotKey(from) === plotKey(to) && from.tier < to.tier) spiral += 1;
    if (Math.abs(from.plotX - to.plotX) + Math.abs(from.plotZ - to.plotZ) > 1) longEdges += 1;
  }
  const goal = graph.nodes.find((candidate) => candidate.role === 'goal');
  const goalSlot = goal === undefined ? undefined : assignment.get(goal.id);
  const centerX = (minX + maxX) / 2;
  const centerZ = (minZ + maxZ) / 2;
  const goalCenter = goalSlot === undefined ? 0 : 1 / (1 + Math.abs(goalSlot.plotX - centerX) + Math.abs(goalSlot.plotZ - centerZ));
  return verticality * 8 * stackedPairs / slots.length + 12 / area + spiral * 0.5 + goalCenter - plots.size / slots.length - longEdges * 2;
}

function embedAttempt(
  graph: MissionGraph,
  ctx: GenContext,
  rng: Rng,
  maximumOpenTierDifference = Number.POSITIVE_INFINITY,
): Map<string, Slot> | undefined {
  const tierCount = availableTierCount(ctx.params);
  const fixed = assignTiers(graph, tierCount, rng.fork('tier_assignment'));
  if (fixed === undefined) return undefined;
  const groups = new DisjointSets(graph.nodes.map((candidate) => candidate.id));
  for (const edge of graph.edges) {
    if (edge.kind === 'locked' && edge.keyId !== undefined) {
      groups.union(edge.from, edge.to);
      groups.union(edge.from, edge.keyId);
    }
  }
  const lockTriples = graph.edges.filter((edge) => edge.kind === 'locked' && edge.keyId !== undefined).map((edge) => ({
    base: edge.from,
    key: edge.keyId as string,
    lock: edge.to,
  }));
  const plotCountX = Math.floor(ctx.dims.x / PLOT_SIZE);
  const plotCountZ = Math.floor(ctx.dims.z / PLOT_SIZE);
  const allSlots: Slot[] = [];
  for (let plotZ = 0; plotZ < plotCountZ; plotZ += 1) {
    for (let plotX = 0; plotX < plotCountX; plotX += 1) {
      for (let tier = 0; tier < tierCount; tier += 1) allSlots.push({ plotX, plotZ, tier });
    }
  }
  const assignment = new Map<string, Slot>();
  const used = new Set<string>();
  let visits = 0;
  const maximumVisits = 50000;

  const candidatesFor = (current: MissionNode): Slot[] => {
    const groupMembers = graph.nodes.filter((candidate) => groups.find(candidate.id) === groups.find(current.id) && assignment.has(candidate.id));
    const requiredPlot = groupMembers.length === 0 ? undefined : assignment.get((groupMembers[0] as MissionNode).id);
    const candidates = shuffled(allSlots, rng.fork(`slot_${current.id}_${visits}`)).filter((slot) => {
      if (used.has(slotKey(slot))) return false;
      const fixedTier = fixed.get(current.id);
      if (fixedTier !== undefined && slot.tier !== fixedTier) return false;
      if (requiredPlot !== undefined && plotKey(requiredPlot) !== plotKey(slot)) return false;
      for (const edge of incidentEdges(graph, current.id)) {
        const otherId = edge.from === current.id ? edge.to : edge.from;
        const other = assignment.get(otherId);
        if (other === undefined) continue;
        const plotDistance = Math.abs(slot.plotX - other.plotX) + Math.abs(slot.plotZ - other.plotZ);
        const maximumPlotDistance = edge.kind === 'open' ? 2 : 1;
        if (plotDistance > maximumPlotDistance) return false;
        if (edge.kind === 'shortcut' && plotDistance !== 1) return false;
        if (plotDistance === 1 && edge.kind !== 'shortcut' && Math.abs(slot.tier - other.tier) > maximumOpenTierDifference) return false;
        if (edge.kind === 'oneWay' || edge.kind === 'shortcut') {
          const source = edge.from === current.id ? slot : other;
          const target = edge.to === current.id ? slot : other;
          if (source.tier <= target.tier) return false;
          if (edge.kind === 'shortcut' && source.tier !== target.tier + 1) return false;
        }
      }
      for (const triple of lockTriples) {
        if (current.id !== triple.base && current.id !== triple.key && current.id !== triple.lock) continue;
        const base = current.id === triple.base ? slot : assignment.get(triple.base);
        const key = current.id === triple.key ? slot : assignment.get(triple.key);
        const lock = current.id === triple.lock ? slot : assignment.get(triple.lock);
        if (base !== undefined && key !== undefined && base.tier >= key.tier) return false;
        if (key !== undefined && lock !== undefined && key.tier >= lock.tier) return false;
      }
      return true;
    });
    candidates.sort((left, right) => {
      const leftVertical = incidentEdges(graph, current.id).filter((edge) => {
        const other = assignment.get(edge.from === current.id ? edge.to : edge.from);
        return other !== undefined && plotKey(other) === plotKey(left);
      }).length;
      const rightVertical = incidentEdges(graph, current.id).filter((edge) => {
        const other = assignment.get(edge.from === current.id ? edge.to : edge.from);
        return other !== undefined && plotKey(other) === plotKey(right);
      }).length;
      return (rightVertical - leftVertical) * ctx.params.verticality;
    });
    return candidates;
  };

  const visit = (): boolean => {
    if (assignment.size === graph.nodes.length) return true;
    if (visits >= maximumVisits) return false;
    visits += 1;
    let current: MissionNode | undefined;
    let candidates: Slot[] | undefined;
    for (const candidate of graph.nodes) {
      if (assignment.has(candidate.id)) continue;
      const candidateSlots = candidatesFor(candidate);
      if (candidateSlots.length === 0) return false;
      if (candidates === undefined || candidateSlots.length < candidates.length ||
        (candidateSlots.length === candidates.length && candidate.id.localeCompare((current as MissionNode).id) < 0)) {
        current = candidate;
        candidates = candidateSlots;
      }
    }
    if (current === undefined || candidates === undefined) return false;
    for (const slot of candidates) {
      assignment.set(current.id, slot);
      used.add(slotKey(slot));
      if (visit()) return true;
      assignment.delete(current.id);
      used.delete(slotKey(slot));
      if (visits >= maximumVisits) break;
    }
    return false;
  };
  return visit() ? assignment : undefined;
}

function simplifyMission(graph: MissionGraph): string | undefined {
  const shortcut = graph.edges.find((edge) => edge.kind === 'shortcut');
  if (shortcut !== undefined) {
    graph.edges = graph.edges.filter((edge) => edge !== shortcut);
    return 'shortcutLoop';
  }
  const vista = graph.nodes.find((candidate) => candidate.role === 'vista');
  if (vista !== undefined) {
    const edges = incidentEdges(graph, vista.id);
    if (edges.length === 2) {
      const [first, second] = edges as [MissionEdge, MissionEdge];
      const from = first.from === vista.id ? first.to : first.from;
      const to = second.from === vista.id ? second.to : second.from;
      graph.nodes = graph.nodes.filter((candidate) => candidate.id !== vista.id);
      graph.edges = graph.edges.filter((edge) => !edges.includes(edge));
      graph.edges.push({ id: `edge_fallback_${graph.edges.length}`, from, to, kind: 'open' });
      return 'vista';
    }
  }
  for (const candidate of graph.nodes) {
    if (candidate.role !== 'normal') continue;
    const incident = incidentEdges(graph, candidate.id);
    if (incident.length !== 2) continue;
    const edges = incident.filter((edge) => edge.kind === 'open');
    if (edges.length !== 2) continue;
    const [first, second] = edges as [MissionEdge, MissionEdge];
    const from = first.from === candidate.id ? first.to : first.from;
    const to = second.from === candidate.id ? second.to : second.from;
    if (!graph.edges.some((edge) => edge.kind === 'open' && ((edge.from === from && edge.to === to) || (edge.from === to && edge.to === from)))) continue;
    graph.nodes = graph.nodes.filter((missionNode) => missionNode.id !== candidate.id);
    graph.edges = graph.edges.filter((edge) => !edges.includes(edge));
    return 'altRoute';
  }
  return undefined;
}

function fallbackAssignment(graph: MissionGraph, ctx: GenContext): Map<string, Slot> {
  const result = new Map<string, Slot>();
  const tierCount = availableTierCount(ctx.params);
  const fixed = fixedTiers(graph, tierCount) ?? new Map<string, number>();
  const used = new Set<string>();
  for (const [index, missionNode] of graph.nodes.entries()) {
    const plotX = index % Math.floor(ctx.dims.x / PLOT_SIZE);
    const plotZ = Math.floor(index / Math.floor(ctx.dims.x / PLOT_SIZE)) % Math.floor(ctx.dims.z / PLOT_SIZE);
    let tier = fixed.get(missionNode.id) ?? index % tierCount;
    while (used.has(`${plotX},${plotZ},${tier}`)) tier = (tier + 1) % tierCount;
    const slot = { plotX, plotZ, tier };
    result.set(missionNode.id, slot);
    used.add(slotKey(slot));
  }
  return result;
}

function materialize(ctx: GenContext, assignment: ReadonlyMap<string, Slot>): void {
  ctx.zones = [];
  ctx.placements.clear();
  ctx.connectors = [];
  ctx.locks = [];
  ctx.unrealized = [];
  ctx.unrealizedLocks = [];
  for (const missionNode of ctx.mission.nodes) {
    const slot = assignment.get(missionNode.id) as Slot;
    missionNode.tier = slot.tier;
    const plotWidth = Math.min(PLOT_SIZE, ctx.dims.x - slot.plotX * PLOT_SIZE);
    const plotDepth = Math.min(PLOT_SIZE, ctx.dims.z - slot.plotZ * PLOT_SIZE);
    const maximumSize = Math.max(2, Math.min(4, plotWidth - 2, plotDepth - 2));
    const dropTarget = ctx.mission.edges.some((edge) => edge.kind === 'oneWay' && edge.to === missionNode.id);
    const size = missionNode.role === 'key' ? 2 : dropTarget ? maximumSize : Math.max(2, maximumSize - (slot.tier % 3));
    const floorY = 2 + slot.tier * FLOOR_CLEARANCE;
    const minX = slot.plotX * PLOT_SIZE + 1;
    const minZ = slot.plotZ * PLOT_SIZE + 1;
    ctx.zones.push({
      id: missionNode.id,
      tier: slot.tier,
      role: missionNode.role,
      stage: 0,
      support: slot.tier === 0 ? 'ground' : 'overhang',
      floorY,
      aabb: {
        min: { x: minX, y: slot.tier === 0 ? 1 : floorY - 1, z: minZ },
        max: { x: minX + size, y: floorY, z: minZ + size },
      },
    });
    ctx.placements.set(missionNode.id, {
      zoneId: missionNode.id,
      plotX: slot.plotX,
      plotZ: slot.plotZ,
      verticalSide: 'west',
    });
  }
  for (const edge of ctx.mission.edges) {
    const from = ctx.zones.find((zone) => zone.id === edge.from);
    const to = ctx.zones.find((zone) => zone.id === edge.to);
    if (from === undefined || to === undefined) continue;
    const samePlot = ctx.placements.get(from.id)?.plotX === ctx.placements.get(to.id)?.plotX &&
      ctx.placements.get(from.id)?.plotZ === ctx.placements.get(to.id)?.plotZ;
    const lockId = edge.kind === 'locked' ? `lock_${edge.keyId}` : undefined;
    ctx.connectors.push({
      id: edge.id,
      kind: edge.kind === 'oneWay' ? 'drop' : samePlot ? 'ladder' : 'bridge',
      from: edge.from,
      to: edge.to,
      cells: [],
      dir: samePlot ? 'up' : 'east',
      traversal: edge.kind === 'oneWay' ? 'oneWay' : 'both',
      ...(lockId === undefined ? {} : { lockId }),
      ...(edge.kind === 'shortcut' && edge.opensFrom !== undefined ? { shortcut: { opensFrom: edge.opensFrom } } : {}),
    });
    if (edge.kind === 'locked' && edge.keyId !== undefined && lockId !== undefined) {
      ctx.locks.push({
        id: lockId,
        keyId: edge.keyId,
        color: LOCK_COLORS[ctx.locks.length % LOCK_COLORS.length] as number,
        connectorId: edge.id,
        cells: [],
      });
    }
  }
}

export const embedPass: GenerationPass = {
  id: 'embed',
  run(ctx: GenContext): void {
    let best: Map<string, Slot> | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = embedAttempt(ctx.mission, ctx, ctx.rng.fork('embed').fork(`attempt_${attempt}`));
      if (candidate === undefined) continue;
      const score = assignmentScore(ctx.mission, candidate, ctx.params.verticality);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    while (best === undefined) {
      const removed = simplifyMission(ctx.mission);
      if (removed === undefined) break;
      ctx.diagnostics.push({ code: 'embed-pattern-fallback', severity: 'warning', message: `Removed one ${removed} pattern after embedding attempts failed.` });
      best = embedAttempt(ctx.mission, ctx, ctx.rng.fork('embed').fork(`fallback_${removed}`));
    }
    if (best === undefined) {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        best = embedAttempt(ctx.mission, ctx, ctx.rng.fork('embed').fork(`relaxed_${attempt}`));
        if (best !== undefined) {
          ctx.diagnostics.push({ code: 'embed-relaxed-height', severity: 'warning', message: 'Used relaxed ramp heights while preserving all lock and one-way constraints.' });
          break;
        }
      }
    }
    if (best === undefined) {
      best = fallbackAssignment(ctx.mission, ctx);
      ctx.diagnostics.push({ code: 'embed-constructive-fallback', severity: 'warning', message: 'Used the non-throwing constructive embedding fallback.' });
    }
    materialize(ctx, best);
  },
};
