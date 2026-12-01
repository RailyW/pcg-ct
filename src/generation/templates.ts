import { DEFAULT_AGENT_SPEC, DEFAULT_UNITS, DOOR_LAYERS, doorColumn } from '../core';
import type {
  AgentSpec,
  Aabb,
  Connector,
  Direction,
  GridDimensions,
  GridPoint,
  LayoutUnits,
  MissionEdge,
  MissionEdgeKind,
  Rng,
  VoxelGrid,
  VoxelKind,
  Zone,
} from '../core';
import { headroomLayers } from '../validation/physics';
import { supercoverColumns } from '../validation/walk-graph';
import type { CoarseObstacle } from '../validation/coarse';

export const PLOT_SIZE = 6;
export const GUTTER = 3;
export const PLOT_STRIDE = PLOT_SIZE + GUTTER;
export const BASE_FLOOR = 1;

export type HorizontalDirection = Extract<Direction, 'north' | 'south' | 'east' | 'west'>;
export type PortSide = HorizontalDirection;

export interface OccupancyBox extends Aabb {}

export interface TemplatePort {
  zoneId: string;
  side: PortSide;
  slot: 0 | 1;
  /** Precomputed `zoneId:side:slot`, used as the port-occupancy key. */
  key: string;
  inside: GridPoint[];
  outside: GridPoint[];
}

export interface TemplatePlacement {
  edge: MissionEdge;
  from: Zone;
  to: Zone;
  fromPort: TemplatePort;
  toPort: TemplatePort;
  relation: 'same-column' | 'adjacent';
  deltaLayers: number;
  direction: Direction;
  connectorWidth: number;
  /** Enclose the walking corridor with HEADROOM walls and a roof (R3-3). */
  covered?: boolean;
  /** Final/max-assumed target opening height used by the shared door column. */
  openingHeight?: number;
  agent: AgentSpec;
  units: LayoutUnits;
  dims: GridDimensions;
  rng: Rng;
}

export interface ConnectionTemplate {
  id: 'bridge' | 'straightStair' | 'sideLadder' | 'stackLadder' | 'dropLedge' | 'stackDrop';
  applies(q: { relation: 'same-column' | 'adjacent'; deltaLayers: number; edgeKind: MissionEdgeKind }): boolean;
  footprint(plan: TemplatePlacement): OccupancyBox[];
  instantiate(plan: TemplatePlacement, grid: VoxelGrid): Connector[];
}

export interface CoarseSurface {
  aabb: Aabb;
  y: number;
  stage: number;
  ownerId: string;
}

export interface CoarseColumnSurface extends CoarseSurface {
  kind: 'ladder' | 'shaft' | 'door';
  yTop: number;
}

export interface PlacedConnection {
  template: ConnectionTemplate;
  placement: TemplatePlacement;
  footprint: OccupancyBox[];
  cells: GridPoint[];
  /** Inclusive-exclusive bounds of every written cell; used as a cheap prefilter. */
  aabb: Aabb;
  cellKeys: ReadonlySet<string>;
  /** Numeric cell codes aligned with `cells`, for allocation-free set membership tests. */
  cellCodeList: readonly number[];
  cellCodes: ReadonlySet<number>;
  portCells: ReadonlySet<string>;
  portCodes: ReadonlySet<number>;
  walkSurfaces: CoarseSurface[];
  /** Walking faces of the template body (gutter corridor, stairs, ledges). */
  bodyWalkSurfaces: CoarseSurface[];
  fromPortSurfaces: CoarseSurface[];
  toPortSurfaces: CoarseSurface[];
  covered: boolean;
  /** Tops of every solid, non-walk voxel this template writes (shaft walls, etc.), stage 0. */
  solidSurfaces: CoarseSurface[];
  /** Tops of the door voxels plus the guaranteed `floorY + max(DOOR_LAYERS, HEADROOM)` level, stage 0. */
  doorSurfaces: CoarseSurface[];
  /** One standing-layer interval per vertical connector or door column. */
  columnSurfaces: CoarseColumnSurface[];
  doorCells: GridPoint[];
  /** Exact connector ownership metadata produced by the same geometry build. */
  connectors: readonly Connector[];
  /** Exact instantiate output as solid/door boxes for the Q3 plane fields. */
  obstacles: readonly CoarseObstacle[];
  /** G_min walking steps from the from-port inside cell to the to-port inside cell (lane 0). */
  walkSteps: number;
  stage: number;
}

interface VoxelWrite {
  cell: GridPoint;
  kind: VoxelKind;
}

interface Geometry {
  connectors: Connector[];
  writes: VoxelWrite[];
  walkCells: GridPoint[];
  /** Vertical clearance/enclosure cells that are not horizontal walking faces. */
  enclosureCells?: GridPoint[];
  /** Uniform standing height used by a covered side ladder's walls and roof. */
  enclosureTop?: number;
  doorCells: GridPoint[];
}

export function pointKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

