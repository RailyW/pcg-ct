import { DEFAULT_UNITS } from '../core';
import type { AgentSpec, LayoutUnits, Zone, ZoneEnclosure } from '../core';
import { isBehindSurface } from './isolation';
import { headroomLayers, reach } from './physics';

/**
 * Coarse surface graph (CSG): axis-aligned standable top faces and the edges a
 * player could use between them. It has exactly one implementation; generation
 * feeds it placed templates and validation feeds it realized connectors.
 *
 * Nodes carry no preset stage. Solid tops (walls, roofs, door tops, shaft walls)
 * are ordinary nodes; their stage is only meaningful for walking surfaces and
 * zone floors, which are the surfaces the lock-isolation invariant protects.
 */

export type CoarseNodeKind = 'base' | 'zone' | 'walk' | 'port' | 'solid' | 'door' | 'column';

export interface CoarseGate {
  kind: 'lock' | 'shortcut';
  /** Mission stage of the zone behind the door. */
  stage: number;
  edgeId: string;
}

export interface CoarseNodeDraft {
  id: string;
  kind: CoarseNodeKind;
  ownerId: string;
  zoneId?: string;
  edgeId?: string;
  /** Standing height of this face, in layers. */
  y: number;
  /** Vertical column nodes cover standing layers [y, yTop]; horizontal faces omit it. */
  yTop?: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  /** Closed-body interior: exterior jump edges may not land here. */
  enclosed?: boolean;
  /** The only horizontal side through which a covered drop source may be entered. */
  aperture?: { axis: 'x' | 'z'; sign: 1 | -1 };
  /** Courtyard perimeter: an exterior jump may land on this face only over the wall or through an opening. */
  wall?: {
    /** Wall top standing layer = zone.floorY + wallHeight. */
    top: number;
    /** Zone AABB (outer edge of the perimeter ring). */
    minX: number; minZ: number; maxX: number; maxZ: number;
    /** Opening cells on the perimeter, excluding locked-door cells. */
    openings: Array<{ x: number; z: number }>;
  };
  zoneStage?: number;
  fromStage?: number;
  toStage?: number;
  gate?: CoarseGate;
  entrance?: boolean;
}

export interface CoarseNode extends CoarseNodeDraft {
  enclosed: boolean;
}

/** The floor left after removing a Zone's physical perimeter walls. */
export function zoneStandingFace(
  zone: Zone,
  enclosure: ZoneEnclosure,
): Pick<CoarseNode, 'y' | 'minX' | 'minZ' | 'maxX' | 'maxZ'> {
  const inset = enclosure === 'none' ? 0 : 1;
  return {
    y: zone.floorY,
    minX: zone.aabb.min.x + inset,
    minZ: zone.aabb.min.z + inset,
    maxX: zone.aabb.max.x - inset,
    maxZ: zone.aabb.max.z - inset,
  };
}

export interface CoarseEdge {
  to: string;
  weight: number;
  kind: 'walk' | 'jump' | 'drop';
  /** Reachability-only edge (base hub); excluded from measured walking distance. */
  reachOnly: boolean;
  /** Explicit template edge; automatic flood edges never enter distance measurements. */
  measured?: boolean;
}

export interface CoarseObstacle {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  /** Doors are distance-passable because Q3 measures with every lock open. */
  door?: boolean;
}

export interface CoarsePlaneAttachment {
  id: string;
  x: number;
  z: number;
}

export interface CoarseWalkingCell {
  x: number;
  z: number;
  zoneId?: string;
  connectorIds?: readonly string[];
}

export interface CoarsePlaneConnector {
  id: string;
  from: string;
  to: string;
}

export interface CoarseWalkingPlane {
  id: string;
  /** Standing layer shared by every cell in this plane. */
  y: number;
  cells: readonly CoarseWalkingCell[];
  connectors?: readonly CoarsePlaneConnector[];
  attachments: readonly CoarsePlaneAttachment[];
}

interface WalkingPlaneRuntime {
  y: number;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  spanX: number;
  spanZ: number;
  planeOffset: number;
  compatiblePlanes: number[];
  present: Uint8Array;
  blocked: Uint8Array;
  cellZone: Int32Array;
  cellConnCount: Uint8Array;
  cellConn0: Int32Array;
  cellConn1: Int32Array;
  cellConnRest: Array<Int32Array | undefined>;
  attachmentsByCode: Array<number[] | undefined>;
}

/** Grid-exact distances derived from coarse solids, never from the final voxel grid. */
export class WalkingDistanceModel {
  public readonly planes: WalkingPlaneRuntime[];
  public readonly totalStates: number;
  public readonly stateToPlane: Int16Array;
  public readonly stateToLocal: Int32Array;
  private readonly stepLayers: number;
  private readonly connFromZone: Int32Array;
  private readonly connToZone: Int32Array;
  public readonly attachmentIds: string[];
  public readonly attachmentPlane: Int32Array;
  public readonly attachmentLocal: Int32Array;
  private readonly attachmentIdToIdx = new Map<string, number>();

  public constructor(
    planes: readonly CoarseWalkingPlane[],
    obstacles: readonly CoarseObstacle[],
    headroom: number,
    dimsX: number,
    dimsZ: number,
    stepLayers: number,
  ) {
    this.stepLayers = stepLayers;

    const zoneIds = new Map<string, number>();
    const getZoneInt = (id: string | undefined): number => {
      if (id === undefined) return -1;
      let idx = zoneIds.get(id);
      if (idx === undefined) {
        idx = zoneIds.size;
        zoneIds.set(id, idx);
      }
      return idx;
    };

    const connIds = new Map<string, number>();
    const connFromList: number[] = [];
    const connToList: number[] = [];
    const registerConnector = (connector: CoarsePlaneConnector): number => {
      let idx = connIds.get(connector.id);
      const fromZ = getZoneInt(connector.from);
      const toZ = getZoneInt(connector.to);
      if (idx === undefined) {
        idx = connIds.size;
        connIds.set(connector.id, idx);
        connFromList.push(fromZ);
        connToList.push(toZ);
      } else {
        connFromList[idx] = fromZ;
        connToList[idx] = toZ;
      }
      return idx;
    };
    const ensureConnId = (id: string): number => {
      let idx = connIds.get(id);
      if (idx === undefined) {
        idx = connIds.size;
        connIds.set(id, idx);
        connFromList.push(-1);
        connToList.push(-1);
      }
      return idx;
    };

    for (const plane of planes) {
      for (const connector of plane.connectors ?? []) registerConnector(connector);
    }
    for (const plane of planes) {
      for (const cell of plane.cells) {
        getZoneInt(cell.zoneId);
        if (cell.connectorIds !== undefined) {
          for (const id of cell.connectorIds) ensureConnId(id);
        }
      }
    }
    this.connFromZone = new Int32Array(connFromList);
    this.connToZone = new Int32Array(connToList);

    const attachmentIds: string[] = [];
    const attachmentPlaneList: number[] = [];
    const attachmentLocalList: number[] = [];
    let totalStates = 0;

    this.planes = planes.map((plane, planeIndex) => {
      let minX = dimsX;
      let minZ = dimsZ;
      let maxX = -1;
      let maxZ = -1;
      for (const cell of plane.cells) {
        if (cell.x < minX) minX = cell.x;
        if (cell.z < minZ) minZ = cell.z;
        if (cell.x > maxX) maxX = cell.x;
        if (cell.z > maxZ) maxZ = cell.z;
      }
      const spanX = maxX >= minX ? maxX - minX + 1 : 0;
      const spanZ = maxZ >= minZ ? maxZ - minZ + 1 : 0;
      const planeSize = spanX * spanZ;
      const planeOffset = totalStates;
      totalStates += planeSize;

      const present = new Uint8Array(planeSize);
      const blocked = new Uint8Array(planeSize);
      const cellZone = new Int32Array(planeSize);
      cellZone.fill(-1);
      const cellConnCount = new Uint8Array(planeSize);
      const cellConn0 = new Int32Array(planeSize);
      const cellConn1 = new Int32Array(planeSize);
      const cellConnRest: Array<Int32Array | undefined> = new Array(planeSize);

      for (const cell of plane.cells) {
        const local = (cell.z - minZ) * spanX + (cell.x - minX);
        present[local] = 1;
        cellZone[local] = getZoneInt(cell.zoneId);
        const ids = cell.connectorIds;
        if (ids !== undefined && ids.length > 0) {
          const count = ids.length;
          cellConnCount[local] = count > 255 ? 255 : count;
          cellConn0[local] = connIds.get(ids[0] as string) ?? -1;
          if (count > 1) cellConn1[local] = connIds.get(ids[1] as string) ?? -1;
          if (count > 2) {
            const arr = new Int32Array(count);
            for (let i = 0; i < count; i += 1) arr[i] = connIds.get(ids[i] as string) ?? -1;
            cellConnRest[local] = arr;
          }
        }
      }

      if (planeSize > 0) {
        for (const obstacle of obstacles) {
          if (obstacle.door === true || obstacle.maxY <= plane.y || obstacle.minY >= plane.y + headroom) continue;
          const x0 = obstacle.minX > minX ? obstacle.minX : minX;
          const x1 = obstacle.maxX <= maxX ? obstacle.maxX : maxX + 1;
          const z0 = obstacle.minZ > minZ ? obstacle.minZ : minZ;
          const z1 = obstacle.maxZ <= maxZ ? obstacle.maxZ : maxZ + 1;
          for (let z = z0; z < z1; z += 1) {
            const row = (z - minZ) * spanX - minX;
            for (let x = x0; x < x1; x += 1) {
              const local = x + row;
              if (present[local] !== 0) blocked[local] = 1;
            }
          }
        }
      }

      const attachmentsByCode: Array<number[] | undefined> = new Array(planeSize);
      for (const attachment of plane.attachments) {
        const inBounds = attachment.x >= minX && attachment.x <= maxX &&
          attachment.z >= minZ && attachment.z <= maxZ;
        const local = inBounds ? (attachment.z - minZ) * spanX + (attachment.x - minX) : -1;
        if (!inBounds || present[local] === 0) {
          throw new Error(`Walking plane ${plane.id} lacks attachment ${attachment.id} at ${attachment.x},${attachment.z}.`);
        }
        const attachIdx = attachmentIds.length;
        attachmentIds.push(attachment.id);
        attachmentPlaneList.push(planeIndex);
        attachmentLocalList.push(local);
        this.attachmentIdToIdx.set(attachment.id, attachIdx);
        const bucket = attachmentsByCode[local];
        if (bucket === undefined) attachmentsByCode[local] = [attachIdx];
        else bucket.push(attachIdx);
      }

      return {
        y: plane.y,
        minX,
        minZ,
        maxX,
        maxZ,
        spanX,
        spanZ,
        planeOffset,
        compatiblePlanes: [],
        present,
        blocked,
        cellZone,
        cellConnCount,
        cellConn0,
        cellConn1,
        cellConnRest,
        attachmentsByCode,
      };
    });

    for (let i = 0; i < this.planes.length; i += 1) {
      const pi = this.planes[i] as WalkingPlaneRuntime;
      for (let j = 0; j < this.planes.length; j += 1) {
        if (i === j) continue;
        const pj = this.planes[j] as WalkingPlaneRuntime;
        if (
          Math.abs(pj.y - pi.y) <= this.stepLayers &&
          pi.minX <= pj.maxX + 1 && pj.minX <= pi.maxX + 1 &&
          pi.minZ <= pj.maxZ + 1 && pj.minZ <= pi.maxZ + 1
        ) {
          pi.compatiblePlanes.push(j);
        }
      }
    }

    this.totalStates = totalStates;
    const allocStates = totalStates > 0 ? totalStates : 1;
    this.stateToPlane = new Int16Array(allocStates);
    this.stateToLocal = new Int32Array(allocStates);
    for (let pIdx = 0; pIdx < this.planes.length; pIdx += 1) {
      const p = this.planes[pIdx] as WalkingPlaneRuntime;
      const pSize = p.present.length;
      const offset = p.planeOffset;
      for (let local = 0; local < pSize; local += 1) {
        this.stateToPlane[offset + local] = pIdx;
        this.stateToLocal[offset + local] = local;
      }
    }

    this.attachmentIds = attachmentIds;
    this.attachmentPlane = new Int32Array(attachmentPlaneList);
    this.attachmentLocal = new Int32Array(attachmentLocalList);
  }

