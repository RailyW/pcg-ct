import type { DioramaParams } from '../../core';

export const PARAMETER_LABELS: Record<keyof DioramaParams, string> = {
  width: '地图宽度（格）',
  depth: '地图深度（格）',
  heightLayers: '高度层数',
};

export const UI_LABELS = {
  panel: '预览控制',
  parameters: '地图参数',
  seed: '随机种子',
  randomSeed: '随机换一个种子',
  rebuild: '重建预览',
  resetCamera: '重置观察视角',
} as const;
