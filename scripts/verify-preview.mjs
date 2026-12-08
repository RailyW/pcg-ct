import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const appPort = Number(process.env.PREVIEW_PORT ?? 5187);
const cdpPort = Number(process.env.CDP_PORT ?? 9333);
const headed = process.env.PREVIEW_HEADED === '1';
const screenshotDiffThreshold = 0.03;
const chromeCandidates = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter((candidate) => candidate !== undefined);
const chromePath = chromeCandidates.find((candidate) => existsSync(candidate));
if (chromePath === undefined) {
  throw new Error('Chrome or Edge was not found. Set CHROME_PATH to a browser executable.');
}

const profile = mkdtempSync(join(tmpdir(), 'pcg-preview-'));
// Disable HMR for acceptance: other agents may be editing generation/mesh sources
// concurrently, and a Vite reload would wipe window.__DIORAMA_DEBUG__ mid-test.
const viteConfigPath = join(profile, 'vite.preview.config.mjs');
writeFileSync(viteConfigPath, `export default {\n  root: ${JSON.stringify(resolve('.'))},\n  server: { host: '127.0.0.1', port: ${appPort}, strictPort: true, hmr: false },\n};\n`);
const vite = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--config', viteConfigPath],
  { stdio: ['ignore', 'pipe', 'pipe'] },
);
let browser;
let socket;
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

async function poll(check, label, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const result = await check();
      if (result) return result;
    } catch {
      // The service is not ready yet.
    }
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([once(child, 'exit'), delay(5000)]);
}

