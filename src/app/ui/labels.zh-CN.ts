import type { DioramaParams, ParameterGroup } from '../../core';

export const PARAMETER_LABELS: Record<keyof DioramaParams, string> = {
  width: '地图宽度（格）',
  depth: '地图深度（格）',
  heightLayers: '高度层数',
  edgeRoughness: '底座边缘粗糙度',
  zoneCount: '区域数量（含叠层）',
  tierCount: '最大高度档数',
  heightStepLayers: '每档高差（层）',
  cliffInset: '崖壁内缩（格）',
  bridgeCount: '最少桥梁数量',
  connectorWidth: '通道最大宽度（格）',
  poiCount: '兴趣点数量',
  maxRepairConnections: '最大补救连接数',
};

export const PARAMETER_GROUP_LABELS: Record<ParameterGroup, string> = {
  map: '地图参数',
  footprint: '岛屿轮廓',
  massing: '体块与高度',
  solidify: '实体化',
  connect: '连接图',
  realize: '通道实现',
  markers: '标记点',
  validate: '可达性修复',
};

export const STYLE_PRESET_LABELS: Record<string, string> = {
  courtyard: '江南庭院',
  'sky-garden': '云上花园',
  terraces: '山城梯田',
};

export const UI_LABELS = {
  panel: '预览控制',
  parameters: '地图参数',
  preset: '中文风格预设',
  seed: '随机种子',
  randomSeed: '随机换一个种子',
  rebuild: '重建预览',
  resetCamera: '重置观察视角',
  exportGlb: '导出 GLB（含碰撞与导航）',
  exportLayout: '导出 layout.json',
  importLayout: '重新导入 layout.json',
  startWalk: '进入胶囊漫游',
  walkingPointer: '漫游 · 指针锁定模式：移动鼠标转视角 · WASD 移动 · 空格跳跃 · ESC 退出',
  walkingDrag: '漫游 · 左键拖动模式：按住左键拖动转视角 · WASD 移动 · 空格跳跃 · ESC 退出',
} as const;
