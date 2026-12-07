import { hashInts, hashIntsToUnit } from '../core';
import type { GridPoint, MissionEdge, MissionGraph, MissionNode, Rng, Zone } from '../core';
import { searchCovered } from './coverage';
import { availableTierCount } from './plan';
import { addCoarseConnection, addCoarseZone, coarseLocks } from './coarse';
import type { CoarseConnectionCache, EnclosureChoiceFor } from './coarse';
import { CoarseWorld, canCoarselyReach, zoneStandingFace } from '../validation/coarse';
import type { CoarseCheckpoint, CoarseNode } from '../validation/coarse';
import {
  BASE_FLOOR,
  PLOT_SIZE,
  PLOT_STRIDE,
  createConnectionTemplates,
  createPort,
  directionBetween,
  oppositeDirection,
  placeTemplate,
  portKey,
} from './templates';
import type { ConnectionTemplate, PlacedConnection, PortSide, TemplatePlacement } from './templates';
import { headroomLayers, stackGapLayers } from '../validation/physics';
import type { EmbedRejectionCounts, EmbedSearchReport, GenContext, GenerationPass } from './types';

// B-2: the largest successful default attempt uses 3859 visits; 5000 leaves
// headroom while bounding failed-attempt cost before explicit degradation.
export const EMBED_NODE_BUDGET = 5000;
export const EMBED_WEIGHTS = Object.freeze({
  stackedPair: 1,
  risingEdge: 1,
  goalHighestTier: 2,
  usedColumn: -1,
});

const WAVE_BUDGETS = [200, 400, 800, 1200, 2400] as const;

const SIDE_INT: Record<PortSide, number> = {
  east: 0,
  north: 1,
  south: 2,
  west: 3,
};

const TEMPLATE_INT: Record<ConnectionTemplate['id'], number> = {
  bridge: 0,
  dropLedge: 1,
  sideLadder: 2,
  stackDrop: 3,
  stackLadder: 4,
  straightStair: 5,
};

interface Column {
  index: number;
  plotX: number;
  plotZ: number;
  minX: number;
  minZ: number;
}

export interface EmbedSlot {
  column: Column;
  tier: number;
  index: number;
}

export type EmbedAssignment = ReadonlyMap<string, EmbedSlot>;

