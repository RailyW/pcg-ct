import { DEFAULT_UNITS, DOOR_LAYERS } from '../core';
import type { GridPoint, Zone, ZoneEnclosure } from '../core';
import { zoneAnchor } from '../core';
import { CoarseWorld, coarseHorizontalGap, zoneStandingFace } from '../validation/coarse';
import type {
  CoarseFragment,
  CoarseGate,
  CoarseLock,
  CoarseObstacle,
  CoarsePlaneAttachment,
  CoarsePlaneConnector,
  CoarseWalkingCell,
  CoarseWalkingPlane,
} from '../validation/coarse';
import { headroomLayers } from '../validation/physics';
import { BASE_FLOOR, cellCode, connectionWithCoverage } from './templates';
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

export function connectionOpeningHeight(
  ctx: GenContext,
  choice: ZoneEnclosureChoice,
  covered: boolean,
): number {
  if (covered || choice.kind === 'hall') return headroomLayers(ctx.agent);
  if (choice.kind === 'courtyard') return Math.max(DOOR_LAYERS, choice.wallHeight);
  return DOOR_LAYERS;
}

export interface EnclosureVoxelWrite {
  cell: GridPoint;
  kind: 'wall' | 'door';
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

/** One shared enclosure write plan for realization and coarse distance solids. */
export function enclosureVoxelWrites(
  ctx: GenContext,
  decisions: ReadonlyMap<string, ZoneEnclosureChoice>,
  occupied: (cell: GridPoint) => boolean = () => false,
): EnclosureVoxelWrite[] {
  const writes: EnclosureVoxelWrite[] = [];
  const portOpenings = new Map<number, number>();
  const dims = ctx.dims;
  for (const connection of ctx.connections.values()) {
    const covered = connection.placement.covered === true;
    for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
      const choice = decisions.get(port.zoneId) ??
        { kind: port.zoneId === connection.placement.to.id ? connection.placement.to.enclosure : connection.placement.from.enclosure, wallHeight: 0 };
      const opening = connectionOpeningHeight(ctx, choice, covered);
      for (const cell of port.inside) {
        const code = cellCode(cell, dims);
        portOpenings.set(code, Math.max(portOpenings.get(code) ?? 0, opening));
      }
    }
  }
  const headroom = headroomLayers(ctx.agent);
  for (const zone of ctx.zones) {
    const decision = decisions.get(zone.id) ?? { kind: zone.enclosure, wallHeight: 0 };
    if (decision.kind === 'none') continue;
    let ceiling: number | undefined;
    if (decision.kind === 'hall') {
      for (const other of ctx.zones) {
        if (other.id !== zone.id &&
          other.aabb.min.x === zone.aabb.min.x && other.aabb.min.z === zone.aabb.min.z &&
          other.floorY > zone.floorY) {
          ceiling = ceiling === undefined ? other.floorY : Math.min(ceiling, other.floorY);
        }
      }
    }
    const wallHeight = decision.kind === 'hall'
      ? ceiling === undefined ? headroom : Math.max(headroom, ceiling - 1 - zone.floorY)
      : decision.wallHeight;
    for (const base of perimeterCells(zone)) {
      const opening = portOpenings.get(cellCode(base, dims));
      for (let offset = 0; offset < wallHeight; offset += 1) {
        if (opening !== undefined && offset < opening) continue;
        writes.push({ cell: { x: base.x, y: zone.floorY + offset, z: base.z }, kind: 'wall' });
      }
    }
    if (decision.kind === 'hall' && ceiling === undefined) {
      for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
        for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
          const cell = { x, y: zone.floorY + headroom, z };
          if (!occupied(cell)) writes.push({ cell, kind: 'wall' });
        }
      }
    }
  }
  for (const connection of ctx.connections.values()) {
    for (const cell of connection.doorCells) writes.push({ cell, kind: 'door' });
  }
  return writes;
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

export function footprintBounds(ctx: GenContext): { minX: number; minZ: number; maxX: number; maxZ: number } | undefined {
  let minX = ctx.dims.x;
  let minZ = ctx.dims.z;
  let maxX = 0;
  let maxZ = 0;
  for (let z = 0; z < ctx.dims.z; z += 1) {
    const row = ctx.dims.x * z;
    for (let x = 0; x < ctx.dims.x; x += 1) {
      if (ctx.footprint[x + row] === 0) continue;
      if (x < minX) minX = x;
      if (z < minZ) minZ = z;
      if (x + 1 > maxX) maxX = x + 1;
      if (z + 1 > maxZ) maxZ = z + 1;
    }
  }
  return maxX > minX && maxZ > minZ ? { minX, minZ, maxX, maxZ } : undefined;
}

