import { cellCenterToWorld, decodeVoxels, gridToWorld, shortcutDoorCells } from '../core';
import type {
  Connector,
  DioramaLayout,
  GridPoint,
  LayoutUnits,
  Marker,
  VoxelGrid,
  WorldPoint,
  Zone,
} from '../core';
import { MeshBuilder } from './mesh-builder';
import { buildNavigationMesh } from './navigation';
import type {
  DioramaMesh,
  MeshData,
  MeshNode,
  SolidVoxelKind,
  WalkSurface,
} from './types';
import { buildWalkSurfaces, canSlopeBetween, walkSurfaceKey } from './walk-surface';

export * from './types';
export { buildWalkSurfaces } from './walk-surface';

type FaceDirection = 'top' | 'bottom' | 'north' | 'east' | 'south' | 'west';

interface Face {
  cell: GridPoint;
  direction: FaceDirection;
}

interface GroupSpec {
  name: string;
  kind: MeshNode['kind'];
  voxelKind: SolidVoxelKind;
  extras: Record<string, unknown>;
  cells: GridPoint[];
}

const OUTWARD: Record<FaceDirection, readonly [number, number, number]> = {
  top: [0, 1, 0],
  bottom: [0, -1, 0],
  north: [0, 0, -1],
  east: [1, 0, 0],
  south: [0, 0, 1],
  west: [-1, 0, 0],
};

const SIDE_EDGES: Record<Exclude<FaceDirection, 'top' | 'bottom'>, readonly [number, number]> = {
  north: [0, 3],
  east: [3, 2],
  south: [2, 1],
  west: [1, 0],
};

function pointKey(point: GridPoint): string {
  return walkSurfaceKey(point);
}

function insideZoneBody(cell: GridPoint, zone: Zone): boolean {
  return (
    cell.x >= zone.aabb.min.x &&
    cell.x < zone.aabb.max.x &&
    cell.y >= zone.aabb.min.y &&
    cell.y < zone.aabb.max.y &&
    cell.z >= zone.aabb.min.z &&
    cell.z < zone.aabb.max.z
  );
}

function solid(grid: VoxelGrid, point: GridPoint): boolean {
  if (
    point.x < 0 ||
    point.y < 0 ||
    point.z < 0 ||
    point.x >= grid.dims.x ||
    point.y >= grid.dims.y ||
    point.z >= grid.dims.z
  ) return false;
  const kind = grid.get(point);
  // Doors are exported as independent Door_<n> meshes/collision nodes. Static
  // geometry treats their cells as open so the surrounding frames and the floor
  // beneath them survive when a door is opened at runtime.
  return kind !== 'empty' && kind !== 'ladder' && kind !== 'shaft' && kind !== 'door';
}

/** Door-local occlusion: inside a Door_<n> mesh, door cells still hide one another. */
function solidIncludingDoor(grid: VoxelGrid, point: GridPoint): boolean {
  if (gridCell(grid, point) === 'door') return true;
  return solid(grid, point);
}

function gridCell(grid: VoxelGrid, point: GridPoint) {
  if (
    point.x < 0 ||
    point.y < 0 ||
    point.z < 0 ||
    point.x >= grid.dims.x ||
    point.y >= grid.dims.y ||
    point.z >= grid.dims.z
  ) return 'empty' as const;
  return grid.get(point);
}

function sharedEdgeMatches(
  surface: WalkSurface,
  other: WalkSurface,
): boolean {
  return canSlopeBetween(surface, other);
}