/** Order-independent-per-axis packing of a cell into one integer (unique inside `dims`). */
export function cellCode(point: GridPoint, dims: GridDimensions): number {
  return (point.y * dims.z + point.z) * dims.x + point.x;
}

export function portKey(port: TemplatePort): string {
  return port.key;
}

function directionVector(direction: HorizontalDirection): { x: number; z: number } {
  switch (direction) {
    case 'east': return { x: 1, z: 0 };
    case 'west': return { x: -1, z: 0 };
    case 'south': return { x: 0, z: 1 };
    case 'north': return { x: 0, z: -1 };
  }
}

export function oppositeDirection(direction: HorizontalDirection): HorizontalDirection {
  switch (direction) {
    case 'east': return 'west';
    case 'west': return 'east';
    case 'south': return 'north';
    case 'north': return 'south';
  }
}

export function directionBetween(from: Zone, to: Zone): HorizontalDirection {
  const fromX = (from.aabb.min.x + from.aabb.max.x) / 2;
  const fromZ = (from.aabb.min.z + from.aabb.max.z) / 2;
  const toX = (to.aabb.min.x + to.aabb.max.x) / 2;
  const toZ = (to.aabb.min.z + to.aabb.max.z) / 2;
  if (toX > fromX) return 'east';
  if (toX < fromX) return 'west';
  if (toZ > fromZ) return 'south';
  if (toZ < fromZ) return 'north';
  throw new Error(`Zones ${from.id} and ${to.id} do not have a horizontal direction.`);
}

export function createPort(zone: Zone, side: PortSide, slot: 0 | 1, width: number): TemplatePort {
  const offset = slot === 0 ? 1 : 4;
  const vector = directionVector(side);
  const inside: GridPoint[] = [];
  const outside: GridPoint[] = [];
  for (let lane = 0; lane < width; lane += 1) {
    const along = offset + lane;
    let x = zone.aabb.min.x;
    let z = zone.aabb.min.z;
    if (side === 'east') {
      x = zone.aabb.max.x - 1;
      z = zone.aabb.min.z + along;
    } else if (side === 'west') {
      x = zone.aabb.min.x;
      z = zone.aabb.min.z + along;
    } else if (side === 'south') {
      x = zone.aabb.min.x + along;
      z = zone.aabb.max.z - 1;
    } else {
      x = zone.aabb.min.x + along;
      z = zone.aabb.min.z;
    }
    inside.push({ x, y: zone.floorY, z });
    outside.push({ x: x + vector.x, y: zone.floorY, z: z + vector.z });
  }
  return { zoneId: zone.id, side, slot, key: `${zone.id}:${side}:${slot}`, inside, outside };
}

function connector(
  plan: TemplatePlacement,
  id: string,
  kind: Connector['kind'],
  cells: GridPoint[],
  traversal: Connector['traversal'] = 'both',
  primary = false,
  endpoints?: Connector['endpoints'],
  profile?: Connector['profile'],
): Connector {
  const edge = plan.edge;
  return {
    id,
    edgeId: edge.id,
    kind,
    from: edge.from,
    to: edge.to,
    cells,
    dir: plan.direction,
    traversal,
    covered: plan.covered === true,
    ...(endpoints === undefined ? {} : { endpoints }),
    ...(profile === undefined ? {} : { profile: { edgeHeights: [...profile.edgeHeights] } }),
    ...(primary && edge.kind === 'locked' && edge.keyId !== undefined ? { lockId: `lock_${edge.keyId}` } : {}),
    ...(primary && edge.kind === 'shortcut' && edge.opensFrom !== undefined
      ? { shortcut: { opensFrom: edge.opensFrom } }
      : {}),
  };
}

function supportWrite(cells: GridPoint[], kind: VoxelKind): VoxelWrite[] {
  return cells.map((cell) => ({ cell, kind }));
}

function horizontalCells(plan: TemplatePlacement): GridPoint[][] {
  return plan.fromPort.outside.map((start, lane) => {
    const end = plan.toPort.outside[lane] as GridPoint;
    const dx = end.x - start.x;
    const dz = end.z - start.z;
    if (dx !== 0 && dz !== 0) throw new Error(`Template ports for ${plan.edge.id} are not aligned.`);
    const distance = Math.abs(dx) + Math.abs(dz);
    if (distance !== GUTTER - 1) {
      throw new Error(`Template ports for ${plan.edge.id} span ${distance}, expected ${GUTTER - 1}.`);
    }
    return Array.from({ length: GUTTER }, (_, index) => ({
      x: start.x + Math.sign(dx) * index,
      y: start.y - 1,
      z: start.z + Math.sign(dz) * index,
    }));
  });
}

function withOpeningHeight(plan: TemplatePlacement): TemplatePlacement {
  if (plan.openingHeight !== undefined) return plan;
  const openingHeight = plan.covered === true || plan.to.stage > 0
    ? headroomLayers(plan.agent, plan.units)
    : DOOR_LAYERS;
  return { ...plan, openingHeight };
}

