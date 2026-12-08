import type { Diagnostic, GridPoint, Marker, ValidationIssue } from '../core';
import { isBehindSurface } from './isolation';
import { solveMissionStages } from './progression';
import { flood, walkingDistance } from './search';
import type { LockBreach, ProgressionSolve, TraversalGraph, ValidationReport, ValidationScene } from './types';

const EMPTY_SET: ReadonlySet<string> = new Set<string>();

function issue(
  issues: ValidationIssue[],
  diagnostics: Diagnostic[],
  code: ValidationIssue['code'],
  message: string,
  cells?: GridPoint[],
): void {
  issues.push({ code, message, ...(cells === undefined ? {} : { cells }) });
  diagnostics.push({ code, severity: 'error', message });
}

export function findLockBreaches(
  scene: ValidationScene,
  graph: TraversalGraph,
): LockBreach[] {
  const missionStages = solveMissionStages(scene.mission).stages;
  const connectors = new Map(scene.connectors.map((connector) => [connector.id, connector]));
  const behindNode = (key: string, stage: number): boolean => {
    const node = graph.nodes.get(key);
    if (node === undefined) return false;
    if (node.zoneId !== undefined &&
      isBehindSurface({ zoneId: node.zoneId, zoneStage: missionStages.get(node.zoneId) ?? 0 }, stage)) {
      return true;
    }
    // Only template walking faces carry connector ids; door tops and other
    // solid tops stay ordinary nodes without a preset stage.
    return node.connectorIds.some((id) => {
      const connector = connectors.get(id);
      if (connector === undefined) return false;
      return isBehindSurface({
        fromStage: missionStages.get(connector.from) ?? 0,
        toStage: missionStages.get(connector.to) ?? 0,
      }, stage);
    });
  };
  const breaches: LockBreach[] = [];
  for (const lock of scene.locks) {
    const connector = connectors.get(lock.connectorId);
    if (connector === undefined) continue;
    const stage = missionStages.get(connector.to) ?? Number.MAX_SAFE_INTEGER;
    const openLocks = new Set<string>();
    for (const other of scene.locks) {
      const otherConnector = connectors.get(other.connectorId);
      if (otherConnector !== undefined && (missionStages.get(otherConnector.to) ?? Number.MAX_SAFE_INTEGER) < stage) {
        openLocks.add(other.id);
      }
    }
    const reached = flood(graph, graph.entranceKey, { openLocks, openShortcuts: EMPTY_SET });
    for (const key of reached) {
      if (!behindNode(key, stage)) continue;
      const point = graph.nodes.get(key)?.point;
      if (point !== undefined) breaches.push({ lockId: lock.id, from: point, to: point });
    }
  }
  return breaches;
}

