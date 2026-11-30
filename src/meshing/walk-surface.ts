import type { Connector, DioramaLayout, GridPoint, VoxelGrid } from '../core';
import type { WalkSurface } from './types';

type PathDirection = 'north' | 'east' | 'south' | 'west';

const PATH_EDGES: Record<PathDirection, readonly [number, number]> = {
  north: [0, 3],
  east: [3, 2],
  south: [2, 1],
  west: [1, 0],
};

const OPPOSITE_PATH: Record<PathDirection, PathDirection> = {
  north: 'south',
  east: 'west',
  south: 'north',
  west: 'east',
};

function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

/** Doors are conditional openings: navigation treats them as passable. */
function passable(kind: string, connectorSurface = false): boolean {
  return kind === 'empty' || kind === 'door' ||
    (connectorSurface && (kind === 'ladder' || kind === 'shaft'));
}

function supporting(grid: VoxelGrid, point: GridPoint): boolean {
  const kind = grid.get(point);
  // Doors and sealing walls are never walk supports. The platform beneath a door
  // still yields a surface, which keeps the post-unlock route connected.
  return kind !== 'empty' && kind !== 'ladder' && kind !== 'shaft' && kind !== 'door' && kind !== 'wall';
}

function standable(layout: DioramaLayout, grid: VoxelGrid, support: GridPoint, connectorSurface: boolean): boolean {
  const standing = { x: support.x, y: support.y + 1, z: support.z };
  const headroomLayers = Math.ceil(layout.agent.height / layout.units.layerHeight);
  if (standing.y + headroomLayers > layout.dims.y) return false;
  for (let offset = 0; offset < headroomLayers; offset += 1) {
    if (!passable(grid.get({ x: standing.x, y: standing.y + offset, z: standing.z }), connectorSurface)) return false;
  }
  return true;
}

function hasSlopeHeadroom(layout: DioramaLayout, grid: VoxelGrid, surface: WalkSurface): boolean {
  const highest = Math.max(...surface.heights);
  for (let y = surface.support.y + 1; y < layout.dims.y; y += 1) {
    if (passable(grid.get({ x: surface.support.x, y, z: surface.support.z }), surface.connectorId !== undefined)) continue;
    return (y - highest) * layout.units.layerHeight >= layout.agent.height - 1e-9;
  }
  return true;
}

export function canSlopeBetween(left: WalkSurface, right: WalkSurface): boolean {
  if (left.connectorId !== undefined && left.connectorId === right.connectorId) return true;
  if (left.connectorId !== undefined && right.connectorId === undefined) {
    return right.seamConnectorIds.includes(left.connectorId);
  }
  if (right.connectorId !== undefined && left.connectorId === undefined) {
    return left.seamConnectorIds.includes(right.connectorId);
  }
  return false;
}

function directionBetween(from: GridPoint, to: GridPoint): PathDirection {
  if (to.x > from.x) return 'east';
  if (to.x < from.x) return 'west';
  if (to.z > from.z) return 'south';
  return 'north';
}

function neighbor(point: GridPoint, direction: PathDirection): GridPoint {
  switch (direction) {
    case 'north': return { ...point, z: point.z - 1 };
    case 'east': return { ...point, x: point.x + 1 };
    case 'south': return { ...point, z: point.z + 1 };
    case 'west': return { ...point, x: point.x - 1 };
  }
}

/** The realizer emits the primary path first and an optional parallel lane second. */
function connectorPaths(connector: Connector): GridPoint[][] {
  const cells = connector.cells;
  const half = cells.length / 2;
  if (Number.isInteger(half) && half >= 2) {
    const first = cells[0];
    const laneFirst = cells[half];
    if (first !== undefined && laneFirst !== undefined) {
      const offset = { x: laneFirst.x - first.x, z: laneFirst.z - first.z };
      if (
        Math.abs(offset.x) + Math.abs(offset.z) === 1 &&
        Array.from({ length: half }, (_, index) => {
          const primary = cells[index] as GridPoint;
          const lane = cells[index + half] as GridPoint;
          return lane.x - primary.x === offset.x && lane.z - primary.z === offset.z && lane.y === primary.y;
        }).every(Boolean)
      ) {
        return [cells.slice(0, half), cells.slice(half)];
      }
    }
  }
  return [cells];
}