function doorCells(plan: TemplatePlacement, outsideBases: GridPoint[] = plan.toPort.outside): GridPoint[] {
  if (plan.edge.kind !== 'locked' && plan.edge.kind !== 'shortcut') return [];
  const openingHeight = withOpeningHeight(plan).openingHeight as number;
  return [...outsideBases, ...plan.toPort.inside].flatMap((base) =>
    doorColumn(base, plan.to.floorY, openingHeight));
}

function bridgeGeometry(plan: TemplatePlacement): Geometry {
  const cells = horizontalCells(plan).map((lane) => lane.map((cell) => ({ ...cell })));
  const flat = cells.flat();
  return {
    connectors: [connector(plan, plan.edge.id, 'bridge', flat, 'both', true)],
    writes: supportWrite(flat, 'bridge'),
    walkCells: flat.map((cell) => ({ ...cell, y: cell.y + 1 })),
    doorCells: doorCells(plan),
  };
}

function stairGeometry(plan: TemplatePlacement): Geometry {
  const low = Math.min(plan.from.floorY, plan.to.floorY);
  const ascending = plan.to.floorY > plan.from.floorY;
  const delta = plan.deltaLayers;
  const edgeHeights = Array.from({ length: GUTTER + 1 }, (_, index) =>
    low + (ascending ? delta * index / GUTTER : delta * (GUTTER - index) / GUTTER));
  const standingHeights = Array.from({ length: GUTTER }, (_, index) => {
    const lowIndex = ascending ? index : GUTTER - 1 - index;
    return low + Math.floor(delta * (lowIndex + 0.5) / GUTTER + 0.5);
  });
  const lanes = horizontalCells(plan).map((lane) => lane.map((cell, index) => ({
    ...cell,
    y: (standingHeights[index] as number) - 1,
  })));
  const flat = lanes.flat();
  const visual = plan.rng.fork('template-visual').fork(plan.edge.id).next() < 0.5 ? 'ramp' : 'stair';
  return {
    connectors: [connector(plan, plan.edge.id, visual, flat, 'both', true, undefined, { edgeHeights })],
    writes: supportWrite(flat, visual),
    walkCells: flat.map((cell) => ({ ...cell, y: cell.y + 1 })),
    enclosureCells: flat.map((cell, index) => {
      const edge = index % GUTTER;
      return {
        ...cell,
        y: Math.max(
          cell.y + 1,
          Math.ceil(edgeHeights[edge] as number),
          Math.ceil(edgeHeights[edge + 1] as number),
        ),
      };
    }),
    doorCells: doorCells(plan, lanes.map((lane) => {
      const end = lane.at(-1) as GridPoint;
      return { ...end, y: end.y + 1 };
    })),
  };
}

function sideLadderGeometry(plan: TemplatePlacement): Geometry {
  const lowIsFrom = plan.from.floorY < plan.to.floorY;
  const lowZone = lowIsFrom ? plan.from : plan.to;
  const highZone = lowIsFrom ? plan.to : plan.from;
  const lowPort = lowIsFrom ? plan.fromPort : plan.toPort;
  const highPort = lowIsFrom ? plan.toPort : plan.fromPort;
  const lanes = lowPort.outside.map((start, lane) => {
    const highOutside = highPort.outside[lane] as GridPoint;
    return Array.from({ length: GUTTER }, (_, index) => ({
      x: start.x + (highOutside.x - start.x) * index / (GUTTER - 1),
      z: start.z + (highOutside.z - start.z) * index / (GUTTER - 1),
    }));
  });
  const lowStanding = lowZone.floorY;
  const highStanding = highZone.floorY;
  const lowPlatforms = lanes.map((lane) => ({ ...(lane[0] as GridPoint), y: lowZone.floorY - 1 }));
  const highPlatforms = lanes.map((lane) => ({ ...(lane[2] as GridPoint), y: highZone.floorY - 1 }));
  const ladderSupports = lanes.map((lane) => ({ ...(lane[1] as GridPoint), y: lowZone.floorY - 1 }));
  const laddersByLane = lanes.map((lane) => Array.from(
    { length: highZone.floorY - 1 - lowStanding + 1 },
    (_, offset) => ({ ...(lane[1] as GridPoint), y: lowStanding + offset }),
  ));
  const ladders = laddersByLane.flat();
  const enclosureCells = lanes.flatMap((lane) => Array.from(
    { length: highStanding - lowStanding + 1 },
    (_, offset) => ({ ...(lane[1] as GridPoint), y: lowStanding + offset }),
  ));
  return {
    connectors: [
      ...lanes.map((lane, index) => connector(
        plan,
        index === 0 ? plan.edge.id : `${plan.edge.id}_ladder_${String(index + 1).padStart(2, '0')}`,
        'ladder',
        laddersByLane[index] as GridPoint[],
        'both',
        index === 0,
        {
          lower: { ...(lane[0] as GridPoint), y: lowStanding },
          upper: { ...(lane[2] as GridPoint), y: highStanding },
        },
      )),
      connector(plan, `${plan.edge.id}_part_02`, 'bridge', [...lowPlatforms, ...highPlatforms]),
    ],
    writes: [
      ...supportWrite([...lowPlatforms, ...highPlatforms], 'bridge'),
      ...supportWrite(ladderSupports, 'wall'),
      ...supportWrite(ladders, 'ladder'),
    ],
    walkCells: [
      ...lowPlatforms.map((cell) => ({ ...cell, y: lowStanding })),
      ...highPlatforms.map((cell) => ({ ...cell, y: highStanding })),
    ],
    enclosureCells,
    enclosureTop: highStanding,
    doorCells: doorCells(plan),
  };
}

