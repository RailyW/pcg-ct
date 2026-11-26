import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PARAMETER_DEFINITIONS,
  createRng,
  deserializeLayout,
  serializeLayout,
  type DioramaLayout,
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

function topologySignature(layout: DioramaLayout): string {
  const heights = layout.zones.map((zone) => `${zone.id}@${zone.floorY}`).join('|');
  const edges = layout.mission.edges
    .map((edge) => `${edge.from}->${edge.to}:${edge.kind}`)
    .sort()
    .join('|');
  return `${heights}#${edges}`;
}

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return Number.NaN;
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
    : sorted[middle] as number;
}

function invariantFailures(result: GenerationResult): string[] {
  const failures = result.report.diagnostics
    .filter((diagnostic) => diagnostic.severity === 'error')
    .map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`);
  if (result.diagnostics.some((diagnostic) => diagnostic.code === 'embed-constructive-fallback')) {
    failures.push('embed-constructive-fallback: hard mission constraints were not embedded');
  }
  return failures;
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
    { overrides: { cliffInset: 1 }, unchanged: ['footprint', 'plan', 'embed'] },
    { overrides: { connectorWidth: 1 }, unchanged: ['footprint', 'plan', 'embed', 'solidify'] },
    { overrides: { shortcutCount: 3 }, unchanged: ['footprint', 'plan', 'embed', 'solidify', 'realize'] },
    { overrides: { poiCount: 3 }, unchanged: ['footprint', 'plan', 'embed', 'solidify', 'realize', 'shortcuts', 'seal'] },
    { overrides: { maxRepairConnections: 0 }, unchanged: ['footprint', 'plan', 'embed', 'solidify', 'realize', 'shortcuts', 'seal', 'markers'] },
  ])('keeps earlier pass outputs unchanged for $overrides', ({ overrides, unchanged }) => {
    const baseline = generateDiorama('pass-isolation');
    const changed = generateDiorama('pass-isolation', overrides);
    for (const passId of unchanged) expect(passState(changed, passId)).toBe(passState(baseline, passId));
  }, 120_000);
});

describe('Layout v2 seed acceptance', () => {
  it('keeps 200 default seeds solvable and meets the aggregate structure thresholds', () => {
    const firstSeed = Number(process.env.PCG_DEFAULT_START ?? 0);
    const lastSeed = Number(process.env.PCG_DEFAULT_END ?? 200);
    const failures: unknown[] = [];
    const successful: GenerationResult[] = [];
    const signatures = new Set<string>();

    for (let index = firstSeed; index < lastSeed; index += 1) {
      const seed = `default-${index}`;
      try {
        const result = generateDiorama(seed);
        const errors = invariantFailures(result);
        if (!result.report.reachable || errors.length > 0) {
          failures.push({ seed, errors, reachable: result.report.reachable });
          continue;
        }
        successful.push(result);
        signatures.add(topologySignature(result.layout));
      } catch (error) {
        failures.push({ seed, error: String(error) });
      }
    }

    const metrics = successful.map((result) => result.layout.validation.progression.metrics);
    const statistics = {
      requested: lastSeed - firstSeed,
      solvable: successful.length,
      exactLockCountRatio: successful.length === 0 ? 0 : successful.filter((result) =>
        result.layout.locks.length === result.layout.params.lockCount).length / successful.length,
      medianCyclomaticNumber: median(metrics.map((metric) => metric.cyclomaticNumber)),
      medianVerticalOverlap: median(metrics.map((metric) => metric.verticalOverlap)),
      medianShortcutGain: median(metrics.map((metric) => metric.shortcutGain)),
      medianCriticalPathRatio: median(metrics.map((metric) => metric.criticalPathRatio)),
      topologySignatures: signatures.size,
    };
    console.log(`LAYOUT_V2_DEFAULT_STATS ${JSON.stringify(statistics)}`);
    expect(failures.length, JSON.stringify(failures.slice(0, 5), null, 2)).toBe(0);
    expect(statistics.exactLockCountRatio).toBeGreaterThanOrEqual(0.9);
    expect(statistics.medianCyclomaticNumber).toBeGreaterThanOrEqual(3);
    expect(statistics.medianVerticalOverlap).toBeGreaterThanOrEqual(0.2);
    expect(statistics.medianShortcutGain).toBeGreaterThanOrEqual(2);
    expect(statistics.medianCriticalPathRatio).toBeLessThanOrEqual(0.5);
  }, 1_800_000);

  it('keeps 300 deterministic full-range parameter combinations solvable without exceptions', () => {
    const parameterRng = createRng('full-range-parameter-sweep');
    const seedRng = createRng('full-range-seed-sweep');
    const firstCombination = Number(process.env.PCG_RANDOM_START ?? 0);
    const lastCombination = Number(process.env.PCG_RANDOM_END ?? 300);
    const failures: unknown[] = [];

    for (let index = 0; index < lastCombination; index += 1) {
      const overrides = Object.fromEntries(
        PARAMETER_DEFINITIONS.map((definition) => {
          const steps = (definition.max - definition.min) / definition.step;
          return [definition.key, definition.min + parameterRng.int(0, steps + 1) * definition.step];
        }),
      ) as Partial<DioramaParams>;
      const seed = `full-range-${seedRng.nextUint32().toString(16).padStart(8, '0')}-${index}`;
      if (index < firstCombination) continue;
      try {
        const result = generateDiorama(seed, overrides);
        const errors = invariantFailures(result);
        if (!result.report.reachable || errors.length > 0) {
          failures.push({ seed, overrides, errors, reachable: result.report.reachable });
        }
      } catch (error) {
        failures.push({ seed, overrides, error: String(error) });
      }
    }

    console.log(`LAYOUT_V2_FULL_RANGE_STATS ${JSON.stringify({ combinations: lastCombination - firstCombination, failures: failures.length })}`);
    expect(failures.length, JSON.stringify(failures.slice(0, 5), null, 2)).toBe(0);
  }, 3_600_000);
});
