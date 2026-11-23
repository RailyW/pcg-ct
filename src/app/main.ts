import GUI from 'lil-gui';
import './styles.css';
import {
  PARAMETER_DEFINITIONS,
  createDioramaParams,
  decodeVoxels,
  validateDioramaParams,
} from '../core';
import { createExampleLayout } from './example-layout';
import { DioramaPreview, type PreviewResourceStats } from './preview';
import { PARAMETER_LABELS, UI_LABELS } from './ui/labels.zh-CN';

const viewport = document.querySelector<HTMLDivElement>('#viewport');
const status = document.querySelector<HTMLDivElement>('#status');
if (viewport === null || status === null) throw new Error('Preview root elements are missing.');
const statusElement = status;

const preview = new DioramaPreview(viewport);
const params = createDioramaParams();
const state = { seed: 'garden-001' };

function rebuild(): void {
  try {
    const validParams = validateDioramaParams(params);
    const layout = createExampleLayout(state.seed, validParams);
    preview.rebuild(layout);
    const solidVoxels = decodeVoxels(layout.voxels, layout.dims).countNonEmpty();
    statusElement.textContent = `种子 ${layout.seed} · ${solidVoxels.toLocaleString('zh-CN')} 个体素 · ${layout.dims.x} × ${layout.dims.z} 格`;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    statusElement.textContent = `无法重建预览：${detail}`;
  }
}

function randomSeed(): string {
  const values = new Uint32Array(2);
  crypto.getRandomValues(values);
  return `garden-${(values[0] as number).toString(36)}${(values[1] as number).toString(36)}`;
}

const gui = new GUI({ title: UI_LABELS.panel });
const seedController = gui.add(state, 'seed').name(UI_LABELS.seed).onFinishChange(rebuild);
const parameterFolder = gui.addFolder(UI_LABELS.parameters);
for (const definition of PARAMETER_DEFINITIONS) {
  parameterFolder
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
    stats: (): PreviewResourceStats => preview.getResourceStats(),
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
