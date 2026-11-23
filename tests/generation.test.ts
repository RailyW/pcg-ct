import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  PARAMETER_DEFINITIONS,
  createRng,
  decodeVoxels,
  deserializeLayout,
  serializeLayout,
  type DioramaLayout,
  type DioramaParams,
  type GridPoint,
  type VoxelGrid,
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

function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

function isStandable(grid: VoxelGrid, point: GridPoint): boolean {
  if (grid.get({ x: point.x, y: point.y - 1, z: point.z }) === 'empty') return false;
  return [0, 1, 2, 3].every(
    (offset) => grid.get({ x: point.x, y: point.y + offset, z: point.z }) === 'empty',
  );
}

function hasWalkableOverlap(result: GenerationResult): boolean {
  const grid = decodeVoxels(result.layout.voxels, result.layout.dims);
  const reached = new Set(result.report.reachableCells.map(cellKey));
  return result.layout.zones.some((lower) =>
    result.layout.zones.some((upper) => {
      if (upper.floorY <= lower.floorY || upper.aabb.min.y - lower.floorY < 4) return false;
      for (let z = Math.max(lower.aabb.min.z, upper.aabb.min.z); z < Math.min(lower.aabb.max.z, upper.aabb.max.z); z += 1) {
        for (let x = Math.max(lower.aabb.min.x, upper.aabb.min.x); x < Math.min(lower.aabb.max.x, upper.aabb.max.x); x += 1) {
          const lowerCell = { x, y: lower.floorY, z };
          const upperCell = { x, y: upper.floorY, z };
          if (
            reached.has(cellKey(lowerCell)) &&
            reached.has(cellKey(upperCell)) &&
            isStandable(grid, lowerCell) &&
            isStandable(grid, upperCell)
          ) {
            return true;
          }
        }
      }
      return false;
    }),
  );
}

function expectConnectorGeometry(result: GenerationResult): void {
  const grid = decodeVoxels(result.layout.voxels, result.layout.dims);
  const reached = new Set(result.report.reachableCells.map(cellKey));
  expect(
    result.report.diagnostics.filter((diagnostic) => diagnostic.code === 'connector-endpoint'),
    `${result.layout.seed}: ${JSON.stringify(result.layout.connectors)}`,
  ).toEqual([]);
  for (const connector of result.layout.connectors) {
    if (connector.kind === 'ladder' || connector.kind === 'shaft') continue;
    for (const cell of connector.cells) {
      expect(grid.get(cell)).toBe(connector.kind);
      const surface = { x: cell.x, y: cell.y + 1, z: cell.z };
      expect(isStandable(grid, surface), `${connector.id} headroom at ${cellKey(surface)}`).toBe(true);
      expect(reached.has(cellKey(surface)), `${connector.id} unreachable at ${cellKey(surface)}`).toBe(true);
      for (const other of connector.cells) {
        if (Math.abs(cell.x - other.x) + Math.abs(cell.z - other.z) === 1) {
          expect(
            Math.abs(cell.y - other.y),
            `${connector.id} has a steep horizontal step: ${JSON.stringify(cell)} <> ${JSON.stringify(other)}; ${JSON.stringify(connector.cells)}`,
          ).toBeLessThanOrEqual(1);
        }
      }
    }
  }
}

