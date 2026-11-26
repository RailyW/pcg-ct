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
      width: 44,
      depth: 36,
      heightLayers: 36,
      edgeRoughness: 2,
      cycleCount: 4,
      lockCount: 3,
      shortcutCount: 3,
      verticality: 2,
      tierCount: 5,
      heightStepLayers: 2,
      connectorWidth: 2,
      poiCount: 3,
    },
  },
  {
    id: 'terraces',
    params: {
      width: 36,
      depth: 40,
      heightLayers: 28,
      edgeRoughness: 0,
      cycleCount: 3,
      lockCount: 2,
      shortcutCount: 2,
      verticality: 3,
      tierCount: 6,
      heightStepLayers: 1,
      cliffInset: 1,
      connectorWidth: 1,
      poiCount: 2,
    },
  },
] as const;