function stackLadderGeometry(plan: TemplatePlacement): Geometry {
  const low = Math.min(plan.from.floorY, plan.to.floorY);
  const high = Math.max(plan.from.floorY, plan.to.floorY);
  const lowIsFrom = plan.from.floorY <= plan.to.floorY;
  const visual = plan.rng.fork('template-visual').fork(plan.edge.id).next() < 0.5 ? 'ladder' : 'shaft';
  const ladders = plan.fromPort.outside.flatMap((cell) => Array.from(
    { length: high - low + 1 },
    (_, offset) => ({ x: cell.x, y: low + offset, z: cell.z }),
  ));
  // The door column must not be written into the shaft it gates: overwriting
  // ladder/shaft cells severed the vertical connector when the lock opened.
  // When both stacked ports sit on the same side, the to-port's outside is the
  // shaft column, so only the landing inside the Zone carries the door.
  const ladderColumns = new Set(ladders.map((cell) => `${cell.x},${cell.z}`));
  const writes = supportWrite(ladders, visual);
  if (visual === 'shaft') {
    const vector = directionVector(plan.fromPort.side);
    const ladderKeys = new Set(ladders.map(pointKey));
    for (const cell of ladders) {
      for (const sign of [-1, 1]) {
        const wall = {
          x: cell.x + (vector.x === 0 ? sign : 0),
          y: cell.y,
          z: cell.z + (vector.z === 0 ? sign : 0),
        };
        if (!ladderKeys.has(pointKey(wall))) writes.push({ cell: wall, kind: 'wall' });
      }
    }
  }
  return {
    connectors: [connector(plan, plan.edge.id, visual, ladders, 'both', true, {
      lower: { ...(lowIsFrom ? plan.fromPort : plan.toPort).inside[0] as GridPoint },
      upper: { ...(lowIsFrom ? plan.toPort : plan.fromPort).inside[0] as GridPoint },
    })],
    writes,
    walkCells: [
      ...plan.fromPort.outside.map((cell) => ({ ...cell, y: low })),
      ...plan.toPort.outside.map((cell) => ({ ...cell, y: high })),
    ],
    doorCells: doorCells(plan, plan.toPort.outside.filter((cell) => !ladderColumns.has(`${cell.x},${cell.z}`))),
  };
}

function dropGeometry(plan: TemplatePlacement, stacked: boolean): Geometry {
  const highIsFrom = plan.from.floorY > plan.to.floorY;
  const highPort = highIsFrom ? plan.fromPort : plan.toPort;
  const lowPort = highIsFrom ? plan.toPort : plan.fromPort;
  const high = highIsFrom ? plan.from : plan.to;
  const low = highIsFrom ? plan.to : plan.from;
  const ledges = highPort.outside.map((cell) => ({ ...cell, y: high.floorY - 1 }));
  const landings = lowPort.outside.map((cell) => ({ ...cell, y: low.floorY - 1 }));
  const sources = highPort.outside.map((cell) => ({ ...cell, y: high.floorY }));
  const targets = stacked
    ? lowPort.outside.map((cell) => ({ ...cell, y: low.floorY }))
    : lowPort.outside.map((cell) => ({ ...cell, y: low.floorY }));
  const primary = connector(
    plan,
    plan.edge.id,
    'drop',
    [...sources, ...targets],
    'oneWay',
    true,
  );
  return {
    connectors: [
      primary,
      connector(plan, `${plan.edge.id}_part_02`, 'bridge', ledges),
      connector(plan, `${plan.edge.id}_part_03`, 'bridge', landings),
    ],
    writes: [...supportWrite(ledges, 'bridge'), ...supportWrite(landings, 'bridge')],
    walkCells: [...sources, ...targets],
    doorCells: [],
  };
}

type GeometryBuilder = (plan: TemplatePlacement) => Geometry;

function insideGrid(cell: GridPoint, dims: GridDimensions): boolean {
  return cell.x >= 0 && cell.y >= 0 && cell.z >= 0 &&
    cell.x < dims.x && cell.y < dims.y && cell.z < dims.z;
}

