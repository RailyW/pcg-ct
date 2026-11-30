// Development aid: prints the per-seed attempt table used by RIN-394.
// Run with: node scripts/attempt-table.mjs [seed...]
import { createServer } from 'vite';

const seeds = process.argv.slice(2);
const list = seeds.length > 0 ? seeds : [
  'exp-0', 'exp-1', 'exp-2', 'exp-3', 'exp-4', 'exp-5', 'exp-6', 'exp-7', 'exp-8', 'exp-9', 'v2-smoke',
];

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { generateDiorama } = await server.ssrLoadModule('/src/generation/index.ts');
const val = await server.ssrLoadModule('/src/validation/index.ts');

function voxelBreaches(layout) {
  const scene = val.validationSceneFromLayout(layout);
  const graph = val.buildTraversalGraph(scene, 'relaxed');
  const breaches = val.findLockBreaches(scene, graph);
  const counts = new Map(layout.locks.map((lock) => [lock.id, 0]));
  for (const breach of breaches) counts.set(breach.lockId, (counts.get(breach.lockId) ?? 0) + 1);
  return layout.locks.map((lock) => counts.get(lock.id) ?? 0);
}

const rows = [];
for (const seed of list) {
  const attempts = [];
  let last = performance.now();
  const started = performance.now();
  let result;
  let error;
  let coarse;
  try {
    result = generateDiorama(seed, {}, {
      onAttempt(record) {
        const now = performance.now();
        attempts.push({ ...record, ms: Math.round(now - last) });
        last = now;
      },
      onCoarseReport(report) {
        coarse = report;
      },
    });
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  }
  const totalMs = Math.round(performance.now() - started);
  const mission = result?.layout.mission;
  const enclosure = {};
  if (result !== undefined) {
    for (const zone of result.layout.zones) enclosure[zone.enclosure] = (enclosure[zone.enclosure] ?? 0) + 1;
  }
  const shortcutIds = new Set((result?.layout.connectors ?? []).filter((c) => c.shortcut !== undefined).map((c) => c.edgeId));
  const covered = new Set((result?.layout.connectors ?? []).filter((c) => c.covered === true).map((c) => c.edgeId));
  const issueCounts = {};
  for (const issue of result?.layout.validation.issues ?? []) {
    issueCounts[issue.code] = (issueCounts[issue.code] ?? 0) + 1;
  }
  const coveredKinds = {};
  const missionKind = new Map((result?.layout.mission.edges ?? []).map((edge) => [edge.id, edge.kind]));
  for (const edgeId of covered) {
    const kind = missionKind.get(edgeId) ?? 'unknown';
    coveredKinds[kind] = (coveredKinds[kind] ?? 0) + 1;
  }
  const voxel = result === undefined ? [] : voxelBreaches(result.layout);
  const locks = result?.layout.locks ?? [];
  const perLock = locks.map((lock) => {
    const connector = result.layout.connectors.find((candidate) => candidate.id === lock.connectorId);
    const csg = coarse?.locks.find((candidate) => candidate.edgeId === connector?.edgeId);
    return {
      lock: lock.id,
      voxel: voxel[locks.indexOf(lock)] ?? 0,
      csg: csg?.violated ?? null,
    };
  });
  rows.push({
    seed,
    attempts,
    totalMs,
    outcome: error === undefined ? 'ok' : 'throw',
    error,
    locks: result?.layout.locks.length,
    shortcuts: result === undefined ? undefined : shortcutIds.size,
    requestedShortcuts: result?.layout.params.shortcutCount,
    degradations: result?.layout.validation.degradations.map((d) => `${d.feature}:${d.requested}->${d.realized}`),
    enclosure,
    covered: covered.size,
    zones: result?.layout.zones.length,
    nodes: mission?.nodes.length,
    issues: issueCounts,
    coveredKinds,
    perLock,
  });
}

for (const row of rows) {
  const attempts = row.attempts
    .map((a) => `#${a.index} ${a.status}/${a.visits}/${a.ms}ms/${(a.ms / Math.max(1, a.visits)).toFixed(2)}ms-per-visit${a.degradation ? `(${a.degradation})` : ''}`)
    .join(' | ');
  console.log(`${row.seed}\t${attempts || '(none)'}`);
  console.log(`\toutcome=${row.outcome}${row.error ? ` error=${row.error.slice(0, 90)}` : ''} total=${row.totalMs}ms locks=${row.locks} shortcuts=${row.shortcuts}/${row.requestedShortcuts} covered=${row.covered}${JSON.stringify(row.coveredKinds)} zones=${row.zones} nodes=${row.nodes}`);
  console.log(`\tdegradations=${JSON.stringify(row.degradations)} enclosure=${JSON.stringify(row.enclosure)} voxel-issues=${JSON.stringify(row.issues)}`);
  console.log(`\tper-lock=${JSON.stringify(row.perLock)}`);
}

await server.close();
