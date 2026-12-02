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
  cells: Array<CoarseWalkingCell | undefined>;
  blocked: Uint8Array;
  connectors: ReadonlyMap<string, CoarsePlaneConnector>;
  attachments: readonly CoarsePlaneAttachment[];
  attachmentsById: ReadonlyMap<string, CoarsePlaneAttachment>;
  attachmentsByCode: ReadonlyMap<number, readonly CoarsePlaneAttachment[]>;
  cache: Map<string, Map<string, number>>;
}

/** Grid-exact distances derived from coarse solids, never from the final voxel grid. */
class WalkingDistanceModel {
  private readonly planes: WalkingPlaneRuntime[];
  private readonly dimsX: number;
  private readonly dimsZ: number;
  private readonly gridSize: number;
  private readonly stepLayers: number;
  /** Connector declarations merged across planes; they describe the same edge. */
  private readonly connectors: ReadonlyMap<string, CoarsePlaneConnector>;
  private readonly attachmentCount: number;
  private readonly attachmentPlanes = new Map<string, number>();

  public constructor(
    planes: readonly CoarseWalkingPlane[],
    obstacles: readonly CoarseObstacle[],
    headroom: number,
    dimsX: number,
    dimsZ: number,
    stepLayers: number,
  ) {
    this.dimsX = dimsX;
    this.dimsZ = dimsZ;
    this.gridSize = dimsX * dimsZ;
    this.stepLayers = stepLayers;
    const connectorRegistry = new Map<string, CoarsePlaneConnector>();
    for (const plane of planes) {
      for (const connector of plane.connectors ?? []) connectorRegistry.set(connector.id, connector);
    }
    this.connectors = connectorRegistry;
    this.attachmentCount = planes.reduce((sum, plane) => sum + plane.attachments.length, 0);
    this.planes = planes.map((plane) => {
      const cells: Array<CoarseWalkingCell | undefined> = new Array(dimsX * dimsZ);
      for (const cell of plane.cells) cells[cell.x + dimsX * cell.z] = cell;
      const blocked = new Uint8Array(dimsX * dimsZ);
      for (const obstacle of obstacles) {
        if (obstacle.door === true || obstacle.maxY <= plane.y || obstacle.minY >= plane.y + headroom) continue;
        for (let z = obstacle.minZ; z < obstacle.maxZ; z += 1) {
          for (let x = obstacle.minX; x < obstacle.maxX; x += 1) {
            const code = x + dimsX * z;
            if (cells[code] !== undefined) blocked[code] = 1;
          }
        }
      }
      for (const attachment of plane.attachments) {
        if (cells[attachment.x + dimsX * attachment.z] === undefined) {
          throw new Error(`Walking plane ${plane.id} lacks attachment ${attachment.id} at ${attachment.x},${attachment.z}.`);
        }
      }
      const attachmentsByCode = new Map<number, CoarsePlaneAttachment[]>();
      for (const attachment of plane.attachments) {
        const code = attachment.x + dimsX * attachment.z;
        const attachments = attachmentsByCode.get(code) ?? [];
        attachments.push(attachment);
        attachmentsByCode.set(code, attachments);
      }
      return {
        y: plane.y,
        cells,
        blocked,
        connectors: new Map((plane.connectors ?? []).map((connector) => [connector.id, connector])),
        attachments: plane.attachments,
        attachmentsById: new Map(plane.attachments.map((attachment) => [attachment.id, attachment])),
        attachmentsByCode,
        cache: new Map(),
      };
    });
    this.planes.forEach((plane, index) => {
      for (const attachment of plane.attachments) this.attachmentPlanes.set(attachment.id, index);
    });
  }

