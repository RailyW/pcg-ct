import {
  DEFAULT_UNITS,
  LAYOUT_VERSION,
  VoxelGrid,
  createDioramaParams,
  encodeVoxels,
  validateDioramaParams,
  validateLayout,
} from '../core';
import type {
  Connector,
  DioramaLayout,
  DioramaParams,
  GridPoint,
  VoxelKind,
  Zone,
  ZoneSupport,
} from '../core';

const EXAMPLE_SIZE = 24;

export function createExampleLayout(
  seed: string,
  inputParams: DioramaParams = createDioramaParams(),
): DioramaLayout {
  const params = validateDioramaParams(inputParams);
  const dims = { x: params.width, y: params.heightLayers, z: params.depth };
  const grid = new VoxelGrid(dims);
  const offsetX = Math.floor((params.width - EXAMPLE_SIZE) / 2);
  const offsetZ = Math.floor((params.depth - EXAMPLE_SIZE) / 2);
  const point = (x: number, y: number, z: number): GridPoint => ({
    x: x + offsetX,
    y,
    z: z + offsetZ,
  });

  const fill = (min: GridPoint, max: GridPoint, kind: VoxelKind): void => {
    for (let z = min.z; z < max.z; z += 1) {
      for (let y = min.y; y < max.y; y += 1) {
        for (let x = min.x; x < max.x; x += 1) {
          grid.set({ x, y, z }, kind);
        }
      }
    }
  };

  for (let z = 1; z < 23; z += 1) {
    for (let x = 1; x < 23; x += 1) {
      const cutCorner = (x < 4 || x > 19) && (z < 4 || z > 19);
      if (!cutCorner) grid.set(point(x, 0, z), 'base');
    }
  }

  const zones: Zone[] = [];
  const addZone = (
    id: string,
    tier: number,
    support: ZoneSupport,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
    floorY: number,
  ): void => {
    const minY = support === 'ground' ? 1 : floorY - 1;
    const min = point(minX, minY, minZ);
    const max = point(maxX, floorY, maxZ);
    if (support === 'ground') fill(min, max, 'cliff');
    fill(point(minX, floorY - 1, minZ), max, 'platform');
    zones.push({ id, tier, support, aabb: { min, max }, floorY });
  };

  addZone('zone_entry', 0, 'ground', 2, 8, 14, 20, 2);
  addZone('zone_terrace', 1, 'ground', 11, 17, 14, 20, 4);
  addZone('zone_upper', 2, 'ground', 8, 15, 5, 11, 8);
  addZone('zone_overlook', 2, 'overhang', 18, 22, 5, 11, 8);
  addZone('zone_summit', 3, 'overhang', 18, 22, 1, 4, 12);

  const rampCells: GridPoint[] = [];
  for (const z of [16, 17]) {
    for (const [x, y] of [[8, 1], [9, 2], [10, 3]] as const) {
      const cell = point(x, y, z);
      grid.set(cell, 'ramp');
      rampCells.push(cell);
    }
  }

  const stairCells: GridPoint[] = [];
  for (const [z, y] of [[13, 3], [12, 4], [11, 5], [10, 6], [9, 7]] as const) {
    for (const x of [12, 13]) {
      fill(point(x, 1, z), point(x + 1, y, z + 1), 'cliff');
      const cell = point(x, y, z);
      grid.set(cell, 'stair');
      stairCells.push(cell);
    }
  }

  const bridgeCells: GridPoint[] = [];
  for (const z of [7, 8]) {
    for (const x of [15, 16, 17]) {
      const cell = point(x, 7, z);
      grid.set(cell, 'bridge');
      bridgeCells.push(cell);
    }
  }

  const ladderCells: GridPoint[] = [];
  for (let y = 7; y < 12; y += 1) {
    const cell = point(20, y, 4);
    grid.set(cell, 'ladder');
    ladderCells.push(cell);
  }

  const connectors: Connector[] = [
    {
      id: 'ramp_entry_terrace',
      kind: 'ramp',
      from: 'zone_entry',
      to: 'zone_terrace',
      cells: rampCells,
      dir: 'east',
    },
    {
      id: 'stair_terrace_upper',
      kind: 'stair',
      from: 'zone_terrace',
      to: 'zone_upper',
      cells: stairCells,
      dir: 'north',
    },
    {
      id: 'bridge_upper_overlook',
      kind: 'bridge',
      from: 'zone_upper',
      to: 'zone_overlook',
      cells: bridgeCells,
      dir: 'east',
    },
    {
      id: 'ladder_overlook_summit',
      kind: 'ladder',
      from: 'zone_overlook',
      to: 'zone_summit',
      cells: ladderCells,
      dir: 'up',
    },
  ];

  return validateLayout({
    version: LAYOUT_VERSION,
    seed,
    params,
    units: { ...DEFAULT_UNITS },
    dims,
    voxels: encodeVoxels(grid),
    zones,
    connectors,
    markers: [
      { id: 'marker_entrance', kind: 'entrance', position: point(4.5, 2, 16.5) },
      { id: 'marker_poi', kind: 'poi', position: point(20, 8, 8) },
      { id: 'marker_goal', kind: 'goal', position: point(20, 12, 2.5) },
    ],
    agent: { height: 1.8, radius: 0.3, stepHeight: 0.5 },
    validation: { reachable: true, deadZones: [] },
  });
}
