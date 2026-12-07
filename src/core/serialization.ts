import type {
  AgentSpec,
  Connector,
  DioramaLayout,
  GridDimensions,
  GridPoint,
  LayoutLock,
  Marker,
  ProgressionReport,
  SerializedVoxels,
  VoxelKind,
  Zone,
} from './layout';
import {
  CONNECTOR_KINDS,
  CONNECTOR_TRAVERSALS,
  DIRECTIONS,
  LAYOUT_VERSION,
  MARKER_KINDS,
  VOXEL_KINDS,
  ZONE_ENCLOSURES,
  ZONE_SUPPORTS,
} from './layout';
import { MISSION_EDGE_KINDS, MISSION_NODE_ROLES } from './mission';
import type { MissionEdge, MissionGraph, MissionNode } from './mission';
import { validateDioramaParams } from './params';
import { VOXEL_KIND_INDEX, VoxelGrid, validateVoxelDimensions } from './voxel-grid';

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
  const paletteByKind = new Int8Array(VOXEL_KINDS.length);
  paletteByKind.fill(-1);
  const runs: string[] = [];
  const cells = grid.rawCells();
  const total = cells.length;
  let previousIndex = -1;
  let runLength = 0;

  for (let index = 0; index < total; index += 1) {
    const kindIndex = cells[index] as number;
    let paletteIndex = paletteByKind[kindIndex] as number;
    if (paletteIndex < 0) {
      paletteIndex = palette.length;
      palette.push(VOXEL_KINDS[kindIndex] as VoxelKind);
      paletteByKind[kindIndex] = paletteIndex;
    }
    if (paletteIndex === previousIndex) {
      runLength += 1;
    } else {
      if (runLength > 0) runs.push(`${previousIndex}*${runLength}`);
      previousIndex = paletteIndex;
      runLength = 1;
    }
  }
  if (runLength > 0) runs.push(`${previousIndex}*${runLength}`);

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
  const paletteKindIndices = new Uint8Array(paletteValues.length);
  const seenKinds = new Uint8Array(VOXEL_KINDS.length);
  for (let index = 0; index < paletteValues.length; index += 1) {
    const kind = readEnum(paletteValues[index], VOXEL_KINDS, `layout.voxels.kinds[${index}]`, 'voxel kind');
    const kindIndex = VOXEL_KIND_INDEX[kind];
    if (seenKinds[kindIndex] === 1) {
      fail('layout.voxels.kinds', 'palette entries must be unique');
    }
    seenKinds[kindIndex] = 1;
    paletteKindIndices[index] = kindIndex;
  }

  const data = readString(source.data, 'layout.voxels.data');
  const cells = new Uint8Array(expectedLength);
  let offset = 0;
  let runIndex = 0;
  let cursor = 0;
  const length = data.length;

  while (true) {
    const runStart = cursor;
    let paletteIndex = 0;
    let paletteDigits = 0;
    while (cursor < length) {
      const code = data.charCodeAt(cursor);
      if (code < 48 || code > 57) break;
      paletteIndex = paletteIndex * 10 + (code - 48);
      paletteDigits += 1;
      cursor += 1;
    }
    if (paletteDigits === 0 || cursor >= length || data.charCodeAt(cursor) !== 42) {
      const comma = data.indexOf(',', runStart);
      const run = data.slice(runStart, comma < 0 ? length : comma);
      fail(`layout.voxels.data run ${runIndex}`, `invalid RLE run ${JSON.stringify(run)}; expected index*count`);
    }
    const paletteText = data.slice(runStart, cursor);
    cursor += 1;
    let count = 0;
    let countDigits = 0;
    while (cursor < length) {
      const code = data.charCodeAt(cursor);
      if (code < 48 || code > 57 || (countDigits === 0 && code === 48)) break;
      count = count * 10 + (code - 48);
      countDigits += 1;
      cursor += 1;
    }
    if (countDigits === 0 || (cursor < length && data.charCodeAt(cursor) !== 44)) {
      const comma = data.indexOf(',', runStart);
      const run = data.slice(runStart, comma < 0 ? length : comma);
      fail(`layout.voxels.data run ${runIndex}`, `invalid RLE run ${JSON.stringify(run)}; expected index*count`);
    }
    if (!Number.isSafeInteger(paletteIndex) || paletteIndex >= paletteKindIndices.length) {
      fail(`layout.voxels.data run ${runIndex}`, `palette index ${paletteText} is out of range`);
    }
    if (!Number.isSafeInteger(count) || offset + count > expectedLength) {
      fail('layout.voxels.data', `decoded length exceeds ${expectedLength} cells at run ${runIndex}`);
    }
    cells.fill(paletteKindIndices[paletteIndex] as number, offset, offset + count);
    offset += count;
    runIndex += 1;
    if (cursor >= length) break;
    cursor += 1;
  }

  if (offset !== expectedLength) {
    fail('layout.voxels.data', `decoded length ${offset} does not match grid size ${expectedLength}`);
  }
  return new VoxelGrid(dims, cells);
}

