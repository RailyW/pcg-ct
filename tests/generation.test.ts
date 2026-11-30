import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  deserializeLayout,
  serializeLayout,
  type DioramaParams,
} from '../src/core';
import { generateDiorama, type GenerationResult, type PassId, type PlanAttemptTrace } from '../src/generation';

function layoutHash(result: GenerationResult): string {
  return createHash('sha256').update(serializeLayout(result.layout)).digest('hex');
}

function passState(result: GenerationResult, passId: PassId): string {
  const pass = result.trace.passes.find((candidate) => candidate.id === passId);
  if (pass === undefined) throw new Error(`Missing pass ${passId}.`);
  return pass.state;
}

function attemptDegradationState(attempt: PlanAttemptTrace): string {
  return JSON.stringify({
    controls: attempt.controls,
    degradation: attempt.degradation,
    planDegradations: attempt.planDegradations,
  });
}

describe('deterministic Layout v2 generation pipeline', () => {
  it('produces byte-identical layouts and valid mission semantics for the same seed', () => {
    const first = generateDiorama('repeatable-garden');
    const second = generateDiorama('repeatable-garden');
    expect(first.report.reachable, JSON.stringify(first.diagnostics)).toBe(true);
    expect(layoutHash(first)).toBe(layoutHash(second));
    expect(first.trace).toEqual(second.trace);
    expect(first.trace.plan).toBe(passState(first, 'plan'));
    expect(deserializeLayout(serializeLayout(first.layout))).toEqual(first.layout);
    expect(layoutHash(generateDiorama('another-garden'))).not.toBe(layoutHash(first));
    expect(first.layout.mission.nodes.map((node) => node.id).sort()).toEqual(
      first.layout.zones.map((zone) => zone.id).sort(),
    );
  }, 120_000);

  it.each<{
    overrides: Partial<DioramaParams>;
    unchanged: PassId[];
  }>([
    { overrides: { cycleCount: 4 }, unchanged: ['footprint'] },
    { overrides: { verticality: 3 }, unchanged: ['footprint', 'plan'] },
    { overrides: { cliffInset: 1 }, unchanged: ['footprint', 'plan', 'embed', 'shortcuts'] },
    { overrides: { connectorWidth: 1 }, unchanged: ['footprint', 'plan'] },
    { overrides: { shortcutCount: 3 }, unchanged: ['footprint', 'plan', 'embed'] },
    { overrides: { poiCount: 3 }, unchanged: ['footprint', 'plan', 'embed', 'shortcuts', 'solidify', 'realize', 'enclose'] },
  ])('keeps earlier pass outputs unchanged for $overrides', ({ overrides, unchanged }) => {
    const baseline = generateDiorama('pass-isolation');
    const changed = generateDiorama('pass-isolation', overrides);
    for (const passId of unchanged) {
      if (passId === 'plan' && overrides.connectorWidth !== undefined) {
        const baselineInitial = baseline.trace.attempts[0];
        const changedInitial = changed.trace.attempts[0];
        expect(baselineInitial?.degradation).toBeUndefined();
        expect(changedInitial?.degradation).toBeUndefined();
        let comparisons = 0;
        for (const attempt of changed.trace.attempts) {
          const matching = baseline.trace.attempts.find((candidate) =>
            attemptDegradationState(candidate) === attemptDegradationState(attempt));
          if (matching === undefined) continue;
          expect(attempt.plan, `attempt ${attempt.index} at the same degradation state`).toBe(matching.plan);
          comparisons += 1;
        }
        expect(comparisons).toBeGreaterThan(0);
        expect(changedInitial?.plan).toBe(baselineInitial?.plan);
      } else {
        expect(passState(changed, passId)).toBe(passState(baseline, passId));
      }
    }
  }, 120_000);
});
