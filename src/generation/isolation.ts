import { DEFAULT_UNITS, DOOR_LAYERS } from '../core';
import type { AgentSpec, GridDimensions, GridPoint, LayoutUnits, Zone, ZoneEnclosure } from '../core';
import { headroomLayers, reach } from '../validation/physics';
import type { CoarseSurface, PlacedConnection } from './templates';
import { BASE_FLOOR, pointKey } from './templates';
import type { GenContext, GenerationPass } from './types';

export interface EnclosureDecision {
  kind: ZoneEnclosure;
  wallHeight: number;
}

function horizontalGapSquared(left: CoarseSurface['aabb'], right: CoarseSurface['aabb']): number {
  const dx = Math.max(0, left.min.x - right.max.x, right.min.x - left.max.x);
  const dz = Math.max(0, left.min.z - right.max.z, right.min.z - left.max.z);
  return dx * dx + dz * dz;
}

export function canCoarselyReach(
  from: CoarseSurface,
  to: CoarseSurface,
  agent: AgentSpec,
  units: LayoutUnits = DEFAULT_UNITS,
): boolean {
  if (to.y - from.y > agent.jumpLayers) return false;
  const limit = reach(Math.max(0, from.y - to.y), agent, units);
  return horizontalGapSquared(from.aabb, to.aabb) <= limit * limit;
}

export function zoneSurface(zone: Zone): CoarseSurface {
  return {
    y: zone.floorY,
    stage: zone.stage,
    ownerId: zone.id,
    aabb: {
      min: { x: zone.aabb.min.x, y: zone.floorY, z: zone.aabb.min.z },
      max: { x: zone.aabb.max.x, y: zone.floorY + 1, z: zone.aabb.max.z },
    },
  };
}

export function baseSurface(footprint: Uint8Array, dims: GridDimensions): CoarseSurface {
  let minX = dims.x;
  let minZ = dims.z;
  let maxX = 0;
  let maxZ = 0;
  for (let z = 0; z < dims.z; z += 1) {
    for (let x = 0; x < dims.x; x += 1) {
      if (footprint[x + dims.x * z] === 0) continue;
      minX = Math.min(minX, x);
      minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x + 1);
      maxZ = Math.max(maxZ, z + 1);
    }
  }
  return {
    y: BASE_FLOOR,
    stage: 0,
    ownerId: 'base',
    aabb: { min: { x: minX, y: BASE_FLOOR, z: minZ }, max: { x: maxX, y: BASE_FLOOR + 1, z: maxZ } },
  };
}

function possibleEnclosureSurface(zone: Zone, agent: AgentSpec, units: LayoutUnits): CoarseSurface {
  const surface = zoneSurface(zone);
  surface.y = zone.floorY + headroomLayers(agent, units) + 1;
  surface.aabb.min.y = surface.y;
  surface.aabb.max.y = surface.y + 1;
  surface.stage = 0;
  return surface;
}

export function conservativeZoneSurfaces(zone: Zone, agent: AgentSpec): CoarseSurface[] {
  return [
    zoneSurface(zone),
    ...(zone.stage > 0 ? [possibleEnclosureSurface(zone, agent, DEFAULT_UNITS)] : []),
  ];
}

export function collectConservativeSurfaces(ctx: GenContext): CoarseSurface[] {
  return [
    baseSurface(ctx.footprint, ctx.dims),
    ...ctx.zones.flatMap((zone) => conservativeZoneSurfaces(zone, ctx.agent)),
    ...[...ctx.connections.values()].flatMap((connection) => allConnectionSurfaces(connection)),
  ];
}

/** Every face a placed template contributes: walking surfaces plus stage-0 solid tops. */
export function allConnectionSurfaces(connection: PlacedConnection): CoarseSurface[] {
  return [...connection.walkSurfaces, ...connection.solidSurfaces, ...connection.doorSurfaces];
}

export function templateSatisfiesIsolation(
  candidate: PlacedConnection,
  surfaces: readonly CoarseSurface[],
  agent: AgentSpec,
  units: LayoutUnits = DEFAULT_UNITS,
): boolean {
  const edge = candidate.placement.edge;
  for (const target of candidate.walkSurfaces) {
    for (const source of surfaces) {
      if (source.stage >= target.stage) continue;
      if (source.ownerId === edge.from || source.ownerId === edge.to || source.ownerId === edge.id) continue;
      if (canCoarselyReach(source, target, agent, units)) return false;
    }
  }
  // Non-walk tops are counted at stage 0 as sources, but they are protected by
  // the template's own stage: no earlier-stage face may stand on them (2-B.1).
  for (const target of [...candidate.solidSurfaces, ...candidate.doorSurfaces]) {
    for (const source of surfaces) {
      if (source.stage >= candidate.stage) continue;
      if (source.ownerId === edge.from || source.ownerId === edge.to || source.ownerId === edge.id) continue;
      if (canCoarselyReach(source, target, agent, units)) return false;
    }
  }
  return true;
}

/**
 * Rule 1 direction 2: the candidate's stage-0 solid tops (door tops, shaft walls)
 * must not let a player reach an already placed stage>0 face or zone.
 */
export function templateAttacksHigherStage(
  candidate: PlacedConnection,
  targets: readonly CoarseSurface[],
  agent: AgentSpec,
  units: LayoutUnits = DEFAULT_UNITS,
): boolean {
  if (candidate.solidSurfaces.length === 0 && candidate.doorSurfaces.length === 0) return false;
  const edge = candidate.placement.edge;
  for (const source of candidate.solidSurfaces) {
    for (const target of targets) {
      if (target.stage <= 0) continue;
      if (target.ownerId === edge.from || target.ownerId === edge.to || target.ownerId === edge.id) continue;
      if (canCoarselyReach(source, target, agent, units)) return true;
    }
  }
  for (const source of candidate.doorSurfaces) {
    for (const target of targets) {
      if (target.stage <= 0) continue;
      if (target.ownerId === edge.from || target.ownerId === edge.to || target.ownerId === edge.id) continue;
      if (canCoarselyReach(source, target, agent, units)) return true;
    }
  }
  return false;
}

