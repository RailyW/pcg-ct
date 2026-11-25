import { describe, expect, it } from 'vitest';
import { STYLE_PRESETS } from '../src/app/presets';
import { buildPreviewScene } from '../src/app/preview-scene';
import { generateDiorama } from '../src/generation';

describe('Chinese style presets', () => {
  it.each(STYLE_PRESETS.map((preset) => [preset.id, preset] as const))(
    'keeps 50 seeds reachable for %s',
    (_id, preset) => {
      const firstSeed = Number(process.env.PCG_PRESET_START ?? 0);
      const lastSeed = Number(process.env.PCG_PRESET_END ?? 50);
      for (let index = firstSeed; index < lastSeed; index += 1) {
        const result = generateDiorama(`${preset.id}-${index}`, preset.params);
        expect(result.report.reachable, `${preset.id}-${index}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
        const scene = buildPreviewScene(result.layout);
        expect(scene.bundle.navigation.indices.length).toBeGreaterThan(0);
        expect(scene.bundle.collision.indices.length).toBeGreaterThan(0);
      }
      console.log(`PRESET_SEED_STATS ${JSON.stringify({ preset: preset.id, seeds: lastSeed - firstSeed, reachable: lastSeed - firstSeed })}`);
    },
    1_200_000,
  );
});
