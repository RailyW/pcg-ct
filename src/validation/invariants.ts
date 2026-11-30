import type { Diagnostic, GridPoint, ValidationIssue } from '../core';
import { isBehindSurface } from './isolation';
import { solveMissionStages } from './progression';
import { flood, walkingDistance } from './search';
import type { LockBreach, ProgressionSolve, TraversalGraph, ValidationReport, ValidationScene } from './types';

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
    const connector = scene.connectors.find((candidate) => candidate.id === lock.connectorId);
    if (connector === undefined) continue;
    const stage = missionStages.get(connector.to) ?? Number.MAX_SAFE_INTEGER;
    const openLocks = new Set(scene.locks.filter((other) => {
      const otherConnector = scene.connectors.find((candidate) => candidate.id === other.connectorId);
      return otherConnector !== undefined && (missionStages.get(otherConnector.to) ?? Number.MAX_SAFE_INTEGER) < stage;
    }).map((other) => other.id));
    const reached = flood(graph, graph.entranceKey, { openLocks, openShortcuts: new Set() });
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
  relaxed: TraversalGraph,
  solve: ProgressionSolve,
): ValidationReport {
  const diagnostics = [...strict.diagnostics, ...relaxed.diagnostics];
  const issues: ValidationIssue[] = [];
  const goal = scene.markers.find((marker) => marker.kind === 'goal');
  const goalKey = goal === undefined ? undefined : `${goal.position.x},${goal.position.y},${goal.position.z}`;
  const reachableZoneIds = scene.zones.filter((zone) =>
    [...(strict.zoneNodes.get(zone.id) ?? [])].some((key) => solve.reached.has(key))).map((zone) => zone.id);
  const standableZoneIds = scene.zones.filter((zone) => (strict.zoneNodes.get(zone.id)?.size ?? 0) > 0).map((zone) => zone.id);
  const deadZones = scene.zones.map((zone) => zone.id).filter((id) => !reachableZoneIds.includes(id));
  const deadMarkers = scene.markers.filter((marker) =>
    !solve.reached.has(`${marker.position.x},${marker.position.y},${marker.position.z}`)).map((marker) => marker.id);
  const orphanCells = [...strict.nodes.values()].filter((node) => !solve.reached.has(node.key)).map((node) => node.point);
  for (const zoneId of deadZones) issue(issues, diagnostics, 'unreachable', `Zone ${zoneId} is unreachable.`);
  for (const markerId of deadMarkers) issue(issues, diagnostics, 'unreachable', `Marker ${markerId} is unreachable.`);
  if (goalKey === undefined || !solve.reached.has(goalKey)) issue(issues, diagnostics, 'unreachable', 'The goal is unreachable.');

  const breaches = findLockBreaches(scene, relaxed);
  for (const breach of breaches) {
    issue(issues, diagnostics, 'lock-bypass', `Lock ${breach.lockId} can be bypassed at ${breach.to.x},${breach.to.y},${breach.to.z}.`, [breach.from, breach.to]);
  }

  const allLocks = new Set(scene.locks.map((lock) => lock.id));
  const allShortcuts = new Set(scene.connectors.filter((connector) => connector.shortcut !== undefined).map((connector) => connector.id));
  for (const connector of scene.connectors.filter((candidate) => candidate.kind === 'drop')) {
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
  for (const lock of scene.locks) {
    const marker = scene.markers.find((candidate) => candidate.kind === 'key' && candidate.keyId === lock.keyId);
    if (marker === undefined) {
      issue(issues, diagnostics, 'key-behind-lock', `Lock ${lock.id} has no key marker.`);
      continue;
    }
    const connector = scene.connectors.find((candidate) => candidate.id === lock.connectorId);
    const stage = connector === undefined ? Number.MAX_SAFE_INTEGER : missionStages.get(connector.to) ?? Number.MAX_SAFE_INTEGER;
    const upstream = new Set(scene.locks.filter((other) => {
      const otherConnector = scene.connectors.find((candidate) => candidate.id === other.connectorId);
      return other.id !== lock.id && otherConnector !== undefined && (missionStages.get(otherConnector.to) ?? Number.MAX_SAFE_INTEGER) < stage;
    }).map((other) => other.id));
    const reached = flood(strict, strict.entranceKey, { openLocks: upstream, openShortcuts: new Set() });
    if (!reached.has(`${marker.position.x},${marker.position.y},${marker.position.z}`)) {
      issue(issues, diagnostics, 'key-behind-lock', `Key ${lock.keyId} is behind its own lock.`, [marker.position]);
    }
  }

  for (const connector of scene.connectors.filter((candidate) => candidate.shortcut !== undefined)) {
    const opensFrom = connector.shortcut?.opensFrom as string;
    const before = walkingDistance(strict, opensFrom, connector.to, allLocks,
      new Set([...allShortcuts].filter((id) => id !== connector.id)), new Set([connector.id]));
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
    reachableCells: [...solve.reached].map((key) => strict.nodes.get(key)?.point).filter((point) => point !== undefined),
    orphanCells,
    reachableZoneIds,
    standableZoneIds,
    diagnostics,
    progression: solve.report,
    breaches,
    issues,
  };
}