function topologySignature(layout: DioramaLayout): string {
  const heights = layout.zones.map((zone) => `${zone.id}@${zone.floorY}`).join('|');
  const edges = layout.connectors
    .map((connector) => [connector.from, connector.to].sort().join('::'))
    .sort()
    .join('|');
  return `${heights}#${edges}`;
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
    const signatures = new Set<string>();
    const highestFloors = new Set<number>();
    const stackLowerIds = new Set<string>();

    for (let index = 0; index < 200; index += 1) {
      const start = performance.now();
      const result = generateDiorama(`default-${index}`);
      const elapsed = performance.now() - start;
      totalMs += elapsed;
      maxMs = Math.max(maxMs, elapsed);
      expect(result.report.reachable, `default-${index}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
      expect(result.layout.validation.reachable).toBe(true);
      expectConnectorGeometry(result);
      signatures.add(topologySignature(result.layout));
      highestFloors.add(Math.max(...result.layout.zones.map((zone) => zone.floorY)));
      for (const connector of result.layout.connectors) {
        if (connector.kind !== 'ladder' && connector.kind !== 'shaft') continue;
        const from = result.layout.zones.find((zone) => zone.id === connector.from);
        const to = result.layout.zones.find((zone) => zone.id === connector.to);
        if (from !== undefined && to !== undefined) stackLowerIds.add(from.floorY < to.floorY ? from.id : to.id);
      }
      if (hasWalkableOverlap(result)) stacked += 1;
      if (new Set(result.layout.zones.map((zone) => zone.floorY)).size >= 3) threeHeights += 1;
    }

    const statistics = {
      seeds: 200,
      reachable: 200,
      stacked,
      stackedPercent: stacked / 2,
      threeHeights,
      topologySignatures: signatures.size,
      highestFloorValues: [...highestFloors].sort((left, right) => left - right),
      stackLowerIds: [...stackLowerIds].sort(),
      averageMs: Number((totalMs / 200).toFixed(2)),
      maxMs: Number(maxMs.toFixed(2)),
      machine: cpus()[0]?.model ?? 'unknown',
      runtime: process.version,
    };
    console.log(`DEFAULT_SEED_STATS ${JSON.stringify(statistics)}`);
    expect(stacked).toBeGreaterThanOrEqual(180);
    expect(threeHeights).toBe(200);
    expect(signatures.size).toBeGreaterThanOrEqual(60);
    expect(highestFloors.size).toBeGreaterThanOrEqual(3);
    expect(stackLowerIds.size).toBeGreaterThan(1);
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
      expectConnectorGeometry(result);
      bridgeTotal += result.layout.connectors.filter((connector) => connector.kind === 'bridge').length;
    }
    console.log(`VARIANT_SEED_STATS ${JSON.stringify({ name, seeds: 50, reachable: 50, bridgeTotal })}`);
  }, 30000);

  it.each<{
    name: string;
    overrides: Partial<DioramaParams>;
  }>([
    {
      name: 'compact-high-steps',
      overrides: {
        width: 30,
        depth: 39,
        heightLayers: 19,
        edgeRoughness: 1,
        zoneCount: 8,
        tierCount: 4,
        heightStepLayers: 3,
        cliffInset: 1,
        bridgeCount: 2,
        connectorWidth: 1,
        poiCount: 2,
        maxRepairConnections: 2,
      },
    },
    {
      name: 'low-grid-many-tiers',
      overrides: { heightLayers: 16, heightStepLayers: 3, tierCount: 6 },
    },
  ])('keeps 300 seeds reachable without throwing for $name', ({ overrides }) => {
    const failures: string[] = [];
    for (let index = 0; index < 300; index += 1) {
      const seed = `f-${index}`;
      try {
        const result = generateDiorama(seed, overrides);
        if (!result.report.reachable) {
          failures.push(`${seed}: unreachable ${JSON.stringify(result.diagnostics)}`);
          continue;
        }
        expectConnectorGeometry(result);
      } catch (error) {
        failures.push(`${seed}: ${String(error)}`);
      }
    }
    expect({ count: failures.length, examples: failures.slice(0, 10) }).toEqual({ count: 0, examples: [] });
  }, 120000);

  it('keeps 300 deterministic full-range parameter combinations reachable', () => {
    const parameterRng = createRng('full-range-parameter-sweep');
    const seedRng = createRng('full-range-seed-sweep');
    let maxMs = 0;
    for (let index = 0; index < 300; index += 1) {
      const overrides = Object.fromEntries(
        PARAMETER_DEFINITIONS.map((definition) => {
          const steps = (definition.max - definition.min) / definition.step;
          return [definition.key, definition.min + parameterRng.int(0, steps + 1) * definition.step];
        }),
      ) as Partial<DioramaParams>;
      const seed = `full-range-${seedRng.nextUint32().toString(16).padStart(8, '0')}-${index}`;
      const start = performance.now();
      let result: GenerationResult;
      try {
        result = generateDiorama(seed, overrides);
      } catch (error) {
        throw new Error(`${seed}: ${JSON.stringify(overrides)} ${String(error)}`);
      }
      maxMs = Math.max(maxMs, performance.now() - start);
      expect(result.report.reachable, `${seed}: ${JSON.stringify(overrides)} ${JSON.stringify(result.diagnostics)}`).toBe(true);
      expectConnectorGeometry(result);
    }
    console.log(`FULL_RANGE_STATS ${JSON.stringify({ combinations: 300, reachable: 300, maxMs: Number(maxMs.toFixed(2)) })}`);
    expect(maxMs).toBeLessThan(1000);
  }, 60000);
});
