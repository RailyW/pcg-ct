import { DEFAULT_UNITS } from '../core';
import type { AgentSpec, LayoutUnits } from '../core';

export function headroomLayers(agent: AgentSpec, units: LayoutUnits = DEFAULT_UNITS): number {
  return Math.ceil(agent.height / units.layerHeight);
}

export function stackGapLayers(agent: AgentSpec, units: LayoutUnits = DEFAULT_UNITS): number {
  return headroomLayers(agent, units) + 1;
}

const reachCache = new WeakMap<AgentSpec, Map<LayoutUnits, Map<number, number>>>();

/**
 * Horizontal reach for a given drop, in grid cells. The result only depends on
 * (dropLayers, agent, units), so it is memoized; every caller still goes through
 * this single implementation.
 */
export function reach(
  dropLayers: number,
  agent: AgentSpec,
  units: LayoutUnits = DEFAULT_UNITS,
): number {
  let byUnits = reachCache.get(agent);
  if (byUnits === undefined) {
    byUnits = new Map();
    reachCache.set(agent, byUnits);
  }
  let byDrop = byUnits.get(units);
  if (byDrop === undefined) {
    byDrop = new Map();
    byUnits.set(units, byDrop);
  }
  const cached = byDrop.get(dropLayers);
  if (cached !== undefined) return cached;
  const drop = Math.max(0, dropLayers) * units.layerHeight;
  const timeUp = Math.sqrt((2 * agent.jumpHeight) / agent.gravity);
  const timeDown = Math.sqrt((2 * (agent.jumpHeight + drop)) / agent.gravity);
  const value = Math.ceil((agent.moveSpeed / units.cellSize) * (timeUp + timeDown)) + 1;
  byDrop.set(dropLayers, value);
  return value;
}