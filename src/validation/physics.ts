import { DEFAULT_UNITS } from '../core';
import type { AgentSpec, LayoutUnits } from '../core';

export function headroomLayers(agent: AgentSpec, units: LayoutUnits = DEFAULT_UNITS): number {
  return Math.ceil(agent.height / units.layerHeight);
}

export function stackGapLayers(agent: AgentSpec, units: LayoutUnits = DEFAULT_UNITS): number {
  return headroomLayers(agent, units) + 1;
}

export function reach(
  dropLayers: number,
  agent: AgentSpec,
  units: LayoutUnits = DEFAULT_UNITS,
): number {
  const drop = Math.max(0, dropLayers) * units.layerHeight;
  const timeUp = Math.sqrt((2 * agent.jumpHeight) / agent.gravity);
  const timeDown = Math.sqrt((2 * (agent.jumpHeight + drop)) / agent.gravity);
  return Math.ceil((agent.moveSpeed / units.cellSize) * (timeUp + timeDown)) + 1;
}
