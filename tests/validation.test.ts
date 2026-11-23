import { describe, expect, it } from 'vitest';
import {
  DEFAULT_UNITS,
  LAYOUT_VERSION,
  VoxelGrid,
  createDioramaParams,
  decodeVoxels,
  encodeVoxels,
  validateLayout,
  type Connector,
  type DioramaLayout,
  type Zone,
} from '../src/core';
import { GENERATION_PASSES, createGenerationContext, validatePass } from '../src/generation';
import { validateAccessibility } from '../src/validation';

function createBridgeFixture(): DioramaLayout {
  const params = createDioramaParams({ width: 24, depth: 24, heightLayers: 16 });
  const dims = { x: params.width, y: params.heightLayers, z: params.depth };
  const grid = new VoxelGrid(dims);
  for (let z = 1; z < dims.z - 1; z += 1) {
    for (let x = 1; x < dims.x - 1; x += 1) grid.set({ x, y: 0, z }, 'base');
  }

  const zones: Zone[] = [
    {
      id: 'zone_a',
      tier: 0,
      support: 'ground',
      floorY: 4,
      aabb: { min: { x: 3, y: 1, z: 8 }, max: { x: 8, y: 4, z: 12 } },
    },
    {
      id: 'zone_b',
      tier: 0,
      support: 'ground',
      floorY: 4,
      aabb: { min: { x: 11, y: 1, z: 8 }, max: { x: 16, y: 4, z: 12 } },
    },
  ];
  for (const zone of zones) {
    for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
      for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
        for (let y = 1; y < zone.floorY - 1; y += 1) grid.set({ x, y, z }, 'cliff');
        grid.set({ x, y: zone.floorY - 1, z }, 'platform');
      }
    }
  }

  const connector: Connector = {
    id: 'bridge_a_b',
    kind: 'bridge',
    from: 'zone_a',
    to: 'zone_b',
    cells: [
      { x: 8, y: 3, z: 10 },
      { x: 9, y: 3, z: 10 },
      { x: 10, y: 3, z: 10 },
    ],
    dir: 'east',
  };
  for (const cell of connector.cells) grid.set(cell, 'bridge');

  return validateLayout({
    version: LAYOUT_VERSION,
    seed: 'validation-fixture',
    params,
    units: { ...DEFAULT_UNITS },
    dims,
    voxels: encodeVoxels(grid),
    zones,
    connectors: [connector],
    markers: [
      { id: 'marker_entrance', kind: 'entrance', position: { x: 5, y: 4, z: 10 } },
      { id: 'marker_goal', kind: 'goal', position: { x: 13, y: 4, z: 10 } },
    ],
    agent: { height: 1.8, radius: 0.3, stepHeight: 0.5 },
    validation: { reachable: true, deadZones: [] },
  });
}

function mutateFixture(
  fixture: DioramaLayout,
  mutate: (layout: DioramaLayout, grid: VoxelGrid) => void,
): DioramaLayout {
  const layout = structuredClone(fixture);
  const grid = decodeVoxels(layout.voxels, layout.dims);
  mutate(layout, grid);
  layout.voxels = encodeVoxels(grid);
  return layout;
}

describe('final-voxel accessibility validation', () => {
  const fixture = createBridgeFixture();

  it('accepts the intact bridge while reporting non-zone orphan surfaces separately', () => {
    const report = validateAccessibility(fixture);
    expect(report.reachable).toBe(true);
    expect(report.deadZones).toEqual([]);
    expect(report.diagnostics.some((diagnostic) => diagnostic.code === 'orphan-surfaces')).toBe(true);
  });

  it('rejects a deliberately blocked route', () => {
    const blocked = mutateFixture(fixture, (layout, grid) => {
      for (const cell of layout.connectors[0]?.cells ?? []) {
        for (let y = cell.y + 1; y <= cell.y + 4; y += 1) grid.set({ ...cell, y }, 'cliff');
      }
    });
    const report = validateAccessibility(blocked);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain('zone_b');
  });

  it('rejects a broken bridge', () => {
    const broken = mutateFixture(fixture, (layout, grid) => {
      for (const cell of layout.connectors[0]?.cells ?? []) grid.set(cell, 'empty');
    });
    const report = validateAccessibility(broken);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain('zone_b');
    expect(report.diagnostics.some((diagnostic) => diagnostic.code === 'broken-connector')).toBe(true);
  });

  it('rejects a horizontal connector with a two-layer step', () => {
    const steep = mutateFixture(fixture, (layout, grid) => {
      const zone = layout.zones.find((candidate) => candidate.id === 'zone_b');
      const connector = layout.connectors[0];
      const goal = layout.markers.find((marker) => marker.id === 'marker_goal');
      if (zone === undefined || connector === undefined || goal === undefined) throw new Error('Incomplete fixture.');
      for (const cell of connector.cells) grid.set(cell, 'empty');
      for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
        for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
          for (let y = 1; y <= 5; y += 1) grid.set({ x, y, z }, 'empty');
          for (let y = 1; y <= 4; y += 1) grid.set({ x, y, z }, 'cliff');
          grid.set({ x, y: 5, z }, 'platform');
        }
      }
      zone.floorY = 6;
      zone.aabb.max.y = 6;
      goal.position.y = 6;
      connector.kind = 'stair';
      connector.cells = [
        { x: 8, y: 3, z: 10 },
        { x: 9, y: 5, z: 10 },
        { x: 10, y: 5, z: 10 },
      ];
      for (const cell of connector.cells) grid.set(cell, 'stair');
    });
    const report = validateAccessibility(steep);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain('zone_b');
  });

  it('rejects an isolated island without its connector', () => {
    const isolated = mutateFixture(fixture, (layout, grid) => {
      for (const cell of layout.connectors[0]?.cells ?? []) grid.set(cell, 'empty');
      layout.connectors = [];
    });
    const report = validateAccessibility(isolated);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toEqual(['zone_b']);
    expect(report.deadMarkers).toContain('marker_goal');
  });

  it('rejects insufficient headroom over a zone and its marker', () => {
    const cramped = mutateFixture(fixture, (layout, grid) => {
      const zone = layout.zones.find((candidate) => candidate.id === 'zone_b');
      if (zone === undefined) throw new Error('Missing fixture zone.');
      for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
        for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
          grid.set({ x, y: zone.floorY + 2, z }, 'platform');
        }
      }
    });
    const report = validateAccessibility(cramped);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain('zone_b');
    expect(report.deadMarkers).toContain('marker_goal');
  });

  it('repairs a removed generated connection and revalidates the final voxels', () => {
    const ctx = createGenerationContext('repair-validation');
    for (const pass of GENERATION_PASSES) {
      if (pass.id !== 'validate') pass.run(ctx);
    }
    const stack = ctx.zones.at(-1);
    if (stack === undefined) throw new Error('Missing stacked zone.');
    const removed = ctx.connectors.filter(
      (connector) => connector.from === stack.id || connector.to === stack.id,
    );
    expect(removed.some((connector) => connector.kind === 'ladder' || connector.kind === 'shaft')).toBe(true);
    for (const connector of removed) {
      for (const cell of connector.cells) ctx.grid.set(cell, 'empty');
    }
    ctx.connectors = ctx.connectors.filter((connector) => !removed.includes(connector));

    validatePass.run(ctx);
    expect(ctx.validation.reachable, JSON.stringify(ctx.diagnostics)).toBe(true);
    expect(ctx.diagnostics.some((diagnostic) => diagnostic.code === 'repair-connections')).toBe(true);
  });
});
