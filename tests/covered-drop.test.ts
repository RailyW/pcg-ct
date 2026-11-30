import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, VoxelGrid, createRng } from '../src/core';
import type { GridPoint, MissionEdge, Zone } from '../src/core';
import {
  BASE_FLOOR,
  PLOT_SIZE,
  buildCoarseWorld,
  createConnectionTemplates,
  createGenerationContext,
  createPort,
  instantiatePlacedConnection,
  placeTemplate,
  zoneCoarseId,
  type PlacedConnection,
  type TemplatePlacement,
} from '../src/generation';
import { buildTraversalGraph, cellKey, flood, shortestPath, supercoverColumns } from '../src/validation';
import type { ValidationScene } from '../src/validation';
import { headroomLayers, stackGapLayers } from '../src/validation/physics';

const DIMS = { x: 40, y: 32, z: 40 };
const HEADROOM = headroomLayers(DEFAULT_AGENT_SPEC);

function zone(id: string, minX: number, minZ: number, floorY: number, stage: number): Zone {
  return {
    id,
    tier: Math.round((floorY - BASE_FLOOR) / 2),
    role: id === 'low' ? 'entrance' : 'normal',
    stage,
    support: 'overhang',
    enclosure: stage > 0 ? 'hall' : 'none',
    floorY,
    aabb: {
      min: { x: minX, y: floorY - 1, z: minZ },
      max: { x: minX + PLOT_SIZE, y: floorY, z: minZ + PLOT_SIZE },
    },
  };
}

interface Fixture {
  placed: PlacedConnection;
  scene: ValidationScene;
  sources: GridPoint[];
  highPort: GridPoint[];
}

function fixture(templateId: 'dropLedge' | 'stackDrop', delta: number): Fixture {
  const stacked = templateId === 'stackDrop';
  const high = zone('high', stacked ? 0 : 9, 0, BASE_FLOOR + delta, 1);
  const low = zone('low', 0, 0, BASE_FLOOR, 0);
  const edge: MissionEdge = { id: `drop_${delta}`, from: 'high', to: 'low', kind: 'oneWay' };
  const placement: TemplatePlacement = {
    edge,
    from: high,
    to: low,
    fromPort: createPort(high, stacked ? 'east' : 'west', 0, 2),
    toPort: createPort(low, 'east', 0, 2),
    relation: stacked ? 'same-column' : 'adjacent',
    deltaLayers: delta,
    direction: stacked ? 'up' : 'west',
    connectorWidth: 2,
    covered: true,
    agent: DEFAULT_AGENT_SPEC,
    units: DEFAULT_UNITS,
    dims: DIMS,
    rng: createRng(`f1-${templateId}-${delta}`),
  };
  const template = createConnectionTemplates().find((candidate) => candidate.id === templateId);
  if (template === undefined) throw new Error(`Missing ${templateId}.`);
  const placed = placeTemplate(template, placement);
  const grid = new VoxelGrid(DIMS);
  for (const current of [high, low]) {
    for (let z = current.aabb.min.z; z < current.aabb.max.z; z += 1) {
      for (let x = current.aabb.min.x; x < current.aabb.max.x; x += 1) {
        grid.set({ x, y: current.floorY - 1, z }, 'platform');
      }
    }
  }
  const connectors = instantiatePlacedConnection(placed, grid);
  const portKeys = new Set(placement.fromPort.inside.map((cell) => `${cell.x},${cell.z}`));
  for (let z = high.aabb.min.z; z < high.aabb.max.z; z += 1) {
    for (let x = high.aabb.min.x; x < high.aabb.max.x; x += 1) {
      const perimeter = x === high.aabb.min.x || x === high.aabb.max.x - 1 ||
        z === high.aabb.min.z || z === high.aabb.max.z - 1;
      if (perimeter && !portKeys.has(`${x},${z}`)) {
        for (let offset = 0; offset < HEADROOM; offset += 1) {
          const cell = { x, y: high.floorY + offset, z };
          if (grid.get(cell) === 'empty') grid.set(cell, 'wall');
        }
      }
      const roof = { x, y: high.floorY + HEADROOM, z };
      if (grid.get(roof) === 'empty') grid.set(roof, 'wall');
    }
  }
  const drop = connectors.find((connector) => connector.kind === 'drop');
  if (drop === undefined) throw new Error('Missing drop connector.');
  const sources = drop.cells.slice(0, drop.cells.length / 2);
  return {
    placed,
    sources,
    highPort: placement.fromPort.inside,
    scene: {
      dims: DIMS,
      grid,
      zones: [high, low],
      connectors,
      locks: [],
      markers: [{
        id: 'entrance',
        kind: 'entrance',
        position: { x: low.aabb.min.x + 1, y: low.floorY, z: low.aabb.min.z + 1 },
      }],
      agent: DEFAULT_AGENT_SPEC,
      mission: { nodes: [], edges: [edge] },
    },
  };
}

