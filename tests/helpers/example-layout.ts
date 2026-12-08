import {
  DEFAULT_UNITS,
  LAYOUT_VERSION,
  VoxelGrid,
  createDioramaParams,
  encodeVoxels,
  validateDioramaParams,
  validateLayout,
} from '../../src/core';
import type {
  AgentSpec,
  Connector,
  DioramaLayout,
  DioramaParams,
  GridPoint,
  LayoutLock,
  Marker,
  MissionEdge,
  MissionGraph,
  MissionNode,
  MissionNodeRole,
  VoxelKind,
  Zone,
  ZoneSupport,
} from '../../src/core';

const EXAMPLE_SIZE = 24;

const EXAMPLE_AGENT: AgentSpec = {
  height: 1.8,
  radius: 0.3,
  stepHeight: 0.5,
  jumpLayers: 2,
  maxDropLayers: 8,
  jumpHeight: 1.25,
  moveSpeed: 4.5,
  gravity: 30,
};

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
    role: MissionNodeRole,
    stage: number,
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
    zones.push({ id, role, stage, tier, support, enclosure: 'none', aabb: { min, max }, floorY });
  };

  addZone('zone_entry', 'entrance', 0, 0, 'ground', 2, 8, 14, 20, 2);
  addZone('zone_terrace', 'lock', 0, 1, 'ground', 11, 17, 14, 20, 4);
  addZone('zone_upper', 'normal', 1, 2, 'ground', 8, 15, 5, 11, 8);
  addZone('zone_overlook', 'key', 1, 2, 'overhang', 18, 22, 5, 11, 8);
  addZone('zone_summit', 'goal', 2, 3, 'overhang', 18, 22, 1, 4, 12);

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

  const doorCells = [4, 5, 6, 7].map((y) => point(11, y, 17));
  for (const cell of doorCells) grid.set(cell, 'door');

  const lock: LayoutLock = {
    id: 'lock_zone_overlook',
    keyId: 'zone_overlook',
    color: 0xe74c3c,
    connectorId: 'ramp_entry_terrace',
    cells: doorCells,
  };

  const connectors: Connector[] = [
    {
      id: 'ramp_entry_terrace',
      edgeId: 'edge_001_locked',
      kind: 'ramp',
      from: 'zone_entry',
      to: 'zone_terrace',
      cells: rampCells,
      dir: 'east',
      traversal: 'both',
      covered: false,
      lockId: lock.id,
    },
    {
      id: 'stair_terrace_upper',
      edgeId: 'edge_002_open',
      kind: 'stair',
      from: 'zone_terrace',
      to: 'zone_upper',
      cells: stairCells,
      dir: 'north',
      traversal: 'both',
      covered: false,
    },
    {
      id: 'bridge_upper_overlook',
      edgeId: 'edge_003_open',
      kind: 'bridge',
      from: 'zone_upper',
      to: 'zone_overlook',
      cells: bridgeCells,
      dir: 'east',
      traversal: 'both',
      covered: false,
    },
    {
      id: 'ladder_overlook_summit',
      edgeId: 'edge_004_open',
      kind: 'ladder',
      from: 'zone_overlook',
      to: 'zone_summit',
      cells: ladderCells,
      dir: 'up',
      traversal: 'both',
      covered: false,
      endpoints: {
        lower: point(20, 8, 5),
        upper: point(20, 12, 3),
      },
    },
  ];

  const missionNodes: MissionNode[] = zones.map((zone) => ({
    id: zone.id,
    role: zone.role,
    progress: zone.stage,
    tier: zone.tier,
  }));
  const missionEdges: MissionEdge[] = [
    { id: 'edge_001_locked', from: 'zone_entry', to: 'zone_terrace', kind: 'locked', keyId: 'zone_overlook' },
    { id: 'edge_002_open', from: 'zone_terrace', to: 'zone_upper', kind: 'open' },
    { id: 'edge_003_open', from: 'zone_upper', to: 'zone_overlook', kind: 'open' },
    { id: 'edge_004_open', from: 'zone_overlook', to: 'zone_summit', kind: 'open' },
  ];
  const mission: MissionGraph = { nodes: missionNodes, edges: missionEdges };

  const markers: Marker[] = [
    { id: 'marker_entrance', kind: 'entrance', position: point(4, 2, 16) },
    { id: 'marker_poi', kind: 'poi', position: point(19, 8, 9) },
    { id: 'marker_key_zone_overlook', kind: 'key', keyId: 'zone_overlook', position: point(20, 8, 7) },
    { id: 'marker_goal', kind: 'goal', position: point(20, 12, 2) },
  ];

  const zoneStages = Object.fromEntries(zones.map((zone) => [zone.id, zone.stage]));

  return validateLayout({
    version: LAYOUT_VERSION,
    seed,
    params,
    units: { ...DEFAULT_UNITS },
    dims,
    voxels: encodeVoxels(grid),
    zones,
    connectors,
    locks: [lock],
    markers,
    agent: { ...EXAMPLE_AGENT },
    mission,
    validation: {
      reachable: true,
      deadZones: [],
      progression: {
        cellStages: [],
        keyOrder: ['zone_overlook'],
        criticalPath: [],
        zoneStages,
        metrics: {
          cyclomaticNumber: missionEdges.length - missionNodes.length + 1,
          verticalOverlap: 0,
          shortcutGain: 0,
          criticalPathRatio: 0,
        },
      },
      degradations: [],
      issues: [],
    },
  });
}
