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
  const { buildTraversalGraph, validationSceneFromLayout, zoneAnchorCell } = await server.ssrLoadModule('/src/validation/index.ts');

  /**
   * Zones a capsule can reach by walking only, i.e. the strict traversal graph
   * minus every climb/jump/drop edge. The Godot nav mesh intentionally omits
   * vertical traversal, so this is exactly the marker set verify.gd must be
   * able to path to. It is computed from the Layout's own walk graph instead of
   * re-deriving the rule from connector kinds because a horizontal connector
   * part need not join both of its Zones (see Connector.from/to in layout.ts).
   */
  function walkReachableZones(layout) {
    const graph = buildTraversalGraph(validationSceneFromLayout(layout), 'strict');
    const entrance = layout.markers.find((marker) => marker.kind === 'entrance');
    if (entrance === undefined) return [];
    const zone = layout.zones.find((candidate) =>
      entrance.position.y === candidate.floorY &&
      entrance.position.x >= candidate.aabb.min.x && entrance.position.x < candidate.aabb.max.x &&
      entrance.position.z >= candidate.aabb.min.z && entrance.position.z < candidate.aabb.max.z);
    const start = zone === undefined ? undefined : zoneAnchorCell(graph, zone.id);
    if (start === undefined) return [];
    const zones = new Set();
    const seen = new Set([start]);
    const queue = [start];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const node = graph.nodes.get(queue[cursor]);
      if (node?.zoneId !== undefined) zones.add(node.zoneId);
      for (const edge of graph.edges.get(queue[cursor]) ?? []) {
        if (edge.kind !== 'walk' || seen.has(edge.to)) continue;
        seen.add(edge.to);
        queue.push(edge.to);
      }
    }
    return [...zones].sort();
  }

  mkdirSync(output, { recursive: true });
  for (let index = 0; index < count; index += 1) {
    const seed = count === 1 && prefix === 'garden' ? 'garden-001' : `${prefix}-${String(index).padStart(3, '0')}`;
    const { layout, report } = generateDiorama(seed);
    if (!report.reachable) throw new Error(`${seed} is not reachable.`);
    const bundle = buildDioramaMesh(layout);
    const glb = await exportDioramaGlb(layout, bundle);
    writeFileSync(resolve(output, `${seed}.glb`), glb);
    writeFileSync(resolve(output, `${seed}.layout.json`), exportLayoutJson(layout));
    writeFileSync(resolve(output, `${seed}.navigation.json`), JSON.stringify({
      kind: 'walk-reachable-zones',
      zones: walkReachableZones(layout),
    }));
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
