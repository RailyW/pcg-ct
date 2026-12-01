import { Vector3 } from 'three';
import { expect } from 'vitest';
import { CapsuleController, markerFeetPosition } from '../../src/app/walker';
import { buildPreviewScene } from '../../src/app/preview-scene';
import { CollisionWorld } from '../../src/app/collision-world';
import type { Connector, DioramaLayout, GridPoint, Zone } from '../../src/core';
import { verticalEndpoints } from '../../src/meshing';

const worldCache = new WeakMap<DioramaLayout, Partial<Record<'open' | 'closed', CollisionWorld>>>();

/** Closed door groups by default, optionally opened to test connector traversal. */
export function buildWorld(layout: DioramaLayout, openDoors = true): CollisionWorld {
  const key = openDoors ? 'open' : 'closed';
  const cached = worldCache.get(layout)?.[key];
  if (cached !== undefined) return cached;
  const scene = buildPreviewScene(layout);
  const world = new CollisionWorld(layout, scene.bundle, scene.doors, scene.wallCells);
  if (openDoors) {
    for (const lock of layout.locks) world.setLockOpen(lock.id, true);
    for (const connector of layout.connectors) {
      if (connector.shortcut !== undefined) world.setShortcutOpen(connector.id, true);
    }
  }
  const states = worldCache.get(layout) ?? {};
  states[key] = world;
  worldCache.set(layout, states);
  return world;
}

export function settle(controller: CapsuleController, frames = 120): void {
  for (let index = 0; index < frames; index += 1) {
    controller.update(1 / 60, { direction: new Vector3(), jump: false });
  }
}

export function spawnOnSurface(controller: CapsuleController, cell: GridPoint, layout: DioramaLayout): void {
  const feet = markerFeetPosition({ x: cell.x, y: cell.y + 1, z: cell.z }, layout);
  feet.y = controller.surfaceHeight(feet.x, feet.z, feet.y) ?? feet.y;
  controller.spawn(feet);
  settle(controller, 30);
}

export function followPath(controller: CapsuleController, layout: DioramaLayout, cells: GridPoint[], label = ''): void {
  spawnOnSurface(controller, cells[0] as GridPoint, layout);
  for (const cell of cells.slice(1)) {
    const target = markerFeetPosition({ x: cell.x, y: cell.y + 1, z: cell.z }, layout);
    let reached = false;
    for (let frame = 0; frame < 180; frame += 1) {
      const feet = controller.feet;
      const direction = target.clone().sub(feet);
      direction.y = 0;
      if (direction.length() < 0.11) {
        reached = true;
        break;
      }
      controller.update(1 / 60, { direction: direction.normalize(), jump: false });
      expect(controller.respawns).toBe(0);
    }
    expect(reached, `${label} capsule could not reach ${JSON.stringify(cell)} from ${JSON.stringify(controller.feet)}`).toBe(true);
  }
  settle(controller);
  expect(controller.grounded, `${label} did not finish grounded at ${JSON.stringify(controller.feet)} climbing=${controller.climbing}`).toBe(true);
}

