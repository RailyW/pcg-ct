import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, VoxelGrid, createRng } from '../src/core';
import type { MissionEdge, Zone } from '../src/core';
import {
  BASE_FLOOR,
  PLOT_SIZE,
  createConnectionTemplates,
  createPort,
  instantiatePlacedConnection,
  placeTemplate,
  type PlacedConnection,
  type TemplatePlacement,
} from '../src/generation';
import { buildTraversalGraph, shortestPath } from '../src/validation';
import type { ValidationScene } from '../src/validation';
import { headroomLayers } from '../src/validation/physics';

const AGENT = DEFAULT_AGENT_SPEC;
const DIMS = { x: 40, y: 32, z: 40 };
const TEMPLATES = createConnectionTemplates(AGENT);

function zone(id: string, minX: number, minZ: number, floorY: number): Zone {
  return {
    id,
    tier: (floorY - BASE_FLOOR) / 2,
    role: 'normal',
    stage: 0,
    support: 'overhang',
    enclosure: 'none',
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
  grid: VoxelGrid;
}

function placeAndBuild(
  templateId: string,
  edge: MissionEdge,
  from: Zone,
  to: Zone,
  relation: 'adjacent' | 'same-column',
  fromSide: TemplatePlacement['fromPort']['side'],
  toSide: TemplatePlacement['toPort']['side'],
  seed: string,
): Fixture {
  const template = TEMPLATES.find((candidate) => candidate.id === templateId);
  if (template === undefined) throw new Error(`Missing template ${templateId}.`);
  const placement: TemplatePlacement = {
    edge,
    from,
    to,
    fromPort: createPort(from, fromSide, 0, 2),
    toPort: createPort(to, toSide, 0, 2),
    relation,
    deltaLayers: Math.abs(from.floorY - to.floorY),
    direction: fromSide,
    connectorWidth: 2,
    agent: AGENT,
    units: DEFAULT_UNITS,
    dims: DIMS,
    rng: createRng(seed),
  };
  const placed = placeTemplate(template, placement);
  const grid = new VoxelGrid(DIMS);
  for (const current of [from, to]) {
    for (let z = current.aabb.min.z; z < current.aabb.max.z; z += 1) {
      for (let x = current.aabb.min.x; x < current.aabb.max.x; x += 1) {
        grid.set({ x, y: current.floorY - 1, z }, 'platform');
      }
    }
  }
  const connectors = instantiatePlacedConnection(placed, grid);
  const scene: ValidationScene = {
    dims: DIMS,
    grid,
    zones: [from, to],
    connectors,
    locks: [],
    markers: [],
    agent: AGENT,
    mission: { nodes: [], edges: [edge] },
  };
  return { placed, scene, grid };
}

function measuredSteps(fixture: Fixture): number {
  const strict = buildTraversalGraph(fixture.scene, 'strict');
  const from = fixture.placed.placement.fromPort.inside[0];
  const to = fixture.placed.placement.toPort.inside[0];
  if (from === undefined || to === undefined) return Number.POSITIVE_INFINITY;
  const path = shortestPath(strict, `${from.x},${from.y},${from.z}`, `${to.x},${to.y},${to.z}`);
  return path.length === 0 ? Number.POSITIVE_INFINITY : path.length - 1;
}

describe('connection templates', () => {
  const cases: {
    id: string;
    relation: 'adjacent' | 'same-column';
    from: Zone;
    to: Zone;
    fromSide: TemplatePlacement['fromPort']['side'];
    toSide: TemplatePlacement['toPort']['side'];
    edge: MissionEdge;
  }[] = [
    {
      id: 'bridge', relation: 'adjacent', from: zone('a', 0, 0, 5), to: zone('b', 9, 0, 5),
      fromSide: 'east', toSide: 'west', edge: { id: 'edge_bridge', from: 'a', to: 'b', kind: 'open' },
    },
    {
      id: 'straightStair', relation: 'adjacent', from: zone('a', 0, 0, 5), to: zone('b', 9, 0, 7),
      fromSide: 'east', toSide: 'west', edge: { id: 'edge_stair', from: 'a', to: 'b', kind: 'open' },
    },
    {
      id: 'sideLadder', relation: 'adjacent', from: zone('a', 0, 0, 5), to: zone('b', 9, 0, 9),
      fromSide: 'east', toSide: 'west', edge: { id: 'edge_side', from: 'a', to: 'b', kind: 'open' },
    },
    {
      id: 'stackLadder', relation: 'same-column', from: zone('a', 0, 0, 1), to: zone('b', 0, 0, 1 + headroomLayers(AGENT) + 1),
      fromSide: 'east', toSide: 'east', edge: { id: 'edge_stack', from: 'a', to: 'b', kind: 'open' },
    },
    {
      id: 'dropLedge', relation: 'adjacent', from: zone('a', 9, 0, 9), to: zone('b', 0, 0, 5),
      fromSide: 'west', toSide: 'east', edge: { id: 'edge_drop', from: 'a', to: 'b', kind: 'oneWay' },
    },
    {
      id: 'stackDrop', relation: 'same-column', from: zone('a', 0, 0, 1 + headroomLayers(AGENT) + 1), to: zone('b', 0, 0, 1),
      fromSide: 'east', toSide: 'east', edge: { id: 'edge_stackdrop', from: 'a', to: 'b', kind: 'oneWay' },
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.id} walks its port-to-port distance`, () => {
      const fixture = placeAndBuild(
        testCase.id,
        testCase.edge,
        testCase.from,
        testCase.to,
        testCase.relation,
        testCase.fromSide,
        testCase.toSide,
        `steps-${testCase.id}`,
      );
      expect(measuredSteps(fixture)).toBe(fixture.placed.walkSteps);
    });
  }
});