  private joinable(
    left: CoarseWalkingCell,
    right: CoarseWalkingCell,
    connectors: ReadonlyMap<string, CoarsePlaneConnector>,
  ): boolean {
    const leftIds = left.connectorIds ?? [];
    const rightIds = right.connectorIds ?? [];
    if (leftIds.length === 0 && rightIds.length === 0) {
      return left.zoneId === undefined || right.zoneId === undefined || left.zoneId === right.zoneId;
    }
    const shared = leftIds.some((id) => rightIds.includes(id));
    if (shared) return true;
    for (const id of leftIds) {
      const connector = connectors.get(id);
      if (connector !== undefined && right.zoneId !== undefined &&
        (connector.from === right.zoneId || connector.to === right.zoneId)) return true;
    }
    for (const id of rightIds) {
      if (leftIds.includes(id)) continue;
      const connector = connectors.get(id);
      if (connector !== undefined && left.zoneId !== undefined &&
        (connector.from === left.zoneId || connector.to === left.zoneId)) return true;
    }
    return false;
  }

  public edges(from: string): ReadonlyMap<string, number> {
    const index = this.attachmentPlanes.get(from);
    if (index === undefined) return EMPTY_DISTANCES;
    const plane = this.planes[index] as WalkingPlaneRuntime;
    const cached = plane.cache.get(from);
    if (cached !== undefined) return cached;
    const source = plane.attachmentsById.get(from) as CoarsePlaneAttachment;
    // Walking distance spans height planes: the voxel graph lets a capsule step
    // between horizontally adjacent standing cells up to `stepLayers` apart
    // (base terrain to a raised Zone floor included), so the distance model must
    // take the same steps. Flooding one plane at a time overestimated every
    // route that steps down to the base and back up (RIN-414 F3).
    const stride = this.gridSize;
    const distances = new Int32Array(stride * this.planes.length);
    distances.fill(-1);
    let remaining = this.attachmentCount - 1;
    const result = new Map<string, number>();
    const sourceCode = source.x + this.dimsX * source.z;
    if (plane.blocked[sourceCode] === 0) {
      const startNode = index * stride + sourceCode;
      const queue = [startNode];
      distances[startNode] = 0;
      for (let cursor = 0; cursor < queue.length; cursor += 1) {
        const node = queue[cursor] as number;
        const planeIndex = Math.floor(node / stride);
        const code = node % stride;
        const currentPlane = this.planes[planeIndex] as WalkingPlaneRuntime;
        const x = code % this.dimsX;
        const z = Math.floor(code / this.dimsX);
        const distance = distances[node] as number;
        for (const attachment of currentPlane.attachmentsByCode.get(code) ?? []) {
          if (attachment.id === from) continue;
          result.set(attachment.id, distance);
          remaining -= 1;
        }
        if (remaining === 0) break;
        const currentCell = currentPlane.cells[code] as CoarseWalkingCell;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const nextX = x + dx;
          const nextZ = z + dz;
          if (nextX < 0 || nextZ < 0 || nextX >= this.dimsX || nextZ >= this.dimsZ) continue;
          const nextCode = nextX + this.dimsX * nextZ;
          const nextCell = currentPlane.cells[nextCode];
          if (nextCell !== undefined && currentPlane.blocked[nextCode] === 0 &&
            (distances[planeIndex * stride + nextCode] as number) < 0 &&
            this.joinable(currentCell, nextCell, currentPlane.connectors)) {
            distances[planeIndex * stride + nextCode] = distance + 1;
            queue.push(planeIndex * stride + nextCode);
          }
          for (let other = 0; other < this.planes.length; other += 1) {
            if (other === planeIndex) continue;
            const otherPlane = this.planes[other] as WalkingPlaneRuntime;
            if (Math.abs(otherPlane.y - currentPlane.y) > this.stepLayers) continue;
            const otherCell = otherPlane.cells[nextCode];
            if (otherCell === undefined || otherPlane.blocked[nextCode] !== 0 ||
              (distances[other * stride + nextCode] as number) >= 0 ||
              !this.joinable(currentCell, otherCell, this.connectors)) continue;
            distances[other * stride + nextCode] = distance + 1;
            queue.push(other * stride + nextCode);
          }
        }
      }
    }
    plane.cache.set(from, result);
    return result;
  }
}