  public joinableIdx(
    leftPlane: WalkingPlaneRuntime,
    leftCode: number,
    rightPlane: WalkingPlaneRuntime,
    rightCode: number,
  ): boolean {
    const lc = leftPlane.cellConnCount[leftCode] as number;
    const rc = rightPlane.cellConnCount[rightCode] as number;
    const lz = leftPlane.cellZone[leftCode] as number;
    const rz = rightPlane.cellZone[rightCode] as number;
    if (lc === 0 && rc === 0) {
      return lz < 0 || rz < 0 || lz === rz;
    }
    if (lc === 0 && rc === 1) {
      if (lz < 0) return false;
      const r0 = rightPlane.cellConn0[rightCode] as number;
      return (this.connFromZone[r0] as number) === lz || (this.connToZone[r0] as number) === lz;
    }
    if (lc === 1 && rc === 0) {
      if (rz < 0) return false;
      const l0 = leftPlane.cellConn0[leftCode] as number;
      return (this.connFromZone[l0] as number) === rz || (this.connToZone[l0] as number) === rz;
    }
    if (lc === 1 && rc === 1) {
      const l0 = leftPlane.cellConn0[leftCode] as number;
      const r0 = rightPlane.cellConn0[rightCode] as number;
      if (l0 === r0) return true;
      if (rz >= 0 && ((this.connFromZone[l0] as number) === rz || (this.connToZone[l0] as number) === rz)) return true;
      if (lz >= 0 && ((this.connFromZone[r0] as number) === lz || (this.connToZone[r0] as number) === lz)) return true;
      return false;
    }
    const leftRest = lc > 2 ? leftPlane.cellConnRest[leftCode] : undefined;
    const rightRest = rc > 2 ? rightPlane.cellConnRest[rightCode] : undefined;
    const l0 = leftPlane.cellConn0[leftCode] as number;
    const l1 = leftPlane.cellConn1[leftCode] as number;
    const r0 = rightPlane.cellConn0[rightCode] as number;
    const r1 = rightPlane.cellConn1[rightCode] as number;
    for (let i = 0; i < lc; i += 1) {
      const lid = lc <= 2 ? (i === 0 ? l0 : l1) : (leftRest as Int32Array)[i] as number;
      for (let j = 0; j < rc; j += 1) {
        const rid = rc <= 2 ? (j === 0 ? r0 : r1) : (rightRest as Int32Array)[j] as number;
        if (lid === rid) return true;
      }
      if (rz >= 0 && ((this.connFromZone[lid] as number) === rz || (this.connToZone[lid] as number) === rz)) return true;
    }
    if (lz >= 0) {
      for (let j = 0; j < rc; j += 1) {
        const rid = rc <= 2 ? (j === 0 ? r0 : r1) : (rightRest as Int32Array)[j] as number;
        if ((this.connFromZone[rid] as number) === lz || (this.connToZone[rid] as number) === lz) return true;
      }
    }
    return false;
  }

  public getAttachmentIndex(id: string): number {
    return this.attachmentIdToIdx.get(id) ?? -1;
  }
}

export interface CompiledEdge {
  fromIdx: number;
  toIdx: number;
  weight: number;
  flags: number;
}

export interface CoarseFragment {
  nodes: readonly CoarseNode[];
  edges: ReadonlyArray<{ from: string; edge: CoarseEdge }>;
  compiledEdges?: readonly CompiledEdge[];
}

export interface CoarseLock {
  id: string;
  /** Stage of the zone this lock protects. */
  stage: number;
}

export interface CoarseCheckpoint {
  nodes: number;
  edges: number;
  reached: number;
  violations: number;
}

const COARSE_CHUNK_SIZE = 4;

const KIND_BASE = 0;
const KIND_ZONE = 1;
const KIND_WALK = 2;
const KIND_PORT = 3;
const KIND_SOLID = 4;
const KIND_DOOR = 5;
const KIND_COLUMN = 6;

const KIND_CODE_MAP: Record<CoarseNodeKind, number> = {
  base: KIND_BASE,
  zone: KIND_ZONE,
  walk: KIND_WALK,
  port: KIND_PORT,
  solid: KIND_SOLID,
  door: KIND_DOOR,
  column: KIND_COLUMN,
};

const EDGE_WALK = 0;
const EDGE_JUMP = 1;
const EDGE_DROP = 2;
const FLAG_REACH_ONLY = 4;
const FLAG_MEASURED = 8;

function edgeKindCode(kind: 'walk' | 'jump' | 'drop'): number {
  return kind === 'walk' ? EDGE_WALK : kind === 'jump' ? EDGE_JUMP : EDGE_DROP;
}

function gatesOpen(gate: CoarseGate | undefined, stage: number): boolean {
  if (gate === undefined) return true;
  if (gate.kind === 'shortcut') return false;
  return gate.stage < stage;
}

function apertureAllows(
  node: Pick<CoarseNode, 'minX' | 'minZ' | 'maxX' | 'maxZ' | 'aperture'>,
  other: Pick<CoarseNode, 'minX' | 'minZ' | 'maxX' | 'maxZ'>,
): boolean {
  const aperture = node.aperture;
  if (aperture === undefined) return true;
  if (aperture.axis === 'x') {
    return aperture.sign === 1 ? other.maxX >= node.maxX + 1 : other.minX <= node.minX - 1;
  }
  return aperture.sign === 1 ? other.maxZ >= node.maxZ + 1 : other.minZ <= node.minZ - 1;
}

export class CoarseWorld {
  public readonly nodes = new Map<string, CoarseNode>();
  public readonly locks: readonly CoarseLock[];
  public activeApertureCount = 0;
  public readonly activeApertureNodes: CoarseNode[] = [];
  private fragmentBuilder?: CoarseWorld;
  private fragmentBuilderZeroCp?: CoarseCheckpoint;
  private readonly agent: AgentSpec;
  private readonly units: LayoutUnits;
  private readonly dimsX: number;
  private readonly dimsZ: number;
  private readonly chunksX: number;
  private readonly chunkBuckets: Array<number[] | undefined>;
  private readonly maxJumpReach: number;
  private readonly autoConnect: boolean;
  private readonly maxRise: number;
  private readonly maxDrop: number;
  private readonly reachByDrop: Int32Array;
  private readonly lockCount: number;
  private readonly lockStages: Int32Array;

  private capacity: number;
  private count = 0;
  private nodeList: CoarseNode[] = [];
  private readonly nodeIds = new Map<string, number>();
  private readonly ownerIdMap = new Map<string, number>();
  private readonly edgeIdMap = new Map<string, number>();

  private nodeKind: Uint8Array;
  private nodeY: Int16Array;
  private nodeYTop: Int16Array;
  private nodeMinX: Int16Array;
  private nodeMinZ: Int16Array;
  private nodeMaxX: Int16Array;
  private nodeMaxZ: Int16Array;
  private nodeEnclosed: Uint8Array;
  private nodeHasAperture: Uint8Array;
  private nodeApAxis: Uint8Array;
  private nodeApSign: Int8Array;
  private nodeHasWall: Uint8Array;
  private nodeIsEntrance: Uint8Array;
  private nodeOwnerInt: Int32Array;
  private nodeEdgeInt: Int32Array;
  private nodeActiveMask: Uint32Array;
  private nodeBehindMask: Uint32Array;
  private queryStamp: Uint32Array;
  private queryId = 0;

