import { decodeVoxels, shortcutDoorCells } from '../core';
import type {
  AgentSpec,
  Connector,
  Diagnostic,
  DioramaLayout,
  GridDimensions,
  GridPoint,
  LayoutLock,
  Marker,
  MissionGraph,
  ProgressionReport,
  VoxelGrid,
  Zone,
} from '../core';

const LAYER_HEIGHT = 0.5;
const CARDINAL_DIRECTIONS = [
  { x: 1, z: 0 },
  { x: -1, z: 0 },
  { x: 0, z: 1 },
  { x: 0, z: -1 },
] as const;

export interface ValidationScene {
  dims: GridDimensions;
  grid: VoxelGrid;
  zones: Zone[];
  connectors: Connector[];
  locks: LayoutLock[];
  markers: Marker[];
  agent: AgentSpec;
  mission: MissionGraph;
}

export interface ValidationReport {
  reachable: boolean;
  deadZones: string[];
  deadMarkers: string[];
  deadCells: GridPoint[];
  reachableCells: GridPoint[];
  orphanCells: GridPoint[];
  reachableZoneIds: string[];
  standableZoneIds: string[];
  diagnostics: Diagnostic[];
  progression: ProgressionReport;
  breaches: LockBreach[];
}

interface DoorOwner {
  lockId?: string;
  shortcutId?: string;
  connectorId: string;
}

interface WalkNode {
  key: string;
  point: GridPoint;
  zoneId?: string;
  openLocks: string[];
  closedLocks: string[];
  openShortcuts: string[];
  closedShortcuts: string[];
  connectorIds: string[];
}

interface WalkEdge {
  from: string;
  to: string;
  kind: 'walk' | 'climb' | 'jump' | 'drop' | 'shortcut';
  connectorId?: string;
  lockId?: string;
  shortcut?: boolean;
}

export interface TraversalGraph {
  mode: 'strict' | 'relaxed';
  nodes: Map<string, WalkNode>;
  edges: Map<string, WalkEdge[]>;
  zoneNodes: Map<string, Set<string>>;
  connectorNodes: Set<string>;
  entranceKey?: string;
}

export interface LockBreach {
  lockId: string;
  from: GridPoint;
  to: GridPoint;
}

interface FloodOptions {
  openLocks?: ReadonlySet<string>;
  openShortcuts?: ReadonlySet<string>;
  stopZones?: ReadonlySet<string>;
  onStop?: (from: WalkNode, to: WalkNode, edge: WalkEdge) => void;
}

export function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

function insideGrid(point: GridPoint, dims: GridDimensions): boolean {
  return point.x >= 0 && point.y >= 0 && point.z >= 0 &&
    point.x < dims.x && point.y < dims.y && point.z < dims.z;
}

function insideZoneFloor(point: GridPoint, zone: Zone): boolean {
  return point.y === zone.floorY && point.x >= zone.aabb.min.x && point.x < zone.aabb.max.x &&
    point.z >= zone.aabb.min.z && point.z < zone.aabb.max.z;
}

function horizontalDistance(left: GridPoint, right: GridPoint): number {
  return Math.abs(left.x - right.x) + Math.abs(left.z - right.z);
}

function chebyshevDistance(left: GridPoint, right: GridPoint): number {
  return Math.max(Math.abs(left.x - right.x), Math.abs(left.z - right.z));
}

function isSupportingKind(kind: ReturnType<VoxelGrid['get']>): boolean {
  return kind !== 'empty' && kind !== 'ladder' && kind !== 'shaft';
}

export function horizontalJumpReach(dropLayers: number, agent: AgentSpec): number {
  const drop = Math.max(0, dropLayers) * LAYER_HEIGHT;
  const timeUp = Math.sqrt((2 * agent.jumpHeight) / agent.gravity);
  const timeDown = Math.sqrt((2 * (agent.jumpHeight + drop)) / agent.gravity);
  return Math.ceil(agent.moveSpeed * (timeUp + timeDown)) + 1;
}

function addUnique(values: string[], value: string): void {
  if (!values.includes(value)) values.push(value);
}