try {
  vite.stdout.on('data', () => {});
  vite.stderr.on('data', (chunk) => process.stderr.write(chunk));
  await poll(async () => (await fetch(`http://127.0.0.1:${appPort}`)).ok, 'Vite');

  browser = spawn(chromePath, [
    ...(headed ? [] : ['--headless=new']),
    `--remote-debugging-port=${cdpPort}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profile}`,
    '--window-size=1440,1000',
    '--hide-scrollbars',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  browser.stderr.on('data', () => {});
  await Promise.race([
    poll(async () => (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).ok, 'Chrome CDP'),
    new Promise((_, reject) => browser.once('error', reject)),
  ]);

  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const target = targets.find((item) => item.type === 'page');
  if (!target) throw new Error('No browser page target found.');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', resolveOpen, { once: true });
    socket.addEventListener('error', rejectOpen, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  const errors = [];
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      errors.push(details.exception?.description ?? details.text);
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(message.params.args.map((argument) => argument.value ?? argument.description).join(' '));
    }
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      errors.push(message.params.entry.text);
    }
  });
  const call = (method, params = {}) => new Promise((resolveCall, rejectCall) => {
    const id = ++nextId;
    pending.set(id, { resolve: resolveCall, reject: rejectCall });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) {
      const detail = response.exceptionDetails;
      throw new Error(detail.exception?.description ?? detail.text ?? 'Runtime evaluation failed.');
    }
    return response.result.value;
  };
  const keyParams = {
    KeyW: { key: 'w', windowsVirtualKeyCode: 87 },
    KeyA: { key: 'a', windowsVirtualKeyCode: 65 },
    KeyS: { key: 's', windowsVirtualKeyCode: 83 },
    KeyD: { key: 'd', windowsVirtualKeyCode: 68 },
    Space: { key: ' ', windowsVirtualKeyCode: 32 },
    Escape: { key: 'Escape', windowsVirtualKeyCode: 27 },
  };
  const dispatchKey = (type, code, extra = {}) => call('Input.dispatchKeyEvent', {
    type,
    code,
    ...keyParams[code],
    ...extra,
  });
  const tapKey = async (code) => {
    await dispatchKey('keyDown', code);
    await delay(80);
    await dispatchKey('keyUp', code);
  };
  const clickElement = async (point) => {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
  };
  const dragMouse = async (dx, dy) => {
    const start = { x: 500, y: 500 };
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', buttons: 1, clickCount: 1 });
    for (let index = 1; index <= 10; index += 1) {
      await call('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: start.x + dx * index / 10,
        y: start.y + dy * index / 10,
        button: 'left',
        buttons: 1,
      });
    }
    await call('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: start.x + dx,
      y: start.y + dy,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
  };
  const nextRenderedFrame = () => evaluate('new Promise((resolve) => requestAnimationFrame(() => resolve(true)))');
  const ready = () => evaluate('window.__DIORAMA_DEBUG__?.ready?.()');
  const readWalkState = async () => {
    await nextRenderedFrame();
    const state = await evaluate('window.__DIORAMA_DEBUG__.walkState()');
    const cameraError = Math.hypot(...['x', 'y', 'z'].map((axis) => state.cameraPosition[axis] - state.eye[axis]));
    if (cameraError >= 1e-3) throw new Error(`Camera/eye mismatch: ${cameraError}`);
    const forwardLength = Math.hypot(state.cameraForward.x, state.cameraForward.y, state.cameraForward.z);
    if (Math.abs(forwardLength - 1) > 1e-6) throw new Error(`Camera forward is not normalized: ${forwardLength}`);
    if (state.respawns !== 0) throw new Error(`Capsule respawned ${state.respawns} times.`);
    return state;
  };
  const readCameraState = async () => {
    await nextRenderedFrame();
    return evaluate('window.__DIORAMA_DEBUG__.cameraState()');
  };
  const captureScreenshot = async (path) => {
    const screenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    if (path !== undefined) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(screenshot.data, 'base64'));
    }
    return screenshot.data;
  };
  const screenshotDifference = async (before, after) => evaluate(`(async () => {
    const decode = async (data) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, canvas.width, canvas.height);
    };
    const [left, right] = await Promise.all([decode(${JSON.stringify(before)}), decode(${JSON.stringify(after)})]);
    if (left.width !== right.width || left.height !== right.height) throw new Error('Screenshot dimensions differ.');
    let changed = 0;
    for (let index = 0; index < left.data.length; index += 4) {
      const delta = Math.max(
        Math.abs(left.data[index] - right.data[index]),
        Math.abs(left.data[index + 1] - right.data[index + 1]),
        Math.abs(left.data[index + 2] - right.data[index + 2]),
      );
      if (delta > 12) changed += 1;
    }
    return changed / (left.width * left.height);
  })()`);
  const horizontalAngle = (left, right) => {
    const leftLength = Math.hypot(left.x, left.z);
    const rightLength = Math.hypot(right.x, right.z);
    const cosine = (left.x * right.x + left.z * right.z) / (leftLength * rightLength);
    return Math.acos(Math.max(-1, Math.min(1, cosine)));
  };

  await call('Page.enable');
  await call('Runtime.enable');
  await call('Log.enable');
  if (!headed) {
    await call('Page.addScriptToEvaluateOnNewDocument', {
      source: `HTMLCanvasElement.prototype.requestPointerLock = function () {
        return Promise.reject(new DOMException('Pointer lock disabled for drag-mode acceptance.', 'NotAllowedError'));
      };`,
    });
  }
  await call('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call('Page.navigate', { url: `http://127.0.0.1:${appPort}` });
  await poll(
    () => evaluate("document.readyState === 'complete' && window.__DIORAMA_DEBUG__?.stats().rebuilds > 0 && document.querySelector('#status')?.textContent.includes('体素')"),
    'rendered preview',
  );
  await evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  if (headed) {
    await evaluate(`(() => {
      window.__DIORAMA_DEBUG__.pointerLockErrors = [];
      document.addEventListener('pointerlockerror', () => window.__DIORAMA_DEBUG__.pointerLockErrors.push({ name: 'pointerlockerror', message: 'Browser dispatched pointerlockerror.' }));
      const original = HTMLCanvasElement.prototype.requestPointerLock;
      HTMLCanvasElement.prototype.requestPointerLock = function (...args) {
        const result = original.apply(this, args);
        if (result?.catch) return result.catch((error) => {
          window.__DIORAMA_DEBUG__.pointerLockErrors.push({ name: error.name, message: error.message });
          throw error;
        });
        return result;
      };
    })()`);
  }

  const panelText = await evaluate("document.querySelector('.lil-gui')?.textContent ?? ''");
  // Parameter labels are read from the source of truth rather than duplicated
  // here, so a renamed/removed parameter cannot leave a stale expectation
  // behind (the previous hand-maintained list still required the removed
  // "最大补救连接数"). The TS module cannot be imported by plain Node, so the
  // PARAMETER_LABELS object is extracted from its source text.
  const labelsSource = readFileSync(resolve('src/app/ui/labels.zh-CN.ts'), 'utf8');
  const parameterLabelsBlock = labelsSource.match(/export const PARAMETER_LABELS[^{]*\{([\s\S]*?)\};/);
  if (parameterLabelsBlock === null) {
    throw new Error('Could not locate PARAMETER_LABELS in src/app/ui/labels.zh-CN.ts.');
  }
  const parameterLabels = [...parameterLabelsBlock[1].matchAll(/:\s*'([^']+)'/g)].map((match) => match[1]);
  if (parameterLabels.length === 0) {
    throw new Error('PARAMETER_LABELS in src/app/ui/labels.zh-CN.ts parsed to an empty list.');
  }
  const requiredLabels = [
    '预览控制',
    '中文风格预设',
    '随机种子',
    '地图参数',
    ...parameterLabels,
    '显示动线叠加层',
    '显示锁钥图',
    '随机换一个种子',
    '重建预览',
    '重置观察视角',
    '导出 GLB（含碰撞与导航）',
    '导出 layout.json',
    '重新导入 layout.json',
    '进入胶囊漫游',
  ];
  const missingLabels = requiredLabels.filter((label) => !panelText.includes(label));
  if (missingLabels.length) throw new Error(`Missing Chinese labels: ${missingLabels.join(', ')}`);

  const numberInput = await evaluate("(() => { const input = document.querySelector('.lil-gui .controller.number input'); const rect = input.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, initialValue: input.value }; })()");
  await clickElement(numberInput);
  const selectAll = async () => {
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, modifiers: 2 });
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 });
  };
  const typeDigits = async (value) => {
    for (const digit of value) {
      const keyCode = 48 + Number(digit);
      await call('Input.dispatchKeyEvent', { type: 'keyDown', key: digit, code: `Digit${digit}`, text: digit, unmodifiedText: digit, windowsVirtualKeyCode: keyCode });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', key: digit, code: `Digit${digit}`, windowsVirtualKeyCode: keyCode });
    }
  };
  await selectAll();
  await typeDigits('33');
  const typedNumber = await evaluate("document.querySelector('.lil-gui .controller.number input').value");
  if (typedNumber !== '33') throw new Error(`Inactive GUI number input rejected typed digits: ${typedNumber}`);
  await selectAll();
  await typeDigits(numberInput.initialValue);
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });

  const seedBefore = await evaluate("document.querySelector('#status').textContent");
  await evaluate("Array.from(document.querySelectorAll('.lil-gui button')).find((button) => button.textContent.includes('随机换一个种子')).click()");
  await ready();
  const seedAfter = await evaluate("document.querySelector('#status').textContent");
  if (seedBefore === seedAfter) throw new Error('Random seed button did not update the preview.');

  const exportedLayout = await evaluate('window.__DIORAMA_DEBUG__.layoutJson()');
  await evaluate(`window.__DIORAMA_DEBUG__.importLayout(${JSON.stringify(exportedLayout)})`);
  await ready();
  const importedLayout = await evaluate('window.__DIORAMA_DEBUG__.layoutJson()');
  if (importedLayout !== exportedLayout) throw new Error('Browser layout.json round-trip changed the Layout.');

  const before = await evaluate('window.__DIORAMA_DEBUG__.stats()');
  for (let index = 0; index < 8; index += 1) {
    await evaluate('window.__DIORAMA_DEBUG__.rebuild()');
    await ready();
    await nextRenderedFrame();
  }
  const after = await evaluate('window.__DIORAMA_DEBUG__.stats()');
  for (const key of ['geometries', 'materials', 'programs', 'instancedMeshes']) {
    if (after[key] !== before[key]) {
      throw new Error(`GPU resource ${key} grew: ${before[key]} -> ${after[key]}`);
    }
  }
  if (after.rebuilds - before.rebuilds < 8) throw new Error('Expected at least 8 rebuilds.');
  if (errors.length) throw new Error(`Browser errors: ${errors.join(' | ')}`);

  const screenshotPaths = [];
  const summaries = [];
  for (let index = 1; index <= 30 && summaries.length < 4; index += 1) {
    const seed = `garden-${String(index).padStart(3, '0')}`;
    await evaluate(`window.__DIORAMA_DEBUG__.setSeed(${JSON.stringify(seed)})`);
    await ready();
    await evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const summary = await evaluate('window.__DIORAMA_DEBUG__.summary()');
    if (!summary.reachable) continue;
    summaries.push(summary);
    const screenshotPath = resolve(`docs/images/m3-m5-seed-${summaries.length}.png`);
    mkdirSync(dirname(screenshotPath), { recursive: true });
    const screenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(screenshotPath, Buffer.from(screenshot.data, 'base64'));
    screenshotPaths.push(`docs/images/m3-m5-seed-${summaries.length}.png`);
  }
  if (summaries.length !== 4 || new Set(summaries.map((summary) => summary.seed)).size !== 4) {
    throw new Error(`Expected screenshots from four distinct reachable seeds; found ${summaries.length}.`);
  }

  await evaluate("window.__DIORAMA_DEBUG__.setSeed('garden-001')");
  await ready();
  await nextRenderedFrame();
  const overlayState = await evaluate('window.__DIORAMA_DEBUG__.overlay()');
  if (!overlayState.visible) throw new Error('Mission overlay is not visible by default.');
  if (overlayState.pathSegments < 2) throw new Error(`Overlay critical path has ${overlayState.pathSegments} segments.`);
  if (overlayState.doors < 1) throw new Error('Overlay has no door highlights.');
  if (overlayState.keys < 1) throw new Error('Overlay has no key highlights.');
  const panelShapes = await evaluate("document.querySelectorAll('.lock-panel-svg polygon, .lock-panel-svg rect, .lock-panel-svg line.lock-edge').length");
  if (panelShapes < 4) throw new Error(`Lock panel rendered only ${panelShapes} shapes.`);
  await evaluate('window.__DIORAMA_DEBUG__.setLockPanel(false)');
  const overlayImage = await captureScreenshot(resolve('docs/images/v2-overlay.png'));
  screenshotPaths.push('docs/images/v2-overlay.png');
  await evaluate('window.__DIORAMA_DEBUG__.setLockPanel(true)');
  await evaluate('window.__DIORAMA_DEBUG__.setOverlay(false)');
  await nextRenderedFrame();
  const panelImage = await captureScreenshot(resolve('docs/images/v2-lock-panel.png'));
  screenshotPaths.push('docs/images/v2-lock-panel.png');
  const overlayDifference = await screenshotDifference(overlayImage, panelImage);
  if (overlayDifference < 0.005) throw new Error('Overlay and lock-panel screenshots are indistinguishable.');
  await evaluate('window.__DIORAMA_DEBUG__.setOverlay(true)');
  await nextRenderedFrame();
  if (errors.length) throw new Error(`Browser errors: ${errors.join(' | ')}`);

  const setNumberParameter = async (label, value) => {
    const point = await evaluate(`(() => {
      const controller = Array.from(document.querySelectorAll('.lil-gui .controller.number')).find((candidate) => candidate.querySelector('.name')?.textContent.includes(${JSON.stringify(label)}));
      if (!controller) throw new Error('Missing parameter controller: ' + ${JSON.stringify(label)});
      const input = controller.querySelector('input');
      const rect = input.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    await clickElement(point);
    await selectAll();
    await typeDigits(String(value));
    await dispatchKey('keyDown', 'Enter', { key: 'Enter', windowsVirtualKeyCode: 13 });
    await dispatchKey('keyUp', 'Enter', { key: 'Enter', windowsVirtualKeyCode: 13 });
    await ready();
    await nextRenderedFrame();
  };
  const setSeed = async (seed) => {
    await evaluate(`window.__DIORAMA_DEBUG__.setSeed(${JSON.stringify(seed)})`);
    await ready();
    await nextRenderedFrame();
    return JSON.parse(await evaluate('window.__DIORAMA_DEBUG__.layoutJson()'));
  };
  // `voxels.data` runs x-fastest, then y, then z, so a cell's flat index is
  // x + dims.x * (y + dims.y * z); decode it once instead of scanning runs.
  const decodeVoxels = (layout) => {
    const { dims, voxels } = layout;
    const palette = new Uint8Array(dims.x * dims.y * dims.z);
    let cursor = 0;
    for (const run of voxels.data.split(',')) {
      const [index, length] = run.split('*').map(Number);
      palette.fill(index, cursor, cursor + length);
      cursor += length;
    }
    return (x, y, z) => {
      if (x < 0 || y < 0 || z < 0 || x >= dims.x || y >= dims.y || z >= dims.z) return 'empty';
      return voxels.kinds[palette[x + dims.x * (y + dims.y * z)]];
    };
  };
  const jumpClearanceLayers = (layout) => Math.ceil(
    (layout.agent.height + layout.agent.jumpHeight + 0.1) / layout.units.layerHeight,
  );
  // The capsule has to rise by agent.height through a full jump, so probe a
  // Zone floor cell that is empty from floorY up for that many layers.
  const jumpProbe = (layout) => {
    const kindAt = decodeVoxels(layout);
    const need = jumpClearanceLayers(layout);
    const clears = (x, z, floorY) => {
      if (kindAt(x, floorY - 1, z) === 'empty') return false;
      for (let y = floorY; y < floorY + need; y += 1) {
        if (kindAt(x, y, z) !== 'empty') return false;
        if (kindAt(x + 1, y, z) !== 'empty' || kindAt(x - 1, y, z) !== 'empty' ||
          kindAt(x, y, z + 1) !== 'empty' || kindAt(x, y, z - 1) !== 'empty') return false;
      }
      return true;
    };
    for (const zone of [...layout.zones].sort((left, right) => left.id.localeCompare(right.id))) {
      for (let x = zone.aabb.min.x + 1; x < zone.aabb.max.x - 1; x += 1) {
        for (let z = zone.aabb.min.z + 1; z < zone.aabb.max.z - 1; z += 1) {
          if (!clears(x, z, zone.floorY)) continue;
          return {
            feet: { x: x + 0.5, y: zone.floorY * layout.units.layerHeight, z: z + 0.5 },
            zoneId: zone.id,
          };
        }
      }
    }
    throw new Error(`${layout.seed} has no floor cell with ${need} layers of jump clearance.`);
  };
  // The driven route must visit every key before the goal. `criticalPath` is a
  // post-progression entrance -> goal path and may skip the keys entirely, so
  // rebuild the route from the strict traversal graph the game itself walks.
  const missionRoute = async () => evaluate(`(async () => {
    const validation = await import('/src/validation/index.ts');
    const layout = JSON.parse(window.__DIORAMA_DEBUG__.layoutJson());
    const cellKey = (point) => point.x + ',' + point.y + ',' + point.z;
    const graph = validation.buildTraversalGraph(validation.validationSceneFromLayout(layout), 'strict');
    if (graph.entranceKey === undefined) throw new Error(layout.seed + ' has no entrance node.');
    const openLocks = new Set();
    const segments = [];
    let current = graph.entranceKey;
    for (const keyId of layout.validation.progression.keyOrder) {
      const marker = layout.markers.find((candidate) => candidate.kind === 'key' && candidate.keyId === keyId);
      if (marker === undefined) throw new Error(layout.seed + ' has no marker for key ' + keyId + '.');
      const target = cellKey(marker.position);
      const path = validation.shortestPath(graph, current, target, openLocks);
      if (path.length === 0) {
        throw new Error(layout.seed + ' has no strict route to key ' + keyId + ' from ' + current + ' to ' + target + ' with openLocks [' + [...openLocks].join(',') + '].');
      }
      segments.push({ kind: 'key', keyId, to: target, path });
      current = target;
      const lock = layout.locks.find((candidate) => candidate.keyId === keyId);
      if (lock === undefined) throw new Error(layout.seed + ' has no lock for key ' + keyId + '.');
      openLocks.add(lock.id);
    }
    const goalMarker = layout.markers.find((candidate) => candidate.kind === 'goal');
    if (goalMarker === undefined) throw new Error(layout.seed + ' has no goal marker.');
    const goal = cellKey(goalMarker.position);
    const goalPath = validation.shortestPath(graph, current, goal, openLocks);
    if (goalPath.length === 0) {
      throw new Error(layout.seed + ' has no strict route to goal from ' + current + ' to ' + goal + ' with openLocks [' + [...openLocks].join(',') + '].');
    }
    segments.push({ kind: 'goal', keyId: null, to: goal, path: goalPath });
    const routeKeys = [];
    const keyKeys = [];
    for (const segment of segments) {
      routeKeys.push(...(routeKeys.length === 0 ? segment.path : segment.path.slice(1)));
      if (segment.kind === 'key') keyKeys.push(segment.to);
    }
    const points = routeKeys.map((key) => {
      const node = graph.nodes.get(key);
      if (node === undefined) throw new Error(layout.seed + ' route references unknown node ' + key + '.');
      return node.point;
    });
    const last = points[points.length - 1];
    if (last === undefined || cellKey(last) !== goal) {
      throw new Error(layout.seed + ' route ends at ' + (last === undefined ? 'nothing' : cellKey(last)) + ' instead of the goal ' + goal + '.');
    }
    let previous = -1;
    for (const key of keyKeys) {
      const index = routeKeys.indexOf(key);
      if (index <= previous) throw new Error(layout.seed + ' route visits key ' + key + ' out of order (at ' + index + ').');
      previous = index;
    }
    return {
      entranceKey: graph.entranceKey,
      goal,
      keys: keyKeys,
      openLocks: [...openLocks],
      points,
      walkable: [...graph.nodes.keys()],
    };
  })()`);
  const primaryPath = (connector) => {
    const cells = connector.cells;
    const half = cells.length / 2;
    if (Number.isInteger(half) && half >= 2) {
      const first = cells[0];
      const laneFirst = cells[half];
      const offset = { x: laneFirst.x - first.x, z: laneFirst.z - first.z };
      if (
        Math.abs(offset.x) + Math.abs(offset.z) === 1 &&
        Array.from({ length: half }, (_, index) => {
          const primary = cells[index];
          const lane = cells[index + half];
          return lane.x - primary.x === offset.x && lane.z - primary.z === offset.z && lane.y === primary.y;
        }).every(Boolean)
      ) return cells.slice(0, half);
    }
    return cells;
  };
  const zoneEntry = (layout, connector, path) => {
    const endpoint = path[0];
    const next = path[1];
    const dx = Math.sign(next.x - endpoint.x);
    const dz = Math.sign(next.z - endpoint.z);
    const support = { x: endpoint.x - dx, y: endpoint.y, z: endpoint.z - dz };
    for (const zoneId of [connector.from, connector.to]) {
      const zone = layout.zones.find((candidate) => candidate.id === zoneId);
      if (
        support.y === zone.floorY - 1 &&
        support.x >= zone.aabb.min.x && support.x < zone.aabb.max.x &&
        support.z >= zone.aabb.min.z && support.z < zone.aabb.max.z
      ) {
        return {
          position: {
            x: support.x + 0.5,
            y: zone.floorY * layout.units.layerHeight,
            z: support.z + 0.5,
          },
          zoneId,
        };
      }
    }
    return undefined;
  };
  const connectorProbe = (layout, kind) => {
    for (const connector of layout.connectors.filter((candidate) => candidate.kind === kind)) {
      const path = primaryPath(connector);
      if (path.length < 2) continue;
      const firstDirection = `${Math.sign(path[1].x - path[0].x)},${Math.sign(path[1].z - path[0].z)}`;
      const straight = path.slice(1).every((cell, index) =>
        `${Math.sign(cell.x - path[index].x)},${Math.sign(cell.z - path[index].z)}` === firstDirection
      );
      if (!straight) continue;
      const ascending = path.at(-1).y >= path[0].y ? path : [...path].reverse();
      const start = zoneEntry(layout, connector, ascending);
      const finish = zoneEntry(layout, connector, [...ascending].reverse());
      if (start === undefined || finish === undefined) continue;
      const first = ascending[0];
      const second = ascending[1];
      const dx = Math.sign(second.x - first.x);
      const dz = Math.sign(second.z - first.z);
      const rise = finish.position.y - start.position.y;
      if (rise <= 0) continue;
      return {
        id: connector.id,
        kind,
        start: start.position,
        finish: finish.position,
        yaw: Math.atan2(-dx, -dz),
        rise,
      };
    }
    return undefined;
  };
  const requireProbe = (layout, kind) => {
    const probe = connectorProbe(layout, kind);
    if (probe === undefined) {
      const kinds = layout.connectors.map((connector) => connector.kind);
      throw new Error(`${layout.seed} has no straight ${kind} with direct Zone entries: ${JSON.stringify(kinds)}`);
    }
    return probe;
  };
  let pointerLockDiagnostics;
  const clickWalkButton = async () => {
    const walkButton = await evaluate("(() => { const button = Array.from(document.querySelectorAll('.lil-gui button')).find((candidate) => candidate.textContent.includes('进入胶囊漫游')); const rect = button.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; })()");
    await clickElement(walkButton);
    await poll(async () => {
      const state = await readWalkState();
      return state.active && state.onFloor;
    }, 'active grounded capsule roaming');
    let state = await readWalkState();
    if (headed && !state.pointerLocked) {
      await delay(500);
      state = await readWalkState();
    }
    if (headed) {
      pointerLockDiagnostics ??= await evaluate(`({ status: document.querySelector('#status').textContent, lockElement: document.pointerLockElement?.tagName ?? null, focused: document.hasFocus(), errors: window.__DIORAMA_DEBUG__.pointerLockErrors ?? [] })`);
    } else if (state.pointerLocked) {
      throw new Error('Drag-mode acceptance unexpectedly acquired pointer lock.');
    }
    const hint = await evaluate("document.querySelector('#status').textContent");
    const expectedHint = state.pointerLocked ? '指针锁定模式' : '左键拖动模式';
    if (!hint.includes(expectedHint) || !hint.includes('WASD') || !hint.includes('空格')) {
      throw new Error(`Missing Chinese roaming hint: ${hint}`);
    }
    const camera = await readCameraState();
    if (camera.fov !== 72) throw new Error(`Walk FOV is ${camera.fov}, expected 72.`);
    return state;
  };
  const leaveRoaming = async () => {
    await tapKey('Escape');
    await poll(() => evaluate("!document.querySelector('#status').textContent.includes('WASD')"), 'ESC to leave roaming');
  };
  const placeWalker = async (feet, yaw) => {
    await evaluate(`window.__DIORAMA_DEBUG__.placeWalker(${JSON.stringify(feet)}, ${yaw})`);
    await poll(async () => (await readWalkState()).onFloor, 'placed capsule to settle', 5000);
    return readWalkState();
  };
  const lookRight = async () => {
    const before = await readWalkState();
    const beforeImage = await captureScreenshot();
    await dragMouse(400, 0);
    const after = await readWalkState();
    const afterImage = await captureScreenshot();
    const yawDelta = Math.abs(after.yaw - before.yaw);
    const forwardAngle = horizontalAngle(before.cameraForward, after.cameraForward);
    const pixelDifference = await screenshotDifference(beforeImage, afterImage);
    if (yawDelta < 0.6) throw new Error(`Right drag changed yaw by only ${yawDelta}.`);
    if (forwardAngle < Math.PI / 6) throw new Error(`Camera forward changed by only ${forwardAngle} rad.`);
    if (pixelDifference < screenshotDiffThreshold) {
      throw new Error(`Look screenshots differ by only ${(pixelDifference * 100).toFixed(2)}% of pixels.`);
    }
    return { yawDelta, forwardAngle, pixelDifference };
  };
  const walkForwardFor = async (durationMs = 1050) => {
    const before = await readWalkState();
    await dispatchKey('keyDown', 'KeyW');
    try {
      await delay(durationMs);
    } finally {
      await dispatchKey('keyUp', 'KeyW');
    }
    const after = await readWalkState();
    const dx = after.feet.x - before.feet.x;
    const dz = after.feet.z - before.feet.z;
    const distance = Math.hypot(dx, dz);
    const forwardLength = Math.hypot(after.cameraForward.x, after.cameraForward.z);
    const cosine = (dx * after.cameraForward.x + dz * after.cameraForward.z) / (distance * forwardLength);
    if (distance <= 1) throw new Error(`W moved only ${distance.toFixed(3)}m.`);
    if (cosine < 0.95) throw new Error(`W movement/camera cosine is ${cosine}.`);
    return { distance, cosine, start: before.feet, end: after.feet };
  };
  const walkTo = async (target, direction) => {
    let state = await readWalkState();
    await dispatchKey('keyDown', 'KeyW');
    try {
      const started = Date.now();
      while (Date.now() - started < 15000) {
        state = await readWalkState();
        const distance = Math.hypot(state.feet.x - target.x, state.feet.z - target.z);
        const heightReached = direction === 'up'
          ? state.feet.y >= target.y - 0.1
          : state.feet.y <= target.y + 0.1;
        if (distance < 0.25 && heightReached) return state;
        await delay(40);
      }
    } finally {
      await dispatchKey('keyUp', 'KeyW');
    }
    throw new Error(`Capsule could not walk ${direction} to ${JSON.stringify(target)}; stopped at ${JSON.stringify(state.feet)}.`);
  };

  // v2: one lock and one shortcut keep the real-keyboard acceptance route short.
  await setNumberParameter('钥匙门数量', 1);
  await setNumberParameter('近路数量', 1);
  await setNumberParameter('循环模式数量', 3);
  const gardenLayout = await setSeed('garden-003');

  // ---- basic roaming: real drag look, pitch, WASD movement, jump, orbit restore ----
  const initialWalkState = await clickWalkButton();
  await captureScreenshot(resolve('docs/images/walk-enter.png'));
  screenshotPaths.push('docs/images/walk-enter.png');
  await dragMouse(-400, 0);
  await readWalkState();
  await captureScreenshot(resolve('docs/images/walk-left.png'));
  screenshotPaths.push('docs/images/walk-left.png');

  const look = await lookRight();
  const pitchBefore = await readWalkState();
  await dragMouse(0, -180);
  const pitchAfter = await readWalkState();
  if (pitchAfter.pitch <= pitchBefore.pitch || pitchAfter.pitch > Math.PI * 85 / 180 + 1e-6) {
    throw new Error(`Upward drag produced invalid pitch ${pitchBefore.pitch} -> ${pitchAfter.pitch}.`);
  }
  await captureScreenshot(resolve('docs/images/walk-look-up.png'));
  screenshotPaths.push('docs/images/walk-look-up.png');
  await dragMouse(0, 180);

  const jumpProbePoint = jumpProbe(gardenLayout);
  console.log(JSON.stringify({
    jumpProbe: jumpProbePoint,
    jumpClearanceLayers: jumpClearanceLayers(gardenLayout),
  }));
  const origin = await readWalkState();
  let jumpRise = 0;
  let jumpLandingMs = 0;
  try {
    await placeWalker(jumpProbePoint.feet, origin.yaw);
    await nextRenderedFrame();
    await nextRenderedFrame();
    const jumpOrigin = await readWalkState();
    await dispatchKey('keyDown', 'Space');
    let jumpHeldState = jumpOrigin;
    let jumpMaximum = jumpOrigin.cameraPosition.y;
    const jumpStarted = Date.now();
    // Software-rendered Chromium can deliver only one frame in 80 ms. Hold Space
    // until the real camera reaches the required height instead of releasing it
    // before the next physics frame has had a chance to run.
    while (Date.now() - jumpStarted < 1500 && jumpMaximum - jumpOrigin.cameraPosition.y < 0.8) {
      jumpHeldState = await readWalkState();
      if (jumpHeldState.cameraPosition.y > jumpMaximum) {
        jumpMaximum = jumpHeldState.cameraPosition.y;
        if (jumpMaximum - jumpOrigin.cameraPosition.y >= 0.75) {
          await captureScreenshot(resolve('docs/images/walk-jump.png'));
        }
      }
      await delay(20);
    }
    await dispatchKey('keyUp', 'Space');
    let jumpLanded = false;
    const landingStarted = Date.now();
    while (Date.now() - landingStarted < 1500) {
      const state = await readWalkState();
      if (state.cameraPosition.y > jumpMaximum) {
        jumpMaximum = state.cameraPosition.y;
        if (jumpMaximum - jumpOrigin.cameraPosition.y >= 0.75) {
          await captureScreenshot(resolve('docs/images/walk-jump.png'));
        }
      }
      if (
        jumpMaximum - jumpOrigin.cameraPosition.y >= 0.8 &&
        state.onFloor &&
        Math.abs(state.feet.y - jumpOrigin.feet.y) < 0.15 &&
        Date.now() - landingStarted > 100
      ) {
        jumpLanded = true;
        jumpLandingMs = Date.now() - jumpStarted;
        break;
      }
      await delay(20);
    }
    jumpRise = jumpMaximum - jumpOrigin.cameraPosition.y;
    if (jumpRise < 0.8) throw new Error(`Camera rose only ${jumpRise.toFixed(3)}m during jump: ${JSON.stringify({ jumpOrigin, jumpHeldState })}`);
    if (!jumpLanded) throw new Error('Capsule did not land within 1.5 seconds after jumping.');
    screenshotPaths.push('docs/images/walk-jump.png');
  } finally {
    await placeWalker(origin.feet, origin.yaw);
    await nextRenderedFrame();
    await nextRenderedFrame();
  }

  const movement = await walkForwardFor();
  await leaveRoaming();
  const orbitBefore = await readCameraState();
  if (orbitBefore.fov !== 42) throw new Error(`Orbit FOV did not restore: ${orbitBefore.fov}.`);
  await dragMouse(350, 0);
  await delay(250);
  const orbitAfter = await readCameraState();
  const orbitAngle = horizontalAngle(orbitBefore.forward, orbitAfter.forward);
  if (orbitAngle < 0.1) throw new Error(`Orbit drag changed forward by only ${orbitAngle} rad.`);

  await clickWalkButton();
  const reenteredLook = await lookRight();
  const reenteredMovement = await walkForwardFor();
  await leaveRoaming();
  if (errors.length) throw new Error(`Browser errors: ${errors.join(' | ')}`);

  // ---- acceptance: three fixed seeds follow entrance -> keys -> doors -> goal on G_min ----
  const cellKey = (cell) => `${cell.x},${cell.y},${cell.z}`;
  const missionResults = [];
  for (const missionSeed of ['exp-0', 'exp-1', 'exp-2']) {
    const missionLayout = await setSeed(missionSeed);
    if (!missionLayout.validation.reachable) {
      throw new Error(`${missionSeed} is unreachable: ${JSON.stringify(missionLayout.validation.issues)}`);
    }
    const route = await missionRoute();
    console.log(JSON.stringify({
      missionSeed,
      locks: missionLayout.locks.length,
      keyOrder: missionLayout.validation.progression.keyOrder,
      routeCells: route.points.length,
      keys: route.keys,
      goal: route.goal,
      openLocks: route.openLocks,
      verticals: missionLayout.connectors
        .filter((connector) => connector.kind === 'ladder' || connector.kind === 'shaft')
        .map((connector) => connector.id),
    }));

  const worldTarget = (cell) => ({
    x: (cell.x + 0.5) * missionLayout.units.cellSize,
    y: cell.y * missionLayout.units.layerHeight,
    z: (cell.z + 0.5) * missionLayout.units.cellSize,
  });
  const verticalCells = new Set();
  const climbConnectors = missionLayout.connectors.filter(
    (connector) => connector.kind === 'ladder' || connector.kind === 'shaft',
  );
  for (const connector of climbConnectors) {
    for (const cell of connector.cells) verticalCells.add(cellKey(cell));
  }
  const walkable = new Set(route.walkable);
  const kindAt = decodeVoxels(missionLayout);
  const solid = (kind) => kind !== 'empty' && kind !== 'ladder';
  const headLayers = Math.ceil(missionLayout.agent.height / missionLayout.units.layerHeight);
  // The walker grabs a ladder as soon as the capsule centre crosses into the
  // ladder cell, so an approach along the climbing face can pin the capsule
  // half a cell under the floor above and stall the ascent. When that overhang
  // is there, walk to the side lane first and start the climb at cell centre.
  const climbBlocked = (entry, exit, attach) => {
    const size = missionLayout.units.cellSize;
    const radius = missionLayout.agent.radius;
    const centerX = (entry.x + 0.5) * size - attach.x * size / 2;
    const centerZ = (entry.z + 0.5) * size - attach.z * size / 2;
    for (let y = entry.y; y <= exit.y + headLayers; y += 1) {
      for (let x = Math.floor((centerX - radius) / size); x <= Math.floor((centerX + radius) / size); x += 1) {
        for (let z = Math.floor((centerZ - radius) / size); z <= Math.floor((centerZ + radius) / size); z += 1) {
          if (solid(kindAt(x, y, z))) return true;
        }
      }
    }
    return false;
  };
  const climbFace = (connector, cell) => {
    const lower = connector.endpoints?.lower;
    if (lower === undefined) return undefined;
    const dx = cell.x - lower.x;
    const dz = cell.z - lower.z;
    if (dx === 0 && dz === 0) return undefined;
    return Math.abs(dx) >= Math.abs(dz)
      ? { x: Math.sign(dx), z: 0 }
      : { x: 0, z: Math.sign(dz) };
  };
  const climbAt = (cell) => climbConnectors.find((connector) =>
    connector.cells.some((candidate) => candidate.x === cell.x && candidate.z === cell.z));
  // A ladder or shaft shows up as one route cell per layer. Keep only the cell
  // where the route leaves the column, so the capsule climbs or descends the
  // shaft in one move instead of targeting rungs it is not standing on. The
  // run's direction decides when that waypoint counts as reached.
  const waypoints = [];
  for (let index = 0; index < route.points.length; index += 1) {
    const start = route.points[index];
    let end = index;
    while (end + 1 < route.points.length &&
      route.points[end + 1].x === start.x && route.points[end + 1].z === start.z) end += 1;
    const exit = route.points[end];
    const target = {
      ...worldTarget(exit),
      vertical: exit.y !== start.y && verticalCells.has(cellKey(exit)),
      descending: exit.y < start.y,
    };
    if (exit.y > start.y && verticalCells.has(cellKey(exit))) {
      const path = route.points[index - 1];
      const connector = climbAt(start);
      target.attach = connector === undefined ? undefined : climbFace(connector, start);
      target.column = { x: start.x, z: start.z };
      if (target.attach !== undefined && path !== undefined &&
        path.x === start.x - target.attach.x && path.y === start.y &&
        path.z === start.z - target.attach.z && climbBlocked(start, exit, target.attach)) {
        const sides = target.attach.x !== 0
          ? [{ x: 0, z: 1 }, { x: 0, z: -1 }]
          : [{ x: 1, z: 0 }, { x: -1, z: 0 }];
        for (const side of sides) {
          const lane = { x: start.x + side.x, y: start.y, z: start.z + side.z };
          const behind = { x: path.x + side.x, y: path.y, z: path.z + side.z };
          if (!walkable.has(cellKey(lane)) || !walkable.has(cellKey(behind))) continue;
          if (verticalCells.has(cellKey(lane))) continue;
          waypoints.push({ ...worldTarget(behind), vertical: false, descending: false });
          waypoints.push({ ...worldTarget(lane), vertical: false, descending: false });
          break;
        }
      }
    }
    const previous = waypoints.at(-1);
    if (
      previous === undefined ||
      Math.hypot(previous.x - target.x, previous.z - target.z) > 1e-6 ||
      Math.abs(previous.y - target.y) > 1e-6
    ) {
      waypoints.push(target);
    }
    index = end;
  }

  await clickWalkButton();
  await poll(async () => (await readWalkState()).onFloor, 'mission start grounded', 5000);
  const missionStarted = Date.now();
  const missionTimeoutMs = Number(process.env.PREVIEW_MISSION_TIMEOUT_MS ?? 300000);
  const traceMission = process.env.PREVIEW_TRACE === '1';
  let lastMissionTrace = 0;
  let lastWaitLanding = 0;
  let missionState = await readWalkState();
  let targetIndex = 0;
  let holdingBack = false;
  try {
    while (targetIndex < waypoints.length && Date.now() - missionStarted < missionTimeoutMs) {
      missionState = await readWalkState();
      if (traceMission && Date.now() - lastMissionTrace > 5000) {
        console.log('MISSION_TRACE', JSON.stringify({ targetIndex, feet: missionState.feet, climbing: missionState.climbing, onFloor: missionState.onFloor, respawns: missionState.respawns, yaw: missionState.yaw }));
        lastMissionTrace = Date.now();
      }
      const target = waypoints[targetIndex];
      const dx = target.x - missionState.feet.x;
      const dz = target.z - missionState.feet.z;
      const horizontal = Math.hypot(dx, dz);
      const vertical = target.y - missionState.feet.y;
      const verticalAtLevel = target.vertical && horizontal < 1.5 && (target.descending
        ? missionState.feet.y <= target.y + 0.25
        : missionState.feet.y >= target.y - 0.25);
      const reached = target.vertical
        // A ladder/shaft waypoint is cleared once the capsule reached the level
        // where the route leaves the column AND settled on the floor there. It
        // stays inside the shaft column, so horizontal distance never reaches
        // 0.5. Climbing and descending need opposite inequalities: counting a
        // descent from the lip strands the walk above the floor it was meant to
        // reach. Advancing while still climbing or airborne would re-aim the
        // capsule mid-air and send it off the upper landing.
        ? !missionState.climbing && missionState.onFloor && verticalAtLevel
        : !missionState.climbing && horizontal < 0.5 && Math.abs(vertical) < 0.6;
      if (traceMission && verticalAtLevel && (missionState.climbing || !missionState.onFloor) &&
        Date.now() - lastWaitLanding > 1000) {
        console.log('MISSION_WAIT_LANDING', JSON.stringify({ targetIndex, feet: missionState.feet, climbing: missionState.climbing, onFloor: missionState.onFloor }));
        lastWaitLanding = Date.now();
      }
      if (reached) {
        if (traceMission) console.log('MISSION_REACHED', JSON.stringify({ targetIndex, target, feet: missionState.feet, climbing: missionState.climbing, respawns: missionState.respawns }));
        // Never let the previous waypoint's movement input leak into the next
        // one: stop moving first, then advance. The next iteration re-aims
        // before it presses a movement key again.
        await dispatchKey('keyUp', 'KeyW');
        await dispatchKey('keyUp', 'KeyS');
        holdingBack = false;
        targetIndex += 1;
        if (traceMission) console.log('MISSION_SWITCH', JSON.stringify({ targetIndex, feet: missionState.feet, yaw: missionState.yaw }));
        continue;
      }
      let desiredYaw;
      if (!missionState.climbing && missionState.onFloor && target.attach !== undefined &&
        target.column !== undefined &&
        Math.floor(missionState.feet.x) === target.column.x &&
        Math.floor(missionState.feet.z) === target.column.z) {
        // Standing inside the shaft cell: face the climbing face so the capsule
        // grabs the ladder at cell centre, clear of the floor on the near side.
        desiredYaw = Math.atan2(-target.attach.x, -target.attach.z);
      } else if (!missionState.climbing && missionState.onFloor && horizontal > 0.28) {
        desiredYaw = Math.atan2(-dx, -dz);
      }
      if (desiredYaw !== undefined) {
        let yawDelta = desiredYaw - missionState.yaw;
        while (yawDelta > Math.PI) yawDelta -= Math.PI * 2;
        while (yawDelta < -Math.PI) yawDelta += Math.PI * 2;
        if (Math.abs(yawDelta) > 0.07) {
          const pixels = Math.max(-600, Math.min(600, -yawDelta / 0.002));
          // A turn frame never moves: release both keys before dragging. Moving
          // with the old heading is what walked the capsule off the upper lip.
          await dispatchKey('keyUp', 'KeyW');
          await dispatchKey('keyUp', 'KeyS');
          if (traceMission) console.log('MISSION_TURN', JSON.stringify({ targetIndex, feet: missionState.feet, yaw: missionState.yaw, desiredYaw, yawDelta }));
          await dragMouse(pixels, 0);
          // Do not move with a partially corrected heading on small platforms.
          // The next iteration either continues turning or re-engages W/S.
          await delay(55);
          continue;
        }
      }
      // Movement resumes only once the heading is aligned (or no re-aim is due).
      // At an upper shaft lip W ascends; S backs down when the next target is lower.
      const descend = target.vertical && missionState.climbing && vertical < -0.6;
      if (descend !== holdingBack) {
        if (descend) {
          await dispatchKey('keyUp', 'KeyW');
          await dispatchKey('keyDown', 'KeyS');
        } else {
          await dispatchKey('keyUp', 'KeyS');
          await dispatchKey('keyDown', 'KeyW');
        }
        holdingBack = descend;
      }
      await dispatchKey('keyDown', holdingBack ? 'KeyS' : 'KeyW');
      await delay(55);
    }
  } finally {
    await dispatchKey('keyUp', 'KeyW');
    await dispatchKey('keyUp', 'KeyS');
  }
  missionState = await readWalkState();
  if (targetIndex < waypoints.length) {
    throw new Error(`Mission walk stopped at target ${targetIndex}/${waypoints.length} after ${Date.now() - missionStarted}ms at ${JSON.stringify(missionState.feet)}.`);
  }
  const inventory = await evaluate('window.__DIORAMA_DEBUG__.inventory()');
  const doorStates = await evaluate('window.__DIORAMA_DEBUG__.doors()');
  const expectedKeys = missionLayout.validation.progression.keyOrder;
  for (const keyId of expectedKeys) {
    if (!inventory.includes(keyId)) throw new Error(`Key ${keyId} was not picked up; inventory=${JSON.stringify(inventory)}.`);
  }
  const lockDoors = doorStates.filter((door) => door.kind === 'lock');
  if (lockDoors.length < 1 || lockDoors.some((door) => !door.open)) {
    throw new Error(`Lock doors did not open: ${JSON.stringify(lockDoors)}`);
  }
  const goal = missionLayout.markers.find((marker) => marker.kind === 'goal');
  if (goal === undefined) throw new Error('Mission layout has no goal marker.');
  const goalWorld = worldTarget(goal.position);
  if (Math.hypot(missionState.feet.x - goalWorld.x, missionState.feet.z - goalWorld.z) > 1.2) {
    throw new Error(`Mission ended ${JSON.stringify(missionState.feet)}, not at the goal ${JSON.stringify(goalWorld)}.`);
  }
  await evaluate('window.__DIORAMA_DEBUG__.setOverlay(true)');
  const goalScreenshot = `docs/images/v2-mission-goal-${missionSeed}.png`;
  await captureScreenshot(resolve(goalScreenshot));
  screenshotPaths.push(goalScreenshot);
  missionResults.push({
    seed: missionSeed,
    locks: lockDoors.length,
    keys: expectedKeys,
    inventory,
    doorStates: lockDoors,
    targets: waypoints.length,
    walkedTargets: targetIndex,
    durationMs: Date.now() - missionStarted,
    finalFeet: missionState.feet,
  });
  await leaveRoaming();
  if (errors.length) throw new Error(`Browser errors: ${errors.join(' | ')}`);
  }

  console.log(JSON.stringify({
    panel: '全部中文标签存在',
    inactiveNumberInput: `数字键入生效：${numberInput.initialValue} -> ${typedNumber} -> ${numberInput.initialValue}`,
    randomSeed: '按钮已更新种子',
    rebuilds: after.rebuilds - before.rebuilds,
    before,
    after,
    summaries,
    walkState: initialWalkState,
    lookMode: headed
      ? initialWalkState.pointerLocked ? 'headed-pointer-lock' : 'headed-cdp-pointer-lock-unavailable-drag-fallback'
      : 'headless-forced-drag-fallback',
    pointerLocked: initialWalkState.pointerLocked,
    pointerLockDiagnostics: pointerLockDiagnostics ?? { forcedDragFallback: true },
    screenshotDiffThreshold,
    look,
    pitch: { before: pitchBefore.pitch, after: pitchAfter.pitch },
    movement,
    jump: { cameraRise: jumpRise, landedWithinMs: jumpLandingMs },
    orbit: { restoredFov: orbitAfter.fov, dragForwardAngle: orbitAngle },
    reentry: { look: reenteredLook, movement: reenteredMovement },
    overlay: overlayState,
    lockPanelShapes: panelShapes,
    missions: missionResults,
    layoutRoundTrip: '浏览器导出再导入字节一致',
    browserErrors: errors,
    screenshots: screenshotPaths,
  }, null, 2));
} finally {
  if (socket) socket.close();
  await stopProcess(browser);
  await stopProcess(vite);
  rmSync(profile, { recursive: true, force: true });
}
