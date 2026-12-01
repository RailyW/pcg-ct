import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AGENT_SPEC,
  DEFAULT_UNITS,
  createDioramaParams,
  createRng,
  type MissionGraph,
} from '../src/core';
import { CYCLE_PATTERNS, availableTierCount, generateDiorama, planMission } from '../src/generation';
import { solveMissionStages } from '../src/validation';

describe('Layout v2 mission smoke tests', () => {
  it('registers every required Dormans cycle pattern', () => {
    expect(CYCLE_PATTERNS.map((pattern) => pattern.id)).toEqual([
      'lockKey',
      'shortcutLoop',
      'vista',
      'altRoute',
    ]);
    const plan = planMission(createRng('mission-smoke'), { cycleCount: 6, lockCount: 2, tierCount: 4 });
    expect(plan.graph.nodes.filter((node) => node.role === 'entrance')).toHaveLength(1);
    expect(plan.graph.nodes.filter((node) => node.role === 'goal')).toHaveLength(1);
    expect(plan.graph.nodes.filter((node) => node.role === 'key')).toHaveLength(2);
    expect(new Set(plan.graph.edges.map((edge) => edge.id)).size).toBe(plan.graph.edges.length);
  });

  it('lets a non-lock pattern enable a second lock when no direct lock is solvable', () => {
    const params = createDioramaParams();
    const controls = {
      cycleCount: params.cycleCount,
      lockCount: params.lockCount,
      tierCount: availableTierCount(params, DEFAULT_AGENT_SPEC, DEFAULT_UNITS),
    };
    for (const seed of ['default-6', 'default-15', 'default-16', 'default-22', 'default-26']) {
      const plan = planMission(createRng(seed), controls);
      const locked = plan.graph.edges.filter((edge) => edge.kind === 'locked');
      expect(locked).toHaveLength(2);
      expect(plan.degradations, seed).toEqual([]);
      expect(solveMissionStages(plan.graph).reachable, seed).toBe(true);
      expect(new Set(plan.graph.nodes.map((node) => node.id)).size, seed).toBe(plan.graph.nodes.length);
      expect(new Set(plan.graph.edges.map((edge) => edge.id)).size, seed).toBe(plan.graph.edges.length);
    }
  });

  it('applies no lockKey pattern when no lock is requested', () => {
    const plan = planMission(createRng('mission-no-locks'), { cycleCount: 3, lockCount: 0, tierCount: 4 });
    expect(plan.graph.edges.filter((edge) => edge.kind === 'locked')).toEqual([]);
    expect(plan.appliedPatterns).not.toContain('lockKey');
    expect(plan.diagnostics.map((diagnostic) => diagnostic.code)).not.toContain('mission-lock-budget-unmet');
    expect(plan.degradations).toEqual([]);
  });

  it('reports an explicit shortfall when the cycle budget cannot host every lock', () => {
    const plan = planMission(createRng('mission-short-budget'), { cycleCount: 1, lockCount: 2, tierCount: 4 });
    expect(plan.graph.edges.filter((edge) => edge.kind === 'locked')).toHaveLength(1);
    expect(plan.diagnostics.map((diagnostic) => diagnostic.code)).toContain('mission-lock-budget-unmet');
    expect(plan.degradations).toEqual([expect.objectContaining({ feature: 'lock', requested: 2, realized: 1 })]);
    expect(solveMissionStages(plan.graph).reachable).toBe(true);
  });

  it('does not apply a lock candidate that makes progression unsolvable', () => {
    const plan = planMission(createRng('default-6'), {
      cycleCount: 3,
      lockCount: 2,
      tierCount: 4,
      patternLimits: { vista: 0, altRoute: 0, shortcutLoop: 0 },
    });
    expect(plan.graph.edges.filter((edge) => edge.kind === 'locked')).toHaveLength(1);
    expect(plan.diagnostics.map((diagnostic) => diagnostic.code)).toContain('mission-lock-budget-unmet');
    expect(solveMissionStages(plan.graph).reachable).toBe(true);
  });

  it('applies shortcutLoop as a three-edge arc with an independent return shortcut', () => {
    const graph: MissionGraph = {
      nodes: [
        { id: 'u', role: 'hub', progress: 0, tier: 0 },
        { id: 'v', role: 'normal', progress: 1, tier: 1 },
      ],
      edges: [{ id: 'edge_000_open', from: 'u', to: 'v', kind: 'open' }],
    };
    const pattern = CYCLE_PATTERNS.find((candidate) => candidate.id === 'shortcutLoop');
    expect(pattern).toBeDefined();
    pattern?.apply(graph, graph.edges[0] as MissionGraph['edges'][number], createRng('shortcut-loop-unit'));
    expect(graph.edges.filter((edge) => edge.kind === 'open')).toHaveLength(3);
    const shortcut = graph.edges.find((edge) => edge.kind === 'shortcut');
    if (shortcut === undefined) throw new Error('shortcutLoop did not add a shortcut.');
    expect(shortcut).toMatchObject({ from: 'v', to: 'u', opensFrom: 'v' });
    expect(graph.edges.filter((edge) => edge.id !== shortcut?.id &&
      ((edge.from === shortcut.from && edge.to === shortcut.to) ||
        (edge.from === shortcut.to && edge.to === shortcut.from)))).toEqual([]);
    const goalGraph: MissionGraph = {
      nodes: [
        { id: 'u', role: 'hub', progress: 0, tier: 0 },
        { id: 'goal', role: 'goal', progress: 1, tier: 1 },
      ],
      edges: [{ id: 'goal_edge', from: 'u', to: 'goal', kind: 'open' }],
    };
    expect(pattern?.canApply(goalGraph, goalGraph.edges[0] as MissionGraph['edges'][number], { lockCount: 0 })).toBe(false);
  });

  it('generates a solvable default mission with useful structure', () => {
    const result = generateDiorama('v2-smoke');
    expect(result.report.reachable, JSON.stringify(result.diagnostics)).toBe(true);
    expect(result.layout.version).toBe(2);
    expect(result.layout.locks).toHaveLength(2);
    expect(result.layout.validation.progression.keyOrder).toHaveLength(2);
    expect(result.layout.validation.progression.metrics.cyclomaticNumber).toBeGreaterThanOrEqual(3);
    expect(result.layout.validation.progression.metrics.verticalOverlap).toBeGreaterThanOrEqual(0.2);
    expect(result.layout.validation.progression.metrics.shortcutGain).toBeGreaterThanOrEqual(2);
    expect(result.layout.validation.progression.metrics.criticalPathRatio).toBeLessThanOrEqual(0.5);
  }, 30_000);

  it.each(Array.from({ length: 10 }, (_, index) => `exp-${index}`))(
    '%s stays valid and below 2000ms with default parameters',
    (seed) => {
      const started = performance.now();
      const result = generateDiorama(seed);
      const elapsed = performance.now() - started;
      expect(result.layout.validation.issues, `${seed}: ${JSON.stringify(result.layout.validation.issues)}`).toEqual([]);
      expect(result.report.reachable, JSON.stringify(result.diagnostics)).toBe(true);
      expect(elapsed, `${seed} took ${elapsed.toFixed(1)}ms`).toBeLessThan(2000);
    },
    30_000,
  );

  it('records explicit degradation without validation issues on a cramped cycle request', () => {
    const result = generateDiorama('v2-explicit-degradation', {
      width: 24,
      depth: 24,
      cycleCount: 6,
    });
    expect(result.layout.validation.degradations.length).toBeGreaterThan(0);
    expect(result.layout.validation.issues).toEqual([]);
  }, 30_000);
});