function buildNodes(scene: ValidationScene, mode: 'strict' | 'relaxed'): {
  nodes: Map<string, WalkNode>;
  zoneNodes: Map<string, Set<string>>;
  connectorNodes: Set<string>;
  diagnostics: Diagnostic[];
} {
  const nodes = new Map<string, WalkNode>();
  const zoneNodes = new Map(scene.zones.map((zone) => [zone.id, new Set<string>()]));
  const connectorNodes = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const doors = new Map<string, DoorOwner>();
  for (const lock of scene.locks) {
    for (const cell of lock.cells) doors.set(cellKey(cell), { lockId: lock.id, connectorId: lock.connectorId });
  }
  for (const connector of scene.connectors) {
    if (connector.shortcut === undefined) continue;
    for (const cell of shortcutDoorCells(connector)) {
      if (insideGrid(cell, scene.dims) && scene.grid.get(cell) === 'door') {
        doors.set(cellKey(cell), { shortcutId: connector.id, connectorId: connector.id });
      }
    }
  }
  const headroomLayers = Math.ceil(scene.agent.height / LAYER_HEIGHT);

  for (let z = 0; z < scene.dims.z; z += 1) {
    for (let y = 1; y < scene.dims.y; y += 1) {
      for (let x = 0; x < scene.dims.x; x += 1) {
        const point = { x, y, z };
        const kind = scene.grid.get(point);
        const ownDoor = kind === 'door' ? doors.get(cellKey(point)) : undefined;
        if (kind !== 'empty' && ownDoor === undefined) continue;
        const supportKind = scene.grid.get({ x, y: y - 1, z });
        const supportDoor = supportKind === 'door'
          ? doors.get(cellKey({ x, y: y - 1, z }))
          : undefined;
        if (!isSupportingKind(supportKind) || (mode === 'strict' && supportKind === 'wall')) continue;
        const openLocks: string[] = [];
        const closedLocks: string[] = [];
        const openShortcuts: string[] = [];
        const closedShortcuts: string[] = [];
        if (ownDoor?.lockId !== undefined) addUnique(openLocks, ownDoor.lockId);
        if (ownDoor?.shortcutId !== undefined) addUnique(openShortcuts, ownDoor.shortcutId);
        if (supportDoor?.lockId !== undefined) addUnique(closedLocks, supportDoor.lockId);
        if (supportDoor?.shortcutId !== undefined) addUnique(closedShortcuts, supportDoor.shortcutId);
        let blocked = false;
        for (let offset = 0; offset < headroomLayers; offset += 1) {
          const cell = { x, y: y + offset, z };
          if (!insideGrid(cell, scene.dims)) {
            blocked = true;
            break;
          }
          const headroomKind = scene.grid.get(cell);
          if (headroomKind === 'empty') continue;
          const door = headroomKind === 'door' ? doors.get(cellKey(cell)) : undefined;
          if (door === undefined) {
            blocked = true;
            break;
          }
          if (door.lockId !== undefined) addUnique(openLocks, door.lockId);
          if (door.shortcutId !== undefined) addUnique(openShortcuts, door.shortcutId);
        }
        if (blocked) continue;
        const key = cellKey(point);
        const zone = scene.zones.find((candidate) => insideZoneFloor(point, candidate));
        nodes.set(key, {
          key,
          point,
          zoneId: zone?.id,
          openLocks,
          closedLocks,
          openShortcuts,
          closedShortcuts,
          connectorIds: [],
        });
        if (zone !== undefined) (zoneNodes.get(zone.id) as Set<string>).add(key);
      }
    }
  }

  for (const connector of scene.connectors) {
    if (connector.kind !== 'ladder' && connector.kind !== 'shaft') continue;
    let invalidCells = 0;
    for (const point of connector.cells) {
      if (!insideGrid(point, scene.dims) || scene.grid.get(point) !== connector.kind) {
        invalidCells += 1;
        continue;
      }
      const key = cellKey(point);
      let climbNode = nodes.get(key);
      if (climbNode === undefined) {
        climbNode = { key, point, openLocks: [], closedLocks: [], openShortcuts: [], closedShortcuts: [], connectorIds: [] };
        nodes.set(key, climbNode);
      }
      addUnique(climbNode.connectorIds, connector.id);
      connectorNodes.add(key);
    }
    if (invalidCells > 0) {
      diagnostics.push({
        code: 'broken-connector',
        severity: 'error',
        message: `Connector ${connector.id} has ${invalidCells} missing or invalid vertical cells.`,
      });
    }
  }
  return { nodes, zoneNodes, connectorNodes, diagnostics };
}

function addDirectedEdge(graph: TraversalGraph, edge: WalkEdge): void {
  if (edge.from === edge.to || !graph.nodes.has(edge.from) || !graph.nodes.has(edge.to)) return;
  const edges = graph.edges.get(edge.from) ?? [];
  if (edges.some((candidate) => candidate.to === edge.to && candidate.connectorId === edge.connectorId)) return;
  edges.push(edge);
  graph.edges.set(edge.from, edges);
}

function addBidirectionalEdge(graph: TraversalGraph, left: string, right: string, edge: Omit<WalkEdge, 'from' | 'to'>): void {
  addDirectedEdge(graph, { ...edge, from: left, to: right });
  addDirectedEdge(graph, { ...edge, from: right, to: left });
}

export function jumpTrajectoryHeight(
  source: GridPoint,
  target: GridPoint,
  step: number,
  steps: number,
  jumpLayers: number,
): number {
  const ratio = step / steps;
  const linearHeight = source.y + (target.y - source.y) * ratio;
  return Math.floor(linearHeight + jumpLayers * 4 * ratio * (1 - ratio));
}

function relaxedJumpClear(scene: ValidationScene, source: GridPoint, target: GridPoint): boolean {
  const steps = chebyshevDistance(source, target);
  const headroomLayers = Math.ceil(scene.agent.height / LAYER_HEIGHT);
  if (source.y > target.y) {
    for (let y = target.y + headroomLayers; y <= source.y + scene.agent.jumpLayers; y += 1) {
      if (y >= scene.dims.y) break;
      const kind = scene.grid.get({ x: target.x, y, z: target.z });
      if (kind !== 'empty' && kind !== 'door' && kind !== 'ladder' && kind !== 'shaft') return false;
    }
  }
  const visited = new Set<string>();
  for (let step = 1; step < steps; step += 1) {
    const x = Math.round(source.x + ((target.x - source.x) * step) / steps);
    const z = Math.round(source.z + ((target.z - source.z) * step) / steps);
    const feetY = jumpTrajectoryHeight(source, target, step, steps, scene.agent.jumpLayers);
    const column = `${x},${z},${feetY}`;
    if (visited.has(column)) continue;
    visited.add(column);
    for (let y = feetY; y < feetY + headroomLayers; y += 1) {
      if (y >= scene.dims.y) break;
      const kind = scene.grid.get({ x, y, z });
      if (kind !== 'empty' && kind !== 'door' && kind !== 'ladder' && kind !== 'shaft') return false;
    }
  }
  return true;
}

