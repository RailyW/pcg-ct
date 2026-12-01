import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, createRng } from '../src/core';
import type { MissionEdge, Zone } from '../src/core';
import {
  buildCoarseWorld,
  computeEnclosures,
  createConnectionTemplates,
  createGenerationContext,
  createPort,
  enclosureRejection,
  placeTemplate,
  shortcutsRemainEffective,
  zoneCoarseId,
} from '../src/generation';
import type { GenContext } from '../src/generation';
import type { CoarseGate, CoarseNodeDraft } from '../src/validation/coarse';
import { CoarseWorld, canCoarselyReach } from '../src/validation/coarse';

const AGENT = DEFAULT_AGENT_SPEC;
const DIMS = { x: 30, z: 30 };

function face(
  id: string,
  y: number,
  minX: number,
  minZ: number,
  sizeX = 1,
  sizeZ = 1,
  extra: Partial<CoarseNodeDraft> = {},
): CoarseNodeDraft {
  return {
    id,
    kind: 'solid',
    ownerId: id,
    y,
    minX,
    minZ,
    maxX: minX + sizeX,
    maxZ: minZ + sizeZ,
    ...extra,
  };
}

function worldWith(stage: number): CoarseWorld {
  return new CoarseWorld(DIMS, [{ id: 'lock', stage }], AGENT);
}

function entrance(world: CoarseWorld): void {
  world.addNode(face('entrance', 1, 1, 1, 3, 3, { kind: 'zone', zoneId: 'a', zoneStage: 0, entrance: true }));
}

function behindZone(
  world: CoarseWorld,
  options: { enclosed: boolean; gate?: CoarseGate },
): void {
  const gate = options.gate;
  world.addNode(face('behind', 5, 20, 20, 4, 4, {
    kind: 'zone',
    zoneId: 'b',
    zoneStage: 1,
    enclosed: options.enclosed,
  }));
  world.addNode(face('behind-port', 5, 19, 21, 1, 1, {
    kind: 'port',
    zoneId: 'b',
    edgeId: 'edge_b',
    zoneStage: 1,
    fromStage: 0,
    toStage: 1,
    enclosed: options.enclosed,
    ...(gate === undefined ? {} : { gate }),
  }));
  world.link('behind', 'behind-port', 1);
}

function shortcutWorld(longLeg: number): CoarseWorld {
  const world = new CoarseWorld(DIMS, [], AGENT);
  for (const [id, x] of [['a', 1], ['b', 20], ['c', 10]] as const) {
    world.addNode(face(`zone:${id}`, 1, x, 1, 1, 1, { kind: 'zone', zoneId: id, zoneStage: 0 }));
  }
  world.addNode(face('tpl:s:to:0', 1, 15, 1, 1, 1, {
    kind: 'port',
    zoneId: 'b',
    edgeId: 's',
    gate: { kind: 'shortcut', stage: 0, edgeId: 's' },
  }));
  world.link('zone:a', 'zone:c', longLeg);
  world.link('zone:c', 'zone:b', longLeg);
  world.link('zone:a', 'tpl:s:to:0', 2);
  world.link('tpl:s:to:0', 'zone:b', 2);
  return world;
}

const SHORTCUT: MissionEdge = { id: 's', from: 'a', to: 'b', kind: 'shortcut', opensFrom: 'a' };
const SHORTCUT_CTX: Pick<GenContext, 'mission'> = { mission: { nodes: [], edges: [SHORTCUT] } };

function jumpEdges(world: CoarseWorld, from: string): string[] {
  return world.edgesFrom(from)
    .filter((edge) => edge.kind === 'jump')
    .map((edge) => edge.to);
}

/** A courtyard standing face at x/z 10..16, plus one exterior source node. */
function courtyard(source: CoarseNodeDraft, openings?: Array<{ x: number; z: number }>): CoarseWorld {
  const world = new CoarseWorld(DIMS, [], AGENT);
  world.addNode(face('zone:c', 1, 10, 10, 6, 6, {
    kind: 'zone',
    zoneId: 'c',
    zoneStage: 0,
    ...(openings === undefined
      ? {}
      : { wall: { top: 7, minX: 10, minZ: 10, maxX: 16, maxZ: 16, openings } }),
  }));
  world.addNode(source);
  return world;
}

