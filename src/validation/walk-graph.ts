import { DEFAULT_UNITS, shortcutDoorCells } from '../core';
import type { Connector, Diagnostic, GridDimensions, GridPoint } from '../core';
import { headroomLayers, reach } from './physics';
import type { DoorOwner, TraversalGraph, ValidationScene, WalkEdge, WalkNode } from './types';

export function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

function insideGrid(scene: ValidationScene, point: GridPoint): boolean {
  return point.x >= 0 && point.y >= 0 && point.z >= 0 &&
    point.x < scene.dims.x && point.y < scene.dims.y && point.z < scene.dims.z;
}

function zoneAt(scene: ValidationScene, point: GridPoint): string | undefined {
  return scene.zones.find((zone) => point.y === zone.floorY &&
    point.x >= zone.aabb.min.x && point.x < zone.aabb.max.x &&
    point.z >= zone.aabb.min.z && point.z < zone.aabb.max.z)?.id;
}

function addUnique(values: string[], value: string): void {
  if (!values.includes(value)) values.push(value);
}

function addEdge(graph: TraversalGraph, edge: WalkEdge, both = true): void {
  const outgoing = graph.edges.get(edge.from) ?? [];
  outgoing.push(edge);
  graph.edges.set(edge.from, outgoing);
  if (both) addEdge(graph, { ...edge, from: edge.to, to: edge.from }, false);
}

function supporting(kind: string, relaxed: boolean): boolean {
  return kind !== 'empty' && kind !== 'ladder' && kind !== 'shaft' && (relaxed || kind !== 'wall');
}

function doorConditions(node: WalkNode, owner: DoorOwner, open: boolean): void {
  if (owner.lockId !== undefined) addUnique(open ? node.openLocks : node.closedLocks, owner.lockId);
  if (owner.shortcutId !== undefined) addUnique(open ? node.openShortcuts : node.closedShortcuts, owner.shortcutId);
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
  const cells = scene.grid.toUint8Array();
  const solid = new Uint8Array(cells.length);
  for (let index = 0; index < cells.length; index += 1) {
    const kind = cells[index];
    // empty, ladder and shaft are the only cells a body can occupy.
    solid[index] = kind !== 0 && kind !== 7 && kind !== 8 ? 1 : 0;
  }
  const blocked = new Uint8Array(cells.length);
  for (let z = 0; z < sizeZ; z += 1) {
    for (let x = 0; x < sizeX; x += 1) {
      for (let y = 0; y < sizeY; y += 1) {
        const base = x + sizeX * (y + sizeY * z);
        if (y + headroom > sizeY) {
          blocked[base] = 1;
          continue;
        }
        for (let offset = 0; offset < headroom; offset += 1) {
          if (solid[base + sizeX * offset] === 1) {
            blocked[base] = 1;
            break;
          }
        }
      }
    }
  }
  return { blocked, dims: scene.dims, headroom };
}

function relaxedJumpClear(clearance: JumpClearance, source: GridPoint, target: GridPoint, jumpLayers: number): boolean {
  const { blocked, dims, headroom } = clearance;
  for (const { x, z, t } of supercoverColumns(source, target, false)) {
    const y = Math.floor(jumpTrajectoryHeight(source, target, t, jumpLayers));
    if (x < 0 || z < 0 || x >= dims.x || z >= dims.z ||
      y < 0 || y + headroom > dims.y) return false;
    if (blocked[x + dims.x * (y + dims.y * z)] !== 0) return false;
  }
  return true;
}

