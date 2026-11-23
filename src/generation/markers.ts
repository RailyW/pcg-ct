import type { Marker, Zone } from '../core';
import type { GenContext, GenerationPass } from './types';

function markerPosition(ctx: GenContext, zone: Zone): Marker['position'] {
  const rng = ctx.rng.fork('markers').fork(zone.id);
  return {
    x: rng.int(zone.aabb.min.x, zone.aabb.max.x),
    y: zone.floorY,
    z: rng.int(zone.aabb.min.z, zone.aabb.max.z),
  };
}

export const markersPass: GenerationPass = {
  id: 'markers',
  run(ctx): void {
    const entrance = ctx.zones[0];
    if (entrance === undefined) throw new Error('Markers require an entrance zone.');
    const goal = [...ctx.zones].sort(
      (left, right) => right.floorY - left.floorY || left.id.localeCompare(right.id),
    )[0];
    if (goal === undefined) throw new Error('Markers require a goal zone.');

    ctx.markers.push({ id: 'marker_entrance', kind: 'entrance', position: markerPosition(ctx, entrance) });
    ctx.markers.push({ id: 'marker_goal', kind: 'goal', position: markerPosition(ctx, goal) });

    const poiZones = ctx.zones.filter((zone) => zone.id !== entrance.id && zone.id !== goal.id);
    for (let index = 0; index < Math.min(ctx.params.poiCount, poiZones.length); index += 1) {
      const zone = poiZones[(index * 2) % poiZones.length] as Zone;
      ctx.markers.push({
        id: `marker_poi_${String(index + 1).padStart(2, '0')}`,
        kind: 'poi',
        position: markerPosition(ctx, zone),
      });
    }
  },
};
