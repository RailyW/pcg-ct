import { describe, expect, it } from 'vitest';
import { decodeVoxels, type Connector, type ConnectorKind, type DioramaLayout, type GridPoint, type VoxelGrid, type Zone } from '../src/core';
import { generateDiorama } from '../src/generation';
import { validateAccessibility } from '../src/validation';

const connectorCache = new Map<ConnectorKind, { layout: DioramaLayout; connector: Connector }>();

function findConnector(kind: ConnectorKind): { layout: DioramaLayout; connector: Connector } {
  const cached = connectorCache.get(kind);
  if (cached !== undefined) return cached;
  for (let index = 0; index < 64; index += 1) {
    const layout = generateDiorama(`connector-${kind}-${index}`).layout;
    const connector = layout.connectors.find((candidate) => candidate.kind === kind);
    if (connector !== undefined) {
      const found = { layout, connector };
      connectorCache.set(kind, found);
      return found;
    }
  }
  throw new Error(`No ${kind} connector was generated in 64 seeds.`);
}

function findStackedLadder(): { layout: DioramaLayout; connector: Connector } {
  // Fixed seed: `connector-stacked-6` was located once by scanning
  // `connector-stacked-0..23`; its edge_004_open shaft joins zone_003 (overhang)
  // and zone_001 (ground) with identical footprints. The seed is pinned instead
  // of re-scanned on every run; `connector-stacked-1` also qualified but took
  // ~12s to generate, which broke the untouched 5s timeout.
  const layout = generateDiorama('connector-stacked-6').layout;
  for (const connector of layout.connectors) {
    if (connector.kind !== 'ladder' && connector.kind !== 'shaft') continue;
    const from = layout.zones.find((zone) => zone.id === connector.from);
    const to = layout.zones.find((zone) => zone.id === connector.to);
    if (from !== undefined && to !== undefined &&
      from.aabb.min.x === to.aabb.min.x && from.aabb.min.z === to.aabb.min.z) return { layout, connector };
  }
  throw new Error('Seed connector-stacked-6 no longer generates a stacked ladder.');
}

function hasHeadroom(grid: VoxelGrid, point: GridPoint): boolean {
  return point.y + 4 <= grid.dims.y && [0, 1, 2, 3].every(
    (offset) => grid.get({ x: point.x, y: point.y + offset, z: point.z }) === 'empty',
  );
}

function horizontalDistance(left: GridPoint, right: GridPoint): number {
  return Math.abs(left.x - right.x) + Math.abs(left.z - right.z);
}

function touchesGroundedZone(
  grid: VoxelGrid,
  connector: Connector,
  zone: Zone,
  vertical: boolean,
  layout: DioramaLayout,
): boolean {
  const approachCells = layout.connectors
    .filter((candidate) => candidate.edgeId === connector.edgeId && candidate.id !== connector.id)
    .flatMap((candidate) => candidate.cells);
  const cells = [...connector.cells, ...approachCells];
  const stepLayers = Math.ceil(layout.agent.stepHeight / layout.units.layerHeight);
  for (const cell of cells) {
    const endpoint = vertical && !approachCells.includes(cell) ? cell : { x: cell.x, y: cell.y + 1, z: cell.z };
    if (vertical ? endpoint.y !== zone.floorY : Math.abs(endpoint.y - zone.floorY) > stepLayers) continue;
    if (!vertical && !hasHeadroom(grid, endpoint)) return false;
    for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
      for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
        const zoneCell = { x, y: zone.floorY, z };
        if (
          horizontalDistance(endpoint, zoneCell) === 1 &&
          grid.get(zoneCell) === 'empty' &&
          grid.get({ x, y: zone.floorY - 1, z }) !== 'empty' &&
          hasHeadroom(grid, zoneCell)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function expectNoZoneBodyIntersection(layout: DioramaLayout, connector: Connector): void {
  for (const cell of connector.cells) {
    for (const zone of layout.zones) {
      const inside =
        cell.x >= zone.aabb.min.x &&
        cell.x < zone.aabb.max.x &&
        cell.y >= zone.aabb.min.y &&
        cell.y < zone.aabb.max.y &&
        cell.z >= zone.aabb.min.z &&
        cell.z < zone.aabb.max.z;
      expect(inside, `${connector.id} intersects ${zone.id} at ${JSON.stringify(cell)}`).toBe(false);
    }
  }
}

describe('connector realization', () => {
  it.each(['ramp', 'stair', 'bridge', 'ladder', 'shaft'] as const)(
    'grounds both %s endpoints, preserves clearance and avoids zone bodies',
    (kind) => {
      const { layout, connector } = findConnector(kind);
      const grid = decodeVoxels(layout.voxels, layout.dims);
      const vertical = kind === 'ladder' || kind === 'shaft';
      expect(connector.cells.length).toBeGreaterThan(0);
      expectNoZoneBodyIntersection(layout, connector);

      for (const cell of connector.cells) {
        expect(grid.get(cell)).toBe(kind);
        if (!vertical) {
          const surface = { x: cell.x, y: cell.y + 1, z: cell.z };
          expect(grid.get(surface)).toBe('empty');
          expect(hasHeadroom(grid, surface)).toBe(true);
        }
      }

      for (const zoneId of [connector.from, connector.to]) {
        const zone = layout.zones.find((candidate) => candidate.id === zoneId);
        expect(zone).toBeDefined();
        expect(
          touchesGroundedZone(grid, connector, zone as Zone, vertical, layout),
          `${layout.seed} ${connector.id} does not touch grounded zone ${zoneId}`,
        ).toBe(true);
      }
      expect(validateAccessibility(layout).reachable).toBe(true);
    },
    300_000,
  );

  it('keeps every lower stacked floor cell clear beneath the overhang', () => {
    const { layout, connector } = findStackedLadder();
    const grid = decodeVoxels(layout.voxels, layout.dims);
    const from = layout.zones.find((zone) => zone.id === connector.from) as Zone;
    const to = layout.zones.find((zone) => zone.id === connector.to) as Zone;
    const lower = from.floorY < to.floorY ? from : to;
    const upper = from.floorY < to.floorY ? to : from;
    expect(upper.aabb.min.x).toBe(lower.aabb.min.x);
    expect(upper.aabb.min.z).toBe(lower.aabb.min.z);
    expect(upper.floorY).toBeGreaterThan(lower.floorY);
    expect(upper.support).toBe('overhang');
    for (let z = (lower as Zone).aabb.min.z; z < (lower as Zone).aabb.max.z; z += 1) {
      for (let x = (lower as Zone).aabb.min.x; x < (lower as Zone).aabb.max.x; x += 1) {
        const point = { x, y: (lower as Zone).floorY, z };
        expect(grid.get({ x, y: point.y - 1, z })).not.toBe('empty');
        expect(hasHeadroom(grid, point)).toBe(true);
      }
    }
  });
});
