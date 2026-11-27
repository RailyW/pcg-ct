import { Triangle, Vector3 } from 'three';
import { decodeVoxels, gridToWorld } from '../core';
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

function addBoxTriangles(
  output: Triangle[],
  cell: GridPoint,
  layout: DioramaLayout,
): void {
  const min = gridToWorld(cell, layout.units);
  const max = gridToWorld({ x: cell.x + 1, y: cell.y + 1, z: cell.z + 1 }, layout.units);
  const corners = [
    { x: min.x, y: min.y, z: min.z },
    { x: max.x, y: min.y, z: min.z },
    { x: max.x, y: min.y, z: max.z },
    { x: min.x, y: min.y, z: max.z },
    { x: min.x, y: max.y, z: min.z },
    { x: max.x, y: max.y, z: min.z },
    { x: max.x, y: max.y, z: max.z },
    { x: min.x, y: max.y, z: max.z },
  ].map((corner) => new Vector3(corner.x, corner.y, corner.z));
  const faces = [
    [0, 1, 2], [0, 2, 3],
    [4, 6, 5], [4, 7, 6],
    [0, 4, 5], [0, 5, 1],
    [3, 2, 6], [3, 6, 7],
    [0, 3, 7], [0, 7, 4],
    [1, 5, 6], [1, 6, 2],
  ] as const;
  for (const [a, b, c] of faces) {
    output.push(new Triangle(
      (corners[a] as Vector3).clone(),
      (corners[b] as Vector3).clone(),
      (corners[c] as Vector3).clone(),
    ));
  }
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
  private readonly raycastData: MeshData;
  private cachedTriangles: Triangle[] | undefined;
  private cachedVersion = 0;
  private stateVersion = 0;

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

    // Synthesized fallbacks (mesh without door/wall support) and any door group that
    // produced no triangles from the mesh still need solid boxes.
    for (const group of this.groups) {
      if (group.triangles.length > 0) continue;
      for (const cell of group.cells) addBoxTriangles(group.triangles, cell, layout);
    }
    if (wallTriangles.length === 0) {
      for (const cell of wallCells) {
        if (grid.get(cell) === 'wall') addBoxTriangles(wallTriangles, cell, layout);
      }
    }

    this.staticTriangles = staticTriangles;
    this.wallTriangles = wallTriangles;
    this.raycastData = trianglesToMeshData([
      ...staticTriangles,
      ...wallTriangles,
      ...this.groups.flatMap((group) => group.triangles),
    ]);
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
    return this.raycastData;
  }

  public get totalTriangleCount(): number {
    return this.raycastData.indices.length / 3;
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
