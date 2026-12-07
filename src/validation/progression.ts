import type { Connector, MissionGraph } from '../core';
import { DEFAULT_UNITS, shortcutOpeningCells } from '../core';
import { computeMetrics } from './metrics';
import { flood, shortestPath } from './search';
import type { ProgressionSolve, TraversalGraph, ValidationScene } from './types';

export interface MissionStageSolve {
  stages: ReadonlyMap<string, number>;
  keyOrder: string[];
  reachable: boolean;
}

/** Mission-level counterpart of the voxel progression fixed point. */
export function solveMissionStages(graph: MissionGraph): MissionStageSolve {
  const entrance = graph.nodes.find((node) => node.role === 'entrance');
  if (entrance === undefined) return { stages: new Map(), keyOrder: [], reachable: false };
  const keys = new Set<string>();
  const shortcuts = new Set<string>();
  const stages = new Map<string, number>();
  const keyOrder: string[] = [];
  for (let stage = 0; stage <= graph.nodes.length + graph.edges.length; stage += 1) {
    const reached = new Set<string>([entrance.id]);
    const queue = [entrance.id];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as string;
      for (const edge of graph.edges) {
        const unlocked = edge.kind === 'open' ||
          (edge.kind === 'locked' && edge.keyId !== undefined && keys.has(edge.keyId));
        const openedShortcut = edge.kind === 'shortcut' && shortcuts.has(edge.id);
        const targets = unlocked && (edge.from === current || edge.to === current)
          ? [edge.from === current ? edge.to : edge.from]
          : edge.kind === 'oneWay' && edge.from === current
            ? [edge.to]
            : openedShortcut && (edge.from === current || edge.to === current)
              ? [edge.from === current ? edge.to : edge.from]
              : [];
        for (const target of targets) {
          if (reached.has(target)) continue;
          reached.add(target);
          queue.push(target);
        }
      }
    }
    let changed = false;
    for (const id of reached) {
      if (!stages.has(id)) {
        stages.set(id, stage);
        changed = true;
      }
    }
    for (const node of graph.nodes) {
      if (node.role === 'key' && reached.has(node.id) && !keys.has(node.id)) {
        keys.add(node.id);
        keyOrder.push(node.id);
        changed = true;
      }
    }
    for (const edge of graph.edges) {
      if (edge.kind === 'shortcut' && edge.opensFrom !== undefined &&
        reached.has(edge.opensFrom) && !shortcuts.has(edge.id)) {
        shortcuts.add(edge.id);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { stages, keyOrder, reachable: stages.size === graph.nodes.length };
}

export function solveProgression(graph: TraversalGraph, scene: ValidationScene): ProgressionSolve {
  const openLocks = new Set<string>();
  const openShortcuts = new Set<string>();
  const cellStages = new Map<string, number>();
  const zoneStages = new Map<string, number>();
  const keyOrder: string[] = [];
  const acquiredKeys = new Set<string>();
  const stepLayers = Math.ceil(scene.agent.stepHeight / DEFAULT_UNITS.layerHeight);

  const connectorsByEdgeId = new Map<string, Connector[]>();
  for (const connector of scene.connectors) {
    const parts = connectorsByEdgeId.get(connector.edgeId);
    if (parts === undefined) connectorsByEdgeId.set(connector.edgeId, [connector]);
    else parts.push(connector);
  }
  const shortcutOpenTargets = new Map<string, string[]>();
  for (const connector of scene.connectors) {
    if (connector.shortcut === undefined) continue;
    const parts = connectorsByEdgeId.get(connector.edgeId) ?? [];
    for (const cell of shortcutOpeningCells(connector, scene.zones, stepLayers, parts)) {
      const key = `${cell.x},${cell.y},${cell.z}`;
      const list = shortcutOpenTargets.get(key);
      if (list === undefined) shortcutOpenTargets.set(key, [connector.id]);
      else list.push(connector.id);
    }
  }
  const locksByKeyId = new Map<string, string[]>();
  for (const lock of scene.locks) {
    const list = locksByKeyId.get(lock.keyId);
    if (list === undefined) locksByKeyId.set(lock.keyId, [lock.id]);
    else list.push(lock.id);
  }
  const keyMarkers = scene.markers
    .filter((marker) => marker.kind === 'key' && marker.keyId !== undefined)
    .map((marker) => ({
      keyId: marker.keyId as string,
      cellKey: `${marker.position.x},${marker.position.y},${marker.position.z}`,
    }));

  let reached = new Set<string>();
  // A stage counts the keys acquired so far: opening a shortcut needs no key, so
  // shortcut propagation reaches its fixed point before the stage is recorded and
  // never advances it on its own.
  let stage = 0;
  for (let guard = 0; guard <= scene.locks.length + scene.connectors.length + 1; guard += 1) {
    let shortcutChanged = true;
    while (shortcutChanged) {
      shortcutChanged = false;
      reached = flood(graph, graph.entranceKey, { openLocks, openShortcuts });
      if (shortcutOpenTargets.size > 0) {
        for (const key of reached) {
          const targets = shortcutOpenTargets.get(key);
          if (targets === undefined) continue;
          for (let i = 0; i < targets.length; i += 1) {
            const id = targets[i] as string;
            if (!openShortcuts.has(id)) {
              openShortcuts.add(id);
              shortcutChanged = true;
            }
          }
        }
      }
    }
    for (const key of reached) {
      if (!cellStages.has(key)) cellStages.set(key, stage);
      const zoneId = graph.nodes.get(key)?.zoneId;
      if (zoneId !== undefined && !zoneStages.has(zoneId)) zoneStages.set(zoneId, stage);
    }
    let keyPicked = false;
    for (let i = 0; i < keyMarkers.length; i += 1) {
      const marker = keyMarkers[i]!;
      if (acquiredKeys.has(marker.keyId) || !reached.has(marker.cellKey)) continue;
      acquiredKeys.add(marker.keyId);
      keyOrder.push(marker.keyId);
      const lockList = locksByKeyId.get(marker.keyId);
      if (lockList !== undefined) {
        for (let k = 0; k < lockList.length; k += 1) openLocks.add(lockList[k] as string);
      }
      keyPicked = true;
    }
    if (!keyPicked) break;
    stage += 1;
  }
  const goal = scene.markers.find((marker) => marker.kind === 'goal');
  const goalKey = goal === undefined ? undefined : `${goal.position.x},${goal.position.y},${goal.position.z}`;
  const criticalKeys = shortestPath(graph, graph.entranceKey, goalKey, openLocks, openShortcuts);
  const criticalPath = criticalKeys.map((key) => graph.nodes.get(key)?.point).filter((point) => point !== undefined);
  for (const zone of scene.zones) if (!zoneStages.has(zone.id)) zoneStages.set(zone.id, Number.MAX_SAFE_INTEGER);
  const cellStageEntries: Array<{ cell: (typeof criticalPath)[number]; stage: number }> = [];
  for (const [key, cellStage] of cellStages.entries()) {
    const point = graph.nodes.get(key)?.point;
    if (point === undefined) throw new Error(`Progression references unknown node ${key}.`);
    cellStageEntries.push({ cell: point, stage: cellStage });
  }
  const report = {
    cellStages: cellStageEntries,
    keyOrder,
    criticalPath,
    zoneStages: Object.fromEntries(zoneStages),
    metrics: computeMetrics(graph, scene, reached, criticalPath),
  };
  return { report, reached, openLocks, openShortcuts };
}
