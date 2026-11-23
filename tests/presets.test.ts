import { describe, expect, it } from 'vitest';
import { STYLE_PRESETS } from '../src/app/presets';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh } from '../src/meshing';

describe('Chinese style presets', () => {
  it.each(STYLE_PRESETS.map((preset) => [preset.id, preset] as const))(
    'keeps 50 seeds reachable for %s',
    (_id, preset) => {
      for (let index = 0; index < 50; index += 1) {
        const result = generateDiorama(`${preset.id}-${index}`, preset.params);
        expect(result.report.reachable, `${preset.id}-${index}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
        const bundle = buildDioramaMesh(result.layout);
        expect(bundle.navigation.indices.length).toBeGreaterThan(0);
        expect(bundle.collision.indices.length).toBeGreaterThan(0);
      }
      console.log(`PRESET_SEED_STATS ${JSON.stringify({ preset: preset.id, seeds: 50, reachable: 50 })}`);
    },
    30000,
  );
});
