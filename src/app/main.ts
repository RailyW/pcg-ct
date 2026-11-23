import GUI from 'lil-gui';
import './styles.css';
import { PARAMETER_DEFINITIONS, createDioramaParams, decodeVoxels } from '../core';
import type { ParameterGroup } from '../core';
import { generateDiorama } from '../generation';
import type { GenerationResult } from '../generation';
import type { PreviewDebugSummary } from './debug';
import { DioramaPreview, type PreviewResourceStats } from './preview';
import { PARAMETER_GROUP_LABELS, PARAMETER_LABELS, UI_LABELS } from './ui/labels.zh-CN';

const viewport = document.querySelector<HTMLDivElement>('#viewport');
const status = document.querySelector<HTMLDivElement>('#status');
if (viewport === null || status === null) throw new Error('Preview root elements are missing.');
const statusElement = status;

const preview = new DioramaPreview(viewport);
const params = createDioramaParams();
const state = { seed: 'garden-001' };
let currentResult: GenerationResult | undefined;

function rebuild(): void {
  try {
    currentResult = generateDiorama(state.seed, params);
    const { layout, report } = currentResult;
    preview.rebuild(layout, report);
    const solidVoxels = decodeVoxels(layout.voxels, layout.dims).countNonEmpty();
    const reachability = report.reachable
      ? '全部可达'
      : `${report.deadZones.length} 个死区：${report.deadZones.join('、')}`;
    statusElement.textContent = `种子 ${layout.seed} · ${reachability} · ${layout.zones.length} 个区域 · ${layout.connectors.length} 条连接 · ${solidVoxels.toLocaleString('zh-CN')} 个体素`;
    statusElement.dataset.reachable = String(report.reachable);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    statusElement.textContent = `无法重建预览：${detail}`;
    statusElement.dataset.reachable = 'false';
  }
}

function randomSeed(): string {
  const values = new Uint32Array(2);
  crypto.getRandomValues(values);
  return `garden-${(values[0] as number).toString(36)}${(values[1] as number).toString(36)}`;
}

const gui = new GUI({ title: UI_LABELS.panel });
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

const actions = {
  randomSeed: () => {
    state.seed = randomSeed();
    seedController.updateDisplay();
    rebuild();
  },
  rebuild,
  resetCamera: () => preview.resetCamera(),
};
gui.add(actions, 'randomSeed').name(UI_LABELS.randomSeed);
gui.add(actions, 'rebuild').name(UI_LABELS.rebuild);
gui.add(actions, 'resetCamera').name(UI_LABELS.resetCamera);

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
      if (currentResult === undefined) throw new Error('No generated layout is available.');
      return {
        seed: currentResult.layout.seed,
        reachable: currentResult.report.reachable,
        deadZones: [...currentResult.report.deadZones],
        zones: currentResult.layout.zones.length,
        connectors: currentResult.layout.connectors.length,
      };
    },
  };
}

rebuild();

if (import.meta.hot !== undefined) {
  import.meta.hot.dispose(() => {
    gui.destroy();
    preview.dispose();
    delete window.__DIORAMA_DEBUG__;
  });
}
