import { Triangle, Vector3 } from 'three';
import { decodeVoxels } from '../core';
import type { DioramaLayout, GridPoint } from '../core';
import type { DioramaMesh, MeshData, MeshNode } from '../meshing';

export interface DoorOwner {
  /** Stable app-side key: `lock:<lockId>` or `shortcut:<connectorId>`. */
  key: string;
  kind: 'lock' | 'shortcut';
  connectorId: string;
  lockId?: string;
  keyId?: string;
  opensFrom?: string;
  cells: GridPoint[];
}

export interface DoorGroupState {
  key: string;
  kind: 'lock' | 'shortcut';
  connectorId: string;
  lockId?: string;
  keyId?: string;
  opensFrom?: string;
  open: boolean;
  triangleCount: number;
  cells: GridPoint[];
}

interface DoorGroup extends DoorOwner {
  open: boolean;
  triangles: Triangle[];
}

const CELL_EPSILON = 1e-4;
export const SAFE_FLOOR_NORMAL_Y = 0.9;
const MAX_QUERY_STAMP = 2_147_483_647;

function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

export function trianglesFromMesh(mesh: MeshData): Triangle[] {
  const triangles: Triangle[] = [];
  for (let index = 0; index < mesh.indices.length; index += 3) {
    const corners = [0, 1, 2].map((corner) => {
      const offset = (mesh.indices[index + corner] as number) * 3;
      return new Vector3(
        mesh.positions[offset] as number,
        mesh.positions[offset + 1] as number,
        mesh.positions[offset + 2] as number,
      );
    });
    triangles.push(new Triangle(corners[0] as Vector3, corners[1] as Vector3, corners[2] as Vector3));
  }
  return triangles;
}

export function trianglesToMeshData(triangles: readonly Triangle[]): MeshData {
  const positions = new Float32Array(triangles.length * 9);
  const normals = new Float32Array(triangles.length * 9);
  const indices = new Uint32Array(triangles.length * 3);
  triangles.forEach((triangle, index) => {
    const normal = triangle.getNormal(new Vector3());
    for (const [corner, point] of [triangle.a, triangle.b, triangle.c].entries()) {
      const offset = index * 9 + corner * 3;
      positions[offset] = point.x;
      positions[offset + 1] = point.y;
      positions[offset + 2] = point.z;
      normals[offset] = normal.x;
      normals[offset + 1] = normal.y;
      normals[offset + 2] = normal.z;
      indices[index * 3 + corner] = index * 3 + corner;
    }
  });
  return { positions, normals, indices };
}

/** Interior point of the voxel a triangle face belongs to. Mesh normals point outward. */
function ownerCellForTriangle(triangle: Triangle, layerHeight: number): GridPoint | undefined {
  const centroid = triangle.getMidpoint(new Vector3());
  const normal = triangle.getNormal(new Vector3());
  const probe = centroid.clone().addScaledVector(normal, -0.01);
  return {
    x: Math.floor(probe.x + CELL_EPSILON),
    y: Math.floor((probe.y + CELL_EPSILON) / layerHeight),
    z: Math.floor(probe.z + CELL_EPSILON),
  };
}

