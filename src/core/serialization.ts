import type {
  Connector,
  DioramaLayout,
  GridDimensions,
  GridPoint,
  Marker,
  SerializedVoxels,
  VoxelKind,
  Zone,
} from './layout';
import {
  CONNECTOR_KINDS,
  DIRECTIONS,
  LAYOUT_VERSION,
  MARKER_KINDS,
  VOXEL_KINDS,
  ZONE_SUPPORTS,
} from './layout';
import { validateDioramaParams } from './params';
import { VoxelGrid, validateVoxelDimensions } from './voxel-grid';

export class LayoutValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'LayoutValidationError';
  }
}

function fail(path: string, detail: string): never {
  throw new LayoutValidationError(`${path}: ${detail}`);
}

function readRecord(
  value: unknown,
  path: string,
  allowedFields: readonly string[],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(path, 'expected an object');
  }
  const source = value as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!allowedFields.includes(key)) {
      fail(path, `unknown field ${JSON.stringify(key)}; allowed fields: ${allowedFields.join(', ')}`);
    }
  }
  return source;
}

function readArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) {
    fail(path, 'expected an array');
  }
  return value;
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(path, 'expected a non-empty string');
  }
  return value;
}

function readBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    fail(path, 'expected a boolean');
  }
  return value;
}

function readNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, `expected a finite number; received ${String(value)}`);
  }
  return value;
}

function readInteger(value: unknown, path: string): number {
  if (!Number.isSafeInteger(value)) {
    fail(path, `expected a safe integer; received ${String(value)}`);
  }
  return value as number;
}

function readEnum<T extends readonly string[]>(
  value: unknown,
  allowed: T,
  path: string,
  label: string,
): T[number] {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    fail(path, `unknown ${label} ${JSON.stringify(value)}; expected one of ${allowed.join(', ')}`);
  }
  return value as T[number];
}

function readDimensions(value: unknown): GridDimensions {
  const source = readRecord(value, 'layout.dims', ['x', 'y', 'z']);
  const dims = {
    x: readInteger(source.x, 'layout.dims.x'),
    y: readInteger(source.y, 'layout.dims.y'),
    z: readInteger(source.z, 'layout.dims.z'),
  };
  for (const [axis, size] of Object.entries(dims)) {
    if (size <= 0) fail(`layout.dims.${axis}`, 'must be greater than zero');
  }
  const cellCount = dims.x * dims.y * dims.z;
  if (!Number.isSafeInteger(cellCount)) {
    fail('layout.dims', 'cell count exceeds the safe integer range');
  }
  return dims;
}

function readPoint(value: unknown, path: string): GridPoint {
  const source = readRecord(value, path, ['x', 'y', 'z']);
  return {
    x: readInteger(source.x, `${path}.x`),
    y: readInteger(source.y, `${path}.y`),
    z: readInteger(source.z, `${path}.z`),
  };
}

function assertPointInside(point: GridPoint, dims: GridDimensions, path: string): void {
  for (const axis of ['x', 'y', 'z'] as const) {
    if (point[axis] < 0 || point[axis] > dims[axis]) {
      fail(`${path}.${axis}`, `coordinate ${point[axis]} is outside [0, ${dims[axis]}]`);
    }
  }
}

function assertCellInside(point: GridPoint, dims: GridDimensions, path: string): void {
  for (const axis of ['x', 'y', 'z'] as const) {
    if (point[axis] < 0 || point[axis] >= dims[axis]) {
      fail(`${path}.${axis}`, `cell coordinate ${point[axis]} is outside [0, ${dims[axis]})`);
    }
  }
}

export function encodeVoxels(grid: VoxelGrid): SerializedVoxels {
  const palette: VoxelKind[] = [];
  const paletteIndices = new Map<VoxelKind, number>();
  const runs: string[] = [];
  let previousIndex = -1;
  let runLength = 0;

  const flush = (): void => {
    if (runLength > 0) runs.push(`${previousIndex}*${runLength}`);
  };

  for (let z = 0; z < grid.dims.z; z += 1) {
    for (let y = 0; y < grid.dims.y; y += 1) {
      for (let x = 0; x < grid.dims.x; x += 1) {
        const kind = grid.get({ x, y, z });
        let paletteIndex = paletteIndices.get(kind);
        if (paletteIndex === undefined) {
          paletteIndex = palette.length;
          palette.push(kind);
          paletteIndices.set(kind, paletteIndex);
        }
        if (paletteIndex === previousIndex) {
          runLength += 1;
        } else {
          flush();
          previousIndex = paletteIndex;
          runLength = 1;
        }
      }
    }
  }
  flush();

  return { encoding: 'rle', kinds: palette, data: runs.join(',') };
}

