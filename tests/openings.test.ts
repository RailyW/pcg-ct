import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, VoxelGrid, createRng } from '../src/core';
import type { GridPoint, MissionEdge, Zone } from '../src/core';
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
import { buildTraversalGraph, cellKey, flood } from '../src/validation';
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

function fixture(covered: boolean, ledge = LEDGE): Fixture {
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
  grid.set({ x: ledge.x, y: ledge.y - 1, z: ledge.z }, 'platform');
  const connectors = instantiatePlacedConnection(placed, grid);
  const scene: ValidationScene = {
    dims: DIMS,
    grid,
    zones: [HALL, LOW],
    connectors,
    locks: [],
    markers: [{ id: 'entrance', kind: 'entrance', position: { ...ledge } }],
    agent: AGENT,
    mission: { nodes: [], edges: [EXIT] },
  };
  return { placed, scene };
}

function coarseWorld(placed: PlacedConnection, covered: boolean, ledge = LEDGE) {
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
    y: ledge.y,
    minX: ledge.x,
    minZ: ledge.z,
    maxX: ledge.x + 1,
    maxZ: ledge.z + 1,
  });
  return world;
}

function coarseIsolated(placed: PlacedConnection, covered: boolean, ledge = LEDGE): boolean {
  return coarseWorld(placed, covered, ledge).allLocksIsolated();
}

function coarseJumpsToSource(placed: PlacedConnection, covered: boolean, ledge: GridPoint): boolean {
  const world = coarseWorld(placed, covered, ledge);
  const sources = new Set([...world.nodes.values()]
    .filter((node) => node.edgeId === EXIT.id && node.aperture !== undefined)
    .map((node) => node.id));
  return world.edgesFrom('ledge').some((edge) => sources.has(edge.to));
}

function voxelJumpsToSource(scene: ValidationScene, ledge: GridPoint): boolean {
  const graph = buildTraversalGraph(scene, 'relaxed');
  const sources = new Set(scene.connectors.filter((connector) => connector.kind === 'drop')
    .flatMap((connector) => connector.cells.slice(0, connector.cells.length / 2).map(cellKey)));
  return (graph.edges.get(cellKey(ledge)) ?? []).some((edge) => sources.has(edge.to));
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

  it('seals a covered exit when no exterior face can coarsely reach its source', () => {
    const ledge = { x: 20, y: 3, z: 20 };
    const covered = fixture(true, ledge);
    expect(voxelReachesHall(covered.scene)).toBe(false);
    expect(coarseIsolated(covered.placed, true, ledge)).toBe(true);
  });

  it.each([
    ['side', { x: 1, y: 5, z: 6 }],
    ['back', { x: 7, y: 5, z: 4 }],
  ])('rejects a same-height %s jump into a covered drop source', (_label, ledge) => {
    const covered = fixture(true, ledge);
    expect(voxelJumpsToSource(covered.scene, ledge)).toBe(false);
    expect(coarseJumpsToSource(covered.placed, true, ledge)).toBe(false);
  });

  it('admits a same-height front jump into a covered drop source in both graphs', () => {
    const ledge = { x: 4, y: 5, z: 9 };
    const covered = fixture(true, ledge);
    expect(voxelJumpsToSource(covered.scene, ledge)).toBe(true);
    expect(coarseJumpsToSource(covered.placed, true, ledge)).toBe(true);
    expect(voxelReachesHall(covered.scene)).toBe(true);
    expect(coarseIsolated(covered.placed, true, ledge)).toBe(false);
  });

  it('removes the aperture when the drop is open', () => {
    const ledge = { x: 1, y: 5, z: 6 };
    const open = fixture(false, ledge);
    expect(voxelReachesHall(open.scene)).toBe(true);
    expect(coarseIsolated(open.placed, false, ledge)).toBe(false);
  });
});
