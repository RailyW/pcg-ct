import { describe, expect, it } from 'vitest';
import type { DioramaParams, MissionGraph } from '../src/core';
import {
  createGenerationContext,
  embedMission,
  footprintPass,
  type EmbedSearchReport,
} from '../src/generation';

/**
 * RIN-424: two necessary preflight checks must reject mission graphs that no
 * search order could embed, before any search node is expanded.
 */

const ODD_CYCLE: MissionGraph = {
  nodes: [
    { id: 'zone_000', role: 'entrance', progress: 0, tier: 0 },
    { id: 'zone_001', role: 'normal', progress: 1, tier: 1 },
    { id: 'zone_002', role: 'goal', progress: 2, tier: 2 },
  ],
  edges: [
    { id: 'edge_001_open', from: 'zone_000', to: 'zone_001', kind: 'open' },
    { id: 'edge_002_open', from: 'zone_001', to: 'zone_002', kind: 'open' },
    { id: 'edge_003_open', from: 'zone_002', to: 'zone_000', kind: 'open' },
  ],
};

const SIMPLE_CHAIN: MissionGraph = {
  nodes: [
    { id: 'zone_000', role: 'entrance', progress: 0, tier: 0 },
    { id: 'zone_001', role: 'normal', progress: 1, tier: 1 },
    { id: 'zone_002', role: 'goal', progress: 2, tier: 2 },
  ],
  edges: [
    { id: 'edge_001_open', from: 'zone_000', to: 'zone_001', kind: 'open' },
    { id: 'edge_002_open', from: 'zone_001', to: 'zone_002', kind: 'open' },
  ],
};

// (tierCount - 1) * heightStepLayers < stackGapLayers(5) disables every
// same-column template, leaving only adjacent-column connections.
const NO_SAME_COLUMN: Partial<DioramaParams> = { cycleCount: 1, lockCount: 0, tierCount: 3, heightStepLayers: 2 };
const SAME_COLUMN: Partial<DioramaParams> = { cycleCount: 1, lockCount: 0, tierCount: 4, heightStepLayers: 2 };

function run(graph: MissionGraph, overrides: Partial<DioramaParams>) {
  let report: EmbedSearchReport | undefined;
  const ctx = createGenerationContext('embed-preflight', overrides, {
    onEmbedSearch(value) { report = value; },
  });
  footprintPass.run(ctx);
  ctx.mission = structuredClone(graph);
  ctx.missionStages = new Map(ctx.mission.nodes.map((node) => [node.id, 0]));
  const solved = embedMission(ctx, ctx.rng);
  return { solved, visits: ctx.embedVisits, report };
}

describe('embed preflight', () => {
  it('rejects an odd mission cycle when same-column connections are unavailable', () => {
    const result = run(ODD_CYCLE, NO_SAME_COLUMN);
    expect(result.solved).toBe(false);
    expect(result.visits).toBe(0);
    expect(result.report?.preflightRejection).toBe('odd-cycle');
  });

  it('does not apply the odd-cycle preflight when same-column connections are available', () => {
    const result = run(ODD_CYCLE, SAME_COLUMN);
    expect(result.report?.preflightRejection).toBeUndefined();
    expect(result.visits).toBeGreaterThan(0);
  });

  it('rejects missions whose node count exceeds the same-column stacking capacity', () => {
    const nodes = Array.from({ length: 60 }, (_, index) => ({
      id: `zone_${String(index).padStart(3, '0')}`,
      role: index === 0 ? 'entrance' as const : index === 59 ? 'goal' as const : 'normal' as const,
      progress: index,
      tier: 0,
    }));
    const edges = nodes.slice(1).map((node, index) => ({
      id: `edge_${String(index + 1).padStart(3, '0')}_open`,
      from: nodes[index]?.id as string,
      to: node.id,
      kind: 'open' as const,
    }));
    const result = run({ nodes, edges }, NO_SAME_COLUMN);
    expect(result.solved).toBe(false);
    expect(result.visits).toBe(0);
    expect(result.report?.preflightRejection).toBe('capacity');
  });

  it('still runs the original search for a mission that passes every preflight check', () => {
    const result = run(SIMPLE_CHAIN, SAME_COLUMN);
    expect(result.report?.preflightRejection).toBeUndefined();
    expect(result.visits).toBeGreaterThan(0);
    expect(result.solved).toBe(true);
  });
});