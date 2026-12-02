import { describe, expect, it } from 'vitest';
import type { DioramaParams } from '../src/core';
import { generateDiorama } from '../src/generation';

/**
 * RIN-417's six full-range seeds used to throw `Unable to embed` after every
 * explicit degradation. With the preflight and terminal fallback they must
 * all produce a reachable minimal-quality layout instead.
 */
const CASES: Array<{ index: number; seed: string; overrides: Partial<DioramaParams> }> = [
  { index: 0, seed: 'full-range-31d01186-0', overrides: { width: 33, depth: 31, heightLayers: 34, edgeRoughness: 0, cycleCount: 3, lockCount: 3, shortcutCount: 2, verticality: 1, tierCount: 3, heightStepLayers: 1, cliffInset: 1, connectorWidth: 1, poiCount: 2 } },
  { index: 8, seed: 'full-range-214f229f-8', overrides: { width: 26, depth: 39, heightLayers: 36, edgeRoughness: 2, cycleCount: 1, lockCount: 4, shortcutCount: 0, verticality: 2, tierCount: 5, heightStepLayers: 1, cliffInset: 0, connectorWidth: 2, poiCount: 1 } },
  { index: 34, seed: 'full-range-3aa78416-34', overrides: { width: 26, depth: 27, heightLayers: 38, edgeRoughness: 2, cycleCount: 5, lockCount: 1, shortcutCount: 3, verticality: 3, tierCount: 4, heightStepLayers: 1, cliffInset: 0, connectorWidth: 1, poiCount: 2 } },
  { index: 43, seed: 'full-range-2eec76d7-43', overrides: { width: 42, depth: 26, heightLayers: 26, edgeRoughness: 1, cycleCount: 2, lockCount: 4, shortcutCount: 0, verticality: 3, tierCount: 3, heightStepLayers: 1, cliffInset: 1, connectorWidth: 1, poiCount: 1 } },
  { index: 206, seed: 'full-range-3d8d719a-206', overrides: { width: 33, depth: 26, heightLayers: 21, edgeRoughness: 2, cycleCount: 2, lockCount: 2, shortcutCount: 0, verticality: 1, tierCount: 3, heightStepLayers: 2, cliffInset: 1, connectorWidth: 1, poiCount: 1 } },
  { index: 272, seed: 'full-range-3926120e-272', overrides: { width: 34, depth: 37, heightLayers: 21, edgeRoughness: 2, cycleCount: 2, lockCount: 2, shortcutCount: 2, verticality: 3, tierCount: 3, heightStepLayers: 1, cliffInset: 0, connectorWidth: 2, poiCount: 1 } },
];

const INVARIANT_CODES = ['unreachable', 'lock-bypass', 'one-way-trap', 'key-behind-lock'] as const;

describe('terminal fallback regression', () => {
  it.each(CASES)('seed #$index no longer throws and passes the four invariants', ({ seed, overrides }) => {
    const result = generateDiorama(seed, overrides);
    expect(result.report.reachable, JSON.stringify(result.diagnostics)).toBe(true);
    const codes = result.layout.validation.issues.map((issue) => issue.code);
    for (const code of INVARIANT_CODES) {
      expect(codes.filter((candidate) => candidate === code), code).toHaveLength(0);
    }
    const terminal = result.diagnostics.some((diagnostic) => diagnostic.code === 'embed-terminal-fallback');
    if (terminal) {
      const cycle = result.layout.validation.degradations.find((degradation) =>
        degradation.feature === 'cycle' && degradation.reason.startsWith('Terminal fallback'));
      expect(cycle?.requested, seed).toBe(result.layout.params.cycleCount);
      expect(cycle?.realized, seed).toBe(0);
    }
  }, 120_000);

  it('exercises the explicit terminal fallback on this corpus', () => {
    const terminalSeeds = CASES.filter(({ seed, overrides }) => generateDiorama(seed, overrides)
      .diagnostics.some((diagnostic) => diagnostic.code === 'embed-terminal-fallback'));
    expect(terminalSeeds.length).toBeGreaterThan(0);
  }, 300_000);
});