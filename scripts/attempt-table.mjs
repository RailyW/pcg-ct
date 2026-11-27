// Development aid: prints the per-seed attempt table used by RIN-394.
// Run with: node scripts/attempt-table.mjs [seed...]
import { createServer } from 'vite';

const seeds = process.argv.slice(2);
const list = seeds.length > 0 ? seeds : [
  'exp-0', 'exp-1', 'exp-2', 'exp-3', 'exp-4', 'exp-5', 'exp-6', 'exp-7', 'exp-8', 'exp-9', 'v2-smoke',
];

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { generateDiorama } = await server.ssrLoadModule('/src/generation/index.ts');

const rows = [];
for (const seed of list) {
  const attempts = [];
  let last = performance.now();
  const started = performance.now();
  let result;
  let error;
  try {
    result = generateDiorama(seed, {}, {
      onAttempt(record) {
        const now = performance.now();
        attempts.push({ ...record, ms: Math.round(now - last) });
        last = now;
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
    issues: result?.layout.validation.issues.map((issue) => issue.code),
  });
}

for (const row of rows) {
  const attempts = row.attempts
    .map((a) => `#${a.index} ${a.status}/${a.visits}/${a.ms}ms${a.degradation ? `(${a.degradation})` : ''}`)
    .join(' | ');
  console.log(`${row.seed}\t${attempts || '(none)'}`);
  console.log(`\toutcome=${row.outcome}${row.error ? ` error=${row.error.slice(0, 90)}` : ''} total=${row.totalMs}ms locks=${row.locks} shortcuts=${row.shortcuts}/${row.requestedShortcuts} covered=${row.covered} zones=${row.zones} nodes=${row.nodes}`);
  console.log(`\tdegradations=${JSON.stringify(row.degradations)} enclosure=${JSON.stringify(row.enclosure)} issues=${JSON.stringify(row.issues)}`);
}

await server.close();
