import type { GridPoint, LayoutUnits, WorldPoint, Zone } from './layout';

export const DEFAULT_UNITS: Readonly<LayoutUnits> = Object.freeze({
  cellSize: 1,
  layerHeight: 0.5,
  up: 'Y',
});

/** Grid coordinates address grid boundaries. */
export function gridToWorld(
  point: GridPoint,
  units: LayoutUnits = DEFAULT_UNITS,
): WorldPoint {
  return {
    x: point.x * units.cellSize,
    y: point.y * units.layerHeight,
    z: point.z * units.cellSize,
  };
}

export function cellCenterToWorld(
  cell: GridPoint,
  units: LayoutUnits = DEFAULT_UNITS,
): WorldPoint {
  return gridToWorld({ x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }, units);
}

export function worldToGrid(
  point: WorldPoint,
  units: LayoutUnits = DEFAULT_UNITS,
): GridPoint {
  return {
    x: point.x / units.cellSize,
    y: point.y / units.layerHeight,
    z: point.z / units.cellSize,
  };
}

/** The standing cell at the centre of a zone's plot; the single anchor shared by generation and validation. */
export function zoneAnchor(zone: Zone): GridPoint {
  return {
    x: Math.floor((zone.aabb.min.x + zone.aabb.max.x - 1) / 2),
    y: zone.floorY,
    z: Math.floor((zone.aabb.min.z + zone.aabb.max.z - 1) / 2),
  };
}
