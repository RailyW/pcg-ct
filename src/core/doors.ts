import type { Connector, GridPoint } from './layout';

export const DOOR_LAYERS = 4;

/** Door cells for horizontal shortcuts are derived from the realized entrance. */
export function shortcutDoorBase(connector: Connector): GridPoint | undefined {
  if (connector.shortcut === undefined || connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop') return undefined;
  const first = connector.cells[0];
  return first === undefined ? undefined : { x: first.x, y: first.y + 1, z: first.z };
}

export function shortcutDoorCells(connector: Connector): GridPoint[] {
  const base = shortcutDoorBase(connector);
  if (base === undefined) return [];
  return Array.from({ length: DOOR_LAYERS }, (_, offset) => ({ x: base.x, y: base.y + offset, z: base.z }));
}
