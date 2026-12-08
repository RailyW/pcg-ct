import { DEFAULT_UNITS } from './coordinates';
import { DEFAULT_AGENT_SPEC } from './layout';
import type { Connector, GridPoint, Marker, Zone } from './layout';

const DEFAULT_STEP_LAYERS = Math.ceil(DEFAULT_AGENT_SPEC.stepHeight / DEFAULT_UNITS.layerHeight);

export const DOOR_LAYERS = 4;

/** Every voxel in one door column, from its standable base to the opening top. */
export function doorColumn(base: GridPoint, targetFloorY: number, openingHeight: number): GridPoint[] {
  const top = targetFloorY + openingHeight - 1;
  return Array.from({ length: Math.max(0, top - base.y + 1) }, (_, offset) => ({
    x: base.x,
    y: base.y + offset,
    z: base.z,
  }));
}

function horizontalDistance(left: GridPoint, right: GridPoint): number {
  return Math.abs(left.x - right.x) + Math.abs(left.z - right.z);
}

function insideZoneFloor(cell: GridPoint, zone: Zone): boolean {
  return cell.y === zone.floorY && cell.x >= zone.aabb.min.x && cell.x < zone.aabb.max.x &&
    cell.z >= zone.aabb.min.z && cell.z < zone.aabb.max.z;
}

function connectorStandingCells(connector: Connector): GridPoint[] {
  const cells = connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop'
    ? connector.cells
    : connector.cells.map((cell) => ({ ...cell, y: cell.y + 1 }));
  return connector.endpoints === undefined ? cells : [...cells, connector.endpoints.lower, connector.endpoints.upper];
}

function portCellsForZone(connector: Connector, zone: Zone, stepLayers = DEFAULT_STEP_LAYERS): GridPoint[] {
  const result = new Map<string, GridPoint>();
  for (const standing of connectorStandingCells(connector)) {
    if (Math.abs(standing.y - zone.floorY) > stepLayers) continue;
    for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
      for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
        if (x !== zone.aabb.min.x && x !== zone.aabb.max.x - 1 &&
          z !== zone.aabb.min.z && z !== zone.aabb.max.z - 1) continue;
        const port = { x, y: zone.floorY, z };
        if (horizontalDistance(standing, port) === 1) result.set(`${x},${standing.y},${z}`, port);
      }
    }
  }
  return [...result.values()];
}

export function shortcutDoorBase(
  connector: Connector,
  zones: readonly Zone[] = [],
  stepLayers = DEFAULT_STEP_LAYERS,
): GridPoint | undefined {
  if (connector.shortcut === undefined) return undefined;
  const target = zones.find((zone) => zone.id === connector.to);
  if (target !== undefined) {
    const outside = connectorStandingCells(connector).find((cell) => Math.abs(cell.y - target.floorY) <= stepLayers &&
      portCellsForZone(connector, target, stepLayers).some((port) => horizontalDistance(cell, port) === 1));
    if (outside !== undefined) return outside;
  }
  const cells = connectorStandingCells(connector);
  if (cells.length === 0) return undefined;
  if (connector.kind === 'ladder' || connector.kind === 'shaft') {
    return cells.reduce((lowest, cell) => cell.y < lowest.y ? cell : lowest, cells[0] as GridPoint);
  }
  return cells.at(-1);
}

export function shortcutDoorCells(
  connector: Connector,
  zones: readonly Zone[] = [],
  stepLayers = DEFAULT_STEP_LAYERS,
  parts: readonly Connector[] = [connector],
): GridPoint[] {
  // Generated connectors carry the exact template output. The derivation below
  // remains only for legacy/hand-authored layouts without that metadata.
  if (connector.doorCells !== undefined) return connector.doorCells.map((cell) => ({ ...cell }));
  const target = zones.find((zone) => zone.id === connector.to);
  if (target !== undefined) {
    const sources = parts.length > 0 ? parts : [connector];
    const ports = [...new Map(sources.flatMap((part) => portCellsForZone(part, target, stepLayers))
      .map((cell) => [`${cell.x},${cell.y},${cell.z}`, cell] as const)).values()];
    const bases = [
      ...sources.flatMap((part) => connectorStandingCells(part))
        .filter((cell) => Math.abs(cell.y - target.floorY) <= stepLayers &&
          ports.some((port) => horizontalDistance(cell, port) === 1))
        .map((cell) => ({ ...cell })),
      ...ports,
    ];
    return bases.flatMap((base) => doorColumn(base, target.floorY, DOOR_LAYERS));
  }
  const base = shortcutDoorBase(connector, zones, stepLayers);
  return base === undefined ? [] : doorColumn(base, base.y, DOOR_LAYERS);
}

export function isKeyPickupCell(cell: GridPoint, keyMarker: Marker): boolean {
  return keyMarker.kind === 'key' && cell.x === keyMarker.position.x &&
    cell.y === keyMarker.position.y && cell.z === keyMarker.position.z;
}

export function shortcutOpeningCells(
  connector: Connector,
  zones: readonly Zone[],
  stepLayers = DEFAULT_STEP_LAYERS,
  parts: readonly Connector[] = [connector],
): GridPoint[] {
  if (connector.shortcut === undefined) return [];
  const zone = zones.find((candidate) => candidate.id === connector.shortcut?.opensFrom);
  if (zone === undefined) return [];
  const sources = parts.length > 0 ? parts : [connector];
  const seen = new Set<string>();
  const cells: GridPoint[] = [];
  const pushUnique = (cell: GridPoint): void => {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (seen.has(key)) return;
    seen.add(key);
    cells.push(cell);
  };
  for (const part of sources) {
    for (const port of portCellsForZone(part, zone, stepLayers)) {
      pushUnique(port);
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const neighbor = { x: port.x + dx, y: port.y, z: port.z + dz };
        if (insideZoneFloor(neighbor, zone)) pushUnique(neighbor);
      }
    }
  }
  return cells;
}

export function canOpenShortcut(
  cell: GridPoint,
  connector: Connector,
  zones: readonly Zone[],
  stepLayers = DEFAULT_STEP_LAYERS,
  parts: readonly Connector[] = [connector],
): boolean {
  if (connector.shortcut === undefined) return false;
  const zone = zones.find((candidate) => candidate.id === connector.shortcut?.opensFrom);
  if (zone === undefined) return false;
  const sources = parts.length > 0 ? parts : [connector];
  const ports = [...new Map(sources.flatMap((part) => portCellsForZone(part, zone, stepLayers))
    .map((port) => [`${port.x},${port.y},${port.z}`, port] as const)).values()];
  for (const port of ports) {
    if (cell.x === port.x && cell.y === port.y && cell.z === port.z) return true;
    if (horizontalDistance(cell, port) === 1 && insideZoneFloor(cell, zone)) return true;
  }
  return false;
}
