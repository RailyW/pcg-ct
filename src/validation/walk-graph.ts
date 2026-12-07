import { DEFAULT_UNITS, VOXEL_KIND_INDEX, shortcutDoorCells } from '../core';
import type { Connector, Diagnostic, GridDimensions, GridPoint } from '../core';
import { headroomLayers, reach } from './physics';
import { solveMissionStages } from './progression';
import type { DoorOwner, LockBreach, TraversalGraph, ValidationScene, WalkEdge, WalkNode } from './types';

const KIND_EMPTY = VOXEL_KIND_INDEX.empty;
const KIND_LADDER = VOXEL_KIND_INDEX.ladder;
const KIND_SHAFT = VOXEL_KIND_INDEX.shaft;
const KIND_DOOR = VOXEL_KIND_INDEX.door;
const KIND_WALL = VOXEL_KIND_INDEX.wall;
const EMPTY_NUMS: number[] = [];

export function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

function insideGrid(scene: ValidationScene, point: GridPoint): boolean {
  return point.x >= 0 && point.y >= 0 && point.z >= 0 &&
    point.x < scene.dims.x && point.y < scene.dims.y && point.z < scene.dims.z;
}

function addUniqueNum(lists: number[][], nodeIdx: number, value: number): void {
  const existing = lists[nodeIdx] as number[];
  if (existing.length === 0) {
    lists[nodeIdx] = [value];
  } else if (!existing.includes(value)) {
    existing.push(value);
  }
}

export function jumpTrajectoryHeight(source: GridPoint, target: GridPoint, t: number, jumpLayers: number): number {
  return source.y + (target.y - source.y) * t + 4 * jumpLayers * t * (1 - t);
}

export interface SupercoverColumn {
  x: number;
  z: number;
  /** Position on the source-to-target center line, used for jump clearance. */
  t: number;
}

/** One shared supercover sampling rule for jump clearance and drop corridors. */
export function supercoverColumns(
  source: GridPoint,
  target: GridPoint,
  includeTarget = true,
): SupercoverColumn[] {
  const steps = Math.max(4, (Math.abs(target.x - source.x) + Math.abs(target.z - source.z)) * 4);
  const columns: SupercoverColumn[] = [];
  let previous = { x: source.x, z: source.z };
  const last = includeTarget ? steps : steps - 1;
  for (let index = 1; index <= last; index += 1) {
    const t = index / steps;
    const x = Math.round(source.x + (target.x - source.x) * t);
    const z = Math.round(source.z + (target.z - source.z) * t);
    columns.push({ x, z, t });
    if (x !== previous.x && z !== previous.z) {
      columns.push({ x: previous.x, z, t }, { x, z: previous.z, t });
    }
    previous = { x, z };
  }
  return columns;
}

interface JumpClearance {
  /** 1 where the cell plus the headroom above it is not clear. */
  blocked: Uint8Array;
  dims: Readonly<GridDimensions>;
  headroom: number;
}

function buildJumpClearance(scene: ValidationScene): JumpClearance {
  const { x: sizeX, y: sizeY, z: sizeZ } = scene.dims;
  const headroom = headroomLayers(scene.agent);
  const cells = scene.grid.rawCells();
  const strideZ = sizeX * sizeY;
  const blocked = new Uint8Array(cells.length);
  for (let z = 0; z < sizeZ; z += 1) {
    const zBase = z * strideZ;
    for (let x = 0; x < sizeX; x += 1) {
      const xzBase = x + zBase;
      for (let y = 0; y < sizeY; y += 1) {
        if (y + headroom > sizeY) {
          blocked[xzBase + y * sizeX] = 1;
          continue;
        }
        const base = xzBase + y * sizeX;
        for (let offset = 0; offset < headroom; offset += 1) {
          const kind = cells[base + offset * sizeX] as number;
          // empty, ladder and shaft are the only cells a body can occupy.
          if (kind !== KIND_EMPTY && kind !== KIND_LADDER && kind !== KIND_SHAFT) {
            blocked[base] = 1;
            break;
          }
        }
      }
    }
  }
  return { blocked, dims: scene.dims, headroom };
}

function relaxedJumpClearCoords(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  headroom: number,
  jumpLayers: number,
  blocked: Uint8Array,
  dimsX: number,
  dimsY: number,
  dimsZ: number,
): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dz = z1 - z0;
  const steps = Math.max(4, (Math.abs(dx) + Math.abs(dz)) * 4);
  let prevX = x0;
  let prevZ = z0;
  const maxAllowedY = dimsY - headroom;
  const strideZ = dimsX * dimsY;
  const fourJ = 4 * jumpLayers;
  for (let index = 1; index < steps; index += 1) {
    const t = index / steps;
    const x = Math.round(x0 + dx * t);
    const z = Math.round(z0 + dz * t);
    const y = Math.floor(y0 + dy * t + fourJ * t * (1 - t));
    if (y < 0 || y > maxAllowedY || x < 0 || z < 0 || x >= dimsX || z >= dimsZ) return false;
    const yOff = y * dimsX;
    if (blocked[x + yOff + z * strideZ] !== 0) return false;
    if (x !== prevX && z !== prevZ) {
      if (prevX < 0 || prevZ < 0 || prevX >= dimsX || prevZ >= dimsZ) return false;
      if (blocked[prevX + yOff + z * strideZ] !== 0) return false;
      if (blocked[x + yOff + prevZ * strideZ] !== 0) return false;
    }
    prevX = x;
    prevZ = z;
  }
  return true;
}

