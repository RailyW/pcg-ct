import { createServer } from 'vite';
const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const { generateDiorama } = await server.ssrLoadModule('/src/generation/index.ts');
generateDiorama(process.argv[2] ?? 'exp-8');
await server.close();
