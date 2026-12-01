import { describe, expect, it } from 'vitest';
import { STYLE_PRESETS } from '../../src/app/presets';
import { buildPreviewScene } from '../../src/app/preview-scene';
import { generateDiorama } from '../../src/generation';
import { ScaleCollector } from './stats';

// Same architect ruling as generation.scale.test.ts: a 90-minute safety cap
// per case, with P95 <= 2000ms as the real performance budget (RIN-414 T2).
const SCALE_TIMEOUT_MS = 90 * 60 * 1000;

describe('Chinese style presets (scale)', () => {
  it('keeps 50 seeds reachable for all three presets and reports the full sweep', () => {
    const collector = new ScaleCollector();
    for (const preset of STYLE_PRESETS) {
      for (let index = 0; index < 50; index += 1) {
        const seed = `${preset.id}-${index}`;
        const started = performance.now();
        const result = generateDiorama(seed, preset.params);
        const elapsedMs = performance.now() - started;
        const sceneReasons: string[] = [];
        try {
          const scene = buildPreviewScene(result.layout);
          if (scene.bundle.navigation.indices.length === 0) sceneReasons.push('preview scene has no navigation indices');
          if (scene.bundle.collision.indices.length === 0) sceneReasons.push('preview scene has no collision indices');
        } catch (error) {
          sceneReasons.push(`preview scene failed: ${String(error)}`);
        }
        collector.recordResult(seed, result, elapsedMs, sceneReasons);
      }
    }
    const report = collector.report('presets');
    expect(report.failureCount, JSON.stringify(report.failures.slice(0, 5), null, 2)).toBe(0);
    expect(report.elapsed.p95).toBeLessThanOrEqual(2000);
  }, SCALE_TIMEOUT_MS);
});