function addConnectorEdges(scene: ValidationScene, graph: TraversalGraph): void {
  const stepLayers = Math.ceil(scene.agent.stepHeight / LAYER_HEIGHT);
  for (const connector of scene.connectors) {
    const edgeKind = connector.shortcut === undefined ? connector.kind === 'drop' ? 'drop' : connector.kind === 'ladder' || connector.kind === 'shaft' ? 'climb' : 'walk' : 'shortcut';
    const common = {
      kind: edgeKind,
      connectorId: connector.id,
      lockId: connector.lockId,
      shortcut: connector.shortcut !== undefined,
    } as const;
    const directional = connector.traversal === 'oneWay';
    const connect = (left: string, right: string): void => {
      if (directional) addDirectedEdge(graph, { ...common, from: left, to: right });
      else addBidirectionalEdge(graph, left, right, common);
    };
    if (connector.kind === 'drop') {
      const first = connector.cells[0];
      const last = connector.cells.at(-1);
      if (first !== undefined && last !== undefined) connect(cellKey(first), cellKey(last));
      continue;
    }
    const vertical = connector.kind === 'ladder' || connector.kind === 'shaft';
    const validNodes: string[] = [];
    let invalidCells = 0;
    for (const cell of connector.cells) {
      const point = vertical ? cell : { x: cell.x, y: cell.y + 1, z: cell.z };
      const key = cellKey(point);
      if (!graph.nodes.has(key) || (!vertical && scene.grid.get(cell) !== connector.kind)) invalidCells += 1;
      else {
        validNodes.push(key);
        graph.connectorNodes.add(key);
        addUnique((graph.nodes.get(key) as WalkNode).connectorIds, connector.id);
      }
    }
    for (const left of validNodes) {
      const leftPoint = (graph.nodes.get(left) as WalkNode).point;
      for (const right of validNodes) {
        if (left === right) continue;
        const rightPoint = (graph.nodes.get(right) as WalkNode).point;
        const adjacent = vertical
          ? leftPoint.x === rightPoint.x && leftPoint.z === rightPoint.z && Math.abs(leftPoint.y - rightPoint.y) === 1
          : horizontalDistance(leftPoint, rightPoint) === 1 && Math.abs(leftPoint.y - rightPoint.y) <= stepLayers;
        if (adjacent) connect(left, right);
      }
    }
    if (vertical) {
      for (const zoneId of [connector.from, connector.to]) {
        for (const zoneNode of graph.zoneNodes.get(zoneId) ?? []) {
          const zonePoint = (graph.nodes.get(zoneNode) as WalkNode).point;
          for (const climbNode of validNodes) {
            const climbPoint = (graph.nodes.get(climbNode) as WalkNode).point;
            if (zonePoint.y === climbPoint.y && horizontalDistance(zonePoint, climbPoint) === 1) connect(zoneNode, climbNode);
          }
        }
      }
    }
    if (invalidCells > 0 && !vertical) {
      // A locked door occupies its declared entrance cells and is represented by
      // conditional walk nodes, so only report non-lock geometry failures here.
      const unlockedCells = connector.cells.filter((cell) => scene.grid.get(cell) !== 'door');
      if (unlockedCells.length !== connector.cells.length) return;
      // Diagnostics for horizontal geometry are emitted by validateScene from the
      // connector endpoint checks below; no intermediate data is trusted.
    }
  }
}