function dropCorridorCells(plan: TemplatePlacement, geometry: Geometry): GridPoint[] {
  const result = new Map<string, GridPoint>();
  const headroom = headroomLayers(plan.agent, plan.units);
  for (const connector of geometry.connectors) {
    if (connector.kind !== 'drop') continue;
    const half = connector.cells.length / 2;
    for (let lane = 0; lane < half; lane += 1) {
      const source = connector.cells[lane] as GridPoint;
      const target = connector.cells[lane + half] as GridPoint;
      const columns = new Set<string>();
      for (const { x, z } of supercoverColumns(source, target)) {
        if (x === source.x && z === source.z) continue;
        columns.add(`${x},${z}`);
      }
      for (const column of columns) {
        const [x, z] = column.split(',').map(Number) as [number, number];
        for (let y = target.y; y < source.y + headroom + 1; y += 1) {
          const cell = { x, y, z };
          result.set(pointKey(cell), cell);
        }
      }
    }
  }
  return [...result.values()];
}

function geometryCells(plan: TemplatePlacement, geometry: Geometry): GridPoint[] {
  const headroom = headroomLayers(plan.agent, plan.units);
  const cells = new Map<string, GridPoint>();
  const add = (cell: GridPoint) => {
    if (!insideGrid(cell, plan.dims)) throw new Error(`Template ${plan.edge.id} writes outside the grid at ${pointKey(cell)}.`);
    cells.set(pointKey(cell), cell);
  };
  for (const write of geometry.writes) add(write.cell);
  for (const cell of [...geometry.walkCells, ...(geometry.enclosureCells ?? [])]) {
    for (let offset = 0; offset < headroom; offset += 1) add({ ...cell, y: cell.y + offset });
  }
  for (const cell of dropCorridorCells(plan, geometry)) add(cell);
  for (const port of [plan.fromPort, plan.toPort]) {
    for (const cell of port.inside) {
      for (let offset = 0; offset < headroom; offset += 1) add({ ...cell, y: cell.y + offset });
    }
  }
  for (const cell of geometry.doorCells) add(cell);
  return [...cells.values()];
}

/**
 * Covered variant: walls on the sides of the walking corridor and a roof over
 * it, with the two port ends left open. Each walk column is treated as a short
 * vertical corridor, so stack ladders and shafts get one continuous enclosure.
 */
function applyCovered(plan: TemplatePlacement, geometry: Geometry): Geometry {
  if (plan.covered !== true) return geometry;
  const headroom = headroomLayers(plan.agent, plan.units);
  const enclosureCells = [...geometry.walkCells, ...(geometry.enclosureCells ?? [])];
  const walkColumns = new Set(enclosureCells.map((cell) => `${cell.x},${cell.z}`));
  const portKeys = new Set([...plan.fromPort.inside, ...plan.toPort.inside].map(pointKey));
  const dropCorridor = new Set(dropCorridorCells(plan, geometry).map(pointKey));
  const drop = geometry.connectors.find((connector) => connector.kind === 'drop');
  const dropSources = drop?.cells.slice(0, drop.cells.length / 2) ?? [];
  const dropSide = dropSources[0] === undefined
    ? undefined
    : dropSources[0].y === plan.from.floorY ? plan.fromPort.side : plan.toPort.side;
  const dropFront = dropSide === 'east' || dropSide === 'south'
    ? Math.max(...dropSources.map((source) => dropSide === 'east' ? source.x : source.z))
    : Math.min(...dropSources.map((source) => dropSide === 'west' ? source.x : source.z));
  const beyondSourceFront = (cell: GridPoint): boolean => {
    if (dropSide === undefined) return false;
    if (dropSide === 'east') return cell.x > dropFront;
    if (dropSide === 'west') return cell.x < dropFront;
    if (dropSide === 'south') return cell.z > dropFront;
    return cell.z < dropFront;
  };
  const writes = [...geometry.writes];
  const written = new Set(writes.map((write) => pointKey(write.cell)));
  const insideZone = (cell: GridPoint): boolean => [plan.from, plan.to].some((zone) =>
    cell.x >= zone.aabb.min.x && cell.x < zone.aabb.max.x &&
    cell.z >= zone.aabb.min.z && cell.z < zone.aabb.max.z);
  const byColumn = new Map<string, GridPoint[]>();
  for (const cell of enclosureCells) {
    const key = `${cell.x},${cell.z}`;
    const column = byColumn.get(key) ?? [];
    column.push(cell);
    byColumn.set(key, column);
  }
  const directions = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }] as const;
  const push = (cell: GridPoint): void => {
    // F-1: a covered drop has no wall or roof face beyond its source aperture.
    if (beyondSourceFront(cell)) return;
    if (dropCorridor.has(pointKey(cell))) return;
    if (insideZone(cell)) return;
    const key = pointKey(cell);
    if (written.has(key)) return;
    written.add(key);
    writes.push({ cell, kind: 'wall' });
  };
  for (const column of byColumn.values()) {
    const sorted = [...column].sort((left, right) => left.y - right.y);
    const low = (sorted[0] as GridPoint).y;
    const high = Math.max((sorted[sorted.length - 1] as GridPoint).y, geometry.enclosureTop ?? Number.NEGATIVE_INFINITY);
    for (const direction of directions) {
      let open = false;
      for (const cell of column) {
        const neighbor = { x: cell.x + direction.x, y: cell.y, z: cell.z + direction.z };
        if (portKeys.has(pointKey(neighbor)) || walkColumns.has(`${neighbor.x},${neighbor.z}`)) {
          open = true;
          break;
        }
      }
      if (open) continue;
      for (let y = low; y <= high + headroom - 1; y += 1) {
        push({ x: (sorted[0] as GridPoint).x + direction.x, y, z: (sorted[0] as GridPoint).z + direction.z });
      }
    }
    const roof = column.find((cell) => cell.y === high) ?? (sorted[sorted.length - 1] as GridPoint);
    push({ x: roof.x, y: high + headroom, z: roof.z });
  }
  // The port cells are the mouths of the closed body. Wall the side of a mouth
  // that lies outside both zones (a corner doorway), so the opening is exactly
  // the corridor cross-section and no exterior jump can slip in diagonally.
  for (const port of [plan.fromPort, plan.toPort]) {
    for (const cell of port.inside) {
      for (const direction of directions) {
        const neighbor = { x: cell.x + direction.x, y: cell.y, z: cell.z + direction.z };
        if (portKeys.has(pointKey(neighbor)) || walkColumns.has(`${neighbor.x},${neighbor.z}`)) continue;
        if (insideZone(neighbor)) continue;
        for (let y = cell.y; y < cell.y + headroom; y += 1) {
          push({ x: neighbor.x, y, z: neighbor.z });
        }
      }
    }
  }
  return { ...geometry, writes };
}

