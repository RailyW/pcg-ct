import {
  VoxelGrid,
  decodeVoxels,
  encodeVoxels,
} from '../core';
import type { Connector, DioramaLayout, GridPoint, LayoutLock } from '../core';
import { buildDioramaMesh } from '../meshing';
import type { DioramaMesh } from '../meshing';
import type { DoorOwner } from './collision-world';

export interface PreviewSceneModel {
  bundle: DioramaMesh;
  /** True when doors/walls had to be split out of the mesh locally. */
  synthesized: boolean;
  doors: DoorOwner[];
  wallCells: GridPoint[];
}

function insideGrid(point: GridPoint, layout: DioramaLayout): boolean {
  return point.x >= 0 && point.y >= 0 && point.z >= 0 &&
    point.x < layout.dims.x && point.y < layout.dims.y && point.z < layout.dims.z;
}

function lockCells(layout: DioramaLayout, lock: LayoutLock, grid: VoxelGrid): GridPoint[] {
  return lock.cells.filter((cell) => insideGrid(cell, layout) && grid.get(cell) === 'door');
}

function shortcutCells(
  layout: DioramaLayout,
  connector: Connector,
  grid: VoxelGrid,
): GridPoint[] {
  if (connector.shortcut === undefined) return [];
  if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') return [];
  const first = connector.cells[0];
  if (first === undefined) return [];
  // Mirror core.shortcutDoorCells without assuming the mesh already placed them.
  const base = { x: first.x, y: first.y + 1, z: first.z };
  const cells = Array.from({ length: 4 }, (_, offset) => ({ x: base.x, y: base.y + offset, z: base.z }));
  return cells.filter((cell) => insideGrid(cell, layout) && grid.get(cell) === 'door');
}

export function collectDoorOwners(layout: DioramaLayout): DoorOwner[] {
  const grid = decodeVoxels(layout.voxels, layout.dims);
  const doors: DoorOwner[] = [];
  for (const lock of layout.locks) {
    const cells = lockCells(layout, lock, grid);
    if (cells.length === 0) continue;
    doors.push({
      key: `lock:${lock.id}`,
      kind: 'lock',
      connectorId: lock.connectorId,
      lockId: lock.id,
      keyId: lock.keyId,
      cells,
    });
  }
  for (const connector of layout.connectors) {
    if (connector.shortcut === undefined) continue;
    const cells = shortcutCells(layout, connector, grid);
    if (cells.length === 0) continue;
    doors.push({
      key: `shortcut:${connector.id}`,
      kind: 'shortcut',
      connectorId: connector.id,
      opensFrom: connector.shortcut.opensFrom,
      cells,
    });
  }
  return doors;
}

export function collectWallCells(layout: DioramaLayout): GridPoint[] {
  const grid = decodeVoxels(layout.voxels, layout.dims);
  const cells: GridPoint[] = [];
  for (let z = 0; z < layout.dims.z; z += 1) {
    for (let y = 0; y < layout.dims.y; y += 1) {
      for (let x = 0; x < layout.dims.x; x += 1) {
        if (grid.get({ x, y, z }) === 'wall') cells.push({ x, y, z });
      }
    }
  }
  return cells;
}

function sanitizeVoxels(layout: DioramaLayout): DioramaLayout {
  const grid = decodeVoxels(layout.voxels, layout.dims);
  const copy = new VoxelGrid(layout.dims, grid.toUint8Array());
  for (let z = 0; z < layout.dims.z; z += 1) {
    for (let y = 0; y < layout.dims.y; y += 1) {
      for (let x = 0; x < layout.dims.x; x += 1) {
        const kind = copy.get({ x, y, z });
        if (kind === 'door' || kind === 'wall') copy.set({ x, y, z }, 'empty');
      }
    }
  }
  return { ...layout, voxels: encodeVoxels(copy) };
}

/**
 * Builds the mesh used by the preview. Mesh contracts that already emit door/wall
 * nodes are used as-is; otherwise doors/walls are removed from the mesh input and
 * re-added locally so the app can still exercise key/door collision and overlays.
 */
export function buildPreviewScene(layout: DioramaLayout): PreviewSceneModel {
  const doors = collectDoorOwners(layout);
  const wallCells = collectWallCells(layout);
  try {
    return { bundle: buildDioramaMesh(layout), synthesized: false, doors, wallCells };
  } catch (error) {
    if (doors.length === 0 && wallCells.length === 0) throw error;
    const sanitized = sanitizeVoxels(layout);
    try {
      return {
        bundle: buildDioramaMesh(sanitized),
        synthesized: true,
        doors,
        wallCells,
      };
    } catch {
      throw error;
    }
  }
}
