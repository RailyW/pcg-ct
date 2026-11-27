import { createServer } from 'vite';
const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { generateDiorama } = await server.ssrLoadModule('/src/generation/index.ts');
for (const seed of process.argv.slice(2)) {
  const result = generateDiorama(seed);
  const layout = result.layout;
  console.log(seed, 'params', JSON.stringify({locks: layout.params.lockCount, shortcuts: layout.params.shortcutCount, cycles: layout.params.cycleCount}),
    'missionLocked', layout.mission.edges.filter((e) => e.kind === 'locked').map((e) => `${e.id}:${e.keyId}`).join(','),
    'layoutLocks', layout.locks.map((l) => `${l.id}/${l.keyId}/${l.connectorId}`).join(','),
    'degr', JSON.stringify(layout.validation.degradations));
}
await server.close();