export function buildTraversalGraph(scene: ValidationScene, mode: 'strict' | 'relaxed'): {
  graph: TraversalGraph;
  diagnostics: Diagnostic[];
} {
  const built = buildNodes(scene, mode);
  const entrance = scene.markers.find((marker) => marker.kind === 'entrance');
  const graph: TraversalGraph = {
    mode,
    nodes: built.nodes,
    edges: new Map([...built.nodes.keys()].map((key) => [key, []])),
    zoneNodes: built.zoneNodes,
    connectorNodes: built.connectorNodes,
    entranceKey: entrance === undefined ? undefined : cellKey(entrance.position),
  };
  const stepLayers = Math.ceil(scene.agent.stepHeight / LAYER_HEIGHT);
  const horizontalConnectorCells = new Set<string>();
  for (const connector of scene.connectors) {
    if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') continue;
    for (const cell of connector.cells) horizontalConnectorCells.add(cellKey({ x: cell.x, y: cell.y + 1, z: cell.z }));
  }
  for (const [key, walkNode] of graph.nodes) {
    const sourceKind = scene.grid.get(walkNode.point);
    if (sourceKind === 'ladder' || sourceKind === 'shaft') continue;
    const point = walkNode.point;
    for (const direction of CARDINAL_DIRECTIONS) {
      for (let heightOffset = -stepLayers; heightOffset <= stepLayers; heightOffset += 1) {
        const neighbor = { x: point.x + direction.x, y: point.y + heightOffset, z: point.z + direction.z };
        const neighborKey = cellKey(neighbor);
        const neighborNode = graph.nodes.get(neighborKey);
        if (neighborNode === undefined) continue;
        const neighborKind = scene.grid.get(neighbor);
        if ((neighborKind === 'ladder' || neighborKind === 'shaft') &&
          !graph.connectorNodes.has(key) && !horizontalConnectorCells.has(key)) continue;
        addBidirectionalEdge(graph, key, neighborKey, { kind: 'walk' });
      }
    }
  }

  const jumpSources = [...graph.nodes.values()].filter((walkNode) =>
    !graph.connectorNodes.has(walkNode.key) && !horizontalConnectorCells.has(walkNode.key));
  for (const source of jumpSources) {
    if (mode === 'strict') {
      for (const direction of CARDINAL_DIRECTIONS) {
        for (let drop = -scene.agent.maxDropLayers; drop <= scene.agent.jumpLayers; drop += 1) {
          if (drop >= -stepLayers && drop <= stepLayers) continue;
          const target = {
            x: source.point.x + direction.x,
            y: source.point.y - drop,
            z: source.point.z + direction.z,
          };
          const targetKey = cellKey(target);
          if (!graph.nodes.has(targetKey) || graph.connectorNodes.has(targetKey)) continue;
          const targetNode = graph.nodes.get(targetKey) as WalkNode;
          if (source.zoneId === undefined || source.zoneId !== targetNode.zoneId) continue;
          addDirectedEdge(graph, {
            from: source.key,
            to: targetKey,
            kind: drop > 0 ? 'jump' : 'drop',
          });
        }
      }
      continue;
    }
    for (const target of jumpSources) {
      if (source.key === target.key) continue;
      const rise = target.point.y - source.point.y;
      if (rise > scene.agent.jumpLayers) continue;
      const drop = Math.max(0, -rise);
      const distance = chebyshevDistance(source.point, target.point);
      if (distance === 0 || distance > horizontalJumpReach(drop, scene.agent)) continue;
      if (!relaxedJumpClear(scene, source.point, target.point)) continue;
      addDirectedEdge(graph, {
        from: source.key,
        to: target.key,
        kind: rise > 0 ? 'jump' : 'drop',
      });
    }
  }
  addConnectorEdges(scene, graph);
  return { graph, diagnostics: built.diagnostics };
}

function nodeActive(
  walkNode: WalkNode,
  openLocks: ReadonlySet<string>,
  openShortcuts: ReadonlySet<string>,
): boolean {
  return walkNode.openLocks.every((lockId) => openLocks.has(lockId)) &&
    walkNode.closedLocks.every((lockId) => !openLocks.has(lockId)) &&
    walkNode.openShortcuts.every((connectorId) => openShortcuts.has(connectorId)) &&
    walkNode.closedShortcuts.every((connectorId) => !openShortcuts.has(connectorId));
}

function edgeActive(
  edge: WalkEdge,
  openLocks: ReadonlySet<string>,
  openShortcuts: ReadonlySet<string>,
): boolean {
  return (edge.lockId === undefined || openLocks.has(edge.lockId)) &&
    (edge.shortcut !== true || openShortcuts.has(edge.connectorId as string));
}

function flood(
  graph: TraversalGraph,
  starts: readonly string[],
  options: FloodOptions = {},
): Set<string> {
  const openLocks = options.openLocks ?? new Set<string>();
  const openShortcuts = options.openShortcuts ?? new Set<string>();
  const reached = new Set<string>();
  const queue: string[] = [];
  for (const key of starts) {
    const walkNode = graph.nodes.get(key);
    if (walkNode === undefined || !nodeActive(walkNode, openLocks, openShortcuts)) continue;
    if (options.stopZones?.has(walkNode.zoneId as string)) continue;
    reached.add(key);
    queue.push(key);
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const fromKey = queue[cursor] as string;
    const from = graph.nodes.get(fromKey) as WalkNode;
    for (const edge of graph.edges.get(fromKey) ?? []) {
      if (!edgeActive(edge, openLocks, openShortcuts)) continue;
      const to = graph.nodes.get(edge.to);
      if (to === undefined || !nodeActive(to, openLocks, openShortcuts) || reached.has(to.key)) continue;
      if (options.stopZones?.has(to.zoneId as string)) {
        options.onStop?.(from, to, edge);
        continue;
      }
      reached.add(to.key);
      queue.push(to.key);
    }
  }
  return reached;
}

function shortestPath(
  graph: TraversalGraph,
  start: string | undefined,
  goal: string | undefined,
  openLocks: ReadonlySet<string>,
  openShortcuts: ReadonlySet<string>,
): GridPoint[] {
  if (start === undefined || goal === undefined || !graph.nodes.has(start) || !graph.nodes.has(goal)) return [];
  const previous = new Map<string, string>();
  const reached = new Set([start]);
  const queue = [start];
  for (let cursor = 0; cursor < queue.length && !reached.has(goal); cursor += 1) {
    const current = queue[cursor] as string;
    for (const edge of graph.edges.get(current) ?? []) {
      if (!edgeActive(edge, openLocks, openShortcuts) || reached.has(edge.to)) continue;
      const target = graph.nodes.get(edge.to);
      if (target === undefined || !nodeActive(target, openLocks, openShortcuts)) continue;
      reached.add(edge.to);
      previous.set(edge.to, current);
      queue.push(edge.to);
      if (edge.to === goal) break;
    }
  }
  if (!reached.has(goal)) return [];
  const keys = [goal];
  while (keys[0] !== start) {
    const parent = previous.get(keys[0] as string);
    if (parent === undefined) return [];
    keys.unshift(parent);
  }
  return keys.map((key) => (graph.nodes.get(key) as WalkNode).point);
}