  private readonly outTo: number[][];
  private readonly outWeight: number[][];
  private readonly outFlags: number[][];
  private readonly ejFrom: number[] = [];
  private readonly ejSlot: number[] = [];
  private readonly ejPrevTo: number[] = [];
  private readonly ejPrevW: number[] = [];
  private readonly ejPrevFlags: number[] = [];
  private readonly entranceIndices: number[] = [];

  private reached: Uint8Array[];
  private parents: Int32Array[];
  private readonly violations: boolean[];
  private readonly violationTargets: Int32Array;
  private readonly reachedJournalLock: number[] = [];
  private readonly reachedJournalNode: number[] = [];
  private readonly violationJournal: number[] = [];
  private bfsQueue: Int32Array;

  private walkingDistances?: WalkingDistanceModel;
  private attachWorldIdx?: Int32Array;
  private wdAttachToWorld = new Int32Array(0);
  private wdStampId = 0;
  private wdStamp = new Uint32Array(512);
  private wdDist = new Float64Array(512);
  private wdHeapNode = new Int32Array(256);
  private wdHeapDist = new Float64Array(256);
  private wdHeapLen = 0;

  public constructor(
    dims: { x: number; z: number },
    locks: readonly CoarseLock[],
    agent: AgentSpec,
    units: LayoutUnits = DEFAULT_UNITS,
    autoConnect = true,
    initialCapacity = 256,
  ) {
    const cap = initialCapacity > 0 ? initialCapacity : 16;
    this.capacity = cap;
    this.nodeKind = new Uint8Array(cap);
    this.nodeY = new Int16Array(cap);
    this.nodeYTop = new Int16Array(cap);
    this.nodeMinX = new Int16Array(cap);
    this.nodeMinZ = new Int16Array(cap);
    this.nodeMaxX = new Int16Array(cap);
    this.nodeMaxZ = new Int16Array(cap);
    this.nodeEnclosed = new Uint8Array(cap);
    this.nodeHasAperture = new Uint8Array(cap);
    this.nodeApAxis = new Uint8Array(cap);
    this.nodeApSign = new Int8Array(cap);
    this.nodeHasWall = new Uint8Array(cap);
    this.nodeIsEntrance = new Uint8Array(cap);
    this.nodeOwnerInt = new Int32Array(cap);
    this.nodeEdgeInt = new Int32Array(cap);
    this.nodeActiveMask = new Uint32Array(cap);
    this.nodeBehindMask = new Uint32Array(cap);
    this.queryStamp = new Uint32Array(cap);
    this.outTo = Array.from({ length: cap }, () => []);
    this.outWeight = Array.from({ length: cap }, () => []);
    this.outFlags = Array.from({ length: cap }, () => []);

    this.dimsX = dims.x;
    this.dimsZ = dims.z;
    this.chunksX = Math.ceil(dims.x / COARSE_CHUNK_SIZE);
    this.chunkBuckets = new Array(this.chunksX * Math.ceil(dims.z / COARSE_CHUNK_SIZE));
    this.locks = locks;
    this.lockCount = locks.length;
    this.lockStages = new Int32Array(locks.length);
    for (let i = 0; i < locks.length; i += 1) this.lockStages[i] = (locks[i] as CoarseLock).stage;
    this.agent = agent;
    this.units = units;
    this.autoConnect = autoConnect;
    this.maxRise = agent.jumpLayers;
    this.maxDrop = Math.max(0, agent.maxDropLayers);
    this.reachByDrop = new Int32Array(this.maxDrop + 1);
    for (let drop = 0; drop <= this.maxDrop; drop += 1) {
      this.reachByDrop[drop] = reach(drop, agent, units);
    }
    this.maxJumpReach = this.reachByDrop[this.maxDrop] ?? reach(agent.maxDropLayers, agent, units);

    this.bfsQueue = locks.length === 0 ? new Int32Array(0) : new Int32Array(cap);
    this.reached = locks.length === 0 ? [] : locks.map(() => new Uint8Array(cap));
    this.parents = locks.length === 0 ? [] : locks.map(() => new Int32Array(cap).fill(-1));
    this.violations = locks.length === 0 ? [] : locks.map(() => false);
    this.violationTargets = new Int32Array(locks.length).fill(-1);
  }

  private ensureCapacity(needed: number): void {
    if (needed <= this.capacity) return;
    let nextCap = this.capacity * 2;
    while (nextCap < needed) nextCap *= 2;
    const growU8 = (src: Uint8Array) => {
      const dst = new Uint8Array(nextCap);
      dst.set(src);
      return dst;
    };
    const growI8 = (src: Int8Array) => {
      const dst = new Int8Array(nextCap);
      dst.set(src);
      return dst;
    };
    const growI16 = (src: Int16Array) => {
      const dst = new Int16Array(nextCap);
      dst.set(src);
      return dst;
    };
    const growI32 = (src: Int32Array, fillValue = 0) => {
      const dst = new Int32Array(nextCap);
      if (fillValue !== 0) dst.fill(fillValue, src.length);
      dst.set(src);
      return dst;
    };
    const growU32 = (src: Uint32Array) => {
      const dst = new Uint32Array(nextCap);
      dst.set(src);
      return dst;
    };
    this.nodeKind = growU8(this.nodeKind);
    this.nodeY = growI16(this.nodeY);
    this.nodeYTop = growI16(this.nodeYTop);
    this.nodeMinX = growI16(this.nodeMinX);
    this.nodeMinZ = growI16(this.nodeMinZ);
    this.nodeMaxX = growI16(this.nodeMaxX);
    this.nodeMaxZ = growI16(this.nodeMaxZ);
    this.nodeEnclosed = growU8(this.nodeEnclosed);
    this.nodeHasAperture = growU8(this.nodeHasAperture);
    this.nodeApAxis = growU8(this.nodeApAxis);
    this.nodeApSign = growI8(this.nodeApSign);
    this.nodeHasWall = growU8(this.nodeHasWall);
    this.nodeIsEntrance = growU8(this.nodeIsEntrance);
    this.nodeOwnerInt = growI32(this.nodeOwnerInt);
    this.nodeEdgeInt = growI32(this.nodeEdgeInt);
    this.nodeActiveMask = growU32(this.nodeActiveMask);
    this.nodeBehindMask = growU32(this.nodeBehindMask);
    this.queryStamp = growU32(this.queryStamp);
    if (this.lockCount > 0) this.bfsQueue = new Int32Array(nextCap);
    for (let i = this.capacity; i < nextCap; i += 1) {
      this.outTo.push([]);
      this.outWeight.push([]);
      this.outFlags.push([]);
    }
    for (let l = 0; l < this.lockCount; l += 1) {
      this.reached[l] = growU8(this.reached[l] as Uint8Array);
      this.parents[l] = growI32(this.parents[l] as Int32Array, -1);
    }
    this.capacity = nextCap;
  }

  private internOwner(ownerId: string): number {
    let idx = this.ownerIdMap.get(ownerId);
    if (idx === undefined) {
      idx = this.ownerIdMap.size;
      this.ownerIdMap.set(ownerId, idx);
    }
    return idx;
  }

  private internEdge(edgeId: string | undefined): number {
    if (edgeId === undefined) return -1;
    let idx = this.edgeIdMap.get(edgeId);
    if (idx === undefined) {
      idx = this.edgeIdMap.size;
      this.edgeIdMap.set(edgeId, idx);
    }
    return idx;
  }

  /** Distance-only plane fields; the reachability hub and flood adjacency stay unchanged. */
  public setWalkingPlanes(
    planes: readonly CoarseWalkingPlane[],
    obstacles: readonly CoarseObstacle[],
  ): void {
    this.walkingDistances = new WalkingDistanceModel(
      planes,
      obstacles,
      headroomLayers(this.agent, this.units),
      this.dimsX,
      this.dimsZ,
      Math.ceil(this.agent.stepHeight / this.units.layerHeight),
    );
    this.attachWorldIdx = undefined;
  }

  public getWalkingDistances(): WalkingDistanceModel | undefined {
    return this.walkingDistances;
  }

  public setWalkingDistances(model: WalkingDistanceModel | undefined): void {
    this.walkingDistances = model;
    this.attachWorldIdx = undefined;
  }

  private ensureAttachMaps(): Int32Array {
    if (this.attachWorldIdx !== undefined && this.attachWorldIdx.length === this.count) {
      return this.attachWorldIdx;
    }
    const model = this.walkingDistances as WalkingDistanceModel;
    const mapping = new Int32Array(this.count);
    const rev = this.wdAttachToWorld.length >= model.attachmentIds.length
      ? this.wdAttachToWorld
      : (this.wdAttachToWorld = new Int32Array(model.attachmentIds.length));
    rev.fill(-1, 0, model.attachmentIds.length);
    for (let i = 0; i < this.count; i += 1) {
      const aIdx = model.getAttachmentIndex((this.nodeList[i] as CoarseNode).id);
      mapping[i] = aIdx;
      if (aIdx >= 0) rev[aIdx] = i;
    }
    this.attachWorldIdx = mapping;
    return mapping;
  }

  public begin(): CoarseCheckpoint {
    return {
      nodes: this.count,
      edges: this.ejFrom.length,
      reached: this.reachedJournalLock.length,
      violations: this.violationJournal.length,
    };
  }

