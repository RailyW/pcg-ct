import type { MissionEdge, MissionGraph, MissionNode, Rng, Zone } from '../core';
import { availableTierCount } from './plan';
import { collectConservativeSurfaces, templateSatisfiesIsolation } from './isolation';
import {
  BASE_FLOOR,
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
import type { PlacedConnection, PortSide, TemplatePlacement, CoarseSurface } from './templates';
import { headroomLayers, stackGapLayers } from '../validation/physics';
import type { GenContext, GenerationPass } from './types';

export const EMBED_NODE_BUDGET = 20000;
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

function zoneList(ctx: GenContext, assignment: EmbedAssignment): Zone[] {
  const zones = ctx.mission.nodes.filter((node) => assignment.has(node.id))
    .map((node) => makeZone(ctx, node, assignment.get(node.id) as EmbedSlot));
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

function placementsForEdge(
  ctx: GenContext,
  edge: MissionEdge,
  assignment: EmbedAssignment,
  connections: ReadonlyMap<string, PlacedConnection>,
  usedPorts: ReadonlySet<string>,
  rng: Rng,
  cached?: { zones: Zone[]; staticSurfaces: CoarseSurface[]; raw: Map<string, PlacedConnection[]> },
): PlacedConnection[] {
  const fromSlot = assignment.get(edge.from);
  const toSlot = assignment.get(edge.to);
  if (fromSlot === undefined || toSlot === undefined) return [];
  const relation = sameColumn(fromSlot, toSlot) ? 'same-column' : adjacent(fromSlot, toSlot) ? 'adjacent' : undefined;
  if (relation === undefined) return [];
  if (edge.kind === 'oneWay' && fromSlot.tier <= toSlot.tier) return [];
  const from = makeZone(ctx, ctx.mission.nodes.find((node) => node.id === edge.from) as MissionNode, fromSlot);
  const to = makeZone(ctx, ctx.mission.nodes.find((node) => node.id === edge.to) as MissionNode, toSlot);
  const deltaLayers = Math.abs(from.floorY - to.floorY);
  const templates = createConnectionTemplates(ctx.agent).filter((template) => template.applies({
    relation,
    deltaLayers,
    edgeKind: edge.kind,
  }));
  if (templates.length === 0) return [];
  const sides: PortSide[] = relation === 'adjacent'
    ? [directionBetween(from, to)]
    : ['north', 'east', 'south', 'west'];
  const cacheKey = `${edge.id}:${fromSlot.column.minX},${fromSlot.column.minZ},${fromSlot.tier}:${toSlot.column.minX},${toSlot.column.minZ},${toSlot.tier}`;
  let options = cached?.raw.get(cacheKey);
  if (options === undefined) {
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
  const result: PlacedConnection[] = [];
  const zones = cached?.zones ?? zoneList(ctx, assignment);
  const baseSurfaces = cached === undefined
    ? collectConservativeSurfaces({ ...ctx, zones, connections: new Map(connections) })
    : [
      ...cached.staticSurfaces,
      ...[...connections.values()].flatMap((connection) => connection.walkSurfaces),
    ];
  for (const candidate of options) {
    const { fromPort, toPort } = candidate.placement;
    if (usedPorts.has(portKey(fromPort)) || usedPorts.has(portKey(toPort))) continue;
    let valid = true;
    for (const other of connections.values()) {
      for (const cell of candidate.cells) {
        if (other.cellKeys.has(pointKey(cell))) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
    }
    if (!valid) continue;
    for (const zone of zones) {
      for (const cell of candidate.cells) {
        if (insideZoneVolume(ctx, cell, zone) && !candidate.portCells.has(pointKey(cell))) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
    }
    if (!valid) continue;
    if (!templateSatisfiesIsolation(candidate, baseSurfaces, ctx.agent)) continue;
    if (![...connections.values()].every((connection) =>
      templateSatisfiesIsolation(connection, candidate.walkSurfaces, ctx.agent))) continue;
    result.push(candidate);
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
}

interface SlotCandidate {
  slot: EmbedSlot;
  added: PlacedConnection[];
  score: number;
  tie: number;
  order: string;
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

function searchEmbed(ctx: GenContext, rng: Rng): boolean {
  const allColumns = columns(ctx);
  const tierCount = availableTierCount(ctx.params, ctx.agent);
  const slots = allColumns.flatMap((column) => Array.from({ length: tierCount }, (_, tier) => ({ column, tier })));
  if (slots.length === 0) return false;
  const state: SearchState = { assignment: new Map(), connections: new Map(), usedPorts: new Set() };
  const raw = new Map<string, PlacedConnection[]>();
  const depths = bfsDepths(ctx.mission);
  const stackGap = stackGapLayers(ctx.agent);
  const embedRng = rng.fork('embed');
  const connectionTemplates = createConnectionTemplates(ctx.agent);
  let visits = 0;

  const candidatesFor = (node: MissionNode, visit: number): SlotCandidate[] => {
    const candidates: SlotCandidate[] = [];
    for (const slot of slots) {
      let occupied = false;
      for (const [otherId, other] of state.assignment) {
        if (otherId !== node.id && other.column === slot.column && other.tier === slot.tier) occupied = true;
        if (other.column === slot.column &&
          Math.abs(other.tier - slot.tier) * ctx.params.heightStepLayers < stackGap) occupied = true;
      }
      if (occupied) continue;
      for (const edge of ctx.mission.edges) {
        const otherId = edge.from === node.id ? edge.to : edge.to === node.id ? edge.from : undefined;
        if (otherId === undefined) continue;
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
      if (occupied) continue;
      state.assignment.set(node.id, slot);
      const assignedZones = zoneList(ctx, state.assignment);
      const cached = {
        zones: assignedZones,
        staticSurfaces: collectConservativeSurfaces({ ...ctx, zones: assignedZones, connections: new Map() }),
        raw,
      };
      const newZoneSurfaces = cached.staticSurfaces.filter((surface) => surface.ownerId === node.id);
      if (![...state.connections.values()].every((connection) =>
        templateSatisfiesIsolation(connection, newZoneSurfaces, ctx.agent))) {
        state.assignment.delete(node.id);
        continue;
      }
      const edges = ctx.mission.edges.filter((edge) =>
        (edge.from === node.id && state.assignment.has(edge.to)) ||
        (edge.to === node.id && state.assignment.has(edge.from)));
      const added: PlacedConnection[] = [];
      const localPorts = new Set<string>();
      let selectedAdded: PlacedConnection[] | undefined;
      const combine = (index: number): boolean => {
        if (index === edges.length) {
          selectedAdded = [...added];
          return true;
        }
        const edge = edges[index] as MissionEdge;
        const ports = new Set([...state.usedPorts, ...localPorts]);
        const plans = placementsForEdge(ctx, edge, state.assignment, new Map([
          ...state.connections,
          ...added.map((connection) => [connection.placement.edge.id, connection] as const),
        ]), ports, rng, cached);
        const ranked = plans.map((plan) => {
          const signature = `${plan.template.id}:${plan.placement.fromPort.side}:${plan.placement.fromPort.slot}:${plan.placement.toPort.side}:${plan.placement.toPort.slot}`;
          return {
            plan,
            signature,
            tie: embedRng.fork(`plan_${visit}_${node.id}_${slot.column.plotX}_${slot.column.plotZ}_${slot.tier}_${edge.id}_${signature}`).next(),
          };
        }).sort((left, right) => left.tie - right.tie || left.signature.localeCompare(right.signature));
        for (const { plan } of ranked) {
          added.push(plan);
          localPorts.add(portKey(plan.placement.fromPort));
          localPorts.add(portKey(plan.placement.toPort));
          if (combine(index + 1)) return true;
          localPorts.delete(portKey(plan.placement.fromPort));
          localPorts.delete(portKey(plan.placement.toPort));
          added.pop();
        }
        return false;
      };
      if (combine(0) && selectedAdded !== undefined) {
        const chosen = selectedAdded as PlacedConnection[];
        const connectionMap = new Map(state.connections);
        for (const connection of chosen) connectionMap.set(connection.placement.edge.id, connection);
        candidates.push({
          slot,
          added: chosen,
          score: embedScore(ctx.mission, state.assignment, connectionMap, ctx.params.verticality, tierCount - 1),
          tie: embedRng.fork(`tie_${visit}_${node.id}_${slot.column.plotX}_${slot.column.plotZ}_${slot.tier}`).next(),
          order: `${slot.column.plotZ}:${slot.column.plotX}:${slot.tier}`,
        });
      }
      state.assignment.delete(node.id);
    }
    candidates.sort((left, right) => right.score - left.score || left.tie - right.tie || left.order.localeCompare(right.order));
    return candidates;
  };

  const apply = (node: MissionNode, candidate: SlotCandidate): void => {
    state.assignment.set(node.id, candidate.slot);
    for (const connection of candidate.added) {
      state.connections.set(connection.placement.edge.id, connection);
      state.usedPorts.add(portKey(connection.placement.fromPort));
      state.usedPorts.add(portKey(connection.placement.toPort));
    }
  };
  const undo = (node: MissionNode, candidate: SlotCandidate): void => {
    state.assignment.delete(node.id);
    for (const connection of candidate.added) {
      state.connections.delete(connection.placement.edge.id);
      state.usedPorts.delete(portKey(connection.placement.fromPort));
      state.usedPorts.delete(portKey(connection.placement.toPort));
    }
  };

  const visit = (precomputed: ReadonlyMap<string, SlotCandidate[]> = new Map()): boolean => {
    if (state.assignment.size === ctx.mission.nodes.length) {
      ctx.zones = zoneList(ctx, state.assignment);
      ctx.connections = new Map(state.connections);
      return compatibleZoneGeometry(ctx, state.assignment);
    }
    if (visits >= EMBED_NODE_BUDGET) return false;
    visits += 1;
    const remaining = ctx.mission.nodes.filter((node) => !state.assignment.has(node.id));
    const depth = Math.min(...remaining.map((node) => depths.get(node.id) ?? ctx.mission.nodes.length));
    const level = remaining.filter((node) => (depths.get(node.id) ?? ctx.mission.nodes.length) === depth);
    const choices: { node: MissionNode; candidates: SlotCandidate[] }[] = [];
    for (const node of level) {
      const candidates = precomputed.get(node.id) ?? candidatesFor(node, visits);
      choices.push({ node, candidates });
      if (candidates.length === 0) break;
    }
    choices.sort((left, right) => left.candidates.length - right.candidates.length || left.node.id.localeCompare(right.node.id));
    const selected = choices[0];
    if (selected === undefined || selected.candidates.length === 0) return false;
    for (const candidate of selected.candidates) {
      apply(selected.node, candidate);
      const unassigned = ctx.mission.nodes.filter((node) => !state.assignment.has(node.id)).sort((left, right) => {
        const constraints = (node: MissionNode): number => ctx.mission.edges.filter((edge) =>
          (edge.from === node.id && state.assignment.has(edge.to)) ||
          (edge.to === node.id && state.assignment.has(edge.from))).length;
        return constraints(right) - constraints(left) || left.id.localeCompare(right.id);
      });
      const forwardCandidates = new Map<string, SlotCandidate[]>();
      let forward = true;
      for (const node of unassigned) {
        const candidates = candidatesFor(node, visits);
        forwardCandidates.set(node.id, candidates);
        if (candidates.length === 0) {
          forward = false;
          break;
        }
      }
      if (forward && visit(forwardCandidates)) return true;
      undo(selected.node, candidate);
      if (visits >= EMBED_NODE_BUDGET) break;
    }
    return false;
  };
  return visit();
}

export function embedMission(ctx: GenContext, rng: Rng): boolean {
  if (!searchEmbed(ctx, rng)) return false;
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