function readCells(value: unknown, dims: GridDimensions, path: string): GridPoint[] {
  const values = readArray(value, path);
  if (values.length === 0) fail(path, 'must contain at least one cell');
  return values.map((cell, index) => {
    const point = readPoint(cell, `${path}[${index}]`);
    assertCellInside(point, dims, `${path}[${index}]`);
    return point;
  });
}

function readMission(value: unknown): MissionGraph {
  const source = readRecord(value, 'layout.mission', ['nodes', 'edges']);
  const nodeIds = new Set<string>();
  const nodes = readArray(source.nodes, 'layout.mission.nodes').map((entry, index): MissionNode => {
    const path = `layout.mission.nodes[${index}]`;
    const node = readRecord(entry, path, ['id', 'role', 'progress', 'tier']);
    const id = readString(node.id, `${path}.id`);
    if (nodeIds.has(id)) fail(`${path}.id`, `duplicate mission node id ${id}`);
    nodeIds.add(id);
    const role = readEnum(node.role, MISSION_NODE_ROLES, `${path}.role`, 'mission node role');
    const progress = readInteger(node.progress, `${path}.progress`);
    const tier = readInteger(node.tier, `${path}.tier`);
    if (progress < 0 || tier < 0) fail(path, 'progress and tier must not be negative');
    return { id, role, progress, tier };
  });
  const keyIds = new Set(nodes.filter((node) => node.role === 'key').map((node) => node.id));
  const edgeIds = new Set<string>();
  const edges = readArray(source.edges, 'layout.mission.edges').map((entry, index): MissionEdge => {
    const path = `layout.mission.edges[${index}]`;
    const edge = readRecord(entry, path, ['id', 'from', 'to', 'kind', 'keyId', 'opensFrom']);
    const id = readString(edge.id, `${path}.id`);
    if (edgeIds.has(id)) fail(`${path}.id`, `duplicate mission edge id ${id}`);
    edgeIds.add(id);
    const from = readString(edge.from, `${path}.from`);
    const to = readString(edge.to, `${path}.to`);
    if (!nodeIds.has(from)) fail(`${path}.from`, `unknown mission node ${from}`);
    if (!nodeIds.has(to)) fail(`${path}.to`, `unknown mission node ${to}`);
    const kind = readEnum(edge.kind, MISSION_EDGE_KINDS, `${path}.kind`, 'mission edge kind');
    if (kind === 'locked') {
      const keyId = readString(edge.keyId, `${path}.keyId`);
      if (!keyIds.has(keyId)) fail(`${path}.keyId`, `unknown key ${keyId}`);
      if (edge.opensFrom !== undefined) fail(`${path}.opensFrom`, 'is only valid for shortcut edges');
      return { id, from, to, kind, keyId };
    }
    if (edge.keyId !== undefined) fail(`${path}.keyId`, 'is only valid for locked edges');
    if (kind === 'shortcut') {
      const opensFrom = readString(edge.opensFrom, `${path}.opensFrom`);
      if (!nodeIds.has(opensFrom)) fail(`${path}.opensFrom`, `unknown mission node ${opensFrom}`);
      return { id, from, to, kind, opensFrom };
    }
    if (edge.opensFrom !== undefined) fail(`${path}.opensFrom`, 'is only valid for shortcut edges');
    return { id, from, to, kind };
  });
  return { nodes, edges };
}