function exposedFaces(
  grid: VoxelGrid,
  cell: GridPoint,
  surfaces: ReadonlyMap<string, WalkSurface>,
  stepLayers: number,
  isSolid: (grid: VoxelGrid, point: GridPoint) => boolean = solid,
): Face[] {
  const neighbors: readonly [FaceDirection, GridPoint][] = [
    ['top', { ...cell, y: cell.y + 1 }],
    ['bottom', { ...cell, y: cell.y - 1 }],
    ['north', { ...cell, z: cell.z - 1 }],
    ['east', { ...cell, x: cell.x + 1 }],
    ['south', { ...cell, z: cell.z + 1 }],
    ['west', { ...cell, x: cell.x - 1 }],
  ];
  return neighbors.filter(([direction, neighbor]) => {
    if (isSolid(grid, neighbor)) return false;
    const currentSurface = surfaces.get(pointKey(cell));
    if (direction === 'top' || direction === 'bottom' || currentSurface === undefined) return true;
    // The lower cell's sloped top replaces this higher cell's exposed riser.
    // Corner interpolation can make the visible seam one layer lower than the support step.
    for (let drop = 1; drop <= stepLayers + 1; drop += 1) {
      const lower = surfaces.get(pointKey({ x: neighbor.x, y: cell.y - drop, z: neighbor.z }));
      if (lower !== undefined && sharedEdgeMatches(currentSurface, lower)) return false;
    }
    return true;
  }).map(([direction]) => ({ cell, direction }));
}

function topQuad(
  units: LayoutUnits,
  cell: GridPoint,
  heights: WalkSurface['heights'],
): [WorldPoint, WorldPoint, WorldPoint, WorldPoint] {
  return [
    gridToWorld({ x: cell.x, y: heights[0], z: cell.z }, units),
    gridToWorld({ x: cell.x, y: heights[1], z: cell.z + 1 }, units),
    gridToWorld({ x: cell.x + 1, y: heights[2], z: cell.z + 1 }, units),
    gridToWorld({ x: cell.x + 1, y: heights[3], z: cell.z }, units),
  ];
}

function surfaceBottom(cell: GridPoint, surface: WalkSurface | undefined): number {
  if (surface === undefined) return cell.y;
  const lowest = Math.min(...surface.heights);
  return lowest <= cell.y ? lowest - 0.01 : cell.y;
}

function sideQuad(
  units: LayoutUnits,
  cell: GridPoint,
  direction: Exclude<FaceDirection, 'top' | 'bottom'>,
  heights: WalkSurface['heights'],
  bottom: number,
): [WorldPoint, WorldPoint, WorldPoint, WorldPoint] {
  const top = topQuad(units, cell, heights);
  const [first, second] = SIDE_EDGES[direction];
  const corners = [
    { x: cell.x, z: cell.z },
    { x: cell.x, z: cell.z + 1 },
    { x: cell.x + 1, z: cell.z + 1 },
    { x: cell.x + 1, z: cell.z },
  ] as const;
  const firstCorner = corners[first] as GridPoint;
  const secondCorner = corners[second] as GridPoint;
  const bottomFirst = gridToWorld({ x: firstCorner.x, y: bottom, z: firstCorner.z }, units);
  const bottomSecond = gridToWorld({ x: secondCorner.x, y: bottom, z: secondCorner.z }, units);
  return [bottomFirst, top[first] as WorldPoint, top[second] as WorldPoint, bottomSecond];
}

function faceQuad(
  layout: DioramaLayout,
  face: Face,
  surfaces: ReadonlyMap<string, WalkSurface>,
): [WorldPoint, WorldPoint, WorldPoint, WorldPoint] {
  const flat = (face.cell.y + 1) as number;
  const surface = surfaces.get(pointKey(face.cell));
  const heights = surface?.heights ?? [flat, flat, flat, flat];
  if (face.direction === 'top') return topQuad(layout.units, face.cell, heights);
  if (face.direction === 'bottom') {
    const { x, z } = face.cell;
    const y = surfaceBottom(face.cell, surface);
    return [
      gridToWorld({ x, y, z }, layout.units),
      gridToWorld({ x: x + 1, y, z }, layout.units),
      gridToWorld({ x: x + 1, y, z: z + 1 }, layout.units),
      gridToWorld({ x, y, z: z + 1 }, layout.units),
    ];
  }
  return sideQuad(layout.units, face.cell, face.direction, heights, surfaceBottom(face.cell, surface));
}

function flatTopHeight(face: Face, surfaces: ReadonlyMap<string, WalkSurface>): number | undefined {
  if (face.direction === 'bottom') return surfaceBottom(face.cell, surfaces.get(pointKey(face.cell)));
  const heights = surfaces.get(pointKey(face.cell))?.heights;
  if (heights === undefined) return face.cell.y + 1;
  return heights.every((height) => height === heights[0]) ? heights[0] : undefined;
}

