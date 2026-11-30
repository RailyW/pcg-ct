import GUI from 'lil-gui';
import './styles.css';
import {
  PARAMETER_DEFINITIONS,
  createDioramaParams,
  decodeVoxels,
  deserializeLayout,
} from '../core';
import type { DioramaLayout, ParameterGroup, WorldPoint } from '../core';
import { exportDioramaGlb, exportLayoutJson } from '../export';
import { generateDiorama } from '../generation';
import type { GenerationResult } from '../generation';
import type { DioramaMesh } from '../meshing';
import { validateAccessibility } from '../validation';
import type { CameraDebugState, PreviewDebugSummary } from './debug';
import { LockPanel } from './lock-panel';
import { STYLE_PRESETS } from './presets';
import { DioramaPreview, type PreviewResourceStats } from './preview';
import { buildPreviewScene, type PreviewSceneModel } from './preview-scene';
import { PARAMETER_GROUP_LABELS, PARAMETER_LABELS, STYLE_PRESET_LABELS, UI_LABELS } from './ui/labels.zh-CN';
import { WalkSession } from './walker';

const viewport = document.querySelector<HTMLDivElement>('#viewport');
const status = document.querySelector<HTMLDivElement>('#status');
if (viewport === null || status === null) throw new Error('Preview root elements are missing.');
const statusElement = status;

const preview = new DioramaPreview(viewport);
const lockPanel = new LockPanel(document.body);
const params = createDioramaParams();
const state = { seed: 'garden-001', preset: 'courtyard', showOverlay: true, showLockPanel: true };
let currentResult: GenerationResult | undefined;
let currentBundle: DioramaMesh | undefined;
let currentScene: PreviewSceneModel | undefined;
let walkSession: WalkSession | undefined;

const inventoryElement = document.querySelector<HTMLDivElement>('#inventory');
const inventoryKeysElement = document.querySelector<HTMLSpanElement>('#inventory-keys');

function updateInventory(keys: readonly string[]): void {
  if (inventoryElement === null || inventoryKeysElement === null) return;
  inventoryElement.hidden = keys.length === 0;
  inventoryKeysElement.replaceChildren();
  const locks = currentResult?.layout.locks ?? [];
  for (const [index, keyId] of keys.entries()) {
    const chip = document.createElement('span');
    chip.className = 'inventory-key';
    const lock = locks.find((candidate) => candidate.keyId === keyId);
    if (lock !== undefined) chip.style.setProperty('--key-color', `#${lock.color.toString(16).padStart(6, '0')}`);
    chip.textContent = lock === undefined ? keyId : `钥匙 ${index + 1}`;
    inventoryKeysElement.appendChild(chip);
  }
}

function disposeWalk(): void {
  walkSession?.dispose();
  walkSession = undefined;
  updateInventory([]);
}

function updateStatus(message?: string): void {
  if (message !== undefined) {
    statusElement.textContent = message;
    return;
  }
  if (currentResult === undefined || currentBundle === undefined) return;
  const { layout, report } = currentResult;
  const solidVoxels = decodeVoxels(layout.voxels, layout.dims).countNonEmpty();
  const reachability = report.reachable
    ? '全部可达'
    : `${report.deadZones.length} 个死区：${report.deadZones.join('、')}`;
  const reduction = Math.round((1 - currentBundle.visualTriangles / currentBundle.voxelBoxTriangles) * 100);
  const featureNames = { vista: '展望', altRoute: '双路线', shortcutLoop: '近路环', lock: '锁', cycle: '循环', shortcut: '近路' } as const;
  const degraded = layout.validation.degradations.map((entry) =>
    `${featureNames[entry.feature]} ${entry.requested}→${entry.realized}`).join('、');
  const degradationText = degraded.length > 0 ? ` · 已降级：${degraded}` : '';
  statusElement.textContent = `种子 ${layout.seed} · ${reachability} · ${layout.zones.length} 区域 · ${currentBundle.visualTriangles.toLocaleString('zh-CN')} 三角形（减面 ${reduction}%） · ${solidVoxels.toLocaleString('zh-CN')} 体素${degradationText}`;
  statusElement.dataset.reachable = String(report.reachable);
}