function readProgression(value: unknown, dims: GridDimensions, zoneIds: ReadonlySet<string>): ProgressionReport {
  const source = readRecord(value, 'layout.validation.progression', [
    'cellStages',
    'keyOrder',
    'criticalPath',
    'zoneStages',
    'metrics',
  ]);
  const cellStages = readArray(source.cellStages, 'layout.validation.progression.cellStages').map(
    (entry, index) => {
      const path = `layout.validation.progression.cellStages[${index}]`;
      const item = readRecord(entry, path, ['cell', 'stage']);
      const cell = readPoint(item.cell, `${path}.cell`);
      assertCellInside(cell, dims, `${path}.cell`);
      const stage = readInteger(item.stage, `${path}.stage`);
      if (stage < 0) fail(`${path}.stage`, 'must not be negative');
      return { cell, stage };
    },
  );
  const keyOrder = readArray(source.keyOrder, 'layout.validation.progression.keyOrder').map(
    (key, index) => readString(key, `layout.validation.progression.keyOrder[${index}]`),
  );
  const criticalPath = readArray(source.criticalPath, 'layout.validation.progression.criticalPath').map(
    (entry, index) => {
      const path = `layout.validation.progression.criticalPath[${index}]`;
      const point = readPoint(entry, path);
      assertCellInside(point, dims, path);
      return point;
    },
  );
  const zoneStageSource = readRecord(
    source.zoneStages,
    'layout.validation.progression.zoneStages',
    [...zoneIds],
  );
  const zoneStages: Record<string, number> = {};
  for (const zoneId of zoneIds) {
    const stage = readInteger(
      zoneStageSource[zoneId],
      `layout.validation.progression.zoneStages.${zoneId}`,
    );
    if (stage < 0) fail(`layout.validation.progression.zoneStages.${zoneId}`, 'must not be negative');
    zoneStages[zoneId] = stage;
  }
  const metricSource = readRecord(source.metrics, 'layout.validation.progression.metrics', [
    'cyclomaticNumber',
    'verticalOverlap',
    'shortcutGain',
    'criticalPathRatio',
  ]);
  const metrics = {
    cyclomaticNumber: readNumber(metricSource.cyclomaticNumber, 'layout.validation.progression.metrics.cyclomaticNumber'),
    verticalOverlap: readNumber(metricSource.verticalOverlap, 'layout.validation.progression.metrics.verticalOverlap'),
    shortcutGain: readNumber(metricSource.shortcutGain, 'layout.validation.progression.metrics.shortcutGain'),
    criticalPathRatio: readNumber(metricSource.criticalPathRatio, 'layout.validation.progression.metrics.criticalPathRatio'),
  };
  return { cellStages, keyOrder, criticalPath, zoneStages, metrics };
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
    'locks',
    'markers',
    'agent',
    'mission',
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
    const zone = readRecord(value, path, ['id', 'tier', 'aabb', 'floorY', 'support', 'role', 'stage', 'enclosure']);
    const id = readString(zone.id, `${path}.id`);
    if (elementIds.has(id)) fail(`${path}.id`, `duplicate element id ${id}`);
    elementIds.add(id);
    zoneIds.add(id);
    const tier = readInteger(zone.tier, `${path}.tier`);
    if (tier < 0) fail(`${path}.tier`, 'must not be negative');
    const support = readEnum(zone.support, ZONE_SUPPORTS, `${path}.support`, 'zone support');
    const role = readEnum(zone.role, MISSION_NODE_ROLES, `${path}.role`, 'mission node role');
    const enclosure = readEnum(zone.enclosure, ZONE_ENCLOSURES, `${path}.enclosure`, 'zone enclosure');
    const stage = readInteger(zone.stage, `${path}.stage`);
    if (stage < 0) fail(`${path}.stage`, 'must not be negative');

    const aabbValue = readRecord(zone.aabb, `${path}.aabb`, ['min', 'max']);
    const min = readPoint(aabbValue.min, `${path}.aabb.min`);
    const max = readPoint(aabbValue.max, `${path}.aabb.max`);
    assertPointInside(min, dims, `${path}.aabb.min`);
    assertPointInside(max, dims, `${path}.aabb.max`);
    for (const axis of ['x', 'y', 'z'] as const) {
      if (min[axis] >= max[axis]) fail(`${path}.aabb`, `${axis} minimum must be smaller than maximum`);
    }
    const floorY = readInteger(zone.floorY, `${path}.floorY`);
    if (floorY <= 0 || floorY > dims.y || floorY !== max.y) {
      fail(`${path}.floorY`, 'must be positive, inside the grid and equal to aabb.max.y');
    }
    return { id, tier, aabb: { min, max }, floorY, support, role, stage, enclosure };
  });

  const connectorIds = new Set<string>();
  const connectors = readArray(source.connectors, 'layout.connectors').map((value, index): Connector => {
    const path = `layout.connectors[${index}]`;
    const connector = readRecord(value, path, [
      'id', 'edgeId', 'kind', 'from', 'to', 'cells', 'dir', 'traversal', 'covered', 'endpoints', 'profile', 'doorCells', 'lockId', 'shortcut',
    ]);
    const id = readString(connector.id, `${path}.id`);
    const edgeId = readString(connector.edgeId, `${path}.edgeId`);
    if (elementIds.has(id)) fail(`${path}.id`, `duplicate element id ${id}`);
    elementIds.add(id);
    connectorIds.add(id);
    const kind = readEnum(connector.kind, CONNECTOR_KINDS, `${path}.kind`, 'connector kind');
    const dir = readEnum(connector.dir, DIRECTIONS, `${path}.dir`, 'direction');
    const traversal = readEnum(connector.traversal, CONNECTOR_TRAVERSALS, `${path}.traversal`, 'connector traversal');
    const covered = readBoolean(connector.covered, `${path}.covered`);
    const from = readString(connector.from, `${path}.from`);
    const to = readString(connector.to, `${path}.to`);
    if (!zoneIds.has(from)) fail(`${path}.from`, `unknown zone ${from}`);
    if (!zoneIds.has(to)) fail(`${path}.to`, `unknown zone ${to}`);
    const cells = readCells(connector.cells, dims, `${path}.cells`);
    let endpoints: Connector['endpoints'];
    if (connector.endpoints !== undefined) {
      const endpointSource = readRecord(connector.endpoints, `${path}.endpoints`, ['lower', 'upper']);
      const lower = readPoint(endpointSource.lower, `${path}.endpoints.lower`);
      const upper = readPoint(endpointSource.upper, `${path}.endpoints.upper`);
      assertCellInside(lower, dims, `${path}.endpoints.lower`);
      assertCellInside(upper, dims, `${path}.endpoints.upper`);
      endpoints = { lower, upper };
    }
    let profile: Connector['profile'];
    if (connector.profile !== undefined) {
      const profileSource = readRecord(connector.profile, `${path}.profile`, ['edgeHeights']);
      const edgeHeights = readArray(profileSource.edgeHeights, `${path}.profile.edgeHeights`)
        .map((height, index) => readNumber(height, `${path}.profile.edgeHeights[${index}]`));
      if (edgeHeights.length < 2) fail(`${path}.profile.edgeHeights`, 'must contain both profile endpoints');
      profile = { edgeHeights };
    }
    const doorCells = connector.doorCells === undefined
      ? undefined
      : readCells(connector.doorCells, dims, `${path}.doorCells`);
    const lockId = connector.lockId === undefined ? undefined : readString(connector.lockId, `${path}.lockId`);
    let shortcut: Connector['shortcut'];
    if (connector.shortcut !== undefined) {
      const shortcutSource = readRecord(connector.shortcut, `${path}.shortcut`, ['opensFrom']);
      const opensFrom = readString(shortcutSource.opensFrom, `${path}.shortcut.opensFrom`);
      if (!zoneIds.has(opensFrom)) fail(`${path}.shortcut.opensFrom`, `unknown zone ${opensFrom}`);
      shortcut = { opensFrom };
    }
    if (lockId !== undefined && shortcut !== undefined) fail(path, 'a connector cannot be both a lock and a shortcut');
    return {
      id, edgeId, kind, from, to, cells, dir, traversal, covered,
      ...(endpoints === undefined ? {} : { endpoints }),
      ...(profile === undefined ? {} : { profile }),
      ...(doorCells === undefined ? {} : { doorCells }),
      ...(lockId === undefined ? {} : { lockId }),
      ...(shortcut === undefined ? {} : { shortcut }),
    };
  });

  const lockIds = new Set<string>();
  const locks = readArray(source.locks, 'layout.locks').map((value, index): LayoutLock => {
    const path = `layout.locks[${index}]`;
    const lock = readRecord(value, path, ['id', 'keyId', 'color', 'connectorId', 'cells']);
    const id = readString(lock.id, `${path}.id`);
    if (elementIds.has(id)) fail(`${path}.id`, `duplicate element id ${id}`);
    elementIds.add(id);
    lockIds.add(id);
    const keyId = readString(lock.keyId, `${path}.keyId`);
    const color = readInteger(lock.color, `${path}.color`);
    if (color < 0 || color > 0xffffff) fail(`${path}.color`, 'must be a 24-bit RGB integer');
    const connectorId = readString(lock.connectorId, `${path}.connectorId`);
    if (!connectorIds.has(connectorId)) fail(`${path}.connectorId`, `unknown connector ${connectorId}`);
    return { id, keyId, color, connectorId, cells: readCells(lock.cells, dims, `${path}.cells`) };
  });
  for (const [index, connector] of connectors.entries()) {
    if (connector.lockId !== undefined && !lockIds.has(connector.lockId)) {
      fail(`layout.connectors[${index}].lockId`, `unknown lock ${connector.lockId}`);
    }
  }
  for (const [index, lock] of locks.entries()) {
    if (connectors.find((connector) => connector.id === lock.connectorId)?.lockId !== lock.id) {
      fail(`layout.locks[${index}].connectorId`, 'lock and connector references must be reciprocal');
    }
  }

  const markers = readArray(source.markers, 'layout.markers').map((value, index): Marker => {
    const path = `layout.markers[${index}]`;
    const marker = readRecord(value, path, ['id', 'kind', 'position', 'keyId']);
    const id = readString(marker.id, `${path}.id`);
    if (elementIds.has(id)) fail(`${path}.id`, `duplicate element id ${id}`);
    elementIds.add(id);
    const kind = readEnum(marker.kind, MARKER_KINDS, `${path}.kind`, 'marker kind');
    const position = readPoint(marker.position, `${path}.position`);
    assertCellInside(position, dims, `${path}.position`);
    const keyId = marker.keyId === undefined ? undefined : readString(marker.keyId, `${path}.keyId`);
    if ((kind === 'key') !== (keyId !== undefined)) fail(path, 'key markers require keyId and other markers must omit it');
    return { id, kind, position, ...(keyId === undefined ? {} : { keyId }) };
  });

  const agent = readRecord(source.agent, 'layout.agent', [
    'height', 'radius', 'stepHeight', 'jumpLayers', 'maxDropLayers', 'jumpHeight', 'moveSpeed', 'gravity',
  ]);
  const height = readNumber(agent.height, 'layout.agent.height');
  const radius = readNumber(agent.radius, 'layout.agent.radius');
  const stepHeight = readNumber(agent.stepHeight, 'layout.agent.stepHeight');
  const jumpLayers = readInteger(agent.jumpLayers, 'layout.agent.jumpLayers');
  const maxDropLayers = readInteger(agent.maxDropLayers, 'layout.agent.maxDropLayers');
  const jumpHeight = readNumber(agent.jumpHeight, 'layout.agent.jumpHeight');
  const moveSpeed = readNumber(agent.moveSpeed, 'layout.agent.moveSpeed');
  const gravity = readNumber(agent.gravity, 'layout.agent.gravity');
  if (height <= 0 || radius <= 0 || stepHeight <= 0 || stepHeight > height) {
    fail('layout.agent', 'height, radius and stepHeight must be positive; stepHeight must not exceed height');
  }
  if (jumpLayers < 0 || maxDropLayers < 0 || jumpHeight <= 0 || moveSpeed <= 0 || gravity <= 0) {
    fail('layout.agent', 'jump layers must not be negative; jumpHeight, moveSpeed and gravity must be positive');
  }
  const agentSpec: AgentSpec = {
    height, radius, stepHeight, jumpLayers, maxDropLayers, jumpHeight, moveSpeed, gravity,
  };

  const mission = readMission(source.mission);
  const missionNodeIds = new Set(mission.nodes.map((node) => node.id));
  for (const zoneId of zoneIds) {
    if (!missionNodeIds.has(zoneId)) fail('layout.mission.nodes', `missing node for zone ${zoneId}`);
  }
  for (const nodeId of missionNodeIds) {
    if (!zoneIds.has(nodeId)) fail('layout.zones', `missing zone for mission node ${nodeId}`);
  }
  const missionKeys = new Set(mission.nodes.filter((node) => node.role === 'key').map((node) => node.id));
  for (const [index, lock] of locks.entries()) {
    if (!missionKeys.has(lock.keyId)) fail(`layout.locks[${index}].keyId`, `unknown key ${lock.keyId}`);
  }
  for (const [index, marker] of markers.entries()) {
    if (marker.keyId !== undefined && !missionKeys.has(marker.keyId)) {
      fail(`layout.markers[${index}].keyId`, `unknown key ${marker.keyId}`);
    }
  }

  const validation = readRecord(source.validation, 'layout.validation', [
    'reachable', 'deadZones', 'progression', 'degradations', 'issues',
  ]);
  const reachable = readBoolean(validation.reachable, 'layout.validation.reachable');
  const deadZones = readArray(validation.deadZones, 'layout.validation.deadZones').map((zone, index) => {
    const id = readString(zone, `layout.validation.deadZones[${index}]`);
    if (!zoneIds.has(id)) fail(`layout.validation.deadZones[${index}]`, `unknown zone ${id}`);
    return id;
  });
  const progression = readProgression(validation.progression, dims, zoneIds);
  const degradationFeatures = ['vista', 'altRoute', 'shortcutLoop', 'lock', 'cycle', 'shortcut'] as const;
  const degradations = readArray(validation.degradations, 'layout.validation.degradations').map((value, index) => {
    const path = `layout.validation.degradations[${index}]`;
    const entry = readRecord(value, path, ['feature', 'requested', 'realized', 'reason']);
    const feature = readEnum(entry.feature, degradationFeatures, `${path}.feature`, 'degradation feature');
    const requested = readInteger(entry.requested, `${path}.requested`);
    const realized = readInteger(entry.realized, `${path}.realized`);
    if (requested < 0 || realized < 0 || realized > requested) fail(path, 'expected 0 <= realized <= requested');
    return { feature, requested, realized, reason: readString(entry.reason, `${path}.reason`) };
  });
  const issueCodes = ['unreachable', 'lock-bypass', 'one-way-trap', 'key-behind-lock', 'ineffective-shortcut'] as const;
  const issues = readArray(validation.issues, 'layout.validation.issues').map((value, index) => {
    const path = `layout.validation.issues[${index}]`;
    const entry = readRecord(value, path, ['code', 'message', 'cells']);
    const code = readEnum(entry.code, issueCodes, `${path}.code`, 'validation issue code');
    const message = readString(entry.message, `${path}.message`);
    const cells = entry.cells === undefined ? undefined : readCells(entry.cells, dims, `${path}.cells`);
    return { code, message, ...(cells === undefined ? {} : { cells }) };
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
    locks,
    markers,
    agent: agentSpec,
    mission,
    validation: { reachable, deadZones, progression, degradations, issues },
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