export function decodeVoxels(value: unknown, dims: GridDimensions): VoxelGrid {
  const expectedLength = validateVoxelDimensions(dims);
  const source = readRecord(value, 'layout.voxels', ['encoding', 'kinds', 'data']);
  if (source.encoding !== 'rle') {
    fail('layout.voxels.encoding', `unknown encoding ${JSON.stringify(source.encoding)}; expected rle`);
  }

  const paletteValues = readArray(source.kinds, 'layout.voxels.kinds');
  if (paletteValues.length === 0) fail('layout.voxels.kinds', 'palette must not be empty');
  const palette = paletteValues.map((kind, index) =>
    readEnum(kind, VOXEL_KINDS, `layout.voxels.kinds[${index}]`, 'voxel kind'),
  );
  if (new Set(palette).size !== palette.length) {
    fail('layout.voxels.kinds', 'palette entries must be unique');
  }

  const data = readString(source.data, 'layout.voxels.data');
  const cells = new Uint8Array(expectedLength);
  let offset = 0;

  for (const [runIndex, run] of data.split(',').entries()) {
    const match = /^(\d+)\*([1-9]\d*)$/.exec(run);
    if (match === null) {
      fail(`layout.voxels.data run ${runIndex}`, `invalid RLE run ${JSON.stringify(run)}; expected index*count`);
    }
    const paletteIndex = Number(match[1]);
    const count = Number(match[2]);
    if (!Number.isSafeInteger(paletteIndex) || paletteIndex >= palette.length) {
      fail(`layout.voxels.data run ${runIndex}`, `palette index ${match[1]} is out of range`);
    }
    if (!Number.isSafeInteger(count) || offset + count > expectedLength) {
      fail(
        'layout.voxels.data',
        `decoded length exceeds ${expectedLength} cells at run ${runIndex}`,
      );
    }
    const kind = palette[paletteIndex] as VoxelKind;
    const kindIndex = VOXEL_KINDS.indexOf(kind);
    cells.fill(kindIndex, offset, offset + count);
    offset += count;
  }

  if (offset !== expectedLength) {
    fail('layout.voxels.data', `decoded length ${offset} does not match grid size ${expectedLength}`);
  }
  return new VoxelGrid(dims, cells);
}