export function buildTraversalGraph(scene: ValidationScene, mode: 'strict' | 'relaxed'): TraversalGraph {
  const nodes = new Map<string, WalkNode>();
  const zoneNodes = new Map<string, Set<string>>(scene.zones.map((zone) => [zone.id, new Set<string>()]));
  const connectorNodes = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const zones = new Map(scene.zones.map((zone) => [zone.id, zone]));
  const graph: TraversalGraph = { mode, nodes, edges: new Map(), zoneNodes, zones, connectorNodes, diagnostics };
  const doors = new Map<string, DoorOwner>();
  for (const lock of scene.locks) {
    for (const cell of lock.cells) doors.set(cellKey(cell), { lockId: lock.id, connectorId: lock.connectorId });
  }
  for (const connector of scene.connectors) {
    if (connector.shortcut === undefined) continue;
    for (const cell of shortcutDoorCells(
      connector,
      scene.zones,
      Math.ceil(scene.agent.stepHeight / DEFAULT_UNITS.layerHeight),
      scene.connectors.filter((part) => part.edgeId === connector.edgeId),
    )) {
      doors.set(cellKey(cell), { shortcutId: connector.id, connectorId: connector.id });
    }
  }
  const connectorCells = new Map<string, Connector[]>();
  for (const connector of scene.connectors) {
    for (const cell of connector.cells) {
      const key = cellKey(connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop'
        ? cell
        : { ...cell, y: cell.y + 1 });
      const owners = connectorCells.get(key) ?? [];
      owners.push(connector);
      connectorCells.set(key, owners);
    }
    if ((connector.kind === 'ladder' || connector.kind === 'shaft') && connector.endpoints !== undefined) {
      for (const endpoint of [connector.endpoints.lower, connector.endpoints.upper]) {
        // Zone-internal endpoints are targets for the walker; the existing Zone
        // adjacency already owns their G_min edges.
        if (zoneAt(scene, endpoint) !== undefined) continue;
        const key = cellKey(endpoint);
        const owners = connectorCells.get(key) ?? [];
        owners.push(connector);
        connectorCells.set(key, owners);
      }
    }
  }
  const ensureNode = (point: GridPoint): WalkNode => {
    const key = cellKey(point);
    let node = nodes.get(key);
    if (node === undefined) {
      node = {
        key,
        point,
        zoneId: zoneAt(scene, point),
        openLocks: [],
        closedLocks: [],
        openShortcuts: [],
        closedShortcuts: [],
        connectorIds: [],
      };
      const owner = doors.get(key);
      if (owner !== undefined) doorConditions(node, owner, true);
      nodes.set(key, node);
      if (node.zoneId !== undefined) (zoneNodes.get(node.zoneId) as Set<string>).add(key);
    }
    for (const connector of connectorCells.get(key) ?? []) {
      addUnique(node.connectorIds, connector.id);
      connectorNodes.add(key);
    }
    return node;
  };

  for (let z = 0; z < scene.dims.z; z += 1) {
    for (let y = 0; y < scene.dims.y - 1; y += 1) {
      for (let x = 0; x < scene.dims.x; x += 1) {
        const support = { x, y, z };
        const supportKind = scene.grid.get(support);
        if (!supporting(supportKind, mode === 'relaxed')) continue;
        const standing = { x, y: y + 1, z };
        if (standing.y + headroomLayers(scene.agent) > scene.dims.y) continue;
        let clear = true;
        const headDoors: DoorOwner[] = [];
        for (let offset = 0; offset < headroomLayers(scene.agent); offset += 1) {
          const cell = { x, y: standing.y + offset, z };
          const kind = scene.grid.get(cell);
          const owner = doors.get(cellKey(cell));
          if (owner !== undefined) headDoors.push(owner);
          if (kind !== 'empty' && kind !== 'ladder' && kind !== 'shaft' && kind !== 'door') clear = false;
        }
        if (!clear) continue;
        const node = ensureNode(standing);
        for (const owner of headDoors) doorConditions(node, owner, true);
        const supportOwner = doors.get(cellKey(support));
        if (supportOwner !== undefined) doorConditions(node, supportOwner, false);
      }
    }
  }

  for (const connector of scene.connectors) {
    if (connector.kind === 'ladder' || connector.kind === 'shaft') {
      for (const cell of connector.cells) {
        if (!insideGrid(scene, cell)) continue;
        const kind = scene.grid.get(cell);
        if (kind !== 'ladder' && kind !== 'shaft' && kind !== 'door') {
          diagnostics.push({ code: 'connector-missing-cell', severity: 'error', message: `Connector ${connector.id} lacks a vertical cell at ${cellKey(cell)}.` });
          continue;
        }
        ensureNode(cell);
      }
      if (connector.endpoints !== undefined) {
        for (const endpoint of [connector.endpoints.lower, connector.endpoints.upper]) {
          if (nodes.has(cellKey(endpoint))) ensureNode(endpoint);
        }
      }
    } else if (connector.kind === 'drop') {
      for (const cell of connector.cells) if (nodes.has(cellKey(cell))) ensureNode(cell);
    } else {
      for (const cell of connector.cells) {
        if (!insideGrid(scene, cell) || scene.grid.get(cell) !== connector.kind) {
          diagnostics.push({ code: 'connector-missing-cell', severity: 'error', message: `Connector ${connector.id} lacks a ${connector.kind} walk support at ${cellKey(cell)}.` });
          continue;
        }
        if (nodes.has(cellKey({ ...cell, y: cell.y + 1 }))) ensureNode({ ...cell, y: cell.y + 1 });
      }
    }
  }

  const verticalConnectorIds = new Set(scene.connectors.filter((connector) =>
    connector.kind === 'ladder' || connector.kind === 'shaft').map((connector) => connector.id));
  const canJoin = (left: WalkNode, right: WalkNode): string | undefined => {
    const shared = left.connectorIds.find((id) => right.connectorIds.includes(id));
    if (shared !== undefined) return shared;
    const connectorId = [...left.connectorIds, ...right.connectorIds].find((id) => {
      const connector = scene.connectors.find((candidate) => candidate.id === id);
      const otherZone = left.connectorIds.includes(id) ? right.zoneId : left.zoneId;
      return connector !== undefined && otherZone !== undefined && (connector.from === otherZone || connector.to === otherZone);
    });
    if (connectorId !== undefined) return connectorId;
    if (left.connectorIds.length > 0 || right.connectorIds.length > 0) return undefined;
    if (left.zoneId !== undefined && right.zoneId !== undefined && left.zoneId !== right.zoneId) return undefined;
    return undefined;
  };
  const joinable = (left: WalkNode, right: WalkNode): boolean => {
    if (canJoin(left, right) !== undefined) return true;
    if (left.connectorIds.length > 0 || right.connectorIds.length > 0) return false;
    return left.zoneId === undefined || right.zoneId === undefined || left.zoneId === right.zoneId;
  };
  const verticalEndpointStep = (left: WalkNode, right: WalkNode): boolean => {
    const shared = left.connectorIds.find((id) => right.connectorIds.includes(id) && verticalConnectorIds.has(id));
    const joined = canJoin(left, right);
    const connectorId = shared ?? (joined !== undefined && verticalConnectorIds.has(joined) ? joined : undefined);
    if (connectorId === undefined) return false;
    const connector = scene.connectors.find((candidate) => candidate.id === connectorId);
    if (connector?.endpoints === undefined) return false;
    const endpoints = connector.endpoints;
    const endpoint = (node: WalkNode): 'lower' | 'upper' | undefined => {
      if (zoneAt(scene, node.point) !== undefined) return undefined;
      if (cellKey(endpoints.lower) === node.key) return 'lower';
      if (cellKey(endpoints.upper) === node.key) return 'upper';
      return undefined;
    };
    const leftEndpoint = endpoint(left);
    const rightEndpoint = endpoint(right);
    if ((leftEndpoint === undefined) === (rightEndpoint === undefined)) return false;
    const endpointNode = leftEndpoint === undefined ? right : left;
    const endpointKind = (leftEndpoint ?? rightEndpoint) as 'lower' | 'upper';
    const other = leftEndpoint === undefined ? left : right;
    if (other.zoneId !== undefined) return other.point.y === endpointNode.point.y - 1;
    const extreme = endpointKind === 'lower'
      ? Math.min(...connector.cells.map((cell) => cell.y))
      : Math.max(...connector.cells.map((cell) => cell.y));
    return other.point.y === extreme && other.connectorIds.includes(connectorId);
  };
  const directions = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }];
  for (const node of nodes.values()) {
    const nodeHasVertical = node.connectorIds.some((id) => verticalConnectorIds.has(id));
    for (const direction of directions) {
      for (let dy = -Math.ceil(scene.agent.stepHeight / DEFAULT_UNITS.layerHeight); dy <= Math.ceil(scene.agent.stepHeight / DEFAULT_UNITS.layerHeight); dy += 1) {
        const other = nodes.get(cellKey({ x: node.point.x + direction.x, y: node.point.y + dy, z: node.point.z + direction.z }));
        if (other === undefined || !joinable(node, other)) continue;
        const otherHasVertical = other.connectorIds.some((id) => verticalConnectorIds.has(id));
        if ((nodeHasVertical || otherHasVertical) && dy !== 0 && !verticalEndpointStep(node, other)) continue;
        if (node.key.localeCompare(other.key) > 0) continue;
        const vertical = [...node.connectorIds, ...other.connectorIds].some((id) => verticalConnectorIds.has(id));
        addEdge(graph, { from: node.key, to: other.key, kind: vertical ? 'climb' : 'walk', connectorId: canJoin(node, other) });
      }
    }
    for (const id of node.connectorIds) {
      if (!verticalConnectorIds.has(id)) continue;
      for (const dy of [-1, 1]) {
        const other = nodes.get(cellKey({ ...node.point, y: node.point.y + dy }));
        if (other?.connectorIds.includes(id) === true && node.key.localeCompare(other.key) <= 0) {
          addEdge(graph, { from: node.key, to: other.key, kind: 'climb', connectorId: id });
        }
      }
    }
  }

  for (const connector of scene.connectors) {
    if (connector.kind !== 'drop') continue;
    const half = connector.cells.length / 2;
    for (let index = 0; index < half; index += 1) {
      const source = connector.cells[index] as GridPoint;
      const target = connector.cells[index + half] as GridPoint;
      if (nodes.has(cellKey(source)) && nodes.has(cellKey(target))) {
        addEdge(graph, { from: cellKey(source), to: cellKey(target), kind: 'drop', connectorId: connector.id }, false);
      }
    }
  }

  if (mode === 'relaxed') {
    const clearance = buildJumpClearance(scene);
    const byColumn = new Map<string, WalkNode[]>();
    for (const node of nodes.values()) {
      const key = `${node.point.x},${node.point.z}`;
      const column = byColumn.get(key) ?? [];
      column.push(node);
      byColumn.set(key, column);
    }
    const maximumReach = reach(scene.agent.maxDropLayers, scene.agent);
    for (const source of nodes.values()) {
      for (let dx = -maximumReach; dx <= maximumReach; dx += 1) {
        for (let dz = -maximumReach; dz <= maximumReach; dz += 1) {
          const distance = Math.max(Math.abs(dx), Math.abs(dz));
          if (distance <= 1) continue;
          for (const target of byColumn.get(`${source.point.x + dx},${source.point.z + dz}`) ?? []) {
            const rise = target.point.y - source.point.y;
            const drop = source.point.y - target.point.y;
            if (rise > scene.agent.jumpLayers || drop > scene.agent.maxDropLayers) continue;
            if (distance > reach(Math.max(0, drop), scene.agent)) continue;
            if (!relaxedJumpClear(clearance, source.point, target.point, scene.agent.jumpLayers)) continue;
            addEdge(graph, {
              from: source.key,
              to: target.key,
              kind: rise > 0 ? 'jump' : 'drop',
            }, false);
          }
        }
      }
    }
  }
  const entrance = scene.markers.find((marker) => marker.kind === 'entrance');
  if (entrance !== undefined && nodes.has(cellKey(entrance.position))) graph.entranceKey = cellKey(entrance.position);
  return graph;
}
