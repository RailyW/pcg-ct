import type {
  Degradation,
  Diagnostic,
  DioramaParams,
  MissionEdge,
  MissionGraph,
  MissionNode,
  Rng,
} from '../../core';

export interface MissionPlanParams extends Pick<DioramaParams, 'cycleCount' | 'lockCount' | 'tierCount'> {
  patternLimits?: Partial<Record<'vista' | 'altRoute' | 'shortcutLoop', number>>;
  /** Required when embedding cannot place two zones in the same column. */
  requireBipartite?: boolean;
  /** Largest connected column component available to the mission. */
  maxNodeCount?: number;
  /** Required when the column grid has no 2x2 block for the initial cycle. */
  requireAcyclic?: boolean;
}

export interface CycleBudget {
  lockCount: number;
}

export interface CyclePattern {
  id: 'lockKey' | 'shortcutLoop' | 'vista' | 'altRoute';
  weight: number;
  canApply(graph: MissionGraph, edge: MissionEdge, budget: CycleBudget): boolean;
  apply(graph: MissionGraph, edge: MissionEdge, rng: Rng): void;
}

export interface MissionPlan {
  graph: MissionGraph;
  diagnostics: Diagnostic[];
  appliedPatterns: string[];
  /** Shortfalls decided while planning, recorded at their source. */
  degradations: Degradation[];
}

function node(graph: MissionGraph, id: string): MissionNode {
  const result = graph.nodes.find((candidate) => candidate.id === id);
  if (result === undefined) throw new Error(`Unknown mission node ${id}.`);
  return result;
}

function addNode(graph: MissionGraph, role: MissionNode['role']): MissionNode {
  const result: MissionNode = {
    id: `zone_${String(graph.nodes.length).padStart(3, '0')}`,
    role,
    progress: 0,
    tier: 0,
  };
  graph.nodes.push(result);
  return result;
}

function addEdge(
  graph: MissionGraph,
  from: MissionNode,
  to: MissionNode,
  kind: MissionEdge['kind'] = 'open',
  extra: Pick<MissionEdge, 'keyId' | 'opensFrom'> = {},
): MissionEdge {
  const nextId = Math.max(0, ...graph.edges.map((candidate) => {
    const match = /^edge_(\d+)_/.exec(candidate.id);
    return match === null ? 0 : Number(match[1]);
  })) + 1;
  const result: MissionEdge = {
    id: `edge_${String(nextId).padStart(3, '0')}_${kind}`,
    from: from.id,
    to: to.id,
    kind,
    ...extra,
  };
  graph.edges.push(result);
  return result;
}

function removeEdge(graph: MissionGraph, edge: MissionEdge): void {
  graph.edges.splice(graph.edges.indexOf(edge), 1);
}

function recomputeIntent(graph: MissionGraph, tierCount: number): void {
  const entrance = graph.nodes.find((candidate) => candidate.role === 'entrance');
  if (entrance === undefined) return;
  const distances = new Map<string, number>([[entrance.id, 0]]);
  const queue = [entrance.id];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor] as string;
    const distance = distances.get(current) as number;
    for (const edge of graph.edges) {
      const targets = edge.from === current
        ? [edge.to]
        : edge.kind === 'open' || edge.kind === 'locked'
          ? edge.to === current ? [edge.from] : []
          : [];
      for (const target of targets) {
        if (distances.has(target)) continue;
        distances.set(target, distance + 1);
        queue.push(target);
      }
    }
  }
  const maximum = Math.max(1, ...distances.values());
  for (const candidate of graph.nodes) {
    candidate.progress = distances.get(candidate.id) ?? maximum + 1;
    candidate.tier = Math.min(
      tierCount - 1,
      Math.floor((candidate.progress / maximum) * tierCount),
    );
  }
  const goal = graph.nodes.find((candidate) => candidate.role === 'goal');
  if (goal !== undefined) goal.tier = tierCount - 1;
}

