import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_SPEC,
  VoxelGrid,
  decodeVoxels,
  encodeVoxels,
  type GridPoint,
  type Zone,
} from '../src/core';
import { generateDiorama } from '../src/generation';
import { validateAccessibility, validateScene } from '../src/validation';
import type { ValidationScene } from '../src/validation';

function bridgeFixture(): ValidationScene {
  const dims = { x: 24, y: 16, z: 24 };
  const grid = new VoxelGrid(dims);
  for (let z = 1; z < dims.z - 1; z += 1) {
    for (let x = 1; x < dims.x - 1; x += 1) grid.set({ x, y: 0, z }, 'base');
  }
  const zones: Zone[] = [
    {
      id: 'zone_a', tier: 0, role: 'entrance', stage: 0, support: 'ground', enclosure: 'none', floorY: 4,
      aabb: { min: { x: 3, y: 1, z: 8 }, max: { x: 8, y: 4, z: 12 } },
    },
    {
      id: 'zone_b', tier: 0, role: 'goal', stage: 0, support: 'ground', enclosure: 'none', floorY: 4,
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
  const cells: GridPoint[] = [
    { x: 8, y: 3, z: 10 },
    { x: 9, y: 3, z: 10 },
    { x: 10, y: 3, z: 10 },
  ];
  for (const cell of cells) grid.set(cell, 'bridge');
  return {
    dims,
    grid,
    zones,
    connectors: [{
      id: 'bridge_a_b', edgeId: 'bridge_a_b', kind: 'bridge', from: 'zone_a', to: 'zone_b', cells,
      dir: 'east', traversal: 'both', covered: false,
    }],
    locks: [],
    markers: [
      { id: 'marker_entrance', kind: 'entrance', position: { x: 5, y: 4, z: 10 } },
      { id: 'marker_goal', kind: 'goal', position: { x: 13, y: 4, z: 10 } },
    ],
    agent: { ...DEFAULT_AGENT_SPEC },
    mission: {
      nodes: zones.map((zone) => ({ id: zone.id, role: zone.role, progress: zone.tier, tier: zone.tier })),
      edges: [{ id: 'bridge_a_b', from: 'zone_a', to: 'zone_b', kind: 'open' }],
    },
  };
}

function mutateFixture(fixture: ValidationScene, mutate: (scene: ValidationScene) => void): ValidationScene {
  const { grid, ...rest } = fixture;
  const scene: ValidationScene = {
    ...structuredClone(rest),
    grid: new VoxelGrid(grid.dims, grid.toUint8Array()),
  };
  mutate(scene);
  return scene;
}

describe('restored geometric counterexamples from 92cf9d6', () => {
  const fixture = bridgeFixture();

  it('accepts the intact bridge while reporting non-zone orphan surfaces separately', () => {
    const report = validateScene(fixture);
    expect(report.reachable, JSON.stringify(report.diagnostics)).toBe(true);
    expect(report.deadZones).toEqual([]);
    expect(report.orphanCells.length).toBeGreaterThan(0);
  });

  it('rejects a deliberately blocked route', () => {
    const blocked = mutateFixture(fixture, (scene) => {
      for (const cell of scene.connectors[0]?.cells ?? []) {
        for (let y = cell.y + 1; y <= cell.y + 4; y += 1) scene.grid.set({ ...cell, y }, 'cliff');
      }
    });
    const report = validateScene(blocked);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain('zone_b');
  });

  it('rejects a broken bridge and its missing walking supports', () => {
    const broken = mutateFixture(fixture, (scene) => {
      for (const cell of scene.connectors[0]?.cells ?? []) scene.grid.set(cell, 'empty');
    });
    const report = validateScene(broken);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain('zone_b');
    expect(report.diagnostics.some((diagnostic) => diagnostic.code === 'connector-missing-cell')).toBe(true);
  });

  it('rejects a horizontal connector with a two-layer step', () => {
    const steep = mutateFixture(fixture, (scene) => {
      const zone = scene.zones.find((candidate) => candidate.id === 'zone_b');
      const connector = scene.connectors[0];
      const goal = scene.markers.find((marker) => marker.id === 'marker_goal');
      if (zone === undefined || connector === undefined || goal === undefined) throw new Error('Incomplete fixture.');
      for (const cell of connector.cells) scene.grid.set(cell, 'empty');
      for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
        for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
          for (let y = 1; y <= 5; y += 1) scene.grid.set({ x, y, z }, 'empty');
          for (let y = 1; y <= 4; y += 1) scene.grid.set({ x, y, z }, 'cliff');
          scene.grid.set({ x, y: 5, z }, 'platform');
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
      for (const cell of connector.cells) scene.grid.set(cell, 'stair');
    });
    const report = validateScene(steep);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain('zone_b');
  });

  it('rejects an isolated island without its connector', () => {
    const isolated = mutateFixture(fixture, (scene) => {
      for (const cell of scene.connectors[0]?.cells ?? []) scene.grid.set(cell, 'empty');
      scene.connectors = [];
      scene.mission.edges = [];
    });
    const report = validateScene(isolated);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toEqual(['zone_b']);
    expect(report.deadMarkers).toContain('marker_goal');
  });

  it('rejects insufficient headroom over a zone and its marker', () => {
    const cramped = mutateFixture(fixture, (scene) => {
      const zone = scene.zones.find((candidate) => candidate.id === 'zone_b');
      if (zone === undefined) throw new Error('Missing fixture zone.');
      for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
        for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
          scene.grid.set({ x, y: zone.floorY + 2, z }, 'platform');
        }
      }
    });
    const report = validateScene(cramped);
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain('zone_b');
    expect(report.deadMarkers).toContain('marker_goal');
  });

  it('reports a removed generated vertical connection without repairing it', () => {
    const { layout } = generateDiorama('repair-validation');
    const grid = decodeVoxels(layout.voxels, layout.dims);
    const vertical = layout.connectors.find((connector) => connector.kind === 'ladder' || connector.kind === 'shaft');
    if (vertical === undefined) throw new Error('Missing generated vertical connection.');
    const zoneId = layout.zones.find((zone) => zone.id === vertical.to)?.id ?? vertical.to;
    const removed = layout.connectors.filter((connector) => connector.from === zoneId || connector.to === zoneId);
    for (const connector of removed) {
      for (const cell of connector.cells) grid.set(cell, 'empty');
    }
    const report = validateAccessibility({ ...layout, voxels: encodeVoxels(grid) });
    expect(report.reachable).toBe(false);
    expect(report.deadZones).toContain(zoneId);
    expect(report.diagnostics.some((diagnostic) => diagnostic.code === 'connector-missing-cell')).toBe(true);
    expect(report.diagnostics.some((diagnostic) => diagnostic.code === 'repair-connections')).toBe(false);
  }, 30_000);
});
