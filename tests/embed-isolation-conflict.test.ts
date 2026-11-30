import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS } from '../src/core';
import type { MissionEdge } from '../src/core';
import { coarseViolationConflict } from '../src/generation/embed';
import { CoarseWorld } from '../src/validation/coarse';

describe('E-1 exact R3-2 conflicts', () => {
  it('uses exactly the owners on a recorded violation path', () => {
    const world = new CoarseWorld(
      { x: 20, z: 20 },
      [{ id: 'lock', stage: 1 }],
      DEFAULT_AGENT_SPEC,
      DEFAULT_UNITS,
      false,
    );
    world.addNode({
      id: 'base', kind: 'base', ownerId: 'base', entrance: true,
      y: 1, minX: 0, minZ: 0, maxX: 1, maxZ: 1,
    });
    world.addNode({
      id: 'zone:a', kind: 'zone', ownerId: 'a', zoneId: 'a', zoneStage: 0,
      y: 1, minX: 1, minZ: 0, maxX: 2, maxZ: 1,
    });
    world.addNode({
      id: 'tpl:edge_ab', kind: 'walk', ownerId: 'edge_ab', edgeId: 'edge_ab', fromStage: 0, toStage: 0,
      y: 1, minX: 2, minZ: 0, maxX: 3, maxZ: 1,
    });
    world.addNode({
      id: 'zone:b', kind: 'zone', ownerId: 'b', zoneId: 'b', zoneStage: 1,
      y: 1, minX: 3, minZ: 0, maxX: 4, maxZ: 1,
    });
    world.link('base', 'zone:a', 1, 'walk', false, false);
    world.link('zone:a', 'tpl:edge_ab', 1, 'walk', false, false);
    const checkpoint = world.begin();
    world.link('tpl:edge_ab', 'zone:b', 1, 'walk', false, false);

    expect(world.allLocksIsolated()).toBe(false);
    expect(world.violationPath(0)).toEqual(['base', 'zone:a', 'tpl:edge_ab', 'zone:b']);
    const edge: MissionEdge = { id: 'edge_ab', from: 'a', to: 'b', kind: 'open' };
    const edges = new Map([[edge.id, edge]]);
    const depths = new Map([['a', 0], ['b', 1]]);
    expect([...(coarseViolationConflict(world, edges, depths, 'b') ?? [])]).toEqual(['a']);
    expect([...(coarseViolationConflict(world, edges, depths, 'other') ?? [])].sort()).toEqual(['a', 'b']);

    world.rollback(checkpoint);
    expect(world.allLocksIsolated()).toBe(true);
    expect(world.violationPath(0)).toEqual([]);
  });
});
