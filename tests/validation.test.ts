import { describe, expect, it } from 'vitest';
import {
  VoxelGrid,
  type AgentSpec,
  type GridPoint,
  type Marker,
  type Zone,
} from '../src/core';
import { GENERATION_PASSES, createGenerationContext, generateDiorama } from '../src/generation';
import { validationScene } from '../src/generation/scene';
import {
  buildTraversalGraph,
  solveProgression,
  validateScene,
  type ValidationScene,
} from '../src/validation';

const agent: AgentSpec = {
  height: 1.8,
  radius: 0.3,
  stepHeight: 0.5,
  jumpLayers: 2,
  maxDropLayers: 8,
  jumpHeight: 1.25,
  moveSpeed: 4.5,
  gravity: 30,
};

function platform(grid: VoxelGrid, zone: Zone): void {
  for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
    for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
      grid.set({ x, y: zone.floorY - 1, z }, 'platform');
    }
  }
}

function oneWayTrapScene(): ValidationScene {
  const dims = { x: 16, y: 16, z: 16 };
  const grid = new VoxelGrid(dims);
  const zones: Zone[] = [
    { id: 'start', tier: 2, role: 'entrance', stage: 0, support: 'overhang', enclosure: 'none', floorY: 10, aabb: { min: { x: 2, y: 9, z: 2 }, max: { x: 6, y: 10, z: 6 } } },
    { id: 'goal', tier: 2, role: 'goal', stage: 0, support: 'overhang', enclosure: 'none', floorY: 10, aabb: { min: { x: 8, y: 9, z: 2 }, max: { x: 12, y: 10, z: 6 } } },
    { id: 'pit', tier: 0, role: 'normal', stage: 0, support: 'ground', enclosure: 'none', floorY: 2, aabb: { min: { x: 2, y: 1, z: 8 }, max: { x: 6, y: 2, z: 12 } } },
  ];
  for (const zone of zones) platform(grid, zone);
  const bridgeCells: GridPoint[] = [{ x: 6, y: 9, z: 4 }, { x: 7, y: 9, z: 4 }];
  for (const cell of bridgeCells) grid.set(cell, 'bridge');
  const markers: Marker[] = [
    { id: 'entrance', kind: 'entrance', position: { x: 4, y: 10, z: 4 } },
    { id: 'goal', kind: 'goal', position: { x: 10, y: 10, z: 4 } },
  ];
  return {
    dims,
    grid,
    zones,
    markers,
    agent,
    locks: [],
    connectors: [
      { id: 'goal_bridge', edgeId: 'goal_bridge', kind: 'bridge', from: 'start', to: 'goal', cells: bridgeCells, dir: 'east', traversal: 'both', covered: false },
      { id: 'pit_drop', edgeId: 'pit_drop', kind: 'drop', from: 'start', to: 'pit', cells: [{ x: 5, y: 10, z: 5 }, { x: 5, y: 2, z: 8 }], dir: 'down', traversal: 'oneWay', covered: false },
    ],
    mission: {
      nodes: zones.map((zone) => ({ id: zone.id, role: zone.role, progress: zone.id === 'pit' ? 1 : 0, tier: zone.tier })),
      edges: [
        { id: 'goal_bridge', from: 'start', to: 'goal', kind: 'open' },
        { id: 'pit_drop', from: 'start', to: 'pit', kind: 'oneWay' },
      ],
    },
  };
}

