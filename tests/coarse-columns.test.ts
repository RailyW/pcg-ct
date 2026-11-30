import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, VoxelGrid, createRng } from '../src/core';
import type { MissionEdge, MissionGraph, Zone } from '../src/core';
import {
  buildCoarseWorld,
  createConnectionTemplates,
  createGenerationContext,
  createPort,
  instantiatePlacedConnection,
  placeTemplate,
} from '../src/generation';
import { buildTraversalGraph, findLockBreaches } from '../src/validation';
import type { ValidationScene } from '../src/validation';
import { CoarseWorld } from '../src/validation/coarse';
import { solveMissionStages } from '../src/validation/progression';

const AGENT = DEFAULT_AGENT_SPEC;
const DIMS = { x: 30, y: 24, z: 30 };

function zone(id: string, minX: number, floorY: number, stage: number, role: Zone['role']): Zone {
  return {
    id,
    tier: Math.round((floorY - 1) / 2),
    role,
    stage,
    support: 'overhang',
    enclosure: 'none',
    floorY,
    aabb: { min: { x: minX, y: floorY - 1, z: 0 }, max: { x: minX + 6, y: floorY, z: 6 } },
  };
}

describe('G-2 vertical traversal columns', () => {
  it('sees an exterior jump into the middle of an open locked sideLadder', () => {
    const low = zone('low', 0, 3, 1, 'key');
    const high = zone('high', 9, 11, 2, 'lock');
    const first: MissionEdge = { id: 'edge_first', from: 'key0', to: 'low', kind: 'locked', keyId: 'key0' };
    const edge: MissionEdge = { id: 'edge_side', from: 'low', to: 'high', kind: 'locked', keyId: 'low' };
    const mission: MissionGraph = {
      nodes: [
        { id: 'entry', role: 'entrance', progress: 0, tier: 0 },
        { id: 'key0', role: 'key', progress: 0, tier: 0 },
        { id: 'low', role: 'key', progress: 1, tier: 1 },
        { id: 'high', role: 'lock', progress: 2, tier: 2 },
      ],
      edges: [
        { id: 'edge_entry', from: 'entry', to: 'key0', kind: 'open' },
        first,
        edge,
      ],
    };
    const template = createConnectionTemplates(AGENT).find((candidate) => candidate.id === 'sideLadder');
    if (template === undefined) throw new Error('Missing sideLadder.');
    const placed = placeTemplate(template, {
      edge,
      from: low,
      to: high,
      fromPort: createPort(low, 'east', 0, 2),
      toPort: createPort(high, 'west', 0, 2),
      relation: 'adjacent',
      deltaLayers: 8,
      direction: 'east',
      connectorWidth: 2,
      covered: false,
      agent: AGENT,
      units: DEFAULT_UNITS,
      dims: DIMS,
      rng: createRng('g2-side-ladder'),
    });
    const grid = new VoxelGrid(DIMS);
    for (const current of [low, high]) {
      for (let z = current.aabb.min.z; z < current.aabb.max.z; z += 1) {
        for (let x = current.aabb.min.x; x < current.aabb.max.x; x += 1) {
          grid.set({ x, y: current.floorY - 1, z }, 'platform');
        }
      }
    }
    const ledge = { x: 6, y: 6, z: 0 };
    grid.set({ ...ledge, y: ledge.y - 1 }, 'platform');
    const connectors = instantiatePlacedConnection(placed, grid);
    const scene: ValidationScene = {
      dims: DIMS,
      grid,
      zones: [low, high],
      connectors: [{
        id: first.id, edgeId: first.id, kind: 'bridge', from: first.from, to: first.to, cells: [],
        dir: 'east', traversal: 'both', covered: false, lockId: 'lock_key0',
      }, ...connectors],
      locks: [
        { id: 'lock_key0', keyId: 'key0', color: 0x00ff00, connectorId: first.id, cells: [] },
        { id: 'lock_low', keyId: 'low', color: 0xff0000, connectorId: edge.id, cells: placed.doorCells },
      ],
      markers: [{ id: 'entrance', kind: 'entrance', position: ledge }],
      agent: AGENT,
      mission,
    };
    const ctx = createGenerationContext('g2-side-ladder');
    ctx.dims = DIMS;
    ctx.zones = [low, high];
    ctx.connections = new Map([[edge.id, placed]]);
    ctx.mission = mission;
    ctx.missionStages = new Map(solveMissionStages(mission).stages);
    const world = buildCoarseWorld(ctx, {
      enclosure: new Map([
        [low.id, { kind: 'none', wallHeight: 0 }],
        [high.id, { kind: 'none', wallHeight: 0 }],
      ]),
      covered: new Set(),
    });
    world.addNode({
      id: 'ledge', kind: 'solid', ownerId: 'ledge', entrance: true,
      y: ledge.y, minX: ledge.x, minZ: ledge.z, maxX: ledge.x + 1, maxZ: ledge.z + 1,
    });
    const columns = [...world.nodes.values()].filter((node) => node.kind === 'column' && node.edgeId === edge.id);
    expect(columns.length).toBeGreaterThan(0);
    expect(columns.some((node) => node.y <= ledge.y && ledge.y <= (node.yTop ?? node.y) &&
      world.edgesFrom('ledge').some((edge) => edge.to === node.id))).toBe(true);
    const lockIndex = world.locks.findIndex((lock) => lock.id === first.id);
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(world.isViolated(lockIndex)).toBe(true);
    const graph = buildTraversalGraph(scene, 'relaxed');
    const middleLadders = new Set(connectors.filter((connector) => connector.kind === 'ladder')
      .flatMap((connector) => connector.cells.filter((cell) => cell.y === ledge.y)
        .map((cell) => `${cell.x},${cell.y},${cell.z}`)));
    expect((graph.edges.get(`${ledge.x},${ledge.y},${ledge.z}`) ?? [])
      .some((target) => middleLadders.has(target.to))).toBe(true);
    expect(findLockBreaches(scene, graph).some((breach) => breach.lockId === 'lock_key0')).toBe(true);
  });

  it('closes every door-column edge while shut and opens them after the gate', () => {
    const world = new CoarseWorld({ x: 20, z: 20 }, [], AGENT, DEFAULT_UNITS, false);
    world.addNode({
      id: 'entrance', kind: 'zone', ownerId: 'entrance', entrance: true,
      y: 1, minX: 1, minZ: 1, maxX: 2, maxZ: 2,
    });
    world.addNode({
      id: 'door-column', kind: 'column', ownerId: 'locked', edgeId: 'locked',
      y: 2, yTop: 4, minX: 2, minZ: 1, maxX: 3, maxZ: 2, fromStage: 0, toStage: 1,
      gate: { kind: 'lock', stage: 1, edgeId: 'locked' },
    });
    world.addNode({
      id: 'target', kind: 'walk', ownerId: 'locked', edgeId: 'locked',
      y: 1, minX: 3, minZ: 1, maxX: 4, maxZ: 2, fromStage: 0, toStage: 1,
    });
    world.link('entrance', 'door-column', 0, 'walk', true);
    world.link('door-column', 'target', 0, 'walk', true);
    const closed = world.reachableAtStage(1);
    expect(closed.has('door-column')).toBe(false);
    expect(closed.has('target')).toBe(false);
    const open = world.reachableAtStage(2);
    expect(open.has('door-column')).toBe(true);
    expect(open.has('target')).toBe(true);
  });
});