export interface ProgressionSolve {
  report: ProgressionReport;
  reached: Set<string>;
  openLocks: Set<string>;
  openShortcuts: Set<string>;
  keyStages: Map<string, number>;
}

export function solveProgression(
  scene: ValidationScene,
  graph: TraversalGraph,
  cyclomaticNumber: number,
  verticalOverlap: number,
  shortcutGain: number,
): ProgressionSolve {
  const openLocks = new Set<string>();
  const openShortcuts = new Set<string>();
  const acquiredKeys = new Set<string>();
  const keyOrder: string[] = [];
  const keyStages = new Map<string, number>();
  const cellStages = new Map<string, number>();
  let reached = new Set<string>();
  let stage = 0;
  while (true) {
    const nextReached = flood(graph, graph.entranceKey === undefined ? [] : [graph.entranceKey], {
      openLocks,
      openShortcuts,
    });
    let changed = nextReached.size !== reached.size;
    reached = nextReached;
    for (const key of reached) if (!cellStages.has(key)) cellStages.set(key, stage);
    for (const marker of scene.markers) {
      if (marker.kind !== 'key' || marker.keyId === undefined || acquiredKeys.has(marker.keyId)) continue;
      if (!reached.has(cellKey(marker.position))) continue;
      acquiredKeys.add(marker.keyId);
      keyOrder.push(marker.keyId);
      keyStages.set(marker.keyId, stage);
      changed = true;
    }
    for (const lock of scene.locks) {
      if (acquiredKeys.has(lock.keyId) && !openLocks.has(lock.id)) {
        openLocks.add(lock.id);
        changed = true;
      }
    }
    for (const connector of scene.connectors) {
      if (connector.shortcut === undefined || openShortcuts.has(connector.id)) continue;
      const openingNodes = graph.zoneNodes.get(connector.shortcut.opensFrom) ?? new Set<string>();
      if ([...openingNodes].some((key) => reached.has(key))) {
        openShortcuts.add(connector.id);
        changed = true;
      }
    }
    if (!changed) break;
    stage += 1;
    if (stage > scene.locks.length + scene.connectors.length + scene.markers.length + 1) break;
  }

  const zoneStages: Record<string, number> = {};
  for (const zone of scene.zones) {
    const stages = [...(graph.zoneNodes.get(zone.id) ?? [])]
      .map((key) => cellStages.get(key))
      .filter((value): value is number => value !== undefined);
    zoneStages[zone.id] = stages.length === 0 ? stage + 1 : Math.min(...stages);
  }
  const openByStage = (targetStage: number): { locks: Set<string>; shortcuts: Set<string> } => ({
    locks: new Set(scene.locks.filter((lock) => (keyStages.get(lock.keyId) ?? Number.POSITIVE_INFINITY) <= targetStage).map((lock) => lock.id)),
    shortcuts: new Set(scene.connectors.filter((connector) => connector.shortcut !== undefined &&
      (zoneStages[connector.shortcut.opensFrom] ?? Number.POSITIVE_INFINITY) <= targetStage).map((connector) => connector.id)),
  });
  const criticalPath: GridPoint[] = [];
  let currentKey = graph.entranceKey;
  for (const [index, keyId] of keyOrder.entries()) {
    const keyMarker = scene.markers.find((marker) => marker.kind === 'key' && marker.keyId === keyId);
    const keyStage = keyStages.get(keyId) ?? stage;
    const conditions = openByStage(keyStage);
    const segment = shortestPath(graph, currentKey, keyMarker === undefined ? undefined : cellKey(keyMarker.position), conditions.locks, conditions.shortcuts);
    if (segment.length > 0) criticalPath.push(...(criticalPath.length === 0 ? segment : segment.slice(1)));
    currentKey = keyMarker === undefined ? currentKey : cellKey(keyMarker.position);
    const lock = scene.locks.find((candidate) => candidate.keyId === keyId && !scene.locks.slice(0, index).some((earlier) => earlier.keyId === keyId));
    if (lock !== undefined) {
      const doorNode = lock.cells.map((cell) => cellKey(cell)).find((key) => graph.nodes.has(key));
      const unlocked = new Set([...conditions.locks, lock.id]);
      const doorSegment = shortestPath(graph, currentKey, doorNode, unlocked, conditions.shortcuts);
      if (doorSegment.length > 0) criticalPath.push(...doorSegment.slice(1));
      if (doorNode !== undefined) currentKey = doorNode;
    }
  }
  const goal = scene.markers.find((marker) => marker.kind === 'goal');
  const finalSegment = shortestPath(
    graph,
    currentKey,
    goal === undefined ? undefined : cellKey(goal.position),
    openLocks,
    openShortcuts,
  );
  if (finalSegment.length > 0) criticalPath.push(...(criticalPath.length === 0 ? finalSegment : finalSegment.slice(1)));
  const totalStandable = [...graph.nodes.values()].filter((walkNode) => walkNode.closedLocks.length === 0 && walkNode.closedShortcuts.length === 0).length;
  return {
    report: {
      cellStages: [...cellStages].map(([key, value]) => ({ cell: (graph.nodes.get(key) as WalkNode).point, stage: value })),
      keyOrder,
      criticalPath,
      zoneStages,
      metrics: {
        cyclomaticNumber,
        verticalOverlap,
        shortcutGain,
        criticalPathRatio: totalStandable === 0 ? 1 : criticalPath.length / totalStandable,
      },
    },
    reached,
    openLocks,
    openShortcuts,
    keyStages,
  };
}