  public rollback(checkpoint: CoarseCheckpoint): void {
    while (this.violationJournal.length > checkpoint.violations) {
      const index = this.violationJournal.pop() as number;
      this.violations[index] = false;
      this.violationTargets[index] = -1;
    }
    while (this.reachedJournalLock.length > checkpoint.reached) {
      const lockIdx = this.reachedJournalLock.pop() as number;
      const nodeIdx = this.reachedJournalNode.pop() as number;
      (this.reached[lockIdx] as Uint8Array)[nodeIdx] = 0;
      (this.parents[lockIdx] as Int32Array)[nodeIdx] = -1;
    }
    while (this.ejFrom.length > checkpoint.edges) {
      const from = this.ejFrom.pop() as number;
      const slot = this.ejSlot.pop() as number;
      const prevTo = this.ejPrevTo.pop() as number;
      const prevW = this.ejPrevW.pop() as number;
      const prevF = this.ejPrevFlags.pop() as number;
      const toArr = this.outTo[from] as number[];
      const wArr = this.outWeight[from] as number[];
      const fArr = this.outFlags[from] as number[];
      if (prevTo < 0) {
        toArr.pop();
        wArr.pop();
        fArr.pop();
      } else {
        toArr[slot] = prevTo;
        wArr[slot] = prevW;
        fArr[slot] = prevF;
      }
    }
    while (this.count > checkpoint.nodes) {
      this.removeLastNode();
    }
  }

  private removeLastNode(): void {
    const idx = this.count - 1;
    this.count = idx;
    const node = this.nodeList.pop() as CoarseNode;
    this.nodes.delete(node.id);
    this.nodeIds.delete(node.id);
    (this.outTo[idx] as number[]).length = 0;
    (this.outWeight[idx] as number[]).length = 0;
    (this.outFlags[idx] as number[]).length = 0;
    if ((this.nodeHasAperture[idx] as number) !== 0) {
      this.activeApertureCount -= 1;
      this.activeApertureNodes.pop();
    }
    if ((this.nodeIsEntrance[idx] as number) !== 0) this.entranceIndices.pop();
    const firstX = Math.max(0, Math.floor((this.nodeMinX[idx] as number) / COARSE_CHUNK_SIZE));
    const lastX = Math.min(this.chunksX - 1, Math.floor(((this.nodeMaxX[idx] as number) - 1) / COARSE_CHUNK_SIZE));
    const firstZ = Math.max(0, Math.floor((this.nodeMinZ[idx] as number) / COARSE_CHUNK_SIZE));
    const lastZ = Math.floor(((this.nodeMaxZ[idx] as number) - 1) / COARSE_CHUNK_SIZE);
    for (let cz = firstZ; cz <= lastZ; cz += 1) {
      const rowOffset = this.chunksX * cz;
      for (let cx = firstX; cx <= lastX; cx += 1) {
        const key = cx + rowOffset;
        const bucket = this.chunkBuckets[key];
        if (bucket === undefined) continue;
        if (bucket[bucket.length - 1] === idx) {
          bucket.pop();
        } else {
          const pos = bucket.indexOf(idx);
          if (pos >= 0) {
            bucket[pos] = bucket[bucket.length - 1] as number;
            bucket.pop();
          }
        }
        if (bucket.length === 0) this.chunkBuckets[key] = undefined;
      }
    }
  }

  private insertNode(draft: CoarseNodeDraft, prepared = false): number {
    if (this.nodeIds.has(draft.id)) throw new Error(`Duplicate coarse node ${draft.id}.`);
    if (draft.gate !== undefined && draft.kind !== 'port' && draft.kind !== 'door' && draft.kind !== 'column') {
      throw new Error(`Coarse node ${draft.id} cannot carry a gate on kind ${draft.kind}.`);
    }
    const node = prepared ? draft as CoarseNode : { ...draft, enclosed: draft.enclosed === true };
    const idx = this.count;
    this.ensureCapacity(idx + 1);
    this.count = idx + 1;
    this.nodeList.push(node);
    this.nodes.set(node.id, node);
    this.nodeIds.set(node.id, idx);

    this.nodeKind[idx] = KIND_CODE_MAP[node.kind];
    this.nodeY[idx] = node.y;
    this.nodeYTop[idx] = node.yTop ?? node.y;
    this.nodeMinX[idx] = node.minX;
    this.nodeMinZ[idx] = node.minZ;
    this.nodeMaxX[idx] = node.maxX;
    this.nodeMaxZ[idx] = node.maxZ;
    this.nodeEnclosed[idx] = node.enclosed ? 1 : 0;
    if (node.aperture !== undefined) {
      this.nodeHasAperture[idx] = 1;
      this.nodeApAxis[idx] = node.aperture.axis === 'x' ? 0 : 1;
      this.nodeApSign[idx] = node.aperture.sign;
      this.activeApertureCount += 1;
      this.activeApertureNodes.push(node);
    } else {
      this.nodeHasAperture[idx] = 0;
    }
    this.nodeHasWall[idx] = node.wall !== undefined ? 1 : 0;
    const isEnt = node.entrance === true;
    this.nodeIsEntrance[idx] = isEnt ? 1 : 0;
    if (isEnt) this.entranceIndices.push(idx);
    this.nodeOwnerInt[idx] = this.internOwner(node.ownerId);
    this.nodeEdgeInt[idx] = this.internEdge(node.edgeId);

    if (this.lockCount > 0 && this.lockCount <= 32) {
      let aMask = 0;
      let bMask = 0;
      for (let l = 0; l < this.lockCount; l += 1) {
        if (this.nodeActive(node, l)) aMask |= 1 << l;
        if (this.isBehind(l, node)) bMask |= 1 << l;
      }
      this.nodeActiveMask[idx] = aMask >>> 0;
      this.nodeBehindMask[idx] = bMask >>> 0;
    }

    const firstX = Math.max(0, Math.floor(node.minX / COARSE_CHUNK_SIZE));
    const lastX = Math.min(this.chunksX - 1, Math.floor((node.maxX - 1) / COARSE_CHUNK_SIZE));
    const firstZ = Math.max(0, Math.floor(node.minZ / COARSE_CHUNK_SIZE));
    const lastZ = Math.floor((node.maxZ - 1) / COARSE_CHUNK_SIZE);
    for (let cz = firstZ; cz <= lastZ; cz += 1) {
      const rowOffset = this.chunksX * cz;
      for (let cx = firstX; cx <= lastX; cx += 1) {
        const key = cx + rowOffset;
        const bucket = this.chunkBuckets[key];
        if (bucket === undefined) this.chunkBuckets[key] = [idx];
        else bucket.push(idx);
      }
    }
    return idx;
  }

  public addNode(draft: CoarseNodeDraft): CoarseNode {
    const edgeStart = this.ejFrom.length;
    const idx = this.insertNode(draft);
    const node = this.nodeList[idx] as CoarseNode;
    if (this.autoConnect) this.connectIdx(idx, idx);
    if (node.entrance === true) this.seedEntrance();
    for (let l = 0; l < this.lockCount; l += 1) this.extendReach(l, edgeStart);
    return node;
  }

  /** A lock-free world with identical geometry, used to build a pure template fragment. */
  public createFragmentBuilder(): CoarseWorld {
    let builder = this.fragmentBuilder;
    if (builder === undefined) {
      builder = new CoarseWorld({ x: this.dimsX, z: this.dimsZ }, [], this.agent, this.units, this.autoConnect, 16);
      this.fragmentBuilder = builder;
      this.fragmentBuilderZeroCp = builder.begin();
    } else {
      builder.rollback(this.fragmentBuilderZeroCp as CoarseCheckpoint);
    }
    return builder;
  }

  private materializeEdge(toIdx: number, weight: number, flags: number): CoarseEdge {
    const kindCode = flags & 3;
    const kind = kindCode === EDGE_WALK ? 'walk' : kindCode === EDGE_JUMP ? 'jump' : 'drop';
    const reachOnly = (flags & FLAG_REACH_ONLY) !== 0;
    const measured = (flags & FLAG_MEASURED) !== 0;
    const to = (this.nodeList[toIdx] as CoarseNode).id;
    return measured ? { to, weight, kind, reachOnly, measured: true } : { to, weight, kind, reachOnly };
  }

  public fragment(): CoarseFragment {
    const compiledEdges: CompiledEdge[] = [];
    for (let i = 0; i < this.count; i += 1) {
      const toArr = this.outTo[i] as number[];
      const wArr = this.outWeight[i] as number[];
      const fArr = this.outFlags[i] as number[];
      for (let j = 0; j < toArr.length; j += 1) {
        compiledEdges.push({
          fromIdx: i,
          toIdx: toArr[j] as number,
          weight: wArr[j] as number,
          flags: fArr[j] as number,
        });
      }
    }
    return {
      nodes: this.nodeList.slice(0, this.count),
      edges: [],
      compiledEdges,
    };
  }