function columns(ctx: GenContext): Column[] {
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
  const countX = Math.floor((maxX - minX - PLOT_SIZE) / PLOT_STRIDE) + 1;
  const countZ = Math.floor((maxZ - minZ - PLOT_SIZE) / PLOT_STRIDE) + 1;
  if (countX <= 0 || countZ <= 0) return [];
  const startX = minX + Math.floor((maxX - minX - ((countX - 1) * PLOT_STRIDE + PLOT_SIZE)) / 2);
  const startZ = minZ + Math.floor((maxZ - minZ - ((countZ - 1) * PLOT_STRIDE + PLOT_SIZE)) / 2);
  const result: Column[] = [];
  for (let plotZ = 0; plotZ < countZ; plotZ += 1) {
    for (let plotX = 0; plotX < countX; plotX += 1) {
      const colMinX = startX + plotX * PLOT_STRIDE;
      const colMinZ = startZ + plotZ * PLOT_STRIDE;
      let valid = true;
      for (let z = colMinZ; z < colMinZ + PLOT_SIZE && valid; z += 1) {
        const row = ctx.dims.x * z;
        for (let x = colMinX; x < colMinX + PLOT_SIZE; x += 1) {
          if (ctx.footprint[x + row] === 0) {
            valid = false;
            break;
          }
        }
      }
      if (valid) {
        result.push({ index: result.length, plotX, plotZ, minX: colMinX, minZ: colMinZ });
      }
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

function insideZoneVolume(headroom: number, cell: GridPoint, zone: Zone): boolean {
  if (cell.x < zone.aabb.min.x || cell.x >= zone.aabb.max.x ||
    cell.z < zone.aabb.min.z || cell.z >= zone.aabb.max.z) return false;
  const minimum = zone.support === 'ground' ? 0 : zone.floorY - 1;
  return cell.y >= minimum && cell.y < zone.floorY + headroom;
}

function updateColumnGroundSupports(columnZones: Zone[]): void {
  let lowest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < columnZones.length; i += 1) {
    const floorY = (columnZones[i] as Zone).floorY;
    if (floorY < lowest) lowest = floorY;
  }
  for (let i = 0; i < columnZones.length; i += 1) {
    const zone = columnZones[i] as Zone;
    if (zone.floorY === lowest) {
      zone.support = 'ground';
      zone.aabb.min.y = 0;
    } else {
      zone.support = 'overhang';
      zone.aabb.min.y = zone.floorY - 1;
    }
  }
}

function withGroundSupports(zones: Zone[]): void {
  for (const zone of zones) {
    let isLowest = true;
    for (const other of zones) {
      if (other !== zone &&
        other.aabb.min.x === zone.aabb.min.x &&
        other.aabb.min.z === zone.aabb.min.z &&
        other.floorY < zone.floorY) {
        isLowest = false;
        break;
      }
    }
    zone.support = isLowest ? 'ground' : 'overhang';
    zone.aabb.min.y = zone.support === 'ground' ? 0 : zone.floorY - 1;
  }
}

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

interface NonPortColInfo {
  colY: Int32Array;
  colMask: number;
}

const EMPTY_INT32 = new Int32Array(0);
const EMPTY_NON_PORT: NonPortColInfo = { colY: EMPTY_INT32, colMask: 0 };

function getNonPortColInfo(
  placed: PlacedConnection,
  colAtXZ: Int16Array,
  dimsX: number,
  dimsY: number,
  dimsZ: number,
  cache: WeakMap<PlacedConnection, NonPortColInfo>,
): NonPortColInfo {
  let info = cache.get(placed);
  if (info !== undefined) return info;
  const npCodes = placed.nonPortCodeList;
  const plane = dimsX * dimsZ;
  const keys: number[] = [];
  let mask = 0;
  for (let i = 0; i < npCodes.length; i += 1) {
    const code = npCodes[i] as number;
    const y = Math.floor(code / plane);
    const xz = code - y * plane;
    const colIdx = colAtXZ[xz] as number;
    if (colIdx < 0) continue;
    const colYKey = colIdx * dimsY + y;
    let dup = false;
    for (let k = 0; k < keys.length; k += 1) {
      if (keys[k] === colYKey) {
        dup = true;
        break;
      }
    }
    if (!dup) {
      keys.push(colYKey);
      if (colIdx < 32) mask |= (1 << colIdx);
    }
  }
  info = keys.length === 0 ? EMPTY_NON_PORT : { colY: new Int32Array(keys), colMask: mask };
  cache.set(placed, info);
  return info;
}

function compatibleZoneGeometry(
  ctx: GenContext,
  assignment: EmbedAssignment,
  cache?: PlacementCache,
): boolean {
  if (cache?.colYOpp !== undefined && cache.colAtXZ !== undefined &&
    cache.nonPortColCache !== undefined && cache.dimsX !== undefined &&
    cache.dimsY !== undefined && cache.dimsZ !== undefined) {
    const colYOpp = cache.colYOpp;
    for (const connection of ctx.connections.values()) {
      const colY = getNonPortColInfo(
        connection, cache.colAtXZ, cache.dimsX, cache.dimsY, cache.dimsZ, cache.nonPortColCache,
      ).colY;
      for (let i = 0; i < colY.length; i += 1) {
        if ((colYOpp[colY[i] as number] as number) !== 0) return false;
      }
    }
    return true;
  }
  const zones = zoneList(ctx, assignment);
  const headroom = headroomLayers(ctx.agent);
  for (const zone of zones) {
    for (const connection of ctx.connections.values()) {
      if (!overlapsBox(connection.aabb, zone, headroom)) continue;
      for (let i = 0; i < connection.cells.length; i += 1) {
        const cell = connection.cells[i] as GridPoint;
        if (insideZoneVolume(headroom, cell, zone) && !connection.portCodes.has(connection.cellCodeList[i] as number)) {
          return false;
        }
      }
    }
  }
  return true;
}

interface ClearanceFace {
  y: number;
  yTop?: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  aperture?: { axis: 'x' | 'z'; sign: 1 | -1 };
}

interface ClearanceConflict {
  owners: Set<string>;
  conservative: boolean;
}

interface PlacementSpec {
  fromPort: TemplatePlacement['fromPort'];
  toPort: TemplatePlacement['toPort'];
  template: ConnectionTemplate & { build?: unknown };
  placement: TemplatePlacement;
  placed: PlacedConnection | null | undefined;
}

interface PlacementCache {
  zones: Zone[];
  raw: Map<number, PlacementSpec[]>;
  templates: ReturnType<typeof createConnectionTemplates>;
  zoneCache: ZoneCache;
  nodeById: ReadonlyMap<string, MissionNode>;
  edgeIndexMap?: ReadonlyMap<string, number>;
  slotCount?: number;
  nodeIndexMap?: ReadonlyMap<string, number>;
  colAtXZ?: Int16Array;
  colYOpp?: Uint8Array;
  dimsX?: number;
  dimsY?: number;
  dimsZ?: number;
  nonPortColCache?: WeakMap<PlacedConnection, NonPortColInfo>;
  extraZone?: Zone;
  edgeIdsByIdx?: readonly string[];
  portOwnerEdgeIdx?: Int32Array;
  localPortOwnerEdgeIdx?: Int32Array;
}

interface PlacementConflict {
  edgeIds: Set<string>;
  zoneIds: Set<string>;
  conservative: boolean;
}

function overlapsBox(aabb: PlacedConnection['aabb'], zone: Zone, headroom: number): boolean {
  return aabb.min.x < zone.aabb.max.x && aabb.max.x > zone.aabb.min.x &&
    aabb.min.z < zone.aabb.max.z && aabb.max.z > zone.aabb.min.z &&
    aabb.min.y < zone.floorY + headroom &&
    aabb.max.y > zone.aabb.min.y;
}

function portIntCode(zoneIndex: number, port: { side: PortSide; slot: 0 | 1 }): number {
  return (zoneIndex << 3) | (SIDE_INT[port.side] << 1) | port.slot;
}

function materializeSpec(spec: PlacementSpec): PlacedConnection | null {
  if (spec.placed !== undefined) return spec.placed;
  try {
    spec.placed = placeTemplate(spec.template as Parameters<typeof placeTemplate>[0], spec.placement);
  } catch {
    spec.placed = null;
  }
  return spec.placed;
}

function placementsForEdge(
  ctx: GenContext,
  edge: MissionEdge,
  assignment: EmbedAssignment,
  connections: ReadonlyMap<string, PlacedConnection>,
  usedPorts: ReadonlySet<string> | undefined,
  rng: Rng,
  cached?: PlacementCache,
  occupiedArr?: Uint16Array,
  extraPorts?: ReadonlySet<string>,
  rejections?: EmbedRejectionCounts,
  conflict?: PlacementConflict,
  usedPortsArr?: Uint8Array,
  extraPortsArr?: Uint8Array,
  clearanceCheck?: (placed: PlacedConnection) => ClearanceConflict | undefined,
  firstOnly = false,
  specOrder?: (specs: readonly PlacementSpec[]) => readonly PlacementSpec[],
  tryCandidate?: (placed: PlacedConnection) => boolean,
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
  const fromNode = cached?.nodeById.get(edge.from) ?? ctx.mission.nodes.find((node) => node.id === edge.from);
  const toNode = cached?.nodeById.get(edge.to) ?? ctx.mission.nodes.find((node) => node.id === edge.to);
  if (fromNode === undefined || toNode === undefined) return [];
  const from = cached === undefined ? makeZone(ctx, fromNode, fromSlot) : cachedZone(ctx, fromNode, fromSlot, cached.zoneCache);
  const to = cached === undefined ? makeZone(ctx, toNode, toSlot) : cachedZone(ctx, toNode, toSlot, cached.zoneCache);
  const deltaLayers = Math.abs(from.floorY - to.floorY);
  const covered = searchCovered(edge, from.stage, to.stage);

  let rawKey = -1;
  if (cached !== undefined && cached.edgeIndexMap !== undefined && cached.slotCount !== undefined) {
    const edgeIdx = cached.edgeIndexMap.get(edge.id) as number;
    rawKey = (fromSlot.index * cached.slotCount + toSlot.index) * ctx.mission.edges.length + edgeIdx;
  }
  let specs = rawKey >= 0 ? cached?.raw.get(rawKey) : undefined;
  if (specs === undefined) {
    const allTemplates = cached?.templates ?? createConnectionTemplates(ctx.agent);
    const sides: PortSide[] = relation === 'adjacent'
      ? [directionBetween(from, to)]
      : ['north', 'east', 'south', 'west'];
    specs = [];
    for (let ti = 0; ti < allTemplates.length; ti += 1) {
      const template = allTemplates[ti] as ConnectionTemplate;
      if (!template.applies({ relation, deltaLayers, edgeKind: edge.kind })) continue;
      for (let si = 0; si < sides.length; si += 1) {
        const side = sides[si] as PortSide;
        for (const slot of [0, 1] as const) {
          const fromPort = createPort(from, side, slot, ctx.params.connectorWidth);
          const toPort = createPort(to, relation === 'adjacent' ? oppositeDirection(side) : side, slot, ctx.params.connectorWidth);
          specs.push({
            fromPort,
            toPort,
            template,
            placement: {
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
            },
            placed: undefined,
          });
        }
      }
    }
    if (rawKey >= 0) cached?.raw.set(rawKey, specs);
  }

  if (specs.length === 0) {
    if (rejections !== undefined) rejections.noTemplate += 1;
    if (conflict !== undefined) conflict.conservative = true;
    return [];
  }

  const orderedSpecs = specOrder === undefined ? specs : specOrder(specs);

  const nodeIdxMap = cached?.nodeIndexMap;
  const fromZoneIdx = nodeIdxMap?.get(edge.from);
  const toZoneIdx = nodeIdxMap?.get(edge.to);
  const useFastPorts = usedPortsArr !== undefined && fromZoneIdx !== undefined && toZoneIdx !== undefined;
  const colYOpp = cached?.colYOpp;
  const colAtXZ = cached?.colAtXZ;
  const nonPortCache = cached?.nonPortColCache;
  const dimsX = cached?.dimsX;
  const dimsY = cached?.dimsY;
  const dimsZ = cached?.dimsZ;
  const useFastZone = colYOpp !== undefined && colAtXZ !== undefined && nonPortCache !== undefined &&
    dimsX !== undefined && dimsY !== undefined && dimsZ !== undefined;

  const result: PlacedConnection[] = [];
  let clearanceRejected: Set<PlacedConnection> | undefined;
  let zonesCache: Zone[] | undefined;
  const getZones = (): Zone[] => {
    if (zonesCache === undefined) {
      const base = cached?.zones ?? zoneList(ctx, assignment);
      zonesCache = cached?.extraZone === undefined ? base : [...base, cached.extraZone];
    }
    return zonesCache;
  };
  const headroom = headroomLayers(ctx.agent);
  let builtCount = 0;
  let portBlocked = 0;
  let passedLocal = 0;

  for (let optIdx = 0; optIdx < orderedSpecs.length; optIdx += 1) {
    const spec = orderedSpecs[optIdx] as PlacementSpec;
    const { fromPort, toPort } = spec;
    if (useFastPorts) {
      const fCode = portIntCode(fromZoneIdx, fromPort);
      const tCode = portIntCode(toZoneIdx, toPort);
      if ((usedPortsArr[fCode] as number) !== 0 || (usedPortsArr[tCode] as number) !== 0) {
        if (rejections !== undefined) rejections.occupied += 1;
        portBlocked += 1;
        continue;
      }
      if (extraPortsArr !== undefined && ((extraPortsArr[fCode] as number) !== 0 || (extraPortsArr[tCode] as number) !== 0)) {
        if (rejections !== undefined) rejections.occupied += 1;
        portBlocked += 1;
        continue;
      }
    } else {
      if (usedPorts !== undefined && (usedPorts.has(portKey(fromPort)) || usedPorts.has(portKey(toPort)))) {
        if (rejections !== undefined) rejections.occupied += 1;
        portBlocked += 1;
        continue;
      }
      if (extraPorts !== undefined && (extraPorts.has(portKey(fromPort)) || extraPorts.has(portKey(toPort)))) {
        if (rejections !== undefined) rejections.occupied += 1;
        portBlocked += 1;
        continue;
      }
    }

    const candidate = materializeSpec(spec);
    if (candidate === null) continue;
    builtCount += 1;

    let valid = true;
    const codes = candidate.cellCodeList;
    if (occupiedArr !== undefined) {
      for (let i = 0; i < codes.length; i += 1) {
        if ((occupiedArr[codes[i] as number] as number) !== 0) {
          valid = false;
          break;
        }
      }
    } else {
      for (const other of connections.values()) {
        for (let i = 0; i < codes.length; i += 1) {
          if (other.cellCodes.has(codes[i] as number)) {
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

    if (useFastZone) {
      const colY = getNonPortColInfo(candidate, colAtXZ, dimsX, dimsY, dimsZ, nonPortCache).colY;
      for (let index = 0; index < colY.length; index += 1) {
        if ((colYOpp[colY[index] as number] as number) !== 0) {
          valid = false;
          break;
        }
      }
    } else {
      const zones = getZones();
      for (let zi = 0; zi < zones.length; zi += 1) {
        const zone = zones[zi] as Zone;
        if (!overlapsBox(candidate.aabb, zone, headroom)) continue;
        for (let index = 0; index < candidate.cells.length; index += 1) {
          const cell = candidate.cells[index] as GridPoint;
          if (insideZoneVolume(headroom, cell, zone) && !candidate.portCodes.has(codes[index] as number)) {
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

    if (clearanceCheck !== undefined) {
      const rejection = clearanceCheck(candidate);
      if (rejection !== undefined) {
        if (rejections !== undefined) rejections.isolation += 1;
        if (conflict !== undefined) {
          clearanceRejected ??= new Set();
          clearanceRejected.add(candidate);
          for (const owner of rejection.owners) conflict.zoneIds.add(owner);
          conflict.conservative ||= rejection.conservative;
        }
        continue;
      }
    }

    passedLocal += 1;
    if (tryCandidate !== undefined) {
      if (tryCandidate(candidate)) {
        result.push(candidate);
        return result;
      }
      continue;
    }

    result.push(candidate);
    if (firstOnly) return result;
  }

  if (result.length === 0 && passedLocal === 0) {
    if (conflict !== undefined) {
      const portOwners = cached?.portOwnerEdgeIdx;
      const localOwners = cached?.localPortOwnerEdgeIdx;
      const eNames = cached?.edgeIdsByIdx;
      const zones = getZones();
      let anyInBounds = builtCount > 0;
      for (let si = 0; si < orderedSpecs.length; si += 1) {
        const spec = orderedSpecs[si] as PlacementSpec;
        if (useFastPorts && spec.placed === undefined) {
          const fCode = portIntCode(fromZoneIdx, spec.fromPort);
          const tCode = portIntCode(toZoneIdx, spec.toPort);
          const uF = (usedPortsArr[fCode] as number) !== 0;
          const uT = (usedPortsArr[tCode] as number) !== 0;
          const lF = extraPortsArr !== undefined && (extraPortsArr[fCode] as number) !== 0;
          const lT = extraPortsArr !== undefined && (extraPortsArr[tCode] as number) !== 0;
          if (uF || uT || lF || lT) {
            let portAttr = false;
            if (eNames !== undefined) {
              if (uF && portOwners !== undefined) {
                const owner = portOwners[fCode] as number;
                if (owner >= 0) { conflict.edgeIds.add(eNames[owner] as string); portAttr = true; }
              }
              if (uT && portOwners !== undefined) {
                const owner = portOwners[tCode] as number;
                if (owner >= 0) { conflict.edgeIds.add(eNames[owner] as string); portAttr = true; }
              }
              if (lF && localOwners !== undefined) {
                const owner = localOwners[fCode] as number;
                if (owner >= 0) { conflict.edgeIds.add(eNames[owner] as string); portAttr = true; }
              }
              if (lT && localOwners !== undefined) {
                const owner = localOwners[tCode] as number;
                if (owner >= 0) { conflict.edgeIds.add(eNames[owner] as string); portAttr = true; }
              }
            }
            if (!portAttr) conflict.conservative = true;
            else anyInBounds = true;
            continue;
          }
        }
        const candidate = materializeSpec(spec);
        if (candidate === null) continue;
        anyInBounds = true;
        if (clearanceRejected !== undefined && clearanceRejected.has(candidate)) continue;
        let attributed = false;
        const candCodes = candidate.cellCodeList;
        for (const zone of zones) {
          if (!overlapsBox(candidate.aabb, zone, headroom)) continue;
          for (let index = 0; index < candidate.cells.length; index += 1) {
            const cell = candidate.cells[index] as GridPoint;
            if (insideZoneVolume(headroom, cell, zone) && !candidate.portCodes.has(candCodes[index] as number)) {
              conflict.zoneIds.add(zone.id);
              attributed = true;
              break;
            }
          }
          if (attributed) break;
        }
        const cf = candidate.placement.fromPort;
        const ct = candidate.placement.toPort;
        const ca = candidate.aabb;
        for (const other of connections.values()) {
          const of = other.placement.fromPort;
          const ot = other.placement.toPort;
          const portsOverlap =
            (of.zoneId === cf.zoneId && of.side === cf.side && of.slot === cf.slot) ||
            (of.zoneId === ct.zoneId && of.side === ct.side && of.slot === ct.slot) ||
            (ot.zoneId === cf.zoneId && ot.side === cf.side && ot.slot === cf.slot) ||
            (ot.zoneId === ct.zoneId && ot.side === ct.side && ot.slot === ct.slot);
          let overlap = portsOverlap;
          if (!overlap) {
            const oa = other.aabb;
            if (ca.min.x < oa.max.x && ca.max.x > oa.min.x &&
              ca.min.y < oa.max.y && ca.max.y > oa.min.y &&
              ca.min.z < oa.max.z && ca.max.z > oa.min.z) {
              const oCodes = other.cellCodeList;
              if (oCodes.length <= 24) {
                for (let ci = 0; ci < candCodes.length && !overlap; ci += 1) {
                  const code = candCodes[ci] as number;
                  for (let oi = 0; oi < oCodes.length; oi += 1) {
                    if (oCodes[oi] === code) {
                      overlap = true;
                      break;
                    }
                  }
                }
              } else {
                const oSet = other.cellCodes;
                for (let ci = 0; ci < candCodes.length; ci += 1) {
                  if (oSet.has(candCodes[ci] as number)) {
                    overlap = true;
                    break;
                  }
                }
              }
            }
          }
          if (!overlap) continue;
          conflict.edgeIds.add(other.placement.edge.id);
          attributed = true;
        }
        if (!attributed) conflict.conservative = true;
      }
      if (!anyInBounds) conflict.conservative = true;
    } else if (rejections !== undefined && builtCount === 0 && portBlocked === 0) {
      rejections.noTemplate += 1;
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
  const nodeById = new Map<string, MissionNode>();
  for (const node of graph.nodes) nodeById.set(node.id, node);
  let risingEdges = 0;
  for (const edge of graph.edges) {
    if (!connections.has(edge.id)) continue;
    const from = assignment.get(edge.from);
    const to = assignment.get(edge.to);
    const fromNode = nodeById.get(edge.from);
    const toNode = nodeById.get(edge.to);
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

interface StructuralDomain {
  slots: EmbedSlot[];
  complete: boolean;
  conflict: Set<string>;
  conservative: boolean;
}

type VisitResult = { solved: true } | { solved: false; conflict: Set<string>; hitBudget: boolean };

function emptyRejectionCounts(): EmbedRejectionCounts {
  return { isolation: 0, occupied: 0, noTemplate: 0 };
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

function preflightPossible(
  mission: MissionGraph,
  allColumns: readonly Column[],
  tierCount: number,
  tierWindow: number,
  backjump: boolean,
): boolean {
  if (allColumns.length === 0 || tierCount <= 0) return false;
  const maxPerColumn = Math.ceil(tierCount / (tierWindow + 1));
  if (mission.nodes.length > allColumns.length * maxPerColumn) return false;

  const degree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const oneWayOut = new Map<string, string[]>();
  const oneWayIn = new Map<string, number>();
  for (const node of mission.nodes) {
    degree.set(node.id, 0);
    adj.set(node.id, []);
    oneWayOut.set(node.id, []);
    oneWayIn.set(node.id, 0);
  }
  for (const edge of mission.edges) {
    const df = (degree.get(edge.from) ?? 0) + 1;
    const dt = (degree.get(edge.to) ?? 0) + 1;
    if (df > 8 || dt > 8) return false;
    degree.set(edge.from, df);
    degree.set(edge.to, dt);
    adj.get(edge.from)?.push(edge.to);
    adj.get(edge.to)?.push(edge.from);
    if (edge.kind === 'oneWay') {
      oneWayOut.get(edge.from)?.push(edge.to);
      oneWayIn.set(edge.to, (oneWayIn.get(edge.to) ?? 0) + 1);
    }
  }

  if (backjump && mission.nodes.length >= 8 && maxPerColumn <= 1) {
    const color = new Map<string, number>();
    for (const node of mission.nodes) {
      if (color.has(node.id)) continue;
      color.set(node.id, 0);
      const bq = [node.id];
      for (let h = 0; h < bq.length; h += 1) {
        const u = bq[h] as string;
        const uc = color.get(u) as number;
        for (const v of adj.get(u) ?? []) {
          const vc = color.get(v);
          if (vc === uc) return false;
          if (vc === undefined) {
            color.set(v, uc ^ 1);
            bq.push(v);
          }
        }
      }
    }
  }

  // Check longest directed oneWay path < tierCount (and acyclic oneWay)
  const queue: string[] = [];
  const depth = new Map<string, number>();
  for (const node of mission.nodes) {
    if ((oneWayIn.get(node.id) ?? 0) === 0) {
      queue.push(node.id);
      depth.set(node.id, 0);
    }
  }
  let visited = 0;
  for (let i = 0; i < queue.length; i += 1) {
    const u = queue[i] as string;
    visited += 1;
    const d = depth.get(u) as number;
    if (d >= tierCount) return false;
    for (const v of oneWayOut.get(u) ?? []) {
      const nextD = d + 1;
      if (nextD >= tierCount) return false;
      if (nextD > (depth.get(v) ?? 0)) depth.set(v, nextD);
      const rem = (oneWayIn.get(v) as number) - 1;
      oneWayIn.set(v, rem);
      if (rem === 0) queue.push(v);
    }
  }
  if (visited < mission.nodes.length) return false;

  // Check largest 4-connected column component capacity >= largest mission component
  const seenCol = new Uint8Array(allColumns.length);
  let maxColComp = 0;
  for (let i = 0; i < allColumns.length; i += 1) {
    if (seenCol[i] !== 0) continue;
    seenCol[i] = 1;
    const cq = [i];
    for (let head = 0; head < cq.length; head += 1) {
      const c = allColumns[cq[head] as number] as Column;
      for (let j = 0; j < allColumns.length; j += 1) {
        if (seenCol[j] !== 0) continue;
        const o = allColumns[j] as Column;
        if (Math.abs(c.plotX - o.plotX) + Math.abs(c.plotZ - o.plotZ) === 1) {
          seenCol[j] = 1;
          cq.push(j);
        }
      }
    }
    if (cq.length > maxColComp) maxColComp = cq.length;
  }
  const maxCompCapacity = maxColComp * maxPerColumn;
  const seenNode = new Set<string>();
  for (const node of mission.nodes) {
    if (seenNode.has(node.id)) continue;
    seenNode.add(node.id);
    const nq = [node.id];
    for (let head = 0; head < nq.length; head += 1) {
      const u = nq[head] as string;
      for (const v of adj.get(u) ?? []) {
        if (!seenNode.has(v)) {
          seenNode.add(v);
          nq.push(v);
        }
      }
    }
    if (nq.length > maxCompCapacity) return false;
  }
  return true;
}

const EDGE_KIND_BIT: Record<MissionEdge['kind'], number> = {
  open: 1,
  locked: 2,
  oneWay: 4,
  shortcut: 8,
};

function searchEmbed(ctx: GenContext, rng: Rng, backjump: boolean): boolean {
  const allColumns = columns(ctx);
  const tierCount = availableTierCount(ctx.params, ctx.agent);
  const stackGap = stackGapLayers(ctx.agent);
  const tierWindow = Math.max(0, Math.ceil(stackGap / ctx.params.heightStepLayers) - 1);

  if (!preflightPossible(ctx.mission, allColumns, tierCount, tierWindow, backjump)) {
    ctx.embedVisits = 0;
    return false;
  }

  const slots: EmbedSlot[] = [];
  for (const column of allColumns) {
    for (let tier = 0; tier < tierCount; tier += 1) {
      slots.push({ column, tier, index: slots.length });
    }
  }
  if (slots.length === 0) {
    ctx.embedVisits = 0;
    return false;
  }

  const nodeCount = ctx.mission.nodes.length;
  const edgeCount = ctx.mission.edges.length;
  const colCount = allColumns.length;
  const slotCount = slots.length;
  const headroom = headroomLayers(ctx.agent);
  const dimsX = ctx.dims.x;
  const dimsY = ctx.dims.y;
  const dimsZ = ctx.dims.z;

  const nodeIndexMap = new Map<string, number>();
  const nodeById = new Map<string, MissionNode>();
  const nodeProgress = new Float64Array(nodeCount);
  let goalNodeIdx = -1;
  for (let i = 0; i < nodeCount; i += 1) {
    const node = ctx.mission.nodes[i] as MissionNode;
    nodeIndexMap.set(node.id, i);
    nodeById.set(node.id, node);
    nodeProgress[i] = node.progress;
    if (node.role === 'goal') goalNodeIdx = i;
  }

  const edgeIndexMap = new Map<string, number>();
  const edgeById = new Map<string, MissionEdge>();
  const edgeFromIdx = new Int32Array(edgeCount);
  const edgeToIdx = new Int32Array(edgeCount);
  const edgeProgressive = new Uint8Array(edgeCount);
  const edgeKindBits = new Uint8Array(edgeCount);
  const incident = new Map<string, MissionEdge[]>(ctx.mission.nodes.map((node) => [node.id, []]));
  const incidentByNodeIdx: MissionEdge[][] = Array.from({ length: nodeCount }, () => []);
  for (let i = 0; i < edgeCount; i += 1) {
    const edge = ctx.mission.edges[i] as MissionEdge;
    edgeIndexMap.set(edge.id, i);
    edgeById.set(edge.id, edge);
    const fi = nodeIndexMap.get(edge.from) as number;
    const ti = nodeIndexMap.get(edge.to) as number;
    edgeFromIdx[i] = fi;
    edgeToIdx[i] = ti;
    edgeProgressive[i] = (nodeProgress[ti] as number) > (nodeProgress[fi] as number) ? 1 : 0;
    edgeKindBits[i] = EDGE_KIND_BIT[edge.kind];
    (incident.get(edge.from) as MissionEdge[]).push(edge);
    (incident.get(edge.to) as MissionEdge[]).push(edge);
    (incidentByNodeIdx[fi] as MissionEdge[]).push(edge);
    (incidentByNodeIdx[ti] as MissionEdge[]).push(edge);
  }

  const connectionTemplates = createConnectionTemplates(ctx.agent);
  const appliesMask = new Uint8Array(2 * tierCount);
  const EDGE_KINDS: readonly MissionEdge['kind'][] = ['open', 'locked', 'oneWay', 'shortcut'];
  let minOneWayTierDelta = tierCount + 1;
  for (let rel = 0; rel < 2; rel += 1) {
    const relName = rel === 0 ? 'same-column' : 'adjacent';
    for (let dt = 0; dt < tierCount; dt += 1) {
      const deltaLayers = dt * ctx.params.heightStepLayers;
      let mask = 0;
      for (let ki = 0; ki < 4; ki += 1) {
        const edgeKind = EDGE_KINDS[ki] as MissionEdge['kind'];
        if (connectionTemplates.some((template) => template.applies({ relation: relName, deltaLayers, edgeKind }))) {
          mask |= (1 << ki);
        }
      }
      appliesMask[rel * tierCount + dt] = mask;
      if (dt >= 1 && (mask & 4) !== 0 && dt < minOneWayTierDelta) {
        minOneWayTierDelta = dt;
      }
    }
  }

  // All-pairs shortest undirected distances & transitive oneWay tier drop bounds
  const graphDist = new Int32Array(nodeCount * nodeCount);
  const oneWayMinDrop = new Int32Array(nodeCount * nodeCount);
  graphDist.fill(nodeCount);
  oneWayMinDrop.fill(-10000);
  for (let i = 0; i < nodeCount; i += 1) {
    graphDist[i * nodeCount + i] = 0;
    oneWayMinDrop[i * nodeCount + i] = 0;
  }
  for (let i = 0; i < edgeCount; i += 1) {
    const fi = edgeFromIdx[i] as number;
    const ti = edgeToIdx[i] as number;
    if (fi !== ti) {
      graphDist[fi * nodeCount + ti] = 1;
      graphDist[ti * nodeCount + fi] = 1;
    }
    if (edgeKindBits[i] === 4 && minOneWayTierDelta > (oneWayMinDrop[fi * nodeCount + ti] as number)) {
      oneWayMinDrop[fi * nodeCount + ti] = minOneWayTierDelta;
    }
  }
  for (let k = 0; k < nodeCount; k += 1) {
    const kRow = k * nodeCount;
    for (let i = 0; i < nodeCount; i += 1) {
      const iRow = i * nodeCount;
      const dik = graphDist[iRow + k] as number;
      const owik = oneWayMinDrop[iRow + k] as number;
      for (let j = 0; j < nodeCount; j += 1) {
        const nd = dik + (graphDist[kRow + j] as number);
        if (nd < (graphDist[iRow + j] as number)) graphDist[iRow + j] = nd;
        if (owik > 0) {
          const owkj = oneWayMinDrop[kRow + j] as number;
          if (owkj > 0 && owik + owkj > (oneWayMinDrop[iRow + j] as number)) {
            oneWayMinDrop[iRow + j] = owik + owkj;
          }
        }
      }
    }
  }
  const allowedSlotsByNode: EmbedSlot[][] = new Array(nodeCount);
  for (let ni = 0; ni < nodeCount; ni += 1) {
    let minTier = 0;
    let maxTier = tierCount - 1;
    const row = ni * nodeCount;
    for (let j = 0; j < nodeCount; j += 1) {
      const down = oneWayMinDrop[row + j] as number;
      if (down > minTier) minTier = down;
      const up = oneWayMinDrop[j * nodeCount + ni] as number;
      if (up > 0 && (tierCount - 1 - up) < maxTier) maxTier = tierCount - 1 - up;
    }
    if (minTier > maxTier) {
      ctx.embedVisits = 0;
      return false;
    }
    if (minTier === 0 && maxTier === tierCount - 1) {
      allowedSlotsByNode[ni] = slots;
    } else {
      const filtered: EmbedSlot[] = [];
      for (let si = 0; si < slots.length; si += 1) {
        const s = slots[si] as EmbedSlot;
        if (s.tier >= minTier && s.tier <= maxTier) filtered.push(s);
      }
      if (filtered.length === 0) {
        ctx.embedVisits = 0;
        return false;
      }
      allowedSlotsByNode[ni] = filtered;
    }
  }

  // Distance reach bitmask over columns when colCount <= 32
  const distStride = nodeCount + 1;
  const distReachMask = colCount <= 32 ? new Int32Array(colCount * distStride) : new Int32Array(0);
  if (colCount <= 32) {
    for (let c1 = 0; c1 < colCount; c1 += 1) {
      const col1 = allColumns[c1] as Column;
      const base = c1 * distStride;
      for (let d = 0; d <= nodeCount; d += 1) {
        let mask = 0;
        for (let c2 = 0; c2 < colCount; c2 += 1) {
          const col2 = allColumns[c2] as Column;
          if (Math.abs(col1.plotX - col2.plotX) + Math.abs(col1.plotZ - col2.plotZ) <= d) {
            mask |= (1 << c2);
          }
        }
        distReachMask[base + d] = mask;
      }
    }
  }
  const allColsMask = colCount <= 32 ? (colCount === 32 ? -1 : ((1 << colCount) - 1)) : -1;

  // 2D (x,z) column lookup
  const colAtXZ = new Int16Array(dimsX * dimsZ).fill(-1);
  for (let ci = 0; ci < colCount; ci += 1) {
    const col = allColumns[ci] as Column;
    for (let z = col.minZ; z < col.minZ + PLOT_SIZE; z += 1) {
      const row = z * dimsX + col.minX;
      for (let dx = 0; dx < PLOT_SIZE; dx += 1) {
        colAtXZ[row + dx] = ci;
      }
    }
  }

  const plotSpanX = Math.max(1, ...allColumns.map((c) => c.plotX + 1));
  const locks = coarseLocks(ctx);
  const hasLocks = locks.length > 0;
  const seedHash = rng.fork('embed').nextUint32();
  const slotHash = new Uint32Array(nodeCount * slotCount);
  for (let ni = 0; ni < nodeCount; ni += 1) {
    for (let si = 0; si < slotCount; si += 1) {
      slotHash[ni * slotCount + si] = hashInts(seedHash, ni + 1, si + 1);
    }
  }

  const depths = bfsDepths(ctx.mission);
  const raw = new Map<number, PlacementSpec[]>();
  const zoneCache: ZoneCache = { zones: new Map() };
  const coarseConnections: CoarseConnectionCache = new WeakMap();
  const nonPortColCache = new WeakMap<PlacedConnection, NonPortColInfo>();
  const choiceFor: EnclosureChoiceFor = (zone) => (zone.stage > 0
    ? { kind: 'hall', wallHeight: stackGap }
    : { kind: 'none', wallHeight: 0 });

  const world = hasLocks
    ? new CoarseWorld({ x: dimsX, z: dimsZ }, locks, ctx.agent)
    : undefined;
  const rootWorldCheckpoint = world?.begin();

  // Persistent flat search buffers
  const assignment = new Map<string, EmbedSlot>();
  const connections = new Map<string, PlacedConnection>();
  const usedPortsArr = new Uint8Array(nodeCount * 8);
  const localPortsArr = new Uint8Array(nodeCount * 8);
  const portOwnerEdgeIdx = new Int32Array(nodeCount * 8).fill(-1);
  const localPortOwnerEdgeIdx = new Int32Array(nodeCount * 8).fill(-1);
  const edgeIdsByIdx = ctx.mission.edges.map((e) => e.id);
  const assignedZones: Zone[] = [];
  const enclosedZoneIds = new Set<string>();
  const occupiedArr = new Uint16Array(dimsX * dimsY * dimsZ);
  const colYOpp = new Uint8Array(colCount * dimsY);
  const colTiers = new Int16Array(colCount * tierCount);
  const colZones: Zone[][] = Array.from({ length: colCount }, () => []);
  const colCounts = new Int16Array(colCount);
  const assignedTierByNode = new Int16Array(nodeCount).fill(-1);
  const assignedColByNode = new Int16Array(nodeCount).fill(-1);
  const activeEdgeIds = new Uint8Array(edgeCount);
  const assignedDepths = new Map<string, number>();
  const assignedOrder: MissionNode[] = [];
  let assignmentHash = 0;
  let totalColumnsUsed = 0;
  let totalStackedPairs = 0;
  let totalRisingEdges = 0;
  let freeColsMask = allColsMask;

  let visits = 0;
  let waveLimit = EMBED_NODE_BUDGET;
  let waveIndex = 0;
  const trackRejections = ctx.hooks?.onEmbedSearch !== undefined;
  const searchReport: EmbedSearchReport = {
    visits: 0,
    frontierDomainEmpty: 0,
    completeCandidatesEmpty: 0,
    rejections: emptyRejectionCounts(),
    backjumps: 0,
    backjumpLevels: 0,
    conflictSets: 0,
    conservativeConflictSets: 0,
  };

  const addOccupied = (connection: PlacedConnection): void => {
    const codes = connection.cellCodeList;
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i] as number;
      occupiedArr[code] = (occupiedArr[code] as number) + 1;
    }
  };
  const removeOccupied = (connection: PlacedConnection): void => {
    const codes = connection.cellCodeList;
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i] as number;
      occupiedArr[code] = (occupiedArr[code] as number) - 1;
    }
  };

  const updateColFreeBit = (colIdx: number): void => {
    if (colCount > 32) return;
    const base = colIdx * tierCount;
    let hasFree = false;
    for (let t = 0; t < tierCount; t += 1) {
      const lo = t - tierWindow > 0 ? t - tierWindow : 0;
      const hi = t + tierWindow < tierCount - 1 ? t + tierWindow : tierCount - 1;
      let blocked = false;
      for (let k = lo; k <= hi; k += 1) {
        if ((colTiers[base + k] as number) !== 0) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        hasFree = true;
        break;
      }
    }
    if (hasFree) freeColsMask |= (1 << colIdx);
    else freeColsMask &= ~(1 << colIdx);
  };

  const syncColumnOccupancy = (colIdx: number, cz: Zone[]): void => {
    const yBase = colIdx * dimsY;
    const czLen = cz.length;
    for (let y = 0; y < dimsY; y += 1) {
      let coveredY = 0;
      for (let i = 0; i < czLen; i += 1) {
        const z = cz[i] as Zone;
        if (y >= z.aabb.min.y && y < z.floorY + headroom) {
          coveredY = 1;
          break;
        }
      }
      colYOpp[yBase + y] = coveredY;
    }
  };

  const assignZone = (node: MissionNode, nodeIdx: number, slot: EmbedSlot): Zone => {
    assignment.set(node.id, slot);
    assignmentHash = (assignmentHash ^ (slotHash[nodeIdx * slotCount + slot.index] as number)) >>> 0;
    const zone = cachedZone(ctx, node, slot, zoneCache);
    let index = 0;
    while (index < assignedZones.length &&
      (nodeIndexMap.get((assignedZones[index] as Zone).id) as number) < nodeIdx) {
      index += 1;
    }
    assignedZones.splice(index, 0, zone);
    if (choiceFor(zone).kind === 'hall') enclosedZoneIds.add(zone.id);
    const cz = colZones[slot.column.index] as Zone[];
    cz.push(zone);
    updateColumnGroundSupports(cz);
    syncColumnOccupancy(slot.column.index, cz);
    return zone;
  };
  const unassignZone = (node: MissionNode, nodeIdx: number, slot: EmbedSlot): void => {
    assignment.delete(node.id);
    assignmentHash = (assignmentHash ^ (slotHash[nodeIdx * slotCount + slot.index] as number)) >>> 0;
    const index = assignedZones.findIndex((zone) => zone.id === node.id);
    if (index >= 0) assignedZones.splice(index, 1);
    enclosedZoneIds.delete(node.id);
    const cz = colZones[slot.column.index] as Zone[];
    const zIdx = cz.findIndex((zone) => zone.id === node.id);
    if (zIdx >= 0) cz.splice(zIdx, 1);
    updateColumnGroundSupports(cz);
    syncColumnOccupancy(slot.column.index, cz);
  };

  const addLaterAssignment = (conflict: Set<string>, edgeId: string): boolean => {
    const edge = edgeById.get(edgeId);
    if (edge === undefined) return false;
    const fromDepth = assignedDepths.get(edge.from);
    const toDepth = assignedDepths.get(edge.to);
    if (fromDepth === undefined || toDepth === undefined) return false;
    conflict.add(fromDepth >= toDepth ? edge.from : edge.to);
    return true;
  };

  const EMPTY_FACES: readonly ClearanceFace[] = [];
  const facesCache = new WeakMap<PlacedConnection, ClearanceFace[]>();
  const aperturesCache = new WeakMap<PlacedConnection, ClearanceFace[]>();
  const getPlacementFaces = (placed: PlacedConnection): readonly ClearanceFace[] => {
    let cached = facesCache.get(placed);
    if (cached !== undefined) return cached;
    cached = [];
    for (const surface of placed.walkSurfaces) {
      cached.push({
        y: surface.y,
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
      });
    }
    for (const surface of placed.solidSurfaces) {
      cached.push({
        y: surface.y,
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
      });
    }
    for (const surface of placed.doorSurfaces) {
      cached.push({
        y: surface.y,
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
      });
    }
    for (const surface of placed.columnSurfaces) {
      cached.push({
        y: surface.y,
        yTop: surface.yTop,
        minX: surface.aabb.min.x,
        minZ: surface.aabb.min.z,
        maxX: surface.aabb.max.x,
        maxZ: surface.aabb.max.z,
      });
    }
    facesCache.set(placed, cached);
    return cached;
  };
  const getCoveredDropApertures = (placed: PlacedConnection): readonly ClearanceFace[] => {
    let cached = aperturesCache.get(placed);
    if (cached !== undefined) return cached;
    const drop = placed.connectors.find((connector) => connector.kind === 'drop');
    if (drop === undefined) {
      aperturesCache.set(placed, []);
      return EMPTY_FACES;
    }
    const half = drop.cells.length / 2;
    const sources = drop.cells.slice(0, half);
    const highPort = (sources[0] as GridPoint).y === placed.placement.from.floorY
      ? placed.placement.fromPort
      : placed.placement.toPort;
    const aperture = highPort.side === 'east' ? { axis: 'x', sign: 1 } as const
      : highPort.side === 'west' ? { axis: 'x', sign: -1 } as const
        : highPort.side === 'south' ? { axis: 'z', sign: 1 } as const
          : { axis: 'z', sign: -1 } as const;
    cached = placed.bodyWalkSurfaces.filter((surface) => sources.some((source) =>
      source.y === surface.y && source.x >= surface.aabb.min.x && source.x < surface.aabb.max.x &&
      source.z >= surface.aabb.min.z && source.z < surface.aabb.max.z)).map((surface) => ({
      y: surface.y,
      minX: surface.aabb.min.x,
      minZ: surface.aabb.min.z,
      maxX: surface.aabb.max.x,
      maxZ: surface.aabb.max.z,
      aperture,
    }));
    aperturesCache.set(placed, cached);
    return cached;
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
      const fromDepth = edge.from === currentNode ? Number.POSITIVE_INFINITY : assignedDepths.get(edge.from);
      const toDepth = edge.to === currentNode ? Number.POSITIVE_INFINITY : assignedDepths.get(edge.to);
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
    if (world === undefined || world.activeApertureCount === 0) return undefined;
    const apertures = world.activeApertureNodes;
    const apLen = apertures.length;
    let conflict: ClearanceConflict | undefined;
    const minDrop = ctx.agent.maxDropLayers;
    const jump = ctx.agent.jumpLayers;
    for (let ti = 0; ti < apLen; ti += 1) {
      const target = apertures[ti] as CoarseNode;
      for (let fi = 0; fi < faces.length; fi += 1) {
        const face = faces[fi] as ClearanceFace;
        if (target.y < face.y - minDrop || target.y > (face.yTop ?? face.y) + jump) continue;
        if (!canCoarselyReach(face, target, ctx.agent)) continue;
        conflict ??= { owners: new Set(), conservative: false };
        addClearanceOwner(target, currentNode, conflict);
      }
    }
    return conflict;
  };
  const zoneClearanceConflict = (zone: Zone, currentNode: string): ClearanceConflict | undefined => {
    if (world === undefined || world.activeApertureCount === 0) return undefined;
    const faces: ClearanceFace[] = [zoneStandingFace(zone, choiceFor(zone).kind)];
    if (choiceFor(zone).kind === 'hall') {
      faces.push({
        y: zone.floorY + headroom + 1,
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
    if (world === undefined) return undefined;
    const apertures = placed.covered && (placed.template.id === 'dropLedge' || placed.template.id === 'stackDrop')
      ? getCoveredDropApertures(placed)
      : EMPTY_FACES;
    if (apertures.length === 0 && world.activeApertureCount === 0) return undefined;
    const faces = getPlacementFaces(placed);
    const conflict: ClearanceConflict = { owners: new Set(), conservative: false };
    let rejected = false;
    for (let ai = 0; ai < apertures.length; ai += 1) {
      const source = apertures[ai] as ClearanceFace;
      for (let fi = 0; fi < faces.length; fi += 1) {
        const face = faces[fi] as ClearanceFace;
        if (!sameFace(face, source) && canCoarselyReach(face, source, ctx.agent)) {
          throw new Error(`F-1 covered drop ${placed.placement.edge.id} has a template face inside its source clearance.`);
        }
      }
      const nearby = world.nodesNear(
        source,
        source.y - ctx.agent.jumpLayers,
        source.y + ctx.agent.maxDropLayers,
      );
      for (let ni = 0; ni < nearby.length; ni += 1) {
        const node = nearby[ni] as CoarseNode;
        if (node.zoneId === placed.placement.edge.to && node.edgeId === undefined) continue;
        if (!canCoarselyReach(node, source, ctx.agent)) continue;
        rejected = true;
        addClearanceOwner(node, currentNode, conflict);
      }
    }
    if (world.activeApertureCount > 0) {
      const reverse = reverseClearanceConflict(faces, currentNode);
      if (reverse !== undefined) {
        rejected = true;
        for (const owner of reverse.owners) conflict.owners.add(owner);
        conflict.conservative ||= reverse.conservative;
      }
    }
    return rejected ? conflict : undefined;
  };

  const countExtraRising = (extraNodeIdx: number, extraSlot: EmbedSlot, extraEdges: readonly MissionEdge[]): number => {
    let extraRising = 0;
    for (let i = 0; i < extraEdges.length; i += 1) {
      const edgeIdx = edgeIndexMap.get((extraEdges[i] as MissionEdge).id) as number;
      if ((edgeProgressive[edgeIdx] as number) === 0) continue;
      const fi = edgeFromIdx[edgeIdx] as number;
      const ti = edgeToIdx[edgeIdx] as number;
      const fromTier = fi === extraNodeIdx ? extraSlot.tier : (assignedTierByNode[fi] as number);
      const toTier = ti === extraNodeIdx ? extraSlot.tier : (assignedTierByNode[ti] as number);
      if (toTier > fromTier) extraRising += 1;
    }
    return extraRising;
  };

  const scoreSlot = (extraNodeIdx: number, extraSlot: EmbedSlot, extraRising: number): number => {
    const colIdx = extraSlot.column.index;
    const prevColCount = colCounts[colIdx] as number;
    const stackedPairs = totalStackedPairs + prevColCount;
    const columnsUsed = totalColumnsUsed + (prevColCount === 0 ? 1 : 0);
    const goalTier = goalNodeIdx < 0
      ? -1
      : goalNodeIdx === extraNodeIdx ? extraSlot.tier : (assignedTierByNode[goalNodeIdx] as number);
    return EMBED_WEIGHTS.stackedPair * ctx.params.verticality * stackedPairs +
      EMBED_WEIGHTS.risingEdge * (totalRisingEdges + extraRising) +
      (goalTier === tierCount - 1 ? EMBED_WEIGHTS.goalHighestTier : 0) +
      EMBED_WEIGHTS.usedColumn * columnsUsed;
  };

  const slotVolume = (slot: EmbedSlot): PlacedConnection['aabb'] => {
    const floorY = BASE_FLOOR + slot.tier * ctx.params.heightStepLayers;
    return {
      min: { x: slot.column.minX, y: 0, z: slot.column.minZ },
      max: { x: slot.column.minX + PLOT_SIZE, y: floorY + headroom, z: slot.column.minZ + PLOT_SIZE },
    };
  };
  const templateEnvelope = (left: EmbedSlot, right: EmbedSlot): PlacedConnection['aabb'] => {
    const low = Math.min(left.tier, right.tier) * ctx.params.heightStepLayers + BASE_FLOOR;
    const high = Math.max(left.tier, right.tier) * ctx.params.heightStepLayers + BASE_FLOOR;
    return {
      min: {
        x: Math.min(left.column.minX, right.column.minX) - 3,
        y: low - 1,
        z: Math.min(left.column.minZ, right.column.minZ) - 3,
      },
      max: {
        x: Math.max(left.column.minX, right.column.minX) + PLOT_SIZE + 3,
        y: high + headroom + 1,
        z: Math.max(left.column.minZ, right.column.minZ) + PLOT_SIZE + 3,
      },
    };
  };

  const placementCache: PlacementCache = {
    zones: assignedZones,
    raw,
    templates: connectionTemplates,
    zoneCache,
    nodeById,
    edgeIndexMap,
    slotCount,
    nodeIndexMap,
    colAtXZ,
    colYOpp,
    dimsX,
    dimsY,
    dimsZ,
    nonPortColCache,
    edgeIdsByIdx,
    portOwnerEdgeIdx,
    localPortOwnerEdgeIdx,
  };
  const savedColY = new Uint8Array(dimsY);
  const reusablePlacementConflict: PlacementConflict = {
    edgeIds: new Set(),
    zoneIds: new Set(),
    conservative: false,
  };
  const reusableSlotConflict = new Set<string>();
  let clearanceNodeId = '';
  const boundClearanceCheck = (candidate: PlacedConnection): ClearanceConflict | undefined =>
    placementClearanceConflict(candidate, clearanceNodeId);
  let curChosenIdx = 0;
  let curSlotIdx = 0;
  let curEdgeIdx = 0;
  const rankScratch: Array<{ spec: PlacementSpec; tie: number; sig: number }> = [];
  const hoistedRankSpecs = (specs: readonly PlacementSpec[]): readonly PlacementSpec[] => {
    const len = specs.length;
    if (len <= 1) return specs;
    rankScratch.length = len;
    for (let pi = 0; pi < len; pi += 1) {
      const spec = specs[pi] as PlacementSpec;
      const fs = SIDE_INT[spec.fromPort.side];
      const ts = SIDE_INT[spec.toPort.side];
      const tid = TEMPLATE_INT[spec.template.id];
      rankScratch[pi] = {
        spec,
        tie: hashIntsToUnit(
          seedHash,
          waveIndex,
          assignmentHash,
          curChosenIdx,
          curSlotIdx,
          curEdgeIdx,
          tid,
          fs,
          spec.fromPort.slot,
          ts,
          spec.toPort.slot,
        ),
        sig: (tid << 6) | (fs << 4) | (spec.fromPort.slot << 3) | (ts << 1) | spec.toPort.slot,
      };
    }
    rankScratch.sort((left, right) => left.tie - right.tie || left.sig - right.sig);
    const ordered = new Array<PlacementSpec>(len);
    for (let pi = 0; pi < len; pi += 1) ordered[pi] = (rankScratch[pi] as { spec: PlacementSpec }).spec;
    return ordered;
  };

  const structuralDomainFor = (
    node: MissionNode,
    inherited?: StructuralDomain,
    stopAfter?: number,
    latestInfo?: {
      id: string;
      slot: EmbedSlot;
      volume: PlacedConnection['aabb'];
      connections: readonly PlacedConnection[];
    },
  ): StructuralDomain => {
    const nodeIdx = nodeIndexMap.get(node.id) as number;
    const domain: EmbedSlot[] = [];
    const conflict = new Set(inherited?.conflict ?? []);
    let conservative = inherited?.conservative ?? false;
    let complete = true;
    const includeAllAssigned = (): void => {
      for (const id of assignment.keys()) conflict.add(id);
      conservative = true;
    };
    const incEdges = incidentByNodeIdx[nodeIdx] as MissionEdge[];
    const assignedSlots: EmbedSlot[] = [];
    for (let i = 0; i < incEdges.length; i += 1) {
      const edge = incEdges[i] as MissionEdge;
      const otherId = edge.from === node.id ? edge.to : edge.from;
      const other = assignment.get(otherId);
      if (other === undefined) continue;
      assignedSlots.push(other);
      conflict.add(otherId);
    }
    const baseSlots = allowedSlotsByNode[nodeIdx] as EmbedSlot[];
    const nodeSlots = inherited?.slots ?? (assignedSlots.length === 0
      ? baseSlots
      : baseSlots.filter((slot) => assignedSlots.every((other) => sameColumn(slot, other) || adjacent(slot, other))));

    const latestId = latestInfo?.id;
    const latestSlot = latestInfo?.slot;
    const latestVolume = latestInfo?.volume;
    const latestConnections = latestInfo?.connections ?? [];
    const newNeighbour = latestId !== undefined &&
      incEdges.some((edge) => (edge.from === node.id ? edge.to : edge.from) === latestId);

    const needsRecheck = (slot: EmbedSlot): boolean => {
      if (latestSlot === undefined || latestVolume === undefined || newNeighbour) return true;
      if (slot.column === latestSlot.column && Math.abs(slot.tier - latestSlot.tier) <= tierWindow) return true;
      const candidateVolume = slotVolume(slot);
      for (let i = 0; i < latestConnections.length; i += 1) {
        if (overlapsBox((latestConnections[i] as PlacedConnection).aabb, {
          floorY: BASE_FLOOR + slot.tier * ctx.params.heightStepLayers,
          aabb: candidateVolume,
        } as Zone, headroom)) return true;
      }
      for (let i = 0; i < assignedSlots.length; i += 1) {
        const envelope = templateEnvelope(slot, assignedSlots[i] as EmbedSlot);
        if (latestVolume.min.x < envelope.max.x && latestVolume.max.x > envelope.min.x &&
          latestVolume.min.y < envelope.max.y && latestVolume.max.y > envelope.min.y &&
          latestVolume.min.z < envelope.max.z && latestVolume.max.z > envelope.min.z) return true;
        for (let ci = 0; ci < latestConnections.length; ci += 1) {
          const ca = (latestConnections[ci] as PlacedConnection).aabb;
          if (ca.min.x < envelope.max.x && ca.max.x > envelope.min.x &&
            ca.min.y < envelope.max.y && ca.max.y > envelope.min.y &&
            ca.min.z < envelope.max.z && ca.max.z > envelope.min.z) return true;
        }
      }
      return false;
    };

    for (let si = 0; si < nodeSlots.length; si += 1) {
      const slot = nodeSlots[si] as EmbedSlot;
      if (!needsRecheck(slot)) {
        // Still check graphDist / oneWayMinDrop against the latest assigned ancestor
        if (latestId !== undefined && latestSlot !== undefined) {
          const lIdx = nodeIndexMap.get(latestId) as number;
          const gd = graphDist[nodeIdx * nodeCount + lIdx] as number;
          const pm = Math.abs(slot.column.plotX - latestSlot.column.plotX) +
            Math.abs(slot.column.plotZ - latestSlot.column.plotZ);
          if (pm > gd) {
            conflict.add(latestId);
            continue;
          }
          const owDown = oneWayMinDrop[nodeIdx * nodeCount + lIdx] as number;
          if (owDown > 0 && slot.tier - latestSlot.tier < owDown) {
            conflict.add(latestId);
            continue;
          }
          const owUp = oneWayMinDrop[lIdx * nodeCount + nodeIdx] as number;
          if (owUp > 0 && latestSlot.tier - slot.tier < owUp) {
            conflict.add(latestId);
            continue;
          }
        }
        if (world !== undefined && world.activeApertureCount > 0) {
          const clearance = zoneClearanceConflict(cachedZone(ctx, node, slot, zoneCache), node.id);
          if (clearance !== undefined) {
            for (const owner of clearance.owners) conflict.add(owner);
            if (clearance.conservative) includeAllAssigned();
            continue;
          }
        }
        domain.push(slot);
        if (stopAfter !== undefined && domain.length > stopAfter) {
          complete = false;
          break;
        }
        continue;
      }

      const colBase = slot.column.index * tierCount;
      const loTier = Math.max(0, slot.tier - tierWindow);
      const hiTier = Math.min(tierCount - 1, slot.tier + tierWindow);
      let rejected = false;
      for (let t = loTier; t <= hiTier; t += 1) {
        if ((colTiers[colBase + t] as number) !== 0) {
          rejected = true;
          break;
        }
      }
      if (rejected) {
        for (const z of colZones[slot.column.index] as Zone[]) {
          if (Math.abs(z.tier - slot.tier) <= tierWindow) conflict.add(z.id);
        }
        continue;
      }

      for (let ei = 0; ei < incEdges.length; ei += 1) {
        const edge = incEdges[ei] as MissionEdge;
        const otherId = edge.from === node.id ? edge.to : edge.from;
        const other = assignment.get(otherId);
        if (other === undefined) continue;
        const relIdx = sameColumn(slot, other) ? 0 : adjacent(slot, other) ? 1 : -1;
        const fromTier = edge.from === node.id ? slot.tier : other.tier;
        const toTier = edge.to === node.id ? slot.tier : other.tier;
        const edgeIdx = edgeIndexMap.get(edge.id) as number;
        const dt = Math.abs(slot.tier - other.tier);
        if (relIdx < 0 || (edgeKindBits[edgeIdx] === 4 && fromTier <= toTier) ||
          (((appliesMask[relIdx * tierCount + dt] as number) & (edgeKindBits[edgeIdx] as number)) === 0)) {
          conflict.add(otherId);
          rejected = true;
          break;
        }
      }
      if (rejected) continue;

      for (let d = 0; d < assignedOrder.length; d += 1) {
        const uNode = assignedOrder[d] as MissionNode;
        const uIdx = nodeIndexMap.get(uNode.id) as number;
        const uCol = allColumns[assignedColByNode[uIdx] as number] as Column;
        const gd = graphDist[nodeIdx * nodeCount + uIdx] as number;
        const pm = Math.abs(slot.column.plotX - uCol.plotX) + Math.abs(slot.column.plotZ - uCol.plotZ);
        if (pm > gd) {
          conflict.add(uNode.id);
          rejected = true;
          break;
        }
        const uTier = assignedTierByNode[uIdx] as number;
        const owDown = oneWayMinDrop[nodeIdx * nodeCount + uIdx] as number;
        if (owDown > 0 && slot.tier - uTier < owDown) {
          conflict.add(uNode.id);
          rejected = true;
          break;
        }
        const owUp = oneWayMinDrop[uIdx * nodeCount + nodeIdx] as number;
        if (owUp > 0 && uTier - slot.tier < owUp) {
          conflict.add(uNode.id);
          rejected = true;
          break;
        }
      }
      if (rejected) continue;

      const candZone = cachedZone(ctx, node, slot, zoneCache);
      if (world !== undefined && world.activeApertureCount > 0) {
        const clearance = zoneClearanceConflict(candZone, node.id);
        if (clearance !== undefined) {
          for (const owner of clearance.owners) conflict.add(owner);
          if (clearance.conservative) includeAllAssigned();
          continue;
        }
      }

      const slotColIdx = slot.column.index;
      const floorY = candZone.floorY;
      const cz = colZones[slotColIdx] as Zone[];
      let hasLower = false;
      for (let i = 0; i < cz.length; i += 1) {
        if ((cz[i] as Zone).floorY < floorY) {
          hasLower = true;
          break;
        }
      }
      const slotMinY = hasLower ? floorY - 1 : 0;
      const slotMaxY = Math.min(dimsY, floorY + headroom);
      const yBase = slotColIdx * dimsY;
      const colMinKey = yBase + slotMinY;
      const colMaxKey = yBase + slotMaxY;
      candZone.support = hasLower ? 'overhang' : 'ground';
      candZone.aabb.min.y = slotMinY;

      rejected = false;
      for (const connection of connections.values()) {
        if (!overlapsBox(connection.aabb, candZone, headroom)) continue;
        const info = getNonPortColInfo(connection, colAtXZ, dimsX, dimsY, dimsZ, nonPortColCache);
        if (colCount <= 32 && (info.colMask & (1 << slotColIdx)) === 0) continue;
        const colY = info.colY;
        for (let ci = 0; ci < colY.length; ci += 1) {
          const k = colY[ci] as number;
          if (k >= colMinKey && k < colMaxKey) {
            if (!addLaterAssignment(conflict, connection.placement.edge.id)) includeAllAssigned();
            rejected = true;
            break;
          }
        }
        if (rejected) break;
      }

      if (!rejected) {
        assignment.set(node.id, slot);
        placementCache.extraZone = candZone;
        if (cz.length === 0) {
          for (let k = colMinKey; k < colMaxKey; k += 1) colYOpp[k] = 1;
        } else if (hasLower) {
          for (let k = colMinKey; k < colMaxKey; k += 1) {
            savedColY[k - yBase] = colYOpp[k] as number;
            colYOpp[k] = 1;
          }
        } else {
          for (let y = 0; y < dimsY; y += 1) savedColY[y] = colYOpp[yBase + y] as number;
          for (let y = 0; y < dimsY; y += 1) {
            let coveredY = y < slotMaxY ? 1 : 0;
            if (coveredY === 0) {
              for (let i = 0; i < cz.length; i += 1) {
                const z = cz[i] as Zone;
                if (y >= z.floorY - 1 && y < z.floorY + headroom) {
                  coveredY = 1;
                  break;
                }
              }
            }
            colYOpp[yBase + y] = coveredY;
          }
        }

        for (let ei = 0; ei < incEdges.length; ei += 1) {
          const edge = incEdges[ei] as MissionEdge;
          const otherId = edge.from === node.id ? edge.to : edge.from;
          if (!assignment.has(otherId)) continue;
          reusablePlacementConflict.edgeIds.clear();
          reusablePlacementConflict.zoneIds.clear();
          reusablePlacementConflict.conservative = false;
          clearanceNodeId = node.id;
          const plans = placementsForEdge(
            ctx, edge, assignment, connections, undefined, rng, placementCache, occupiedArr,
            undefined, undefined, reusablePlacementConflict, usedPortsArr, undefined,
            boundClearanceCheck, true,
          );
          if (plans.length === 0) {
            for (const zoneId of reusablePlacementConflict.zoneIds) conflict.add(zoneId);
            for (const edgeId of reusablePlacementConflict.edgeIds) {
              if (!addLaterAssignment(conflict, edgeId)) includeAllAssigned();
            }
            if (reusablePlacementConflict.conservative ||
              (reusablePlacementConflict.edgeIds.size === 0 && reusablePlacementConflict.zoneIds.size === 0)) includeAllAssigned();
            rejected = true;
            break;
          }
        }

        if (cz.length === 0) {
          for (let k = colMinKey; k < colMaxKey; k += 1) colYOpp[k] = 0;
        } else if (hasLower) {
          for (let k = colMinKey; k < colMaxKey; k += 1) colYOpp[k] = savedColY[k - yBase] as number;
        } else {
          for (let y = 0; y < dimsY; y += 1) colYOpp[yBase + y] = savedColY[y] as number;
        }
        placementCache.extraZone = undefined;
        assignment.delete(node.id);
      }
      if (!rejected) domain.push(slot);
      if (stopAfter !== undefined && domain.length > stopAfter) {
        complete = false;
        break;
      }
    }
    if (domain.length === 0 && conflict.size === 0) includeAllAssigned();
    return { slots: domain, complete, conflict, conservative };
  };

  const recordCompleteEmpty = (
    rejections: EmbedRejectionCounts | undefined,
    conservativeFlag: boolean,
  ): void => {
    if (!trackRejections) return;
    searchReport.completeCandidatesEmpty += 1;
    searchReport.conflictSets += 1;
    if (conservativeFlag) searchReport.conservativeConflictSets += 1;
    if (rejections === undefined) return;
    searchReport.rejections.isolation += rejections.isolation;
    searchReport.rejections.occupied += rejections.occupied;
    searchReport.rejections.noTemplate += rejections.noTemplate;
  };

  const hasAssignedNeighbour = (nodeIdx: number): boolean => {
    const incEdges = incidentByNodeIdx[nodeIdx] as MissionEdge[];
    for (let i = 0; i < incEdges.length; i += 1) {
      const edge = incEdges[i] as MissionEdge;
      const fi = edgeFromIdx[edgeIndexMap.get(edge.id) as number] as number;
      const otherIdx = fi === nodeIdx ? (edgeToIdx[edgeIndexMap.get(edge.id) as number] as number) : fi;
      if ((assignedColByNode[otherIdx] as number) >= 0) return true;
    }
    return false;
  };

  const visit = (
    inherited?: ReadonlyMap<string, StructuralDomain>,
    latestAdded?: readonly PlacedConnection[],
  ): VisitResult => {
    const assignedConflict = (): Set<string> => new Set(assignment.keys());
    if (assignment.size === nodeCount) {
      ctx.zones = zoneList(ctx, assignment, zoneCache);
      ctx.connections = new Map(connections);
      const compatible = compatibleZoneGeometry(ctx, assignment, placementCache);
      if (!compatible && trackRejections) searchReport.rejections.occupied += 1;
      return compatible ? { solved: true } : { solved: false, conflict: assignedConflict(), hitBudget: false };
    }
    if (visits >= waveLimit) return { solved: false, conflict: assignedConflict(), hitBudget: true };
    visits += 1;

    if (assignment.size > 0 && colCount <= 32) {
      for (let wi = 0; wi < nodeCount; wi += 1) {
        if ((assignedColByNode[wi] as number) >= 0) continue;
        let mask = freeColsMask;
        let dHit = -1;
        for (let d = 0; d < assignedOrder.length; d += 1) {
          const uNode = assignedOrder[d] as MissionNode;
          const uIdx = nodeIndexMap.get(uNode.id) as number;
          const uCol = assignedColByNode[uIdx] as number;
          const gd = graphDist[uIdx * nodeCount + wi] as number;
          mask &= distReachMask[uCol * distStride + gd] as number;
          if (mask === 0) {
            dHit = d;
            break;
          }
        }
        if (mask === 0) {
          const rcConflict = new Set<string>();
          const limit = dHit >= 0 ? dHit : assignedOrder.length - 1;
          for (let k = 0; k <= limit; k += 1) {
            rcConflict.add((assignedOrder[k] as MissionNode).id);
          }
          if (freeColsMask !== allColsMask) {
            let reachNoFree = allColsMask;
            for (let k = 0; k <= limit; k += 1) {
              const kn = assignedOrder[k] as MissionNode;
              const ki = nodeIndexMap.get(kn.id) as number;
              reachNoFree &= distReachMask[(assignedColByNode[ki] as number) * distStride + (graphDist[ki * nodeCount + wi] as number)] as number;
            }
            for (let c = 0; c < colCount; c += 1) {
              if (((reachNoFree >>> c) & 1) !== 0 && ((freeColsMask >>> c) & 1) === 0) {
                for (const z of colZones[c] as Zone[]) rcConflict.add(z.id);
              }
            }
          }
          return { solved: false, conflict: rcConflict, hitBudget: false };
        }
      }
    }

    const nextInherited = new Map<string, StructuralDomain>();
    let chosen: MissionNode | undefined;
    let chosenIdx = -1;
    let chosenDomain: StructuralDomain | undefined;
    let candidateSlots: readonly EmbedSlot[];

    if (assignment.size === 0) {
      chosen = ctx.mission.nodes.find((node) => node.role === 'entrance') ?? ctx.mission.nodes[0];
      if (chosen === undefined) return { solved: false, conflict: new Set(), hitBudget: false };
      chosenIdx = nodeIndexMap.get(chosen.id) as number;
      candidateSlots = inherited?.get(chosen.id)?.slots ?? (allowedSlotsByNode[chosenIdx] as EmbedSlot[]);
    } else {
      let bestDepth = Number.POSITIVE_INFINITY;
      let latestInfo: {
        id: string;
        slot: EmbedSlot;
        volume: PlacedConnection['aabb'];
        connections: readonly PlacedConnection[];
      } | undefined;
      if (inherited !== undefined) {
        const latestNode = assignedOrder[assignedOrder.length - 1];
        const latestSlot = latestNode === undefined ? undefined : assignment.get(latestNode.id);
        if (latestNode !== undefined && latestSlot !== undefined) {
          latestInfo = {
            id: latestNode.id,
            slot: latestSlot,
            volume: slotVolume(latestSlot),
            connections: latestAdded ?? [],
          };
        }
      }
      for (let ni = 0; ni < nodeCount; ni += 1) {
        const node = ctx.mission.nodes[ni] as MissionNode;
        if ((assignedColByNode[ni] as number) >= 0 || !hasAssignedNeighbour(ni)) continue;
        const stopAfter = chosenDomain === undefined ? undefined : chosenDomain.slots.length;
        const inheritedDomain = inherited?.get(node.id);
        const domain = structuralDomainFor(
          node,
          inheritedDomain,
          stopAfter,
          inheritedDomain !== undefined ? latestInfo : undefined,
        );
        if (domain.complete) nextInherited.set(node.id, domain);
        if (domain.slots.length === 0) {
          if (trackRejections) {
            searchReport.frontierDomainEmpty += 1;
            searchReport.conflictSets += 1;
            if (domain.conservative) searchReport.conservativeConflictSets += 1;
          }
          return { solved: false, conflict: domain.conflict, hitBudget: false };
        }
        const depth = depths.get(node.id) ?? nodeCount;
        if (chosenDomain === undefined || domain.slots.length < chosenDomain.slots.length ||
          (domain.slots.length === chosenDomain.slots.length &&
            (depth < bestDepth || (depth === bestDepth && node.id.localeCompare((chosen as MissionNode).id) < 0)))) {
          chosen = node;
          chosenIdx = ni;
          chosenDomain = domain;
          bestDepth = depth;
        }
      }
      if (chosen === undefined || chosenDomain === undefined) {
        return { solved: false, conflict: assignedConflict(), hitBudget: false };
      }
      candidateSlots = chosenDomain.slots;
    }

    const incEdges = incidentByNodeIdx[chosenIdx] as MissionEdge[];
    const assignedNeighbourEdges: MissionEdge[] = [];
    for (let i = 0; i < incEdges.length; i += 1) {
      const edge = incEdges[i] as MissionEdge;
      const eIdx = edgeIndexMap.get(edge.id) as number;
      const fi = edgeFromIdx[eIdx] as number;
      const otherIdx = fi === chosenIdx ? (edgeToIdx[eIdx] as number) : fi;
      if ((assignedColByNode[otherIdx] as number) >= 0) assignedNeighbourEdges.push(edge);
    }

    const rejections = trackRejections ? emptyRejectionCounts() : undefined;
    const conflict = new Set(chosenDomain?.conflict ?? []);
    let conservative = chosenDomain?.conservative ?? false;
    let triedAny = false;

    const includeAllAssigned = (target: Set<string>): void => {
      for (const id of assignment.keys()) target.add(id);
    };
    const includeIsolationConflict = (target: Set<string>): boolean => {
      if (world === undefined) return false;
      const exact = coarseViolationConflict(world, edgeById, assignedDepths, chosen.id);
      if (exact !== undefined) {
        for (const id of exact) target.add(id);
        return false;
      }
      includeAllAssigned(target);
      return true;
    };

    const sortedSlots = new Array<{ slot: EmbedSlot; score: number; tie: number; order: number }>(candidateSlots.length);
    for (let si = 0; si < candidateSlots.length; si += 1) {
      const slot = candidateSlots[si] as EmbedSlot;
      const extraRising = countExtraRising(chosenIdx, slot, assignedNeighbourEdges);
      const tie = hashIntsToUnit(seedHash, waveIndex, assignmentHash, chosenIdx, slot.index);
      const waveJitter = backjump && nodeCount >= 8 && waveIndex >= 1
        ? (tie - 0.5) * (waveIndex >= 2 ? 2.0 : 1.0)
        : 0;
      sortedSlots[si] = {
        slot,
        score: scoreSlot(chosenIdx, slot, extraRising) + waveJitter,
        tie,
        order: (slot.column.plotZ * plotSpanX + slot.column.plotX) * tierCount + slot.tier,
      };
    }
    sortedSlots.sort((left, right) => right.score - left.score || left.tie - right.tie || left.order - right.order);

    let slotConservative = false;
    const mergeSlotConflict = (): void => {
      if (reusableSlotConflict.size === 0) {
        includeAllAssigned(reusableSlotConflict);
        slotConservative = true;
      }
      for (const id of reusableSlotConflict) conflict.add(id);
      conservative ||= slotConservative;
    };

    for (let si = 0; si < sortedSlots.length; si += 1) {
      const slot = (sortedSlots[si] as { slot: EmbedSlot }).slot;
      const slotConflict = reusableSlotConflict;
      slotConflict.clear();
      slotConservative = false;

      const colBase = slot.column.index * tierCount;
      const loTier = Math.max(0, slot.tier - tierWindow);
      const hiTier = Math.min(tierCount - 1, slot.tier + tierWindow);
      let occupied = false;
      for (let t = loTier; t <= hiTier; t += 1) {
        if ((colTiers[colBase + t] as number) !== 0) {
          occupied = true;
          break;
        }
      }
      if (occupied) {
        if (rejections !== undefined) rejections.occupied += 1;
        for (const z of colZones[slot.column.index] as Zone[]) {
          if (Math.abs(z.tier - slot.tier) <= tierWindow) slotConflict.add(z.id);
        }
        mergeSlotConflict();
        continue;
      }

      for (let ei = 0; ei < assignedNeighbourEdges.length; ei += 1) {
        const edge = assignedNeighbourEdges[ei] as MissionEdge;
        const edgeIdx = edgeIndexMap.get(edge.id) as number;
        const otherId = edge.from === chosen.id ? edge.to : edge.from;
        const other = assignment.get(otherId) as EmbedSlot;
        const relIdx = sameColumn(slot, other) ? 0 : adjacent(slot, other) ? 1 : -1;
        const fromTier = edge.from === chosen.id ? slot.tier : other.tier;
        const toTier = edge.to === chosen.id ? slot.tier : other.tier;
        const dt = Math.abs(slot.tier - other.tier);
        if (relIdx < 0 || (edgeKindBits[edgeIdx] === 4 && fromTier <= toTier) ||
          (((appliesMask[relIdx * tierCount + dt] as number) & (edgeKindBits[edgeIdx] as number)) === 0)) {
          slotConflict.add(otherId);
          occupied = true;
          break;
        }
      }
      if (occupied) {
        if (rejections !== undefined) rejections.noTemplate += 1;
        mergeSlotConflict();
        continue;
      }

      for (let d = 0; d < assignedOrder.length; d += 1) {
        const uNode = assignedOrder[d] as MissionNode;
        const uIdx = nodeIndexMap.get(uNode.id) as number;
        const uCol = allColumns[assignedColByNode[uIdx] as number] as Column;
        const gd = graphDist[chosenIdx * nodeCount + uIdx] as number;
        const pm = Math.abs(slot.column.plotX - uCol.plotX) + Math.abs(slot.column.plotZ - uCol.plotZ);
        if (pm > gd) {
          slotConflict.add(uNode.id);
          occupied = true;
          break;
        }
        const uTier = assignedTierByNode[uIdx] as number;
        const owDown = oneWayMinDrop[chosenIdx * nodeCount + uIdx] as number;
        if (owDown > 0 && slot.tier - uTier < owDown) {
          slotConflict.add(uNode.id);
          occupied = true;
          break;
        }
        const owUp = oneWayMinDrop[uIdx * nodeCount + chosenIdx] as number;
        if (owUp > 0 && uTier - slot.tier < owUp) {
          slotConflict.add(uNode.id);
          occupied = true;
          break;
        }
      }
      if (occupied) {
        if (rejections !== undefined) rejections.noTemplate += 1;
        mergeSlotConflict();
        continue;
      }

      if (world !== undefined && world.activeApertureCount > 0) {
        const zoneConflict = zoneClearanceConflict(cachedZone(ctx, chosen, slot, zoneCache), chosen.id);
        if (zoneConflict !== undefined) {
          if (rejections !== undefined) rejections.isolation += 1;
          for (const owner of zoneConflict.owners) slotConflict.add(owner);
          slotConservative ||= zoneConflict.conservative;
          mergeSlotConflict();
          continue;
        }
      }

      const zone = assignZone(chosen, chosenIdx, slot);
      const zoneCheckpoint = world?.begin();
      if (world !== undefined) {
        addCoarseZone(world, ctx, zone, choiceFor(zone));
        if (!world.allLocksIsolated()) {
          if (rejections !== undefined) rejections.isolation += 1;
          slotConservative = includeIsolationConflict(slotConflict) || slotConservative;
          world.rollback(zoneCheckpoint as CoarseCheckpoint);
          unassignZone(chosen, chosenIdx, slot);
          mergeSlotConflict();
          continue;
        }
      }

      const added: PlacedConnection[] = [];
      let combineOk = true;
      if (assignedNeighbourEdges.length > 0) {
        const combine = (index: number): boolean => {
          if (index === assignedNeighbourEdges.length) return true;
          const edge = assignedNeighbourEdges[index] as MissionEdge;
          const edgeIdx = edgeIndexMap.get(edge.id) as number;
          reusablePlacementConflict.edgeIds.clear();
          reusablePlacementConflict.zoneIds.clear();
          reusablePlacementConflict.conservative = false;
          let anyTried = false;
          curChosenIdx = chosenIdx;
          curSlotIdx = slot.index;
          curEdgeIdx = edgeIdx;
          clearanceNodeId = chosen!.id;

          const plans = placementsForEdge(
            ctx, edge, assignment, connections, undefined, rng, placementCache, occupiedArr,
            undefined, rejections, reusablePlacementConflict, usedPortsArr, localPortsArr,
            boundClearanceCheck, false,
            hoistedRankSpecs,
            (plan) => {
              anyTried = true;
              const planCheckpoint = world?.begin();
              added.push(plan);
              addOccupied(plan);
              connections.set(edge.id, plan);
              const fpCode = portIntCode(nodeIndexMap.get(plan.placement.fromPort.zoneId) as number, plan.placement.fromPort);
              const tpCode = portIntCode(nodeIndexMap.get(plan.placement.toPort.zoneId) as number, plan.placement.toPort);
              localPortsArr[fpCode] = 1;
              localPortsArr[tpCode] = 1;
              localPortOwnerEdgeIdx[fpCode] = edgeIdx;
              localPortOwnerEdgeIdx[tpCode] = edgeIdx;
              let isolated = true;
              if (world !== undefined) {
                addCoarseConnection(world, plan, plan.covered, enclosedZoneIds, coarseConnections, true);
                isolated = world.allLocksIsolated();
                if (!isolated) {
                  if (rejections !== undefined) rejections.isolation += 1;
                  slotConservative = includeIsolationConflict(slotConflict) || slotConservative;
                }
              }
              if (isolated && combine(index + 1)) return true;
              localPortsArr[fpCode] = 0;
              localPortsArr[tpCode] = 0;
              localPortOwnerEdgeIdx[fpCode] = -1;
              localPortOwnerEdgeIdx[tpCode] = -1;
              connections.delete(edge.id);
              removeOccupied(plan);
              added.pop();
              if (world !== undefined && planCheckpoint !== undefined) world.rollback(planCheckpoint);
              return false;
            },
          );

          if (plans.length === 0) {
            if (!anyTried) {
              for (const zoneId of reusablePlacementConflict.zoneIds) {
                if (zoneId !== chosen!.id) slotConflict.add(zoneId);
              }
              for (const conflictEdgeId of reusablePlacementConflict.edgeIds) {
                if (!addLaterAssignment(slotConflict, conflictEdgeId)) {
                  includeAllAssigned(slotConflict);
                  slotConservative = true;
                }
              }
              if (reusablePlacementConflict.conservative ||
                (reusablePlacementConflict.edgeIds.size === 0 && reusablePlacementConflict.zoneIds.size === 0)) {
                includeAllAssigned(slotConflict);
                slotConservative = true;
              }
            }
            return false;
          }
          return true;
        };

        combineOk = combine(0);
      }

      if (!combineOk) {
        if (world !== undefined && zoneCheckpoint !== undefined) world.rollback(zoneCheckpoint);
        unassignZone(chosen, chosenIdx, slot);
        mergeSlotConflict();
        continue;
      }

      // Commit chosen slot & connections in place and recurse immediately
      triedAny = true;
      const colIdx = slot.column.index;
      assignedDepths.set(chosen.id, assignment.size);
      assignedOrder.push(chosen);
      assignedTierByNode[chosenIdx] = slot.tier;
      assignedColByNode[chosenIdx] = colIdx;
      const prevColCount = colCounts[colIdx] as number;
      if (prevColCount === 0) totalColumnsUsed += 1;
      totalStackedPairs += prevColCount;
      colCounts[colIdx] = prevColCount + 1;
      const tierCell = colIdx * tierCount + slot.tier;
      colTiers[tierCell] = (colTiers[tierCell] as number) + 1;
      updateColFreeBit(colIdx);

      const extraRising = countExtraRising(chosenIdx, slot, assignedNeighbourEdges);
      totalRisingEdges += extraRising;

      for (let ai = 0; ai < added.length; ai += 1) {
        const connection = added[ai] as PlacedConnection;
        const eidIdx = edgeIndexMap.get(connection.placement.edge.id) as number;
        activeEdgeIds[eidIdx] = 1;
        const fpCode = portIntCode(nodeIndexMap.get(connection.placement.fromPort.zoneId) as number, connection.placement.fromPort);
        const tpCode = portIntCode(nodeIndexMap.get(connection.placement.toPort.zoneId) as number, connection.placement.toPort);
        localPortsArr[fpCode] = 0;
        localPortsArr[tpCode] = 0;
        localPortOwnerEdgeIdx[fpCode] = -1;
        localPortOwnerEdgeIdx[tpCode] = -1;
        usedPortsArr[fpCode] = 1;
        usedPortsArr[tpCode] = 1;
        portOwnerEdgeIdx[fpCode] = eidIdx;
        portOwnerEdgeIdx[tpCode] = eidIdx;
      }

      const depth = assignedDepths.get(chosen.id) ?? assignment.size;
      const result = visit(nextInherited, added);
      if (result.solved) return result;

      // Undo committed slot & connections
      if (world !== undefined && zoneCheckpoint !== undefined) world.rollback(zoneCheckpoint);
      unassignZone(chosen, chosenIdx, slot);
      assignedDepths.delete(chosen.id);
      assignedOrder.pop();
      assignedTierByNode[chosenIdx] = -1;
      assignedColByNode[chosenIdx] = -1;
      const nextColCount = (colCounts[colIdx] as number) - 1;
      colCounts[colIdx] = nextColCount;
      totalStackedPairs -= nextColCount;
      if (nextColCount === 0) totalColumnsUsed -= 1;
      colTiers[tierCell] = (colTiers[tierCell] as number) - 1;
      updateColFreeBit(colIdx);
      totalRisingEdges -= extraRising;

      for (let ai = 0; ai < added.length; ai += 1) {
        const connection = added[ai] as PlacedConnection;
        const eid = connection.placement.edge.id;
        connections.delete(eid);
        activeEdgeIds[edgeIndexMap.get(eid) as number] = 0;
        const fpCode = portIntCode(nodeIndexMap.get(connection.placement.fromPort.zoneId) as number, connection.placement.fromPort);
        const tpCode = portIntCode(nodeIndexMap.get(connection.placement.toPort.zoneId) as number, connection.placement.toPort);
        usedPortsArr[fpCode] = 0;
        usedPortsArr[tpCode] = 0;
        portOwnerEdgeIdx[fpCode] = -1;
        portOwnerEdgeIdx[tpCode] = -1;
        removeOccupied(connection);
      }

      if (result.hitBudget) return result;
      if (backjump && !result.conflict.has(chosen.id)) {
        let targetDepth = 0;
        for (const id of result.conflict) targetDepth = Math.max(targetDepth, assignedDepths.get(id) ?? 0);
        searchReport.backjumps += 1;
        searchReport.backjumpLevels += Math.max(1, depth - targetDepth);
        return result;
      }
      for (const id of result.conflict) {
        if (id !== chosen.id) conflict.add(id);
      }
      if (visits >= waveLimit) return { solved: false, conflict: assignedConflict(), hitBudget: true };
    }

    if (!triedAny) recordCompleteEmpty(rejections, conservative);
    return { solved: false, conflict: conflict.size === 0 ? assignedConflict() : conflict, hitBudget: false };
  };

  const budgets: readonly number[] = backjump && nodeCount >= 8 ? WAVE_BUDGETS : [EMBED_NODE_BUDGET];
  let solvedResult: VisitResult = { solved: false, conflict: new Set(), hitBudget: false };
  let cumulativeLimit = 0;
  for (waveIndex = 0; waveIndex < budgets.length; waveIndex += 1) {
    cumulativeLimit = Math.min(EMBED_NODE_BUDGET, cumulativeLimit + (budgets[waveIndex] as number));
    waveLimit = cumulativeLimit;
    solvedResult = visit();
    if (solvedResult.solved || !solvedResult.hitBudget) break;
    if (world !== undefined && rootWorldCheckpoint !== undefined) {
      world.rollback(rootWorldCheckpoint);
    }
  }

  ctx.embedVisits = visits;
  searchReport.visits = visits;
  ctx.hooks?.onEmbedSearch?.(searchReport);
  return solvedResult.solved;
}

export function embedMission(ctx: GenContext, rng: Rng, backjump = true): boolean {
  if (!searchEmbed(ctx, rng, backjump)) return false;
  ctx.placements.clear();
  let minX = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  const zoneById = new Map<string, Zone>();
  for (const zone of ctx.zones) {
    if (zone.aabb.min.x < minX) minX = zone.aabb.min.x;
    if (zone.aabb.min.z < minZ) minZ = zone.aabb.min.z;
    zoneById.set(zone.id, zone);
  }
  for (const zone of ctx.zones) {
    ctx.placements.set(zone.id, {
      zoneId: zone.id,
      plotX: (zone.aabb.min.x - minX) / PLOT_STRIDE,
      plotZ: (zone.aabb.min.z - minZ) / PLOT_STRIDE,
    });
  }
  for (const node of ctx.mission.nodes) node.tier = zoneById.get(node.id)?.tier ?? 0;
  ctx.connectors = [];
  ctx.locks = [];
  return true;
}

export function shortcutPlacements(ctx: GenContext, edge: MissionEdge, rng: Rng): PlacedConnection[] {
  const availableColumns = columns(ctx);
  const assignment = new Map<string, EmbedSlot>();
  for (const zone of ctx.zones) {
    const column = availableColumns.find((candidate) => candidate.minX === zone.aabb.min.x && candidate.minZ === zone.aabb.min.z);
    if (column !== undefined) assignment.set(zone.id, { column, tier: zone.tier, index: 0 });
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