function applyResult(result: GenerationResult): void {
  const scene = buildPreviewScene(result.layout);
  preview.rebuild(result.layout, result.report, scene);
  lockPanel.render(result.layout);
  lockPanel.setVisible(state.showLockPanel);
  currentResult = result;
  currentBundle = scene.bundle;
  currentScene = scene;
  updateStatus();
}

function rebuild(): void {
  disposeWalk();
  try {
    applyResult(generateDiorama(state.seed, params));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    updateStatus(`无法重建预览：${detail}`);
    statusElement.dataset.reachable = 'false';
  }
}

function applyLayout(layout: DioramaLayout): void {
  disposeWalk();
  const report = validateAccessibility(layout);
  Object.assign(params, layout.params);
  state.seed = layout.seed;
  gui.controllersRecursive().forEach((controller) => controller.updateDisplay());
  applyResult({ layout, report, diagnostics: report.diagnostics, trace: { plan: '', passes: [], attempts: [] } });
}

function importLayout(json: string): void {
  try {
    applyLayout(deserializeLayout(json));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    updateStatus(`无法导入 layout.json：${detail}`);
    statusElement.dataset.reachable = 'false';
  }
}

function randomSeed(): string {
  const values = new Uint32Array(2);
  crypto.getRandomValues(values);
  return `garden-${(values[0] as number).toString(36)}${(values[1] as number).toString(36)}`;
}

function filename(extension: string): string {
  const seed = currentResult?.layout.seed ?? 'diorama';
  return `${seed.replace(/[^a-zA-Z0-9_-]+/g, '_')}.${extension}`;
}

function download(data: BlobPart, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function startWalk(): void {
  if (currentResult === undefined) return;
  if (walkSession === undefined) {
    walkSession = new WalkSession(preview, currentResult.layout, () => {
      disposeWalk();
      updateStatus();
    }, (mode) => {
      updateStatus(mode === 'pointer' ? UI_LABELS.walkingPointer : UI_LABELS.walkingDrag);
    }, updateInventory);
  }
  walkSession.start();
}

const gui = new GUI({ title: UI_LABELS.panel });
gui.add(state, 'showOverlay').name(UI_LABELS.showOverlay).onChange((visible: boolean) => {
  preview.setOverlayVisible(visible);
});
gui.add(state, 'showLockPanel').name(UI_LABELS.showLockPanel).onChange((visible: boolean) => {
  lockPanel.setVisible(visible);
});
const presetOptions = Object.fromEntries(
  STYLE_PRESETS.map((preset) => [STYLE_PRESET_LABELS[preset.id] ?? preset.id, preset.id]),
);
gui.add(state, 'preset', presetOptions).name(UI_LABELS.preset).onChange((id: string) => {
  const preset = STYLE_PRESETS.find((candidate) => candidate.id === id);
  if (preset === undefined) return;
  Object.assign(params, createDioramaParams(preset.params));
  gui.controllersRecursive().forEach((controller) => controller.updateDisplay());
  rebuild();
});
const seedController = gui.add(state, 'seed').name(UI_LABELS.seed).onFinishChange(rebuild);
const folders = new Map<ParameterGroup, GUI>();
for (const definition of PARAMETER_DEFINITIONS) {
  let folder = folders.get(definition.group);
  if (folder === undefined) {
    folder = gui.addFolder(PARAMETER_GROUP_LABELS[definition.group]);
    folders.set(definition.group, folder);
  }
  folder
    .add(params, definition.key, definition.min, definition.max, definition.step)
    .name(PARAMETER_LABELS[definition.key])
    .onFinishChange(rebuild);
}

const fileInput = document.createElement('input');
fileInput.type = 'file';
fileInput.accept = '.json,application/json';
fileInput.hidden = true;
document.body.appendChild(fileInput);
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file !== undefined) void file.text().then(importLayout);
  fileInput.value = '';
});

