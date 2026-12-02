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
import { BASE_FLOOR, connectionWithCoverage, pointKey } from './templates';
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
  // A port is a doorway, not a full-height hole: the wall above the declared
  // opening must still be written. Skipping the whole column left a transom gap
  // above locked doors whenever a hall's ceiling was raised to a covering zone.
  const portOpenings = new Map<string, number>();
  for (const connection of ctx.connections.values()) {
    const covered = connection.placement.covered === true;
    for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
      const choice = decisions.get(port.zoneId) ??
        { kind: port.zoneId === connection.placement.to.id ? connection.placement.to.enclosure : connection.placement.from.enclosure, wallHeight: 0 };
      const opening = connectionOpeningHeight(ctx, choice, covered);
      for (const cell of port.inside) {
        const key = pointKey(cell);
        portOpenings.set(key, Math.max(portOpenings.get(key) ?? 0, opening));
      }
    }
  }
  const headroom = headroomLayers(ctx.agent);
  for (const zone of ctx.zones) {
    const decision = decisions.get(zone.id) ?? { kind: zone.enclosure, wallHeight: 0 };
    if (decision.kind === 'none') continue;
    // A hall is a closed body in the coarse graph: walls plus roof. When an
    // upper zone shares this footprint, its floor is the ceiling and no roof is
    // written — but the ceiling sits at a different height, so the walls must
    // reach it. Otherwise the exposed wall tops are standable and a player can
    // drop into the sealed interior, which is exactly a coarse/voxel mismatch.
    const ceiling = decision.kind === 'hall'
      ? ctx.zones
        .filter((other) => other.id !== zone.id &&
          other.aabb.min.x === zone.aabb.min.x && other.aabb.min.z === zone.aabb.min.z &&
          other.floorY > zone.floorY)
        .reduce<number | undefined>((lowest, other) =>
          lowest === undefined ? other.floorY : Math.min(lowest, other.floorY), undefined)
      : undefined;
    const wallHeight = decision.kind === 'hall'
      ? ceiling === undefined ? headroom : Math.max(headroom, ceiling - 1 - zone.floorY)
      : decision.wallHeight;
    for (const base of perimeterCells(zone)) {
      const opening = portOpenings.get(pointKey(base));
      for (let offset = 0; offset < wallHeight; offset += 1) {
        if (opening !== undefined && offset < opening) continue;
        writes.push({ cell: { ...base, y: zone.floorY + offset }, kind: 'wall' });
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

/**
 * Perimeter openings of a courtyard, excluding the columns a gated door fills.
 * Both locked and shortcut doors sit only on the `to` port, so a shortcut's
 * `from` port stays a real opening.
 */
function courtyardOpenings(ctx: GenContext, zone: Zone): Array<{ x: number; z: number }> {
  const locked = new Set<string>();
  for (const connection of ctx.connections.values()) {
    const kind = connection.placement.edge.kind;
    if (kind !== 'locked' && kind !== 'shortcut') continue;
    for (const cell of connection.doorCells) locked.add(`${cell.x},${cell.z}`);
  }
  const openings: Array<{ x: number; z: number }> = [];
  for (const connection of ctx.connections.values()) {
    for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
      if (port.zoneId !== zone.id) continue;
      for (const cell of port.inside) {
        if (locked.has(`${cell.x},${cell.z}`)) continue;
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
  if (zone.floorY === BASE_FLOOR && choice.kind === 'none' && world.nodes.has(baseNodeId())) {
    world.link(baseNodeId(), zoneCoarseId(zone.id), 0, 'walk', true);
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
  const drop = placed.connectors.find((connector) => connector.kind === 'drop');
  const dropCellCount = drop?.cells.length ?? 0;
  const dropSources = drop?.cells.slice(0, dropCellCount / 2) ?? [];
  const dropTargets = drop?.cells.slice(dropCellCount / 2) ?? [];
  const surfaceMatches = (
    surface: PlacedConnection['bodyWalkSurfaces'][number],
    cells: readonly GridPoint[],
  ): boolean => cells.some((cell) => cell.y === surface.y &&
    cell.x >= surface.aabb.min.x && cell.x < surface.aabb.max.x &&
    cell.z >= surface.aabb.min.z && cell.z < surface.aabb.max.z);
  // A node has at most one gate: locked and shortcut edges put theirs on the
  // target end, everything else is ungated. Two gates on one port is a bug.
  const gates: CoarseGate[] = [];
  if (edge.kind === 'locked') gates.push({ kind: 'lock', stage: toStage, edgeId });
  if (edge.kind === 'shortcut') gates.push({ kind: 'shortcut', stage: toStage, edgeId });
  if (gates.length > 1) throw new Error(`Template ${edgeId} cannot carry more than one gate.`);
  const gate = gates[0];
  const fromIsDropSource = dropSources.some((source) => source.y === placed.placement.from.floorY);
  const highPort = fromIsDropSource ? placed.placement.fromPort : placed.placement.toPort;
  const dropAperture: { axis: 'x' | 'z'; sign: 1 | -1 } | undefined = drop === undefined ? undefined
    : highPort.side === 'east' ? { axis: 'x', sign: 1 }
      : highPort.side === 'west' ? { axis: 'x', sign: -1 }
        : highPort.side === 'south' ? { axis: 'z', sign: 1 }
          : { axis: 'z', sign: -1 };
  const fromEnclosed = covered && (fromIsDropSource || enclosedZones.has(placed.placement.from.id));
  const toEnclosed = covered && (drop === undefined
    ? enclosedZones.has(placed.placement.to.id)
    : !fromIsDropSource);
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
    const laneCount = Math.max(placed.placement.fromPort.inside.length, placed.placement.toPort.inside.length);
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
          enclosed: covered && !surfaceMatches(surface, dropSources) && !surfaceMatches(surface, dropTargets),
          ...(covered && dropAperture !== undefined && surfaceMatches(surface, dropSources)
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
      const laneBody = bodyIds[lane] ?? [];
      if (laneBody.length > 0) {
        const bodyIndex = drop === undefined
          ? 0
          : ordered.findIndex((surface) => surfaceMatches(surface, fromIsDropSource ? dropSources : dropTargets));
        if (bodyIndex >= 0) builder.link(id, laneBody[bodyIndex] as string, 1, 'walk', false, true);
      }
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
      const laneBody = bodyIds[lane] ?? [];
      if (laneBody.length > 0) {
        const bodyIndex = drop === undefined
          ? laneBody.length - 1
          : ordered.findIndex((surface) => surfaceMatches(surface, fromIsDropSource ? dropTargets : dropSources));
        if (bodyIndex >= 0) {
          builder.link(laneBody[bodyIndex] as string, id, drop === undefined ? walkSteps - 1 : 1, 'walk', false, true);
        }
      }
    }
    for (const laneBody of bodyIds) {
      if (drop !== undefined) {
        const sourceIndex = ordered.findIndex((surface) => surfaceMatches(surface, dropSources));
        const targetIndex = ordered.findIndex((surface) => surfaceMatches(surface, dropTargets));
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
    fragment = builder.fragment();
    byKey?.set(cacheKey, fragment);
  }
  world.appendFragment(fragment);
  for (const [lane, cell] of placed.placement.fromPort.inside.entries()) {
    world.link(
      zoneCoarseId(placed.placement.from.id),
      `tpl:${edgeId}:from:${lane}`,
      manhattan(zoneAnchor(placed.placement.from), cell),
      'walk',
      true,
    );
  }
  for (const [lane, cell] of placed.placement.toPort.inside.entries()) {
    world.link(
      zoneCoarseId(placed.placement.to.id),
      `tpl:${edgeId}:to:${lane}`,
      manhattan(zoneAnchor(placed.placement.to), cell),
      'walk',
      true,
    );
  }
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

function configureWalkingDistances(
  world: CoarseWorld,
  ctx: GenContext,
  decisions: CoarseDecisions,
  connections: ReadonlyMap<string, PlacedConnection>,
): void {
  const groundCells: CoarseWalkingCell[] = [];
  const groundByCode = new Map<number, CoarseWalkingCell>();
  const groundConnectors: CoarsePlaneConnector[] = [];
  for (let z = 0; z < ctx.dims.z; z += 1) {
    for (let x = 0; x < ctx.dims.x; x += 1) {
      if (ctx.footprint[x + ctx.dims.x * z] === 0) continue;
      const cell = { x, z };
      groundCells.push(cell);
      groundByCode.set(x + ctx.dims.x * z, cell);
    }
  }
  const groundAttachments: CoarsePlaneAttachment[] = [];
  const planes: CoarseWalkingPlane[] = [{
    id: 'ground',
    y: BASE_FLOOR,
    cells: groundCells,
    connectors: groundConnectors,
    attachments: groundAttachments,
  }];
  const elevated = new Map<string, CoarseWalkingPlane>();
  const elevatedCells = new Map<string, CoarseWalkingCell[]>();
  const elevatedConnectors = new Map<string, CoarsePlaneConnector[]>();
  const mutableAttachments = new Map<string, CoarsePlaneAttachment[]>();
  for (const zone of ctx.zones) {
    const anchor = zoneAnchor(zone);
    const standing = zoneStandingFace(zone, decisions.enclosure.get(zone.id)?.kind ?? zone.enclosure);
    if (zone.floorY === BASE_FLOOR) {
      groundAttachments.push({ id: zoneCoarseId(zone.id), x: anchor.x, z: anchor.z });
      for (let z = standing.minZ; z < standing.maxZ; z += 1) {
        for (let x = standing.minX; x < standing.maxX; x += 1) {
          const code = x + ctx.dims.x * z;
          let cell = groundByCode.get(code);
          if (cell === undefined) {
            cell = { x, z };
            groundByCode.set(code, cell);
            groundCells.push(cell);
          }
          cell.zoneId = zone.id;
        }
      }
      continue;
    }
    const cells: CoarseWalkingCell[] = [];
    for (let z = standing.minZ; z < standing.maxZ; z += 1) {
      for (let x = standing.minX; x < standing.maxX; x += 1) cells.push({ x, z, zoneId: zone.id });
    }
    const attachments: CoarsePlaneAttachment[] = [{ id: zoneCoarseId(zone.id), x: anchor.x, z: anchor.z }];
    const connectors: CoarsePlaneConnector[] = [];
    const id = `zone:${zone.id}:plane`;
    elevated.set(zone.id, { id, y: zone.floorY, cells, connectors, attachments });
    elevatedCells.set(zone.id, cells);
    elevatedConnectors.set(zone.id, connectors);
    mutableAttachments.set(zone.id, attachments);
  }
  for (const connection of connections.values()) {
    const edgeId = connection.placement.edge.id;
    for (const [end, port] of [
      ['from', connection.placement.fromPort],
      ['to', connection.placement.toPort],
    ] as const) {
      for (const [lane, cell] of port.inside.entries()) {
        const attachment = { id: `tpl:${edgeId}:${end}:${lane}`, x: cell.x, z: cell.z };
        if (cell.y === BASE_FLOOR && groundByCode.has(cell.x + ctx.dims.x * cell.z)) {
          groundAttachments.push(attachment);
        } else {
          const plane = elevated.get(port.zoneId);
          if (plane !== undefined && plane.y === cell.y) {
            const cells = elevatedCells.get(port.zoneId) as CoarseWalkingCell[];
            if (!cells.some((candidate) => candidate.x === cell.x && candidate.z === cell.z)) {
              cells.push({ x: cell.x, z: cell.z, zoneId: port.zoneId });
            }
            (mutableAttachments.get(port.zoneId) as CoarsePlaneAttachment[]).push(attachment);
          }
        }
      }
    }
  }
  for (const connection of connections.values()) {
    for (const connector of connection.connectors) {
      for (const raw of connector.cells) {
        const standing = connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop'
          ? raw
          : { ...raw, y: raw.y + 1 };
        const candidates: Array<{
          cell: CoarseWalkingCell | undefined;
          registry: CoarsePlaneConnector[];
        }> = [];
        if (standing.y === BASE_FLOOR) {
          candidates.push({
            cell: groundByCode.get(standing.x + ctx.dims.x * standing.z),
            registry: groundConnectors,
          });
        } else {
          for (const [zoneId, plane] of elevated) {
            if (plane.y !== standing.y) continue;
            candidates.push({
              cell: plane.cells.find((cell) => cell.x === standing.x && cell.z === standing.z),
              registry: elevatedConnectors.get(zoneId) as CoarsePlaneConnector[],
            });
          }
        }
        for (const { cell, registry } of candidates) {
          if (cell === undefined) continue;
          cell.connectorIds = [...new Set([...(cell.connectorIds ?? []), connector.id])];
          if (!registry.some((candidate) => candidate.id === connector.id)) {
            registry.push({ id: connector.id, from: connector.from, to: connector.to });
          }
        }
      }
    }
  }
  planes.push(...elevated.values());

  const obstacles: CoarseObstacle[] = [];
  const occupied = new Set<string>();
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
          for (let x = obstacle.minX; x < obstacle.maxX; x += 1) occupied.add(pointKey({ x, y, z }));
        }
      }
    }
  }
  const coarseCtx: GenContext = { ...ctx, connections: new Map(connections) };
  for (const write of enclosureVoxelWrites(
    coarseCtx,
    decisions.enclosure,
    (cell) => occupied.has(pointKey(cell)),
  )) {
    obstacles.push(obstacleForCell(write.cell, write.kind === 'door'));
  }
  world.setWalkingPlanes(planes, obstacles);
}

export function buildCoarseWorld(
  ctx: GenContext,
  decisions: CoarseDecisions,
  options: { distanceOnly?: boolean; connectionCache?: CoarseConnectionCache } = {},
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
  for (const zone of ctx.zones) {
    addCoarseZone(world, ctx, zone, choiceFor(zone));
  }
  const enclosedZones = new Set(ctx.zones.filter((zone) => choiceFor(zone).kind === 'hall').map((zone) => zone.id));
  const connections = new Map<string, PlacedConnection>();
  for (const placed of ctx.connections.values()) {
    const covered = decisions.covered.has(placed.placement.edge.id);
    const openingHeight = connectionOpeningHeight(ctx, choiceFor(placed.placement.to), covered);
    const effective = connectionWithCoverage(placed, covered, openingHeight);
    connections.set(effective.placement.edge.id, effective);
    addCoarseConnection(world, effective, covered, enclosedZones, options.connectionCache);
  }
  configureWalkingDistances(world, ctx, decisions, connections);
  return world;
}
