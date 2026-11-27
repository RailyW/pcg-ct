import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, VoxelGrid, createRng } from '../src/core';
import type { MissionEdge, Zone } from '../src/core';
import {
  buildCoarseWorld,
  createConnectionTemplates,
  createGenerationContext,
  createPort,
  instantiatePlacedConnection,
  placeTemplate,
  type PlacedConnection,
  type TemplatePlacement,
} from '../src/generation';
import { buildTraversalGraph, flood } from '../src/validation';
import type { ValidationScene } from '../src/validation';

const AGENT = DEFAULT_AGENT_SPEC;
const DIMS = { x: 24, y: 16, z: 24 };
const HALL: Zone = {
  id: 'hall',
  tier: 1,
  role: 'normal',
  stage: 1,
  support: 'overhang',
  enclosure: 'hall',
  floorY: 5,
  aabb: { min: { x: 0, y: 4, z: 0 }, max: { x: 6, y: 5, z: 6 } },
};
const LOW: Zone = {
  id: 'low',
  tier: 0,
  role: 'normal',
  stage: 0,
  support: 'ground',
  enclosure: 'none',
  floorY: 1,
  aabb: { min: { x: 0, y: 0, z: 9 }, max: { x: 6, y: 1, z: 15 } },
};
const EXIT: MissionEdge = { id: 'edge_exit', from: 'hall', to: 'low', kind: 'oneWay' };
const LEDGE = { x: 7, y: 3, z: 4 };

function placement(covered: boolean): TemplatePlacement {
  return {
    edge: EXIT,
    from: HALL,
    to: LOW,
    fromPort: createPort(HALL, 'south', 1, 2),
    toPort: createPort(LOW, 'north', 1, 2),
    relation: 'adjacent',
    deltaLayers: HALL.floorY - LOW.floorY,
    direction: 'south',
    connectorWidth: 2,
    covered,
    agent: AGENT,
    units: DEFAULT_UNITS,
    dims: DIMS,
    rng: createRng('r4-opening'),
  };
}

interface Fixture {
  placed: PlacedConnection;
  scene: ValidationScene;
}

function fixture(covered: boolean): Fixture {
  const template = createConnectionTemplates(AGENT).find((candidate) => candidate.id === 'dropLedge');
  if (template === undefined) throw new Error('Missing dropLedge template.');
  const placed = placeTemplate(template, placement(covered));
  const grid = new VoxelGrid(DIMS);
  for (let z = HALL.aabb.min.z; z < HALL.aabb.max.z; z += 1) {
    for (let x = HALL.aabb.min.x; x < HALL.aabb.max.x; x += 1) {
      grid.set({ x, y: HALL.floorY - 1, z }, 'platform');
    }
  }
  for (let z = LOW.aabb.min.z; z < LOW.aabb.max.z; z += 1) {
    for (let x = LOW.aabb.min.x; x < LOW.aabb.max.x; x += 1) {
      grid.set({ x, y: LOW.floorY - 1, z }, 'platform');
    }
  }
  // Hall perimeter and roof, with the exit port left open.
  const portKeys = new Set([...placement(covered).fromPort.inside].map((cell) => `${cell.x},${cell.z}`));
  for (let offset = 0; offset < 4; offset += 1) {
    const y = HALL.floorY + offset;
    for (let x = HALL.aabb.min.x; x < HALL.aabb.max.x; x += 1) {
      for (const z of [HALL.aabb.min.z, HALL.aabb.max.z - 1]) {
        if (!portKeys.has(`${x},${z}`)) grid.set({ x, y, z }, 'wall');
      }
    }
    for (let z = HALL.aabb.min.z; z < HALL.aabb.max.z; z += 1) {
      for (const x of [HALL.aabb.min.x, HALL.aabb.max.x - 1]) {
        if (!portKeys.has(`${x},${z}`)) grid.set({ x, y, z }, 'wall');
      }
    }
  }
  for (let z = HALL.aabb.min.z; z < HALL.aabb.max.z; z += 1) {
    for (let x = HALL.aabb.min.x; x < HALL.aabb.max.x; x += 1) {
      grid.set({ x, y: HALL.floorY + 4, z }, 'wall');
    }
  }
  grid.set({ x: LEDGE.x, y: LEDGE.y - 1, z: LEDGE.z }, 'platform');
  const connectors = instantiatePlacedConnection(placed, grid);
  const scene: ValidationScene = {
    dims: DIMS,
    grid,
    zones: [HALL, LOW],
    connectors,
    locks: [],
    markers: [{ id: 'entrance', kind: 'entrance', position: { ...LEDGE } }],
    agent: AGENT,
    mission: { nodes: [], edges: [EXIT] },
  };
  return { placed, scene };
}

function coarseIsolated(placed: PlacedConnection, covered: boolean): boolean {
  const ctx = createGenerationContext('r4-opening');
  ctx.zones = [HALL, LOW];
  ctx.connections = new Map([[EXIT.id, placed]]);
  ctx.mission = {
    nodes: [],
    edges: [EXIT, { id: 'edge_lock', from: 'low', to: 'hall', kind: 'locked', keyId: 'key' }],
  };
  ctx.missionStages = new Map([['hall', 1], ['low', 0]]);
  const world = buildCoarseWorld(ctx, {
    enclosure: new Map([
      [HALL.id, { kind: 'hall', wallHeight: 5 }],
      [LOW.id, { kind: 'none', wallHeight: 0 }],
    ]),
    covered: covered ? new Set([EXIT.id]) : new Set(),
  });
  world.addNode({
    id: 'ledge',
    kind: 'solid',
    ownerId: 'ledge',
    entrance: true,
    y: LEDGE.y,
    minX: LEDGE.x,
    minZ: LEDGE.z,
    maxX: LEDGE.x + 1,
    maxZ: LEDGE.z + 1,
  });
  return world.allLocksIsolated();
}

function voxelReachesHall(scene: ValidationScene): boolean {
  const graph = buildTraversalGraph(scene, 'relaxed');
  const reached = flood(graph, graph.entranceKey, { openLocks: new Set(), openShortcuts: new Set() });
  return [...reached].some((key) => graph.nodes.get(key)?.zoneId === HALL.id);
}

describe('R4-1 openings', () => {
  it('lets an open exit port admit an exterior jump and flags the hall', () => {
    const open = fixture(false);
    expect(voxelReachesHall(open.scene)).toBe(true);
    expect(coarseIsolated(open.placed, false)).toBe(false);
  });

  it('seals the same port when the exit is covered, in the voxel and in the CSG', () => {
    const covered = fixture(true);
    expect(voxelReachesHall(covered.scene)).toBe(false);
    expect(coarseIsolated(covered.placed, true)).toBe(true);
  });
});
