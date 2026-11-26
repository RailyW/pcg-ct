import { describe, expect, it } from 'vitest';
import { createRng } from '../src/core';
import { CYCLE_PATTERNS, generateDiorama, planMission } from '../src/generation';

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
});