  /** Append an immutable cached template, then compute edges to the existing world. */
  public appendFragment(fragment: CoarseFragment): void {
    const base = this.count;
    const fNodes = fragment.nodes;
    const nLen = fNodes.length;
    for (let i = 0; i < nLen; i += 1) {
      if (this.nodeIds.has((fNodes[i] as CoarseNode).id)) {
        throw new Error(`Duplicate coarse node ${(fNodes[i] as CoarseNode).id}.`);
      }
    }
    let hasEntrance = false;
    for (let i = 0; i < nLen; i += 1) {
      const node = fNodes[i] as CoarseNode;
      this.insertNode(node, true);
      if (node.entrance === true) hasEntrance = true;
    }

    const edgeStart = this.ejFrom.length;
    if (fragment.compiledEdges !== undefined) {
      const cEdges = fragment.compiledEdges;
      for (let i = 0; i < cEdges.length; i += 1) {
        const ce = cEdges[i] as CompiledEdge;
        this.pushEdgeFast(base + ce.fromIdx, base + ce.toIdx, ce.weight, ce.flags);
      }
    } else {
      for (let i = 0; i < fragment.edges.length; i += 1) {
        const item = fragment.edges[i] as { from: string; edge: CoarseEdge };
        const fromIdx = this.nodeIds.get(item.from);
        const toIdx = this.nodeIds.get(item.edge.to);
        if (fromIdx !== undefined && toIdx !== undefined) {
          const flags = edgeKindCode(item.edge.kind) |
            (item.edge.reachOnly ? FLAG_REACH_ONLY : 0) |
            (item.edge.measured === true ? FLAG_MEASURED : 0);
          this.ensureEdgeIdx(fromIdx, toIdx, item.edge.weight, flags);
        }
      }
    }

    if (this.autoConnect) {
      for (let i = 0; i < nLen; i += 1) {
        this.connectIdx(base + i, base);
      }
    }
    if (hasEntrance) this.seedEntrance();
    for (let l = 0; l < this.lockCount; l += 1) this.extendReach(l, edgeStart);
  }

  /** Append cached template fragment and attach its zone-port links in one reachability propagation. */
  public appendFragmentWithPortLinks(
    fragment: CoarseFragment,
    links: ReadonlyArray<{ zoneNodeId: string; localIdx: number; weight: number }>,
  ): void {
    const base = this.count;
    const fNodes = fragment.nodes;
    const nLen = fNodes.length;
    for (let i = 0; i < nLen; i += 1) {
      if (this.nodeIds.has((fNodes[i] as CoarseNode).id)) {
        throw new Error(`Duplicate coarse node ${(fNodes[i] as CoarseNode).id}.`);
      }
    }
    let hasEntrance = false;
    for (let i = 0; i < nLen; i += 1) {
      const node = fNodes[i] as CoarseNode;
      this.insertNode(node, true);
      if (node.entrance === true) hasEntrance = true;
    }

    const edgeStart = this.ejFrom.length;
    if (fragment.compiledEdges !== undefined) {
      const cEdges = fragment.compiledEdges;
      for (let i = 0; i < cEdges.length; i += 1) {
        const ce = cEdges[i] as CompiledEdge;
        this.pushEdgeFast(base + ce.fromIdx, base + ce.toIdx, ce.weight, ce.flags);
      }
    }

    if (this.autoConnect) {
      for (let i = 0; i < nLen; i += 1) {
        this.connectIdx(base + i, base);
      }
    }

    const linkFlags = EDGE_WALK | FLAG_REACH_ONLY | FLAG_MEASURED;
    for (let i = 0; i < links.length; i += 1) {
      const item = links[i] as { zoneNodeId: string; localIdx: number; weight: number };
      const zoneIdx = this.nodeIds.get(item.zoneNodeId);
      const portIdx = base + item.localIdx;
      if (zoneIdx === undefined || portIdx >= this.count) {
        throw new Error(`Cannot link missing coarse nodes ${item.zoneNodeId} -> fragment[${item.localIdx}].`);
      }
      this.replaceEdgeIdx(zoneIdx, portIdx, item.weight, linkFlags);
      this.replaceEdgeIdx(portIdx, zoneIdx, item.weight, linkFlags);
    }

    if (hasEntrance) this.seedEntrance();
    for (let l = 0; l < this.lockCount; l += 1) this.extendReach(l, edgeStart);
  }

  /** Add an explicit edge (template walk chain, zone anchor/port, plaza). */
  public link(
    from: string,
    to: string,
    weight: number,
    kind: 'walk' | 'jump' | 'drop' = 'walk',
    reachOnly = false,
    both = true,
  ): void {
    const fromIdx = this.nodeIds.get(from);
    const toIdx = this.nodeIds.get(to);
    if (fromIdx === undefined || toIdx === undefined) {
      throw new Error(`Cannot link missing coarse nodes ${from} -> ${to}.`);
    }
    const edgeStart = this.ejFrom.length;
    const flags = edgeKindCode(kind) | (reachOnly ? FLAG_REACH_ONLY : 0) | FLAG_MEASURED;
    this.replaceEdgeIdx(fromIdx, toIdx, weight, flags);
    if (both) this.replaceEdgeIdx(toIdx, fromIdx, weight, flags);
    for (let l = 0; l < this.lockCount; l += 1) this.extendReach(l, edgeStart);
  }

  private seedEntrance(): void {
    for (let l = 0; l < this.lockCount; l += 1) {
      for (let e = 0; e < this.entranceIndices.length; e += 1) {
        const idx = this.entranceIndices[e] as number;
        if (!this.isIdxActive(idx, l)) continue;
        this.markReachedIdx(l, idx, -1);
      }
    }
  }

  private pushEdgeFast(fromIdx: number, toIdx: number, weight: number, flags: number): void {
    const toArr = this.outTo[fromIdx] as number[];
    this.ejFrom.push(fromIdx);
    this.ejSlot.push(toArr.length);
    this.ejPrevTo.push(-1);
    this.ejPrevW.push(0);
    this.ejPrevFlags.push(0);
    toArr.push(toIdx);
    (this.outWeight[fromIdx] as number[]).push(weight);
    (this.outFlags[fromIdx] as number[]).push(flags);
  }

  private replaceEdgeIdx(
    fromIdx: number,
    toIdx: number,
    weight: number,
    flags: number,
  ): void {
    const toArr = this.outTo[fromIdx] as number[];
    const wArr = this.outWeight[fromIdx] as number[];
    const fArr = this.outFlags[fromIdx] as number[];
    for (let i = 0; i < toArr.length; i += 1) {
      if ((toArr[i] as number) === toIdx) {
        this.ejFrom.push(fromIdx);
        this.ejSlot.push(i);
        this.ejPrevTo.push(toArr[i] as number);
        this.ejPrevW.push(wArr[i] as number);
        this.ejPrevFlags.push(fArr[i] as number);
        toArr[i] = toIdx;
        wArr[i] = weight;
        fArr[i] = flags;
        return;
      }
    }
    this.ejFrom.push(fromIdx);
    this.ejSlot.push(toArr.length);
    this.ejPrevTo.push(-1);
    this.ejPrevW.push(0);
    this.ejPrevFlags.push(0);
    toArr.push(toIdx);
    wArr.push(weight);
    fArr.push(flags);
  }

  private ensureEdgeIdx(
    fromIdx: number,
    toIdx: number,
    weight: number,
    flags: number,
  ): void {
    const toArr = this.outTo[fromIdx] as number[];
    for (let i = 0; i < toArr.length; i += 1) {
      if ((toArr[i] as number) === toIdx) return;
    }
    this.ejFrom.push(fromIdx);
    this.ejSlot.push(toArr.length);
    this.ejPrevTo.push(-1);
    this.ejPrevW.push(0);
    this.ejPrevFlags.push(0);
    toArr.push(toIdx);
    (this.outWeight[fromIdx] as number[]).push(weight);
    (this.outFlags[fromIdx] as number[]).push(flags);
  }

  private canReachIdx(src: number, dst: number, distance: number): boolean {
    const sLo = this.nodeY[src] as number;
    const sHi = this.nodeYTop[src] as number;
    const tLo = this.nodeY[dst] as number;
    const tHi = this.nodeYTop[dst] as number;
    const maxRise = this.maxRise;
    const maxDrop = this.maxDrop;
    if (sLo === sHi && tLo === tHi) {
      const drop = sLo - tLo;
      if (drop > maxDrop || -drop > maxRise) return false;
      if (distance < 2) return true;
      return distance <= (this.reachByDrop[drop > 0 ? drop : 0] as number);
    }
    const lo = tLo > sLo - maxDrop ? tLo : sLo - maxDrop;
    const hi = tHi < sHi + maxRise ? tHi : sHi + maxRise;
    if (lo > hi) return false;
    if (distance < 2) return true;
    const bestDrop = sHi - tLo < maxDrop ? sHi - tLo : maxDrop;
    return distance <= (this.reachByDrop[bestDrop > 0 ? bestDrop : 0] as number);
  }

  private apertureAllowsIdx(nodeIdx: number, otherIdx: number): boolean {
    if ((this.nodeHasAperture[nodeIdx] as number) === 0) return true;
    const sign = this.nodeApSign[nodeIdx] as number;
    if ((this.nodeApAxis[nodeIdx] as number) === 0) {
      return sign === 1
        ? (this.nodeMaxX[otherIdx] as number) >= (this.nodeMaxX[nodeIdx] as number) + 1
        : (this.nodeMinX[otherIdx] as number) <= (this.nodeMinX[nodeIdx] as number) - 1;
    }
    return sign === 1
      ? (this.nodeMaxZ[otherIdx] as number) >= (this.nodeMaxZ[nodeIdx] as number) + 1
      : (this.nodeMinZ[otherIdx] as number) <= (this.nodeMinZ[nodeIdx] as number) - 1;
  }

  private wallAllowsIdx(sourceIdx: number, targetIdx: number): boolean {
    if ((this.nodeHasWall[targetIdx] as number) === 0) return true;
    if ((this.nodeOwnerInt[sourceIdx] as number) === (this.nodeOwnerInt[targetIdx] as number)) return true;
    const target = this.nodeList[targetIdx] as CoarseNode;
    const wall = target.wall;
    if (wall === undefined) return true;
    const sMinX = this.nodeMinX[sourceIdx] as number;
    const sMaxX = this.nodeMaxX[sourceIdx] as number;
    const sMinZ = this.nodeMinZ[sourceIdx] as number;
    const sMaxZ = this.nodeMaxZ[sourceIdx] as number;
    if (sMinX < wall.maxX && sMaxX > wall.minX && sMinZ < wall.maxZ && sMaxZ > wall.minZ) return true;
    if ((this.nodeYTop[sourceIdx] as number) + this.maxRise >= wall.top) return true;
    const sourceNode = this.nodeList[sourceIdx] as CoarseNode;
    return wall.openings.some((cell) => canCoarselyReach(
      sourceNode,
      { y: target.y, minX: cell.x, minZ: cell.z, maxX: cell.x + 1, maxZ: cell.z + 1 },
      this.agent,
      this.units,
    ));
  }

