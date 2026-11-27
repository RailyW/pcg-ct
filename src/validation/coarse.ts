import { DEFAULT_UNITS } from '../core';
import type { AgentSpec, LayoutUnits } from '../core';
import { isBehindSurface } from './isolation';
import { reach } from './physics';

/**
 * Coarse surface graph (CSG): axis-aligned standable top faces and the edges a
 * player could use between them. It has exactly one implementation; generation
 * feeds it placed templates and validation feeds it realized connectors.
 *
 * Nodes carry no preset stage. Solid tops (walls, roofs, door tops, shaft walls)
 * are ordinary nodes; their stage is only meaningful for walking surfaces and
 * zone floors, which are the surfaces the lock-isolation invariant protects.
 */

export type CoarseNodeKind = 'base' | 'zone' | 'walk' | 'port' | 'solid' | 'door';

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
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  /** Closed-body interior: exterior jump edges may not land here. */
  enclosed?: boolean;
  zoneStage?: number;
  fromStage?: number;
  toStage?: number;
  gate?: CoarseGate;
  entrance?: boolean;
}

export interface CoarseNode extends CoarseNodeDraft {
  enclosed: boolean;
}

export interface CoarseEdge {
  to: string;
  weight: number;
  kind: 'walk' | 'jump';
  /** Reachability-only edge (base hub); excluded from measured walking distance. */
  reachOnly: boolean;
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

function gatesOpen(gate: CoarseGate | undefined, stage: number): boolean {
  if (gate === undefined) return true;
  if (gate.kind === 'shortcut') return false;
  return gate.stage < stage;
}

export class CoarseWorld {
  public readonly nodes = new Map<string, CoarseNode>();
  public readonly locks: readonly CoarseLock[];
  private readonly agent: AgentSpec;
  private readonly units: LayoutUnits;
  private readonly dimsX: number;
  private readonly dimsZ: number;
  private readonly adjacency = new Map<string, Map<string, MutableEdge>>();
  /** Spatial index over 8x8 cell chunks; nodes span every chunk of their bbox. */
  private readonly chunkIndex = new Map<number, Set<string>>();
  private readonly chunksX: number;
  private readonly reached: Set<string>[];
  private readonly violations: boolean[];
  private readonly maxJumpReach: number;
  private nodeJournal: string[] = [];
  private reachedJournal: Array<[number, string]> = [];
  private violationJournal: number[] = [];

