import { DEFAULT_UNITS } from '../core';
import type { GridPoint, Zone, ZoneEnclosure } from '../core';
import { zoneAnchor } from '../core';
import { CoarseWorld } from '../validation/coarse';
import type { CoarseFragment, CoarseGate, CoarseLock } from '../validation/coarse';
import { headroomLayers } from '../validation/physics';
import { BASE_FLOOR, pointKey } from './templates';
import type { PlacedConnection } from './templates';
import type { GenContext } from './types';

export interface ZoneEnclosureChoice {
  kind: ZoneEnclosure;
  /** Wall height in layers; only meaningful for `courtyard`. */
  wallHeight: number;
}

export interface CoarseDecisions {
  enclosure: Map<string, ZoneEnclosureChoice>;
  covered: Set<string>;
}

function manhattan(left: GridPoint, right: GridPoint): number {
  return Math.abs(left.x - right.x) + Math.abs(left.z - right.z);
}

export function coarseLocks(ctx: GenContext): CoarseLock[] {
  return ctx.mission.edges
    .filter((edge) => edge.kind === 'locked')
    .map((edge) => ({ id: edge.id, stage: ctx.missionStages.get(edge.to) ?? 0 }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

export function zoneCoarseId(zoneId: string): string {
  return `zone:${zoneId}`;
}

function baseNodeId(): string {
  return 'base';
}

function footprintBounds(ctx: GenContext): { minX: number; minZ: number; maxX: number; maxZ: number } | undefined {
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
  return maxX > minX && maxZ > minZ ? { minX, minZ, maxX, maxZ } : undefined;
}

function portInsideCells(ctx: GenContext): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const connection of ctx.connections.values()) {
    for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
      let cells = result.get(port.zoneId);
      if (cells === undefined) {
        cells = new Set<string>();
        result.set(port.zoneId, cells);
      }
      for (const cell of port.inside) cells.add(pointKey(cell));
    }
  }
  return result;
}

interface WallSegment {
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}

/** Perimeter wall tops, split into contiguous runs and skipping port openings. */
function wallSegments(zone: Zone, openings: ReadonlySet<string>): WallSegment[] {
  const segments: WallSegment[] = [];
  const pushRun = (cells: GridPoint[]): void => {
    if (cells.length === 0) return;
    segments.push({
      minX: Math.min(...cells.map((cell) => cell.x)),
      minZ: Math.min(...cells.map((cell) => cell.z)),
      maxX: Math.max(...cells.map((cell) => cell.x)) + 1,
      maxZ: Math.max(...cells.map((cell) => cell.z)) + 1,
    });
  };
  const sides: Array<(index: number) => GridPoint> = [
    (index) => ({ x: zone.aabb.min.x + index, y: zone.floorY, z: zone.aabb.min.z }),
    (index) => ({ x: zone.aabb.min.x + index, y: zone.floorY, z: zone.aabb.max.z - 1 }),
    (index) => ({ x: zone.aabb.min.x, y: zone.floorY, z: zone.aabb.min.z + index }),
    (index) => ({ x: zone.aabb.max.x - 1, y: zone.floorY, z: zone.aabb.min.z + index }),
  ];
  for (const side of sides) {
    let run: GridPoint[] = [];
    for (let index = 0; index < Math.max(zone.aabb.max.x - zone.aabb.min.x, zone.aabb.max.z - zone.aabb.min.z); index += 1) {
      const cell = side(index);
      if (openings.has(pointKey(cell))) {
        pushRun(run);
        run = [];
        continue;
      }
      run.push(cell);
    }
    pushRun(run);
  }
  return segments;
}

export type EnclosureChoiceFor = (zone: Zone) => ZoneEnclosureChoice;