interface RawGraph {
  dims: Readonly<GridDimensions>;
  nodeCount: number;
  nodeX: Int32Array;
  nodeY: Int32Array;
  nodeZ: Int32Array;
  nodeCoord: Int32Array;
  nodeZoneIdx: Int32Array;
  nodeHasDoors: Uint8Array;
  nodeHasVertical: Uint8Array;
  nodeOpenLocks: number[][];
  nodeClosedLocks: number[][];
  nodeOpenShortcuts: number[][];
  nodeClosedShortcuts: number[][];
  nodeConnectorIdxs: number[][];
  nodeIdxByCell: Int32Array;
  edgeHead: Int32Array;
  edgeFrom: Int32Array;
  edgeTo: Int32Array;
  edgeNext: Int32Array;
  edgeKind: Uint8Array;
  edgeConnectorIdx: Int32Array;
  edgeCount: number;
  entranceIdx: number;
  lockIds: string[];
  shortcutIds: string[];
  diagnostics: Diagnostic[];
}

const DIR_DX = [1, -1, 0, 0];
const DIR_DZ = [0, 0, 1, -1];

function buildRawGraph(scene: ValidationScene, relaxed: boolean): RawGraph {
  const { x: dimsX, y: dimsY, z: dimsZ } = scene.dims;
  const strideZ = dimsX * dimsY;
  const totalCells = dimsX * dimsY * dimsZ;
  const cells = scene.grid.rawCells();
  const headroom = headroomLayers(scene.agent);
  const stepLayers = Math.ceil(scene.agent.stepHeight / DEFAULT_UNITS.layerHeight);
  const diagnostics: Diagnostic[] = [];

  const zoneIdxByCell = new Int32Array(totalCells).fill(-1);
  const zoneIndexById = new Map<string, number>();
  for (let zi = 0; zi < scene.zones.length; zi += 1) {
    const zone = scene.zones[zi]!;
    zoneIndexById.set(zone.id, zi);
    const y = zone.floorY;
    if (y < 0 || y >= dimsY) continue;
    const minX = Math.max(0, zone.aabb.min.x);
    const maxX = Math.min(dimsX, zone.aabb.max.x);
    const minZ = Math.max(0, zone.aabb.min.z);
    const maxZ = Math.min(dimsZ, zone.aabb.max.z);
    const yOff = y * dimsX;
    for (let z = minZ; z < maxZ; z += 1) {
      const row = yOff + z * strideZ;
      for (let x = minX; x < maxX; x += 1) {
        if (zoneIdxByCell[row + x] === -1) zoneIdxByCell[row + x] = zi;
      }
    }
  }

  const inGridCoords = (x: number, y: number, z: number): boolean =>
    x >= 0 && y >= 0 && z >= 0 && x < dimsX && y < dimsY && z < dimsZ;

  const zoneIdxAtPoint = (point: GridPoint): number => {
    if (inGridCoords(point.x, point.y, point.z)) {
      return zoneIdxByCell[point.x + dimsX * (point.y + dimsY * point.z)] as number;
    }
    return scene.zones.findIndex((zone) => point.y === zone.floorY &&
      point.x >= zone.aabb.min.x && point.x < zone.aabb.max.x &&
      point.z >= zone.aabb.min.z && point.z < zone.aabb.max.z);
  };

  const lockIds: string[] = [];
  const lockIndexById = new Map<string, number>();
  for (const lock of scene.locks) {
    if (!lockIndexById.has(lock.id)) {
      lockIndexById.set(lock.id, lockIds.length);
      lockIds.push(lock.id);
    }
  }

  const connectorsByEdgeId = new Map<string, Connector[]>();
  const shortcutIds: string[] = [];
  const shortcutIndexById = new Map<string, number>();
  const connCount = scene.connectors.length;
  const connFromZoneIdx = new Int32Array(connCount);
  const connToZoneIdx = new Int32Array(connCount);
  const connIsVertical = new Uint8Array(connCount);
  const connHasEndpoints = new Uint8Array(connCount);
  const connLowerCellIdx = new Int32Array(connCount).fill(-1);
  const connUpperCellIdx = new Int32Array(connCount).fill(-1);
  const connMinY = new Int32Array(connCount);
  const connMaxY = new Int32Array(connCount);

  for (let ci = 0; ci < connCount; ci += 1) {
    const connector = scene.connectors[ci]!;
    const edgeParts = connectorsByEdgeId.get(connector.edgeId);
    if (edgeParts === undefined) connectorsByEdgeId.set(connector.edgeId, [connector]);
    else edgeParts.push(connector);
    if (connector.shortcut !== undefined && !shortcutIndexById.has(connector.id)) {
      shortcutIndexById.set(connector.id, shortcutIds.length);
      shortcutIds.push(connector.id);
    }
    connFromZoneIdx[ci] = zoneIndexById.get(connector.from) ?? -1;
    connToZoneIdx[ci] = zoneIndexById.get(connector.to) ?? -1;
    const isVert = connector.kind === 'ladder' || connector.kind === 'shaft' ? 1 : 0;
    connIsVertical[ci] = isVert;
    if (connector.cells.length > 0) {
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (let k = 0; k < connector.cells.length; k += 1) {
        const cy = connector.cells[k]!.y;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
      }
      connMinY[ci] = minY;
      connMaxY[ci] = maxY;
    }
    if (isVert === 1 && connector.endpoints !== undefined) {
      connHasEndpoints[ci] = 1;
      const lower = connector.endpoints.lower;
      const upper = connector.endpoints.upper;
      if (inGridCoords(lower.x, lower.y, lower.z)) {
        connLowerCellIdx[ci] = lower.x + dimsX * (lower.y + dimsY * lower.z);
      }
      if (inGridCoords(upper.x, upper.y, upper.z)) {
        connUpperCellIdx[ci] = upper.x + dimsX * (upper.y + dimsY * upper.z);
      }
    }
  }

  const doorsByCell = new Map<number, DoorOwner>();
  for (const lock of scene.locks) {
    for (const cell of lock.cells) {
      if (inGridCoords(cell.x, cell.y, cell.z)) {
        doorsByCell.set(cell.x + dimsX * (cell.y + dimsY * cell.z), { lockId: lock.id, connectorId: lock.connectorId });
      }
    }
  }
  for (const connector of scene.connectors) {
    if (connector.shortcut === undefined) continue;
    const parts = connectorsByEdgeId.get(connector.edgeId) ?? [];
    for (const cell of shortcutDoorCells(connector, scene.zones, stepLayers, parts)) {
      if (inGridCoords(cell.x, cell.y, cell.z)) {
        doorsByCell.set(cell.x + dimsX * (cell.y + dimsY * cell.z), { shortcutId: connector.id, connectorId: connector.id });
      }
    }
  }

  const connectorCellsByCell = new Map<number, number[]>();
  const addConnectorCell = (cellIdx: number, ci: number): void => {
    const owners = connectorCellsByCell.get(cellIdx);
    if (owners === undefined) connectorCellsByCell.set(cellIdx, [ci]);
    else owners.push(ci);
  };
  for (let ci = 0; ci < connCount; ci += 1) {
    const connector = scene.connectors[ci]!;
    const direct = connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop';
    for (const cell of connector.cells) {
      const ty = direct ? cell.y : cell.y + 1;
      if (inGridCoords(cell.x, ty, cell.z)) {
        addConnectorCell(cell.x + dimsX * (ty + dimsY * cell.z), ci);
      }
    }
    if (connIsVertical[ci] === 1 && connector.endpoints !== undefined) {
      for (const endpoint of [connector.endpoints.lower, connector.endpoints.upper]) {
        // Zone-internal endpoints are targets for the walker; the existing Zone
        // adjacency already owns their G_min edges.
        if (zoneIdxAtPoint(endpoint) >= 0) continue;
        if (inGridCoords(endpoint.x, endpoint.y, endpoint.z)) {
          addConnectorCell(endpoint.x + dimsX * (endpoint.y + dimsY * endpoint.z), ci);
        }
      }
    }
  }

  let nodeCap = Math.min(totalCells, Math.max(256, Math.ceil(totalCells / 4)));
  let nodeX = new Int32Array(nodeCap);
  let nodeY = new Int32Array(nodeCap);
  let nodeZ = new Int32Array(nodeCap);
  let nodeCoord = new Int32Array(nodeCap);
  let nodeZoneIdx = new Int32Array(nodeCap);
  let nodeHasDoors = new Uint8Array(nodeCap);
  let nodeHasVertical = new Uint8Array(nodeCap);
  const nodeOpenLocks: number[][] = [];
  const nodeClosedLocks: number[][] = [];
  const nodeOpenShortcuts: number[][] = [];
  const nodeClosedShortcuts: number[][] = [];
  const nodeConnectorIdxs: number[][] = [];
  const nodeIdxByCell = new Int32Array(totalCells).fill(-1);
  let nodeCount = 0;

  const ensureNodeCapacity = (needed: number): void => {
    if (needed <= nodeCap) return;
    let nextCap = nodeCap * 2;
    while (nextCap < needed) nextCap *= 2;
    const growI32 = (arr: Int32Array): Int32Array<ArrayBuffer> => {
      const next = new Int32Array(nextCap);
      next.set(arr);
      return next;
    };
    const growU8 = (arr: Uint8Array): Uint8Array<ArrayBuffer> => {
      const next = new Uint8Array(nextCap);
      next.set(arr);
      return next;
    };
    nodeX = growI32(nodeX);
    nodeY = growI32(nodeY);
    nodeZ = growI32(nodeZ);
    nodeCoord = growI32(nodeCoord);
    nodeZoneIdx = growI32(nodeZoneIdx);
    nodeHasDoors = growU8(nodeHasDoors);
    nodeHasVertical = growU8(nodeHasVertical);
    nodeCap = nextCap;
  };

  const applyDoorCondition = (u: number, owner: DoorOwner, open: boolean): void => {
    if (owner.lockId !== undefined) {
      let li = lockIndexById.get(owner.lockId);
      if (li === undefined) {
        li = lockIds.length;
        lockIndexById.set(owner.lockId, li);
        lockIds.push(owner.lockId);
      }
      addUniqueNum(open ? nodeOpenLocks : nodeClosedLocks, u, li);
      nodeHasDoors[u] = 1;
    }
    if (owner.shortcutId !== undefined) {
      let si = shortcutIndexById.get(owner.shortcutId);
      if (si === undefined) {
        si = shortcutIds.length;
        shortcutIndexById.set(owner.shortcutId, si);
        shortcutIds.push(owner.shortcutId);
      }
      addUniqueNum(open ? nodeOpenShortcuts : nodeClosedShortcuts, u, si);
      nodeHasDoors[u] = 1;
    }
  };

  const ensureNodeIdx = (x: number, y: number, z: number, cellIdx: number): number => {
    let u = nodeIdxByCell[cellIdx] as number;
    if (u < 0) {
      u = nodeCount;
      nodeCount += 1;
      ensureNodeCapacity(nodeCount);
      nodeIdxByCell[cellIdx] = u;
      nodeX[u] = x;
      nodeY[u] = y;
      nodeZ[u] = z;
      nodeCoord[u] = cellIdx;
      nodeZoneIdx[u] = zoneIdxByCell[cellIdx] as number;
      nodeOpenLocks.push(EMPTY_NUMS);
      nodeClosedLocks.push(EMPTY_NUMS);
      nodeOpenShortcuts.push(EMPTY_NUMS);
      nodeClosedShortcuts.push(EMPTY_NUMS);
      nodeConnectorIdxs.push(EMPTY_NUMS);
      const owner = doorsByCell.get(cellIdx);
      if (owner !== undefined) applyDoorCondition(u, owner, true);
    }
    const connList = connectorCellsByCell.get(cellIdx);
    if (connList !== undefined) {
      for (let k = 0; k < connList.length; k += 1) {
        const ci = connList[k] as number;
        addUniqueNum(nodeConnectorIdxs, u, ci);
        if (connIsVertical[ci] === 1) nodeHasVertical[u] = 1;
      }
    }
    return u;
  };

  for (let z = 0; z < dimsZ; z += 1) {
    const zBase = z * strideZ;
    for (let y = 0; y < dimsY - 1; y += 1) {
      if (y + 1 + headroom > dimsY) break;
      const supportRow = y * dimsX + zBase;
      const standingRow = supportRow + dimsX;
      for (let x = 0; x < dimsX; x += 1) {
        const supportIdx = supportRow + x;
        const supportKind = cells[supportIdx] as number;
        if (supportKind === KIND_EMPTY || supportKind === KIND_LADDER || supportKind === KIND_SHAFT ||
          (!relaxed && supportKind === KIND_WALL)) {
          continue;
        }
        const standingIdx = standingRow + x;
        let clear = true;
        for (let offset = 0; offset < headroom; offset += 1) {
          const headKind = cells[standingIdx + offset * dimsX] as number;
          if (headKind !== KIND_EMPTY && headKind !== KIND_LADDER && headKind !== KIND_SHAFT && headKind !== KIND_DOOR) {
            clear = false;
            break;
          }
        }
        if (!clear) continue;
        const u = ensureNodeIdx(x, y + 1, z, standingIdx);
        for (let offset = 0; offset < headroom; offset += 1) {
          const headOwner = doorsByCell.get(standingIdx + offset * dimsX);
          if (headOwner !== undefined) applyDoorCondition(u, headOwner, true);
        }
        const supportOwner = doorsByCell.get(supportIdx);
        if (supportOwner !== undefined) applyDoorCondition(u, supportOwner, false);
      }
    }
  }

  for (let ci = 0; ci < connCount; ci += 1) {
    const connector = scene.connectors[ci]!;
    if (connector.kind === 'ladder' || connector.kind === 'shaft') {
      for (const cell of connector.cells) {
        if (!insideGrid(scene, cell)) continue;
        const cellIdx = cell.x + dimsX * (cell.y + dimsY * cell.z);
        const kind = cells[cellIdx] as number;
        if (kind !== KIND_LADDER && kind !== KIND_SHAFT && kind !== KIND_DOOR) {
          diagnostics.push({ code: 'connector-missing-cell', severity: 'error', message: `Connector ${connector.id} lacks a vertical cell at ${cellKey(cell)}.` });
          continue;
        }
        ensureNodeIdx(cell.x, cell.y, cell.z, cellIdx);
      }
      if (connector.endpoints !== undefined) {
        for (const endpoint of [connector.endpoints.lower, connector.endpoints.upper]) {
          if (inGridCoords(endpoint.x, endpoint.y, endpoint.z)) {
            const cellIdx = endpoint.x + dimsX * (endpoint.y + dimsY * endpoint.z);
            if ((nodeIdxByCell[cellIdx] as number) >= 0) ensureNodeIdx(endpoint.x, endpoint.y, endpoint.z, cellIdx);
          }
        }
      }
    } else if (connector.kind === 'drop') {
      for (const cell of connector.cells) {
        if (inGridCoords(cell.x, cell.y, cell.z)) {
          const cellIdx = cell.x + dimsX * (cell.y + dimsY * cell.z);
          if ((nodeIdxByCell[cellIdx] as number) >= 0) ensureNodeIdx(cell.x, cell.y, cell.z, cellIdx);
        }
      }
    } else {
      const expectedKind = VOXEL_KIND_INDEX[connector.kind];
      for (const cell of connector.cells) {
        if (!insideGrid(scene, cell) || (cells[cell.x + dimsX * (cell.y + dimsY * cell.z)] as number) !== expectedKind) {
          diagnostics.push({ code: 'connector-missing-cell', severity: 'error', message: `Connector ${connector.id} lacks a ${connector.kind} walk support at ${cellKey(cell)}.` });
          continue;
        }
        if (cell.y + 1 < dimsY) {
          const standingIdx = cell.x + dimsX * (cell.y + 1 + dimsY * cell.z);
          if ((nodeIdxByCell[standingIdx] as number) >= 0) ensureNodeIdx(cell.x, cell.y + 1, cell.z, standingIdx);
        }
      }
    }
  }

  const canJoinIdx = (u: number, v: number): number => {
    const uConns = nodeConnectorIdxs[u]!;
    const vConns = nodeConnectorIdxs[v]!;
    for (let i = 0; i < uConns.length; i += 1) {
      const ci = uConns[i] as number;
      if (vConns.includes(ci)) return ci;
    }
    const vZone = nodeZoneIdx[v] as number;
    if (vZone >= 0) {
      for (let i = 0; i < uConns.length; i += 1) {
        const ci = uConns[i] as number;
        if (connFromZoneIdx[ci] === vZone || connToZoneIdx[ci] === vZone) return ci;
      }
    }
    const uZone = nodeZoneIdx[u] as number;
    if (uZone >= 0) {
      for (let i = 0; i < vConns.length; i += 1) {
        const ci = vConns[i] as number;
        if (connFromZoneIdx[ci] === uZone || connToZoneIdx[ci] === uZone) return ci;
      }
    }
    return -1;
  };

  const joinableIdx = (u: number, v: number, joinedCi: number): boolean => {
    if (joinedCi >= 0) return true;
    if (nodeConnectorIdxs[u]!.length > 0 || nodeConnectorIdxs[v]!.length > 0) return false;
    const zu = nodeZoneIdx[u] as number;
    const zv = nodeZoneIdx[v] as number;
    return zu < 0 || zv < 0 || zu === zv;
  };

  const verticalEndpointStepIdx = (u: number, v: number, joinedCi: number): boolean => {
    const uConns = nodeConnectorIdxs[u]!;
    const vConns = nodeConnectorIdxs[v]!;
    let ci = -1;
    for (let i = 0; i < uConns.length; i += 1) {
      const cand = uConns[i] as number;
      if (connIsVertical[cand] === 1 && vConns.includes(cand)) {
        ci = cand;
        break;
      }
    }
    if (ci < 0 && joinedCi >= 0 && connIsVertical[joinedCi] === 1) ci = joinedCi;
    if (ci < 0 || connHasEndpoints[ci] === 0) return false;
    const lowerCell = connLowerCellIdx[ci] as number;
    const upperCell = connUpperCellIdx[ci] as number;
    const epKind = (w: number): number => {
      if ((nodeZoneIdx[w] as number) >= 0) return 0;
      const coord = nodeCoord[w] as number;
      if (coord === lowerCell) return 1;
      if (coord === upperCell) return 2;
      return 0;
    };
    const uEp = epKind(u);
    const vEp = epKind(v);
    if ((uEp === 0) === (vEp === 0)) return false;
    const epNode = uEp === 0 ? v : u;
    const kind = uEp === 0 ? vEp : uEp;
    const other = uEp === 0 ? u : v;
    if ((nodeZoneIdx[other] as number) >= 0) {
      return (nodeY[other] as number) === (nodeY[epNode] as number) - 1;
    }
    const extreme = kind === 1 ? (connMinY[ci] as number) : (connMaxY[ci] as number);
    return (nodeY[other] as number) === extreme && nodeConnectorIdxs[other]!.includes(ci);
  };

  let edgeCap = Math.max(256, nodeCount * 6);
  let edgeFrom = new Int32Array(edgeCap);
  let edgeTo = new Int32Array(edgeCap);
  let edgeNext = new Int32Array(edgeCap);
  let edgeKind = new Uint8Array(edgeCap);
  let edgeConnectorIdx = new Int32Array(edgeCap);
  const edgeHead = new Int32Array(nodeCount).fill(-1);
  let edgeCount = 0;

  const pushDirectedEdge = (u: number, v: number, kind: number, connectorIdx: number): void => {
    if (edgeCount === edgeCap) {
      const nextCap = edgeCap * 2;
      const growI32 = (arr: Int32Array): Int32Array<ArrayBuffer> => {
        const next = new Int32Array(nextCap);
        next.set(arr);
        return next;
      };
      const growU8 = (arr: Uint8Array): Uint8Array<ArrayBuffer> => {
        const next = new Uint8Array(nextCap);
        next.set(arr);
        return next;
      };
      edgeFrom = growI32(edgeFrom);
      edgeTo = growI32(edgeTo);
      edgeNext = growI32(edgeNext);
      edgeKind = growU8(edgeKind);
      edgeConnectorIdx = growI32(edgeConnectorIdx);
      edgeCap = nextCap;
    }
    const e = edgeCount;
    edgeCount += 1;
    edgeFrom[e] = u;
    edgeTo[e] = v;
    edgeKind[e] = kind;
    edgeConnectorIdx[e] = connectorIdx;
    edgeNext[e] = edgeHead[u] as number;
    edgeHead[u] = e;
  };

  for (let u = 0; u < nodeCount; u += 1) {
    const ux = nodeX[u] as number;
    const uy = nodeY[u] as number;
    const uz = nodeZ[u] as number;
    const uHasVert = nodeHasVertical[u] === 1;
    for (let dir = 0; dir < 4; dir += 1) {
      const nx = ux + (DIR_DX[dir] as number);
      const nz = uz + (DIR_DZ[dir] as number);
      if (nx < 0 || nx >= dimsX || nz < 0 || nz >= dimsZ) continue;
      const nzOff = nx + nz * strideZ;
      for (let dy = -stepLayers; dy <= stepLayers; dy += 1) {
        const ny = uy + dy;
        if (ny < 0 || ny >= dimsY) continue;
        const v = nodeIdxByCell[nzOff + ny * dimsX] as number;
        if (v < 0 || u > v) continue;
        const joinedCi = canJoinIdx(u, v);
        if (!joinableIdx(u, v, joinedCi)) continue;
        const vHasVert = nodeHasVertical[v] === 1;
        if ((uHasVert || vHasVert) && dy !== 0 && !verticalEndpointStepIdx(u, v, joinedCi)) continue;
        const kind = uHasVert || vHasVert ? 1 : 0;
        pushDirectedEdge(u, v, kind, joinedCi);
        pushDirectedEdge(v, u, kind, joinedCi);
      }
    }
    if (uHasVert && uy + 1 < dimsY) {
      const v = nodeIdxByCell[(nodeCoord[u] as number) + dimsX] as number;
      if (v >= 0) {
        const uConns = nodeConnectorIdxs[u]!;
        const vConns = nodeConnectorIdxs[v]!;
        for (let k = 0; k < uConns.length; k += 1) {
          const ci = uConns[k] as number;
          if (connIsVertical[ci] === 1 && vConns.includes(ci)) {
            pushDirectedEdge(u, v, 1, ci);
            pushDirectedEdge(v, u, 1, ci);
          }
        }
      }
    }
  }

  for (let ci = 0; ci < connCount; ci += 1) {
    const connector = scene.connectors[ci]!;
    if (connector.kind !== 'drop') continue;
    const half = connector.cells.length / 2;
    for (let index = 0; index < half; index += 1) {
      const source = connector.cells[index] as GridPoint;
      const target = connector.cells[index + half] as GridPoint;
      if (!inGridCoords(source.x, source.y, source.z) || !inGridCoords(target.x, target.y, target.z)) continue;
      const u = nodeIdxByCell[source.x + dimsX * (source.y + dimsY * source.z)] as number;
      const v = nodeIdxByCell[target.x + dimsX * (target.y + dimsY * target.z)] as number;
      if (u >= 0 && v >= 0) pushDirectedEdge(u, v, 2, ci);
    }
  }

  let entranceIdx = -1;
  const entrance = scene.markers.find((marker) => marker.kind === 'entrance');
  if (entrance !== undefined && inGridCoords(entrance.position.x, entrance.position.y, entrance.position.z)) {
    entranceIdx = nodeIdxByCell[entrance.position.x + dimsX * (entrance.position.y + dimsY * entrance.position.z)] as number;
  }

  return {
    dims: scene.dims,
    nodeCount,
    nodeX,
    nodeY,
    nodeZ,
    nodeCoord,
    nodeZoneIdx,
    nodeHasDoors,
    nodeHasVertical,
    nodeOpenLocks,
    nodeClosedLocks,
    nodeOpenShortcuts,
    nodeClosedShortcuts,
    nodeConnectorIdxs,
    nodeIdxByCell,
    edgeHead,
    edgeFrom,
    edgeTo,
    edgeNext,
    edgeKind,
    edgeConnectorIdx,
    edgeCount,
    entranceIdx,
    lockIds,
    shortcutIds,
    diagnostics,
  };
}

