import { createServer } from 'vite';
const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
const gen = await server.ssrLoadModule('/src/generation/index.ts');
const val = await server.ssrLoadModule('/src/validation/index.ts');
const seed = process.argv[2] ?? 'exp-1';
const result = gen.generateDiorama(seed);
const layout = result.layout;
const scene = val.validationSceneFromLayout(layout);
const graph = val.buildTraversalGraph(scene, 'relaxed');
const strict = val.buildTraversalGraph(scene, 'strict');
const solve = val.solveProgression(strict, scene);
const stages = val.solveMissionStages(layout.mission).stages;
const full = new Map(solve.report.cellStages.map((e) => [`${e.cell.x},${e.cell.y},${e.cell.z}`, e.stage]));
const lock = layout.locks[0];
const connector = layout.connectors.find((c) => c.id === lock.connectorId);
const stage = stages.get(connector.to) ?? 999;
const openLocks = new Set(layout.locks.filter((l) => {
  const c = layout.connectors.find((x) => x.id === l.connectorId);
  return c !== undefined && (stages.get(c.to) ?? 999) < stage;
}).map((l) => l.id));
console.log('seed', seed, 'lock', lock.id, 'connector', connector.id, `${connector.from}->${connector.to}`, connector.traversal, 'stage', stage, 'open', [...openLocks]);
console.log('zone', connector.from, 'stage', stages.get(connector.from), 'enclosure', layout.zones.find((z) => z.id === connector.from)?.enclosure);
console.log('zone', connector.to, 'stage', stages.get(connector.to), 'enclosure', layout.zones.find((z) => z.id === connector.to)?.enclosure);
const reached = val.flood(graph, graph.entranceKey, { openLocks, openShortcuts: new Set() });
const protectedNode = (key) => {
  if ((full.get(key) ?? -1) >= stage) return true;
  const node = graph.nodes.get(key);
  return node?.zoneId !== undefined && (stages.get(node.zoneId) ?? 999) >= stage;
};
const breaches = [...reached].filter(protectedNode);
console.log('breach cells', breaches.length);
const inBehindInterior = [...reached].filter((key) => {
  const node = graph.nodes.get(key);
  if (node?.zoneId === undefined) return false;
  const zone = layout.zones.find((z) => z.id === node.zoneId);
  if (zone === undefined || (stages.get(zone.id) ?? 0) < stage) return false;
  const p = node.point;
  return p.y === zone.floorY &&
    p.x >= zone.aabb.min.x + 1 && p.x < zone.aabb.max.x - 1 &&
    p.z >= zone.aabb.min.z + 1 && p.z < zone.aabb.max.z - 1;
});
console.log('reached behind zone interiors', inBehindInterior.length, inBehindInterior.slice(0, 12).join(' '));
const inZoneRing = [...reached].filter((key) => {
  const node = graph.nodes.get(key);
  if (node?.zoneId === undefined) return false;
  const zone = layout.zones.find((z) => z.id === node.zoneId);
  if (zone === undefined || (stages.get(zone.id) ?? 0) < stage) return false;
  const p = node.point;
  const inside = p.x >= zone.aabb.min.x && p.x < zone.aabb.max.x && p.z >= zone.aabb.min.z && p.z < zone.aabb.max.z;
  const interior = p.y === zone.floorY &&
    p.x > zone.aabb.min.x && p.x < zone.aabb.max.x - 1 &&
    p.z > zone.aabb.min.z && p.z < zone.aabb.max.z - 1;
  return inside && !interior;
});
console.log('reached behind zone ring/other', inZoneRing.length, inZoneRing.slice(0, 12).join(' '));
const targets = process.argv.slice(3);
const targets2 = targets.length > 0 ? targets : breaches.slice(0, 3);
const previous = new Map(); const seen = new Set([graph.entranceKey]); const q = [graph.entranceKey];
for (let i = 0; i < q.length; i += 1) {
  for (const e of graph.edges.get(q[i]) ?? []) {
    if (!graph.nodes.has(e.to) || seen.has(e.to)) continue;
    if (!reached.has(e.to)) continue;
    seen.add(e.to); previous.set(e.to, q[i]); q.push(e.to);
  }
}
for (const target of targets2) {
  const path = []; let cur = target;
  while (cur !== undefined && cur !== graph.entranceKey) { path.unshift(cur); cur = previous.get(cur); }
  path.unshift(graph.entranceKey);
  console.log('\nTARGET', target, 'cellStage', full.get(target));
  for (const key of path) {
    const node = graph.nodes.get(key);
    if (node === undefined) { console.log(' ', key, '(no node)'); continue; }
    console.log(`  ${key} zone=${node.zoneId ?? '-'} conns=${node.connectorIds.join(',')} open=[${node.openLocks.join(',')}] closed=[${node.closedLocks.join(',')}]`);
  }
  const point = graph.nodes.get(target)?.point;
  console.log('target point', point, 'isDoorCell', lock.cells.some((c) => c.x === point?.x && c.y === point?.y && c.z === point?.z));
  console.log('door cells', lock.cells.map((c) => `${c.x},${c.y},${c.z}`).join(' '));
  for (const c of layout.connectors) {
    if (c.id !== lock.connectorId) continue;
    console.log(` connector ${c.id} ${c.from}->${c.to} ${c.traversal} cells=${c.cells.length} box=${Math.min(...c.cells.map((x) => x.x))},${Math.min(...c.cells.map((x) => x.y))},${Math.min(...c.cells.map((x) => x.z))}-${Math.max(...c.cells.map((x) => x.x))},${Math.max(...c.cells.map((x) => x.y))},${Math.max(...c.cells.map((x) => x.z))}`);
  }
  for (const z of layout.zones) {
    const b = z.aabb;
    if (point !== undefined && point.x >= b.min.x && point.x < b.max.x && point.z >= b.min.z && point.z < b.max.z) {
      console.log(` zone ${z.id} stage=${stages.get(z.id)} incl=${z.enclosure} floorY=${z.floorY} aabb=${b.min.x},${b.min.z}-${b.max.x},${b.max.z} wallTop=${z.floorY + z.wallHeight}`);
    }
  }
}
await server.close();
