import { mkdirSync, writeFileSync } from 'node:fs';
import type { DioramaParams, ValidationIssue } from '../../src/core';
import type { GenerationResult } from '../../src/generation';

export const INVARIANT_CODES = [
  'unreachable',
  'lock-bypass',
  'one-way-trap',
  'key-behind-lock',
  'ineffective-shortcut',
] as const;

type InvariantCode = (typeof INVARIANT_CODES)[number];

export interface ScaleFailure {
  seed: string;
  params: DioramaParams;
  reasons: string[];
}

export interface ScaleReport {
  name: string;
  requested: number;
  generated: number;
  solvable: number;
  failureCount: number;
  invariantViolations: Record<InvariantCode, number>;
  seedsWithDegradation: number;
  degradationByFeature: Record<string, number>;
  exactLockCountRatio: number;
  medians: {
    cyclomaticNumber: number;
    verticalOverlap: number;
    shortcutGain: number;
    criticalPathRatio: number;
    lockCountRatio: number;
  };
  elapsed: { p50: number; p95: number; max: number };
  enclosures: { none: number; courtyard: number; hall: number };
  covered: { covered: number; total: number; ratio: number };
  failures: ScaleFailure[];
  failureLines: string[];
}

interface SeedOutcome {
  seed: string;
  params: DioramaParams;
  result: GenerationResult | undefined;
  elapsedMs: number;
  error: string | undefined;
  reasons: string[];
}

function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2
    : sorted[middle] as number;
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index] as number;
}

function issueReason(issue: ValidationIssue): string {
  return `${issue.code}: ${issue.message}`;
}

/**
 * Collects every seed outcome before asserting, so a single bad seed never
 * hides the rest of the sweep. Also emits `SCALE_REPORT <name> {json}` and
 * writes the same object to `test-results/scale-<name>.json`.
 */
export class ScaleCollector {
  private readonly outcomes: SeedOutcome[] = [];

  public record(seed: string, params: DioramaParams, run: () => GenerationResult): GenerationResult | undefined {
    const started = performance.now();
    try {
      const result = run();
      const elapsedMs = performance.now() - started;
      const reasons = [
        ...result.layout.validation.issues.map(issueReason),
        ...result.diagnostics
          .filter((diagnostic) => diagnostic.code === 'embed-constructive-fallback')
          .map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`),
      ];
      this.outcomes.push({
        seed,
        params: result.layout.params,
        result,
        elapsedMs,
        error: undefined,
        reasons,
      });
      return result;
    } catch (error) {
      this.outcomes.push({
        seed,
        params,
        result: undefined,
        elapsedMs: performance.now() - started,
        error: String(error),
        reasons: [String(error)],
      });
      return undefined;
    }
  }

  /** Records an externally produced result (e.g. a preset that also builds a scene). */
  public recordResult(seed: string, result: GenerationResult, elapsedMs: number, extraReasons: string[] = []): void {
    this.outcomes.push({
      seed,
      params: result.layout.params,
      result,
      elapsedMs,
      error: undefined,
      reasons: [
        ...result.layout.validation.issues.map(issueReason),
        ...result.diagnostics
          .filter((diagnostic) => diagnostic.code === 'embed-constructive-fallback')
          .map((diagnostic) => `${diagnostic.code}: ${diagnostic.message}`),
        ...extraReasons,
      ],
    });
  }

  public report(name: string): ScaleReport {
    const generated = this.outcomes.filter((outcome) => outcome.result !== undefined);
    const solvable = generated.filter((outcome) =>
      outcome.result?.report.reachable === true && outcome.reasons.length === 0);
    const failures: ScaleFailure[] = this.outcomes
      .filter((outcome) => outcome.result === undefined ||
        outcome.reasons.length > 0 ||
        outcome.result.report.reachable !== true)
      .map((outcome) => ({
        seed: outcome.seed,
        params: outcome.params,
        reasons: outcome.reasons.length > 0
          ? outcome.reasons
          : [`unreachable: report.reachable was false (${outcome.error ?? 'no exception'})`],
      }));

    const invariantViolations = Object.fromEntries(
      INVARIANT_CODES.map((code) => [code, 0]),
    ) as Record<InvariantCode, number>;
    for (const outcome of generated) {
      for (const issue of outcome.result?.layout.validation.issues ?? []) {
        if (INVARIANT_CODES.includes(issue.code)) invariantViolations[issue.code] += 1;
      }
    }

    const degradationByFeature: Record<string, number> = {};
    let seedsWithDegradation = 0;
    for (const outcome of generated) {
      const degradations = outcome.result?.layout.validation.degradations ?? [];
      if (degradations.length > 0) seedsWithDegradation += 1;
      for (const degradation of degradations) {
        const key = `${degradation.feature}:${degradation.requested}->${degradation.realized}`;
        degradationByFeature[key] = (degradationByFeature[key] ?? 0) + 1;
      }
    }

    const exactLockCountRatio = solvable.length === 0 ? 0 : solvable.filter((outcome) =>
      outcome.result?.layout.locks.length === outcome.result?.layout.params.lockCount).length / solvable.length;
    const metrics = solvable.map((outcome) => outcome.result?.layout.validation.progression.metrics as NonNullable<GenerationResult['layout']['validation']['progression']>['metrics']);
    const lockCountRatio = solvable.map((outcome) => {
      const layout = outcome.result?.layout;
      if (layout === undefined || layout.params.lockCount === 0) return layout?.locks.length === 0 ? 1 : 0;
      return layout.locks.length / layout.params.lockCount;
    });

    const enclosures = { none: 0, courtyard: 0, hall: 0 };
    let covered = 0;
    let totalConnectors = 0;
    for (const outcome of generated) {
      for (const zone of outcome.result?.layout.zones ?? []) enclosures[zone.enclosure] += 1;
      for (const connector of outcome.result?.layout.connectors ?? []) {
        totalConnectors += 1;
        if (connector.covered) covered += 1;
      }
    }

    const elapsedValues = this.outcomes.map((outcome) => outcome.elapsedMs);
    const failureLines = failures.map((failure) =>
      `${failure.seed} ${JSON.stringify(failure.params)} | ${failure.reasons.join('; ')}`);

    const report: ScaleReport = {
      name,
      requested: this.outcomes.length,
      generated: generated.length,
      solvable: solvable.length,
      failureCount: failures.length,
      invariantViolations,
      seedsWithDegradation,
      degradationByFeature,
      exactLockCountRatio,
      medians: {
        cyclomaticNumber: median(metrics.map((metric) => metric.cyclomaticNumber)),
        verticalOverlap: median(metrics.map((metric) => metric.verticalOverlap)),
        shortcutGain: median(metrics.map((metric) => metric.shortcutGain)),
        criticalPathRatio: median(metrics.map((metric) => metric.criticalPathRatio)),
        lockCountRatio: median(lockCountRatio),
      },
      elapsed: {
        p50: percentile(elapsedValues, 0.5),
        p95: percentile(elapsedValues, 0.95),
        max: elapsedValues.length === 0 ? Number.NaN : Math.max(...elapsedValues),
      },
      enclosures,
      covered: { covered, total: totalConnectors, ratio: totalConnectors === 0 ? 0 : covered / totalConnectors },
      failures,
      failureLines,
    };

    mkdirSync('test-results', { recursive: true });
    writeFileSync(`test-results/scale-${name}.json`, JSON.stringify(report, null, 2));
    console.log(`SCALE_REPORT ${name} ${JSON.stringify(report)}`);
    return report;
  }
}