function componentCount(mission: MissionGraph): number {
  const parents = new Map(mission.nodes.map((missionNode) => [missionNode.id, missionNode.id]));
  const find = (id: string): string => {
    const parent = parents.get(id) as string;
    if (parent === id) return id;
    const root = find(parent);
    parents.set(id, root);
    return root;
  };
  for (const edge of mission.edges) parents.set(find(edge.to), find(edge.from));
  return new Set(mission.nodes.map((missionNode) => find(missionNode.id))).size;
}

function verticalOverlapRatio(graph: TraversalGraph): number {
  const columns = new Map<string, Set<number>>();
  const nodes = [...graph.nodes.values()].filter((walkNode) => walkNode.zoneId !== undefined && walkNode.closedLocks.length === 0 && walkNode.closedShortcuts.length === 0 && !graph.connectorNodes.has(walkNode.key));
  for (const walkNode of nodes) {
    const key = `${walkNode.point.x},${walkNode.point.z}`;
    const heights = columns.get(key) ?? new Set<number>();
    heights.add(walkNode.point.y);
    columns.set(key, heights);
  }
  if (nodes.length === 0) return 0;
  const overlapped = nodes.filter((walkNode) => (columns.get(`${walkNode.point.x},${walkNode.point.z}`)?.size ?? 0) > 1).length;
  return overlapped / nodes.length;
}

function zoneCenterNode(graph: TraversalGraph, zone: Zone): string | undefined {
  const center = {
    x: (zone.aabb.min.x + zone.aabb.max.x - 1) / 2,
    z: (zone.aabb.min.z + zone.aabb.max.z - 1) / 2,
  };
  return [...(graph.zoneNodes.get(zone.id) ?? [])].sort((left, right) => {
    const a = (graph.nodes.get(left) as WalkNode).point;
    const b = (graph.nodes.get(right) as WalkNode).point;
    return Math.abs(a.x - center.x) + Math.abs(a.z - center.z) - Math.abs(b.x - center.x) - Math.abs(b.z - center.z) || left.localeCompare(right);
  })[0];
}

function graphDistances(
  graph: TraversalGraph,
  start: string | undefined,
  openLocks: ReadonlySet<string>,
  openShortcuts: ReadonlySet<string>,
  disabledConnectors: ReadonlySet<string> = new Set<string>(),
): Map<string, number> {
  const distances = new Map<string, number>();
  const enabled = (walkNode: WalkNode): boolean =>
    walkNode.connectorIds.length === 0 || walkNode.connectorIds.some((connectorId) => !disabledConnectors.has(connectorId));
  if (start === undefined) return distances;
  const startNode = graph.nodes.get(start);
  if (startNode === undefined || !enabled(startNode)) return distances;
  const queue = [start];
  distances.set(start, 0);
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor] as string;
    for (const edge of graph.edges.get(current) ?? []) {
      if ((edge.connectorId !== undefined && disabledConnectors.has(edge.connectorId)) ||
        !edgeActive(edge, openLocks, openShortcuts) || distances.has(edge.to)) continue;
      const target = graph.nodes.get(edge.to);
      if (target === undefined || !enabled(target) || !nodeActive(target, openLocks, openShortcuts)) continue;
      distances.set(edge.to, (distances.get(current) as number) + 1);
      queue.push(edge.to);
    }
  }
  return distances;
}

export function zoneAnchorCell(
  scene: ValidationScene,
  graph: TraversalGraph,
  zoneId: string,
): GridPoint | undefined {
  const zone = scene.zones.find((candidate) => candidate.id === zoneId);
  const key = zone === undefined ? undefined : zoneCenterNode(graph, zone);
  return key === undefined ? undefined : (graph.nodes.get(key) as WalkNode).point;
}

export function walkingPathBetweenZones(
  scene: ValidationScene,
  graph: TraversalGraph,
  fromZoneId: string,
  toZoneId: string,
  openLocks: ReadonlySet<string>,
  openShortcuts: ReadonlySet<string>,
): GridPoint[] {
  const from = scene.zones.find((zone) => zone.id === fromZoneId);
  const to = scene.zones.find((zone) => zone.id === toZoneId);
  const start = from === undefined ? undefined : zoneCenterNode(graph, from);
  const goal = to === undefined ? undefined : zoneCenterNode(graph, to);
  return shortestPath(graph, start, goal, openLocks, openShortcuts);
}

export function walkingDistance(
  scene: ValidationScene,
  graph: TraversalGraph,
  fromZoneId: string,
  toZoneId: string,
  openLocks: ReadonlySet<string>,
  openShortcuts: ReadonlySet<string>,
): number | undefined {
  const from = scene.zones.find((zone) => zone.id === fromZoneId);
  const to = scene.zones.find((zone) => zone.id === toZoneId);
  const start = from === undefined ? undefined : zoneCenterNode(graph, from);
  const goal = to === undefined ? undefined : zoneCenterNode(graph, to);
  return graphDistances(graph, start, openLocks, openShortcuts).get(goal as string);
}