const EDGE_KINDS: readonly WalkEdge['kind'][] = ['walk', 'climb', 'drop', 'jump'];

function buildColumnIndex(raw: RawGraph): { colStart: Int32Array; colNodes: Int32Array } {
  const dimsX = raw.dims.x;
  const numCols = dimsX * raw.dims.z;
  const colCounts = new Int32Array(numCols);
  for (let u = 0; u < raw.nodeCount; u += 1) {
    const col = (raw.nodeX[u] as number) + dimsX * (raw.nodeZ[u] as number);
    colCounts[col] = (colCounts[col] ?? 0) + 1;
  }
  const colStart = new Int32Array(numCols + 1);
  for (let c = 0; c < numCols; c += 1) {
    colStart[c + 1] = (colStart[c] as number) + (colCounts[c] as number);
  }
  const colNodes = new Int32Array(raw.nodeCount);
  colCounts.fill(0);
  for (let u = 0; u < raw.nodeCount; u += 1) {
    const col = (raw.nodeX[u] as number) + dimsX * (raw.nodeZ[u] as number);
    colNodes[(colStart[col] as number) + (colCounts[col] as number)] = u;
    colCounts[col] = (colCounts[col] ?? 0) + 1;
  }
  return { colStart, colNodes };
}

export function buildTraversalGraph(scene: ValidationScene, mode: 'strict' | 'relaxed'): TraversalGraph {
  const raw = buildRawGraph(scene, mode === 'relaxed');
  const nodes = new Map<string, WalkNode>();
  const edges = new Map<string, WalkEdge[]>();
  const zoneNodes = new Map<string, Set<string>>(scene.zones.map((zone) => [zone.id, new Set<string>()]));
  const connectorNodes = new Set<string>();
  const zones = new Map(scene.zones.map((zone) => [zone.id, zone]));
  const nodeKeys = new Array<string>(raw.nodeCount);

  for (let u = 0; u < raw.nodeCount; u += 1) {
    const x = raw.nodeX[u] as number;
    const y = raw.nodeY[u] as number;
    const z = raw.nodeZ[u] as number;
    const key = `${x},${y},${z}`;
    nodeKeys[u] = key;
    const zi = raw.nodeZoneIdx[u] as number;
    const zoneId = zi >= 0 ? scene.zones[zi]!.id : undefined;
    const openLocks = raw.nodeOpenLocks[u]!.map((li) => raw.lockIds[li]!);
    const closedLocks = raw.nodeClosedLocks[u]!.map((li) => raw.lockIds[li]!);
    const openShortcuts = raw.nodeOpenShortcuts[u]!.map((si) => raw.shortcutIds[si]!);
    const closedShortcuts = raw.nodeClosedShortcuts[u]!.map((si) => raw.shortcutIds[si]!);
    const connectorIds = raw.nodeConnectorIdxs[u]!.map((ci) => scene.connectors[ci]!.id);
    const walkNode: WalkNode = {
      key,
      point: { x, y, z },
      zoneId,
      openLocks,
      closedLocks,
      openShortcuts,
      closedShortcuts,
      connectorIds,
    };
    nodes.set(key, walkNode);
    if (zoneId !== undefined) (zoneNodes.get(zoneId) as Set<string>).add(key);
    if (connectorIds.length > 0) connectorNodes.add(key);
  }

  const pushWalkEdge = (fromKey: string, edge: WalkEdge): void => {
    const list = edges.get(fromKey);
    if (list === undefined) edges.set(fromKey, [edge]);
    else list.push(edge);
  };

  for (let e = 0; e < raw.edgeCount; e += 1) {
    const u = raw.edgeFrom[e] as number;
    const v = raw.edgeTo[e] as number;
    const fromKey = nodeKeys[u]!;
    const toKey = nodeKeys[v]!;
    const kind = EDGE_KINDS[raw.edgeKind[e] as number]!;
    const ci = raw.edgeConnectorIdx[e] as number;
    pushWalkEdge(fromKey, {
      from: fromKey,
      to: toKey,
      kind,
      connectorId: ci >= 0 ? scene.connectors[ci]!.id : undefined,
    });
  }

  if (mode === 'relaxed') {
    const clearance = buildJumpClearance(scene);
    const { blocked, dims, headroom } = clearance;
    const { colStart, colNodes } = buildColumnIndex(raw);
    const maximumReach = reach(scene.agent.maxDropLayers, scene.agent);
    const reachByDrop = new Int32Array(scene.agent.maxDropLayers + 1);
    for (let d = 0; d <= scene.agent.maxDropLayers; d += 1) reachByDrop[d] = reach(d, scene.agent);
    const jumpLayers = scene.agent.jumpLayers;
    const maxDropLayers = scene.agent.maxDropLayers;
    const dimsX = dims.x;
    const dimsY = dims.y;
    const dimsZ = dims.z;

    for (let u = 0; u < raw.nodeCount; u += 1) {
      const ux = raw.nodeX[u] as number;
      const uy = raw.nodeY[u] as number;
      const uz = raw.nodeZ[u] as number;
      const fromKey = nodeKeys[u]!;
      const minX = Math.max(0, ux - maximumReach);
      const maxX = Math.min(dimsX - 1, ux + maximumReach);
      const minZ = Math.max(0, uz - maximumReach);
      const maxZ = Math.min(dimsZ - 1, uz + maximumReach);
      for (let tz = minZ; tz <= maxZ; tz += 1) {
        const dz = Math.abs(tz - uz);
        const zOff = tz * dimsX;
        for (let tx = minX; tx <= maxX; tx += 1) {
          const dist = Math.max(Math.abs(tx - ux), dz);
          if (dist <= 1) continue;
          const col = tx + zOff;
          const start = colStart[col] as number;
          const end = colStart[col + 1] as number;
          for (let k = start; k < end; k += 1) {
            const v = colNodes[k] as number;
            const vy = raw.nodeY[v] as number;
            const rise = vy - uy;
            const drop = uy - vy;
            if (rise > jumpLayers || drop > maxDropLayers) continue;
            if (dist > (reachByDrop[drop > 0 ? drop : 0] as number)) continue;
            if (!relaxedJumpClearCoords(ux, uy, uz, tx, vy, tz, headroom, jumpLayers, blocked, dimsX, dimsY, dimsZ)) continue;
            pushWalkEdge(fromKey, {
              from: fromKey,
              to: nodeKeys[v]!,
              kind: rise > 0 ? 'jump' : 'drop',
            });
          }
        }
      }
    }
  }

  return {
    mode,
    nodes,
    edges,
    zoneNodes,
    zones,
    connectorNodes,
    diagnostics: raw.diagnostics,
    entranceKey: raw.entranceIdx >= 0 ? nodeKeys[raw.entranceIdx] : undefined,
  };
}

