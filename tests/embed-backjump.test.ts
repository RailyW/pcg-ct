import { describe, expect, it } from 'vitest';
import type { MissionGraph } from '../src/core';
import {
  createGenerationContext,
  embedMission,
  footprintPass,
  type EmbedSearchReport,
} from '../src/generation';

interface Fixture {
  name: string;
  seed: string;
  graph: MissionGraph;
  solved: boolean;
  /** Necessary-check verdict that stops the graph before any search. */
  preflight?: 'capacity' | 'odd-cycle';
}

const FIXTURES: Fixture[] = [
  {
    name: 'open chain',
    seed: 'cbj-open-chain',
    solved: true,
    graph: {
      nodes: [
        { id: 'a', role: 'entrance', progress: 0, tier: 0 },
        { id: 'b', role: 'normal', progress: 1, tier: 1 },
        { id: 'c', role: 'goal', progress: 2, tier: 2 },
      ],
      edges: [
        { id: 'ab', from: 'a', to: 'b', kind: 'open' },
        { id: 'bc', from: 'b', to: 'c', kind: 'open' },
      ],
    },
  },
  {
    name: 'open diamond',
    seed: 'cbj-open-diamond',
    solved: true,
    graph: {
      nodes: [
        { id: 'a', role: 'entrance', progress: 0, tier: 0 },
        { id: 'b', role: 'normal', progress: 1, tier: 1 },
        { id: 'c', role: 'normal', progress: 1, tier: 1 },
        { id: 'd', role: 'goal', progress: 2, tier: 2 },
      ],
      edges: [
        { id: 'ab', from: 'a', to: 'b', kind: 'open' },
        { id: 'ac', from: 'a', to: 'c', kind: 'open' },
        { id: 'bd', from: 'b', to: 'd', kind: 'open' },
        { id: 'cd', from: 'c', to: 'd', kind: 'open' },
      ],
    },
  },
  {
    name: 'two-branch odd cycle',
    seed: 'cbj-fixture-37',
    solved: false,
    preflight: 'odd-cycle',
    graph: {
      nodes: [
        { id: 'zone_000', role: 'entrance', progress: 0, tier: 0 },
        { id: 'zone_001', role: 'goal', progress: 2, tier: 2 },
        { id: 'zone_002', role: 'hub', progress: 3, tier: 2 },
        { id: 'zone_003', role: 'normal', progress: 3, tier: 2 },
        { id: 'zone_004', role: 'hub', progress: 1, tier: 1 },
        { id: 'zone_005', role: 'hub', progress: 1, tier: 1 },
        { id: 'zone_006', role: 'normal', progress: 2, tier: 2 },
      ],
      edges: [
        { id: 'edge_002_open', from: 'zone_002', to: 'zone_003', kind: 'open' },
        { id: 'edge_003_open', from: 'zone_003', to: 'zone_001', kind: 'open' },
        { id: 'edge_004_open', from: 'zone_000', to: 'zone_004', kind: 'open' },
        { id: 'edge_005_open', from: 'zone_004', to: 'zone_001', kind: 'open' },
        { id: 'edge_006_open', from: 'zone_000', to: 'zone_005', kind: 'open' },
        { id: 'edge_007_open', from: 'zone_005', to: 'zone_006', kind: 'open' },
        { id: 'edge_008_open', from: 'zone_006', to: 'zone_002', kind: 'open' },
        { id: 'edge_009_shortcut', from: 'zone_002', to: 'zone_000', kind: 'shortcut', opensFrom: 'zone_002' },
      ],
    },
  },
  {
    name: 'hub-and-normal odd cycle',
    seed: 'cbj-fixture-47',
    solved: false,
    preflight: 'odd-cycle',
    graph: {
      nodes: [
        { id: 'zone_000', role: 'entrance', progress: 0, tier: 0 },
        { id: 'zone_001', role: 'goal', progress: 3, tier: 2 },
        { id: 'zone_002', role: 'hub', progress: 3, tier: 2 },
        { id: 'zone_003', role: 'hub', progress: 1, tier: 1 },
        { id: 'zone_004', role: 'normal', progress: 2, tier: 2 },
        { id: 'zone_005', role: 'hub', progress: 1, tier: 1 },
        { id: 'zone_006', role: 'normal', progress: 2, tier: 2 },
      ],
      edges: [
        { id: 'edge_002_open', from: 'zone_002', to: 'zone_001', kind: 'open' },
        { id: 'edge_003_open', from: 'zone_000', to: 'zone_003', kind: 'open' },
        { id: 'edge_004_open', from: 'zone_003', to: 'zone_004', kind: 'open' },
        { id: 'edge_005_open', from: 'zone_004', to: 'zone_001', kind: 'open' },
        { id: 'edge_006_open', from: 'zone_000', to: 'zone_005', kind: 'open' },
        { id: 'edge_007_open', from: 'zone_005', to: 'zone_006', kind: 'open' },
        { id: 'edge_008_open', from: 'zone_006', to: 'zone_002', kind: 'open' },
        { id: 'edge_009_shortcut', from: 'zone_002', to: 'zone_000', kind: 'shortcut', opensFrom: 'zone_002' },
      ],
    },
  },
];

function run(fixture: Fixture, backjump: boolean) {
  let report: EmbedSearchReport | undefined;
  const ctx = createGenerationContext(fixture.seed, { lockCount: 0, cycleCount: 1, tierCount: 3 }, {
    onEmbedSearch(value) { report = value; },
  });
  footprintPass.run(ctx);
  ctx.mission = structuredClone(fixture.graph);
  ctx.missionStages = new Map(ctx.mission.nodes.map((node) => [node.id, 0]));
  const solved = embedMission(ctx, ctx.rng, backjump);
  return {
    solved,
    visits: ctx.embedVisits,
    report,
    solution: solved ? {
      zones: ctx.zones.map((zone) => [zone.id, zone.tier, zone.aabb]).sort(([left], [right]) => String(left).localeCompare(String(right))),
      connections: [...ctx.connections.values()].map((connection) => ({
        edgeId: connection.placement.edge.id,
        templateId: connection.template.id,
        fromPort: connection.placement.fromPort,
        toPort: connection.placement.toPort,
        cells: connection.cellCodeList,
      })).sort((left, right) => left.edgeId.localeCompare(right.edgeId)),
    } : undefined,
  };
}

describe('embed conflict-directed backjumping (B-4b)', () => {
  it.each(FIXTURES)('preserves the result and never adds visits: $name', (fixture) => {
    const chronological = run(fixture, false);
    const backjumping = run(fixture, true);
    expect(chronological.solved).toBe(fixture.solved);
    expect(backjumping.solved).toBe(fixture.solved);
    expect(backjumping.solution).toEqual(chronological.solution);
    expect(backjumping.visits).toBeLessThanOrEqual(chronological.visits);
    if (fixture.preflight !== undefined) {
      // RIN-424: an odd mission cycle is infeasible before search when only
      // adjacent-column templates exist, so both modes stop at zero visits.
      expect(chronological.visits).toBe(0);
      expect(backjumping.visits).toBe(0);
      expect(chronological.report?.preflightRejection).toBe(fixture.preflight);
      expect(backjumping.report?.preflightRejection).toBe(fixture.preflight);
      return;
    }
    if (!fixture.solved) {
      expect(backjumping.visits).toBeLessThan(chronological.visits);
      expect(backjumping.report?.backjumps).toBeGreaterThan(0);
    }
  }, 30_000);
});