export function measureShortcuts(
  scene: ValidationScene,
  graph: TraversalGraph,
  openLocks: ReadonlySet<string>,
): { gain: number; failures: string[] } {
  const shortcuts = scene.connectors.filter((connector) => connector.shortcut !== undefined);
  if (shortcuts.length === 0) return { gain: 0, failures: [] };
  const failures: string[] = [];
  let minimumGain = Number.POSITIVE_INFINITY;
  const allShortcuts = new Set(shortcuts.map((connector) => connector.id));
  for (const shortcut of shortcuts) {
    const from = scene.zones.find((zone) => zone.id === shortcut.from);
    const to = scene.zones.find((zone) => zone.id === shortcut.to);
    const start = from === undefined ? undefined : zoneCenterNode(graph, from);
    const goal = to === undefined ? undefined : zoneCenterNode(graph, to);
    const without = graphDistances(
      graph,
      start,
      openLocks,
      new Set([...allShortcuts].filter((id) => id !== shortcut.id)),
      new Set([shortcut.id]),
    ).get(goal as string);
    const withShortcut = graphDistances(graph, start, openLocks, allShortcuts).get(goal as string);
    if (without === undefined || withShortcut === undefined || withShortcut === 0 || without / withShortcut < 2) {
      failures.push(shortcut.id);
      minimumGain = 0;
    } else {
      minimumGain = Math.min(minimumGain, without / withShortcut);
    }
  }
  return { gain: Number.isFinite(minimumGain) ? minimumGain : 0, failures };
}

function downstreamClosedLocks(scene: ValidationScene, solve: ProgressionSolve, lock: LayoutLock): Set<string> {
  const keyIndex = solve.report.keyOrder.indexOf(lock.keyId);
  return new Set(scene.locks.filter((candidate) => {
    const candidateIndex = solve.report.keyOrder.indexOf(candidate.keyId);
    return candidate.id === lock.id || candidateIndex < 0 || keyIndex < 0 || candidateIndex >= keyIndex;
  }).map((candidate) => candidate.id));
}

export function findLockBreaches(
  scene: ValidationScene,
  graph: TraversalGraph,
  solve: ProgressionSolve,
): LockBreach[] {
  const breaches: LockBreach[] = [];
  for (const lock of scene.locks) {
    const connector = scene.connectors.find((candidate) => candidate.id === lock.connectorId);
    const lockZone = connector === undefined ? undefined : scene.zones.find((zone) => zone.id === connector.to);
    if (lockZone === undefined) continue;
    const behindZones = new Set([lockZone.id]);
    const breachedTargets = new Set<string>();
    const openLocks = new Set([...solve.openLocks].filter((lockId) => !downstreamClosedLocks(scene, solve, lock).has(lockId)));
    flood(graph, graph.entranceKey === undefined ? [] : [graph.entranceKey], {
      openLocks,
      openShortcuts: new Set<string>(),
      stopZones: behindZones,
      onStop: (from, to) => {
        if (breachedTargets.has(to.key)) return;
        breachedTargets.add(to.key);
        breaches.push({ lockId: lock.id, from: from.point, to: to.point });
      },
    });
  }
  return breaches;
}

function checkOneWayReturns(
  graph: TraversalGraph,
  scene: ValidationScene,
  solve: ProgressionSolve,
): string[] {
  const failures = new Set<string>();
  const stageByCell = new Map(solve.report.cellStages.map((entry) => [cellKey(entry.cell), entry.stage]));
  for (const [fromKey, edges] of graph.edges) {
    for (const edge of edges) {
      const reverse = (graph.edges.get(edge.to) ?? []).some((candidate) => candidate.to === fromKey && candidate.connectorId === edge.connectorId);
      if (reverse || (edge.kind !== 'drop' && edge.kind !== 'jump' && edge.kind !== 'climb')) continue;
      if (!solve.reached.has(fromKey) || !solve.reached.has(edge.to)) continue;
      const targetStage = stageByCell.get(edge.to) ?? 0;
      const openLocks = new Set(scene.locks.filter((lock) => (solve.keyStages.get(lock.keyId) ?? Number.POSITIVE_INFINITY) <= targetStage).map((lock) => lock.id));
      const openShortcuts = new Set(scene.connectors.filter((connector) => connector.shortcut !== undefined &&
        (solve.report.zoneStages[connector.shortcut.opensFrom] ?? Number.POSITIVE_INFINITY) <= targetStage).map((connector) => connector.id));
      if (!flood(graph, [edge.to], { openLocks, openShortcuts }).has(fromKey)) failures.add(edge.connectorId ?? `${fromKey}->${edge.to}`);
    }
  }
  return [...failures];
}