export function checkInvariants(
  scene: ValidationScene,
  strict: TraversalGraph,
  relaxed: TraversalGraph | undefined,
  solve: ProgressionSolve,
  precomputed?: { breaches: LockBreach[]; diagnostics: Diagnostic[] },
): ValidationReport {
  const diagnostics = [...strict.diagnostics, ...(precomputed?.diagnostics ?? relaxed?.diagnostics ?? [])];
  const issues: ValidationIssue[] = [];
  const goal = scene.markers.find((marker) => marker.kind === 'goal');
  const goalKey = goal === undefined ? undefined : `${goal.position.x},${goal.position.y},${goal.position.z}`;

  const reachableZoneSet = new Set<string>();
  const reachableCells: GridPoint[] = [];
  for (const key of solve.reached) {
    const node = strict.nodes.get(key);
    if (node === undefined) continue;
    reachableCells.push(node.point);
    if (node.zoneId !== undefined) reachableZoneSet.add(node.zoneId);
  }
  const reachableZoneIds: string[] = [];
  const standableZoneIds: string[] = [];
  const deadZones: string[] = [];
  for (const zone of scene.zones) {
    if ((strict.zoneNodes.get(zone.id)?.size ?? 0) > 0) standableZoneIds.push(zone.id);
    if (reachableZoneSet.has(zone.id)) reachableZoneIds.push(zone.id);
    else deadZones.push(zone.id);
  }
  const deadMarkers: string[] = [];
  for (const marker of scene.markers) {
    if (!solve.reached.has(`${marker.position.x},${marker.position.y},${marker.position.z}`)) {
      deadMarkers.push(marker.id);
    }
  }
  const orphanCells: GridPoint[] = [];
  for (const node of strict.nodes.values()) {
    if (!solve.reached.has(node.key)) orphanCells.push(node.point);
  }
  for (const zoneId of deadZones) issue(issues, diagnostics, 'unreachable', `Zone ${zoneId} is unreachable.`);
  for (const markerId of deadMarkers) issue(issues, diagnostics, 'unreachable', `Marker ${markerId} is unreachable.`);
  if (goalKey === undefined || !solve.reached.has(goalKey)) issue(issues, diagnostics, 'unreachable', 'The goal is unreachable.');

  const breaches = precomputed?.breaches ?? findLockBreaches(scene, relaxed!);
  for (const breach of breaches) {
    issue(issues, diagnostics, 'lock-bypass', `Lock ${breach.lockId} can be bypassed at ${breach.to.x},${breach.to.y},${breach.to.z}.`, [breach.from, breach.to]);
  }

  const allLocks = new Set(scene.locks.map((lock) => lock.id));
  const shortcutConnectors = scene.connectors.filter((connector) => connector.shortcut !== undefined);
  const allShortcuts = new Set(shortcutConnectors.map((connector) => connector.id));
  for (const connector of scene.connectors) {
    if (connector.kind !== 'drop') continue;
    const half = connector.cells.length / 2;
    for (let index = 0; index < half; index += 1) {
      const source = connector.cells[index] as GridPoint;
      const target = connector.cells[index + half] as GridPoint;
      const sourceKey = `${source.x},${source.y},${source.z}`;
      const targetKey = `${target.x},${target.y},${target.z}`;
      const returned = flood(strict, targetKey, { openLocks: allLocks, openShortcuts: allShortcuts });
      if (!returned.has(sourceKey)) {
        issue(issues, diagnostics, 'one-way-trap', `One-way connector ${connector.id} has no return route.`, [source, target]);
      }
    }
  }

  const missionStages = solveMissionStages(scene.mission).stages;
  const connectorsById = new Map(scene.connectors.map((c) => [c.id, c]));
  const keyMarkerByKeyId = new Map<string, Marker>();
  for (const candidate of scene.markers) {
    if (candidate.kind === 'key' && candidate.keyId !== undefined && !keyMarkerByKeyId.has(candidate.keyId)) {
      keyMarkerByKeyId.set(candidate.keyId, candidate);
    }
  }
  for (const lock of scene.locks) {
    const marker = keyMarkerByKeyId.get(lock.keyId);
    if (marker === undefined) {
      issue(issues, diagnostics, 'key-behind-lock', `Lock ${lock.id} has no key marker.`);
      continue;
    }
    const connector = connectorsById.get(lock.connectorId);
    const stage = connector === undefined ? Number.MAX_SAFE_INTEGER : missionStages.get(connector.to) ?? Number.MAX_SAFE_INTEGER;
    const upstream = new Set<string>();
    for (const other of scene.locks) {
      if (other.id === lock.id) continue;
      const otherConnector = connectorsById.get(other.connectorId);
      if (otherConnector !== undefined && (missionStages.get(otherConnector.to) ?? Number.MAX_SAFE_INTEGER) < stage) {
        upstream.add(other.id);
      }
    }
    const reached = flood(strict, strict.entranceKey, { openLocks: upstream, openShortcuts: EMPTY_SET });
    if (!reached.has(`${marker.position.x},${marker.position.y},${marker.position.z}`)) {
      issue(issues, diagnostics, 'key-behind-lock', `Key ${lock.keyId} is behind its own lock.`, [marker.position]);
    }
  }

  for (const connector of shortcutConnectors) {
    const opensFrom = connector.shortcut?.opensFrom as string;
    const withoutShortcut = new Set(allShortcuts);
    withoutShortcut.delete(connector.id);
    const before = walkingDistance(strict, opensFrom, connector.to, allLocks,
      withoutShortcut, new Set([connector.id]));
    const after = walkingDistance(strict, opensFrom, connector.to, allLocks, allShortcuts);
    if (!Number.isFinite(before) || !Number.isFinite(after) || before / after < 2) {
      issue(issues, diagnostics, 'ineffective-shortcut', `Shortcut ${connector.id} does not halve the walking distance.`);
    }
  }

  return {
    reachable: issues.length === 0 && goalKey !== undefined && solve.reached.has(goalKey) && deadZones.length === 0 && deadMarkers.length === 0,
    deadZones,
    deadMarkers,
    deadCells: orphanCells,
    reachableCells,
    orphanCells,
    reachableZoneIds,
    standableZoneIds,
    diagnostics,
    progression: solve.report,
    breaches,
    issues,
  };
}