describe('coarse lock flood (R3-2)', () => {
  it('keeps a closed hall sealed from an exterior jump', () => {
    const world = worldWith(1);
    entrance(world);
    behindZone(world, { enclosed: true, gate: { kind: 'lock', stage: 1, edgeId: 'edge_b' } });
    world.addNode(face('ledge', 3, 18, 20, 2, 2));
    world.link('entrance', 'ledge', 1, 'jump');
    expect(world.allLocksIsolated()).toBe(true);
  });

  it('flags a jump that lands inside an open stage-1 zone', () => {
    const world = worldWith(1);
    entrance(world);
    behindZone(world, { enclosed: false });
    world.addNode(face('ledge', 3, 18, 20, 2, 2));
    world.link('entrance', 'ledge', 1, 'jump');
    world.addNode(face('door-top', 3, 19, 21, 1, 1));
    world.addNode(face('approach', 5, 19, 22, 1, 1));
    world.link('ledge', 'door-top', 1, 'jump');
    expect(world.allLocksIsolated()).toBe(false);
  });

  it('closes a door whose stage is at or beyond the lock stage', () => {
    const closed = worldWith(1);
    entrance(closed);
    behindZone(closed, { enclosed: false, gate: { kind: 'lock', stage: 1, edgeId: 'edge_b' } });
    closed.link('entrance', 'behind-port', 1);
    expect(closed.allLocksIsolated()).toBe(true);

    const passed = worldWith(2);
    entrance(passed);
    behindZone(passed, { enclosed: false, gate: { kind: 'lock', stage: 1, edgeId: 'edge_b' } });
    passed.link('entrance', 'behind-port', 1);
    // The stage-1 zone is not behind a stage-2 lock, but its door must be open by then.
    expect(passed.allLocksIsolated()).toBe(true);
    expect(passed.pathTo(0, 'behind-port').length).toBeGreaterThan(1);
  });

  it('detects a two-jump relay into a stage-1 zone', () => {
    const world = worldWith(1);
    entrance(world);
    world.addNode(face('step-a', 3, 10, 10, 2, 2));
    world.addNode(face('step-b', 5, 16, 16, 2, 2));
    world.addNode(face('behind', 7, 21, 21, 4, 4, {
      kind: 'zone',
      zoneId: 'b',
      zoneStage: 1,
      enclosed: false,
    }));
    world.link('entrance', 'step-a', 1, 'jump');
    world.link('step-a', 'step-b', 1, 'jump');
    world.link('step-b', 'behind', 1, 'jump');
    expect(world.allLocksIsolated()).toBe(false);
  });

  it('rolls the reachable set and violations back with a checkpoint', () => {
    const world = worldWith(1);
    entrance(world);
    const checkpoint = world.begin();
    world.addNode(face('behind', 7, 21, 21, 4, 4, {
      kind: 'zone',
      zoneId: 'b',
      zoneStage: 1,
      enclosed: false,
    }));
    world.link('entrance', 'behind', 1, 'jump');
    expect(world.allLocksIsolated()).toBe(false);
    world.rollback(checkpoint);
    expect(world.allLocksIsolated()).toBe(true);
    expect(world.nodes.has('behind')).toBe(false);
  });

  it('measures coarse reach with the same jump physics', () => {
    const floor = face('floor', 1, 0, 0, 3, 3);
    const gap = face('gap', 1, 4, 0, 1, 1);
    const touching = face('touch', 1, 3, 0, 1, 1);
    expect(canCoarselyReach(floor, gap, AGENT)).toBe(true);
    expect(canCoarselyReach(floor, touching, AGENT)).toBe(true);
    expect(canCoarselyReach(floor, face('too-high', 4, 0, 0, 1, 1), AGENT)).toBe(false);
    expect(canCoarselyReach(face('too-far-down', 12, 0, 0, 1, 1), floor, AGENT)).toBe(false);
  });

  it('keeps a column below the courtyard wall top off the standing face', () => {
    const column = { ...face('column', 1, 7, 12), kind: 'column' as const, yTop: 3 };
    expect(jumpEdges(courtyard(column, []), 'column')).not.toContain('zone:c');
    expect(jumpEdges(courtyard(column, undefined), 'column')).toContain('zone:c');
  });

  it('lets a column that clears the wall top jump onto the standing face', () => {
    const column = { ...face('column', 1, 7, 12), kind: 'column' as const, yTop: 5 };
    expect(jumpEdges(courtyard(column, []), 'column')).toContain('zone:c');
  });

  it('admits an exterior jump that coarsely reaches a perimeter opening', () => {
    const ledge = face('ledge', 1, 17, 12);
    expect(jumpEdges(courtyard(ledge, [{ x: 15, z: 12 }]), 'ledge')).toContain('zone:c');
  });

  it('keeps a locked-door column from acting as a courtyard opening', () => {
    const ledge = face('ledge', 1, 17, 12);
    // Generation removes a locked door's cells from `wall.openings`; the matching
    // platform then has no perimeter cell it can reach.
    expect(jumpEdges(courtyard(ledge, []), 'ledge')).not.toContain('zone:c');
    expect(jumpEdges(courtyard(ledge, undefined), 'ledge')).toContain('zone:c');
  });

  it('counts only a face overlapping the courtyard ring as inside it', () => {
    // Touching the ring at x = 10 from outside is not "inside the yard".
    const touching = face('touch', 1, 9, 12);
    expect(jumpEdges(courtyard(touching, []), 'touch')).not.toContain('zone:c');
    const corner = face('corner', 1, 9, 9);
    expect(jumpEdges(courtyard(corner, []), 'corner')).not.toContain('zone:c');
    // A face that overlaps the ring spans the wall column and is treated as inside.
    const overlapping = face('overlap', 1, 9, 12, 2, 1);
    expect(jumpEdges(courtyard(overlapping, []), 'overlap')).toContain('zone:c');
  });
});