export function addCoarseZone(
  world: CoarseWorld,
  ctx: GenContext,
  zone: Zone,
  assigned: readonly Zone[],
  choiceFor: EnclosureChoiceFor,
): void {
  const headroom = headroomLayers(ctx.agent);
  const choice = choiceFor(zone);
  world.addNode({
    id: zoneCoarseId(zone.id),
    kind: 'zone',
    ownerId: zone.id,
    zoneId: zone.id,
    y: zone.floorY,
    minX: zone.aabb.min.x + 1,
    minZ: zone.aabb.min.z + 1,
    maxX: zone.aabb.max.x - 1,
    maxZ: zone.aabb.max.z - 1,
    zoneStage: zone.stage,
    enclosed: choice.kind === 'hall',
    entrance: zone.role === 'entrance',
  });
  if (choice.kind === 'hall') {
    world.addNode({
      id: `zone:${zone.id}:roof`,
      kind: 'solid',
      ownerId: zone.id,
      zoneId: zone.id,
      y: zone.floorY + headroom + 1,
      minX: zone.aabb.min.x,
      minZ: zone.aabb.min.z,
      maxX: zone.aabb.max.x,
      maxZ: zone.aabb.max.z,
    });
  } else if (choice.kind === 'courtyard') {
    const openings = portInsideCells(ctx).get(zone.id) ?? new Set<string>();
    for (const [index, segment] of wallSegments(zone, openings).entries()) {
      world.addNode({
        id: `zone:${zone.id}:wall:${index}`,
        kind: 'solid',
        ownerId: zone.id,
        zoneId: zone.id,
        y: zone.floorY + choice.wallHeight,
        ...segment,
      });
    }
  }
  if (zone.floorY === BASE_FLOOR) {
    const anchor = zoneAnchor(zone);
    if (choice.kind === 'none' && world.nodes.has(baseNodeId())) {
      world.link(baseNodeId(), zoneCoarseId(zone.id), 0, 'walk', true);
    }
    for (const other of assigned) {
      if (other.id === zone.id || other.floorY !== BASE_FLOOR) continue;
      if (!world.nodes.has(zoneCoarseId(other.id))) continue;
      if (choice.kind !== 'none' || choiceFor(other).kind !== 'none') continue;
      world.link(zoneCoarseId(zone.id), zoneCoarseId(other.id), manhattan(anchor, zoneAnchor(other)));
    }
  }
}

function distanceFrom(from: GridPoint, surface: { aabb: { min: GridPoint; max: GridPoint }; y: number }): number {
  const nearestX = Math.max(surface.aabb.min.x, Math.min(from.x, surface.aabb.max.x - 1));
  const nearestZ = Math.max(surface.aabb.min.z, Math.min(from.z, surface.aabb.max.z - 1));
  return Math.abs(from.x - nearestX) + Math.abs(from.z - nearestZ) + Math.abs(from.y - surface.y);
}

export type CoarseConnectionCache = WeakMap<PlacedConnection, Map<number, CoarseFragment>>;