  public constructor(
    dims: { x: number; z: number },
    locks: readonly CoarseLock[],
    agent: AgentSpec,
    units: LayoutUnits = DEFAULT_UNITS,
  ) {
    this.dimsX = dims.x;
    this.dimsZ = dims.z;
    this.chunksX = Math.ceil(dims.x / 8);
    this.locks = locks;
    this.agent = agent;
    this.units = units;
    this.reached = locks.map(() => new Set<string>());
    this.violations = locks.map(() => false);
    this.maxJumpReach = reach(agent.maxDropLayers, agent, units);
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
    }
    while (this.reachedJournal.length > checkpoint.reached) {
      const entry = this.reachedJournal.pop() as [number, string];
      this.reached[entry[0]]?.delete(entry[1]);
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
      const bucket = this.chunkIndex.get(key);
      if (bucket === undefined) return;
      bucket.delete(id);
      if (bucket.size === 0) this.chunkIndex.delete(key);
    });
    this.nodes.delete(id);
  }

  public addNode(draft: CoarseNodeDraft): CoarseNode {
    if (this.nodes.has(draft.id)) throw new Error(`Duplicate coarse node ${draft.id}.`);
    if (draft.gate !== undefined && draft.kind !== 'port' && draft.kind !== 'door') {
      throw new Error(`Coarse node ${draft.id} cannot carry a gate on kind ${draft.kind}.`);
    }
    const node: CoarseNode = { ...draft, enclosed: draft.enclosed === true };
    this.nodes.set(node.id, node);
    this.nodeJournal.push(node.id);
    this.forEachChunk(node.minX, node.minZ, node.maxX, node.maxZ, (key) => {
      const bucket = this.chunkIndex.get(key);
      if (bucket === undefined) this.chunkIndex.set(key, new Set([node.id]));
      else bucket.add(node.id);
    });
    const created = this.connect(node);
    if (node.entrance === true) {
      this.seedEntrance();
    }
    for (let index = 0; index < this.locks.length; index += 1) {
      this.extendReach(index, created);
    }
    return node;
  }

  /** Add an explicit edge (template walk chain, zone anchor/port, plaza). */
  public link(
    from: string,
    to: string,
    weight: number,
    kind: 'walk' | 'jump' = 'walk',
    reachOnly = false,
    both = true,
  ): void {
    if (!this.nodes.has(from) || !this.nodes.has(to)) {
      throw new Error(`Cannot link missing coarse nodes ${from} -> ${to}.`);
    }
    const created = this.addEdge(from, to, weight, kind, reachOnly);
    if (both) created.push(...this.addEdge(to, from, weight, kind, reachOnly));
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

  private addEdge(
    from: string,
    to: string,
    weight: number,
    kind: 'walk' | 'jump',
    reachOnly: boolean,
  ): Array<[string, MutableEdge]> {
    const edge = this.ensureEdge(from, to, weight, kind, reachOnly);
    return edge === undefined ? [] : [[from, edge]];
  }

  private forEachChunk(minX: number, minZ: number, maxX: number, maxZ: number, visit: (key: number) => void): void {
    const firstX = Math.max(0, Math.floor(minX / 8));
    const lastX = Math.min(this.chunksX - 1, Math.floor((maxX - 1) / 8));
    const firstZ = Math.max(0, Math.floor(minZ / 8));
    const lastZ = Math.floor((maxZ - 1) / 8);
    for (let z = firstZ; z <= lastZ; z += 1) {
      for (let x = firstX; x <= lastX; x += 1) visit(x + this.chunksX * z);
    }
  }

  private connect(node: CoarseNode): Array<[string, MutableEdge]> {
    const created: Array<[string, MutableEdge]> = [];
    const candidates = new Set<string>();
    const expand = Math.max(1, this.maxJumpReach);
    this.forEachChunk(
      Math.max(0, node.minX - expand),
      Math.max(0, node.minZ - expand),
      Math.min(this.dimsX, node.maxX + expand),
      Math.min(this.dimsZ, node.maxZ + expand),
      (key) => {
        for (const id of this.chunkIndex.get(key) ?? []) {
          if (id !== node.id) candidates.add(id);
        }
      },
    );
    for (const id of candidates) {
      const other = this.nodes.get(id);
      if (other === undefined) continue;
      if (node.kind === 'base' && other.kind === 'base') continue;
      const touching = coarseHorizontalGap(node, other) === 0;
      if (touching && node.y === other.y && this.walkAdjacencyAllowed(node, other)) {
        created.push(...this.addEdge(node.id, other.id, 1, 'walk', false));
        created.push(...this.addEdge(other.id, node.id, 1, 'walk', false));
      }
      const distance = coarseJumpDistance(node, other);
      if (distance < 2 || distance > this.maxJumpReach) continue;
      if (this.jumpAllowed(node, other, distance)) {
        created.push(...this.addEdge(node.id, other.id, distance, 'jump', false));
      }
      if (this.jumpAllowed(other, node, distance)) {
        created.push(...this.addEdge(other.id, node.id, distance, 'jump', false));
      }
    }
    return created;
  }

  private walkAdjacencyAllowed(left: CoarseNode, right: CoarseNode): boolean {
    if (left.kind === 'port' || right.kind === 'port') return false;
    if (left.kind === 'zone' || right.kind === 'zone') return false;
    if (left.kind === 'base' || right.kind === 'base') return false;
    return true;
  }

  private jumpAllowed(from: CoarseNode, to: CoarseNode, distance: number): boolean {
    if (to.enclosed) return false;
    const rise = to.y - from.y;
    const drop = from.y - to.y;
    if (rise > this.agent.jumpLayers) return false;
    if (drop > this.agent.maxDropLayers) return false;
    return distance <= reach(Math.max(0, drop), this.agent, this.units);
  }

  private ensureEdge(
    from: string,
    to: string,
    weight: number,
    kind: 'walk' | 'jump',
    reachOnly: boolean,
  ): MutableEdge | undefined {
    const bucket = this.adjacency.get(from);
    if (bucket?.has(to) === true) return undefined;
    const edge: MutableEdge = { to, weight, kind, reachOnly };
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

  private markReached(lockIndex: number, id: string): void {
    const set = this.reached[lockIndex] as Set<string>;
    if (set.has(id)) return;
    set.add(id);
    this.reachedJournal.push([lockIndex, id]);
    if (this.isBehind(lockIndex, this.nodes.get(id) as CoarseNode) && !this.violations[lockIndex]) {
      this.violations[lockIndex] = true;
      this.violationJournal.push(lockIndex);
    }
  }

  private isBehind(lockIndex: number, node: CoarseNode): boolean {
    const stage = (this.locks[lockIndex] as CoarseLock).stage;
    if (node.zoneId !== undefined) {
      return isBehindSurface({ zoneId: node.zoneId, zoneStage: node.zoneStage }, stage);
    }
    if (node.kind === 'walk' || node.kind === 'port') {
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
    const enqueue = (id: string): void => {
      const node = this.nodes.get(id);
      if (node === undefined || !this.nodeActive(node, lockIndex)) return;
      if (reached.has(id)) return;
      this.markReached(lockIndex, id);
      queue.push(id);
    };
    for (const [from, edge] of created) {
      if (!reached.has(from)) continue;
      enqueue(edge.to);
    }
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      if (this.isViolated(lockIndex)) return;
      const current = queue[cursor] as string;
      for (const edge of this.adjacency.get(current)?.values() ?? []) {
        enqueue(edge.to);
      }
    }
  }

  public isViolated(lockIndex: number): boolean {
    return this.violations[lockIndex] === true;
  }

  public allLocksIsolated(): boolean {
    return this.violations.every((value) => !value);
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

  /** Weighted walking distance for shortcut measurements; locks are all open. */
  public walkDistance(from: string, to: string): number {
    if (from === to) return 0;
    const distances = new Map<string, number>([[from, 0]]);
    const settled = new Set<string>();
    for (;;) {
      let current: string | undefined;
      let best = Number.POSITIVE_INFINITY;
      for (const [id, distance] of distances) {
        if (settled.has(id) || distance >= best) continue;
        current = id;
        best = distance;
      }
      if (current === undefined) return Number.POSITIVE_INFINITY;
      if (current === to) return best;
      settled.add(current);
      const node = this.nodes.get(current);
      if (node === undefined || node.kind === 'door') continue;
      for (const edge of this.adjacency.get(current)?.values() ?? []) {
        if (edge.kind !== 'walk' || edge.reachOnly) continue;
        const target = this.nodes.get(edge.to);
        if (target === undefined || target.kind === 'door') continue;
        const next = best + edge.weight;
        if (next < (distances.get(edge.to) ?? Number.POSITIVE_INFINITY)) distances.set(edge.to, next);
      }
    }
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
  source: Pick<CoarseNode, 'y' | 'minX' | 'minZ' | 'maxX' | 'maxZ'>,
  target: Pick<CoarseNode, 'y' | 'minX' | 'minZ' | 'maxX' | 'maxZ'>,
  agent: AgentSpec,
  units: LayoutUnits = DEFAULT_UNITS,
): boolean {
  const rise = target.y - source.y;
  if (rise > agent.jumpLayers) return false;
  const drop = source.y - target.y;
  if (drop > agent.maxDropLayers) return false;
  const distance = coarseJumpDistance(source, target);
  if (distance < 2) return true;
  return distance <= reach(Math.max(0, drop), agent, units);
}