function endpointProfileHeight(connector: Connector, support: GridPoint): number | undefined {
  if (connector.profile === undefined) return undefined;
  for (const path of connectorPaths(connector)) {
    if (cellKey(path[0] as GridPoint) === cellKey(support)) return connector.profile.edgeHeights[0];
    if (cellKey(path.at(-1) as GridPoint) === cellKey(support)) return connector.profile.edgeHeights.at(-1);
  }
  return undefined;
}

/** Builds planar per-path ramps. Bends and path endpoints are horizontal landings. */
export function buildWalkSurfaces(layout: DioramaLayout, grid: VoxelGrid): WalkSurface[] {
  const surfaces: WalkSurface[] = [];
  const byKey = new Map<string, WalkSurface>();
  const connectorCells = new Map<string, string>();
  const seamMembership = new Map<string, Set<string>>();
  const zoneFloorOwners = new Map<string, string>();
  for (const zone of layout.zones) {
    for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
      for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
        zoneFloorOwners.set(cellKey({ x, y: zone.floorY - 1, z }), zone.id);
      }
    }
  }
  const stepLayers = Math.ceil(layout.agent.stepHeight / layout.units.layerHeight);
  for (const connector of layout.connectors) {
    // Drops are vertical gameplay links: they never contribute walk surfaces or
    // navigation seams, because their source/target cells are standing-space cells.
    if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') continue;
    for (const cell of connector.cells) connectorCells.set(cellKey(cell), connector.id);
    const endpoints = connectorPaths(connector).flatMap((path) => [path[0], path.at(-1)]);
    for (const endpoint of endpoints) {
      if (endpoint === undefined) continue;
      for (const direction of Object.keys(PATH_EDGES) as PathDirection[]) {
        const adjacent = neighbor(endpoint, direction);
        for (let drop = -stepLayers; drop <= stepLayers; drop += 1) {
          const key = cellKey({ x: adjacent.x, y: endpoint.y + drop, z: adjacent.z });
          const owner = zoneFloorOwners.get(key);
          if (owner !== connector.from && owner !== connector.to) continue;
          const memberships = seamMembership.get(key) ?? new Set<string>();
          memberships.add(connector.id);
          seamMembership.set(key, memberships);
        }
      }
    }
  }

  for (let z = 0; z < layout.dims.z; z += 1) {
    for (let y = 0; y < layout.dims.y - 1; y += 1) {
      for (let x = 0; x < layout.dims.x; x += 1) {
        const support = { x, y, z };
        const connectorId = connectorCells.get(cellKey(support));
        if (!supporting(grid, support) || !standable(layout, grid, support, connectorId !== undefined)) continue;
        const surface: WalkSurface = {
          support,
          smooth: connectorId !== undefined,
          connectorId,
          seamConnectorIds: [...(seamMembership.get(cellKey(support)) ?? [])].sort(),
          heights: [y + 1, y + 1, y + 1, y + 1],
        };
        surfaces.push(surface);
        byKey.set(cellKey(support), surface);
      }
    }
  }

  for (const connector of layout.connectors) {
    // Drops are vertical gameplay links: they never contribute walk surfaces or
    // navigation seams, because their source/target cells are standing-space cells.
    if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') continue;
    for (const path of connectorPaths(connector)) {
      const landings = new Set<string>();
      const pathNeighbors = new Map<string, Map<PathDirection, string>>();
      for (let index = 1; index < path.length; index += 1) {
        const previous = path[index - 1] as GridPoint;
        const current = path[index] as GridPoint;
        const direction = directionBetween(previous, current);
        const forward = pathNeighbors.get(cellKey(previous)) ?? new Map<PathDirection, string>();
        forward.set(direction, cellKey(current));
        pathNeighbors.set(cellKey(previous), forward);
        const backwardDirection = directionBetween(current, previous);
        const backward = pathNeighbors.get(cellKey(current)) ?? new Map<PathDirection, string>();
        backward.set(backwardDirection, cellKey(previous));
        pathNeighbors.set(cellKey(current), backward);
      }
      for (let index = 1; index < path.length - 1; index += 1) {
        const previous = path[index - 1] as GridPoint;
        const current = path[index] as GridPoint;
        const next = path[index + 1] as GridPoint;
        if (directionBetween(previous, current) !== directionBetween(current, next)) {
          landings.add(cellKey(current));
        }
      }

      for (const [index, cell] of path.entries()) {
        const surface = byKey.get(cellKey(cell));
        if (surface === undefined) continue;
        for (const direction of Object.keys(PATH_EDGES) as PathDirection[]) {
          const adjacentKey = pathNeighbors.get(cellKey(cell))?.get(direction);
          if (adjacentKey === undefined) continue;
          const adjacent = byKey.get(adjacentKey);
          if (adjacent === undefined) continue;
          const ownHeight = surface.support.y + 1;
          const adjacentHeight = adjacent.support.y + 1;
          const adjacentIndex = path[index + 1] !== undefined && cellKey(path[index + 1] as GridPoint) === adjacentKey
            ? index + 1
            : index - 1;
          const declaredHeight = connector.profile?.edgeHeights[Math.max(index, adjacentIndex)];
          const edgeHeight = declaredHeight ?? (landings.has(cellKey(cell))
            ? ownHeight
            : landings.has(adjacentKey)
              ? adjacentHeight
              : (ownHeight + adjacentHeight) / 2);
          const [first, second] = PATH_EDGES[direction];
          surface.heights[first] = edgeHeight;
          surface.heights[second] = edgeHeight;
        }
      }
    }
  }
  for (const surface of surfaces) {
    // Zone floors and port-inside cells are landings: connector slopes meet the
    // Zone's contract height instead of moving the Zone edge to a midpoint.
    if (surface.connectorId !== undefined || surface.seamConnectorIds.length === 0) continue;
    for (const direction of Object.keys(PATH_EDGES) as PathDirection[]) {
      const adjacentPoint = neighbor(surface.support, direction);
      for (let drop = -stepLayers; drop <= stepLayers; drop += 1) {
        const adjacent = byKey.get(cellKey({ x: adjacentPoint.x, y: surface.support.y + drop, z: adjacentPoint.z }));
        if (adjacent?.connectorId === undefined || !surface.seamConnectorIds.includes(adjacent.connectorId)) continue;
        if (!canSlopeBetween(surface, adjacent)) continue;
        const connector = layout.connectors.find((candidate) => candidate.id === adjacent.connectorId) as Connector;
        const edgeHeight = endpointProfileHeight(connector, adjacent.support) ?? surface.support.y + 1;
        const [first, second] = PATH_EDGES[direction];
        surface.heights[first] = edgeHeight;
        surface.heights[second] = edgeHeight;
        const [otherFirst, otherSecond] = PATH_EDGES[OPPOSITE_PATH[direction]];
        adjacent.heights[otherFirst] = edgeHeight;
        adjacent.heights[otherSecond] = edgeHeight;
      }
    }
  }
  for (const surface of surfaces) {
    if (!hasSlopeHeadroom(layout, grid, surface)) {
      throw new Error(`${layout.seed} has insufficient capsule headroom above walk surface ${cellKey(surface.support)}.`);
    }
  }
  return surfaces;
}

export function walkSurfaceKey(point: GridPoint): string {
  return cellKey(point);
}
