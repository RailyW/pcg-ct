import type { GridPoint } from '../core';
import { buildTraversalGraph, cellKey, jumpTrajectoryHeight, validateScene, walkingPathBetweenZones, zoneAnchorCell } from '../validation';
import { createMissionMarkers } from './markers';
import { hasConnectorHeadroom } from './realize';
import { validationScene } from './scene';
import type { GenContext, GenerationPass } from './types';

function reserveStandingCell(reserved: Set<string>, point: GridPoint, layers = 4): void {
  for (let offset = 0; offset < layers; offset += 1) reserved.add(cellKey({ x: point.x, y: point.y + offset, z: point.z }));
}

function reservedCells(ctx: GenContext): Set<string> {
  const reserved = new Set<string>();
  const markers = ctx.markers.length > 0 ? ctx.markers : createMissionMarkers(ctx);
  for (const marker of markers) reserveStandingCell(reserved, marker.position);
  for (const lock of ctx.locks) for (const cell of lock.cells) reserved.add(cellKey(cell));
  for (const connector of ctx.connectors) {
    for (const cell of connector.cells) {
      reserved.add(cellKey(cell));
      if (connector.kind === 'drop') reserveStandingCell(reserved, cell);
      if (connector.kind !== 'ladder' && connector.kind !== 'shaft' && connector.kind !== 'drop') {
        reserveStandingCell(reserved, { x: cell.x, y: cell.y + 1, z: cell.z }, connector.kind === 'bridge' ? 4 : 5);
      }
    }
    const endpoints = [connector.cells[0], connector.cells.at(-1)];
    for (const endpoint of endpoints) {
      if (endpoint === undefined) continue;
      const standing = connector.kind === 'ladder' || connector.kind === 'shaft' || connector.kind === 'drop'
        ? endpoint
        : { x: endpoint.x, y: endpoint.y + 1, z: endpoint.z };
      for (const zoneId of [connector.from, connector.to]) {
        const zone = ctx.zones.find((candidate) => candidate.id === zoneId);
        if (zone === undefined) continue;
        for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
          for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
            const point = { x, y: zone.floorY, z };
            if (point.y === standing.y && Math.abs(point.x - standing.x) + Math.abs(point.z - standing.z) === 1) {
              reserveStandingCell(reserved, point);
            }
          }
        }
      }
    }
  }
  for (const cell of ctx.validation.progression.criticalPath) reserveStandingCell(reserved, cell);
  const scene = validationScene(ctx);
  const graph = buildTraversalGraph(scene, 'strict').graph;
  const openLocks = new Set(ctx.locks.map((lock) => lock.id));
  const openShortcuts = new Set(ctx.connectors.filter((connector) => connector.shortcut !== undefined).map((connector) => connector.id));
  for (const zone of ctx.zones) {
    const anchor = zoneAnchorCell(scene, graph, zone.id);
    if (anchor !== undefined) reserveStandingCell(reserved, anchor);
  }
  for (const connector of ctx.connectors) {
    if (connector.shortcut === undefined) continue;
    for (const cell of walkingPathBetweenZones(scene, graph, connector.from, connector.to, openLocks, openShortcuts)) {
      reserveStandingCell(reserved, cell);
    }
  }
  return reserved;
}

function canPlaceWall(ctx: GenContext, base: GridPoint, reserved: ReadonlySet<string>): boolean {
  for (let offset = 0; offset <= ctx.agent.jumpLayers; offset += 1) {
    const cell = { x: base.x, y: base.y + offset, z: base.z };
    if (cell.x < 0 || cell.z < 0 || cell.y < 0 || cell.x >= ctx.dims.x || cell.z >= ctx.dims.z || cell.y >= ctx.dims.y) return false;
    if (ctx.grid.get(cell) !== 'empty' || reserved.has(cellKey(cell))) return false;
  }
  return true;
}

