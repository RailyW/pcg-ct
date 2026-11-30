import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, LAYOUT_VERSION, VoxelGrid, createDioramaParams, createRng, encodeVoxels, validateLayout } from '../src/core';
import type { DioramaLayout, GridPoint, MissionEdge, Zone } from '../src/core';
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
import { buildDioramaMesh } from '../src/meshing';
import { canSlopeBetween } from '../src/meshing/walk-surface';
import type { MeshData } from '../src/meshing';
import { buildNavigationQuads } from '../src/meshing/navigation';

const AGENT = DEFAULT_AGENT_SPEC;
const DIMS = { x: 40, y: 32, z: 40 };
const TEMPLATES = createConnectionTemplates(AGENT);

function zone(id: string, minX: number, minZ: number, floorY: number): Zone {
  return {
    id,
    tier: Math.round((floorY - BASE_FLOOR) / 2),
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
  writes: GridPoint[];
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
  covered = false,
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
    covered,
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
  const before = grid.toUint8Array();
  const connectors = instantiatePlacedConnection(placed, grid);
  const after = grid.toUint8Array();
  const writes: GridPoint[] = [];
  for (let index = 0; index < after.length; index += 1) {
    if (after[index] === before[index]) continue;
    writes.push({
      x: index % DIMS.x,
      y: Math.floor(index / DIMS.x) % DIMS.y,
      z: Math.floor(index / (DIMS.x * DIMS.y)),
    });
  }
  const scene: ValidationScene = {
    dims: DIMS,
    grid,
    zones: [from, to],
    connectors,
    locks: [],
    markers: [],
    agent: AGENT,
    mission: {
      nodes: [from, to].map((zone) => ({ id: zone.id, role: zone.role, progress: zone.tier, tier: zone.tier })),
      edges: [edge],
    },
  };
  return { placed, scene, grid, writes };
}

function pathSteps(fixture: Fixture, reverse = false, lane = 0): number {
  const strict = buildTraversalGraph(fixture.scene, 'strict');
  const from = fixture.placed.placement.fromPort.inside[lane];
  const to = fixture.placed.placement.toPort.inside[lane];
  if (from === undefined || to === undefined) return Number.POSITIVE_INFINITY;
  const start = reverse ? to : from;
  const goal = reverse ? from : to;
  const path = shortestPath(strict, `${start.x},${start.y},${start.z}`, `${goal.x},${goal.y},${goal.z}`);
  return path.length === 0 ? Number.POSITIVE_INFINITY : path.length - 1;
}

function fixtureLayout(fixture: Fixture): DioramaLayout {
  const params = createDioramaParams({ width: DIMS.x, depth: DIMS.z, heightLayers: DIMS.y });
  return validateLayout({
    version: LAYOUT_VERSION,
    seed: `template-${fixture.placed.template.id}`,
    params,
    units: { ...DEFAULT_UNITS },
    dims: DIMS,
    voxels: encodeVoxels(fixture.grid),
    zones: fixture.scene.zones,
    connectors: fixture.scene.connectors,
    locks: [],
    markers: [],
    agent: { ...AGENT },
    mission: fixture.scene.mission,
    validation: {
      reachable: true,
      deadZones: [],
      progression: {
        cellStages: [],
        keyOrder: [],
        criticalPath: [],
        zoneStages: Object.fromEntries(fixture.scene.zones.map((zone) => [zone.id, zone.stage])),
        metrics: { cyclomaticNumber: 0, verticalOverlap: 0, shortcutGain: 0, criticalPathRatio: 1 },
      },
      degradations: [],
      issues: [],
    },
  });
}

function ownerCells(mesh: MeshData): Set<string> {
  const cells = new Set<string>();
  for (let index = 0; index < mesh.indices.length; index += 3) {
    const corners = [0, 1, 2].map((corner) => {
      const offset = (mesh.indices[index + corner] as number) * 3;
      return [mesh.positions[offset], mesh.positions[offset + 1], mesh.positions[offset + 2]] as number[];
    });
    const [p0, p1, p2] = corners as [number[], number[], number[]];
    const first = p1.map((value, axis) => value - (p0[axis] as number));
    const second = p2.map((value, axis) => value - (p0[axis] as number));
    const normal = [
      (first[1] as number) * (second[2] as number) - (first[2] as number) * (second[1] as number),
      (first[2] as number) * (second[0] as number) - (first[0] as number) * (second[2] as number),
      (first[0] as number) * (second[1] as number) - (first[1] as number) * (second[0] as number),
    ];
    const length = Math.hypot(...normal) || 1;
    const centroid = [0, 1, 2].map((axis) => ((p0[axis] as number) + (p1[axis] as number) + (p2[axis] as number)) / 3);
    const x = Math.floor((centroid[0] as number) - (normal[0] as number) / length * 0.01 + 1e-4);
    const y = Math.floor(((centroid[1] as number) - (normal[1] as number) / length * 0.01) / DEFAULT_UNITS.layerHeight + 1e-4);
    const z = Math.floor((centroid[2] as number) - (normal[2] as number) / length * 0.01 + 1e-4);
    cells.add(`${x},${y},${z}`);
  }
  return cells;
}

function walkingSupports(fixture: Fixture): Set<string> {
  const result = new Set<string>();
  for (const surface of fixture.placed.walkSurfaces) {
    for (let z = surface.aabb.min.z; z < surface.aabb.max.z; z += 1) {
      for (let x = surface.aabb.min.x; x < surface.aabb.max.x; x += 1) {
        const support = { x, y: surface.y - 1, z };
        const standing = { x, y: surface.y, z };
        // Navigation intentionally represents vertical climbing as a link, not a quad.
        if (fixture.grid.get(support) === 'ladder' || fixture.grid.get(support) === 'shaft' ||
          fixture.grid.get(standing) === 'ladder' || fixture.grid.get(standing) === 'shaft') continue;
        result.add(`${x},${support.y},${z}`);
      }
    }
  }
  return result;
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

  for (const covered of [false, true]) {
    for (const testCase of cases) {
      const label = `${testCase.id} ${covered ? 'covered' : 'open'}`;
      const fixture = () => placeAndBuild(
        testCase.id,
        testCase.edge,
        testCase.from,
        testCase.to,
        testCase.relation,
        testCase.fromSide,
        testCase.toSide,
        `steps-${testCase.id}`,
        covered,
      );

      it(`${label} walks its port-to-port distance`, () => {
        const placed = fixture();
        expect(pathSteps(placed)).toBe(placed.placed.walkSteps);
      });

      if (testCase.id === 'straightStair') {
        for (const delta of [1, 2, 3]) {
          it(`${label} declares the exact slope profile for delta ${delta}`, () => {
            const low = zone('a', 0, 0, 5);
            const high = zone('b', 9, 0, 5 + delta);
            const edge: MissionEdge = { id: `edge_stair_${delta}`, from: 'a', to: 'b', kind: 'open' };
            const fixtures = [
              placeAndBuild('straightStair', edge, low, high, 'adjacent', 'east', 'west', `stair-up-${delta}`, covered),
              placeAndBuild(
                'straightStair',
                { ...edge, from: 'b', to: 'a' },
                { ...high, id: 'b' },
                { ...low, id: 'a' },
                'adjacent',
                'west',
                'east',
                `stair-down-${delta}`,
                covered,
              ),
            ];
            for (const placed of fixtures) {
              expect(pathSteps(placed)).toBe(placed.placed.walkSteps);
              expect(pathSteps(placed, true)).toBe(placed.placed.walkSteps);
              const connector = placed.scene.connectors.find((candidate) => candidate.profile !== undefined);
              if (connector?.profile === undefined) throw new Error('Missing stair profile.');
              const ascending = placed.placed.placement.to.floorY > placed.placed.placement.from.floorY;
              const profile = connector.profile.edgeHeights;
              const width = profile.length - 1;
              const bundle = buildDioramaMesh(fixtureLayout(placed));
              for (let lane = 0; lane < 2; lane += 1) {
                for (let index = 0; index < width; index += 1) {
                  const cell = connector.cells[lane * width + index] as GridPoint;
                  const lowIndex = ascending ? index : width - 1 - index;
                  const expectedStanding = 5 + Math.floor(delta * (lowIndex + 0.5) / width + 0.5);
                  expect(cell.y + 1).toBe(expectedStanding);
                  const center = ((profile[index] as number) + (profile[index + 1] as number)) / 2;
                  expect(Math.abs(center - expectedStanding)).toBeLessThanOrEqual(0.5);
                  const surface = bundle.walkSurfaces.find((candidate) =>
                    candidate.connectorId === connector.id &&
                    candidate.support.x === cell.x && candidate.support.y === cell.y && candidate.support.z === cell.z);
                  if (surface === undefined) throw new Error('Missing declared stair surface.');
                  const pathStart = connector.cells[lane * width] as GridPoint;
                  const pathEnd = connector.cells[lane * width + width - 1] as GridPoint;
                  const eastward = pathEnd.x > pathStart.x;
                  const eastHeight = eastward ? profile[index + 1] : profile[index];
                  const westHeight = eastward ? profile[index] : profile[index + 1];
                  expect(surface.heights[3]).toBeCloseTo(eastHeight as number);
                  expect(surface.heights[2]).toBeCloseTo(eastHeight as number);
                  expect(surface.heights[1]).toBeCloseTo(westHeight as number);
                  expect(surface.heights[0]).toBeCloseTo(westHeight as number);
                  expect(Math.abs((profile[index + 1] as number) - (profile[index] as number))).toBeLessThanOrEqual(1);
                  if (covered) {
                    const roof = Math.max(
                      expectedStanding,
                      Math.ceil(profile[index] as number),
                      Math.ceil(profile[index + 1] as number),
                    ) + headroomLayers(AGENT);
                    expect(placed.grid.get({ x: cell.x, y: roof, z: cell.z })).toBe('wall');
                  }
                }
              }
            }
          });
        }
      }

      if (testCase.id === 'sideLadder') {
        it(`${label} realizes every lane as platform-ladder-platform`, () => {
          const placed = fixture();
          const low = Math.min(testCase.from.floorY, testCase.to.floorY);
          const high = Math.max(testCase.from.floorY, testCase.to.floorY);
          const ladders = placed.scene.connectors.filter((connector) => connector.kind === 'ladder');
          expect(ladders).toHaveLength(2);
          for (const [lane, ladder] of ladders.entries()) {
            expect(pathSteps(placed, false, lane)).toBe(placed.placed.walkSteps);
            const endpoints = ladder.endpoints;
            if (endpoints === undefined) throw new Error('Missing side ladder endpoints.');
            expect(endpoints.lower.y).toBe(low);
            expect(endpoints.upper.y).toBe(high);
            const middle = {
              x: (endpoints.lower.x + endpoints.upper.x) / 2,
              z: (endpoints.lower.z + endpoints.upper.z) / 2,
            };
            expect(Math.min(...ladder.cells.map((cell) => cell.y))).toBe(low);
            expect(Math.max(...ladder.cells.map((cell) => cell.y))).toBe(high - 1);
            for (const cell of ladder.cells) {
              expect(cell.x).toBe(middle.x);
              expect(cell.z).toBe(middle.z);
            }
            expect(placed.grid.get({ ...middle, y: low - 1 })).toBe('wall');
            for (const endpoint of [endpoints.lower, endpoints.upper]) {
              expect(placed.grid.get({ ...endpoint, y: endpoint.y - 1 })).toBe('bridge');
              expect(placed.grid.get(endpoint)).toBe('empty');
            }
            if (covered) {
              for (const column of [endpoints.lower, { ...middle, y: high }, endpoints.upper]) {
                expect(placed.grid.get({ x: column.x, y: high + headroomLayers(AGENT), z: column.z })).toBe('wall');
              }
            }
          }
        });
      }

      it(`${label} writes only inside its footprint`, () => {
        const placed = fixture();
        expect(placed.writes.length).toBeGreaterThan(0);
        for (const cell of placed.writes) {
          expect(placed.placed.footprint.some((box) =>
            cell.x >= box.min.x && cell.x < box.max.x &&
            cell.y >= box.min.y && cell.y < box.max.y &&
            cell.z >= box.min.z && cell.z < box.max.z,
          ), `${label} write outside footprint at ${JSON.stringify(cell)}`).toBe(true);
        }
      });

      it(`${label} connects its ports in the allowed directions`, () => {
        const placed = fixture();
        expect(Number.isFinite(pathSteps(placed))).toBe(true);
        expect(Number.isFinite(pathSteps(placed, true))).toBe(testCase.edge.kind !== 'oneWay');
      });

      it(`${label} keeps its port-adjacent standing layers on the Zone contract`, () => {
        const placed = fixture();
        for (const port of [placed.placed.placement.fromPort, placed.placed.placement.toPort]) {
          const zone = port.zoneId === testCase.from.id ? testCase.from : testCase.to;
          for (const [lane, outside] of port.outside.entries()) {
            const heights = placed.placed.bodyWalkSurfaces.filter((surface) =>
              outside.x >= surface.aabb.min.x && outside.x < surface.aabb.max.x &&
              outside.z >= surface.aabb.min.z && outside.z < surface.aabb.max.z,
            ).map((surface) => surface.y);
            if (testCase.id === 'straightStair') {
              const connector = placed.scene.connectors.find((candidate) => candidate.profile !== undefined);
              if (connector?.profile === undefined) throw new Error('Missing stair profile.');
              const width = connector.profile.edgeHeights.length - 1;
              const pathIndex = port.zoneId === testCase.from.id ? 0 : width - 1;
              const cell = connector.cells[lane * width + pathIndex] as GridPoint;
              const low = Math.min(testCase.from.floorY, testCase.to.floorY);
              const ascending = testCase.to.floorY > testCase.from.floorY;
              const lowIndex = ascending ? pathIndex : width - 1 - pathIndex;
              const delta = Math.abs(testCase.from.floorY - testCase.to.floorY);
              const expected = low + Math.floor(delta * (lowIndex + 0.5) / width + 0.5);
              expect(cell.y + 1).toBe(expected);
            } else {
              expect(heights, `${label} ${port.zoneId} outside ${JSON.stringify(outside)}`).toContain(zone.floorY);
            }
          }
          if (testCase.id !== 'straightStair') continue;
          const bundle = buildDioramaMesh(fixtureLayout(placed));
          for (const [lane, inside] of port.inside.entries()) {
            const zoneSurface = bundle.walkSurfaces.find((surface) =>
              surface.support.x === inside.x && surface.support.y === inside.y - 1 && surface.support.z === inside.z,
            );
            const outside = port.outside[lane] as GridPoint;
            const connectorSurface = bundle.walkSurfaces.find((surface) =>
              surface.connectorId !== undefined && surface.support.x === outside.x && surface.support.z === outside.z &&
              Math.abs(surface.support.y + 1 - zone.floorY) <= 1 &&
              zoneSurface?.seamConnectorIds.includes(surface.connectorId) === true,
            );
            expect(zoneSurface).toBeDefined();
            expect(connectorSurface).toBeDefined();
            expect(canSlopeBetween(connectorSurface!, zoneSurface!)).toBe(true);
          }
        }
      });

      if (testCase.id !== 'stackLadder') {
        it(`${label} opens navigation portals at both Zone landings`, () => {
          const placed = fixture();
          const layout = fixtureLayout(placed);
          const bundle = buildDioramaMesh(layout);
          const navigation = buildNavigationQuads(layout, bundle.walkSurfaces);
          const directions = [
            { id: 'east', opposite: 'west', dx: 1, dz: 0 },
            { id: 'west', opposite: 'east', dx: -1, dz: 0 },
            { id: 'south', opposite: 'north', dx: 0, dz: 1 },
            { id: 'north', opposite: 'south', dx: 0, dz: -1 },
          ] as const;
          for (const connector of placed.scene.connectors) {
            if (connector.kind !== 'bridge' && connector.kind !== 'ramp' && connector.kind !== 'stair') continue;
            const zoneIds = [connector.from, connector.to].filter((zoneId) => {
              const zone = placed.scene.zones.find((candidate) => candidate.id === zoneId) as Zone;
              return bundle.walkSurfaces.some((surface) =>
                surface.connectorId === undefined &&
                surface.support.y === zone.floorY - 1 &&
                surface.support.x >= zone.aabb.min.x && surface.support.x < zone.aabb.max.x &&
                surface.support.z >= zone.aabb.min.z && surface.support.z < zone.aabb.max.z &&
                surface.seamConnectorIds.includes(connector.id));
            });
            expect(zoneIds.length, `${label} ${connector.id} has no Zone landing`).toBeGreaterThan(0);
            for (const zoneId of zoneIds) {
              const zone = placed.scene.zones.find((candidate) => candidate.id === zoneId) as Zone;
              const landings = bundle.walkSurfaces.filter((surface) =>
                surface.connectorId === undefined &&
                surface.support.y === zone.floorY - 1 &&
                surface.support.x >= zone.aabb.min.x && surface.support.x < zone.aabb.max.x &&
                surface.support.z >= zone.aabb.min.z && surface.support.z < zone.aabb.max.z &&
                surface.seamConnectorIds.includes(connector.id),
              );
              expect(landings.length, `${label} ${connector.id} missing ${zoneId} seam`).toBeGreaterThan(0);
              for (const landing of landings) {
                const connected = directions.some((direction) => {
                  const adjacent = bundle.walkSurfaces.find((surface) =>
                    surface.connectorId === connector.id &&
                    surface.support.x === landing.support.x + direction.dx &&
                    surface.support.z === landing.support.z + direction.dz &&
                    canSlopeBetween(landing, surface),
                  );
                  if (adjacent === undefined) return false;
                  const connectorQuad = navigation.find((quad) => quad.surface === adjacent);
                  const zoneQuad = navigation.find((quad) => quad.surface === landing);
                  return connectorQuad !== undefined && zoneQuad !== undefined &&
                    !connectorQuad.openEdges.includes(direction.opposite) && !zoneQuad.openEdges.includes(direction.id);
                });
                expect(connected, `${label} ${connector.id} closed portal at ${JSON.stringify(landing.support)}`).toBe(true);
              }
            }
          }
        });
      }

      if (covered && (testCase.id === 'dropLedge' || testCase.id === 'stackDrop')) {
        it(`${label} seals the source sides, roof and ledge inside its footprint`, () => {
          const placed = fixture();
          const drop = placed.placed.connectors.find((connector) => connector.kind === 'drop');
          if (drop === undefined) throw new Error('Missing drop connector.');
          const sources = drop.cells.slice(0, drop.cells.length / 2);
          const highPort = testCase.from.floorY > testCase.to.floorY
            ? placed.placed.placement.fromPort
            : placed.placed.placement.toPort;
          const alongX = highPort.side === 'east' || highPort.side === 'west';
          const lateral = sources.map((cell) => alongX ? cell.z : cell.x);
          const outer = [Math.min(...lateral) - 1, Math.max(...lateral) + 1];
          const sealed: { cell: GridPoint; kind: 'wall' | 'bridge' }[] = [];
          for (const source of sources) {
            sealed.push({ cell: { ...source, y: source.y - 1 }, kind: 'bridge' });
            sealed.push({ cell: { ...source, y: source.y + headroomLayers(AGENT) }, kind: 'wall' });
            for (const side of outer) {
              for (let y = source.y; y < source.y + headroomLayers(AGENT); y += 1) {
                sealed.push({
                  cell: alongX ? { x: source.x, y, z: side } : { x: side, y, z: source.z },
                  kind: 'wall',
                });
              }
            }
          }
          for (const { cell, kind } of sealed) {
            const key = `${cell.x},${cell.y},${cell.z}`;
            expect(placed.grid.get(cell), `${label} missing ${kind} at ${key}`).toBe(kind);
            expect(placed.placed.cellKeys.has(key), `${label} ${kind} outside footprint at ${key}`).toBe(true);
          }
        });
      }

      it(`${label} covers every walking support with collision and navigation`, () => {
        const placed = fixture();
        const layout = fixtureLayout(placed);
        const bundle = buildDioramaMesh(layout);
        const expected = walkingSupports(placed);
        expect(expected.size).toBeGreaterThan(0);
        const walkSurfaces = new Set(bundle.walkSurfaces.map((surface) =>
          `${surface.support.x},${surface.support.y},${surface.support.z}`,
        ));
        const collision = ownerCells(bundle.collision);
        const navigation = new Set(buildNavigationQuads(layout, bundle.walkSurfaces).map((quad) =>
          `${quad.surface.support.x},${quad.surface.support.y},${quad.surface.support.z}`,
        ));
        for (const cell of expected) {
          const [x, y, z] = cell.split(',').map(Number) as [number, number, number];
          const kind = placed.grid.get({ x, y, z });
          expect(walkSurfaces.has(cell), `${label} missing WalkSurface ${cell} (${kind})`).toBe(true);
          expect(collision.has(cell), `${label} missing collision ${cell}`).toBe(true);
          expect(navigation.has(cell), `${label} missing navigation ${cell}`).toBe(true);
        }
      });
    }
  }

  it.each([true, false])('places a locked sideLadder door on a platform when the high port is to=%s', (highTo) => {
    const low = zone('a', 0, 0, 5);
    const high = zone('b', 9, 0, 9);
    const from = highTo ? low : high;
    const to = highTo ? high : low;
    const edge: MissionEdge = {
      id: `edge_side_locked_${highTo ? 'high' : 'low'}`,
      from: from.id,
      to: to.id,
      kind: 'locked',
      keyId: from.id,
    };
    const placed = placeAndBuild(
      'sideLadder', edge, from, to, 'adjacent', highTo ? 'east' : 'west', highTo ? 'west' : 'east',
      `locked-side-${highTo}`,
    );
    const columns = new Map<string, GridPoint>();
    for (const cell of placed.placed.doorCells) {
      const key = `${cell.x},${cell.z}`;
      const current = columns.get(key);
      if (current === undefined || cell.y < current.y) columns.set(key, cell);
    }
    expect(columns.size).toBeGreaterThan(0);
    for (const base of columns.values()) {
      const support = placed.grid.get({ ...base, y: base.y - 1 });
      expect(['empty', 'ladder', 'shaft', 'door']).not.toContain(support);
    }
  });
});