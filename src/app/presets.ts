import type { DioramaParams } from '../core';

export interface StylePreset {
  id: string;
  params: Partial<DioramaParams>;
}

export const STYLE_PRESETS: readonly StylePreset[] = [
  {
    id: 'courtyard',
    params: {},
  },
  {
    id: 'sky-garden',
    params: {
      width: 40,
      depth: 32,
      heightLayers: 32,
      edgeRoughness: 2,
      zoneCount: 9,
      tierCount: 5,
      heightStepLayers: 2,
      bridgeCount: 2,
      connectorWidth: 2,
      poiCount: 3,
    },
  },
  {
    id: 'terraces',
    params: {
      width: 36,
      depth: 40,
      heightLayers: 24,
      edgeRoughness: 0,
      zoneCount: 8,
      tierCount: 6,
      heightStepLayers: 1,
      cliffInset: 1,
      bridgeCount: 1,
      connectorWidth: 1,
    },
  },
] as const;
