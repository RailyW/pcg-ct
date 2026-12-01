import { describe, it } from 'vitest';
import { expectCoarseMatchesRelaxed } from '../helpers/coarse-verdict';

// RIN-414 F1: this seed used to let the voxel G_max graph bypass a closed lock
// while the coarse flood missed the route. One generation takes ~13s, so the
// regression lives here rather than in the fast suite.
const SCALE_TIMEOUT_MS = 90 * 60 * 1000;

describe('R4-3 coarse verdict regression (scale)', () => {
  it('full-range-ff95d9e2-183 reports no bypass the CSG misses', () => {
    expectCoarseMatchesRelaxed('full-range-ff95d9e2-183', {
      width: 48, depth: 26, heightLayers: 17, edgeRoughness: 0, cycleCount: 6, lockCount: 3,
      shortcutCount: 4, verticality: 0, tierCount: 6, heightStepLayers: 2, cliffInset: 0,
      connectorWidth: 1, poiCount: 2,
    });
  }, SCALE_TIMEOUT_MS);
});