function lockedScene(keyBehindOwnLock: boolean): ValidationScene {
  const dims = { x: 16, y: 12, z: 8 };
  const grid = new VoxelGrid(dims);
  const zones: Zone[] = [
    { id: 'start', tier: 0, role: 'entrance', stage: 0, support: 'ground', enclosure: 'none', floorY: 2, aabb: { min: { x: 2, y: 1, z: 4 }, max: { x: 6, y: 2, z: 5 } } },
    { id: 'goal', tier: 1, role: 'goal', stage: 1, support: 'ground', enclosure: 'none', floorY: 2, aabb: { min: { x: 10, y: 1, z: 4 }, max: { x: 14, y: 2, z: 5 } } },
  ];
  for (const zone of zones) platform(grid, zone);
  const bridgeCells: GridPoint[] = [6, 7, 8, 9].map((x) => ({ x, y: 1, z: 4 }));
  for (const cell of bridgeCells) grid.set(cell, 'bridge');
  const doorCells = [0, 1, 2, 3].map((offset) => ({ x: 10, y: 2 + offset, z: 4 }));
  for (const cell of doorCells) grid.set(cell, 'door');
  return {
    dims,
    grid,
    zones,
    agent,
    connectors: [
      { id: 'locked_bridge', edgeId: 'locked_bridge', kind: 'bridge', from: 'start', to: 'goal', cells: bridgeCells, dir: 'east', traversal: 'both', covered: false, lockId: 'lock' },
    ],
    locks: [{ id: 'lock', keyId: 'key', color: 0xff0000, connectorId: 'locked_bridge', cells: doorCells }],
    markers: [
      { id: 'entrance', kind: 'entrance', position: { x: 3, y: 2, z: 4 } },
      { id: 'goal', kind: 'goal', position: { x: 12, y: 2, z: 4 } },
      { id: 'key', kind: 'key', keyId: 'key', position: keyBehindOwnLock ? { x: 12, y: 2, z: 4 } : { x: 4, y: 2, z: 4 } },
    ],
    mission: {
      nodes: zones.map((zone) => ({ id: zone.id, role: zone.role, progress: zone.tier, tier: zone.tier })),
      edges: [{ id: 'locked_bridge', from: 'start', to: 'goal', kind: 'locked', keyId: 'key' }],
    },
  };
}

describe('Layout v2 progression and counterexample validation', () => {
  it('solves the strict graph in key order and rejects every relaxed lock bypass', () => {
    const result = generateDiorama('validation-v2');
    expect(result.report.reachable, JSON.stringify(result.report.diagnostics)).toBe(true);
    expect(result.report.breaches).toEqual([]);
    expect(result.report.progression.keyOrder).toHaveLength(result.layout.locks.length);
    expect(result.report.progression.criticalPath.length).toBeGreaterThan(0);
    expect(result.report.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
  }, 30_000);

  it('rejects a key placed behind its own lock', () => {
    const report = validateScene(lockedScene(true));
    expect(report.reachable).toBe(false);
    expect(report.diagnostics.some((diagnostic) => diagnostic.code === 'key-behind-lock')).toBe(true);
  });

  it('seals a relaxed jump bypass and detects the counterexample when its walls are removed', () => {
    let selected: ReturnType<typeof createGenerationContext> | undefined;
    for (let index = 0; index < 16 && selected === undefined; index += 1) {
      const candidate = createGenerationContext(`seal-counterexample-${index}`);
      for (const pass of GENERATION_PASSES) {
        if (pass.id === 'enclose' || pass.id === 'markers' || pass.id === 'validate') continue;
        pass.run(candidate);
      }
      if (validateScene(validationScene(candidate)).breaches.length > 0) selected = candidate;
    }
    if (selected === undefined) throw new Error('No deterministic relaxed-bypass fixture found.');
    const ctx = selected;

    const seal = GENERATION_PASSES.find((pass) => pass.id === 'enclose');
    if (seal === undefined) throw new Error('Missing seal pass.');
    seal.run(ctx);
    const sealed = validateScene(validationScene(ctx));
    expect(sealed.breaches, JSON.stringify(sealed.diagnostics)).toEqual([]);

    for (let z = 0; z < ctx.dims.z; z += 1) {
      for (let y = 0; y < ctx.dims.y; y += 1) {
        for (let x = 0; x < ctx.dims.x; x += 1) {
          if (ctx.grid.get({ x, y, z }) === 'wall') ctx.grid.set({ x, y, z }, 'empty');
        }
      }
    }
    const unsealed = validateScene(validationScene(ctx));
    expect(unsealed.reachable).toBe(false);
    expect(unsealed.diagnostics.some((diagnostic) => diagnostic.code === 'lock-bypass')).toBe(true);
  }, 60_000);

  it('rejects a one-way drop into a dead-end pit', () => {
    const scene = oneWayTrapScene();
    const graph = buildTraversalGraph(scene, 'strict');
    const solve = solveProgression(graph, scene);
    expect(solve.reached.has('5,2,8')).toBe(true);
    const report = validateScene(scene);
    expect(report.reachable).toBe(false);
    expect(report.diagnostics.some((diagnostic) => diagnostic.code === 'one-way-trap')).toBe(true);
  });
});