function makeTemplate(
  id: ConnectionTemplate['id'],
  predicate: ConnectionTemplate['applies'],
  baseBuild: GeometryBuilder,
): ConnectionTemplate & { build: GeometryBuilder } {
  const build: GeometryBuilder = (plan) => {
    const effective = withOpeningHeight(plan);
    const geometry = applyCovered(effective, baseBuild(effective));
    return {
      ...geometry,
      connectors: geometry.connectors.map((item) =>
        item.lockId !== undefined || item.shortcut !== undefined
          ? { ...item, doorCells: geometry.doorCells.map((cell) => ({ ...cell })) }
          : item),
    };
  };
  return {
    id,
    applies: predicate,
    footprint(plan) {
      return geometryCells(plan, build(plan)).map((cell) => ({
        min: { ...cell },
        max: { x: cell.x + 1, y: cell.y + 1, z: cell.z + 1 },
      }));
    },
    instantiate(plan, grid) {
      const geometry = build(plan);
      const doors = new Set(geometry.doorCells.map(pointKey));
      for (const write of geometry.writes) {
        if (doors.has(pointKey(write.cell))) continue;
        const existing = grid.get(write.cell);
        const replacesBase = write.cell.y === 0 && existing === 'base' &&
          (write.kind === 'bridge' || write.kind === 'ramp' || write.kind === 'stair' || write.kind === 'wall');
        if (existing !== 'empty' && !replacesBase) {
          throw new Error(`Template ${plan.edge.id} conflicts at ${pointKey(write.cell)} with ${existing}.`);
        }
        grid.set(write.cell, write.kind);
      }
      for (const cell of geometry.doorCells) {
        const existing = grid.get(cell);
        if (existing !== 'empty' && existing !== 'ladder' && existing !== 'shaft') {
          throw new Error(`Template ${plan.edge.id} door conflicts at ${pointKey(cell)}.`);
        }
        grid.set(cell, 'door');
      }
      return geometry.connectors;
    },
    build,
  };
}

function ordinary(edgeKind: MissionEdgeKind): boolean {
  return edgeKind === 'open' || edgeKind === 'locked' || edgeKind === 'shortcut';
}

export function createConnectionTemplates(
  agent: AgentSpec = DEFAULT_AGENT_SPEC,
  units: LayoutUnits = DEFAULT_UNITS,
): readonly (ConnectionTemplate & { build: GeometryBuilder })[] {
  const stackGap = headroomLayers(agent, units) + 1;
  return [
    makeTemplate('bridge', (q) => q.relation === 'adjacent' && q.deltaLayers === 0 && ordinary(q.edgeKind), bridgeGeometry),
    makeTemplate('straightStair', (q) => q.relation === 'adjacent' && q.deltaLayers >= 1 && q.deltaLayers <= GUTTER && ordinary(q.edgeKind), stairGeometry),
    makeTemplate('sideLadder', (q) => q.relation === 'adjacent' && q.deltaLayers >= 2 && ordinary(q.edgeKind), sideLadderGeometry),
    makeTemplate('stackLadder', (q) => q.relation === 'same-column' && q.deltaLayers >= stackGap && ordinary(q.edgeKind), stackLadderGeometry),
    makeTemplate('dropLedge', (q) => q.relation === 'adjacent' && q.deltaLayers > agent.jumpLayers && q.deltaLayers <= agent.maxDropLayers && q.edgeKind === 'oneWay', (plan) => dropGeometry(plan, false)),
    makeTemplate('stackDrop', (q) => q.relation === 'same-column' && q.deltaLayers >= stackGap && q.deltaLayers <= agent.maxDropLayers && q.edgeKind === 'oneWay', (plan) => dropGeometry(plan, true)),
  ];
}

