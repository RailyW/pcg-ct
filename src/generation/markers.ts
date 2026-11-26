import type { GridPoint, Marker, Zone } from '../core';
import { headroomLayers } from '../validation/physics';
import { pointKey } from './templates';
import type { GenContext, GenerationPass } from './types';

function markerPosition(ctx: GenContext, zone: Zone): GridPoint {
  const ports = new Set<string>();
  for (const connection of ctx.connections.values()) {
    for (const port of [connection.placement.fromPort, connection.placement.toPort]) {
      if (port.zoneId !== zone.id) continue;
      for (const cell of port.inside) ports.add(pointKey(cell));
    }
  }
  const candidates: GridPoint[] = [];
  for (let z = zone.aabb.min.z + 1; z < zone.aabb.max.z - 1; z += 1) {
    for (let x = zone.aabb.min.x + 1; x < zone.aabb.max.x - 1; x += 1) {
      const point = { x, y: zone.floorY, z };
      if (ports.has(pointKey(point)) || ctx.grid.get(point) !== 'empty' ||
        ctx.grid.get({ x, y: point.y - 1, z }) === 'empty') continue;
      let clear = true;
      for (let offset = 0; offset < headroomLayers(ctx.agent); offset += 1) {
        if (ctx.grid.get({ x, y: point.y + offset, z }) !== 'empty') clear = false;
      }
      if (clear) candidates.push(point);
    }
  }
  if (candidates.length === 0) throw new Error(`Zone ${zone.id} has no interior marker cell.`);
  const rng = ctx.rng.fork('markers').fork(zone.id);
  return candidates[rng.int(0, candidates.length)] as GridPoint;
}

export function createMissionMarkers(ctx: GenContext): Marker[] {
  const entrance = ctx.mission.nodes.find((node) => node.role === 'entrance');
  const goal = ctx.mission.nodes.find((node) => node.role === 'goal');
  const markers: Marker[] = [];
  for (const [node, id, kind] of [
    [entrance, 'marker_entrance', 'entrance'],
    [goal, 'marker_goal', 'goal'],
  ] as const) {
    if (node === undefined) continue;
    const zone = ctx.zones.find((candidate) => candidate.id === node.id);
    if (zone !== undefined) markers.push({ id, kind, position: markerPosition(ctx, zone) });
  }
  for (const node of ctx.mission.nodes) {
    if (node.role !== 'key') continue;
    const zone = ctx.zones.find((candidate) => candidate.id === node.id);
    if (zone !== undefined) markers.push({
      id: `marker_key_${node.id}`,
      kind: 'key',
      keyId: node.id,
      position: markerPosition(ctx, zone),
    });
  }
  const excluded = new Set([entrance?.id, goal?.id, ...ctx.mission.nodes.filter((node) => node.role === 'key').map((node) => node.id)]);
  const poiZones = ctx.zones.filter((zone) => !excluded.has(zone.id));
  for (let index = 0; index < Math.min(ctx.params.poiCount, poiZones.length); index += 1) {
    const zone = poiZones[(index * 2) % poiZones.length] as Zone;
    markers.push({ id: `marker_poi_${String(index + 1).padStart(2, '0')}`, kind: 'poi', position: markerPosition(ctx, zone) });
  }
  return markers;
}

export const markersPass: GenerationPass = {
  id: 'markers',
  run(ctx: GenContext): void {
    ctx.markers = createMissionMarkers(ctx);
  },
};
