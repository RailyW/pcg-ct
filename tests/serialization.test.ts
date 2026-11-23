import { describe, expect, it } from 'vitest';
import {
  LayoutValidationError,
  VoxelGrid,
  decodeVoxels,
  deserializeLayout,
  encodeVoxels,
  serializeLayout,
} from '../src/core';
import { createExampleLayout } from '../src/app/example-layout';

function corruptedLayout(mutate: (candidate: any) => void): string {
  const candidate = structuredClone(createExampleLayout('corruption-test'));
  mutate(candidate);
  return JSON.stringify(candidate);
}

describe('voxel RLE', () => {
  it('round-trips every cell with deterministic x/y/z ordering', () => {
    const grid = new VoxelGrid({ x: 2, y: 2, z: 2 });
    grid.set({ x: 1, y: 0, z: 0 }, 'platform');
    grid.set({ x: 0, y: 1, z: 1 }, 'ladder');
    const encoded = encodeVoxels(grid);
    expect(encoded.encoding).toBe('rle');
    expect(encoded.data).toContain('*');
    expect(decodeVoxels(encoded, grid.dims).toUint8Array()).toEqual(grid.toUint8Array());
    expect(encodeVoxels(decodeVoxels(encoded, grid.dims))).toEqual(encoded);
  });
});

describe('Layout JSON boundary', () => {
  it('round-trips the complete handwritten example without changes', () => {
    const layout = createExampleLayout('round-trip');
    const json = serializeLayout(layout);
    expect(deserializeLayout(json)).toEqual(layout);
    expect(JSON.parse(json).version).toBe(1);
    expect(JSON.parse(json).voxels.encoding).toBe('rle');
  });

  it('is byte-for-byte deterministic for the same example and seed', () => {
    expect(serializeLayout(createExampleLayout('stable'))).toBe(
      serializeLayout(createExampleLayout('stable')),
    );
  });

  it('rejects malformed JSON and non-object roots with readable errors', () => {
    expect(() => deserializeLayout('{broken')).toThrow(LayoutValidationError);
    expect(() => deserializeLayout('{broken')).toThrow(/invalid JSON/);
    expect(() => deserializeLayout('[]')).toThrow(/layout: expected an object/);
  });

  it('rejects unsupported versions', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.version = 2; }))).toThrow(
      /layout\.version: unsupported version 2/,
    );
  });

  it('rejects dimensions that are invalid or disagree with parameters', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.dims.x = 0; }))).toThrow(
      /layout\.dims\.x: must be greater than zero/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.dims.x = 33; }))).toThrow(
      /dimensions must match/,
    );
  });

  it('rejects RLE whose decoded length is shorter or longer than the grid', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.voxels.data = '0*1'; }))).toThrow(
      /decoded length 1 does not match grid size/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.voxels.data = '0*999999'; }))).toThrow(
      /decoded length exceeds/,
    );
  });

  it('rejects malformed runs, zero counts and out-of-range palette indices', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.voxels.data = 'bad'; }))).toThrow(
      /invalid RLE run/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.voxels.data = '0*0'; }))).toThrow(
      /invalid RLE run/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.voxels.data = '99*1'; }))).toThrow(
      /palette index 99 is out of range/,
    );
  });

  it('rejects unknown enum values in every public enum field', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.voxels.kinds[0] = 'lava'; }))).toThrow(
      /unknown voxel kind "lava"/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.zones[0].support = 'floating'; }))).toThrow(
      /unknown zone support "floating"/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.connectors[0].kind = 'teleporter'; }))).toThrow(
      /unknown connector kind "teleporter"/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.connectors[0].dir = 'sideways'; }))).toThrow(
      /unknown direction "sideways"/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.markers[0].kind = 'respawn'; }))).toThrow(
      /unknown marker kind "respawn"/,
    );
  });

  it('rejects invalid units, encoding and parameter values', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.units.up = 'Z'; }))).toThrow(
      /layout\.units/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.voxels.encoding = 'raw'; }))).toThrow(
      /unknown encoding "raw"/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.params.width = 1000; }))).toThrow(
      /Parameter width/,
    );
  });

  it('rejects broken semantic references and duplicate element ids', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.connectors[0].from = 'missing'; }))).toThrow(
      /unknown zone missing/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.markers[0].id = layout.zones[0].id; }))).toThrow(
      /duplicate element id/,
    );
  });
});