const lockKeyPattern: CyclePattern = {
  id: 'lockKey',
  weight: 6,
  canApply: (graph, edge, budget) => {
    if (edge.kind !== 'open' || budget.lockCount <= 0) return false;
    const from = node(graph, edge.from);
    const to = node(graph, edge.to);
    return from.role !== 'key' && from.role !== 'lock' && from.role !== 'goal' &&
      to.role !== 'entrance' && to.role !== 'key' && to.role !== 'lock' && to.role !== 'goal';
  },
  apply: (graph, edge) => {
    const from = node(graph, edge.from);
    const to = node(graph, edge.to);
    removeEdge(graph, edge);
    const lock = addNode(graph, 'lock');
    const key = addNode(graph, 'key');
    const rise = addNode(graph, 'normal');
    addEdge(graph, from, lock, 'locked', { keyId: key.id });
    addEdge(graph, lock, to, 'oneWay');
    addEdge(graph, to, rise);
    addEdge(graph, rise, key);
    addEdge(graph, key, from, 'oneWay');
  },
};

const shortcutLoopPattern: CyclePattern = {
  id: 'shortcutLoop',
  weight: 3,
  canApply: (graph, edge) => edge.kind === 'open' && node(graph, edge.to).role !== 'goal',
  apply: (graph, edge) => {
    const from = node(graph, edge.from);
    const to = node(graph, edge.to);
    removeEdge(graph, edge);
    const high = addNode(graph, 'hub');
    const descent = addNode(graph, 'normal');
    addEdge(graph, from, high);
    addEdge(graph, high, descent);
    addEdge(graph, descent, to);
    addEdge(graph, to, from, 'shortcut', { opensFrom: to.id });
  },
};

const vistaPattern: CyclePattern = {
  id: 'vista',
  weight: 1,
  canApply: (graph, edge) => edge.kind === 'open' && !graph.nodes.some((candidate) => candidate.role === 'vista'),
  apply: (graph, edge) => {
    const from = node(graph, edge.from);
    const to = node(graph, edge.to);
    removeEdge(graph, edge);
    const vista = addNode(graph, 'vista');
    addEdge(graph, from, vista);
    addEdge(graph, vista, to);
  },
};

const altRoutePattern: CyclePattern = {
  id: 'altRoute',
  weight: 2,
  canApply: (_graph, edge) => edge.kind === 'open',
  apply: (graph, edge) => {
    const from = node(graph, edge.from);
    const to = node(graph, edge.to);
    const bridge = addNode(graph, 'normal');
    addEdge(graph, from, bridge);
    addEdge(graph, bridge, to);
  },
};

function missionProgressionSolvable(graph: MissionGraph): boolean {
  const entrance = graph.nodes.find((candidate) => candidate.role === 'entrance');
  if (entrance === undefined) return false;
  const keys = new Set<string>();
  const shortcuts = new Set<string>();
  let reached = new Set<string>();
  while (true) {
    const next = new Set([entrance.id]);
    const queue = [entrance.id];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as string;
      for (const edge of graph.edges) {
        const unlocked = edge.kind === 'open' || (edge.kind === 'locked' && edge.keyId !== undefined && keys.has(edge.keyId));
        const directed = edge.kind === 'oneWay' || (edge.kind === 'shortcut' && shortcuts.has(edge.id));
        const targets = edge.from === current && (unlocked || directed)
          ? [edge.to]
          : (edge.kind === 'open' || edge.kind === 'locked') && unlocked && edge.to === current
            ? [edge.from]
            : [];
        for (const target of targets) {
          if (next.has(target)) continue;
          next.add(target);
          queue.push(target);
        }
      }
    }
    let changed = next.size !== reached.size;
    reached = next;
    for (const missionNode of graph.nodes) {
      if (missionNode.role === 'key' && reached.has(missionNode.id) && !keys.has(missionNode.id)) {
        keys.add(missionNode.id);
        changed = true;
      }
    }
    for (const edge of graph.edges) {
      if (edge.kind === 'shortcut' && edge.opensFrom !== undefined && reached.has(edge.opensFrom) && !shortcuts.has(edge.id)) {
        shortcuts.add(edge.id);
        changed = true;
      }
    }
    if (!changed) return graph.nodes.every((missionNode) => reached.has(missionNode.id));
  }
}

function lockCandidateSolvable(graph: MissionGraph, edge: MissionEdge, rng: Rng): boolean {
  const candidate: MissionGraph = {
    nodes: graph.nodes.map((missionNode) => ({ ...missionNode })),
    edges: graph.edges.map((missionEdge) => ({ ...missionEdge })),
  };
  const candidateEdge = candidate.edges.find((missionEdge) => missionEdge.id === edge.id);
  if (candidateEdge === undefined) return false;
  lockKeyPattern.apply(candidate, candidateEdge, rng);
  return missionProgressionSolvable(candidate);
}

