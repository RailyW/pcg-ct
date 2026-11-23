import type { GridDimensions, GridPoint, VoxelKind } from './layout';
import { VOXEL_KINDS } from './layout';
import { MAX_VOXEL_CELLS } from './params';

export function validateVoxelDimensions(dims: GridDimensions): number {
  for (const [axis, value] of Object.entries(dims)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Voxel grid dimension ${axis} must be a positive safe integer.`);
    }
  }
  const size = dims.x * dims.y * dims.z;
  if (!Number.isSafeInteger(size) || size > MAX_VOXEL_CELLS) {
    throw new Error(`Voxel grid cell count ${size} exceeds the maximum ${MAX_VOXEL_CELLS}.`);
  }
  return size;
}

export class VoxelGrid {
  public readonly dims: Readonly<GridDimensions>;
  public readonly size: number;
  private readonly cells: Uint8Array;

  public constructor(dims: GridDimensions, cells?: Uint8Array) {
    this.size = validateVoxelDimensions(dims);
    this.dims = Object.freeze({ ...dims });
    if (cells !== undefined && cells.length !== this.size) {
      throw new Error(`Voxel data length ${cells.length} does not match grid size ${this.size}.`);
    }
    if (cells?.some((kind) => kind >= VOXEL_KINDS.length)) {
      throw new Error('Voxel data contains an unknown kind index.');
    }
    this.cells = cells === undefined ? new Uint8Array(this.size) : cells.slice();
  }

  public get(point: GridPoint): VoxelKind {
    const kindIndex = this.cells[this.indexOf(point)];
    if (kindIndex === undefined) throw new Error('Voxel data is incomplete.');
    const kind = VOXEL_KINDS[kindIndex];
    if (kind === undefined) {
      throw new Error('Voxel data contains an unknown kind index.');
    }
    return kind;
  }

  public set(point: GridPoint, kind: VoxelKind): void {
    const kindIndex = VOXEL_KINDS.indexOf(kind);
    if (kindIndex < 0) {
      throw new Error(`Unknown voxel kind: ${String(kind)}.`);
    }
    this.cells[this.indexOf(point)] = kindIndex;
  }

  public indexOf(point: GridPoint): number {
    this.assertCell(point);
    return point.x + this.dims.x * (point.y + this.dims.y * point.z);
  }

  public toUint8Array(): Uint8Array {
    return this.cells.slice();
  }

  public countNonEmpty(): number {
    let count = 0;
    for (const kind of this.cells) {
      if (kind !== 0) count += 1;
    }
    return count;
  }

  private assertCell(point: GridPoint): void {
    if (
      !Number.isSafeInteger(point.x) ||
      !Number.isSafeInteger(point.y) ||
      !Number.isSafeInteger(point.z) ||
      point.x < 0 ||
      point.y < 0 ||
      point.z < 0 ||
      point.x >= this.dims.x ||
      point.y >= this.dims.y ||
      point.z >= this.dims.z
    ) {
      throw new RangeError(
        `Voxel coordinate (${point.x}, ${point.y}, ${point.z}) is outside the grid.`,
      );
    }
  }
}
