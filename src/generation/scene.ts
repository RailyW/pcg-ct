import type { Marker } from '../core';
import type { ValidationScene } from '../validation';
import { createMissionMarkers } from './markers';
import type { GenContext } from './types';

export function validationScene(ctx: GenContext, markers?: Marker[]): ValidationScene {
  return {
    dims: ctx.dims,
    grid: ctx.grid,
    zones: ctx.zones,
    connectors: ctx.connectors,
    locks: ctx.locks,
    markers: markers ?? (ctx.markers.length > 0 ? ctx.markers : createMissionMarkers(ctx)),
    agent: ctx.agent,
    mission: ctx.mission,
  };
}
