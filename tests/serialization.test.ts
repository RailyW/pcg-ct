import { describe, expect, it } from 'vitest';
import {
  LayoutValidationError,
  MAX_VOXEL_CELLS,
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

function reverseKeys(value: any): any {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).reverse().map(([key, nested]) => [key, reverseKeys(nested)]),
    );
  }
  return value;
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

  it('rejects excessive dimensions before allocating a voxel array', () => {
    expect(() => decodeVoxels(null, { x: MAX_VOXEL_CELLS + 1, y: 1, z: 1 })).toThrow(
      new RegExp(`exceeds the maximum ${MAX_VOXEL_CELLS}`),
    );
  });
});

describe('Layout JSON boundary', () => {
  it('round-trips the complete handwritten example without changes', () => {
    const layout = createExampleLayout('round-trip');
    const json = serializeLayout(layout);
    expect(deserializeLayout(json)).toEqual(layout);
    expect(JSON.parse(json).version).toBe(2);
    expect(JSON.parse(json).voxels.encoding).toBe('rle');
  });

  it('is byte-for-byte deterministic for the same example and seed', () => {
    expect(serializeLayout(createExampleLayout('stable'))).toBe(
      serializeLayout(createExampleLayout('stable')),
    );
  });

  it('canonicalizes object key order and non-canonical RLE runs', () => {
    const layout = createExampleLayout('canonical');
    const canonical = serializeLayout(layout);
    const reversed = reverseKeys(layout);
    expect(serializeLayout(reversed)).toBe(canonical);
    expect(deserializeLayout(JSON.stringify(reversed))).toEqual(layout);

    const splitRuns = structuredClone(layout) as any;
    const [firstRun, ...remainingRuns] = splitRuns.voxels.data.split(',');
    const [paletteIndex, count] = firstRun.split('*');
    splitRuns.voxels.data = [
      `${paletteIndex}*1`,
      `${paletteIndex}*${Number(count) - 1}`,
      ...remainingRuns,
    ].join(',');
    expect(deserializeLayout(JSON.stringify(splitRuns))).toEqual(layout);
    expect(serializeLayout(splitRuns)).toBe(canonical);
  });

  it('rejects unknown fields at the root and arbitrary nested levels', () => {
    const cases: [(layout: any) => void, RegExp][] = [
      [(layout) => { layout.extra = true; }, /layout: unknown field "extra"/],
      [(layout) => { layout.voxels.extra = true; }, /layout\.voxels: unknown field "extra"/],
      [(layout) => { layout.zones[0].aabb.min.extra = 0; }, /layout\.zones\[0\]\.aabb\.min: unknown field "extra"/],
      [(layout) => { layout.connectors[0].cells[0].extra = 0; }, /layout\.connectors\[0\]\.cells\[0\]: unknown field "extra"/],
      [(layout) => { layout.markers[0].position.extra = 0; }, /layout\.markers\[0\]\.position: unknown field "extra"/],
      [(layout) => { layout.agent.extra = true; }, /layout\.agent: unknown field "extra"/],
      [(layout) => { layout.validation.extra = true; }, /layout\.validation: unknown field "extra"/],
    ];
    for (const [mutate, message] of cases) {
      expect(() => deserializeLayout(corruptedLayout(mutate))).toThrow(message);
    }
  });

  it('requires markers to use integer cells inside the grid', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.markers[0].position.x = 4.5; }))).toThrow(
      /layout\.markers\[0\]\.position\.x: expected a safe integer/,
    );
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.markers[0].position.x = layout.dims.x; }))).toThrow(
      /cell coordinate 32 is outside \[0, 32\)/,
    );
  });

  it('rejects malformed JSON and non-object roots with readable errors', () => {
    expect(() => deserializeLayout('{broken')).toThrow(LayoutValidationError);
    expect(() => deserializeLayout('{broken')).toThrow(/invalid JSON/);
    expect(() => deserializeLayout('[]')).toThrow(/layout: expected an object/);
  });

  it('rejects Layout v1 with a clear migration error', () => {
    expect(() => deserializeLayout(corruptedLayout((layout) => { layout.version = 1; }))).toThrow(
      /layout\.version: unsupported version 1; expected 2/,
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
