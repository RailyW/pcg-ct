import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const pureLayers = ['core', 'generation', 'validation', 'meshing'] as const;
const allowedDependencies: Record<(typeof pureLayers)[number], readonly string[]> = {
  core: [],
  generation: ['core', 'validation'],
  validation: ['core'],
  meshing: ['core'],
};

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(absolute);
    return entry.isFile() && entry.name.endsWith('.ts') ? [absolute] : [];
  });
}

export function findArchitectureViolations(relativePath: string, source: string): string[] {
  const violations: string[] = [];
  const layer = relativePath.split('/')[1] as (typeof pureLayers)[number];
  const imports = [
    ...Array.from(source.matchAll(/import\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)),
    ...Array.from(source.matchAll(/export\s+[^'"]*?\sfrom\s*['"]([^'"]+)['"]/g)),
    ...Array.from(source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)),
  ];

  for (const match of imports) {
    const specifier = match[1];
    if (specifier === undefined) continue;
    if (specifier === 'three' || specifier.startsWith('three/')) {
      violations.push(`${relativePath}: pure logic imports three (${specifier})`);
    } else if (!specifier.startsWith('.')) {
      violations.push(`${relativePath}: pure logic imports external package (${specifier})`);
    }
    if (specifier.startsWith('.')) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relativePath), specifier));
      const dependency = resolved.split('/')[1];
      if (
        dependency !== layer &&
        pureLayers.includes(dependency as (typeof pureLayers)[number]) &&
        !allowedDependencies[layer].includes(dependency as string)
      ) {
        violations.push(`${relativePath}: ${layer} must not depend on ${dependency}`);
      }
      if (dependency === 'app' || dependency === 'export') {
        violations.push(`${relativePath}: ${layer} must not depend on ${dependency}`);
      }
    }
  }

  for (const match of source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    violations.push(`${relativePath}: pure logic uses require (${match[1] ?? 'unknown'})`);
  }

  const forbiddenApis: [RegExp, string][] = [
    [/\b(?:window|document|localStorage|sessionStorage|navigator|HTMLElement|DOMParser)\b/, 'DOM API'],
    [/\bMath\s*\.\s*random\s*\(/, 'Math.random'],
    [/\bDate\s*(?:\.|\()/, 'Date'],
    [/\bperformance\s*\.\s*now\s*\(/, 'performance.now'],
    [/\bcrypto\b/, 'crypto'],
  ];
  for (const [pattern, label] of forbiddenApis) {
    if (pattern.test(source)) violations.push(`${relativePath}: pure logic uses ${label}`);
  }
  return violations;
}

describe('logic-layer architecture boundary', () => {
  it('keeps external packages, DOM, nondeterminism and reverse dependencies out of pure layers', () => {
    const violations: string[] = [];
    for (const layer of pureLayers) {
      for (const absolute of sourceFiles(path.join(repositoryRoot, 'src', layer))) {
        const relative = path.relative(repositoryRoot, absolute).split(path.sep).join('/');
        violations.push(...findArchitectureViolations(relative, readFileSync(absolute, 'utf8')));
      }
    }
    expect(violations).toEqual([]);
  });

  it('fails when a three import is deliberately introduced into core', () => {
    const violations = findArchitectureViolations(
      'src/core/deliberate-violation.ts',
      "import * as THREE from 'three';",
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain('pure logic imports three');
  });

  it('fails for dynamic imports, require, browser packages and crypto', () => {
    expect(findArchitectureViolations('src/core/dynamic.ts', "import('three');")).toContain(
      'src/core/dynamic.ts: pure logic imports three (three)',
    );
    expect(findArchitectureViolations('src/core/require.ts', "require('three');")).toContain(
      'src/core/require.ts: pure logic uses require (three)',
    );
    expect(findArchitectureViolations('src/core/gui.ts', "import GUI from 'lil-gui';")).toContain(
      'src/core/gui.ts: pure logic imports external package (lil-gui)',
    );
    expect(findArchitectureViolations('src/core/crypto.ts', 'crypto.getRandomValues();')).toContain(
      'src/core/crypto.ts: pure logic uses crypto',
    );
  });

  it('fails for DOM, nondeterministic APIs and reverse layer dependencies', () => {
    expect(findArchitectureViolations('src/core/dom.ts', 'document.body;')).toContain(
      'src/core/dom.ts: pure logic uses DOM API',
    );
    expect(findArchitectureViolations('src/core/random.ts', 'Math.random();')).toContain(
      'src/core/random.ts: pure logic uses Math.random',
    );
    expect(
      findArchitectureViolations('src/validation/reverse.ts', "import {} from '../meshing';"),
    ).toContain('src/validation/reverse.ts: validation must not depend on meshing');
    expect(findArchitectureViolations('src/core/reverse.ts', "import {} from '../app/main';")).toContain(
      'src/core/reverse.ts: core must not depend on app',
    );
  });
});
