import type { MissionEdge } from '../core';

/**
 * R4-2: the cover assumption used during the embed search. A template is
 * covered when one of its ends sits in a stage >= 1 zone and that end has no
 * gate, because an ungated opening into a lock zone is the route the flood
 * must be able to seal. Gates live on the target end of locked and shortcut
 * edges, so their target end never forces cover on its own.
 */
export function searchCovered(
  edge: MissionEdge,
  fromStage: number,
  toStage: number,
): boolean {
  if (edge.kind === 'locked') return fromStage >= 1;
  if (edge.kind === 'shortcut') {
    const ungatedStage = edge.opensFrom === edge.to ? toStage : fromStage;
    return ungatedStage >= 1;
  }
  return fromStage >= 1 || toStage >= 1;
}
