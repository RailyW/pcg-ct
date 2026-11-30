// Semantic baseline for R4 optimization: assignments, visits, enclosure and
// cover decisions, and a layout hash must not change under an optimization.
// Run with: node scripts/semantic-baseline.mjs > scripts/semantic-baseline.json
import { createHash } from 'node:crypto';
import { createServer } from 'vite';

const SEEDS = ['exp-0', 'exp-1', 'exp-2', 'exp-3', 'exp-4', 'exp-5', 'exp-6', 'exp-7', 'exp-8', 'exp-9', 'v2-smoke'];
const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { generateDiorama } = await server.ssrLoadModule('/src/generation/index.ts');

const rows = [];
for (const seed of SEEDS) {
  const attempts = [];
  const embedReports = [];
  const timings = {};
  let coarse;
  const started = performance.now();
  const result = generateDiorama(seed, {}, {
    now: () => performance.now(),
    onAttempt(record) { attempts.push({ index: record.index, status: record.status, visits: record.visits, ms: record.ms, embedMs: record.embedMs, degradation: record.degradation ?? null }); },
    onCoarseReport(report) { coarse = report; },
    onEmbedSearch(report) { embedReports.push(report); },
    onStageTiming(record) { timings[record.id] = (timings[record.id] ?? 0) + record.ms; },
  });
  const ms = Math.round(performance.now() - started);
  const layout = result.layout;
  const embedSearch = {
    backjumps: 0,
    backjumpLevels: 0,
    conflictSets: 0,
    conservativeConflictSets: 0,
    coveredDropIsolation: 0,
    coveredDropSources: {},
    coveredDropLocations: {},
    coveredDropStages: {},
    coveredDropEqualSolidOwners: {},
    f2StructuralRejections: 0,
    r3IsolationRejections: 0,
    r3ConflictSets: 0,
    r3ConflictSetSize: 0,
    r3PathFallbacks: 0,
  };
  for (const report of embedReports) {
    embedSearch.backjumps += report.backjumps;
    embedSearch.backjumpLevels += report.backjumpLevels;
    embedSearch.conflictSets += report.conflictSets;
    embedSearch.conservativeConflictSets += report.conservativeConflictSets;
    embedSearch.coveredDropIsolation += report.coveredDropIsolation;
    for (const [kind, count] of Object.entries(report.coveredDropSources)) {
      embedSearch.coveredDropSources[kind] = (embedSearch.coveredDropSources[kind] ?? 0) + count;
    }
    for (const [location, count] of Object.entries(report.coveredDropLocations)) {
      embedSearch.coveredDropLocations[location] = (embedSearch.coveredDropLocations[location] ?? 0) + count;
    }
    for (const [stage, count] of Object.entries(report.coveredDropStages)) {
      embedSearch.coveredDropStages[stage] = (embedSearch.coveredDropStages[stage] ?? 0) + count;
    }
    for (const [owner, count] of Object.entries(report.coveredDropEqualSolidOwners)) {
      embedSearch.coveredDropEqualSolidOwners[owner] = (embedSearch.coveredDropEqualSolidOwners[owner] ?? 0) + count;
    }
    embedSearch.f2StructuralRejections += report.f2StructuralRejections;
    embedSearch.r3IsolationRejections += report.rejections.isolation;
    embedSearch.r3ConflictSets += report.r3ConflictSets;
    embedSearch.r3ConflictSetSize += report.r3ConflictSetSize;
    embedSearch.r3PathFallbacks += report.r3PathFallbacks;
  }
  rows.push({
    seed,
    ms,
    visits: result.layout.mission.nodes.length === 0 ? 0 : attempts[attempts.length - 1]?.visits ?? 0,
    attempts,
    searchReports: embedReports,
    timings: Object.fromEntries(Object.entries(timings).map(([id, ms]) => [id, Math.round(ms)])),
    embedSearch: {
      ...embedSearch,
      averageBackjumpLevels: embedSearch.backjumps === 0 ? 0 : embedSearch.backjumpLevels / embedSearch.backjumps,
      conservativeConflictRatio: embedSearch.conflictSets === 0 ? 0 : embedSearch.conservativeConflictSets / embedSearch.conflictSets,
      averageR3ConflictSetSize: embedSearch.r3ConflictSets === 0 ? 0 : embedSearch.r3ConflictSetSize / embedSearch.r3ConflictSets,
      r3PathFallbackRatio: embedSearch.r3ConflictSets === 0 ? 0 : embedSearch.r3PathFallbacks / embedSearch.r3ConflictSets,
    },
    assignment: layout.zones.map((zone) => [zone.id, zone.tier, zone.aabb.min.x, zone.aabb.min.z]).sort(),
    enclosure: layout.zones.map((zone) => [zone.id, zone.enclosure]).sort(),
    covered: [...new Set(layout.connectors.filter((connector) => connector.covered).map((connector) => connector.edgeId))].sort(),
    locks: layout.locks.length,
    shortcuts: layout.mission.edges.filter((edge) => edge.kind === 'shortcut').length,
    requestedLocks: layout.params.lockCount,
    requestedShortcuts: layout.params.shortcutCount,
    issues: layout.validation.issues,
    coarse,
    degradations: layout.validation.degradations,
    hash: createHash('sha256').update(JSON.stringify(layout)).digest('hex'),
  });
}
console.log(JSON.stringify(rows, null, 2));
await server.close();