function breachWallBases(from: GridPoint, to: GridPoint, jumpLayers: number): GridPoint[] {
  const steps = Math.max(Math.abs(from.x - to.x), Math.abs(from.z - to.z));
  const bases: GridPoint[] = [];
  const visited = new Set<string>();
  for (let step = 1; step < steps; step += 1) {
    const trajectoryY = jumpTrajectoryHeight(from, to, step, steps, jumpLayers);
    for (let y = trajectoryY; y >= Math.min(from.y, to.y); y -= 1) {
      const point = {
        x: Math.round(from.x + ((to.x - from.x) * step) / steps),
        y,
        z: Math.round(from.z + ((to.z - from.z) * step) / steps),
      };
      const key = cellKey(point);
      if (!visited.has(key)) {
        visited.add(key);
        bases.push(point);
      }
    }
  }
  const higher = from.y < to.y ? to : from;
  const lower = from.y < to.y ? from : to;
  bases.push(higher, lower);
  return bases;
}

function roofLockZones(ctx: GenContext, reserved: ReadonlySet<string>): void {
  const headroomLayers = Math.ceil(ctx.agent.height / 0.5);
  for (const lock of ctx.locks) {
    const connector = ctx.connectors.find((candidate) => candidate.id === lock.connectorId);
    const zone = connector === undefined ? undefined : ctx.zones.find((candidate) => candidate.id === connector.to);
    if (zone === undefined) continue;
    const y = zone.floorY + headroomLayers;
    if (y >= ctx.dims.y) continue;
    for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
      for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
        const cell = { x, y, z };
        if (ctx.grid.get(cell) === 'empty' && !reserved.has(cellKey(cell))) ctx.grid.set(cell, 'wall');
      }
    }
  }
}

function wallLockZonePerimeters(ctx: GenContext, reserved: ReadonlySet<string>): void {
  const headroomLayers = Math.ceil(ctx.agent.height / 0.5);
  for (const lock of ctx.locks) {
    const connector = ctx.connectors.find((candidate) => candidate.id === lock.connectorId);
    const zone = connector === undefined ? undefined : ctx.zones.find((candidate) => candidate.id === connector.to);
    if (zone === undefined) continue;
    const openings = new Set<string>(lock.cells.map(cellKey));
    const addOpening = (point: GridPoint): void => {
      for (let offset = 0; offset < headroomLayers; offset += 1) {
        openings.add(cellKey({ x: point.x, y: point.y + offset, z: point.z }));
      }
    };
    const exitSources: GridPoint[] = [];
    for (const exit of ctx.connectors) {
      if (exit.kind === 'drop' && exit.from === zone.id && exit.cells[0] !== undefined) {
        const source = exit.cells[0];
        exitSources.push(source);
        addOpening(source);
      }
    }
    const entrance = lock.cells[0];
    const markers = ctx.markers.length > 0 ? ctx.markers : createMissionMarkers(ctx);
    const markerTargets = markers.filter((marker) =>
      marker.position.x >= zone.aabb.min.x && marker.position.x < zone.aabb.max.x &&
      marker.position.z >= zone.aabb.min.z && marker.position.z < zone.aabb.max.z &&
      marker.position.y === zone.floorY,
    ).map((marker) => marker.position);
    for (const target of markerTargets) addOpening(target);
    if (entrance !== undefined) {
      addOpening(entrance);
      const inward = [
        { x: entrance.x + 1, y: entrance.y, z: entrance.z },
        { x: entrance.x - 1, y: entrance.y, z: entrance.z },
        { x: entrance.x, y: entrance.y, z: entrance.z + 1 },
        { x: entrance.x, y: entrance.y, z: entrance.z - 1 },
      ].find((point) =>
        point.x >= zone.aabb.min.x && point.x < zone.aabb.max.x &&
        point.z >= zone.aabb.min.z && point.z < zone.aabb.max.z && ctx.grid.get(point) === 'empty');
      if (inward !== undefined) addOpening(inward);
      for (const source of [...exitSources, ...markerTargets]) {
        const path = { ...entrance };
        addOpening(path);
        while (path.x !== source.x) {
          path.x += Math.sign(source.x - path.x);
          addOpening(path);
        }
        while (path.z !== source.z) {
          path.z += Math.sign(source.z - path.z);
          addOpening(path);
        }
      }
    }
    for (let z = zone.aabb.min.z; z < zone.aabb.max.z; z += 1) {
      for (let x = zone.aabb.min.x; x < zone.aabb.max.x; x += 1) {
        if (x !== zone.aabb.min.x && x !== zone.aabb.max.x - 1 &&
          z !== zone.aabb.min.z && z !== zone.aabb.max.z - 1) continue;
        for (let offset = 0; offset < headroomLayers; offset += 1) {
          const cell = { x, y: zone.floorY + offset, z };
          if (!openings.has(cellKey(cell)) && !reserved.has(cellKey(cell)) && ctx.grid.get(cell) === 'empty') ctx.grid.set(cell, 'wall');
        }
      }
    }
  }
}

