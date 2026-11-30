import { createServer } from 'vite';

const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { generateDiorama } = await server.ssrLoadModule('/src/generation/index.ts');
const seed = process.argv[2] ?? 'exp-1';
const result = generateDiorama(seed);
console.log('zones');
for (const zone of result.layout.zones) {
  console.log(` ${zone.id} stage=${zone.stage} tier=${zone.tier} floorY=${zone.floorY} enclosure=${zone.enclosure} aabb=${zone.aabb.min.x},${zone.aabb.min.z}-${zone.aabb.max.x},${zone.aabb.max.z}`);
}
console.log('locks', result.layout.locks.map((lock) => `${lock.id}@${lock.cells[0]?.x},${lock.cells[0]?.y},${lock.cells[0]?.z}`));
console.log('mission edges');
for (const edge of result.layout.mission.edges) console.log(` ${edge.id} ${edge.from}->${edge.to} ${edge.kind}${edge.keyId ? ` key=${edge.keyId}` : ''}${edge.opensFrom ? ` opens=${edge.opensFrom}` : ''}`);
const issues = result.report.issues;
console.log('issues', issues.length);
const grouped = new Map();
for (const issue of issues) {
  const key = `${issue.code}`;
  const list = grouped.get(key) ?? [];
  list.push(issue);
  grouped.set(key, list);
}
for (const [code, list] of grouped) {
  console.log(code, list.length, list.slice(0, 5).map((issue) => issue.message));
}
await server.close();
