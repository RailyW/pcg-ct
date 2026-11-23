import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer } from 'vite';

class NodeFileReader {
  result = null;
  onloadend = null;
  onerror = null;

  readAsArrayBuffer(blob) {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer;
      this.onloadend?.();
    }, (error) => this.onerror?.(error));
  }
}

Object.defineProperty(globalThis, 'FileReader', { value: NodeFileReader, configurable: true });

const output = resolve(process.argv[2] ?? 'tests/godot/samples');
const count = Number(process.argv[3] ?? 1);
const prefix = process.argv[4] ?? 'garden';
if (!Number.isSafeInteger(count) || count < 1) throw new Error('Sample count must be a positive integer.');

const server = await createServer({
  configFile: false,
  root: process.cwd(),
  appType: 'custom',
  logLevel: 'error',
  server: { middlewareMode: true },
});

try {
  const { generateDiorama } = await server.ssrLoadModule('/src/generation/index.ts');
  const { buildDioramaMesh } = await server.ssrLoadModule('/src/meshing/index.ts');
  const { exportDioramaGlb, exportLayoutJson } = await server.ssrLoadModule('/src/export/index.ts');
  mkdirSync(output, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const seed = count === 1 && prefix === 'garden' ? 'garden-001' : `${prefix}-${String(index).padStart(3, '0')}`;
    const { layout, report } = generateDiorama(seed);
    if (!report.reachable) throw new Error(`${seed} is not reachable.`);
    const bundle = buildDioramaMesh(layout);
    const glb = await exportDioramaGlb(layout, bundle);
    writeFileSync(resolve(output, `${seed}.glb`), glb);
    writeFileSync(resolve(output, `${seed}.layout.json`), exportLayoutJson(layout));
    console.log(JSON.stringify({
      seed,
      glbBytes: glb.byteLength,
      visualTriangles: bundle.visualTriangles,
      collisionTriangles: bundle.collision.indices.length / 3,
      navigationTriangles: bundle.navigation.indices.length / 3,
      output,
    }));
  }
} finally {
  await server.close();
}
