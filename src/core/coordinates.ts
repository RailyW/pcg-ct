import type { GridPoint, LayoutUnits, WorldPoint } from './layout';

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
