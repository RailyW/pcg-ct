import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, DOOR_LAYERS, createRng } from '../src/core';
import type { MissionEdge, Zone } from '../src/core';
import {
  BASE_FLOOR,
  PLOT_SIZE,
  createConnectionTemplates,
  createPort,
  placeTemplate,
  type PlacedConnection,
  type TemplatePlacement,
} from '../src/generation';
import type { CoarseSurface } from '../src/generation/templates';
import {
  canCoarselyReach,
  templateAttacksHigherStage,
  templateSatisfiesIsolation,
  zoneRangeSurfaces,
} from '../src/generation/isolation';
import { headroomLayers } from '../src/validation/physics';

const AGENT = DEFAULT_AGENT_SPEC;
const DIMS = { x: 40, y: 32, z: 40 };
const TEMPLATES = createConnectionTemplates(AGENT);

function zone(id: string, minX: number, minZ: number, floorY: number, stage: number): Zone {
  return {
    id,
    tier: (floorY - BASE_FLOOR) / 2,
    role: 'normal',
    stage,
    support: 'overhang',
    enclosure: 'none',
    floorY,
    aabb: {
      min: { x: minX, y: floorY - 1, z: minZ },
      max: { x: minX + PLOT_SIZE, y: floorY, z: minZ + PLOT_SIZE },
    },
  };
}

function place(
  templateId: string,
  edge: MissionEdge,
  from: Zone,
  to: Zone,
  relation: 'adjacent' | 'same-column',
  fromSide: TemplatePlacement['fromPort']['side'],
  toSide: TemplatePlacement['toPort']['side'],
  seed: string,
): PlacedConnection {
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
  return placeTemplate(template, placement);
}

function surfaceAt(
  x: number,
  y: number,
  z: number,
  stage: number,
  ownerId = 'threat',
): CoarseSurface {
  return {
    aabb: { min: { x, y, z }, max: { x: x + 1, y: y + 1, z: z + 1 } },
    y,
    stage,
    ownerId,
  };
}

describe('rule 1 isolation', () => {
  it('counts every solid top as a stage-0 face (2-A)', () => {
    const low = zone('low', 0, 0, 1, 0);
    const high = zone('high', 9, 0, 1, 1);
    const locked = place('bridge', { id: 'edge_lock', from: 'low', to: 'high', kind: 'locked', keyId: 'k' }, low, high, 'adjacent', 'east', 'west', 'locked');
    const doorTop = high.floorY + Math.max(DOOR_LAYERS, headroomLayers(AGENT));
    expect(locked.doorSurfaces.length).toBeGreaterThan(0);
    expect(locked.doorSurfaces.every((surface) => surface.stage === 0)).toBe(true);
    expect(locked.doorSurfaces.some((surface) => surface.y === doorTop)).toBe(true);
    expect(locked.solidSurfaces).toHaveLength(0);
  });

  it('prunes a stage-0 face that can reach a higher-stage walking surface (2-B.1)', () => {
    const low = zone('low', 0, 0, 1, 0);
    const high = zone('high', 9, 0, 1, 1);
    const bridge = place('bridge', { id: 'edge_open', from: 'low', to: 'high', kind: 'open' }, low, high, 'adjacent', 'east', 'west', 'bridge');
    expect(bridge.stage).toBe(1);
    const bridgeY = bridge.walkSurfaces[0]?.y as number;
    expect(templateSatisfiesIsolation(bridge, [surfaceAt(7, bridgeY, 1, 0)], AGENT)).toBe(false);
    expect(templateSatisfiesIsolation(bridge, [surfaceAt(7, bridgeY, 1, 1)], AGENT)).toBe(true);
    expect(templateSatisfiesIsolation(bridge, [surfaceAt(30, bridgeY, 30, 0)], AGENT)).toBe(true);
  });

  it('prunes a door top that can reach an existing higher-stage surface (2-A, 2-B.2)', () => {
    const low = zone('low', 0, 0, 1, 0);
    const high = zone('high', 9, 0, 3, 1);
    const locked = place('straightStair', { id: 'edge_lock', from: 'low', to: 'high', kind: 'locked', keyId: 'k' }, low, high, 'adjacent', 'east', 'west', 'locked');
    // The template id lookup uses the registry id, not the visual connector kind.
    const doorTop = high.floorY + Math.max(DOOR_LAYERS, headroomLayers(AGENT));
    const adjacentTarget = surfaceAt(10, doorTop, 1, 1, 'other');
    expect(templateAttacksHigherStage(locked, [adjacentTarget], AGENT)).toBe(true);
    expect(templateAttacksHigherStage(locked, [surfaceAt(30, doorTop, 30, 1, 'other')], AGENT)).toBe(false);
    expect(templateAttacksHigherStage(locked, [surfaceAt(10, doorTop, 1, 0, 'other')], AGENT)).toBe(false);
    // Own edge and own zones are not treated as higher-stage victims.
    expect(templateAttacksHigherStage(locked, [surfaceAt(10, doorTop, 1, 1, 'high')], AGENT)).toBe(false);
    expect(templateAttacksHigherStage(locked, [surfaceAt(10, doorTop, 1, 1, 'edge_lock')], AGENT)).toBe(false);
  });

  it('counts shaft-wall tops as stage-0 faces (2-A, 2-B.2)', () => {
    const low = zone('low', 0, 0, 1, 0);
    const high = zone('high', 0, 0, 1 + headroomLayers(AGENT) + 1, 1);
    let shaft: PlacedConnection | undefined;
    for (let attempt = 0; attempt < 64 && shaft === undefined; attempt += 1) {
      const candidate = place('stackLadder', { id: 'edge_shaft', from: 'low', to: 'high', kind: 'open' }, low, high, 'same-column', 'east', 'east', `shaft-${attempt}`);
      if (candidate.solidSurfaces.length > 0) shaft = candidate;
    }
    expect(shaft).toBeDefined();
    const placed = shaft as PlacedConnection;
    expect(placed.solidSurfaces.every((surface) => surface.stage === 0)).toBe(true);
    const wallTop = Math.max(...placed.solidSurfaces.map((surface) => surface.y));
    const wall = placed.solidSurfaces.find((surface) => surface.y === wallTop) as PlacedConnection['solidSurfaces'][number];
    expect(templateAttacksHigherStage(placed, [surfaceAt(wall.aabb.max.x, wallTop, 2, 1, 'other')], AGENT)).toBe(true);
  });

  it('treats doorways as part of a zone target range (2-C)', () => {
    const low = zone('low', 0, 0, 1, 0);
    const high = zone('high', 9, 0, 1, 1);
    const locked = place('bridge', { id: 'edge_lock', from: 'low', to: 'high', kind: 'locked', keyId: 'k' }, low, high, 'adjacent', 'east', 'west', 'locked');
    const targets = zoneRangeSurfaces(high, [locked]);
    expect(targets.length).toBeGreaterThan(1);
    expect(targets.some((target) => target.ownerId === 'high' &&
      target.aabb.min.x < high.aabb.min.x)).toBe(true);
    const doorTarget = targets.find((target) => target.aabb.min.x < high.aabb.min.x) as typeof targets[number];
    expect(canCoarselyReach(surfaceAt(high.aabb.min.x - 2, high.floorY, 1, 0), doorTarget, AGENT)).toBe(true);
    expect(canCoarselyReach(surfaceAt(high.aabb.min.x - 20, high.floorY, 1, 0), doorTarget, AGENT)).toBe(false);
  });
});