function patternEnablesLockCandidate(
  graph: MissionGraph,
  pattern: CyclePattern,
  edge: MissionEdge,
  rng: Rng,
  tierCount: number,
): boolean {
  const candidate: MissionGraph = {
    nodes: graph.nodes.map((missionNode) => ({ ...missionNode })),
    edges: graph.edges.map((missionEdge) => ({ ...missionEdge })),
  };
  const candidateEdge = candidate.edges.find((missionEdge) => missionEdge.id === edge.id);
  if (candidateEdge === undefined) return false;
  pattern.apply(candidate, candidateEdge, rng);
  recomputeIntent(candidate, tierCount);
  return candidate.edges.some((missionEdge) =>
    lockKeyPattern.canApply(candidate, missionEdge, { lockCount: 1 }) &&
    lockCandidateSolvable(candidate, missionEdge, rng.fork(`lock_${missionEdge.id}`)));
}

export const CYCLE_PATTERNS: readonly CyclePattern[] = [
  lockKeyPattern,
  shortcutLoopPattern,
  vistaPattern,
  altRoutePattern,
];

function isBipartite(graph: MissionGraph): boolean {
  const color = new Map<string, number>();
  for (const missionNode of graph.nodes) {
    if (color.has(missionNode.id)) continue;
    color.set(missionNode.id, 0);
    const queue = [missionNode.id];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor] as string;
      const currentColor = color.get(current) as number;
      for (const edge of graph.edges) {
        const next = edge.from === current ? edge.to : edge.to === current ? edge.from : undefined;
        if (next === undefined) continue;
        const nextColor = color.get(next);
        if (nextColor === currentColor) return false;
        if (nextColor === undefined) {
          color.set(next, currentColor ^ 1);
          queue.push(next);
        }
      }
    }
  }
  return true;
}

function patternKeepsConstraints(
  graph: MissionGraph,
  pattern: CyclePattern,
  edge: MissionEdge,
  rng: Rng,
  params: MissionPlanParams,
): boolean {
  const candidate: MissionGraph = {
    nodes: graph.nodes.map((missionNode) => ({ ...missionNode })),
    edges: graph.edges.map((missionEdge) => ({ ...missionEdge })),
  };
  const candidateEdge = candidate.edges.find((missionEdge) => missionEdge.id === edge.id);
  if (candidateEdge === undefined) return false;
  pattern.apply(candidate, candidateEdge, rng);
  if (params.maxNodeCount !== undefined && candidate.nodes.length > params.maxNodeCount) return false;
  if (params.requireAcyclic === true && candidate.edges.length >= candidate.nodes.length) return false;
  return params.requireBipartite !== true || isBipartite(candidate);
}

function weightedPattern(
  patterns: readonly CyclePattern[],
  rng: Rng,
): CyclePattern {
  const total = patterns.reduce((sum, pattern) => sum + pattern.weight, 0);
  let value = rng.next() * total;
  for (const pattern of patterns) {
    value -= pattern.weight;
    if (value < 0) return pattern;
  }
  return patterns[patterns.length - 1] as CyclePattern;
}

export function assertShortcutEdgesIndependent(graph: MissionGraph): void {
  for (const shortcut of graph.edges.filter((edge) => edge.kind === 'shortcut')) {
    const parallel = graph.edges.find((edge) => edge.id !== shortcut.id &&
      ((edge.from === shortcut.from && edge.to === shortcut.to) ||
        (edge.from === shortcut.to && edge.to === shortcut.from)));
    if (parallel !== undefined) {
      throw new Error(`Shortcut ${shortcut.id} has parallel mission edge ${parallel.id}.`);
    }
  }
}

