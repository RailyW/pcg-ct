import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  deserializeLayout,
  serializeLayout,
  type DioramaParams,
} from '../src/core';
import { generateDiorama, type GenerationResult, type PassId } from '../src/generation';

function layoutHash(result: GenerationResult): string {
  return createHash('sha256').update(serializeLayout(result.layout)).digest('hex');
}

function passState(result: GenerationResult, passId: PassId): string {
  const pass = result.trace.find((candidate) => candidate.id === passId);
  if (pass === undefined) throw new Error(`Missing pass ${passId}.`);
  return pass.state;
}

describe('deterministic Layout v2 generation pipeline', () => {
  it('produces byte-identical layouts and valid mission semantics for the same seed', () => {
    const first = generateDiorama('repeatable-garden');
    const second = generateDiorama('repeatable-garden');
    expect(first.report.reachable, JSON.stringify(first.diagnostics)).toBe(true);
    expect(layoutHash(first)).toBe(layoutHash(second));
    expect(first.trace).toEqual(second.trace);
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
    for (const passId of unchanged) expect(passState(changed, passId)).toBe(passState(baseline, passId));
  }, 120_000);
});
