import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { deserializeLayout, serializeLayout, type DioramaParams } from '../src/core';
import { generateDiorama, type GenerationResult, type PassId } from '../src/generation';

function layoutHash(result: GenerationResult): string {
  return createHash('sha256').update(serializeLayout(result.layout)).digest('hex');
}

function passState(result: GenerationResult, passId: PassId): string {
  const pass = result.trace.find((candidate) => candidate.id === passId);
  if (pass === undefined) throw new Error(`Missing pass ${passId}.`);
  return pass.state;
}

function hasWalkableOverlap(result: GenerationResult): boolean {
  return result.layout.zones.some((lower) =>
    result.layout.zones.some((upper) => {
      if (upper.floorY <= lower.floorY || !result.report.standableZoneIds.includes(lower.id)) return false;
      const overlapX = lower.aabb.min.x < upper.aabb.max.x && upper.aabb.min.x < lower.aabb.max.x;
      const overlapZ = lower.aabb.min.z < upper.aabb.max.z && upper.aabb.min.z < lower.aabb.max.z;
      return overlapX && overlapZ && upper.aabb.min.y - lower.floorY >= 4;
    }),
  );
}

describe('deterministic generation pipeline', () => {
  it('produces byte-identical layout hashes for the same seed and parameters', () => {
    const first = generateDiorama('repeatable-garden');
    const second = generateDiorama('repeatable-garden');
    expect(layoutHash(first)).toBe(layoutHash(second));
    expect(first.trace).toEqual(second.trace);
    expect(deserializeLayout(serializeLayout(first.layout))).toEqual(first.layout);
    expect(layoutHash(generateDiorama('another-garden'))).not.toBe(layoutHash(first));
  });

  it.each<{
    overrides: Partial<DioramaParams>;
    unchanged: PassId[];
  }>([
    { overrides: { zoneCount: 9 }, unchanged: ['footprint'] },
    { overrides: { cliffInset: 1 }, unchanged: ['footprint', 'massing'] },
    { overrides: { bridgeCount: 1 }, unchanged: ['footprint', 'massing', 'solidify'] },
    { overrides: { connectorWidth: 1 }, unchanged: ['footprint', 'massing', 'solidify', 'connect'] },
    { overrides: { poiCount: 3 }, unchanged: ['footprint', 'massing', 'solidify', 'connect', 'realize'] },
    { overrides: { maxRepairConnections: 0 }, unchanged: ['footprint', 'massing', 'solidify', 'connect', 'realize', 'markers'] },
  ])('keeps earlier pass outputs unchanged for $overrides', ({ overrides, unchanged }) => {
    const baseline = generateDiorama('pass-isolation');
    const changed = generateDiorama('pass-isolation', overrides);
    for (const passId of unchanged) expect(passState(changed, passId)).toBe(passState(baseline, passId));
  });
});

describe('seed acceptance and performance', () => {
  it('keeps 200 default seeds reachable with layered spaces and at least three heights', () => {
    generateDiorama('benchmark-warmup');
    let stacked = 0;
    let threeHeights = 0;
    let totalMs = 0;
    let maxMs = 0;

    for (let index = 0; index < 200; index += 1) {
      const start = performance.now();
      const result = generateDiorama(`default-${index}`);
      const elapsed = performance.now() - start;
      totalMs += elapsed;
      maxMs = Math.max(maxMs, elapsed);
      expect(result.report.reachable, `default-${index}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
      expect(result.layout.validation.reachable).toBe(true);
      if (hasWalkableOverlap(result)) stacked += 1;
      if (new Set(result.layout.zones.map((zone) => zone.floorY)).size >= 3) threeHeights += 1;
    }

    const statistics = {
      seeds: 200,
      reachable: 200,
      stacked,
      stackedPercent: stacked / 2,
      threeHeights,
      averageMs: Number((totalMs / 200).toFixed(2)),
      maxMs: Number(maxMs.toFixed(2)),
      machine: cpus()[0]?.model ?? 'unknown',
      runtime: process.version,
    };
    console.log(`DEFAULT_SEED_STATS ${JSON.stringify(statistics)}`);
    expect(stacked).toBeGreaterThanOrEqual(180);
    expect(threeHeights).toBe(200);
    expect(maxMs).toBeLessThan(1000);
  }, 30000);

  it.each<{
    name: string;
    overrides: Partial<DioramaParams>;
  }>([
    {
      name: 'compact-single-layer-steps',
      overrides: { width: 24, depth: 24, heightLayers: 16, zoneCount: 6, tierCount: 3, heightStepLayers: 1, bridgeCount: 1, connectorWidth: 1 },
    },
    {
      name: 'wide-multi-level',
      overrides: { width: 48, depth: 28, heightLayers: 24, zoneCount: 9, tierCount: 4, heightStepLayers: 2, bridgeCount: 2 },
    },
    {
      name: 'deep-large-height-steps',
      overrides: { width: 28, depth: 48, heightLayers: 32, zoneCount: 8, tierCount: 6, heightStepLayers: 3 },
    },
    {
      name: 'low-grid-steep-terraces',
      overrides: { width: 36, depth: 26, heightLayers: 18, zoneCount: 7, tierCount: 3, heightStepLayers: 3, bridgeCount: 1 },
    },
    {
      name: 'large-garden-extra-bridges',
      overrides: { width: 40, depth: 40, heightLayers: 28, zoneCount: 9, tierCount: 4, heightStepLayers: 1, bridgeCount: 2, cliffInset: 1, poiCount: 3 },
    },
  ])('keeps 50 seeds reachable for $name', ({ name, overrides }) => {
    let bridgeTotal = 0;
    for (let index = 0; index < 50; index += 1) {
      const result = generateDiorama(`${name}-${index}`, overrides);
      expect(result.report.reachable, `${name}-${index}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
      bridgeTotal += result.layout.connectors.filter((connector) => connector.kind === 'bridge').length;
    }
    console.log(`VARIANT_SEED_STATS ${JSON.stringify({ name, seeds: 50, reachable: 50, bridgeTotal })}`);
  }, 30000);
});
