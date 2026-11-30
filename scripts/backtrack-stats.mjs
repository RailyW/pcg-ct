// Read-only B-3 preparation: classify backtracks without changing selection.
// Run with: node scripts/backtrack-stats.mjs > scripts/backtrack-stats.json
import { createServer } from 'vite';

const seeds = ['exp-5', 'exp-6', 'exp-8'];
const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { generateDiorama } = await server.ssrLoadModule('/src/generation/index.ts');
const rows = [];
for (const seed of seeds) {
  const reports = [];
  const attempts = [];
  generateDiorama(seed, {}, {
    onEmbedSearch(report) { reports.push(report); },
    onAttempt(record) { attempts.push({ index: record.index, status: record.status, visits: record.visits }); },
  });
  const total = {
    visits: 0,
    frontierDomainEmpty: 0,
    completeCandidatesEmpty: 0,
    rejections: { isolation: 0, occupied: 0, noTemplate: 0 },
  };
  for (const report of reports) {
    total.visits += report.visits;
    total.frontierDomainEmpty += report.frontierDomainEmpty;
    total.completeCandidatesEmpty += report.completeCandidatesEmpty;
    total.rejections.isolation += report.rejections.isolation;
    total.rejections.occupied += report.rejections.occupied;
    total.rejections.noTemplate += report.rejections.noTemplate;
  }
  rows.push({ seed, attempts, reports, total });
}
console.log(JSON.stringify(rows, null, 2));
await server.close();