describe('Q3-5 shortcut-aware enclosure minimization', () => {
  it('measures the selected shortcut gain with only that shortcut closed', () => {
    expect(shortcutsRemainEffective(shortcutWorld(10), SHORTCUT_CTX)).toBe(true);
    expect(shortcutsRemainEffective(shortcutWorld(3), SHORTCUT_CTX)).toBe(false);
  });

  it('rejects an otherwise isolated relaxation that lowers the gain below two', () => {
    expect(enclosureRejection(shortcutWorld(10), SHORTCUT_CTX)).toBeUndefined();
    expect(enclosureRejection(shortcutWorld(3), SHORTCUT_CTX)).toBe('shortcut');
  });

  it('prunes a shortcut whose coarse gain stays below two after enclose', () => {
    const ctx = weakShortcutContext();
    const edge = WEAK_SHORTCUT;
    const before = coarseGain(ctx);
    expect(before).toBeLessThan(2);

    computeEnclosures(ctx);

    expect(ctx.mission.edges.some((candidate) => candidate.id === edge.id)).toBe(false);
    expect(ctx.connections.has(edge.id)).toBe(false);
    expect(ctx.enclosureShortcutPruned).toBe(1);
    const degradation = ctx.validation.degradations.find((candidate) => candidate.feature === 'shortcut');
    expect(degradation).toMatchObject({ requested: 1, realized: 0 });
    expect(degradation?.reason).toContain('removed 1 shortcut(s) whose coarse gain fell below 2');
  });
});

const ZONE_A: Zone = {
  id: 'a',
  tier: 0,
  role: 'entrance',
  stage: 0,
  support: 'ground',
  enclosure: 'none',
  floorY: 1,
  aabb: { min: { x: 0, y: 0, z: 0 }, max: { x: 6, y: 1, z: 6 } },
};
const ZONE_B: Zone = {
  id: 'b',
  tier: 0,
  role: 'goal',
  stage: 0,
  support: 'ground',
  enclosure: 'none',
  floorY: 1,
  aabb: { min: { x: 9, y: 0, z: 0 }, max: { x: 15, y: 1, z: 6 } },
};
const WEAK_SHORTCUT: MissionEdge = { id: 'edge_shortcut_a_b', from: 'a', to: 'b', kind: 'shortcut', opensFrom: 'a' };

/** Open ground between two adjacent Zones: the direct walk already beats the bridge. */
function weakShortcutContext(): GenContext {
  const ctx = createGenerationContext('r4-weak-shortcut', { shortcutCount: 1 });
  ctx.zones = [ZONE_A, ZONE_B];
  ctx.mission = { nodes: [], edges: [WEAK_SHORTCUT] };
  ctx.missionStages = new Map([['a', 0], ['b', 0]]);
  ctx.footprint.fill(1);
  const template = createConnectionTemplates(AGENT).find((candidate) => candidate.id === 'bridge');
  if (template === undefined) throw new Error('Missing bridge template.');
  const placed = placeTemplate(template, {
    edge: WEAK_SHORTCUT,
    from: ZONE_A,
    to: ZONE_B,
    fromPort: createPort(ZONE_A, 'east', 0, 2),
    toPort: createPort(ZONE_B, 'west', 0, 2),
    relation: 'adjacent',
    deltaLayers: 0,
    direction: 'east',
    connectorWidth: 2,
    agent: AGENT,
    units: DEFAULT_UNITS,
    dims: ctx.dims,
    rng: createRng('r4-weak-shortcut'),
  });
  ctx.connections.set(WEAK_SHORTCUT.id, placed);
  return ctx;
}