export function planMission(
  rootRng: Rng,
  params: MissionPlanParams,
): MissionPlan {
  const rng = rootRng.fork('plan');
  const constrained = params.requireBipartite === true || params.requireAcyclic === true ||
    params.maxNodeCount !== undefined;
  const graph: MissionGraph = { nodes: [], edges: [] };
  const entrance = addNode(graph, 'entrance');
  const goal = addNode(graph, 'goal');
  const arcCount = params.requireAcyclic === true ? 1 : 2;
  const maxIntermediates = Math.max(0, (params.maxNodeCount ?? Number.MAX_SAFE_INTEGER) - 2);
  for (let arc = 0; arc < arcCount; arc += 1) {
    let previous = entrance;
    const sampledCount = rng.fork(`initial_arc_${arc}`).int(1, 4);
    const count = params.requireAcyclic === true
      ? Math.min(sampledCount, maxIntermediates)
      : params.requireBipartite === true ? 1 : sampledCount;
    for (let index = 0; index < count; index += 1) {
      const next = addNode(graph, index === 0 ? 'hub' : 'normal');
      addEdge(graph, previous, next);
      previous = next;
    }
    addEdge(graph, previous, goal);
  }

  const diagnostics: Diagnostic[] = [];
  const appliedPatterns: string[] = [];
  recomputeIntent(graph, params.tierCount);
  let appliedLocks = 0;
  for (let step = 0; step < params.cycleCount; step += 1) {
    const requiredLocks = params.lockCount - appliedLocks;
    const budget = { lockCount: requiredLocks };
    const candidates = [...CYCLE_PATTERNS].filter((pattern) => {
      if (pattern.id === 'lockKey') return true;
      const limit = params.patternLimits?.[pattern.id];
      return limit === undefined || appliedPatterns.filter((id) => id === pattern.id).length < limit;
    });
    const findViable = (available: readonly CyclePattern[], requireLockNext = false) => available.flatMap((pattern) => {
      const edges = graph.edges.filter((edge) => pattern.canApply(graph, edge, budget) &&
        (!constrained ||
          patternKeepsConstraints(graph, pattern, edge, rng.fork(`geometry_${step}_${pattern.id}_${edge.id}`), params)) &&
        (pattern.id !== 'lockKey' || lockCandidateSolvable(graph, edge, rng.fork(`probe_${step}_${edge.id}`))) &&
        (!requireLockNext || patternEnablesLockCandidate(graph, pattern, edge, rng.fork(`expand_${step}_${pattern.id}_${edge.id}`), params.tierCount)));
      return edges.length === 0 ? [] : [{ pattern, edges }];
    });
    let viable = findViable(
      requiredLocks > 0 ? candidates.filter((pattern) => pattern.id === 'lockKey') : candidates,
    );
    if (requiredLocks > 0 && viable.length === 0 && step + 1 + requiredLocks <= params.cycleCount) {
      viable = findViable(candidates.filter((pattern) => pattern.id !== 'lockKey'), true);
    }
    if (viable.length === 0) {
      diagnostics.push({
        code: 'mission-pattern-budget-unmet',
        severity: 'warning',
        message: `Only ${step} of ${params.cycleCount} cycle patterns could be applied.`,
      });
      break;
    }
    const selectedPattern = weightedPattern(viable.map((candidate) => candidate.pattern), rng.fork(`pattern_${step}`));
    const selected = viable.find((candidate) => candidate.pattern === selectedPattern) as {
      pattern: CyclePattern;
      edges: MissionEdge[];
    };
    const edgeRng = rng.fork(`edge_${step}`);
    const edge = selected.pattern.id === 'lockKey'
      ? [...selected.edges].sort((a, b) => node(graph, b.from).progress - node(graph, a.from).progress)[0]
      : selected.edges[edgeRng.int(0, selected.edges.length)];
    if (edge === undefined) continue;
    selected.pattern.apply(graph, edge, rng.fork(`apply_${step}`));
    appliedPatterns.push(selected.pattern.id);
    if (selected.pattern.id === 'lockKey') appliedLocks += 1;
    recomputeIntent(graph, params.tierCount);
  }
  recomputeIntent(graph, params.tierCount);
  if (appliedLocks < params.lockCount) {
    diagnostics.push({
      code: 'mission-lock-budget-unmet',
      severity: 'warning',
      message: `Requested ${params.lockCount} locks but only ${appliedLocks} lockKey patterns were applied.`,
    });
  }
  assertShortcutEdgesIndependent(graph);
  const realizedLocks = graph.edges.filter((edge) => edge.kind === 'locked').length;
  const degradations: Degradation[] = realizedLocks < params.lockCount
    ? [{
      feature: 'lock',
      requested: params.lockCount,
      realized: realizedLocks,
      reason: 'mission-plan: the cycle graph could not host every requested lock.',
    }]
    : [];
  return { graph, diagnostics, appliedPatterns, degradations };
}