export function traverseDrop(layout: DioramaLayout, connector: Connector): void {
  const half = connector.cells.length / 2;
  const source = connector.cells[0] as GridPoint;
  const target = connector.cells[half] as GridPoint;
  const controller = new CapsuleController(layout, buildWorld(layout, true));
  spawnOnSurface(controller, { ...source, y: source.y - 1 }, layout);
  const targetFeet = markerFeetPosition(target, layout);
  const sourceFeet = markerFeetPosition(source, layout);
  const highZone = layout.zones.find((zone) =>
    (zone.id === connector.from || zone.id === connector.to) && zone.floorY === source.y) as Zone;
  const outward = source.x < highZone.aabb.min.x ? new Vector3(-1, 0, 0)
    : source.x >= highZone.aabb.max.x ? new Vector3(1, 0, 0)
      : source.z < highZone.aabb.min.z ? new Vector3(0, 0, -1)
        : new Vector3(0, 0, 1);
  let reached = false;
  for (let frame = 0; frame < 900; frame += 1) {
    const leaving = controller.feet.y > sourceFeet.y - 0.25;
    const direction = leaving
      ? outward.clone()
      : targetFeet.clone().sub(controller.feet);
    direction.y = 0;
    if (
      controller.grounded &&
      Math.abs(controller.feet.y - targetFeet.y) < 0.08 &&
      direction.length() < 0.15
    ) {
      reached = true;
      break;
    }
    controller.update(1 / 60, { direction: direction.normalize(), jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned during a drop`).toBe(0);
  }
  expect(reached, `${layout.seed} ${connector.id} did not complete its drop at ${JSON.stringify(controller.feet)}`).toBe(true);
  controller.dispose();
}

export function verticalZoneEndpoint(
  layout: DioramaLayout,
  connector: Connector,
  endpoint: GridPoint,
): { support: GridPoint; zone: Zone } {
  for (const zoneId of [connector.from, connector.to]) {
    const zone = layout.zones.find((candidate) => candidate.id === zoneId) as Zone;
    if (zone.floorY !== endpoint.y) continue;
    const direct = { x: endpoint.x, y: endpoint.y - 1, z: endpoint.z };
    if (
      direct.x >= zone.aabb.min.x && direct.x < zone.aabb.max.x &&
      direct.z >= zone.aabb.min.z && direct.z < zone.aabb.max.z
    ) return { support: direct, zone };
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const support = { x: endpoint.x + dx, y: endpoint.y - 1, z: endpoint.z + dz };
      if (
        support.x >= zone.aabb.min.x && support.x < zone.aabb.max.x &&
        support.z >= zone.aabb.min.z && support.z < zone.aabb.max.z
      ) return { support, zone };
    }
  }
  throw new Error(`${connector.id} has no Zone beside ${JSON.stringify(endpoint)}.`);
}

export type TemplateWalkKind = 'bridge' | 'straightStair' | 'sideLadder' | 'stackLadder' | 'dropLedge' | 'stackDrop';

export function templateWalkKind(layout: DioramaLayout, parts: readonly Connector[]): TemplateWalkKind {
  const from = layout.zones.find((zone) => zone.id === parts[0]?.from) as Zone;
  const to = layout.zones.find((zone) => zone.id === parts[0]?.to) as Zone;
  const stacked = from.aabb.min.x === to.aabb.min.x && from.aabb.min.z === to.aabb.min.z;
  if (parts.some((part) => part.kind === 'drop')) return stacked ? 'stackDrop' : 'dropLedge';
  if (parts.some((part) => part.kind === 'ladder' || part.kind === 'shaft')) {
    return stacked ? 'stackLadder' : 'sideLadder';
  }
  if (parts.some((part) => part.kind === 'ramp' || part.kind === 'stair')) return 'straightStair';
  return 'bridge';
}

export function approachZoneEndpoint(
  layout: DioramaLayout,
  connector: Connector,
  endpoint: GridPoint,
): { support: GridPoint; zone: Zone } {
  for (const zoneId of [connector.from, connector.to]) {
    const zone = layout.zones.find((candidate) => candidate.id === zoneId) as Zone;
    for (const part of layout.connectors.filter((candidate) => candidate.edgeId === connector.edgeId)) {
      if (part.kind !== 'bridge' && part.kind !== 'ramp' && part.kind !== 'stair') continue;
      for (const support of part.cells) {
        if (support.y + 1 !== endpoint.y) continue;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
          const x = support.x + dx;
          const z = support.z + dz;
          if (x >= zone.aabb.min.x && x < zone.aabb.max.x &&
            z >= zone.aabb.min.z && z < zone.aabb.max.z) return { support, zone };
        }
      }
    }
  }
  throw new Error(`${connector.id} has no approach from a Zone beside ${JSON.stringify(endpoint)}.`);
}

export function horizontalDistance(left: Vector3, right: Vector3): number {
  return Math.hypot(left.x - right.x, left.z - right.z);
}

export function climbBothWays(
  layout: DioramaLayout,
  connector: Connector,
  lowerOverride?: { support: GridPoint; zone: Zone },
  verifyReentry = true,
  upperOverride?: { support: GridPoint; zone: Zone },
): void {
  const endpoints = verticalEndpoints(connector);
  if (endpoints === undefined) throw new Error(`${connector.id} has no vertical endpoints.`);
  const lower = lowerOverride ?? verticalZoneEndpoint(layout, connector, endpoints.lower);
  const upper = upperOverride ?? verticalZoneEndpoint(layout, connector, endpoints.upper);
  const lowerCell = connector.cells.reduce((lowest, cell) => cell.y < lowest.y ? cell : lowest, connector.cells[0] as GridPoint);
  const upperCell = connector.cells.reduce((highest, cell) => cell.y > highest.y ? cell : highest, connector.cells[0] as GridPoint);
  const controller = new CapsuleController(layout, buildWorld(layout, true));
  spawnOnSurface(controller, lower.support, layout);
  const lowerTarget = markerFeetPosition(lowerCell, layout);
  const forward = lowerTarget.clone().sub(controller.feet);
  forward.y = 0;
  forward.normalize();
  let reachedUpper = false;
  for (let frame = 0; frame < 900; frame += 1) {
    if (
      !controller.climbing && controller.grounded &&
      Math.abs(controller.feet.y - endpoints.upper.y * layout.units.layerHeight) < 0.08 &&
      horizontalDistance(controller.feet, markerFeetPosition(endpoints.upper, layout)) < 0.65
    ) {
      reachedUpper = true;
      break;
    }
    const direction = controller.climbing ? forward : lowerTarget.clone().sub(controller.feet);
    direction.y = 0;
    if (direction.lengthSq() > 1e-10) direction.normalize();
    controller.update(1 / 60, { direction, jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned while climbing up`).toBe(0);
  }
  expect(
    reachedUpper,
    `${layout.seed} ${connector.id} could not climb to ${JSON.stringify(upper.zone.id)}; ` +
      `feet=${JSON.stringify(controller.feet)} climbing=${controller.climbing} grounded=${controller.grounded}`,
  ).toBe(true);

  const upperTarget = markerFeetPosition(upperCell, layout);
  // Step onto the ladder's top cell; S only means "down" from there.
  for (let frame = 0; frame < 180; frame += 1) {
    const toCell = upperTarget.clone().sub(controller.feet);
    toCell.y = 0;
    if (toCell.length() < 0.15) break;
    controller.update(1 / 60, { direction: toCell.normalize(), jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned stepping onto the ladder`).toBe(0);
  }
  const backward = upperTarget.clone().sub(controller.feet);
  backward.y = 0;
  if (backward.lengthSq() > 1e-10) backward.normalize().negate();
  else backward.copy(forward).negate();
  let reachedLower = false;
  let descentCaptured = false;
  const lowerExitTarget = markerFeetPosition(endpoints.lower, layout);
  for (let frame = 0; frame < 900; frame += 1) {
    if (
      !controller.climbing && controller.grounded &&
      Math.abs(controller.feet.y - endpoints.lower.y * layout.units.layerHeight) < 0.08 &&
      horizontalDistance(controller.feet, markerFeetPosition(endpoints.lower, layout)) < 0.65
    ) {
      reachedLower = true;
      break;
    }
    if (controller.climbing) descentCaptured = true;
    const direction = descentCaptured && !controller.climbing
      ? lowerExitTarget.clone().sub(controller.feet)
      : backward;
    direction.y = 0;
    if (direction.lengthSq() > 1e-10) direction.normalize();
    controller.update(1 / 60, { direction, jump: false });
    expect(controller.respawns, `${layout.seed} ${connector.id} respawned while climbing down`).toBe(0);
  }
  expect(
    reachedLower,
    `${layout.seed} ${connector.id} could not descend to ${JSON.stringify(lower.zone.id)}; ` +
      `feet=${JSON.stringify(controller.feet)} climbing=${controller.climbing} grounded=${controller.grounded}`,
  ).toBe(true);

  if (!verifyReentry) {
    controller.dispose();
    return;
  }
  spawnOnSurface(controller, lower.support, layout);
  let climbingAgain = false;
  for (let frame = 0; frame < 180; frame += 1) {
    controller.update(1 / 60, { direction: forward, jump: false });
    if (controller.climbing && controller.feet.y > lower.zone.floorY * layout.units.layerHeight + 0.3) {
      climbingAgain = true;
      break;
    }
  }
  expect(
    climbingAgain,
    `${layout.seed} ${connector.id} could not re-enter its ladder; ` +
      `feet=${JSON.stringify(controller.feet)} forward=${JSON.stringify(forward)}`,
  ).toBe(true);
  const beforeDetach = controller.feet;
  for (let frame = 0; frame < 12; frame += 1) {
    controller.update(1 / 60, { direction: new Vector3(), jump: frame === 0 });
  }
  const detachDisplacement = controller.feet.clone().sub(beforeDetach);
  expect(controller.climbing).toBe(false);
  expect(detachDisplacement.dot(forward)).toBeLessThan(-0.1);
  for (let frame = 0; frame < 30; frame += 1) {
    controller.update(1 / 60, { direction: forward, jump: true });
    expect(controller.climbing, `${layout.seed} ${connector.id} re-captured a ladder during a held jump`).toBe(false);
  }
  controller.dispose();
}
