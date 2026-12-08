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

export const VOXEL_KIND_INDEX: Readonly<Record<VoxelKind, number>> = Object.freeze({
  empty: 0,
  base: 1,
  platform: 2,
  cliff: 3,
  ramp: 4,
  stair: 5,
  bridge: 6,
  ladder: 7,
  shaft: 8,
  door: 9,
  wall: 10,
});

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

  public rawCells(): Uint8Array {
    return this.cells;
  }

  public getKindIndexAt(x: number, y: number, z: number): number {
    return this.cells[x + this.dims.x * (y + this.dims.y * z)] as number;
  }

  public getAt(x: number, y: number, z: number): VoxelKind {
    return VOXEL_KINDS[this.cells[x + this.dims.x * (y + this.dims.y * z)] as number] as VoxelKind;
  }

  public setAt(x: number, y: number, z: number, kind: VoxelKind): void {
    this.cells[x + this.dims.x * (y + this.dims.y * z)] = VOXEL_KIND_INDEX[kind];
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
    const kindIndex = VOXEL_KIND_INDEX[kind];
    if (kindIndex === undefined) {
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
    for (let index = 0; index < this.cells.length; index += 1) {
      if ((this.cells[index] as number) !== 0) count += 1;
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