export function addCoarseConnection(
  world: CoarseWorld,
  placed: PlacedConnection,
  covered: boolean,
  enclosedZones: ReadonlySet<string>,
  cache?: CoarseConnectionCache,
): void {
  const edge = placed.placement.edge;
  const fromStage = placed.placement.from.stage;
  const toStage = placed.placement.to.stage;
  const edgeId = edge.id;
  const oneWay = edge.kind === 'oneWay';
  // A node has at most one gate: locked and shortcut edges put theirs on the
  // target end, everything else is ungated. Two gates on one port is a bug.
  const gates: CoarseGate[] = [];
  if (edge.kind === 'locked') gates.push({ kind: 'lock', stage: toStage, edgeId });
  if (edge.kind === 'shortcut') gates.push({ kind: 'shortcut', stage: toStage, edgeId });
  if (gates.length > 1) throw new Error(`Template ${edgeId} cannot carry more than one gate.`);
  const gate = gates[0];
  const fromEnclosed = covered && enclosedZones.has(placed.placement.from.id);
  const toEnclosed = covered && enclosedZones.has(placed.placement.to.id);
  const cacheKey = (covered ? 4 : 0) | (fromEnclosed ? 2 : 0) | (toEnclosed ? 1 : 0);
  let byKey = cache?.get(placed);
  if (byKey === undefined && cache !== undefined) {
    byKey = new Map();
    cache.set(placed, byKey);
  }
  let fragment = byKey?.get(cacheKey);
  if (fragment === undefined) {
    const builder = world.createFragmentBuilder();
    const ordered = placed.bodyWalkSurfaces
      .map((surface, index) => ({
        surface,
        index,
        distance: distanceFrom(placed.placement.fromPort.inside[0] as GridPoint, surface),
      }))
      .sort((left, right) => left.distance - right.distance || left.index - right.index)
      .map((entry) => entry.surface);
    // R4-1: a covered drop keeps its landing cell open; that cell is the mouth a
    // player falls out of, not part of the sealed body.
    const dropEndIndex = covered && (placed.template.id === 'dropLedge' || placed.template.id === 'stackDrop')
      ? ordered.length - 1
      : -1;

    const bodyIds: string[] = [];
    for (const [index, surface] of ordered.entries()) {
      const id = `tpl:${edgeId}:body:${index}`;
      bodyIds.push(id);
      builder.addNode({
        id,
        kind: 'walk',
        ownerId: edgeId,
        edgeId,
        y: surface.y,
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
        fromStage,
        toStage,
        enclosed: covered && index !== dropEndIndex,
      });
    }

    for (const [index, surface] of placed.solidSurfaces.entries()) {
      builder.addNode({
        id: `tpl:${edgeId}:solid:${index}`,
        kind: 'solid',
        ownerId: edgeId,
        edgeId,
        y: surface.y,
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
      });
    }
    for (const [index, surface] of placed.doorSurfaces.entries()) {
      builder.addNode({
        id: `tpl:${edgeId}:door:${index}`,
        kind: 'door',
        ownerId: edgeId,
        edgeId,
        y: surface.y,
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
        ...(gate === undefined ? {} : { gate }),
      });
    }

    const walkSteps = placed.walkSteps;
    for (const [lane, cell] of placed.placement.fromPort.inside.entries()) {
      const id = `tpl:${edgeId}:from:${lane}`;
      builder.addNode({
        id,
        kind: 'port',
        ownerId: edgeId,
        zoneId: placed.placement.from.id,
        edgeId,
        y: cell.y,
        minX: cell.x,
        minZ: cell.z,
        maxX: cell.x + 1,
        maxZ: cell.z + 1,
        fromStage,
        toStage,
        zoneStage: fromStage,
        // R4-1: only a covered template's port is part of the closed body. An
        // open template's port is a hole in the wall, so exterior jump edges may
        // land there; the gate decides whether the port is active at all.
        enclosed: fromEnclosed,
      });
      if (bodyIds.length > 0) builder.link(id, bodyIds[0] as string, 1, 'walk', false, !oneWay);
    }
    for (const [lane, cell] of placed.placement.toPort.inside.entries()) {
      const id = `tpl:${edgeId}:to:${lane}`;
      builder.addNode({
        id,
        kind: 'port',
        ownerId: edgeId,
        zoneId: placed.placement.to.id,
        edgeId,
        y: cell.y,
        minX: cell.x,
        minZ: cell.z,
        maxX: cell.x + 1,
        maxZ: cell.z + 1,
        fromStage,
        toStage,
        zoneStage: toStage,
        enclosed: toEnclosed,
        ...(gate === undefined ? {} : { gate }),
      });
      if (bodyIds.length > 0) {
        builder.link(bodyIds[bodyIds.length - 1] as string, id, walkSteps - 1, 'walk', false, !oneWay);
      }
    }
    for (let index = 0; index + 1 < bodyIds.length; index += 1) {
      builder.link(bodyIds[index] as string, bodyIds[index + 1] as string, 0, 'walk', false, !oneWay);
    }
    fragment = builder.fragment();
    byKey?.set(cacheKey, fragment);
  }
  world.appendFragment(fragment);
  for (const [lane, cell] of placed.placement.fromPort.inside.entries()) {
    world.link(
      zoneCoarseId(placed.placement.from.id),
      `tpl:${edgeId}:from:${lane}`,
      manhattan(zoneAnchor(placed.placement.from), cell),
    );
  }
  for (const [lane, cell] of placed.placement.toPort.inside.entries()) {
    world.link(
      zoneCoarseId(placed.placement.to.id),
      `tpl:${edgeId}:to:${lane}`,
      manhattan(zoneAnchor(placed.placement.to), cell),
    );
  }
}

export function buildCoarseWorld(ctx: GenContext, decisions: CoarseDecisions): CoarseWorld {
  const world = new CoarseWorld({ x: ctx.dims.x, z: ctx.dims.z }, coarseLocks(ctx), ctx.agent, DEFAULT_UNITS);
  const bounds = footprintBounds(ctx);
  if (bounds !== undefined) {
    world.addNode({
      id: baseNodeId(),
      kind: 'base',
      ownerId: 'base',
      y: BASE_FLOOR,
      ...bounds,
    });
  }
  const choiceFor: EnclosureChoiceFor = (zone) =>
    decisions.enclosure.get(zone.id) ?? { kind: zone.enclosure, wallHeight: 0 };
  for (const zone of ctx.zones) {
    addCoarseZone(world, ctx, zone, ctx.zones, choiceFor);
  }
  const enclosedZones = new Set(ctx.zones.filter((zone) => choiceFor(zone).kind === 'hall').map((zone) => zone.id));
  for (const placed of ctx.connections.values()) {
    addCoarseConnection(world, placed, decisions.covered.has(placed.placement.edge.id), enclosedZones);
  }
  return world;
}