function flatSideHeights(
  face: Face,
  surfaces: ReadonlyMap<string, WalkSurface>,
): { bottom: number; top: number } | undefined {
  if (face.direction === 'top' || face.direction === 'bottom') return undefined;
  const heights = surfaces.get(pointKey(face.cell))?.heights ?? [
    face.cell.y + 1,
    face.cell.y + 1,
    face.cell.y + 1,
    face.cell.y + 1,
  ];
  const [first, second] = SIDE_EDGES[face.direction];
  return heights[first] === heights[second]
    ? { bottom: surfaceBottom(face.cell, surfaces.get(pointKey(face.cell))), top: heights[first] as number }
    : undefined;
}

function buildGroupMesh(
  layout: DioramaLayout,
  grid: VoxelGrid,
  cells: GridPoint[],
  surfaces: ReadonlyMap<string, WalkSurface>,
  isSolid: (grid: VoxelGrid, point: GridPoint) => boolean = solid,
): MeshData | undefined {
  const builder = new MeshBuilder();
  const horizontal = new Map<string, Face[]>();
  const sides = new Map<string, Face[]>();

  for (const cell of cells) {
    for (const face of exposedFaces(
      grid,
      cell,
      surfaces,
      Math.ceil(layout.agent.stepHeight / layout.units.layerHeight),
      isSolid,
    )) {
      if (face.direction === 'top' || face.direction === 'bottom') {
        const plane = flatTopHeight(face, surfaces);
        if (plane === undefined) {
          builder.addQuad(faceQuad(layout, face, surfaces), OUTWARD[face.direction], face.direction === 'top');
        } else {
          const key = `${face.direction}|${plane}`;
          const faces = horizontal.get(key) ?? [];
          faces.push(face);
          horizontal.set(key, faces);
        }
        continue;
      }
      const heights = flatSideHeights(face, surfaces);
      if (heights === undefined) {
        builder.addQuad(faceQuad(layout, face, surfaces), OUTWARD[face.direction]);
      } else {
        const plane = face.direction === 'north'
          ? cell.z
          : face.direction === 'south'
            ? cell.z + 1
            : face.direction === 'east'
              ? cell.x + 1
              : cell.x;
        const key = `${face.direction}|${plane}|${heights.bottom}|${heights.top}`;
        const faces = sides.get(key) ?? [];
        faces.push(face);
        sides.set(key, faces);
      }
    }
  }

  for (const [key, faces] of horizontal) {
    const [direction, planeValue] = key.split('|');
    const plane = Number(planeValue);
    const pending = new Set(faces.map((face) => `${face.cell.x},${face.cell.z}`));
    const ordered = [...faces].sort((left, right) => left.cell.z - right.cell.z || left.cell.x - right.cell.x);
    for (const face of ordered) {
      const startKey = `${face.cell.x},${face.cell.z}`;
      if (!pending.has(startKey)) continue;
      let width = 1;
      while (pending.has(`${face.cell.x + width},${face.cell.z}`)) width += 1;
      let depth = 1;
      while (true) {
        let complete = true;
        for (let offset = 0; offset < width; offset += 1) {
          if (!pending.has(`${face.cell.x + offset},${face.cell.z + depth}`)) {
            complete = false;
            break;
          }
        }
        if (!complete) break;
        depth += 1;
      }
      for (let z = 0; z < depth; z += 1) {
        for (let x = 0; x < width; x += 1) pending.delete(`${face.cell.x + x},${face.cell.z + z}`);
      }
      const minX = face.cell.x;
      const minZ = face.cell.z;
      const maxX = minX + width;
      const maxZ = minZ + depth;
      const vertices: [WorldPoint, WorldPoint, WorldPoint, WorldPoint] = direction === 'top'
        ? [
            gridToWorld({ x: minX, y: plane, z: minZ }, layout.units),
            gridToWorld({ x: minX, y: plane, z: maxZ }, layout.units),
            gridToWorld({ x: maxX, y: plane, z: maxZ }, layout.units),
            gridToWorld({ x: maxX, y: plane, z: minZ }, layout.units),
          ]
        : [
            gridToWorld({ x: minX, y: plane, z: minZ }, layout.units),
            gridToWorld({ x: maxX, y: plane, z: minZ }, layout.units),
            gridToWorld({ x: maxX, y: plane, z: maxZ }, layout.units),
            gridToWorld({ x: minX, y: plane, z: maxZ }, layout.units),
          ];
      builder.addQuad(vertices, OUTWARD[direction as FaceDirection]);
    }
  }

  for (const [key, faces] of sides) {
    const [direction, planeValue, bottomValue, topValue] = key.split('|');
    const side = direction as Exclude<FaceDirection, 'top' | 'bottom'>;
    const plane = Number(planeValue);
    const bottom = Number(bottomValue);
    const top = Number(topValue);
    const ordered = [...faces].sort((left, right) => {
      const leftU = side === 'north' || side === 'south' ? left.cell.x : left.cell.z;
      const rightU = side === 'north' || side === 'south' ? right.cell.x : right.cell.z;
      return leftU - rightU;
    });
    let index = 0;
    while (index < ordered.length) {
      const first = ordered[index] as Face;
      const axis = side === 'north' || side === 'south' ? 'x' : 'z';
      let end = index + 1;
      while (
        end < ordered.length &&
        (ordered[end] as Face).cell[axis] === first.cell[axis] + (end - index)
      ) end += 1;
      const startU = first.cell[axis];
      const endU = startU + (end - index);
      const minX = axis === 'x' ? startU : plane;
      const maxX = axis === 'x' ? endU : plane;
      const minZ = axis === 'z' ? startU : plane;
      const maxZ = axis === 'z' ? endU : plane;
      const firstTop = gridToWorld({ x: minX, y: top, z: minZ }, layout.units);
      const secondTop = gridToWorld({ x: maxX, y: top, z: maxZ }, layout.units);
      const firstBottom = gridToWorld({ x: minX, y: bottom, z: minZ }, layout.units);
      const secondBottom = gridToWorld({ x: maxX, y: bottom, z: maxZ }, layout.units);
      const vertices: [WorldPoint, WorldPoint, WorldPoint, WorldPoint] =
        side === 'north' || side === 'east'
          ? [firstBottom, firstTop, secondTop, secondBottom]
          : [secondBottom, secondTop, firstTop, firstBottom];
      builder.addQuad(vertices, OUTWARD[side]);
      index = end;
    }
  }
  return builder.isEmpty ? undefined : builder.build();
}