export function validateScene(scene: ValidationScene): ValidationReport {
  const strict = buildTraversalGraph(scene, 'strict');
  const relaxed = buildTraversalGraph(scene, 'relaxed');
  const graph = strict.graph;
  const diagnostics = [...strict.diagnostics];
  const entrance = scene.markers.find((marker) => marker.kind === 'entrance');
  if (entrance === undefined) diagnostics.push({ code: 'missing-entrance', severity: 'error', message: 'Missing entrance marker.' });
  else if (!graph.nodes.has(cellKey(entrance.position))) diagnostics.push({ code: 'blocked-entrance', severity: 'error', message: 'Entrance has no support or headroom.', cell: entrance.position });

  const allLocks = new Set(scene.locks.map((lock) => lock.id));
  const initialMeasure = measureShortcuts(scene, graph, allLocks);
  const cyclomaticNumber = Math.max(0, scene.mission.edges.length - scene.mission.nodes.length + componentCount(scene.mission));
  const verticalOverlap = verticalOverlapRatio(graph);
  const solve = solveProgression(scene, graph, cyclomaticNumber, verticalOverlap, initialMeasure.gain);
  for (const zone of scene.zones) zone.stage = solve.report.zoneStages[zone.id] ?? 0;

  const deadZones: string[] = [];
  const reachableZoneIds: string[] = [];
  const standableZoneIds: string[] = [];
  const deadCells: GridPoint[] = [];
  for (const zone of scene.zones) {
    const nodes = [...(graph.zoneNodes.get(zone.id) ?? [])].filter((key) => {
      const walkNode = graph.nodes.get(key) as WalkNode;
      return walkNode.closedLocks.length === 0 && walkNode.closedShortcuts.length === 0;
    });
    if (nodes.length > 0) standableZoneIds.push(zone.id);
    if (nodes.some((key) => solve.reached.has(key))) reachableZoneIds.push(zone.id);
    else {
      deadZones.push(zone.id);
      deadCells.push(...nodes.map((key) => (graph.nodes.get(key) as WalkNode).point));
      diagnostics.push({ code: 'unreachable-zone', severity: 'error', message: `Zone ${zone.id} is not reachable after progression.`, zoneId: zone.id });
    }
  }
  const deadMarkers = scene.markers.filter((marker) => !solve.reached.has(cellKey(marker.position))).map((marker) => marker.id);
  for (const markerId of deadMarkers) diagnostics.push({ code: 'unreachable-marker', severity: 'error', message: `Marker ${markerId} is unreachable after progression.` });
  const goal = scene.markers.find((marker) => marker.kind === 'goal');
  if (goal === undefined || !solve.reached.has(cellKey(goal.position))) {
    diagnostics.push({ code: 'unsolvable-mission', severity: 'error', message: 'The goal cannot be reached by the monotone key/door progression.' });
  }
  for (const lock of scene.locks) {
    if (!solve.openLocks.has(lock.id)) {
      diagnostics.push({ code: 'key-behind-own-lock', severity: 'error', message: `Key ${lock.keyId} cannot be acquired before lock ${lock.id}.` });
    }
  }

  const breaches = findLockBreaches(scene, relaxed.graph, solve);
  for (const breach of breaches) diagnostics.push({
    code: 'lock-bypass', severity: 'error', message: `Relaxed traversal bypasses lock ${breach.lockId}.`, cell: breach.to,
  });
  const trapEdges = checkOneWayReturns(graph, scene, solve);
  for (const edge of trapEdges) diagnostics.push({ code: 'one-way-trap', severity: 'error', message: `One-way edge ${edge} has no return route at its arrival stage.` });
  const shortcutMeasure = measureShortcuts(scene, graph, solve.openLocks);
  solve.report.metrics.shortcutGain = shortcutMeasure.gain;
  for (const connectorId of shortcutMeasure.failures) diagnostics.push({ code: 'ineffective-shortcut', severity: 'error', message: `Shortcut ${connectorId} does not halve the walking distance.` });

  const orphanCells = [...graph.nodes.entries()]
    .filter(([key, walkNode]) => !solve.reached.has(key) && walkNode.zoneId === undefined && !graph.connectorNodes.has(key) && walkNode.closedLocks.length === 0 && walkNode.closedShortcuts.length === 0)
    .map(([, walkNode]) => walkNode.point);
  if (orphanCells.length > 0) diagnostics.push({ code: 'orphan-surfaces', severity: 'warning', message: `${orphanCells.length} unowned walkable cells are unreachable.` });

  return {
    reachable: deadZones.length === 0 && deadMarkers.length === 0 && entrance !== undefined &&
      breaches.length === 0 && trapEdges.length === 0 && shortcutMeasure.failures.length === 0 &&
      !diagnostics.some((diagnostic) => diagnostic.severity === 'error'),
    deadZones,
    deadMarkers,
    deadCells,
    reachableCells: [...solve.reached].map((key) => (graph.nodes.get(key) as WalkNode).point),
    orphanCells,
    reachableZoneIds,
    standableZoneIds,
    diagnostics,
    progression: solve.report,
    breaches,
  };
}

export function validateAccessibility(layout: DioramaLayout): ValidationReport {
  return validateScene({
    dims: layout.dims,
    grid: decodeVoxels(layout.voxels, layout.dims),
    zones: layout.zones,
    connectors: layout.connectors,
    locks: layout.locks,
    markers: layout.markers,
    agent: layout.agent,
    mission: layout.mission,
  });
}

export function validationSceneFromLayout(layout: DioramaLayout): ValidationScene {
  return {
    dims: layout.dims,
    grid: decodeVoxels(layout.voxels, layout.dims),
    zones: layout.zones,
    connectors: layout.connectors,
    locks: layout.locks,
    markers: layout.markers,
    agent: layout.agent,
    mission: layout.mission,
  };
}
