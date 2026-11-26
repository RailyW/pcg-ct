import type { Connector, GridPoint, Marker, Zone } from './layout';

export const DOOR_LAYERS = 4;

function horizontalDistance(left: GridPoint, right: GridPoint): number {
  return Math.abs(left.x - right.x) + Math.abs(left.z - right.z);
}

function insideZoneFloor(cell: GridPoint, zone: Zone): boolean {
  return cell.y === zone.floorY && cell.x >= zone.aabb.min.x && cell.x < zone.aabb.max.x &&
    cell.z >= zone.aabb.min.z && cell.z < zone.aabb.max.z;
}

function connectorStandingCells(connector: Connector): GridPoint[] {
  if (connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') {
    return connector.cells;
  }
  return connector.cells.map((cell) => ({ ...cell, y: cell.y + 1 }));
}

function portCellsForZone(connector: Connector, zone: Zone): GridPoint[] {
  const result = new Map<string, GridPoint>();
  for (const standing of connectorStandingCells(connector)) {
    if (standing.y !== zone.floorY) continue;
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

export function shortcutDoorBase(connector: Connector, zones: readonly Zone[] = []): GridPoint | undefined {
  if (connector.shortcut === undefined) return undefined;
  const target = zones.find((zone) => zone.id === connector.to);
  if (target !== undefined) {
    const outside = connectorStandingCells(connector).find((cell) => cell.y === target.floorY &&
      portCellsForZone(connector, target).some((port) => horizontalDistance(cell, port) === 1));
    if (outside !== undefined) return outside;
  }
  const cells = connectorStandingCells(connector);
  if (cells.length === 0) return undefined;
  if (connector.kind === 'ladder' || connector.kind === 'shaft') {
    return cells.reduce((lowest, cell) => cell.y < lowest.y ? cell : lowest, cells[0] as GridPoint);
  }
  return cells.at(-1);
}

export function shortcutDoorCells(connector: Connector, zones: readonly Zone[] = []): GridPoint[] {
  const target = zones.find((zone) => zone.id === connector.to);
  if (target !== undefined) {
    const ports = portCellsForZone(connector, target);
    const bases = [
      ...connectorStandingCells(connector).filter((cell) => cell.y === target.floorY &&
        ports.some((port) => horizontalDistance(cell, port) === 1)),
      ...ports,
    ];
    return bases.flatMap((base) => Array.from({ length: DOOR_LAYERS }, (_, offset) => ({
      x: base.x,
      y: base.y + offset,
      z: base.z,
    })));
  }
  const base = shortcutDoorBase(connector, zones);
  return base === undefined ? [] : Array.from({ length: DOOR_LAYERS }, (_, offset) => ({
    x: base.x,
    y: base.y + offset,
    z: base.z,
  }));
}

export function isKeyPickupCell(cell: GridPoint, keyMarker: Marker): boolean {
  return keyMarker.kind === 'key' && cell.x === keyMarker.position.x &&
    cell.y === keyMarker.position.y && cell.z === keyMarker.position.z;
}

export function canOpenShortcut(cell: GridPoint, connector: Connector, zones: readonly Zone[]): boolean {
  if (connector.shortcut === undefined) return false;
  const zone = zones.find((candidate) => candidate.id === connector.shortcut?.opensFrom);
  if (zone === undefined) return false;
  for (const port of portCellsForZone(connector, zone)) {
    if (cell.x === port.x && cell.y === port.y && cell.z === port.z) return true;
    if (horizontalDistance(cell, port) === 1 && insideZoneFloor(cell, zone)) return true;
  }
  return false;
}