/** Lazy 2-queue lock-breach search on the relaxed graph without materializing O(N * reach^2) jump edges. */
export function findLockBreachesLazy(
  scene: ValidationScene,
  fallbackDiagnostics?: readonly Diagnostic[],
): { breaches: LockBreach[]; diagnostics: Diagnostic[] } {
  if (scene.locks.length === 0) {
    return {
      breaches: [],
      diagnostics: fallbackDiagnostics === undefined ? buildRawGraph(scene, true).diagnostics : [...fallbackDiagnostics],
    };
  }
  const raw = buildRawGraph(scene, true);
  const diagnostics = fallbackDiagnostics === undefined ? raw.diagnostics : [...fallbackDiagnostics];
  if (raw.entranceIdx < 0) return { breaches: [], diagnostics };

  const missionStages = solveMissionStages(scene.mission).stages;
  const connectorById = new Map<string, Connector>(scene.connectors.map((c) => [c.id, c]));
  const connMinStage = new Float64Array(scene.connectors.length);
  for (let ci = 0; ci < scene.connectors.length; ci += 1) {
    const c = scene.connectors[ci]!;
    connMinStage[ci] = Math.min(missionStages.get(c.from) ?? 0, missionStages.get(c.to) ?? 0);
  }
  const zoneStageByIdx = new Float64Array(scene.zones.length);
  for (let zi = 0; zi < scene.zones.length; zi += 1) {
    zoneStageByIdx[zi] = missionStages.get(scene.zones[zi]!.id) ?? 0;
  }

  const nodeCount = raw.nodeCount;
  const nodeMaxBehindStage = new Float64Array(nodeCount).fill(-1);
  for (let u = 0; u < nodeCount; u += 1) {
    let maxStage = -1;
    const zi = raw.nodeZoneIdx[u] as number;
    if (zi >= 0) maxStage = zoneStageByIdx[zi] as number;
    const conns = raw.nodeConnectorIdxs[u]!;
    for (let k = 0; k < conns.length; k += 1) {
      const cs = connMinStage[conns[k] as number] as number;
      if (cs > maxStage) maxStage = cs;
    }
    nodeMaxBehindStage[u] = maxStage;
  }

  const clearance = buildJumpClearance(scene);
  const { blocked, dims, headroom } = clearance;
  const { colStart, colNodes } = buildColumnIndex(raw);
  const maximumReach = reach(scene.agent.maxDropLayers, scene.agent);
  const reachByDrop = new Int32Array(scene.agent.maxDropLayers + 1);
  for (let d = 0; d <= scene.agent.maxDropLayers; d += 1) reachByDrop[d] = reach(d, scene.agent);
  const jumpLayers = scene.agent.jumpLayers;
  const maxDropLayers = scene.agent.maxDropLayers;
  const dimsX = dims.x;
  const dimsY = dims.y;
  const dimsZ = dims.z;

  const lockIdToStage = new Map<string, number>();
  const lockStageList = new Float64Array(raw.lockIds.length).fill(Number.MAX_SAFE_INTEGER);
  for (const lock of scene.locks) {
    const connector = connectorById.get(lock.connectorId);
    const stage = connector === undefined ? Number.MAX_SAFE_INTEGER : (missionStages.get(connector.to) ?? Number.MAX_SAFE_INTEGER);
    lockIdToStage.set(lock.id, stage);
  }
  for (let li = 0; li < raw.lockIds.length; li += 1) {
    lockStageList[li] = lockIdToStage.get(raw.lockIds[li]!) ?? Number.MAX_SAFE_INTEGER;
  }

  const openLockFlags = new Uint8Array(raw.lockIds.length);
  const visited = new Uint8Array(nodeCount);
  const walkQ = new Int32Array(nodeCount);
  const jumpQ = new Int32Array(nodeCount);

  const nodeActiveFast = (v: number): boolean => {
    if (raw.nodeHasDoors[v] === 0) return true;
    if (raw.nodeOpenShortcuts[v]!.length > 0) return false;
    const ol = raw.nodeOpenLocks[v]!;
    for (let k = 0; k < ol.length; k += 1) {
      if (openLockFlags[ol[k] as number] === 0) return false;
    }
    const cl = raw.nodeClosedLocks[v]!;
    for (let k = 0; k < cl.length; k += 1) {
      if (openLockFlags[cl[k] as number] !== 0) return false;
    }
    return true;
  };

  const breaches: LockBreach[] = [];
  const reachedByStage = new Map<number, number[]>();

  for (const lock of scene.locks) {
    const connector = connectorById.get(lock.connectorId);
    if (connector === undefined) continue;
    const stage = missionStages.get(connector.to) ?? Number.MAX_SAFE_INTEGER;
    let reached = reachedByStage.get(stage);
    if (reached === undefined) {
      for (let li = 0; li < raw.lockIds.length; li += 1) {
        openLockFlags[li] = (lockStageList[li] as number) < stage ? 1 : 0;
      }
      visited.fill(0);
      let walkHead = 0;
      let walkTail = 0;
      let jumpHead = 0;
      let jumpTail = 0;
      const start = raw.entranceIdx;
      visited[start] = 1;
      walkQ[walkTail++] = start;
      reached = [start];

      while (walkHead < walkTail || jumpHead < jumpTail) {
        while (walkHead < walkTail) {
          const u = walkQ[walkHead++] as number;
          jumpQ[jumpTail++] = u;
          for (let e = raw.edgeHead[u] as number; e !== -1; e = raw.edgeNext[e] as number) {
            const v = raw.edgeTo[e] as number;
            if (visited[v] !== 0 || !nodeActiveFast(v)) continue;
            visited[v] = 1;
            walkQ[walkTail++] = v;
            reached.push(v);
          }
        }
        if (jumpHead < jumpTail) {
          const u = jumpQ[jumpHead++] as number;
          const ux = raw.nodeX[u] as number;
          const uy = raw.nodeY[u] as number;
          const uz = raw.nodeZ[u] as number;
          const minX = Math.max(0, ux - maximumReach);
          const maxX = Math.min(dimsX - 1, ux + maximumReach);
          const minZ = Math.max(0, uz - maximumReach);
          const maxZ = Math.min(dimsZ - 1, uz + maximumReach);
          for (let tz = minZ; tz <= maxZ; tz += 1) {
            const dz = Math.abs(tz - uz);
            const zOff = tz * dimsX;
            for (let tx = minX; tx <= maxX; tx += 1) {
              const dist = Math.max(Math.abs(tx - ux), dz);
              if (dist <= 1) continue;
              const col = tx + zOff;
              const startC = colStart[col] as number;
              const endC = colStart[col + 1] as number;
              for (let k = startC; k < endC; k += 1) {
                const v = colNodes[k] as number;
                if (visited[v] !== 0 || !nodeActiveFast(v)) continue;
                const vy = raw.nodeY[v] as number;
                const rise = vy - uy;
                const drop = uy - vy;
                if (rise > jumpLayers || drop > maxDropLayers) continue;
                if (dist > (reachByDrop[drop > 0 ? drop : 0] as number)) continue;
                if (!relaxedJumpClearCoords(ux, uy, uz, tx, vy, tz, headroom, jumpLayers, blocked, dimsX, dimsY, dimsZ)) continue;
                visited[v] = 1;
                walkQ[walkTail++] = v;
                reached.push(v);
              }
            }
          }
        }
      }
      reachedByStage.set(stage, reached);
    }

    for (let k = 0; k < reached.length; k += 1) {
      const u = reached[k] as number;
      if (stage > (nodeMaxBehindStage[u] as number)) continue;
      const point: GridPoint = { x: raw.nodeX[u] as number, y: raw.nodeY[u] as number, z: raw.nodeZ[u] as number };
      breaches.push({ lockId: lock.id, from: point, to: point });
    }
  }
  return { breaches, diagnostics };
}

