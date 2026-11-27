import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
const file = readdirSync(dir).filter((name) => name.endsWith('.cpuprofile')).map((name) => join(dir, name)).sort().pop();
const profile = JSON.parse(readFileSync(file, 'utf8'));
const byId = new Map(profile.nodes.map((node) => [node.id, node]));
const self = new Map();
let total = 0;
for (const node of profile.nodes) {
  const hits = node.hitCount ?? 0;
  total += hits;
  if (hits === 0) continue;
  const name = node.callFrame.functionName || '(anonymous)';
  const url = (node.callFrame.url || '').split('/').slice(-1)[0];
  const key = `${name} @ ${url}:${node.callFrame.lineNumber}`;
  self.set(key, (self.get(key) ?? 0) + hits);
}
console.log('total samples', total);
for (const [key, hits] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
  console.log(hits, `${(100 * hits / total).toFixed(1)}%`, key);
}
const parent = new Map();
for (const node of profile.nodes) for (const child of node.children ?? []) parent.set(child, node.id);
const inclusive = new Map();
for (const node of profile.nodes) {
  const hits = node.hitCount ?? 0;
  if (hits === 0) continue;
  let current = node;
  const seen = new Set();
  while (current !== undefined) {
    const key = `${current.callFrame.functionName || '(anonymous)'} @ ${(current.callFrame.url || '').split('/').slice(-1)[0]}`;
    if (!seen.has(key)) {
      inclusive.set(key, (inclusive.get(key) ?? 0) + hits);
      seen.add(key);
    }
    const parentId = parent.get(current.id);
    current = parentId === undefined ? undefined : byId.get(parentId);
  }
}
console.log('--- inclusive top');
for (const [key, hits] of [...inclusive].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
  console.log(hits, `${(100 * hits / total).toFixed(1)}%`, key);
}