function coarseGain(ctx: GenContext): number {
  const world = buildCoarseWorld(ctx, {
    enclosure: new Map(ctx.zones.map((zone) => [zone.id, { kind: zone.enclosure, wallHeight: 0 } as const])),
    covered: new Set<string>(),
  });
  const from = zoneCoarseId('a');
  const to = zoneCoarseId('b');
  const before = world.walkDistance(from, to, new Set());
  const after = world.walkDistance(from, to, new Set([WEAK_SHORTCUT.id]));
  return after > 0 ? before / after : 0;
}

function flatZone(id: string, stage: number, minX: number, minZ: number): Zone {
  return {
    id,
    tier: stage,
    role: 'normal',
    stage,
    support: 'ground',
    enclosure: 'none',
    floorY: 1,
    aabb: { min: { x: minX, y: 0, z: minZ }, max: { x: minX + 6, y: 1, z: minZ + 6 } },
  };
}

const COURT = flatZone('court', 1, 9, 9);
const WEST = flatZone('west', 0, 0, 9);
const EAST = flatZone('east', 0, 18, 9);
const NORTH = flatZone('north', 0, 9, 0);
const SOUTH = flatZone('south', 0, 9, 18);
const EDGES: MissionEdge[] = [
  { id: 'edge_in_lock', from: 'west', to: 'court', kind: 'locked', keyId: 'k1' },
  { id: 'edge_court_east_shortcut', from: 'court', to: 'east', kind: 'shortcut', opensFrom: 'court' },
  { id: 'edge_court_north_open', from: 'court', to: 'north', kind: 'open' },
  { id: 'edge_court_south_oneWay', from: 'court', to: 'south', kind: 'oneWay' },
];

/** Four connections into one Zone, each punching its port through the same perimeter. */
function courtyardContext(): GenContext {
  const ctx = createGenerationContext('r4-courtyard-openings');
  ctx.zones = [COURT, WEST, EAST, NORTH, SOUTH];
  ctx.mission = { nodes: [], edges: EDGES };
  ctx.missionStages = new Map([['court', 1], ['west', 0], ['east', 0], ['north', 0], ['south', 0]]);
  const template = createConnectionTemplates(AGENT).find((candidate) => candidate.id === 'bridge');
  if (template === undefined) throw new Error('Missing bridge template.');
  const place = (
    edge: MissionEdge,
    from: Zone,
    to: Zone,
    fromSide: 'north' | 'east' | 'south' | 'west',
    toSide: 'north' | 'east' | 'south' | 'west',
    direction: 'north' | 'east' | 'south' | 'west',
  ): void => {
    ctx.connections.set(edge.id, placeTemplate(template, {
      edge,
      from,
      to,
      fromPort: createPort(from, fromSide, 0, 1),
      toPort: createPort(to, toSide, 0, 1),
      relation: 'adjacent',
      deltaLayers: 0,
      direction,
      connectorWidth: 1,
      agent: AGENT,
      units: DEFAULT_UNITS,
      dims: ctx.dims,
      rng: createRng(`r4-courtyard-openings:${edge.id}`),
    }));
  };
  place(EDGES[0] as MissionEdge, WEST, COURT, 'east', 'west', 'east');
  place(EDGES[1] as MissionEdge, COURT, EAST, 'east', 'west', 'east');
  place(EDGES[2] as MissionEdge, COURT, NORTH, 'north', 'south', 'north');
  place(EDGES[3] as MissionEdge, COURT, SOUTH, 'south', 'north', 'south');
  return ctx;
}

describe('R4-A courtyard openings', () => {
  it('keeps every real port except the gated door column on the `to` end', () => {
    const ctx = courtyardContext();
    const world = buildCoarseWorld(ctx, {
      enclosure: new Map([[COURT.id, { kind: 'courtyard', wallHeight: 3 } as const]]),
      covered: new Set<string>(),
    });
    const node = world.nodes.get(zoneCoarseId(COURT.id));
    expect(node?.wall?.top).toBe(COURT.floorY + 3);
    const openings = (node?.wall?.openings ?? []).map((cell) => `${cell.x},${cell.z}`).sort();
    // Locked door column at the west port, and the shortcut's `to` door, are gone;
    // the shortcut's `from` port and the open / oneWay ports survive.
    expect(openings).toEqual(['10,14', '10,9', '14,10']);
    const lockedDoor = ctx.connections.get('edge_in_lock');
    expect(lockedDoor?.doorCells.some((cell) => cell.x === 9 && cell.z === 10)).toBe(true);
    const shortcutDoor = ctx.connections.get('edge_court_east_shortcut');
    expect(shortcutDoor?.doorCells.some((cell) => cell.x === 18 && cell.z === 10)).toBe(true);
    expect(shortcutDoor?.doorCells.some((cell) => cell.x === 14 && cell.z === 10)).toBe(false);
  });
});