  private connectIdx(idx: number, maxCandidateExclusive: number): void {
    const expand = this.maxJumpReach > 1 ? this.maxJumpReach : 1;
    const minX = this.nodeMinX[idx] as number;
    const minZ = this.nodeMinZ[idx] as number;
    const maxX = this.nodeMaxX[idx] as number;
    const maxZ = this.nodeMaxZ[idx] as number;
    const y = this.nodeY[idx] as number;
    const kind = this.nodeKind[idx] as number;
    const enc = (this.nodeEnclosed[idx] as number) !== 0;
    const hasAp = (this.nodeHasAperture[idx] as number) !== 0;
    const edgeInt = this.nodeEdgeInt[idx] as number;
    const idxWide = maxX - minX > 1 || maxZ - minZ > 1;
    const walkKindOk = kind !== KIND_COLUMN && kind !== KIND_PORT && kind !== KIND_ZONE && kind !== KIND_BASE && edgeInt >= 0;

    this.queryId += 1;
    if (this.queryId === 0) {
      this.queryStamp.fill(0);
      this.queryId = 1;
    }
    const qid = this.queryId;

    const qMinX = minX - expand > 0 ? minX - expand : 0;
    const qMinZ = minZ - expand > 0 ? minZ - expand : 0;
    const qMaxX = maxX + expand < this.dimsX ? maxX + expand : this.dimsX;
    const qMaxZ = maxZ + expand < this.dimsZ ? maxZ + expand : this.dimsZ;

    const firstX = Math.max(0, Math.floor(qMinX / COARSE_CHUNK_SIZE));
    const lastX = Math.min(this.chunksX - 1, Math.floor((qMaxX - 1) / COARSE_CHUNK_SIZE));
    const firstZ = Math.max(0, Math.floor(qMinZ / COARSE_CHUNK_SIZE));
    const lastZ = Math.floor((qMaxZ - 1) / COARSE_CHUNK_SIZE);

    for (let cz = firstZ; cz <= lastZ; cz += 1) {
      const rowOffset = this.chunksX * cz;
      for (let cx = firstX; cx <= lastX; cx += 1) {
        const bucket = this.chunkBuckets[cx + rowOffset];
        if (bucket === undefined) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const otherIdx = bucket[bi] as number;
          if (otherIdx >= maxCandidateExclusive || this.queryStamp[otherIdx] === qid) continue;
          this.queryStamp[otherIdx] = qid;
          const oKind = this.nodeKind[otherIdx] as number;
          if (kind === KIND_BASE && oKind === KIND_BASE) continue;
          const oY = this.nodeY[otherIdx] as number;
          const oYTop = this.nodeYTop[otherIdx] as number;
          const yTop = this.nodeYTop[idx] as number;
          if (!(oY <= yTop + this.maxRise && oYTop >= y - this.maxDrop) &&
              !(y <= oYTop + this.maxRise && yTop >= oY - this.maxDrop)) continue;

          const oMinX = this.nodeMinX[otherIdx] as number;
          const oMinZ = this.nodeMinZ[otherIdx] as number;
          const oMaxX = this.nodeMaxX[otherIdx] as number;
          const oMaxZ = this.nodeMaxZ[otherIdx] as number;
          let gap = minX - oMaxX;
          if (oMinX - maxX > gap) gap = oMinX - maxX;
          if (minZ - oMaxZ > gap) gap = minZ - oMaxZ;
          if (oMinZ - maxZ > gap) gap = oMinZ - maxZ;
          if (gap < 0) gap = 0;

          let addedWalk = false;
          if (gap === 0 && walkKindOk && y === (this.nodeY[otherIdx] as number) &&
            oKind !== KIND_COLUMN && oKind !== KIND_PORT && oKind !== KIND_ZONE && oKind !== KIND_BASE &&
            edgeInt === (this.nodeEdgeInt[otherIdx] as number)) {
            this.pushEdgeFast(idx, otherIdx, 1, EDGE_WALK);
            this.pushEdgeFast(otherIdx, idx, 1, EDGE_WALK);
            addedWalk = true;
          }

          if ((hasAp || (this.nodeHasAperture[otherIdx] as number) !== 0) &&
            !(this.apertureAllowsIdx(idx, otherIdx) && this.apertureAllowsIdx(otherIdx, idx))) {
            continue;
          }
          const forwardAllowed = (this.nodeEnclosed[otherIdx] as number) === 0 && this.wallAllowsIdx(idx, otherIdx);
          const backwardAllowed = !enc && this.wallAllowsIdx(otherIdx, idx);
          if (!forwardAllowed && !backwardAllowed) continue;

          const distance = gap > 0
            ? gap + 1
            : (idxWide || oMaxX - oMinX > 1 || oMaxZ - oMinZ > 1) ? 2 : 1;
          if (distance < 2 || distance > this.maxJumpReach) continue;

          if (!addedWalk) {
            if (forwardAllowed && this.canReachIdx(idx, otherIdx, distance)) {
              this.pushEdgeFast(idx, otherIdx, distance, EDGE_JUMP);
            }
            if (backwardAllowed && this.canReachIdx(otherIdx, idx, distance)) {
              this.pushEdgeFast(otherIdx, idx, distance, EDGE_JUMP);
            }
          }
        }
      }
    }
  }

  public nodeActive(node: CoarseNode, lockIndex: number): boolean {
    const gate = node.gate;
    if (gate === undefined) return true;
    const open = gatesOpen(gate, this.lockStages[lockIndex] as number);
    if (node.kind === 'port') return open;
    if (node.kind === 'door') return !open;
    return open;
  }

  private isIdxActive(idx: number, lockIndex: number): boolean {
    if (lockIndex < 32) return (((this.nodeActiveMask[idx] as number) >>> lockIndex) & 1) !== 0;
    return this.nodeActive(this.nodeList[idx] as CoarseNode, lockIndex);
  }

  private isIdxBehind(idx: number, lockIndex: number): boolean {
    if (lockIndex < 32) return (((this.nodeBehindMask[idx] as number) >>> lockIndex) & 1) !== 0;
    return this.isBehind(lockIndex, this.nodeList[idx] as CoarseNode);
  }

  private markReachedIdx(lockIndex: number, idx: number, parent: number): void {
    const r = this.reached[lockIndex] as Uint8Array;
    if ((r[idx] as number) !== 0) return;
    r[idx] = 1;
    (this.parents[lockIndex] as Int32Array)[idx] = parent;
    this.reachedJournalLock.push(lockIndex);
    this.reachedJournalNode.push(idx);
    if (!this.violations[lockIndex] && this.isIdxBehind(idx, lockIndex)) {
      this.violations[lockIndex] = true;
      this.violationTargets[lockIndex] = idx;
      this.violationJournal.push(lockIndex);
    }
  }

  private isBehind(lockIndex: number, node: CoarseNode): boolean {
    const stage = this.lockStages[lockIndex] as number;
    if (node.zoneId !== undefined) {
      return isBehindSurface({ zoneId: node.zoneId, zoneStage: node.zoneStage }, stage);
    }
    if (node.kind === 'walk' || node.kind === 'port' || node.kind === 'column') {
      return isBehindSurface({ fromStage: node.fromStage, toStage: node.toStage }, stage);
    }
    return false;
  }

  private extendReach(lockIndex: number, edgeStart: number): void {
    if (this.violations[lockIndex] === true) return;
    const reached = this.reached[lockIndex] as Uint8Array;
    const parents = this.parents[lockIndex] as Int32Array;
    const useMask = lockIndex < 32;
    const bit = useMask ? (1 << lockIndex) >>> 0 : 0;
    const queue = this.bfsQueue;
    let tail = 0;

    for (let k = edgeStart; k < this.ejFrom.length; k += 1) {
      const fromIdx = this.ejFrom[k] as number;
      if ((reached[fromIdx] as number) === 0) continue;
      const toArr = this.outTo[fromIdx] as number[];
      const slot = this.ejSlot[k] as number;
      if (slot >= toArr.length) continue;
      const toIdx = toArr[slot] as number;
      if ((reached[toIdx] as number) !== 0) continue;
      const active = useMask
        ? ((this.nodeActiveMask[toIdx] as number) & bit) !== 0
        : this.nodeActive(this.nodeList[toIdx] as CoarseNode, lockIndex);
      if (!active) continue;
      reached[toIdx] = 1;
      parents[toIdx] = fromIdx;
      this.reachedJournalLock.push(lockIndex);
      this.reachedJournalNode.push(toIdx);
      const behind = useMask
        ? ((this.nodeBehindMask[toIdx] as number) & bit) !== 0
        : this.isBehind(lockIndex, this.nodeList[toIdx] as CoarseNode);
      if (behind) {
        this.violations[lockIndex] = true;
        this.violationTargets[lockIndex] = toIdx;
        this.violationJournal.push(lockIndex);
        return;
      }
      queue[tail++] = toIdx;
    }

    for (let head = 0; head < tail; head += 1) {
      const current = queue[head] as number;
      const edges = this.outTo[current] as number[];
      for (let i = 0; i < edges.length; i += 1) {
        const toIdx = edges[i] as number;
        if ((reached[toIdx] as number) !== 0) continue;
        const active = useMask
          ? ((this.nodeActiveMask[toIdx] as number) & bit) !== 0
          : this.nodeActive(this.nodeList[toIdx] as CoarseNode, lockIndex);
        if (!active) continue;
        reached[toIdx] = 1;
        parents[toIdx] = current;
        this.reachedJournalLock.push(lockIndex);
        this.reachedJournalNode.push(toIdx);
        const behind = useMask
          ? ((this.nodeBehindMask[toIdx] as number) & bit) !== 0
          : this.isBehind(lockIndex, this.nodeList[toIdx] as CoarseNode);
        if (behind) {
          this.violations[lockIndex] = true;
          this.violationTargets[lockIndex] = toIdx;
          this.violationJournal.push(lockIndex);
          return;
        }
        queue[tail++] = toIdx;
      }
    }
  }

  public isViolated(lockIndex: number): boolean {
    return this.violations[lockIndex] === true;
  }

  public allLocksIsolated(): boolean {
    for (let i = 0; i < this.violations.length; i += 1) {
      if (this.violations[i] === true) return false;
    }
    return true;
  }

  /** One entrance-to-behind path recorded by the incremental flood. */
  public violationPath(lockIndex: number): string[] {
    const targetIdx = this.violationTargets[lockIndex] ?? -1;
    if (targetIdx < 0) return [];
    const parents = this.parents[lockIndex] as Int32Array;
    const indices = [targetIdx];
    const seen = new Set<number>(indices);
    let current = targetIdx;
    while ((this.nodeIsEntrance[current] as number) === 0) {
      const parent = parents[current] ?? -1;
      if (parent < 0 || seen.has(parent)) return [];
      indices.push(parent);
      seen.add(parent);
      current = parent;
    }
    const path: string[] = new Array(indices.length);
    for (let i = 0; i < indices.length; i += 1) {
      path[i] = (this.nodeList[indices[indices.length - 1 - i] as number] as CoarseNode).id;
    }
    return path;
  }

  public pathTo(lockIndex: number, target: string): string[] {
    const startIdx = this.entranceIndices[0];
    const targetIdx = this.nodeIds.get(target);
    if (startIdx === undefined || targetIdx === undefined) return [];
    const previous = new Int32Array(this.count).fill(-1);
    const seen = new Uint8Array(this.count);
    seen[startIdx] = 1;
    const queue = [startIdx];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as number;
      const edges = this.outTo[current] as number[];
      for (let i = 0; i < edges.length; i += 1) {
        const nextIdx = edges[i] as number;
        if (seen[nextIdx] !== 0 || !this.isIdxActive(nextIdx, lockIndex)) continue;
        seen[nextIdx] = 1;
        previous[nextIdx] = current;
        queue.push(nextIdx);
      }
    }
    if (seen[targetIdx] === 0) return [];
    const rev: string[] = [];
    let cur = targetIdx;
    while (cur !== startIdx) {
      rev.push((this.nodeList[cur] as CoarseNode).id);
      cur = previous[cur] as number;
      if (cur < 0) return [];
    }
    rev.push((this.nodeList[startIdx] as CoarseNode).id);
    return rev.reverse();
  }

  public behindReached(lockIndex: number): CoarseNode[] {
    const result: CoarseNode[] = [];
    const r = this.reached[lockIndex];
    if (r === undefined) return result;
    for (let i = 0; i < this.count; i += 1) {
      if ((r[i] as number) !== 0 && this.isIdxBehind(i, lockIndex)) {
        result.push(this.nodeList[i] as CoarseNode);
      }
    }
    return result;
  }

  public reachedForLock(lockIndex: number): ReadonlySet<string> {
    const set = new Set<string>();
    const r = this.reached[lockIndex];
    if (r === undefined) return set;
    for (let i = 0; i < this.count; i += 1) {
      if ((r[i] as number) !== 0) set.add((this.nodeList[i] as CoarseNode).id);
    }
    return set;
  }

  /** Reachability from the entrance when every lock of `stage` or later is shut. */
  public reachableAtStage(stage: number): Set<string> {
    const result = new Set<string>();
    const startIdx = this.entranceIndices[0];
    if (startIdx === undefined) return result;
    const active = (idx: number): boolean => {
      const node = this.nodeList[idx] as CoarseNode;
      const gate = node.gate;
      if (gate === undefined) return true;
      if (gate.kind === 'shortcut') return false;
      const open = gate.stage < stage;
      if (node.kind === 'port') return open;
      if (node.kind === 'door') return !open;
      return open;
    };
    if (!active(startIdx)) return result;
    const seen = new Uint8Array(this.count);
    seen[startIdx] = 1;
    result.add((this.nodeList[startIdx] as CoarseNode).id);
    const queue = [startIdx];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as number;
      const edges = this.outTo[current] as number[];
      for (let i = 0; i < edges.length; i += 1) {
        const nextIdx = edges[i] as number;
        if (seen[nextIdx] !== 0 || !active(nextIdx)) continue;
        seen[nextIdx] = 1;
        result.add((this.nodeList[nextIdx] as CoarseNode).id);
        queue.push(nextIdx);
      }
    }
    return result;
  }

  private pushWdHeap(state: number, d: number): void {
    let hNodes = this.wdHeapNode;
    let hDist = this.wdHeapDist;
    let pos = this.wdHeapLen;
    if (pos >= hNodes.length) {
      const nextCap = hNodes.length * 2;
      const nn = new Int32Array(nextCap);
      nn.set(hNodes);
      const nd = new Float64Array(nextCap);
      nd.set(hDist);
      this.wdHeapNode = hNodes = nn;
      this.wdHeapDist = hDist = nd;
    }
    this.wdHeapLen = pos + 1;
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if ((hDist[parent] as number) <= d) break;
      hNodes[pos] = hNodes[parent] as number;
      hDist[pos] = hDist[parent] as number;
      pos = parent;
    }
    hNodes[pos] = state;
    hDist[pos] = d;
  }

  /**
   * Weighted walking distance with every lock open. When `openShortcuts` is
   * supplied, shortcut ports outside that set are closed; omitted means all open.
   */
  public walkDistance(from: string, to: string, openShortcuts?: ReadonlySet<string>): number {
    if (from === to) return 0;
    const startIdx = this.nodeIds.get(from);
    const goalIdx = this.nodeIds.get(to);
    if (startIdx === undefined || goalIdx === undefined) return Number.POSITIVE_INFINITY;

    const worldCount = this.count;
    const wd = this.walkingDistances;
    const worldToAttach = wd !== undefined ? this.ensureAttachMaps() : undefined;
    const attachToWorld = this.wdAttachToWorld;
    const totalStates = worldCount + (wd !== undefined ? wd.totalStates : 0);

    if (this.wdStamp.length < totalStates) {
      let cap = this.wdStamp.length > 0 ? this.wdStamp.length : 512;
      while (cap < totalStates) cap *= 2;
      this.wdStamp = new Uint32Array(cap);
      this.wdDist = new Float64Array(cap);
    }

    this.wdStampId = (this.wdStampId + 1) >>> 0;
    if (this.wdStampId === 0) {
      this.wdStamp.fill(0);
      this.wdStampId = 1;
    }
    const stamp = this.wdStampId;
    const wdStamp = this.wdStamp;
    const wdDist = this.wdDist;

    wdStamp[startIdx] = stamp;
    wdDist[startIdx] = 0;
    this.wdHeapLen = 0;
    this.pushWdHeap(startIdx, 0);

    const dimsX = this.dimsX;
    const dimsZ = this.dimsZ;
    const nodeKind = this.nodeKind;
    const nodeList = this.nodeList;
    const wdPlanes = wd?.planes;

    while (this.wdHeapLen > 0) {
      const hNodes = this.wdHeapNode;
      const hDist = this.wdHeapDist;
      const current = hNodes[0] as number;
      const best = hDist[0] as number;
      const newLen = this.wdHeapLen - 1;
      this.wdHeapLen = newLen;
      if (newLen > 0) {
        const lastNode = hNodes[newLen] as number;
        const lastDist = hDist[newLen] as number;
        let pos = 0;
        const half = newLen >> 1;
        while (pos < half) {
          let left = (pos << 1) + 1;
          const right = left + 1;
          if (right < newLen && (hDist[right] as number) < (hDist[left] as number)) {
            left = right;
          }
          if ((hDist[left] as number) >= lastDist) break;
          hNodes[pos] = hNodes[left] as number;
          hDist[pos] = hDist[left] as number;
          pos = left;
        }
        hNodes[pos] = lastNode;
        hDist[pos] = lastDist;
      }

      if (wdStamp[current] === stamp && best !== wdDist[current]) continue;
      if (current === goalIdx) return best;

      if (current < worldCount) {
        const kind = nodeKind[current] as number;
        if (kind === KIND_DOOR || kind === KIND_SOLID) continue;

        const toArr = this.outTo[current] as number[];
        const wArr = this.outWeight[current] as number[];
        const fArr = this.outFlags[current] as number[];
        for (let i = 0; i < toArr.length; i += 1) {
          const flags = fArr[i] as number;
          const kindCode = flags & 3;
          if ((kindCode !== EDGE_WALK && kindCode !== EDGE_DROP) ||
            (flags & FLAG_REACH_ONLY) !== 0 ||
            (flags & FLAG_MEASURED) === 0) continue;
          const targetIdx = toArr[i] as number;
          const tKind = nodeKind[targetIdx] as number;
          if (tKind === KIND_DOOR || tKind === KIND_SOLID || tKind === KIND_BASE) continue;
          const tGate = (nodeList[targetIdx] as CoarseNode).gate;
          if (tGate !== undefined && tGate.kind === 'shortcut' && openShortcuts !== undefined &&
            !openShortcuts.has(tGate.edgeId)) continue;
          const next = best + (wArr[i] as number);
          if (wdStamp[targetIdx] !== stamp || next < (wdDist[targetIdx] as number)) {
            wdStamp[targetIdx] = stamp;
            wdDist[targetIdx] = next;
            this.pushWdHeap(targetIdx, next);
          }
        }

        if (wd !== undefined && worldToAttach !== undefined) {
          const aIdx = worldToAttach[current] as number;
          if (aIdx >= 0) {
            const pIdx = wd.attachmentPlane[aIdx] as number;
            const local = wd.attachmentLocal[aIdx] as number;
            const plane = (wdPlanes as WalkingPlaneRuntime[])[pIdx] as WalkingPlaneRuntime;
            if ((plane.blocked[local] as number) === 0) {
              const s = worldCount + plane.planeOffset + local;
              if (wdStamp[s] !== stamp || best < (wdDist[s] as number)) {
                wdStamp[s] = stamp;
                wdDist[s] = best;
                this.pushWdHeap(s, best);
              }
            }
          }
        }
      } else {
        const wdModel = wd as WalkingDistanceModel;
        const planes = wdPlanes as WalkingPlaneRuntime[];
        const cellState = current - worldCount;
        const pIdx = wdModel.stateToPlane[cellState] as number;
        const local = wdModel.stateToLocal[cellState] as number;
        const plane = planes[pIdx] as WalkingPlaneRuntime;

        const attachHere = plane.attachmentsByCode[local];
        if (attachHere !== undefined) {
          for (let i = 0; i < attachHere.length; i += 1) {
            const targetIdx = attachToWorld[attachHere[i] as number] as number;
            if (targetIdx < 0) continue;
            const tKind = nodeKind[targetIdx] as number;
            if (tKind === KIND_DOOR || tKind === KIND_SOLID || tKind === KIND_BASE) continue;
            const tGate = (nodeList[targetIdx] as CoarseNode).gate;
            if (tGate !== undefined && tGate.kind === 'shortcut' && openShortcuts !== undefined &&
              !openShortcuts.has(tGate.edgeId)) continue;
            if (wdStamp[targetIdx] !== stamp || best < (wdDist[targetIdx] as number)) {
              wdStamp[targetIdx] = stamp;
              wdDist[targetIdx] = best;
              this.pushWdHeap(targetIdx, best);
            }
          }
        }

        const spanX = plane.spanX;
        const lz = Math.floor(local / spanX);
        const lx = local - lz * spanX;
        const x = plane.minX + lx;
        const z = plane.minZ + lz;
        const nextDist = best + 1;
        const compat = plane.compatiblePlanes;

        for (let dir = 0; dir < 4; dir += 1) {
          const nextX = dir === 0 ? x + 1 : dir === 1 ? x - 1 : x;
          const nextZ = dir === 2 ? z + 1 : dir === 3 ? z - 1 : z;
          if (nextX < 0 || nextZ < 0 || nextX >= dimsX || nextZ >= dimsZ) continue;

          const nextLx = nextX - plane.minX;
          const nextLz = nextZ - plane.minZ;
          if (nextLx >= 0 && nextLz >= 0 && nextLx < spanX && nextLz < plane.spanZ) {
            const nextLocal = nextLz * spanX + nextLx;
            if ((plane.present[nextLocal] as number) !== 0 && (plane.blocked[nextLocal] as number) === 0) {
              const s = worldCount + plane.planeOffset + nextLocal;
              if ((wdStamp[s] !== stamp || nextDist < (wdDist[s] as number)) &&
                wdModel.joinableIdx(plane, local, plane, nextLocal)) {
                wdStamp[s] = stamp;
                wdDist[s] = nextDist;
                this.pushWdHeap(s, nextDist);
              }
            }
          }

          for (let ci = 0; ci < compat.length; ci += 1) {
            const otherPlane = planes[compat[ci] as number] as WalkingPlaneRuntime;
            if (nextX < otherPlane.minX || nextX > otherPlane.maxX ||
              nextZ < otherPlane.minZ || nextZ > otherPlane.maxZ) continue;
            const oLocal = (nextZ - otherPlane.minZ) * otherPlane.spanX + (nextX - otherPlane.minX);
            if ((otherPlane.present[oLocal] as number) === 0 || (otherPlane.blocked[oLocal] as number) !== 0) continue;
            const s = worldCount + otherPlane.planeOffset + oLocal;
            if ((wdStamp[s] !== stamp || nextDist < (wdDist[s] as number)) &&
              wdModel.joinableIdx(plane, local, otherPlane, oLocal)) {
              wdStamp[s] = stamp;
              wdDist[s] = nextDist;
              this.pushWdHeap(s, nextDist);
            }
          }
        }
      }
    }
    return Number.POSITIVE_INFINITY;
  }

  /** Candidate faces in jump range, queried through the same chunk index as flood edges. */
  public nodesNear(
    box: Pick<CoarseNode, 'minX' | 'minZ' | 'maxX' | 'maxZ'>,
    minY: number,
    maxY: number,
  ): CoarseNode[] {
    const result: CoarseNode[] = [];
    this.queryId += 1;
    if (this.queryId === 0) {
      this.queryStamp.fill(0);
      this.queryId = 1;
    }
    const qid = this.queryId;
    const minX = box.minX - this.maxJumpReach > 0 ? box.minX - this.maxJumpReach : 0;
    const minZ = box.minZ - this.maxJumpReach > 0 ? box.minZ - this.maxJumpReach : 0;
    const maxX = box.maxX + this.maxJumpReach < this.dimsX ? box.maxX + this.maxJumpReach : this.dimsX;
    const maxZ = box.maxZ + this.maxJumpReach < this.dimsZ ? box.maxZ + this.maxJumpReach : this.dimsZ;

    const firstX = Math.max(0, Math.floor(minX / COARSE_CHUNK_SIZE));
    const lastX = Math.min(this.chunksX - 1, Math.floor((maxX - 1) / COARSE_CHUNK_SIZE));
    const firstZ = Math.max(0, Math.floor(minZ / COARSE_CHUNK_SIZE));
    const lastZ = Math.floor((maxZ - 1) / COARSE_CHUNK_SIZE);

    for (let cz = firstZ; cz <= lastZ; cz += 1) {
      const rowOffset = this.chunksX * cz;
      for (let cx = firstX; cx <= lastX; cx += 1) {
        const bucket = this.chunkBuckets[cx + rowOffset];
        if (bucket === undefined) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi] as number;
          if (this.queryStamp[idx] === qid ||
            (this.nodeYTop[idx] as number) < minY ||
            (this.nodeY[idx] as number) > maxY) continue;
          this.queryStamp[idx] = qid;
          result.push(this.nodeList[idx] as CoarseNode);
        }
      }
    }
    return result;
  }

  public edgesFrom(from: string): readonly CoarseEdge[] {
    const idx = this.nodeIds.get(from);
    if (idx === undefined) return [];
    const toArr = this.outTo[idx] as number[];
    const wArr = this.outWeight[idx] as number[];
    const fArr = this.outFlags[idx] as number[];
    const out: CoarseEdge[] = new Array(toArr.length);
    for (let i = 0; i < toArr.length; i += 1) {
      out[i] = this.materializeEdge(toArr[i] as number, wArr[i] as number, fArr[i] as number);
    }
    return out;
  }

  public nodeId(id: string): string | undefined {
    return this.nodeIds.has(id) ? id : undefined;
  }
}