function expectLowSideCannotEnterHigh(templateId: 'dropLedge' | 'stackDrop', delta: number): void {
  const { placed, scene, sources, highPort } = fixture(templateId, delta);
  const graph = buildTraversalGraph(scene, 'relaxed');
  const reached = flood(graph, graph.entranceKey, { openLocks: new Set(), openShortcuts: new Set() });
  const targets = scene.connectors.find((connector) => connector.kind === 'drop')?.cells.slice(sources.length) ?? [];
  const strict = buildTraversalGraph(scene, 'strict');
  for (let lane = 0; lane < sources.length; lane += 1) {
    const sourceKey = cellKey(sources[lane] as GridPoint);
    const targetKey = cellKey(targets[lane] as GridPoint);
    expect(shortestPath(strict, sourceKey, targetKey).length, `G_min ${sourceKey} -> ${targetKey}`).toBeGreaterThan(0);
    expect(shortestPath(strict, targetKey, sourceKey), `G_min reverse ${targetKey} -> ${sourceKey}`).toEqual([]);
  }
  const sourceReached = flood(graph, cellKey(sources[0] as GridPoint), { openLocks: new Set(), openShortcuts: new Set() });
  for (const cell of highPort) expect(sourceReached.has(cellKey(cell)), `S must reach high port ${cellKey(cell)}`).toBe(true);
  expect([...sourceReached].some((key) => graph.nodes.get(key)?.zoneId === 'high')).toBe(true);
  expect(targets.some((cell) => reached.has(cellKey(cell))), 'low side must reach T').toBe(true);
  for (const cell of [...sources, ...highPort]) expect(reached.has(cellKey(cell)), `voxel reached ${cellKey(cell)}`).toBe(false);
  expect([...reached].some((key) => graph.nodes.get(key)?.zoneId === 'high')).toBe(false);

  const ctx = createGenerationContext(`f1-${templateId}-${delta}`);
  ctx.dims = DIMS;
  ctx.zones = scene.zones;
  ctx.connections = new Map([[placed.placement.edge.id, placed]]);
  ctx.mission = scene.mission;
  ctx.missionStages = new Map([['high', 1], ['low', 0]]);
  const world = buildCoarseWorld(ctx, {
    enclosure: new Map([
      ['high', { kind: 'hall', wallHeight: HEADROOM }],
      ['low', { kind: 'none', wallHeight: 0 }],
    ]),
    covered: new Set([placed.placement.edge.id]),
  });
  const coarseReached = world.reachableAtStage(1);
  const sourceIds = new Set([...world.nodes.values()].filter((node) => node.aperture !== undefined).map((node) => node.id));
  expect(sourceIds.size).toBeGreaterThan(0);
  for (const id of sourceIds) {
    expect(coarseReached.has(id), `CSG reached ${id}`).toBe(false);
    const drops = world.edgesFrom(id).filter((edge) => edge.kind === 'drop');
    expect(drops.length, `CSG ${id} must have its directed drop`).toBeGreaterThan(0);
    for (const drop of drops) {
      expect(world.edgesFrom(drop.to).some((edge) => edge.kind === 'drop' && edge.to === id),
        `CSG reverse drop ${drop.to} -> ${id}`).toBe(false);
    }
    for (const node of world.nodes.values()) {
      if (node.edgeId !== placed.placement.edge.id) continue;
      expect(world.edgesFrom(node.id).some((edge) => edge.kind === 'jump' && sourceIds.has(edge.to)),
        `template jump ${node.id} -> ${id}`).toBe(false);
    }
  }
  for (const node of world.nodes.values()) {
    if (node.kind === 'port' && node.zoneId === 'high') expect(coarseReached.has(node.id)).toBe(false);
  }
  expect(coarseReached.has(zoneCoarseId('high'))).toBe(false);
}

describe('F-1 covered drop front clearance', () => {
  for (let delta = DEFAULT_AGENT_SPEC.jumpLayers + 1; delta <= DEFAULT_AGENT_SPEC.maxDropLayers; delta += 1) {
    it(`dropLedge delta ${delta} keeps S and the high port unreachable from the low side`, () => {
      expectLowSideCannotEnterHigh('dropLedge', delta);
    });
  }
  for (let delta = stackGapLayers(DEFAULT_AGENT_SPEC); delta <= DEFAULT_AGENT_SPEC.maxDropLayers; delta += 1) {
    it(`stackDrop delta ${delta} keeps S and the high port unreachable from the low side`, () => {
      expectLowSideCannotEnterHigh('stackDrop', delta);
    });
  }

  it.each(['dropLedge', 'stackDrop'] as const)('%s reserves the entire supercover corridor without writing it', (templateId) => {
    const { placed, scene, sources } = fixture(templateId, templateId === 'dropLedge' ? 4 : 5);
    const drop = scene.connectors.find((connector) => connector.kind === 'drop');
    if (drop === undefined) throw new Error('Missing drop connector.');
    const targets = drop.cells.slice(sources.length);
    const corridor = new Set<string>();
    for (let lane = 0; lane < sources.length; lane += 1) {
      const source = sources[lane] as GridPoint;
      const target = targets[lane] as GridPoint;
      for (const { x, z } of supercoverColumns(source, target)) {
        if (x === source.x && z === source.z) continue;
        for (let y = target.y; y < source.y + HEADROOM + 1; y += 1) corridor.add(`${x},${y},${z}`);
      }
    }
    if (templateId === 'stackDrop') {
      expect(sources.every((source, lane) => source.x === (targets[lane] as GridPoint).x && source.z === (targets[lane] as GridPoint).z)).toBe(true);
      expect(corridor.size).toBe(0);
      return;
    }
    expect(corridor.size).toBeGreaterThan(0);
    for (const key of corridor) {
      const [x, y, z] = key.split(',').map(Number) as [number, number, number];
      expect(placed.cellKeys.has(key), `corridor cell ${key} outside footprint`).toBe(true);
      expect(scene.grid.get({ x, y, z }), `corridor cell ${key} was written`).toBe('empty');
    }
  });
});