function buildCollisionMesh(
  layout: DioramaLayout,
  grid: VoxelGrid,
  walkSurfaces: WalkSurface[],
  surfaces: ReadonlyMap<string, WalkSurface>,
): MeshData {
  const builder = new MeshBuilder();
  // Collision and navigation share WalkSurface as their source of truth. Navigation
  // may inset these quads for agent clearance; visual meshes remain independently grouped.
  for (const surface of walkSurfaces) {
    builder.addQuad(topQuad(layout.units, surface.support, surface.heights), [0, 1, 0], true);
  }
  for (let z = 0; z < grid.dims.z; z += 1) {
    for (let y = 0; y < grid.dims.y; y += 1) {
      for (let x = 0; x < grid.dims.x; x += 1) {
        const cell = { x, y, z };
        if (!solid(grid, cell)) continue;
        for (const face of exposedFaces(
          grid,
          cell,
          surfaces,
          Math.ceil(layout.agent.stepHeight / layout.units.layerHeight),
        )) {
          // Walk tops were added above; all other exposed faces remain physical walls,
          // ceilings, undersides or non-walkable obstacle tops.
          if (face.direction === 'top' && surfaces.has(pointKey(cell))) continue;
          builder.addQuad(faceQuad(layout, face, surfaces), OUTWARD[face.direction], face.direction === 'top');
        }
      }
    }
  }
  return builder.build();
}

