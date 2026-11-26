import type { GridPoint, Marker, Zone } from '../core';
import type { GenContext, GenerationPass } from './types';

function markerPosition(ctx: GenContext, zone: Zone): GridPoint {
  const rng = ctx.rng.fork('markers').fork(zone.id);
  const centerX = (zone.aabb.min.x + zone.aabb.max.x - 1) / 2;
  const centerZ = (zone.aabb.min.z + zone.aabb.max.z - 1) / 2;
  const candidates: GridPoint[] = [];
  for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
    for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
      const point = { x, y: zone.floorY, z };
      if (ctx.grid.get(point) !== 'empty') continue;
      if (ctx.grid.get({ x, y: point.y - 1, z }) === 'empty') continue;
      let headroom = true;
      for (let offset = 1; offset < 4; offset += 1) {
        if (point.y + offset >= ctx.dims.y || ctx.grid.get({ x, y: point.y + offset, z }) !== 'empty') {
          headroom = false;
          break;
        }
      }
      if (headroom) candidates.push(point);
    }
  }
  const randomRank = new Map(candidates.map((point) => {
    const key = `${point.x},${point.y},${point.z}`;
    return [key, rng.fork(key).next()];
  }));
  candidates.sort((left, right) =>
    Math.abs(left.x - centerX) + Math.abs(left.z - centerZ) - Math.abs(right.x - centerX) - Math.abs(right.z - centerZ) ||
    (randomRank.get(`${left.x},${left.y},${left.z}`) as number) - (randomRank.get(`${right.x},${right.y},${right.z}`) as number) ||
    left.z - right.z || left.x - right.x,
  );
  return candidates[0] ?? { x: Math.floor(centerX), y: zone.floorY, z: Math.floor(centerZ) };
}

export function createMissionMarkers(ctx: GenContext): Marker[] {
  const entrance = ctx.mission.nodes.find((node) => node.role === 'entrance');
  const goal = ctx.mission.nodes.find((node) => node.role === 'goal');
  const markers: Marker[] = [];
  if (entrance !== undefined) {
    const zone = ctx.zones.find((candidate) => candidate.id === entrance.id);
    if (zone !== undefined) markers.push({ id: 'marker_entrance', kind: 'entrance', position: markerPosition(ctx, zone) });
  }
  if (goal !== undefined) {
    const zone = ctx.zones.find((candidate) => candidate.id === goal.id);
    if (zone !== undefined) markers.push({ id: 'marker_goal', kind: 'goal', position: markerPosition(ctx, zone) });
  }
  for (const missionNode of ctx.mission.nodes) {
    if (missionNode.role !== 'key') continue;
    const zone = ctx.zones.find((candidate) => candidate.id === missionNode.id);
    if (zone !== undefined) markers.push({
      id: `marker_key_${missionNode.id}`,
      kind: 'key',
      keyId: missionNode.id,
      position: markerPosition(ctx, zone),
    });
  }
  const excluded = new Set([entrance?.id, goal?.id, ...ctx.mission.nodes.filter((node) => node.role === 'key').map((node) => node.id)]);
  const poiZones = ctx.zones.filter((zone) => !excluded.has(zone.id));
  for (let index = 0; index < Math.min(ctx.params.poiCount, poiZones.length); index += 1) {
    const zone = poiZones[(index * 2) % poiZones.length] as Zone;
    markers.push({
      id: `marker_poi_${String(index + 1).padStart(2, '0')}`,
      kind: 'poi',
      position: markerPosition(ctx, zone),
    });
  }
  return markers;
}

export const markersPass: GenerationPass = {
  id: 'markers',
  run(ctx): void {
    ctx.markers = createMissionMarkers(ctx);
  },
};