const actions = {
  randomSeed: () => {
    state.seed = randomSeed();
    seedController.updateDisplay();
    rebuild();
  },
  rebuild,
  resetCamera: () => {
    if (walkSession !== undefined) walkSession.stop();
    else preview.resetCamera();
  },
  exportGlb: () => {
    void (async () => {
      if (currentResult === undefined || currentBundle === undefined) return;
      try {
        updateStatus('正在导出 GLB…');
        const glb = await exportDioramaGlb(currentResult.layout, currentBundle);
        download(glb.slice().buffer as ArrayBuffer, filename('glb'), 'model/gltf-binary');
        updateStatus();
      } catch (error) {
        updateStatus(`GLB 导出失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  },
  exportLayout: () => {
    if (currentResult === undefined) return;
    download(exportLayoutJson(currentResult.layout), filename('layout.json'), 'application/json');
  },
  importLayout: () => fileInput.click(),
  startWalk,
};
gui.add(actions, 'randomSeed').name(UI_LABELS.randomSeed);
gui.add(actions, 'rebuild').name(UI_LABELS.rebuild);
gui.add(actions, 'resetCamera').name(UI_LABELS.resetCamera);
gui.add(actions, 'exportGlb').name(UI_LABELS.exportGlb);
gui.add(actions, 'exportLayout').name(UI_LABELS.exportLayout);
gui.add(actions, 'importLayout').name(UI_LABELS.importLayout);
gui.add(actions, 'startWalk').name(UI_LABELS.startWalk);

if (import.meta.env.DEV) {
  window.__DIORAMA_DEBUG__ = {
    rebuild,
    setSeed: (seed: string): void => {
      state.seed = seed;
      seedController.updateDisplay();
      rebuild();
    },
    stats: (): PreviewResourceStats => preview.getResourceStats(),
    summary: (): PreviewDebugSummary => {
      if (currentResult === undefined || currentBundle === undefined || currentScene === undefined) {
        throw new Error('No generated layout is available.');
      }
      return {
        seed: currentResult.layout.seed,
        reachable: currentResult.report.reachable,
        deadZones: [...currentResult.report.deadZones],
        zones: currentResult.layout.zones.length,
        connectors: currentResult.layout.connectors.length,
        visualTriangles: currentBundle.visualTriangles,
        voxelBoxTriangles: currentBundle.voxelBoxTriangles,
        locks: currentResult.layout.locks.length,
        keys: currentResult.layout.markers.filter((marker) => marker.kind === 'key').length,
        shortcuts: currentResult.layout.connectors.filter((connector) => connector.shortcut !== undefined).length,
        overlay: preview.getOverlayState(),
        panelVisible: lockPanel.isVisible(),
        synthesizedDoors: currentScene.synthesized,
      };
    },
    startWalk,
    stopWalk: () => walkSession?.stop(),
    walkState: () => {
      if (walkSession === undefined) throw new Error('Walk mode is not active.');
      return walkSession.state();
    },
    inventory: () => walkSession?.inventoryKeys() ?? [],
    doors: () => walkSession?.doorStates() ?? [],
    overlay: () => ({
      ...preview.getOverlayState(),
      panelVisible: lockPanel.isVisible(),
    }),
    setOverlay: (visible: boolean) => {
      state.showOverlay = visible;
      preview.setOverlayVisible(visible);
      gui.controllersRecursive().forEach((controller) => controller.updateDisplay());
    },
    setLockPanel: (visible: boolean) => {
      state.showLockPanel = visible;
      lockPanel.setVisible(visible);
      gui.controllersRecursive().forEach((controller) => controller.updateDisplay());
    },
    placeWalker: (feet: WorldPoint, yaw: number): void => {
      if (walkSession === undefined) throw new Error('Walk mode is not active.');
      walkSession.place(feet, yaw);
    },
    cameraState: (): CameraDebugState => {
      const position = preview.camera.position.clone();
      const forward = preview.camera.getWorldDirection(position.clone()).normalize();
      return {
        fov: preview.camera.fov,
        position: { x: position.x, y: position.y, z: position.z },
        forward: { x: forward.x, y: forward.y, z: forward.z },
      };
    },
    layoutJson: () => {
      if (currentResult === undefined) throw new Error('No layout is available.');
      return exportLayoutJson(currentResult.layout);
    },
    importLayout,
  };
}

rebuild();

if (import.meta.hot !== undefined) {
  import.meta.hot.dispose(() => {
    disposeWalk();
    fileInput.remove();
    gui.destroy();
    lockPanel.setVisible(false);
    preview.dispose();
    delete window.__DIORAMA_DEBUG__;
  });
}
