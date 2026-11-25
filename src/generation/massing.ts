import type { Zone } from '../core';

export { embedPass, embedPass as massingPass } from './embed';

export function sameZoneFootprint(left: Zone, right: Zone): boolean {
  return left.aabb.min.x === right.aabb.min.x && left.aabb.max.x === right.aabb.max.x &&
    left.aabb.min.z === right.aabb.min.z && left.aabb.max.z === right.aabb.max.z;
}