function verticalMesh(layout: DioramaLayout, connector: Connector): MeshData {
  const builder = new MeshBuilder();
  const first = connector.cells[0];
  if (first === undefined) throw new Error(`Vertical connector ${connector.id} has no cells.`);
  for (const cell of connector.cells) {
    builder.addAxisBox(
      layout.units,
      { x: cell.x + 0.16, y: cell.y + 0.41, z: cell.z + 0.42 },
      { x: cell.x + 0.84, y: cell.y + 0.59, z: cell.z + 0.58 },
    );
  }
  const minY = Math.min(...connector.cells.map((cell) => cell.y));
  const maxY = Math.max(...connector.cells.map((cell) => cell.y)) + 1;
  for (const offset of [0.22, 0.72]) {
    builder.addAxisBox(
      layout.units,
      { x: first.x + offset, y: minY, z: first.z + 0.46 },
      { x: first.x + offset + 0.08, y: maxY, z: first.z + 0.54 },
    );
  }
  return builder.build();
}

function standingWorld(cell: GridPoint, units: LayoutUnits): WorldPoint {
  const center = cellCenterToWorld(cell, units);
  return { ...center, y: gridToWorld({ x: 0, y: cell.y, z: 0 }, units).y };
}

export function verticalEndpoints(connector: Connector): { lower: GridPoint; upper: GridPoint } | undefined {
  if (connector.kind !== 'ladder' && connector.kind !== 'shaft') return undefined;
  const sorted = [...connector.cells].sort((left, right) => left.y - right.y);
  const lower = sorted[0];
  const upper = sorted.at(-1);
  return lower === undefined || upper === undefined ? undefined : { lower, upper };
}

function connectorNode(layout: DioramaLayout, connector: Connector, index: number, mesh?: MeshData): MeshNode {
  const kind = connector.kind[0]?.toUpperCase() + connector.kind.slice(1);
  const extras: Record<string, unknown> = {
    kind: connector.kind,
    id: connector.id,
    from: connector.from,
    to: connector.to,
  };
  const endpoints = verticalEndpoints(connector);
  if (endpoints !== undefined) {
    extras.endpoints = [
      standingWorld(endpoints.lower, layout.units),
      standingWorld(endpoints.upper, layout.units),
    ];
    extras.gridEndpoints = [endpoints.lower, endpoints.upper];
  }
  return {
    name: `${kind}_${String(index).padStart(2, '0')}`,
    kind: 'connector',
    // Drops are not emitted as nodes today, but keep the type honest for the helper.
    voxelKind: connector.kind === 'drop' ? undefined : connector.kind,
    extras,
    mesh,
    children: [],
  };
}

function markerNode(marker: Marker, units: LayoutUnits): MeshNode {
  const suffix = marker.kind === 'poi'
    ? marker.id.replace('marker_poi_', 'Poi_')
    : marker.kind === 'key'
      ? `Key_${marker.keyId ?? marker.id}`
      : marker.kind[0]?.toUpperCase() + marker.kind.slice(1);
  return {
    name: `Marker_${suffix}`,
    kind: 'marker',
    extras: {
      kind: marker.kind,
      id: marker.id,
      gridPosition: marker.position,
      ...(marker.keyId === undefined ? {} : { keyId: marker.keyId }),
    },
    position: standingWorld(marker.position, units),
    children: [],
  };
}

function groupNode(group: GroupSpec, mesh?: MeshData): MeshNode {
  return {
    name: group.name,
    kind: group.kind,
    voxelKind: group.voxelKind,
    extras: group.extras,
    mesh,
    children: [],
  };
}

/** Shared colour for shortcut doors, which have no LayoutLock of their own. */
const SHORTCUT_DOOR_COLOR = 0x0ea5e9;

interface DoorOwnerSpec {
  name: string;
  cells: GridPoint[];
  extras: Record<string, unknown>;
  collisionName: string;
  collisionExtras: Record<string, unknown>;
}

function copyCells(cells: readonly GridPoint[]): GridPoint[] {
  return cells.map((cell) => ({ ...cell }));
}

function insideGridCell(grid: VoxelGrid, point: GridPoint): boolean {
  return (
    point.x >= 0 &&
    point.y >= 0 &&
    point.z >= 0 &&
    point.x < grid.dims.x &&
    point.y < grid.dims.y &&
    point.z < grid.dims.z
  );
}

