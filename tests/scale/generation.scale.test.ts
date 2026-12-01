import { describe, expect, it } from 'vitest';
import {
  PARAMETER_DEFINITIONS,
  createDioramaParams,
  createRng,
  type DioramaParams,
} from '../../src/core';
import { generateDiorama } from '../../src/generation';
import { ScaleCollector } from './stats';

// Architect ruling (RIN-414 T2): the previous 30s/60s timeouts were not a
// meaningful budget: they killed the sweep long before the seeds finished.
// Every scale case now uses one 90-minute safety cap and the real performance
// budget is the P95 <= 2000ms assertion below. This is not a relaxation.
const SCALE_TIMEOUT_MS = 90 * 60 * 1000;

describe('Layout v2 seed acceptance (scale)', () => {
  it('keeps 200 default seeds solvable and meets the aggregate structure thresholds', () => {
    const collector = new ScaleCollector();
    for (let index = 0; index < 200; index += 1) {
      const seed = `default-${index}`;
      collector.record(seed, createDioramaParams(), () => generateDiorama(seed));
    }
    const report = collector.report('default');
    expect(report.failureCount, JSON.stringify(report.failures.slice(0, 5), null, 2)).toBe(0);
    expect(report.exactLockCountRatio).toBeGreaterThanOrEqual(0.9);
    expect(report.medians.cyclomaticNumber).toBeGreaterThanOrEqual(3);
    expect(report.medians.verticalOverlap).toBeGreaterThanOrEqual(0.2);
    expect(report.medians.shortcutGain).toBeGreaterThanOrEqual(2);
    expect(report.medians.criticalPathRatio).toBeLessThanOrEqual(0.5);
    expect(report.elapsed.p95).toBeLessThanOrEqual(2000);
  }, SCALE_TIMEOUT_MS);

  it('keeps 300 deterministic full-range parameter combinations solvable without exceptions', () => {
    const parameterRng = createRng('full-range-parameter-sweep');
    const seedRng = createRng('full-range-seed-sweep');
    const collector = new ScaleCollector();
    for (let index = 0; index < 300; index += 1) {
      const overrides = Object.fromEntries(
        PARAMETER_DEFINITIONS.map((definition) => {
          const steps = (definition.max - definition.min) / definition.step;
          return [definition.key, definition.min + parameterRng.int(0, steps + 1) * definition.step];
        }),
      ) as Partial<DioramaParams>;
      const seed = `full-range-${seedRng.nextUint32().toString(16).padStart(8, '0')}-${index}`;
      collector.record(seed, createDioramaParams(overrides), () => generateDiorama(seed, overrides));
    }
    const report = collector.report('full-range');
    expect(report.failureCount, JSON.stringify(report.failures.slice(0, 5), null, 2)).toBe(0);
    expect(report.elapsed.p95).toBeLessThanOrEqual(2000);
  }, SCALE_TIMEOUT_MS);
});