function surfaceStage(plan: TemplatePlacement): number {
  if (plan.edge.kind === 'locked') return plan.to.stage;
  if (plan.edge.kind === 'shortcut') {
    return plan.edge.opensFrom === plan.from.id ? plan.from.stage : plan.to.stage;
  }
  if (plan.edge.kind === 'oneWay') return plan.from.stage;
  return Math.max(plan.from.stage, plan.to.stage);
}

function surfacesForCells(cells: GridPoint[], stage: number, ownerId: string): CoarseSurface[] {
  const byHeight = new Map<number, GridPoint[]>();
  for (const cell of cells) {
    const group = byHeight.get(cell.y) ?? [];
    group.push(cell);
    byHeight.set(cell.y, group);
  }
  return [...byHeight.entries()].map(([y, group]) => ({
    y,
    stage,
    ownerId,
    aabb: {
      min: {
        x: Math.min(...group.map((cell) => cell.x)),
        y,
        z: Math.min(...group.map((cell) => cell.z)),
      },
      max: {
        x: Math.max(...group.map((cell) => cell.x)) + 1,
        y: y + 1,
        z: Math.max(...group.map((cell) => cell.z)) + 1,
      },
    },
  }));
}

/**
 * G_min steps between the two port-inside standing cells (lane 0), per template
 * shape. A unit test measures the same distance on a real traversal graph.
 */
export function templateWalkSteps(id: ConnectionTemplate['id'], deltaLayers: number): number {
  switch (id) {
    case 'bridge':
    case 'straightStair':
      return GUTTER + 1;
    case 'sideLadder':
      return GUTTER + deltaLayers;
    case 'stackLadder':
      return deltaLayers + 2;
    case 'dropLedge':
    case 'stackDrop':
      return 3;
  }
}