function portInsideCells(ctx: GenContext): Map<string, Set<number>> {
  const result = new Map<string, Set<number>>();
  const dims = ctx.dims;
  for (const connection of ctx.connections.values()) {
    for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
      let cells = result.get(port.zoneId);
      if (cells === undefined) {
        cells = new Set<number>();
        result.set(port.zoneId, cells);
      }
      for (const cell of port.inside) cells.add(cellCode(cell, dims));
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
function wallSegments(zone: Zone, openings: ReadonlySet<number>, dims: { x: number; y: number; z: number }): WallSegment[] {
  const segments: WallSegment[] = [];
  const pushRun = (cells: GridPoint[]): void => {
    if (cells.length === 0) return;
    let minX = cells[0]!.x;
    let minZ = cells[0]!.z;
    let maxX = minX;
    let maxZ = minZ;
    for (let i = 1; i < cells.length; i += 1) {
      const c = cells[i]!;
      if (c.x < minX) minX = c.x;
      if (c.z < minZ) minZ = c.z;
      if (c.x > maxX) maxX = c.x;
      if (c.z > maxZ) maxZ = c.z;
    }
    segments.push({ minX, minZ, maxX: maxX + 1, maxZ: maxZ + 1 });
  };
  const sides: Array<(index: number) => GridPoint> = [
    (index) => ({ x: zone.aabb.min.x + index, y: zone.floorY, z: zone.aabb.min.z }),
    (index) => ({ x: zone.aabb.min.x + index, y: zone.floorY, z: zone.aabb.max.z - 1 }),
    (index) => ({ x: zone.aabb.min.x, y: zone.floorY, z: zone.aabb.min.z + index }),
    (index) => ({ x: zone.aabb.max.x - 1, y: zone.floorY, z: zone.aabb.min.z + index }),
  ];
  const span = Math.max(zone.aabb.max.x - zone.aabb.min.x, zone.aabb.max.z - zone.aabb.min.z);
  for (const side of sides) {
    let run: GridPoint[] = [];
    for (let index = 0; index < span; index += 1) {
      const cell = side(index);
      if (openings.has(cellCode(cell, dims))) {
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

/**
 * Perimeter openings of a courtyard, excluding the columns a gated door fills.
 * Both locked and shortcut doors sit only on the `to` port, so a shortcut's
 * `from` port stays a real opening.
 */
function courtyardOpenings(ctx: GenContext, zone: Zone): Array<{ x: number; z: number }> {
  const locked = new Set<number>();
  const dimsX = ctx.dims.x;
  for (const connection of ctx.connections.values()) {
    const kind = connection.placement.edge.kind;
    if (kind !== 'locked' && kind !== 'shortcut') continue;
    for (const cell of connection.doorCells) locked.add(cell.x + dimsX * cell.z);
  }
  const openings: Array<{ x: number; z: number }> = [];
  for (const connection of ctx.connections.values()) {
    for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
      if (port.zoneId !== zone.id) continue;
      for (const cell of port.inside) {
        if (locked.has(cell.x + dimsX * cell.z)) continue;
        openings.push({ x: cell.x, z: cell.z });
      }
    }
  }
  return openings;
}

export function addCoarseZone(
  world: CoarseWorld,
  ctx: GenContext,
  zone: Zone,
  choice: ZoneEnclosureChoice,
  portInside?: ReadonlySet<number>,
): void {
  const headroom = headroomLayers(ctx.agent);
  world.addNode({
    id: zoneCoarseId(zone.id),
    kind: 'zone',
    ownerId: zone.id,
    zoneId: zone.id,
    ...zoneStandingFace(zone, choice.kind),
    zoneStage: zone.stage,
    enclosed: choice.kind === 'hall',
    entrance: zone.role === 'entrance',
    ...(choice.kind === 'courtyard'
      ? {
        wall: {
          top: zone.floorY + choice.wallHeight,
          minX: zone.aabb.min.x,
          minZ: zone.aabb.min.z,
          maxX: zone.aabb.max.x,
          maxZ: zone.aabb.max.z,
          openings: courtyardOpenings(ctx, zone),
        },
      }
      : {}),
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
    const openings = portInside ?? portInsideCells(ctx).get(zone.id) ?? new Set<number>();
    for (const [index, segment] of wallSegments(zone, openings, ctx.dims).entries()) {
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
  if (zone.floorY === BASE_FLOOR && choice.kind === 'none' && world.nodes.has(baseNodeId())) {
    world.link(baseNodeId(), zoneCoarseId(zone.id), 0, 'walk', true);
  }
}

function distanceFrom(from: GridPoint, surface: { aabb: { min: GridPoint; max: GridPoint }; y: number }): number {
  const nearestX = Math.max(surface.aabb.min.x, Math.min(from.x, surface.aabb.max.x - 1));
  const nearestZ = Math.max(surface.aabb.min.z, Math.min(from.z, surface.aabb.max.z - 1));
  return Math.abs(from.x - nearestX) + Math.abs(from.z - nearestZ) + Math.abs(from.y - surface.y);
}

export interface CoarsePortLink {
  zoneNodeId: string;
  localIdx: number;
  weight: number;
}

interface CoarseConnectionVariant {
  fragment: CoarseFragment;
  portLinks: CoarsePortLink[];
}

export interface CoarseConnectionCacheEntry {
  fromId: string;
  toId: string;
  fromStage: number;
  toStage: number;
  edgeId: string;
  edgeKind: PlacedConnection['placement']['edge']['kind'];
  hasDrop: boolean;
  dropSources: readonly GridPoint[];
  dropTargets: readonly GridPoint[];
  fromIsDropSource: boolean;
  dropAperture?: { axis: 'x' | 'z'; sign: 1 | -1 };
  variants: Map<number, CoarseConnectionVariant>;
}

export type CoarseConnectionCache = WeakMap<PlacedConnection, CoarseConnectionCacheEntry>;

function surfaceMatchesCells(
  surface: PlacedConnection['bodyWalkSurfaces'][number],
  cells: readonly GridPoint[],
): boolean {
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i] as GridPoint;
    if (cell.y === surface.y &&
      cell.x >= surface.aabb.min.x && cell.x < surface.aabb.max.x &&
      cell.z >= surface.aabb.min.z && cell.z < surface.aabb.max.z) {
      return true;
    }
  }
  return false;
}

function buildConnectionMeta(placed: PlacedConnection): CoarseConnectionCacheEntry {
  const edge = placed.placement.edge;
  const fromStage = placed.placement.from.stage;
  const toStage = placed.placement.to.stage;
  const edgeId = edge.id;
  const drop = placed.connectors.find((connector) => connector.kind === 'drop');
  const dropCellCount = drop?.cells.length ?? 0;
  const dropSources = drop?.cells.slice(0, dropCellCount / 2) ?? [];
  const dropTargets = drop?.cells.slice(dropCellCount / 2) ?? [];
  const fromIsDropSource = dropSources.some((source) => source.y === placed.placement.from.floorY);
  const highPort = fromIsDropSource ? placed.placement.fromPort : placed.placement.toPort;
  const dropAperture: { axis: 'x' | 'z'; sign: 1 | -1 } | undefined = drop === undefined ? undefined
    : highPort.side === 'east' ? { axis: 'x', sign: 1 }
      : highPort.side === 'west' ? { axis: 'x', sign: -1 }
        : highPort.side === 'south' ? { axis: 'z', sign: 1 }
          : { axis: 'z', sign: -1 };
  return {
    fromId: placed.placement.from.id,
    toId: placed.placement.to.id,
    fromStage,
    toStage,
    edgeId,
    edgeKind: edge.kind,
    hasDrop: drop !== undefined,
    dropSources,
    dropTargets,
    fromIsDropSource,
    dropAperture,
    variants: new Map(),
  };
}

export function addCoarseConnection(
  world: CoarseWorld,
  placed: PlacedConnection,
  covered: boolean,
  enclosedZones: ReadonlySet<string>,
  cache?: CoarseConnectionCache,
  mergeLanes = false,
): void {
  let meta = cache?.get(placed);
  if (meta === undefined) {
    meta = buildConnectionMeta(placed);
    cache?.set(placed, meta);
  }
  const { fromId, toId, fromStage, toStage, edgeId, edgeKind, hasDrop, dropSources, dropTargets, fromIsDropSource, dropAperture } = meta;
  const fromEnclosed = covered && (fromIsDropSource || enclosedZones.has(fromId));
  const toEnclosed = covered && (hasDrop ? !fromIsDropSource : enclosedZones.has(toId));
  const cacheKey = (mergeLanes ? 8 : 0) | (covered ? 4 : 0) | (fromEnclosed ? 2 : 0) | (toEnclosed ? 1 : 0);
  let variant = meta.variants.get(cacheKey);
  if (variant === undefined) {
    // A node has at most one gate: locked and shortcut edges put theirs on the
    // target end, everything else is ungated. Two gates on one port is a bug.
    const gates: CoarseGate[] = [];
    if (edgeKind === 'locked') gates.push({ kind: 'lock', stage: toStage, edgeId });
    if (edgeKind === 'shortcut') gates.push({ kind: 'shortcut', stage: toStage, edgeId });
    if (gates.length > 1) throw new Error(`Template ${edgeId} cannot carry more than one gate.`);
    const gate = gates[0];

    const builder = world.createFragmentBuilder();
    const ordered = placed.bodyWalkSurfaces
      .map((surface, index) => ({
        surface,
        index,
        distance: distanceFrom(placed.placement.fromPort.inside[0] as GridPoint, surface),
      }))
      .sort((left, right) => left.distance - right.distance || left.index - right.index)
      .map((entry) => entry.surface);
    const laneCount = mergeLanes
      ? 1
      : Math.max(placed.placement.fromPort.inside.length, placed.placement.toPort.inside.length);
    const bodyIds: string[][] = [];
    for (let lane = 0; lane < laneCount; lane += 1) {
      const laneIds: string[] = [];
      for (const [index, surface] of ordered.entries()) {
        const id = `tpl:${edgeId}:body:${lane}:${index}`;
        laneIds.push(id);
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
          enclosed: covered && !surfaceMatchesCells(surface, dropSources) && !surfaceMatchesCells(surface, dropTargets),
          ...(covered && dropAperture !== undefined && surfaceMatchesCells(surface, dropSources)
            ? { aperture: dropAperture }
            : {}),
        });
      }
      bodyIds.push(laneIds);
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

    for (const [index, surface] of placed.columnSurfaces.entries()) {
      builder.addNode({
        id: `tpl:${edgeId}:column:${index}`,
        kind: 'column',
        ownerId: edgeId,
        edgeId,
        y: surface.y,
        yTop: surface.yTop,
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
        fromStage,
        toStage,
        // A ladder/shaft column is a climbable volume that emerges from the
        // covered body at its endpoints. Its exposed top/sides can be reached
        // from an adjacent high surface, so it must not be marked as a closed
        // body; doing so hid real voxel jumps onto shortcut ladders.
        enclosed: false,
        ...(surface.kind === 'door' && gate !== undefined ? { gate } : {}),
      });
    }

    const walkSteps = placed.walkSteps;
    const portLinks: CoarsePortLink[] = [];
    const fromAnchor = zoneAnchor(placed.placement.from);
    const fromZoneNodeId = zoneCoarseId(fromId);
    for (const [lane, cell] of placed.placement.fromPort.inside.entries()) {
      const id = `tpl:${edgeId}:from:${lane}`;
      const localIdx = builder.nodes.size;
      builder.addNode({
        id,
        kind: 'port',
        ownerId: edgeId,
        zoneId: fromId,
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
      portLinks.push({ zoneNodeId: fromZoneNodeId, localIdx, weight: manhattan(fromAnchor, cell) });
      const laneBody = bodyIds[mergeLanes ? 0 : lane] ?? [];
      if (laneBody.length > 0) {
        const bodyIndex = !hasDrop
          ? 0
          : ordered.findIndex((surface) => surfaceMatchesCells(surface, fromIsDropSource ? dropSources : dropTargets));
        if (bodyIndex >= 0) builder.link(id, laneBody[bodyIndex] as string, 1, 'walk', false, true);
      }
    }
    const toAnchor = zoneAnchor(placed.placement.to);
    const toZoneNodeId = zoneCoarseId(toId);
    for (const [lane, cell] of placed.placement.toPort.inside.entries()) {
      const id = `tpl:${edgeId}:to:${lane}`;
      const localIdx = builder.nodes.size;
      builder.addNode({
        id,
        kind: 'port',
        ownerId: edgeId,
        zoneId: toId,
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
      portLinks.push({ zoneNodeId: toZoneNodeId, localIdx, weight: manhattan(toAnchor, cell) });
      const laneBody = bodyIds[mergeLanes ? 0 : lane] ?? [];
      if (laneBody.length > 0) {
        const bodyIndex = !hasDrop
          ? laneBody.length - 1
          : ordered.findIndex((surface) => surfaceMatchesCells(surface, fromIsDropSource ? dropTargets : dropSources));
        if (bodyIndex >= 0) {
          builder.link(laneBody[bodyIndex] as string, id, !hasDrop ? walkSteps - 1 : 1, 'walk', false, true);
        }
      }
    }
    for (const laneBody of bodyIds) {
      if (hasDrop) {
        const sourceIndex = ordered.findIndex((surface) => surfaceMatchesCells(surface, dropSources));
        const targetIndex = ordered.findIndex((surface) => surfaceMatchesCells(surface, dropTargets));
        if (sourceIndex >= 0 && targetIndex >= 0) {
          builder.link(laneBody[sourceIndex] as string, laneBody[targetIndex] as string, walkSteps - 2, 'drop', false, false);
        }
        continue;
      }
      for (let index = 0; index + 1 < laneBody.length; index += 1) {
        builder.link(laneBody[index] as string, laneBody[index + 1] as string, 0, 'walk', false, true);
      }
    }
    for (const [index, surface] of placed.columnSurfaces.entries()) {
      const columnId = `tpl:${edgeId}:column:${index}`;
      const step = surface.kind === 'door' || placed.template.id === 'sideLadder'
        ? Math.ceil(placed.placement.agent.stepHeight / placed.placement.units.layerHeight)
        : 0;
      const columnFace = {
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
      };
      for (const other of builder.nodes.values()) {
        if ((other.kind !== 'walk' && other.kind !== 'port') || other.edgeId !== edgeId) continue;
        if (coarseHorizontalGap(columnFace, other) !== 0) continue;
        if (other.y < surface.y - step || other.y > surface.yTop + step) continue;
        builder.link(columnId, other.id, 0, 'walk', true, true);
      }
    }
    variant = { fragment: builder.fragment(), portLinks };
    meta.variants.set(cacheKey, variant);
  }
  world.appendFragmentWithPortLinks(variant.fragment, variant.portLinks);
}

function obstacleForCell(cell: GridPoint, door = false): CoarseObstacle {
  return {
    minX: cell.x,
    minY: cell.y,
    minZ: cell.z,
    maxX: cell.x + 1,
    maxY: cell.y + 1,
    maxZ: cell.z + 1,
    ...(door ? { door: true } : {}),
  };
}

export function configureWalkingDistances(
  world: CoarseWorld,
  ctx: GenContext,
  decisions: CoarseDecisions,
  connections: ReadonlyMap<string, PlacedConnection>,
): void {
  const dimsX = ctx.dims.x;
  const dimsY = ctx.dims.y;
  const dimsZ = ctx.dims.z;
  const groundCells: CoarseWalkingCell[] = [];
  const groundIdxByCode = new Int32Array(dimsX * dimsZ).fill(-1);
  const groundConnectors: CoarsePlaneConnector[] = [];
  const groundSeenConn = new Set<string>();
  const groundAttachments: CoarsePlaneAttachment[] = [];

  for (let z = 0; z < dimsZ; z += 1) {
    const row = dimsX * z;
    for (let x = 0; x < dimsX; x += 1) {
      const code = x + row;
      if (ctx.footprint[code] === 0) continue;
      groundIdxByCode[code] = groundCells.length;
      groundCells.push({ x, z });
    }
  }
  const planes: CoarseWalkingPlane[] = [{
    id: 'ground',
    y: BASE_FLOOR,
    cells: groundCells,
    connectors: groundConnectors,
    attachments: groundAttachments,
  }];

  interface ElevPlaneEntry {
    zoneId: string;
    plane: CoarseWalkingPlane;
    byCode: Map<number, CoarseWalkingCell>;
    cells: CoarseWalkingCell[];
    connectors: CoarsePlaneConnector[];
    seenConn: Set<string>;
    attachments: CoarsePlaneAttachment[];
  }
  const elevatedByZone = new Map<string, ElevPlaneEntry>();
  const elevatedByY = new Map<number, ElevPlaneEntry[]>();

  for (const zone of ctx.zones) {
    const anchor = zoneAnchor(zone);
    const standing = zoneStandingFace(zone, decisions.enclosure.get(zone.id)?.kind ?? zone.enclosure);
    if (zone.floorY === BASE_FLOOR) {
      groundAttachments.push({ id: zoneCoarseId(zone.id), x: anchor.x, z: anchor.z });
      for (let z = standing.minZ; z < standing.maxZ; z += 1) {
        const row = dimsX * z;
        for (let x = standing.minX; x < standing.maxX; x += 1) {
          const code = x + row;
          const idx = groundIdxByCode[code] as number;
          if (idx < 0) {
            groundIdxByCode[code] = groundCells.length;
            groundCells.push({ x, z, zoneId: zone.id });
          } else {
            (groundCells[idx] as CoarseWalkingCell).zoneId = zone.id;
          }
        }
      }
      continue;
    }
    const cells: CoarseWalkingCell[] = [];
    const byCode = new Map<number, CoarseWalkingCell>();
    for (let z = standing.minZ; z < standing.maxZ; z += 1) {
      const row = dimsX * z;
      for (let x = standing.minX; x < standing.maxX; x += 1) {
        const cell: CoarseWalkingCell = { x, z, zoneId: zone.id };
        cells.push(cell);
        byCode.set(x + row, cell);
      }
    }
    const attachments: CoarsePlaneAttachment[] = [{ id: zoneCoarseId(zone.id), x: anchor.x, z: anchor.z }];
    const connectors: CoarsePlaneConnector[] = [];
    const plane: CoarseWalkingPlane = {
      id: `zone:${zone.id}:plane`,
      y: zone.floorY,
      cells,
      connectors,
      attachments,
    };
    planes.push(plane);
    const entry: ElevPlaneEntry = {
      zoneId: zone.id,
      plane,
      byCode,
      cells,
      connectors,
      seenConn: new Set(),
      attachments,
    };
    elevatedByZone.set(zone.id, entry);
    let yList = elevatedByY.get(zone.floorY);
    if (yList === undefined) {
      yList = [];
      elevatedByY.set(zone.floorY, yList);
    }
    yList.push(entry);
  }

  for (const connection of connections.values()) {
    const edgeId = connection.placement.edge.id;
    for (const [end, port] of [
      ['from', connection.placement.fromPort],
      ['to', connection.placement.toPort],
    ] as const) {
      for (const [lane, cell] of port.inside.entries()) {
        const attachment = { id: `tpl:${edgeId}:${end}:${lane}`, x: cell.x, z: cell.z };
        const code = cell.x + dimsX * cell.z;
        if (cell.y === BASE_FLOOR && (groundIdxByCode[code] as number) >= 0) {
          groundAttachments.push(attachment);
        } else {
          const entry = elevatedByZone.get(port.zoneId);
          if (entry !== undefined && entry.plane.y === cell.y) {
            if (!entry.byCode.has(code)) {
              const added: CoarseWalkingCell = { x: cell.x, z: cell.z, zoneId: port.zoneId };
              entry.byCode.set(code, added);
              entry.cells.push(added);
            }
            entry.attachments.push(attachment);
          }
        }
      }
    }
  }

  for (const connection of connections.values()) {
    for (const connector of connection.connectors) {
      const onRawLayer = connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop';
      for (let ci = 0; ci < connector.cells.length; ci += 1) {
        const raw = connector.cells[ci] as GridPoint;
        const sy = onRawLayer ? raw.y : raw.y + 1;
        const code = raw.x + dimsX * raw.z;
        if (sy === BASE_FLOOR) {
          const gIdx = groundIdxByCode[code] as number;
          if (gIdx >= 0) {
            const cell = groundCells[gIdx] as CoarseWalkingCell;
            const list = cell.connectorIds as string[] | undefined;
            if (list === undefined) cell.connectorIds = [connector.id];
            else if (!list.includes(connector.id)) list.push(connector.id);
            if (!groundSeenConn.has(connector.id)) {
              groundSeenConn.add(connector.id);
              groundConnectors.push({ id: connector.id, from: connector.from, to: connector.to });
            }
          }
        } else {
          const yList = elevatedByY.get(sy);
          if (yList === undefined) continue;
          for (let ei = 0; ei < yList.length; ei += 1) {
            const entry = yList[ei] as ElevPlaneEntry;
            const cell = entry.byCode.get(code);
            if (cell === undefined) continue;
            const list = cell.connectorIds as string[] | undefined;
            if (list === undefined) cell.connectorIds = [connector.id];
            else if (!list.includes(connector.id)) list.push(connector.id);
            if (!entry.seenConn.has(connector.id)) {
              entry.seenConn.add(connector.id);
              entry.connectors.push({ id: connector.id, from: connector.from, to: connector.to });
            }
          }
        }
      }
    }
  }

  const obstacles: CoarseObstacle[] = [];
  const occupied = new Uint8Array(dimsX * dimsY * dimsZ);
  for (const zone of ctx.zones) {
    obstacles.push({
      minX: zone.aabb.min.x,
      minY: zone.aabb.min.y,
      minZ: zone.aabb.min.z,
      maxX: zone.aabb.max.x,
      maxY: zone.floorY,
      maxZ: zone.aabb.max.z,
    });
  }
  for (const connection of connections.values()) {
    obstacles.push(...connection.obstacles);
    for (const obstacle of connection.obstacles) {
      for (let z = obstacle.minZ; z < obstacle.maxZ; z += 1) {
        for (let y = obstacle.minY; y < obstacle.maxY; y += 1) {
          const base = dimsX * (y + dimsY * z);
          for (let x = obstacle.minX; x < obstacle.maxX; x += 1) {
            if (x >= 0 && y >= 0 && z >= 0 && x < dimsX && y < dimsY && z < dimsZ) {
              occupied[x + base] = 1;
            }
          }
        }
      }
    }
  }
  const coarseCtx: GenContext = { ...ctx, connections: new Map(connections) };
  for (const write of enclosureVoxelWrites(
    coarseCtx,
    decisions.enclosure,
    (cell) => (occupied[cell.x + dimsX * (cell.y + dimsY * cell.z)] ?? 0) !== 0,
  )) {
    obstacles.push(obstacleForCell(write.cell, write.kind === 'door'));
  }
  world.setWalkingPlanes(planes, obstacles);
}

export type CoverageConnectionCache = WeakMap<PlacedConnection, Map<number, PlacedConnection>>;

export function cachedConnectionCoverage(
  placed: PlacedConnection,
  covered: boolean,
  openingHeight: number,
  cache?: CoverageConnectionCache,
): PlacedConnection {
  if (placed.covered === covered && placed.placement.covered === covered &&
    placed.placement.openingHeight === openingHeight) return placed;
  if (cache === undefined) return connectionWithCoverage(placed, covered, openingHeight);
  let inner = cache.get(placed);
  if (inner === undefined) {
    inner = new Map();
    cache.set(placed, inner);
  }
  const key = (covered ? 64 : 0) | openingHeight;
  let resolved = inner.get(key);
  if (resolved === undefined) {
    resolved = connectionWithCoverage(placed, covered, openingHeight);
    inner.set(key, resolved);
  }
  return resolved;
}

export function buildCoarseWorld(
  ctx: GenContext,
  decisions: CoarseDecisions,
  options: {
    distanceOnly?: boolean;
    skipWalkingDistances?: boolean;
    connectionCache?: CoarseConnectionCache;
    coverageCache?: CoverageConnectionCache;
  } = {},
): CoarseWorld {
  const world = new CoarseWorld(
    { x: ctx.dims.x, z: ctx.dims.z },
    options.distanceOnly === true ? [] : coarseLocks(ctx),
    ctx.agent,
    DEFAULT_UNITS,
    options.distanceOnly !== true,
  );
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
  const portInside = portInsideCells(ctx);
  for (const zone of ctx.zones) {
    addCoarseZone(world, ctx, zone, choiceFor(zone), portInside.get(zone.id));
  }
  const enclosedZones = new Set<string>();
  for (const zone of ctx.zones) {
    if (choiceFor(zone).kind === 'hall') enclosedZones.add(zone.id);
  }
  const connections = new Map<string, PlacedConnection>();
  for (const placed of ctx.connections.values()) {
    const covered = decisions.covered.has(placed.placement.edge.id);
    const openingHeight = connectionOpeningHeight(ctx, choiceFor(placed.placement.to), covered);
    const effective = cachedConnectionCoverage(placed, covered, openingHeight, options.coverageCache);
    connections.set(effective.placement.edge.id, effective);
    addCoarseConnection(
      world,
      effective,
      covered,
      enclosedZones,
      options.connectionCache,
      options.skipWalkingDistances === true,
    );
  }
  if (options.skipWalkingDistances !== true) {
    configureWalkingDistances(world, ctx, decisions, connections);
  }
  return world;
}