function collectExplicitDoorNodes(root: MeshNode): MeshNode[] {
  const nodes: MeshNode[] = [];
  const visit = (node: MeshNode): void => {
    if (
      node.kind === 'collision' &&
      node.mesh !== undefined &&
      (typeof node.extras.lockId === 'string' || typeof node.extras.connectorId === 'string')
    ) {
      nodes.push(node);
      return;
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return nodes;
}

function explicitNodeOwner(node: MeshNode, groups: readonly DoorGroup[]): DoorGroup | undefined {
  const lockId = node.extras.lockId;
  if (typeof lockId === 'string') {
    return groups.find((group) => group.kind === 'lock' && group.lockId === lockId);
  }
  const connectorId = node.extras.connectorId;
  if (typeof connectorId === 'string') {
    return groups.find((group) => group.kind === 'shortcut' && group.connectorId === connectorId);
  }
  return undefined;
}

/**
 * Collision triangles split into static, wall and per-door groups. Door groups can be
 * toggled independently from the wall subset. The layout's voxels are the source of truth
 * for which cells are doors; mesh extras are preferred when the mesh contract provides
 * explicit Door_<n>-colonly nodes.
 */
export class CollisionWorld {
  private readonly groups: DoorGroup[];
  private readonly staticTriangles: Triangle[];
  private readonly wallTriangles: Triangle[];
  private readonly triangles: Triangle[];
  private readonly triangleGroups: Int32Array;
  private readonly queryStamps: Int32Array;
  private readonly gridCells: ReadonlyArray<readonly number[] | undefined>;
  private readonly gridMinCellX: number;
  private readonly gridMinCellZ: number;
  private readonly gridWidth: number;
  private readonly gridDepth: number;
  private readonly cellSize: number;
  private queryStamp = 0;
  private raycastData: MeshData | undefined;
  private cachedTriangles: Triangle[] | undefined;
  private cachedVersion = 0;
  private stateVersion = 0;
  public readonly lowestSolidFloorY: number;

  public constructor(
    layout: DioramaLayout,
    bundle: DioramaMesh,
    owners: readonly DoorOwner[],
    wallCells: readonly GridPoint[],
  ) {
    const grid = decodeVoxels(layout.voxels, layout.dims);
    this.groups = owners
      .map((owner): DoorGroup => ({
        ...owner,
        cells: owner.cells.filter((cell) => grid.get(cell) === 'door'),
        open: false,
        triangles: [],
      }))
      .filter((group) => group.cells.length > 0);
    const ownerByCell = new Map<string, DoorGroup>();
    for (const group of this.groups) {
      for (const cell of group.cells) ownerByCell.set(cellKey(cell), group);
    }
    const wallCellKeys = new Set(
      wallCells.filter((cell) => grid.get(cell) === 'wall').map((cell) => cellKey(cell)),
    );

    const staticTriangles: Triangle[] = [];
    const wallTriangles: Triangle[] = [];
    for (const triangle of trianglesFromMesh(bundle.collision)) {
      const cell = ownerCellForTriangle(triangle, layout.units.layerHeight);
      if (cell === undefined) {
        staticTriangles.push(triangle);
        continue;
      }
      const owner = ownerByCell.get(cellKey(cell));
      if (owner !== undefined) {
        owner.triangles.push(triangle);
      } else if (wallCellKeys.has(cellKey(cell))) {
        wallTriangles.push(triangle);
      } else {
        staticTriangles.push(triangle);
      }
    }

    // Newer mesh contracts split doors into `Door_<n>-colonly` nodes outside the
    // static Collision-colonly mesh. Read any such node defensively.
    for (const node of collectExplicitDoorNodes(bundle.root)) {
      const owner = explicitNodeOwner(node, this.groups);
      if (owner === undefined || node.mesh === undefined) continue;
      owner.triangles.push(...trianglesFromMesh(node.mesh));
    }

    this.staticTriangles = staticTriangles;
    this.wallTriangles = wallTriangles;
    this.cellSize = layout.units.cellSize;
    this.triangles = [
      ...staticTriangles,
      ...wallTriangles,
      ...this.groups.flatMap((group) => group.triangles),
    ];
    this.triangleGroups = new Int32Array(this.triangles.length);
    this.triangleGroups.fill(-1);
    let doorOffset = staticTriangles.length + wallTriangles.length;
    for (const [groupIndex, group] of this.groups.entries()) {
      this.triangleGroups.fill(groupIndex, doorOffset, doorOffset + group.triangles.length);
      doorOffset += group.triangles.length;
    }
    this.queryStamps = new Int32Array(this.triangles.length);

    let minCellX = Number.POSITIVE_INFINITY;
    let minCellZ = Number.POSITIVE_INFINITY;
    let maxCellX = Number.NEGATIVE_INFINITY;
    let maxCellZ = Number.NEGATIVE_INFINITY;
    let lowestSolidFloorY = Number.POSITIVE_INFINITY;
    const normal = new Vector3();
    for (const triangle of this.triangles) {
      minCellX = Math.min(minCellX, Math.floor(Math.min(triangle.a.x, triangle.b.x, triangle.c.x) / this.cellSize));
      minCellZ = Math.min(minCellZ, Math.floor(Math.min(triangle.a.z, triangle.b.z, triangle.c.z) / this.cellSize));
      maxCellX = Math.max(maxCellX, Math.floor(Math.max(triangle.a.x, triangle.b.x, triangle.c.x) / this.cellSize));
      maxCellZ = Math.max(maxCellZ, Math.floor(Math.max(triangle.a.z, triangle.b.z, triangle.c.z) / this.cellSize));
      if (triangle.getNormal(normal).y >= SAFE_FLOOR_NORMAL_Y) {
        lowestSolidFloorY = Math.min(lowestSolidFloorY, triangle.a.y, triangle.b.y, triangle.c.y);
      }
    }
    this.lowestSolidFloorY = lowestSolidFloorY;
    this.gridMinCellX = this.triangles.length === 0 ? 0 : minCellX;
    this.gridMinCellZ = this.triangles.length === 0 ? 0 : minCellZ;
    this.gridWidth = this.triangles.length === 0 ? 0 : maxCellX - minCellX + 1;
    this.gridDepth = this.triangles.length === 0 ? 0 : maxCellZ - minCellZ + 1;
    const gridCells: (number[] | undefined)[] = new Array<number[] | undefined>(this.gridWidth * this.gridDepth);
    for (const [triangleIndex, triangle] of this.triangles.entries()) {
      const triangleMinX = Math.floor(Math.min(triangle.a.x, triangle.b.x, triangle.c.x) / this.cellSize);
      const triangleMinZ = Math.floor(Math.min(triangle.a.z, triangle.b.z, triangle.c.z) / this.cellSize);
      const triangleMaxX = Math.floor(Math.max(triangle.a.x, triangle.b.x, triangle.c.x) / this.cellSize);
      const triangleMaxZ = Math.floor(Math.max(triangle.a.z, triangle.b.z, triangle.c.z) / this.cellSize);
      for (let cellZ = triangleMinZ; cellZ <= triangleMaxZ; cellZ += 1) {
        for (let cellX = triangleMinX; cellX <= triangleMaxX; cellX += 1) {
          const cellIndex = (cellZ - this.gridMinCellZ) * this.gridWidth + cellX - this.gridMinCellX;
          const indices = gridCells[cellIndex] ?? [];
          indices.push(triangleIndex);
          gridCells[cellIndex] = indices;
        }
      }
    }
    this.gridCells = gridCells;
  }

  public static fromMesh(layout: DioramaLayout, collision: MeshData): CollisionWorld {
    return new CollisionWorld(
      layout,
      {
        root: { name: 'Collision', kind: 'collision', extras: {}, children: [] },
        collision,
        navigation: { positions: new Float32Array(), normals: new Float32Array(), indices: new Uint32Array() },
        walkSurfaces: [],
        visualTriangles: 0,
        voxelBoxTriangles: 0,
      },
      [],
      [],
    );
  }

  public get version(): number {
    return this.stateVersion;
  }

  public get raycastMesh(): MeshData {
    this.raycastData ??= trianglesToMeshData(this.triangles);
    return this.raycastData;
  }

  public get totalTriangleCount(): number {
    return this.triangles.length;
  }

  /** Return enabled triangles whose XZ bounds overlap the query box, without duplicates. */
  public queryTrianglesInBox(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    out: Triangle[],
  ): Triangle[] {
    out.length = 0;
    if (this.gridWidth === 0 || this.gridDepth === 0 || minX > maxX || minZ > maxZ) return out;
    const minCellX = Math.max(this.gridMinCellX, Math.floor(minX / this.cellSize));
    const minCellZ = Math.max(this.gridMinCellZ, Math.floor(minZ / this.cellSize));
    const maxCellX = Math.min(this.gridMinCellX + this.gridWidth - 1, Math.floor(maxX / this.cellSize));
    const maxCellZ = Math.min(this.gridMinCellZ + this.gridDepth - 1, Math.floor(maxZ / this.cellSize));
    if (minCellX > maxCellX || minCellZ > maxCellZ) return out;

    if (this.queryStamp === MAX_QUERY_STAMP) {
      this.queryStamps.fill(0);
      this.queryStamp = 0;
    }
    this.queryStamp += 1;
    const stamp = this.queryStamp;
    for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ += 1) {
      const rowOffset = (cellZ - this.gridMinCellZ) * this.gridWidth - this.gridMinCellX;
      for (let cellX = minCellX; cellX <= maxCellX; cellX += 1) {
        const indices = this.gridCells[rowOffset + cellX];
        if (indices === undefined) continue;
        for (const triangleIndex of indices) {
          const groupIndex = this.triangleGroups[triangleIndex] ?? -1;
          if (groupIndex >= 0 && this.groups[groupIndex]?.open === true) continue;
          if (this.queryStamps[triangleIndex] === stamp) continue;
          this.queryStamps[triangleIndex] = stamp;
          const triangle = this.triangles[triangleIndex];
          if (triangle !== undefined) out.push(triangle);
        }
      }
    }
    return out;
  }

  /** Highest double-sided downward intersection in one XZ grid cell. */
  public raycastDown(
    x: number,
    z: number,
    maxY: number,
    minY = Number.NEGATIVE_INFINITY,
  ): number | undefined {
    if (this.gridWidth === 0 || this.gridDepth === 0) return undefined;
    const cellX = Math.floor(x / this.cellSize);
    const cellZ = Math.floor(z / this.cellSize);
    if (
      cellX < this.gridMinCellX || cellX >= this.gridMinCellX + this.gridWidth ||
      cellZ < this.gridMinCellZ || cellZ >= this.gridMinCellZ + this.gridDepth
    ) return undefined;
    const indices = this.gridCells[(cellZ - this.gridMinCellZ) * this.gridWidth + cellX - this.gridMinCellX];
    if (indices === undefined) return undefined;

    let highest: number | undefined;
    for (const triangleIndex of indices) {
      const groupIndex = this.triangleGroups[triangleIndex] ?? -1;
      if (groupIndex >= 0 && this.groups[groupIndex]?.open === true) continue;
      const triangle = this.triangles[triangleIndex];
      if (triangle === undefined) continue;
      const { a, b, c } = triangle;
      const denominator = (b.z - c.z) * (a.x - c.x) + (c.x - b.x) * (a.z - c.z);
      if (Math.abs(denominator) <= 1e-12) continue;
      const weightA = ((b.z - c.z) * (x - c.x) + (c.x - b.x) * (z - c.z)) / denominator;
      const weightB = ((c.z - a.z) * (x - c.x) + (a.x - c.x) * (z - c.z)) / denominator;
      const weightC = 1 - weightA - weightB;
      if (weightA < 0 || weightB < 0 || weightC < 0) continue;
      const y = weightA * a.y + weightB * b.y + weightC * c.y;
      if (y > maxY || y < minY) continue;
      if (highest === undefined || y > highest) highest = y;
    }
    return highest;
  }

  public setLockOpen(lockId: string, open: boolean): void {
    this.setGroupOpen((group) => group.kind === 'lock' && group.lockId === lockId, open);
  }

  public setShortcutOpen(connectorId: string, open: boolean): void {
    this.setGroupOpen((group) => group.kind === 'shortcut' && group.connectorId === connectorId, open);
  }

  public isLockOpen(lockId: string): boolean {
    return this.groups.some((group) => group.kind === 'lock' && group.lockId === lockId && group.open);
  }

  public isShortcutOpen(connectorId: string): boolean {
    return this.groups.some(
      (group) => group.kind === 'shortcut' && group.connectorId === connectorId && group.open,
    );
  }

  public doorStates(): DoorGroupState[] {
    return this.groups.map((group) => ({
      key: group.key,
      kind: group.kind,
      connectorId: group.connectorId,
      ...(group.lockId === undefined ? {} : { lockId: group.lockId }),
      ...(group.keyId === undefined ? {} : { keyId: group.keyId }),
      ...(group.opensFrom === undefined ? {} : { opensFrom: group.opensFrom }),
      open: group.open,
      triangleCount: group.triangles.length,
      cells: group.cells.map((cell) => ({ ...cell })),
    }));
  }

  /** Static + wall triangles plus every currently closed door group. */
  public enabledTriangles(): Triangle[] {
    if (this.cachedTriangles !== undefined && this.cachedVersion === this.stateVersion) {
      return this.cachedTriangles;
    }
    const triangles = [...this.staticTriangles, ...this.wallTriangles];
    for (const group of this.groups) {
      if (!group.open) triangles.push(...group.triangles);
    }
    this.cachedTriangles = triangles;
    this.cachedVersion = this.stateVersion;
    return triangles;
  }

  private setGroupOpen(match: (group: DoorGroup) => boolean, open: boolean): void {
    let changed = false;
    for (const group of this.groups) {
      if (!match(group) || group.open === open) continue;
      group.open = open;
      changed = true;
    }
    if (changed) {
      this.stateVersion += 1;
      this.cachedTriangles = undefined;
    }
  }
}

export function doorCellsByOwner(layout: DioramaLayout): Map<string, GridPoint[]> {
  const grid = decodeVoxels(layout.voxels, layout.dims);
  const result = new Map<string, GridPoint[]>();
  for (const lock of layout.locks) {
    const cells = lock.cells.filter((cell) => grid.get(cell) === 'door');
    if (cells.length > 0) result.set(`lock:${lock.id}`, cells);
  }
  return result;
}
