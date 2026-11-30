import type { MissionGraph } from '../core';
import { canOpenShortcut, DEFAULT_UNITS, isKeyPickupCell } from '../core';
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
      for (const connector of scene.connectors) {
        if (connector.shortcut === undefined || openShortcuts.has(connector.id)) continue;
        const canOpen = [...reached].some((key) => {
          const point = graph.nodes.get(key)?.point;
          return point !== undefined && canOpenShortcut(
            point,
            connector,
            scene.zones,
            Math.ceil(scene.agent.stepHeight / DEFAULT_UNITS.layerHeight),
            scene.connectors.filter((part) => part.edgeId === connector.edgeId),
          );
        });
        if (canOpen) {
          openShortcuts.add(connector.id);
          shortcutChanged = true;
        }
      }
    }
    reached = flood(graph, graph.entranceKey, { openLocks, openShortcuts });
    for (const key of reached) {
      if (!cellStages.has(key)) cellStages.set(key, stage);
      const zoneId = graph.nodes.get(key)?.zoneId;
      if (zoneId !== undefined && !zoneStages.has(zoneId)) zoneStages.set(zoneId, stage);
    }
    let keyPicked = false;
    for (const marker of scene.markers) {
      if (marker.kind !== 'key' || marker.keyId === undefined || keyOrder.includes(marker.keyId)) continue;
      const picked = [...reached].some((key) => isKeyPickupCell(graph.nodes.get(key)?.point ?? { x: -1, y: -1, z: -1 }, marker));
      if (!picked) continue;
      keyOrder.push(marker.keyId);
      for (const lock of scene.locks) if (lock.keyId === marker.keyId) openLocks.add(lock.id);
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
  const report = {
    cellStages: [...cellStages.entries()].map(([key, stage]) => {
      const point = graph.nodes.get(key)?.point;
      if (point === undefined) throw new Error(`Progression references unknown node ${key}.`);
      return { cell: point, stage };
    }),
    keyOrder,
    criticalPath,
    zoneStages: Object.fromEntries(zoneStages),
    metrics: computeMetrics(graph, scene, reached, criticalPath),
  };
  return { report, reached, openLocks, openShortcuts };
}