const EMPTY_DISTANCES = new Map<string, number>();

interface DistanceEntry {
  id: string;
  distance: number;
}

function pushDistance(queue: DistanceEntry[], entry: DistanceEntry): void {
  queue.push(entry);
  let index = queue.length - 1;
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if ((queue[parent] as DistanceEntry).distance <= entry.distance) break;
    queue[index] = queue[parent] as DistanceEntry;
    index = parent;
  }
  queue[index] = entry;
}

function popDistance(queue: DistanceEntry[]): DistanceEntry | undefined {
  const first = queue[0];
  if (first === undefined) return undefined;
  const last = queue.pop() as DistanceEntry;
  if (queue.length === 0) return first;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= queue.length) break;
    const right = left + 1;
    const child = right < queue.length && (queue[right] as DistanceEntry).distance < (queue[left] as DistanceEntry).distance
      ? right
      : left;
    if ((queue[child] as DistanceEntry).distance >= last.distance) break;
    queue[index] = queue[child] as DistanceEntry;
    index = child;
  }
  queue[index] = last;
  return first;
}

export interface CoarseFragment {
  nodes: readonly CoarseNode[];
  edges: ReadonlyArray<{ from: string; edge: CoarseEdge }>;
}

export interface CoarseLock {
  id: string;
  /** Stage of the zone this lock protects. */
  stage: number;
}

export interface CoarseCheckpoint {
  nodes: number;
  reached: number;
  violations: number;
}

interface MutableEdge extends CoarseEdge {}