/**
 * Doors are owned semantically: one node per LayoutLock plus one per horizontal
 * shortcut. Voxel order is irrelevant; names come from the layout arrays so they
 * stay stable across both generation and serialization round-trips.
 */
function doorOwnerSpecs(layout: DioramaLayout, grid: VoxelGrid): {
  owners: DoorOwnerSpec[];
  cellOwners: Map<string, string>;
} {
  const owners: DoorOwnerSpec[] = [];
  const cellOwners = new Map<string, string>();
  const claim = (cells: readonly GridPoint[], owner: string): void => {
    for (const cell of cells) {
      if (!insideGridCell(grid, cell) || grid.get(cell) !== 'door') continue;
      const key = pointKey(cell);
      const existing = cellOwners.get(key);
      if (existing !== undefined && existing !== owner) {
        throw new Error(`Door voxel ${key} is claimed by both ${existing} and ${owner}.`);
      }
      cellOwners.set(key, owner);
    }
  };

  for (const [index, lock] of layout.locks.entries()) {
    const name = `Door_${String(index + 1).padStart(2, '0')}`;
    const declared = copyCells(lock.cells);
    const cells = declared.filter((cell) => insideGridCell(grid, cell) && grid.get(cell) === 'door');
    claim(declared, name);
    owners.push({
      name,
      cells,
      extras: {
        kind: 'door',
        id: lock.id,
        lockId: lock.id,
        keyId: lock.keyId,
        color: lock.color,
        connectorId: lock.connectorId,
        gridCells: declared,
      },
      collisionName: `${name}-colonly`,
      collisionExtras: {
        kind: 'collision',
        id: `${lock.id}_collision`,
        lockId: lock.id,
        keyId: lock.keyId,
        connectorId: lock.connectorId,
        gridCells: copyCells(declared),
      },
    });
  }

  let shortcutIndex = 0;
  for (const connector of layout.connectors) {
    if (connector.shortcut === undefined) continue;
    const derived = shortcutDoorCells(
      connector,
      layout.zones,
      Math.ceil(layout.agent.stepHeight / layout.units.layerHeight),
      layout.connectors.filter((part) => part.edgeId === connector.edgeId),
    );
    if (derived.length === 0) continue;
    const cells = derived.filter((cell) => insideGridCell(grid, cell) && grid.get(cell) === 'door');
    if (cells.length === 0) continue;
    shortcutIndex += 1;
    const name = `Door_Shortcut_${String(shortcutIndex).padStart(2, '0')}`;
    claim(derived, name);
    owners.push({
      name,
      cells,
      extras: {
        kind: 'door',
        id: `door_${connector.id}`,
        connectorId: connector.id,
        opensFrom: connector.shortcut.opensFrom,
        color: SHORTCUT_DOOR_COLOR,
        gridCells: cells.map((cell) => ({ ...cell })),
      },
      collisionName: `${name}-colonly`,
      collisionExtras: {
        kind: 'collision',
        id: `door_${connector.id}_collision`,
        connectorId: connector.id,
        opensFrom: connector.shortcut.opensFrom,
        gridCells: cells.map((cell) => ({ ...cell })),
      },
    });
  }

  return { owners, cellOwners };
}

function groupWallCells(cells: readonly GridPoint[]): GridPoint[][] {
  const lookup = new Map(cells.map((cell) => [pointKey(cell), cell]));
  const visited = new Set<string>();
  const groups: GridPoint[][] = [];
  const neighborOffsets = [
    { x: 0, y: 0, z: -1 },
    { x: 0, y: 0, z: 1 },
    { x: -1, y: 0, z: 0 },
    { x: 1, y: 0, z: 0 },
    { x: 0, y: -1, z: 0 },
    { x: 0, y: 1, z: 0 },
  ] as const;
  for (const start of cells) {
    const startKey = pointKey(start);
    if (visited.has(startKey)) continue;
    visited.add(startKey);
    const group: GridPoint[] = [];
    const queue: GridPoint[] = [start];
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index] as GridPoint;
      group.push(current);
      for (const offset of neighborOffsets) {
        const neighbor = { x: current.x + offset.x, y: current.y + offset.y, z: current.z + offset.z };
        const key = pointKey(neighbor);
        const match = lookup.get(key);
        if (match === undefined || visited.has(key)) continue;
        visited.add(key);
        queue.push(match);
      }
    }
    groups.push(group);
  }
  return groups;
}