export const sealPass: GenerationPass = {
  id: 'seal',
  run(ctx): void {
    const initialReserved = reservedCells(ctx);
    roofLockZones(ctx, initialReserved);
    wallLockZonePerimeters(ctx, initialReserved);
    for (let round = 0; round < 16; round += 1) {
      const report = validateScene(validationScene(ctx));
      ctx.validation = { reachable: report.reachable, deadZones: report.deadZones, progression: report.progression };
      if (report.breaches.length === 0) return;
      const reserved = reservedCells(ctx);
      let placed = 0;
      for (const breach of report.breaches) {
        const base = breachWallBases(breach.from, breach.to, ctx.agent.jumpLayers).find((candidate) => canPlaceWall(ctx, candidate, reserved));
        if (base === undefined) continue;
        for (let offset = 0; offset <= ctx.agent.jumpLayers; offset += 1) {
          ctx.grid.set({ x: base.x, y: base.y + offset, z: base.z }, 'wall');
          reserved.add(cellKey({ x: base.x, y: base.y + offset, z: base.z }));
        }
        placed += 1;
      }
      if (placed === 0) {
        // Reserved cells are preferences, not proof that a wall breaks the mission.
        // When no conservative candidate exists, try them transactionally and keep
        // only a wall that removes a breach without introducing another failure.
        const errorCount = (value: ReturnType<typeof validateScene>): number =>
          value.diagnostics.filter((diagnostic) => diagnostic.severity === 'error' &&
            diagnostic.code !== 'lock-bypass' && diagnostic.code !== 'ineffective-shortcut').length;
        const emptyReservation = new Set<string>();
        const breachKey = (breach: { lockId: string; from: GridPoint; to: GridPoint }): string =>
          `${breach.lockId}:${cellKey(breach.from)}>${cellKey(breach.to)}`;
        const originalBreaches = new Set(report.breaches.map(breachKey));
        for (const breach of report.breaches) {
          let sealed = false;
          for (const base of breachWallBases(breach.from, breach.to, ctx.agent.jumpLayers)) {
            if (!canPlaceWall(ctx, base, emptyReservation)) continue;
            const cells = Array.from({ length: ctx.agent.jumpLayers + 1 }, (_, offset) => ({
              x: base.x,
              y: base.y + offset,
              z: base.z,
            }));
            for (const cell of cells) ctx.grid.set(cell, 'wall');
            const trial = validateScene(validationScene(ctx));
            const connectorsHaveHeadroom = ctx.connectors.every((connector) => hasConnectorHeadroom(ctx, connector));
            const noNewFailures = trial.deadZones.every((id) => report.deadZones.includes(id)) &&
              trial.deadMarkers.every((id) => report.deadMarkers.includes(id)) &&
              errorCount(trial) <= errorCount(report);
            const changesBreaches = trial.breaches.length < report.breaches.length ||
              (trial.breaches.length === report.breaches.length && trial.breaches.some((candidate) => !originalBreaches.has(breachKey(candidate))));
            if (noNewFailures && changesBreaches && connectorsHaveHeadroom) {
              for (const cell of cells) reserved.add(cellKey(cell));
              placed += 1;
              sealed = true;
              break;
            }
            for (const cell of cells) ctx.grid.set(cell, 'empty');
          }
          if (sealed) break;
        }
      }
      if (placed === 0) break;
    }
    const remaining = validateScene(validationScene(ctx)).breaches.length;
    if (remaining > 0) {
      ctx.diagnostics.push({
        code: 'seal-breaches-remain',
        severity: 'error',
        message: `${remaining} relaxed lock-bypass edges remain after sixteen seal rounds; embedding must be retried.`,
      });
    }
  },
};