/**
 * Rule 2 target range for a zone: its plot floor plus the door cells that lead
 * into it (2-C). A threat that can reach the doorway can enter the zone.
 */
export function zoneRangeSurfaces(
  zone: Zone,
  connections: Iterable<PlacedConnection>,
): CoarseSurface[] {
  const targets = [zoneSurface(zone)];
  const doorCells = new Map<string, GridPoint>();
  for (const connection of connections) {
    if (connection.placement.edge.to !== zone.id) continue;
    for (const cell of connection.doorCells) {
      if (cell.y !== zone.floorY) continue;
      doorCells.set(pointKey(cell), cell);
    }
  }
  for (const cell of doorCells.values()) {
    targets.push({
      y: zone.floorY,
      stage: zone.stage,
      ownerId: zone.id,
      aabb: { min: { ...cell }, max: { x: cell.x + 1, y: zone.floorY + 1, z: cell.z + 1 } },
    });
  }
  return targets;
}

export function computeEnclosures(ctx: GenContext): Map<string, EnclosureDecision> {
  const decisions = new Map<string, EnclosureDecision>(ctx.zones.map((zone) => [zone.id, { kind: 'none', wallHeight: 0 }]));
  const headroom = headroomLayers(ctx.agent);
  for (let iteration = 0; iteration <= ctx.zones.length * (headroom + 1); iteration += 1) {
    let changed = false;
    const actualSurfaces = ctx.zones.flatMap((zone) => {
      const decision = decisions.get(zone.id) as EnclosureDecision;
      if (decision.kind === 'none') return [];
      const surface = zoneSurface(zone);
      surface.stage = 0;
      surface.y = zone.floorY + (decision.kind === 'hall' ? headroom + 1 : decision.wallHeight);
      surface.aabb.min.y = surface.y;
      surface.aabb.max.y = surface.y + 1;
      return [surface];
    });
    const surfaces = [
      baseSurface(ctx.footprint, ctx.dims),
      ...ctx.zones.map(zoneSurface),
      ...[...ctx.connections.values()].flatMap((connection) => allConnectionSurfaces(connection)),
      ...actualSurfaces,
    ];
    for (const zone of ctx.zones) {
      if (zone.stage === 0) continue;
      const previous = decisions.get(zone.id) as EnclosureDecision;
      const targets = zoneRangeSurfaces(zone, ctx.connections.values());
      const ownDoorOwners = new Set([...ctx.connections.values()]
        .filter((connection) => connection.placement.edge.to === zone.id)
        .map((connection) => connection.placement.edge.id));
      const threats = surfaces.filter((source) => source.ownerId !== zone.id &&
        !ownDoorOwners.has(source.ownerId) && source.stage < zone.stage &&
        targets.some((target) => canCoarselyReach(source, target, ctx.agent)));
      let next: EnclosureDecision = { kind: 'none', wallHeight: 0 };
      if (threats.length > 0) {
        const height = Math.max(
          ctx.agent.jumpLayers + 1,
          Math.max(...threats.map((source) => source.y)) - zone.floorY + ctx.agent.jumpLayers + 1,
        );
        next = height <= headroom
          ? { kind: 'courtyard', wallHeight: height }
          : { kind: 'hall', wallHeight: headroom + 1 };
      }
      const rank = (kind: ZoneEnclosure): number => kind === 'none' ? 0 : kind === 'courtyard' ? 1 : 2;
      const merged = rank(next.kind) > rank(previous.kind)
        ? next
        : { kind: previous.kind, wallHeight: Math.max(previous.wallHeight, next.wallHeight) };
      if (merged.kind !== previous.kind || merged.wallHeight !== previous.wallHeight) {
        decisions.set(zone.id, merged);
        changed = true;
      }
    }
    if (!changed) return decisions;
  }
  throw new Error('Zone enclosure fixed point did not terminate.');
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
    throw new Error(`Enclosure ${kind} conflicts at ${pointKey(cell)}.`);
  }
  ctx.grid.set(cell, kind);
}

export const enclosePass: GenerationPass = {
  id: 'enclose',
  run(ctx): void {
    const decisions = computeEnclosures(ctx);
    const ports = new Set<string>();
    for (const connection of ctx.connections.values()) {
      for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
        for (const cell of port.inside) ports.add(pointKey(cell));
      }
    }
    const headroom = headroomLayers(ctx.agent);
    for (const zone of ctx.zones) {
      const decision = decisions.get(zone.id) as EnclosureDecision;
      zone.enclosure = decision.kind;
      if (decision.kind === 'none') continue;
      const wallHeight = decision.kind === 'hall' ? headroom : decision.wallHeight;
      for (const base of perimeterCells(zone)) {
        if (ports.has(pointKey(base))) continue;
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
      const height = Math.max(DOOR_LAYERS, decision.kind === 'courtyard' ? decision.wallHeight : headroom);
      for (const base of [...connection.placement.toPort.outside, ...connection.placement.toPort.inside]) {
        for (let offset = 0; offset < height; offset += 1) {
          const cell = { x: base.x, y: zone.floorY + offset, z: base.z };
          const current = ctx.grid.get(cell);
          if (current === 'door') continue;
          if (current !== 'empty' && current !== 'ladder' && current !== 'shaft') {
            throw new Error(`Door fill conflicts at ${pointKey(cell)}.`);
          }
          ctx.grid.set(cell, 'door');
        }
      }
    }
  },
};
