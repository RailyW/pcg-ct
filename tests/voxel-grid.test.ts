import { describe, expect, it } from 'vitest';
import { MAX_VOXEL_CELLS, VoxelGrid, cellCenterToWorld, gridToWorld, worldToGrid } from '../src/core';

describe('VoxelGrid', () => {
  it('uses x-fastest, then y, then z indexing', () => {
    const grid = new VoxelGrid({ x: 2, y: 3, z: 4 });
    expect(grid.indexOf({ x: 1, y: 2, z: 3 })).toBe(23);
    grid.set({ x: 1, y: 2, z: 3 }, 'bridge');
    expect(grid.get({ x: 1, y: 2, z: 3 })).toBe('bridge');
    expect(grid.countNonEmpty()).toBe(1);
  });

  it('rejects out-of-bounds and fractional coordinates', () => {
    const grid = new VoxelGrid({ x: 2, y: 2, z: 2 });
    expect(() => grid.get({ x: 2, y: 0, z: 0 })).toThrow(/outside the grid/);
    expect(() => grid.set({ x: 0.5, y: 0, z: 0 }, 'base')).toThrow(/outside the grid/);
  });

  it('validates raw data and returns defensive copies', () => {
    expect(() => new VoxelGrid({ x: 2, y: 2, z: 2 }, new Uint8Array(2))).toThrow(
      /does not match/,
    );
    const grid = new VoxelGrid({ x: 1, y: 1, z: 1 });
    const raw = grid.toUint8Array();
    raw[0] = 1;
    expect(grid.get({ x: 0, y: 0, z: 0 })).toBe('empty');
  });

  it('rejects dimensions above the shared cell-count limit', () => {
    expect(() => new VoxelGrid({ x: MAX_VOXEL_CELLS + 1, y: 1, z: 1 })).toThrow(
      new RegExp(`exceeds the maximum ${MAX_VOXEL_CELLS}`),
    );
  });
});

describe('grid and world coordinates', () => {
  it('uses 1 m horizontal cells, 0.5 m layers and Y-up', () => {
    expect(gridToWorld({ x: 2, y: 4, z: 3 })).toEqual({ x: 2, y: 2, z: 3 });
    expect(gridToWorld({ x: 0.5, y: 0.5, z: 0.5 })).toEqual({ x: 0.5, y: 0.25, z: 0.5 });
    expect(cellCenterToWorld({ x: 2, y: 4, z: 3 })).toEqual({ x: 2.5, y: 2.25, z: 3.5 });
  });

  it('round-trips grid and world points through the shared conversion functions', () => {
    const point = { x: 4.5, y: 7, z: 2.5 };
    expect(worldToGrid(gridToWorld(point))).toEqual(point);
  });
});
