import { describe, expect, it } from 'vitest';
import {
  PARAMETER_DEFINITIONS,
  createRng,
  type DioramaLayout,
  type DioramaParams,
} from '../../src/core';
import { generateDiorama, type GenerationResult } from '../../src/generation';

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

describe('Layout v2 seed acceptance (scale)', () => {
  it('keeps 200 default seeds solvable and meets the aggregate structure thresholds', () => {
    const firstSeed = 0;
    const lastSeed = 200;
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
  }, 30_000);

  it('keeps 300 deterministic full-range parameter combinations solvable without exceptions', () => {
    const parameterRng = createRng('full-range-parameter-sweep');
    const seedRng = createRng('full-range-seed-sweep');
    const failures: unknown[] = [];

    for (let index = 0; index < 300; index += 1) {
      const overrides = Object.fromEntries(
        PARAMETER_DEFINITIONS.map((definition) => {
          const steps = (definition.max - definition.min) / definition.step;
          return [definition.key, definition.min + parameterRng.int(0, steps + 1) * definition.step];
        }),
      ) as Partial<DioramaParams>;
      const seed = `full-range-${seedRng.nextUint32().toString(16).padStart(8, '0')}-${index}`;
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

    console.log(`LAYOUT_V2_FULL_RANGE_STATS ${JSON.stringify({ combinations: 300, failures: failures.length })}`);
    expect(failures.length, JSON.stringify(failures.slice(0, 5), null, 2)).toBe(0);
  }, 60_000);
});