const COARSE_CHUNK_SIZE = 3;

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
  private readonly agent: AgentSpec;
  private readonly units: LayoutUnits;
  private readonly dimsX: number;
  private readonly dimsZ: number;
  private readonly adjacency = new Map<string, Map<string, MutableEdge>>();
  /** Spatial index over 3x3 cell chunks; nodes span every chunk of their bbox. */
  private readonly chunkIndex: Array<Set<CoarseNode> | undefined>;
  private readonly queryMarks = new WeakMap<CoarseNode, number>();
  private queryId = 0;
  private readonly chunksX: number;
  private readonly reached: Set<string>[];
  private readonly parents: Array<Map<string, string | undefined>>;
  private readonly violations: boolean[];
  private readonly violationTargets: Array<string | undefined>;
  private readonly maxJumpReach: number;
  private readonly autoConnect: boolean;
  private nodeJournal: string[] = [];
  private reachedJournal: Array<[number, string]> = [];
  private violationJournal: number[] = [];
  private walkingDistances?: WalkingDistanceModel;

  public constructor(
    dims: { x: number; z: number },
    locks: readonly CoarseLock[],
    agent: AgentSpec,
    units: LayoutUnits = DEFAULT_UNITS,
    autoConnect = true,
  ) {
    this.dimsX = dims.x;
    this.dimsZ = dims.z;
    this.chunksX = Math.ceil(dims.x / COARSE_CHUNK_SIZE);
    this.chunkIndex = new Array(this.chunksX * Math.ceil(dims.z / COARSE_CHUNK_SIZE));
    this.locks = locks;
    this.agent = agent;
    this.units = units;
    this.reached = locks.map(() => new Set<string>());
    this.parents = locks.map(() => new Map<string, string | undefined>());
    this.violations = locks.map(() => false);
    this.violationTargets = locks.map(() => undefined);
    this.maxJumpReach = reach(agent.maxDropLayers, agent, units);
    this.autoConnect = autoConnect;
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
  }

  public begin(): CoarseCheckpoint {
    return {
      nodes: this.nodeJournal.length,
      reached: this.reachedJournal.length,
      violations: this.violationJournal.length,
    };
  }

  public rollback(checkpoint: CoarseCheckpoint): void {
    while (this.violationJournal.length > checkpoint.violations) {
      const index = this.violationJournal.pop() as number;
      this.violations[index] = false;
      this.violationTargets[index] = undefined;
    }
    while (this.reachedJournal.length > checkpoint.reached) {
      const entry = this.reachedJournal.pop() as [number, string];
      this.reached[entry[0]]?.delete(entry[1]);
      this.parents[entry[0]]?.delete(entry[1]);
    }
    while (this.nodeJournal.length > checkpoint.nodes) {
      const id = this.nodeJournal.pop() as string;
      this.removeNode(id);
    }
  }

  private removeNode(id: string): void {
    const node = this.nodes.get(id);
    if (node === undefined) return;
    const outgoing = this.adjacency.get(id);
    if (outgoing !== undefined) {
      for (const to of outgoing.keys()) {
        const back = this.adjacency.get(to);
        if (back !== undefined) {
          back.delete(id);
          if (back.size === 0) this.adjacency.delete(to);
        }
      }
      this.adjacency.delete(id);
    }
    this.forEachChunk(node.minX, node.minZ, node.maxX, node.maxZ, (key) => {
      const bucket = this.chunkIndex[key];
      if (bucket === undefined) return;
      bucket.delete(node);
      if (bucket.size === 0) this.chunkIndex[key] = undefined;
    });
    this.nodes.delete(id);
  }

  private insertNode(draft: CoarseNodeDraft, prepared = false): CoarseNode {
    if (this.nodes.has(draft.id)) throw new Error(`Duplicate coarse node ${draft.id}.`);
    if (draft.gate !== undefined && draft.kind !== 'port' && draft.kind !== 'door' && draft.kind !== 'column') {
      throw new Error(`Coarse node ${draft.id} cannot carry a gate on kind ${draft.kind}.`);
    }
    const node = prepared ? draft as CoarseNode : { ...draft, enclosed: draft.enclosed === true };
    this.nodes.set(node.id, node);
    this.nodeJournal.push(node.id);
    this.forEachChunk(node.minX, node.minZ, node.maxX, node.maxZ, (key) => {
      const bucket = this.chunkIndex[key];
      if (bucket === undefined) this.chunkIndex[key] = new Set([node]);
      else bucket.add(node);
    });
    return node;
  }

  public addNode(draft: CoarseNodeDraft): CoarseNode {
    const node = this.insertNode(draft);
    const created = this.autoConnect ? this.connect(node) : [];
    if (node.entrance === true) {
      this.seedEntrance();
    }
    for (let index = 0; index < this.locks.length; index += 1) {
      this.extendReach(index, created);
    }
    return node;
  }

  /** A lock-free world with identical geometry, used to build a pure template fragment. */
  public createFragmentBuilder(): CoarseWorld {
    return new CoarseWorld({ x: this.dimsX, z: this.dimsZ }, [], this.agent, this.units, this.autoConnect);
  }

  public fragment(): CoarseFragment {
    const edges: Array<{ from: string; edge: CoarseEdge }> = [];
    for (const [from, bucket] of this.adjacency) {
      for (const edge of bucket.values()) edges.push({ from, edge });
    }
    return {
      nodes: [...this.nodes.values()],
      edges,
    };
  }

  /** Append an immutable cached template, then compute edges to the existing world. */
  public appendFragment(fragment: CoarseFragment): void {
    const internal = new Set(fragment.nodes.map((node) => node.id));
    for (const id of internal) {
      if (this.nodes.has(id)) throw new Error(`Duplicate coarse node ${id}.`);
    }
    const inserted = fragment.nodes.map((node) => this.insertNode(node, true));
    const created: Array<[string, MutableEdge]> = [];
    for (const { from, edge } of fragment.edges) {
      const added = this.ensureEdge(from, edge.to, edge.weight, edge.kind, edge.reachOnly, edge);
      if (added !== undefined) created.push([from, added]);
    }
    for (const node of inserted) {
      if (this.autoConnect) created.push(...this.connect(node, internal));
    }
    if (inserted.some((node) => node.entrance === true)) this.seedEntrance();
    for (let index = 0; index < this.locks.length; index += 1) {
      this.extendReach(index, created);
    }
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
    if (!this.nodes.has(from) || !this.nodes.has(to)) {
      throw new Error(`Cannot link missing coarse nodes ${from} -> ${to}.`);
    }
    const created = this.replaceEdge(from, to, weight, kind, reachOnly);
    if (both) created.push(...this.replaceEdge(to, from, weight, kind, reachOnly));
    for (let index = 0; index < this.locks.length; index += 1) {
      this.extendReach(index, created);
    }
  }

  private seedEntrance(): void {
    for (let index = 0; index < this.locks.length; index += 1) {
      for (const node of this.nodes.values()) {
        if (node.entrance !== true) continue;
        if (!this.nodeActive(node, index)) continue;
        this.markReached(index, node.id);
      }
    }
  }

  private replaceEdge(
    from: string,
    to: string,
    weight: number,
    kind: 'walk' | 'jump' | 'drop',
    reachOnly: boolean,
  ): Array<[string, MutableEdge]> {
    const edge: MutableEdge = { to, weight, kind, reachOnly, measured: true };
    const bucket = this.adjacency.get(from);
    if (bucket === undefined) this.adjacency.set(from, new Map([[to, edge]]));
    else bucket.set(to, edge);
    return [[from, edge]];
  }

  private addEdge(
    from: string,
    to: string,
    weight: number,
    kind: 'walk' | 'jump' | 'drop',
    reachOnly: boolean,
  ): Array<[string, MutableEdge]> {
    const edge = this.ensureEdge(from, to, weight, kind, reachOnly);
    return edge === undefined ? [] : [[from, edge]];
  }

  private forEachChunk(minX: number, minZ: number, maxX: number, maxZ: number, visit: (key: number) => void): void {
    const firstX = Math.max(0, Math.floor(minX / COARSE_CHUNK_SIZE));
    const lastX = Math.min(this.chunksX - 1, Math.floor((maxX - 1) / COARSE_CHUNK_SIZE));
    const firstZ = Math.max(0, Math.floor(minZ / COARSE_CHUNK_SIZE));
    const lastZ = Math.floor((maxZ - 1) / COARSE_CHUNK_SIZE);
    for (let z = firstZ; z <= lastZ; z += 1) {
      for (let x = firstX; x <= lastX; x += 1) visit(x + this.chunksX * z);
    }
  }

  private connect(node: CoarseNode, excluded?: ReadonlySet<string>): Array<[string, MutableEdge]> {
    const created: Array<[string, MutableEdge]> = [];
    const expand = Math.max(1, this.maxJumpReach);
    this.queryId += 1;
    const queryId = this.queryId;
    const connectCandidate = (other: CoarseNode): void => {
      if (other === node || excluded?.has(other.id) === true || this.queryMarks.get(other) === queryId) return;
      this.queryMarks.set(other, queryId);
      if (node.kind === 'base' && other.kind === 'base') return;
      const touching = coarseHorizontalGap(node, other) === 0;
      if (touching && node.y === other.y && this.walkAdjacencyAllowed(node, other)) {
        created.push(...this.addEdge(node.id, other.id, 1, 'walk', false));
        created.push(...this.addEdge(other.id, node.id, 1, 'walk', false));
      }
      const apertureAllowed = this.apertureAllows(node, other) && this.apertureAllows(other, node);
      const forwardAllowed = apertureAllowed && !other.enclosed && this.wallAllows(node, other);
      const backwardAllowed = apertureAllowed && !node.enclosed && this.wallAllows(other, node);
      if (!forwardAllowed && !backwardAllowed) return;
      const distance = coarseJumpDistance(node, other);
      if (distance < 2 || distance > this.maxJumpReach) return;
      if (forwardAllowed && canCoarselyReach(node, other, this.agent, this.units)) {
        created.push(...this.addEdge(node.id, other.id, distance, 'jump', false));
      }
      if (backwardAllowed && canCoarselyReach(other, node, this.agent, this.units)) {
        created.push(...this.addEdge(other.id, node.id, distance, 'jump', false));
      }
    };
    this.forEachChunk(
      Math.max(0, node.minX - expand),
      Math.max(0, node.minZ - expand),
      Math.min(this.dimsX, node.maxX + expand),
      Math.min(this.dimsZ, node.maxZ + expand),
      (key) => {
        for (const other of this.chunkIndex[key] ?? []) connectCandidate(other);
      },
    );
    return created;
  }

  private walkAdjacencyAllowed(left: CoarseNode, right: CoarseNode): boolean {
    if (left.kind === 'column' || right.kind === 'column') return false;
    if (left.kind === 'port' || right.kind === 'port') return false;
    if (left.kind === 'zone' || right.kind === 'zone') return false;
    if (left.kind === 'base' || right.kind === 'base') return false;
    // Match G_min's joinable rule: touching pieces of different connectors do
    // not become a walking edge merely because their surfaces share a side.
    return left.edgeId !== undefined && left.edgeId === right.edgeId;
  }

  private apertureAllows(node: CoarseNode, other: CoarseNode): boolean {
    return apertureAllows(node, other);
  }

  /**
   * A courtyard perimeter wall is solid except at its openings: an exterior jump
   * may only land on the standing face from inside the ring, from a source tall
   * enough to clear the wall top, or through one of the declared port openings.
   */
  private wallAllows(source: CoarseNode, target: CoarseNode): boolean {
    const wall = target.wall;
    if (wall === undefined) return true;
    if (source.ownerId === target.ownerId) return true;
    // Touching the ring from outside is not being inside it: only a face with
    // positive-area overlap with the Zone footprint counts as inside or on an
    // opening. A connector body standing against the wall must still use the
    // opening test below.
    if (source.minX < wall.maxX && source.maxX > wall.minX &&
      source.minZ < wall.maxZ && source.maxZ > wall.minZ) return true;
    if ((source.yTop ?? source.y) + this.agent.jumpLayers >= wall.top) return true;
    return wall.openings.some((cell) => canCoarselyReach(
      source,
      { y: target.y, minX: cell.x, minZ: cell.z, maxX: cell.x + 1, maxZ: cell.z + 1 },
      this.agent,
      this.units,
    ));
  }

  private ensureEdge(
    from: string,
    to: string,
    weight: number,
    kind: 'walk' | 'jump' | 'drop',
    reachOnly: boolean,
    prepared?: MutableEdge,
  ): MutableEdge | undefined {
    const bucket = this.adjacency.get(from);
    if (bucket?.has(to) === true) return undefined;
    const edge = prepared ?? { to, weight, kind, reachOnly };
    if (bucket === undefined) this.adjacency.set(from, new Map([[to, edge]]));
    else bucket.set(to, edge);
    return edge;
  }

  public nodeActive(node: CoarseNode, lockIndex: number): boolean {
    const gate = node.gate;
    if (gate === undefined) return true;
    const open = gatesOpen(gate, (this.locks[lockIndex] as CoarseLock).stage);
    if (node.kind === 'port') return open;
    if (node.kind === 'door') return !open;
    return open;
  }

  private markReached(lockIndex: number, id: string, parent?: string): void {
    const set = this.reached[lockIndex] as Set<string>;
    if (set.has(id)) return;
    set.add(id);
    (this.parents[lockIndex] as Map<string, string | undefined>).set(id, parent);
    this.reachedJournal.push([lockIndex, id]);
    if (this.isBehind(lockIndex, this.nodes.get(id) as CoarseNode) && !this.violations[lockIndex]) {
      this.violations[lockIndex] = true;
      this.violationTargets[lockIndex] = id;
      this.violationJournal.push(lockIndex);
    }
  }

  private isBehind(lockIndex: number, node: CoarseNode): boolean {
    const stage = (this.locks[lockIndex] as CoarseLock).stage;
    if (node.zoneId !== undefined) {
      return isBehindSurface({ zoneId: node.zoneId, zoneStage: node.zoneStage }, stage);
    }
    if (node.kind === 'walk' || node.kind === 'port' || node.kind === 'column') {
      return isBehindSurface({ fromStage: node.fromStage, toStage: node.toStage }, stage);
    }
    return false;
  }

  private extendReach(lockIndex: number, created: ReadonlyArray<[string, MutableEdge]>): void {
    // The verdict for this lock is already known: further expansion cannot
    // change it, and the embed search is about to roll the candidate back.
    if (this.violations[lockIndex] === true) return;
    const queue: string[] = [];
    const reached = this.reached[lockIndex] as Set<string>;
    const enqueue = (id: string, parent: string): void => {
      const node = this.nodes.get(id);
      if (node === undefined || !this.nodeActive(node, lockIndex)) return;
      if (reached.has(id)) return;
      this.markReached(lockIndex, id, parent);
      queue.push(id);
    };
    for (const [from, edge] of created) {
      if (!reached.has(from)) continue;
      enqueue(edge.to, from);
    }
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      if (this.isViolated(lockIndex)) return;
      const current = queue[cursor] as string;
      for (const edge of this.adjacency.get(current)?.values() ?? []) {
        enqueue(edge.to, current);
      }
    }
  }

  public isViolated(lockIndex: number): boolean {
    return this.violations[lockIndex] === true;
  }

  public allLocksIsolated(): boolean {
    return this.violations.every((value) => !value);
  }

  /** One entrance-to-behind path recorded by the incremental flood. */
  public violationPath(lockIndex: number): string[] {
    const target = this.violationTargets[lockIndex];
    if (target === undefined) return [];
    const parents = this.parents[lockIndex] as Map<string, string | undefined>;
    const path = [target];
    const seen = new Set(path);
    while (this.nodes.get(path[0] as string)?.entrance !== true) {
      const parent = parents.get(path[0] as string);
      if (parent === undefined || seen.has(parent)) return [];
      path.unshift(parent);
      seen.add(parent);
    }
    return path;
  }

  public pathTo(lockIndex: number, target: string): string[] {
    const start = [...this.nodes.values()].find((node) => node.entrance === true);
    if (start === undefined || !this.nodes.has(target)) return [];
    const previous = new Map<string, string>();
    const seen = new Set<string>([start.id]);
    const queue = [start.id];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as string;
      for (const edge of this.adjacency.get(current)?.values() ?? []) {
        const next = this.nodes.get(edge.to);
        if (next === undefined || seen.has(next.id) || !this.nodeActive(next, lockIndex)) continue;
        seen.add(next.id);
        previous.set(next.id, current);
        queue.push(next.id);
      }
    }
    if (!seen.has(target)) return [];
    const path = [target];
    while (path[0] !== start.id) {
      const parent = previous.get(path[0] as string);
      if (parent === undefined) return [];
      path.unshift(parent);
    }
    return path;
  }

  public behindReached(lockIndex: number): CoarseNode[] {
    const result: CoarseNode[] = [];
    for (const id of this.reached[lockIndex] ?? []) {
      const node = this.nodes.get(id);
      if (node !== undefined && this.isBehind(lockIndex, node)) result.push(node);
    }
    return result;
  }

  public reachedForLock(lockIndex: number): ReadonlySet<string> {
    return this.reached[lockIndex] as Set<string>;
  }

  /** Reachability from the entrance when every lock of `stage` or later is shut. */
  public reachableAtStage(stage: number): Set<string> {
    const result = new Set<string>();
    const start = [...this.nodes.values()].find((node) => node.entrance === true);
    if (start === undefined) return result;
    const active = (node: CoarseNode): boolean => {
      const gate = node.gate;
      if (gate === undefined) return true;
      if (gate.kind === 'shortcut') return false;
      const open = gate.stage < stage;
      if (node.kind === 'port') return open;
      if (node.kind === 'door') return !open;
      return open;
    };
    if (!active(start)) return result;
    result.add(start.id);
    const queue = [start.id];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as string;
      for (const edge of this.adjacency.get(current)?.values() ?? []) {
        const next = this.nodes.get(edge.to);
        if (next === undefined || result.has(next.id) || !active(next)) continue;
        result.add(next.id);
        queue.push(next.id);
      }
    }
    return result;
  }

  /**
   * Weighted walking distance with every lock open. When `openShortcuts` is
   * supplied, shortcut ports outside that set are closed; omitted means all open.
   */
  public walkDistance(from: string, to: string, openShortcuts?: ReadonlySet<string>): number {
    if (from === to) return 0;
    const distances = new Map<string, number>([[from, 0]]);
    const queue: DistanceEntry[] = [{ id: from, distance: 0 }];
    while (queue.length > 0) {
      const entry = popDistance(queue) as DistanceEntry;
      const current = entry.id;
      const best = entry.distance;
      if (distances.get(current) !== best) continue;
      if (current === to) return best;
      const node = this.nodes.get(current);
      if (node === undefined || node.kind === 'door' || node.kind === 'solid') continue;
      const relax = (targetId: string, weight: number): void => {
        const target = this.nodes.get(targetId);
        if (target === undefined || target.kind === 'door' || target.kind === 'solid' || target.kind === 'base') return;
        if (target.gate?.kind === 'shortcut' && openShortcuts !== undefined &&
          !openShortcuts.has(target.gate.edgeId)) return;
        const next = best + weight;
        if (next >= (distances.get(targetId) ?? Number.POSITIVE_INFINITY)) return;
        distances.set(targetId, next);
        pushDistance(queue, { id: targetId, distance: next });
      };
      for (const edge of this.adjacency.get(current)?.values() ?? []) {
        if ((edge.kind !== 'walk' && edge.kind !== 'drop') || edge.reachOnly || edge.measured !== true) continue;
        relax(edge.to, edge.weight);
      }
      for (const [target, weight] of this.walkingDistances?.edges(current) ?? EMPTY_DISTANCES) {
        relax(target, weight);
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
    const queryId = this.queryId;
    this.forEachChunk(
      Math.max(0, box.minX - this.maxJumpReach),
      Math.max(0, box.minZ - this.maxJumpReach),
      Math.min(this.dimsX, box.maxX + this.maxJumpReach),
      Math.min(this.dimsZ, box.maxZ + this.maxJumpReach),
      (key) => {
        for (const node of this.chunkIndex[key] ?? []) {
          if (this.queryMarks.get(node) === queryId || (node.yTop ?? node.y) < minY || node.y > maxY) continue;
          this.queryMarks.set(node, queryId);
          result.push(node);
        }
      },
    );
    return result;
  }

  public edgesFrom(from: string): readonly CoarseEdge[] {
    return [...(this.adjacency.get(from)?.values() ?? [])];
  }

  public nodeId(id: string): string | undefined {
    return this.nodes.has(id) ? id : undefined;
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
  const distance = coarseJumpDistance(source, target);
  for (let sourceY = source.y; sourceY <= (source.yTop ?? source.y); sourceY += 1) {
    for (let targetY = target.y; targetY <= (target.yTop ?? target.y); targetY += 1) {
      const rise = targetY - sourceY;
      if (rise > agent.jumpLayers) continue;
      const drop = sourceY - targetY;
      if (drop > agent.maxDropLayers) continue;
      if (distance < 2) return true;
      if (distance <= reach(Math.max(0, drop), agent, units)) return true;
    }
  }
  return false;
}
