import { DEFAULT_UNITS, DOOR_LAYERS } from '../core';
import type { GridPoint, Zone, ZoneEnclosure } from '../core';
import { CoarseWorld, canCoarselyReach } from '../validation/coarse';
import { headroomLayers } from '../validation/physics';
import type { CoarseDecisions, ZoneEnclosureChoice } from './coarse';
import { searchCovered } from './coverage';
import { buildCoarseWorld } from './coarse';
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
    maximum = Math.max(maximum, node.y);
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

  for (const item of items) {
    if (item.zone !== undefined) {
      const zone = item.zone;
      const candidates: ZoneEnclosureChoice[] = [NONE];
      const threatHeight = threatenedHeight(ctx, decisionsFor(enclosure, covered), zone, headroom);
      if (threatHeight <= headroom) candidates.push({ kind: 'courtyard', wallHeight: threatHeight });
      candidates.push({ kind: 'hall', wallHeight: headroom + 1 });
      for (const candidate of candidates) {
        enclosure.set(zone.id, candidate);
        if (worldFor(ctx, decisionsFor(enclosure, covered)).allLocksIsolated()) break;
      }
      continue;
    }
    const edgeId = item.edgeId as string;
    // Try the cheapest setting first (R3-4): drop the cover and keep it only
    // when the uncovered template exposes a behind surface.
    covered.delete(edgeId);
    if (worldFor(ctx, decisionsFor(enclosure, covered)).allLocksIsolated()) continue;
    covered.add(edgeId);
  }

  for (const connection of ctx.connections.values()) {
    connection.placement.covered = covered.has(connection.placement.edge.id);
  }
  const result = new Map<string, EnclosureDecision>();
  for (const zone of ctx.zones) {
    const choice = enclosure.get(zone.id) as ZoneEnclosureChoice;
    result.set(zone.id, { kind: choice.kind, wallHeight: choice.wallHeight });
  }
  ctx.enclosureDecisions = result;
  return result;
}

function perimeterCells(zone: Zone): GridPoint[] {
  const cells: GridPoint[] = [];
  for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
    for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
      if (x !== zone.aabb.min.x && x !== zone.aabb.max.x - 1 &&
        z !== zone.aabb.min.z && z !== zone.aabb.max.z - 1) continue;
      cells.push({ x, y: zone.floorY, z });
    }
  }
  return cells;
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
    const ports = new Set<string>();
    for (const connection of ctx.connections.values()) {
      for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
        for (const cell of port.inside) ports.add(`${cell.x},${cell.y},${cell.z}`);
      }
    }
    const headroom = headroomLayers(ctx.agent);
    for (const zone of ctx.zones) {
      const decision = decisions.get(zone.id) as EnclosureDecision;
      zone.enclosure = decision.kind;
      if (decision.kind === 'none') continue;
      const wallHeight = decision.kind === 'hall' ? headroom : decision.wallHeight;
      for (const base of perimeterCells(zone)) {
        if (ports.has(`${base.x},${base.y},${base.z}`)) continue;
        for (let offset = 0; offset < wallHeight; offset += 1) {
          writeEmpty(ctx, { ...base, y: zone.floorY + offset }, 'wall');
        }
      }
      if (decision.kind === 'hall') {
        const covered = ctx.zones.some((other) => other.id !== zone.id &&
          other.aabb.min.x === zone.aabb.min.x && other.aabb.min.z === zone.aabb.min.z &&
          other.floorY > zone.floorY);
        if (!covered) {
          for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
            for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
              const cell = { x, y: zone.floorY + headroom, z };
              if (ctx.grid.get(cell) === 'empty') ctx.grid.set(cell, 'wall');
            }
          }
        }
      }
    }
    for (const connection of ctx.connections.values()) {
      const zone = ctx.zones.find((candidate) => candidate.id === connection.placement.edge.to);
      if (zone === undefined || connection.doorCells.length === 0) continue;
      const decision = decisions.get(zone.id) as EnclosureDecision;
      const height = Math.max(
        DOOR_LAYERS,
        decision.kind === 'courtyard'
          ? decision.wallHeight
          : decision.kind === 'none'
            ? DOOR_LAYERS
            : headroom,
      );
      for (const base of [...connection.placement.toPort.outside, ...connection.placement.toPort.inside]) {
        for (let offset = 0; offset < height; offset += 1) {
          const cell = { x: base.x, y: zone.floorY + offset, z: base.z };
          const current = ctx.grid.get(cell);
          if (current === 'door') continue;
          if (current !== 'empty' && current !== 'ladder' && current !== 'shaft') {
            throw new Error(`Door fill conflicts at ${cell.x},${cell.y},${cell.z}.`);
          }
          ctx.grid.set(cell, 'door');
        }
      }
    }
  },
};