function doorNode(spec: DoorOwnerSpec, mesh?: MeshData): MeshNode {
  return {
    name: spec.name,
    kind: 'door',
    voxelKind: 'door',
    extras: spec.extras,
    mesh,
    children: [],
  };
}

function doorCollisionNode(spec: DoorOwnerSpec, mesh: MeshData): MeshNode {
  return {
    name: spec.collisionName,
    kind: 'collision',
    extras: spec.collisionExtras,
    mesh,
    children: [],
  };
}

function wallNode(name: string, cells: GridPoint[], mesh?: MeshData): MeshNode {
  return {
    name,
    kind: 'wall',
    voxelKind: 'wall',
    extras: { kind: 'wall', id: name.toLowerCase(), gridCells: copyCells(cells) },
    mesh,
    children: [],
  };
}

export function buildDioramaMesh(layout: DioramaLayout): DioramaMesh {
  const grid = decodeVoxels(layout.voxels, layout.dims);
  const walkSurfaces = buildWalkSurfaces(layout, grid);
  const surfaces = new Map(walkSurfaces.map((surface) => [pointKey(surface.support), surface]));
  const connectorCells = new Map<string, Connector>();
  for (const connector of layout.connectors) {
    for (const cell of connector.cells) connectorCells.set(pointKey(cell), connector);
  }
  const doors = doorOwnerSpecs(layout, grid);
  const wallCells: GridPoint[] = [];

  const base: GroupSpec = {
    name: 'Base',
    kind: 'base',
    voxelKind: 'base',
    extras: { kind: 'base', id: 'base' },
    cells: [],
  };
  const zoneParts = new Map<string, { floor: GroupSpec; cliff: GroupSpec }>();
  for (const zone of layout.zones) {
    const name = zone.id.replace(/^zone_/, 'Zone_');
    zoneParts.set(zone.id, {
      floor: {
        name: `${name}_Floor`,
        kind: 'zone_floor',
        voxelKind: 'platform',
        extras: { kind: 'zone_floor', id: `${zone.id}_floor`, zoneId: zone.id },
        cells: [],
      },
      cliff: {
        name: `${name}_Cliff`,
        kind: 'zone_cliff',
        voxelKind: 'cliff',
        extras: { kind: 'zone_cliff', id: `${zone.id}_cliff`, zoneId: zone.id },
        cells: [],
      },
    });
  }
  const connectorGroups = new Map<string, GroupSpec>();
  for (const [index, connector] of layout.connectors.entries()) {
    // Ladder/shaft geometry is procedural; drops are gameplay links with no entity.
    if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') continue;
    connectorGroups.set(connector.id, {
      name: connectorNode(layout, connector, index).name,
      kind: 'connector',
      voxelKind: connector.kind,
      extras: { kind: connector.kind, id: connector.id, from: connector.from, to: connector.to },
      cells: [],
    });
  }

  for (let z = 0; z < grid.dims.z; z += 1) {
    for (let y = 0; y < grid.dims.y; y += 1) {
      for (let x = 0; x < grid.dims.x; x += 1) {
        const cell = { x, y, z };
        const kind = grid.get(cell);
        if (kind === 'empty' || kind === 'ladder' || kind === 'shaft') continue;
        if (kind === 'base') {
          base.cells.push(cell);
          continue;
        }
        if (kind === 'platform' || kind === 'cliff') {
          const zone = layout.zones.find((candidate) => insideZoneBody(cell, candidate));
          const parts = zone === undefined ? undefined : zoneParts.get(zone.id);
          if (parts === undefined) throw new Error(`No Zone owns voxel (${x}, ${y}, ${z}).`);
          parts[kind === 'platform' ? 'floor' : 'cliff'].cells.push(cell);
          continue;
        }
        if (kind === 'door') {
          if (!doors.cellOwners.has(pointKey(cell))) {
            throw new Error(`${layout.seed}: no LayoutLock or shortcut owns door voxel (${x}, ${y}, ${z}).`);
          }
          continue;
        }
        if (kind === 'wall') {
          wallCells.push(cell);
          continue;
        }
        const connector = connectorCells.get(pointKey(cell));
        const group = connector === undefined ? undefined : connectorGroups.get(connector.id);
        if (group === undefined) throw new Error(`No Connector owns voxel (${x}, ${y}, ${z}).`);
        group.cells.push(cell);
      }
    }
  }

  let visualTriangles = 0;
  const addVisual = (node: MeshNode): void => {
    if (node.mesh !== undefined) visualTriangles += node.mesh.indices.length / 3;
  };

  const root: MeshNode = {
    name: `Diorama_${layout.seed}`,
    kind: 'diorama',
    extras: { kind: 'diorama', id: 'diorama', seed: layout.seed },
    children: [],
  };
  const baseMesh = buildGroupMesh(layout, grid, base.cells, surfaces);
  const baseNode = groupNode(base, baseMesh);
  addVisual(baseNode);
  root.children.push(baseNode);

  for (const zone of layout.zones) {
    const parts = zoneParts.get(zone.id);
    if (parts === undefined) throw new Error(`Missing mesh groups for ${zone.id}.`);
    const zoneNode: MeshNode = {
      name: zone.id.replace(/^zone_/, 'Zone_'),
      kind: 'zone',
      extras: { kind: 'zone', id: zone.id, tier: zone.tier, support: zone.support },
      children: [],
    };
    for (const part of [parts.floor, parts.cliff]) {
      if (part.cells.length === 0) continue;
      const node = groupNode(part, buildGroupMesh(layout, grid, part.cells, surfaces));
      addVisual(node);
      zoneNode.children.push(node);
    }
    root.children.push(zoneNode);
  }

  for (const [index, connector] of layout.connectors.entries()) {
    if (connector.kind === 'drop') continue;
    const vertical = connector.kind === 'ladder' || connector.kind === 'shaft';
    const mesh = vertical
      ? verticalMesh(layout, connector)
      : buildGroupMesh(layout, grid, connectorGroups.get(connector.id)?.cells ?? [], surfaces);
    const node = connectorNode(layout, connector, index, mesh);
    addVisual(node);
    root.children.push(node);
  }

  for (const spec of doors.owners) {
    // Door-local meshing keeps internal faces hidden, while the shared static
    // collision excludes these cells entirely.
    const mesh = spec.cells.length === 0
      ? undefined
      : buildGroupMesh(layout, grid, spec.cells, surfaces, solidIncludingDoor);
    const visual = doorNode(spec, mesh);
    addVisual(visual);
    root.children.push(visual);
    if (mesh !== undefined) root.children.push(doorCollisionNode(spec, mesh));
  }

  for (const [index, cells] of groupWallCells(wallCells).entries()) {
    const name = `Wall_${String(index + 1).padStart(2, '0')}`;
    const node = wallNode(name, cells, buildGroupMesh(layout, grid, cells, surfaces));
    addVisual(node);
    root.children.push(node);
  }

  root.children.push({
    name: 'Markers',
    kind: 'markers',
    extras: { kind: 'markers', id: 'markers' },
    children: layout.markers.map((marker) => markerNode(marker, layout.units)),
  });

  const collision = buildCollisionMesh(layout, grid, walkSurfaces, surfaces);
  const navigation = buildNavigationMesh(layout, walkSurfaces);
  root.children.push({
    name: 'Collision-colonly',
    kind: 'collision',
    extras: { kind: 'collision', id: 'collision' },
    mesh: collision,
    children: [],
  });
  root.children.push({
    name: 'NavMesh-navmesh',
    kind: 'navigation',
    extras: { kind: 'navigation', id: 'navigation' },
    mesh: navigation,
    children: [],
  });

  return {
    root,
    collision,
    navigation,
    walkSurfaces,
    visualTriangles,
    voxelBoxTriangles: grid.countNonEmpty() * 12,
  };
}
