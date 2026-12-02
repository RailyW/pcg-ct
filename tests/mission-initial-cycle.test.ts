import { describe, expect, it } from 'vitest';
import { createRng } from '../src/core';
import { planInitialMission, planMission } from '../src/generation';
import { solveMissionStages } from '../src/validation';

/**
 * The initial entrance-to-goal cycle has to stay even: when same-column
 * connections are unavailable every mission edge can only join adjacent
 * columns, so an odd cycle is not embeddable at all (RIN-424).
 */
describe('mission initial arcs', () => {
  it('keeps the initial entrance-to-goal node count even for 100 fixed seeds', () => {
    for (let index = 0; index < 100; index += 1) {
      const seed = `initial-cycle-${index}`;
      const graph = planInitialMission(createRng(seed));
      expect(graph.nodes.length % 2, seed).toBe(0);
      // entrance, goal and two arcs of at least one node each.
      expect(graph.nodes.length, seed).toBeGreaterThanOrEqual(4);
      expect(graph.nodes[0]?.role, seed).toBe('entrance');
      expect(graph.nodes[1]?.role, seed).toBe('goal');
      expect(graph.nodes.slice(2).every((node) => node.role === 'hub' || node.role === 'normal'), seed).toBe(true);
    }
  });

  it('keeps final plans progression-solvable with unique ids for 100 fixed seeds', () => {
    for (let index = 0; index < 100; index += 1) {
      const seed = `mission-plan-${index}`;
      const plan = planMission(createRng(seed), { cycleCount: 3, lockCount: 2, tierCount: 4 });
      const nodeIds = plan.graph.nodes.map((node) => node.id);
      expect(new Set(nodeIds).size, seed).toBe(nodeIds.length);
      const edgeIds = plan.graph.edges.map((edge) => edge.id);
      expect(new Set(edgeIds).size, seed).toBe(edgeIds.length);
      expect(solveMissionStages(plan.graph).reachable, seed).toBe(true);
    }
  });
});