export function validateLayout(input: unknown): DioramaLayout {
  const source = readRecord(input, 'layout', [
    'version',
    'seed',
    'params',
    'units',
    'dims',
    'voxels',
    'zones',
    'connectors',
    'markers',
    'agent',
    'validation',
  ]);
  if (source.version !== LAYOUT_VERSION) {
    fail('layout.version', `unsupported version ${JSON.stringify(source.version)}; expected ${LAYOUT_VERSION}`);
  }
  const seed = readString(source.seed, 'layout.seed');
  const params = validateDioramaParams(source.params);
  const dims = readDimensions(source.dims);
  if (dims.x !== params.width || dims.z !== params.depth || dims.y !== params.heightLayers) {
    fail('layout.dims', 'dimensions must match width, depth and heightLayers in layout.params');
  }

  const units = readRecord(source.units, 'layout.units', ['cellSize', 'layerHeight', 'up']);
  if (units.cellSize !== 1 || units.layerHeight !== 0.5 || units.up !== 'Y') {
    fail('layout.units', 'expected cellSize=1, layerHeight=0.5 and up=Y');
  }
  const voxels = encodeVoxels(decodeVoxels(source.voxels, dims));

  const elementIds = new Set<string>();
  const zoneIds = new Set<string>();
  const zones = readArray(source.zones, 'layout.zones').map((value, index): Zone => {
    const path = `layout.zones[${index}]`;
    const zone = readRecord(value, path, ['id', 'tier', 'aabb', 'floorY', 'support']);
    const id = readString(zone.id, `${path}.id`);
    if (elementIds.has(id)) fail(`${path}.id`, `duplicate element id ${id}`);
    elementIds.add(id);
    zoneIds.add(id);
    const tier = readInteger(zone.tier, `${path}.tier`);
    if (tier < 0) fail(`${path}.tier`, 'must not be negative');
    const support = readEnum(zone.support, ZONE_SUPPORTS, `${path}.support`, 'zone support');

    const aabbValue = readRecord(zone.aabb, `${path}.aabb`, ['min', 'max']);
    const min = readPoint(aabbValue.min, `${path}.aabb.min`);
    const max = readPoint(aabbValue.max, `${path}.aabb.max`);
    assertPointInside(min, dims, `${path}.aabb.min`);
    assertPointInside(max, dims, `${path}.aabb.max`);
    for (const axis of ['x', 'y', 'z'] as const) {
      if (min[axis] >= max[axis]) {
        fail(`${path}.aabb`, `${axis} minimum must be smaller than maximum`);
      }
    }
    const floorY = readInteger(zone.floorY, `${path}.floorY`);
    if (floorY <= 0 || floorY > dims.y || floorY !== max.y) {
      fail(`${path}.floorY`, 'must be positive, inside the grid and equal to aabb.max.y');
    }
    return { id, tier, aabb: { min, max }, floorY, support };
  });

  const connectors = readArray(source.connectors, 'layout.connectors').map((value, index): Connector => {
    const path = `layout.connectors[${index}]`;
    const connector = readRecord(value, path, ['id', 'kind', 'from', 'to', 'cells', 'dir']);
    const id = readString(connector.id, `${path}.id`);
    if (elementIds.has(id)) fail(`${path}.id`, `duplicate element id ${id}`);
    elementIds.add(id);
    const kind = readEnum(connector.kind, CONNECTOR_KINDS, `${path}.kind`, 'connector kind');
    const dir = readEnum(connector.dir, DIRECTIONS, `${path}.dir`, 'direction');
    const from = readString(connector.from, `${path}.from`);
    const to = readString(connector.to, `${path}.to`);
    if (!zoneIds.has(from)) fail(`${path}.from`, `unknown zone ${from}`);
    if (!zoneIds.has(to)) fail(`${path}.to`, `unknown zone ${to}`);
    const cellValues = readArray(connector.cells, `${path}.cells`);
    if (cellValues.length === 0) fail(`${path}.cells`, 'must contain at least one cell');
    const cells = cellValues.map((cell, cellIndex) => {
      const point = readPoint(cell, `${path}.cells[${cellIndex}]`);
      assertCellInside(point, dims, `${path}.cells[${cellIndex}]`);
      return point;
    });
    return { id, kind, from, to, cells, dir };
  });

  const markers = readArray(source.markers, 'layout.markers').map((value, index): Marker => {
    const path = `layout.markers[${index}]`;
    const marker = readRecord(value, path, ['id', 'kind', 'position']);
    const id = readString(marker.id, `${path}.id`);
    if (elementIds.has(id)) fail(`${path}.id`, `duplicate element id ${id}`);
    elementIds.add(id);
    const kind = readEnum(marker.kind, MARKER_KINDS, `${path}.kind`, 'marker kind');
    const position = readPoint(marker.position, `${path}.position`);
    assertCellInside(position, dims, `${path}.position`);
    return { id, kind, position };
  });

  const agent = readRecord(source.agent, 'layout.agent', ['height', 'radius', 'stepHeight']);
  const height = readNumber(agent.height, 'layout.agent.height');
  const radius = readNumber(agent.radius, 'layout.agent.radius');
  const stepHeight = readNumber(agent.stepHeight, 'layout.agent.stepHeight');
  if (height <= 0 || radius <= 0 || stepHeight <= 0 || stepHeight > height) {
    fail('layout.agent', 'height, radius and stepHeight must be positive; stepHeight must not exceed height');
  }

  const validation = readRecord(source.validation, 'layout.validation', ['reachable', 'deadZones']);
  const reachable = readBoolean(validation.reachable, 'layout.validation.reachable');
  const deadZones = readArray(validation.deadZones, 'layout.validation.deadZones').map((zone, index) => {
    const id = readString(zone, `layout.validation.deadZones[${index}]`);
    if (!zoneIds.has(id)) fail(`layout.validation.deadZones[${index}]`, `unknown zone ${id}`);
    return id;
  });

  return {
    version: LAYOUT_VERSION,
    seed,
    params,
    units: { cellSize: 1, layerHeight: 0.5, up: 'Y' },
    dims,
    voxels,
    zones,
    connectors,
    markers,
    agent: { height, radius, stepHeight },
    validation: { reachable, deadZones },
  };
}

export function serializeLayout(layout: DioramaLayout): string {
  return JSON.stringify(validateLayout(layout));
}

export function deserializeLayout(json: string): DioramaLayout {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new LayoutValidationError(`layout: invalid JSON: ${detail}`);
  }
  return validateLayout(parsed);
}