export function placeTemplate(
  template: ConnectionTemplate & { build: GeometryBuilder },
  placement: TemplatePlacement,
): PlacedConnection {
  placement = withOpeningHeight(placement);
  const geometry = template.build(placement);
  const cells = geometryCells(placement, geometry);
  const portCells = new Set<string>();
  const portCodes = new Set<number>();
  for (const port of [placement.fromPort, placement.toPort]) {
    for (const cell of port.inside) {
      for (let offset = 0; offset < headroomLayers(placement.agent, placement.units); offset += 1) {
        const covered = { ...cell, y: cell.y + offset };
        portCells.add(pointKey(covered));
        portCodes.add(cellCode(covered, placement.dims));
      }
    }
  }
  const stage = surfaceStage(placement);
  const geometryStage = placement.edge.kind === 'locked' ? placement.from.stage : stage;
  const bodyWalkSurfaces = placement.edge.kind === 'oneWay'
    ? (() => {
      const drop = geometry.connectors.find((candidate) => candidate.kind === 'drop');
      const half = (drop?.cells.length ?? 0) / 2;
      const targets = new Set((drop?.cells.slice(half) ?? []).map(pointKey));
      return [
        ...surfacesForCells(geometry.walkCells.filter((cell) => !targets.has(pointKey(cell))), placement.from.stage, placement.edge.id),
        ...surfacesForCells(geometry.walkCells.filter((cell) => targets.has(pointKey(cell))), placement.to.stage, placement.edge.id),
      ];
    })()
    : surfacesForCells(geometry.walkCells, geometryStage, placement.edge.id);
  const fromPortSurfaces = surfacesForCells(placement.fromPort.inside, placement.from.stage, placement.edge.id);
  const toPortSurfaces = surfacesForCells(placement.toPort.inside, placement.to.stage, placement.edge.id);
  const walkSurfaces = [
    ...bodyWalkSurfaces,
    ...fromPortSurfaces,
    ...toPortSurfaces,
  ];
  const walkKeys = new Set(geometry.walkCells.map(pointKey));
  // Only the top of each solid column can be stood on; intermediate tops are
  // covered by the column itself and never carry headroom.
  const solidTops = new Map<string, GridPoint>();
  for (const write of geometry.writes) {
    if (write.kind === 'ladder' || write.kind === 'shaft') continue;
    const top = { x: write.cell.x, y: write.cell.y + 1, z: write.cell.z };
    // A solid whose top is already a walking surface keeps the template stage.
    if (walkKeys.has(pointKey(top))) continue;
    const key = `${top.x},${top.z}`;
    const current = solidTops.get(key);
    if (current === undefined || top.y > current.y) solidTops.set(key, top);
  }
  const solidSurfaces = surfacesForCells([...solidTops.values()], 0, placement.edge.id);
  // A door is a filled column: its standing face is the actual shared column top.
  let doorSurfaces: CoarseSurface[] = [];
  if (geometry.doorCells.length > 0) {
    const columns = new Map<string, GridPoint>();
    for (const cell of geometry.doorCells) {
      const key = `${cell.x},${cell.z}`;
      const current = columns.get(key);
      if (current === undefined || cell.y >= current.y) {
        columns.set(key, { x: cell.x, y: cell.y + 1, z: cell.z });
      }
    }
    doorSurfaces = surfacesForCells([...columns.values()], 0, placement.edge.id);
  }
  const columnSurfaces: CoarseColumnSurface[] = [];
  const addColumns = (
    kind: CoarseColumnSurface['kind'],
    cells: readonly GridPoint[],
    standingOffset: number,
    guaranteedTop?: (base: number) => number,
  ): void => {
    const columns = new Map<string, GridPoint[]>();
    for (const cell of cells) {
      const key = `${cell.x},${cell.z}`;
      const column = columns.get(key) ?? [];
      column.push(cell);
      columns.set(key, column);
    }
    for (const column of columns.values()) {
      const first = column[0] as GridPoint;
      const base = Math.min(...column.map((cell) => cell.y));
      const y = base + standingOffset;
      const yTop = guaranteedTop?.(base) ?? Math.max(...column.map((cell) => cell.y)) + standingOffset;
      columnSurfaces.push({
        kind,
        y,
        yTop,
        stage: kind === 'door' ? 0 : geometryStage,
        ownerId: placement.edge.id,
        aabb: {
          min: { x: first.x, y, z: first.z },
          max: { x: first.x + 1, y: yTop + 1, z: first.z + 1 },
        },
      });
    }
  };
  for (const connector of geometry.connectors) {
    if (connector.kind === 'ladder' || connector.kind === 'shaft') addColumns(connector.kind, connector.cells, 0);
  }
  addColumns('door', geometry.doorCells, 1);
  const bounds = {
    min: { x: Number.POSITIVE_INFINITY, y: Number.POSITIVE_INFINITY, z: Number.POSITIVE_INFINITY },
    max: { x: Number.NEGATIVE_INFINITY, y: Number.NEGATIVE_INFINITY, z: Number.NEGATIVE_INFINITY },
  };
  const cellCodeList: number[] = [];
  for (const cell of cells) {
    bounds.min.x = Math.min(bounds.min.x, cell.x);
    bounds.min.y = Math.min(bounds.min.y, cell.y);
    bounds.min.z = Math.min(bounds.min.z, cell.z);
    bounds.max.x = Math.max(bounds.max.x, cell.x + 1);
    bounds.max.y = Math.max(bounds.max.y, cell.y + 1);
    bounds.max.z = Math.max(bounds.max.z, cell.z + 1);
    cellCodeList.push(cellCode(cell, placement.dims));
  }
  const obstacleCells = new Map<string, CoarseObstacle>();
  const addObstacle = (cell: GridPoint, door = false): void => {
    obstacleCells.set(pointKey(cell), {
      minX: cell.x,
      minY: cell.y,
      minZ: cell.z,
      maxX: cell.x + 1,
      maxY: cell.y + 1,
      maxZ: cell.z + 1,
      ...(door ? { door: true } : {}),
    });
  };
  const doorKeys = new Set(geometry.doorCells.map(pointKey));
  for (const write of geometry.writes) {
    if (write.kind === 'ladder' || write.kind === 'shaft' || doorKeys.has(pointKey(write.cell))) continue;
    addObstacle(write.cell);
  }
  for (const cell of geometry.doorCells) addObstacle(cell, true);
  return {
    template,
    placement,
    footprint: cells.map((cell) => ({
      min: { ...cell },
      max: { x: cell.x + 1, y: cell.y + 1, z: cell.z + 1 },
    })),
    cells,
    aabb: bounds,
    cellKeys: new Set(cells.map(pointKey)),
    cellCodeList,
    cellCodes: new Set(cellCodeList),
    portCells,
    portCodes,
    walkSurfaces,
    bodyWalkSurfaces,
    fromPortSurfaces,
    toPortSurfaces,
    covered: placement.covered === true,
    solidSurfaces,
    doorSurfaces,
    columnSurfaces,
    doorCells: geometry.doorCells,
    connectors: geometry.connectors,
    obstacles: [...obstacleCells.values()],
    walkSteps: templateWalkSteps(template.id, placement.deltaLayers),
    stage,
  };
}

export function instantiatePlacedConnection(placed: PlacedConnection, grid: VoxelGrid): Connector[] {
  return placed.template.instantiate(placed.placement, grid);
}

/** Rebuild the cached geometry when R3-4 changes a template's covered variant. */
export function connectionWithCoverage(
  placed: PlacedConnection,
  covered: boolean,
  openingHeight = placed.placement.openingHeight,
): PlacedConnection {
  if (placed.covered === covered && placed.placement.covered === covered &&
    placed.placement.openingHeight === openingHeight) return placed;
  const template = placed.template as ConnectionTemplate & { build: GeometryBuilder };
  return placeTemplate(template, { ...placed.placement, covered, openingHeight });
}