/** Horizontal gap between two node footprints, in empty cells. */
export function coarseHorizontalGap(
  left: Pick<CoarseNode, 'minX' | 'minZ' | 'maxX' | 'maxZ'>,
  right: Pick<CoarseNode, 'minX' | 'minZ' | 'maxX' | 'maxZ'>,
): number {
  return Math.max(
    0,
    left.minX - right.maxX,
    right.minX - left.maxX,
    left.minZ - right.maxZ,
    right.minZ - left.maxZ,
  );
}

/**
 * Minimum Chebyshev distance between a standing cell of `left` and a distinct
 * standing cell of `right`. Boxes that overlap can still be jumped between when
 * either face spans more than one cell (stand two cells away, jump across).
 */
export function coarseJumpDistance(
  left: Pick<CoarseNode, 'minX' | 'minZ' | 'maxX' | 'maxZ'>,
  right: Pick<CoarseNode, 'minX' | 'minZ' | 'maxX' | 'maxZ'>,
): number {
  const gap = coarseHorizontalGap(left, right);
  if (gap > 0) return gap + 1;
  const leftWide = left.maxX - left.minX > 1 || left.maxZ - left.minZ > 1;
  const rightWide = right.maxX - right.minX > 1 || right.maxZ - right.minZ > 1;
  return leftWide || rightWide ? 2 : 1;
}

export function canCoarselyReach(
  source: Pick<CoarseNode, 'y' | 'yTop' | 'minX' | 'minZ' | 'maxX' | 'maxZ' | 'aperture'>,
  target: Pick<CoarseNode, 'y' | 'yTop' | 'minX' | 'minZ' | 'maxX' | 'maxZ' | 'aperture'>,
  agent: AgentSpec,
  units: LayoutUnits = DEFAULT_UNITS,
): boolean {
  if (!apertureAllows(source, target) || !apertureAllows(target, source)) return false;
  const sLo = source.y;
  const sHi = source.yTop ?? source.y;
  const tLo = target.y;
  const tHi = target.yTop ?? target.y;
  const lo = Math.max(tLo, sLo - agent.maxDropLayers);
  const hi = Math.min(tHi, sHi + agent.jumpLayers);
  if (lo > hi) return false;
  const distance = coarseJumpDistance(source, target);
  if (distance < 2) return true;
  const bestDrop = Math.max(0, Math.min(agent.maxDropLayers, sHi - tLo));
  return distance <= reach(bestDrop, agent, units);
}
