import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
const vite = spawn(
  process.execPath,
  ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(appPort), '--strictPort'],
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
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.text);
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
  const requiredLabels = [
    '预览控制',
    '中文风格预设',
    '随机种子',
    '地图参数',
    '地图宽度（格）',
    '地图深度（格）',
    '高度层数',
    '区域数量（含叠层）',
    '最大高度档数',
    '每档高差（层）',
    '最少桥梁数量',
    '通道最大宽度（格）',
    '最大补救连接数',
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
  const seedAfter = await evaluate("document.querySelector('#status').textContent");
  if (seedBefore === seedAfter) throw new Error('Random seed button did not update the preview.');

  const exportedLayout = await evaluate('window.__DIORAMA_DEBUG__.layoutJson()');
  await evaluate(`window.__DIORAMA_DEBUG__.importLayout(${JSON.stringify(exportedLayout)})`);
  const importedLayout = await evaluate('window.__DIORAMA_DEBUG__.layoutJson()');
  if (importedLayout !== exportedLayout) throw new Error('Browser layout.json round-trip changed the Layout.');

  const before = await evaluate('window.__DIORAMA_DEBUG__.stats()');
  await evaluate("(() => { for (let index = 0; index < 25; index += 1) window.__DIORAMA_DEBUG__.rebuild(); })()");
  await evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const after = await evaluate('window.__DIORAMA_DEBUG__.stats()');
  for (const key of ['geometries', 'materials', 'programs', 'instancedMeshes']) {
    if (after[key] !== before[key]) {
      throw new Error(`GPU resource ${key} grew: ${before[key]} -> ${after[key]}`);
    }
  }
  if (after.rebuilds - before.rebuilds < 25) throw new Error('Expected at least 25 rebuilds.');
  if (errors.length) throw new Error(`Browser errors: ${errors.join(' | ')}`);

  const screenshotPaths = [];
  const summaries = [];
  for (const [index, seed] of ['garden-001', 'garden-002', 'garden-003', 'garden-004'].entries()) {
    await evaluate(`window.__DIORAMA_DEBUG__.setSeed(${JSON.stringify(seed)})`);
    await evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    const summary = await evaluate('window.__DIORAMA_DEBUG__.summary()');
    if (!summary.reachable) throw new Error(`${seed} has dead zones: ${summary.deadZones.join(', ')}`);
    summaries.push(summary);
    const screenshotPath = resolve(`docs/images/m3-m5-seed-${index + 1}.png`);
    mkdirSync(dirname(screenshotPath), { recursive: true });
    const screenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(screenshotPath, Buffer.from(screenshot.data, 'base64'));
    screenshotPaths.push(`docs/images/m3-m5-seed-${index + 1}.png`);
  }
  if (new Set(summaries.map((summary) => summary.seed)).size !== 4) {
    throw new Error('Expected screenshots from four distinct seeds.');
  }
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
    await nextRenderedFrame();
  };
  const setSeed = async (seed) => {
    await evaluate(`window.__DIORAMA_DEBUG__.setSeed(${JSON.stringify(seed)})`);
    await nextRenderedFrame();
    return JSON.parse(await evaluate('window.__DIORAMA_DEBUG__.layoutJson()'));
  };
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

  // The default garden-001 layout has no ramp. Keep the seed and use valid UI parameters
  // so the required ramp/stair pair is exercised without changing generation code.
  await setNumberParameter('最少桥梁数量', 1);
  await setNumberParameter('区域数量（含叠层）', 6);
  await setNumberParameter('最大高度档数', 3);
  await setNumberParameter('每档高差（层）', 2);
  let layout = await setSeed('garden-001');
  const initialProbe = requireProbe(layout, 'ramp');
  requireProbe(layout, 'stair');
  const initialWalkState = await clickWalkButton();
  await captureScreenshot(resolve('docs/images/walk-enter.png'));
  screenshotPaths.push('docs/images/walk-enter.png');
  await dragMouse(-400, 0);
  await readWalkState();
  await captureScreenshot(resolve('docs/images/walk-left.png'));
  screenshotPaths.push('docs/images/walk-left.png');

  await placeWalker(initialProbe.start, initialProbe.yaw + 0.8);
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
  const movement = await walkForwardFor();

  await placeWalker(initialProbe.start, initialProbe.yaw);
  const jumpStart = await readWalkState();
  await dispatchKey('keyDown', 'Space');
  await delay(80);
  const jumpHeldState = await readWalkState();
  await dispatchKey('keyUp', 'Space');
  let jumpMaximum = jumpStart.cameraPosition.y;
  let jumpLanded = false;
  let jumpLandingMs = 0;
  const jumpStarted = Date.now();
  while (Date.now() - jumpStarted < 1500) {
    const state = await readWalkState();
    if (state.cameraPosition.y > jumpMaximum) {
      jumpMaximum = state.cameraPosition.y;
      if (jumpMaximum - jumpStart.cameraPosition.y >= 0.75) {
        await captureScreenshot(resolve('docs/images/walk-jump.png'));
      }
    }
    if (
      jumpMaximum - jumpStart.cameraPosition.y >= 0.8 &&
      state.onFloor &&
      Math.abs(state.feet.y - jumpStart.feet.y) < 0.15 &&
      Date.now() - jumpStarted > 100
    ) {
      jumpLanded = true;
      jumpLandingMs = Date.now() - jumpStarted;
      break;
    }
    await delay(20);
  }
  const jumpRise = jumpMaximum - jumpStart.cameraPosition.y;
  if (jumpRise < 0.8) throw new Error(`Camera rose only ${jumpRise.toFixed(3)}m during jump: ${JSON.stringify({ jumpStart, jumpHeldState })}`);
  if (!jumpLanded) throw new Error('Capsule did not land within 1.5 seconds after jumping.');
  screenshotPaths.push('docs/images/walk-jump.png');

  await leaveRoaming();
  const orbitBefore = await readCameraState();
  if (orbitBefore.fov !== 42) throw new Error(`Orbit FOV did not restore: ${orbitBefore.fov}.`);
  await dragMouse(350, 0);
  await delay(250);
  const orbitAfter = await readCameraState();
  const orbitAngle = horizontalAngle(orbitBefore.forward, orbitAfter.forward);
  if (orbitAngle < 0.1) throw new Error(`Orbit drag changed forward by only ${orbitAngle} rad.`);

  await clickWalkButton();
  await placeWalker(initialProbe.start, initialProbe.yaw + 0.8);
  const reenteredLook = await lookRight();
  const reenteredMovement = await walkForwardFor();

  const connectorResults = [];
  const connectorSeeds = [];
  for (let index = 1; index <= 12 && connectorSeeds.length < 3; index += 1) {
    const seed = `garden-${String(index).padStart(3, '0')}`;
    layout = await setSeed(seed);
    const probes = {
      ramp: connectorProbe(layout, 'ramp'),
      stair: connectorProbe(layout, 'stair'),
    };
    if (seed === 'garden-001') {
      requireProbe(layout, 'ramp');
      requireProbe(layout, 'stair');
    } else if (probes.ramp === undefined || probes.stair === undefined) {
      continue;
    }
    await clickWalkButton();
    for (const kind of ['ramp', 'stair']) {
      const probe = probes[kind];
      const bottom = await placeWalker(probe.start, probe.yaw);
      if (seed === 'garden-001' && kind === 'ramp') {
        await captureScreenshot(resolve('docs/images/walk-ramp-bottom.png'));
        screenshotPaths.push('docs/images/walk-ramp-bottom.png');
      }
      const top = await walkTo(probe.finish, 'up');
      const feetRise = top.feet.y - bottom.feet.y;
      const cameraRise = top.cameraPosition.y - bottom.cameraPosition.y;
      if (feetRise < probe.rise - 0.1 || cameraRise < probe.rise - 0.1) {
        throw new Error(`${seed} ${probe.id} rise ${feetRise}/${cameraRise}, expected ${probe.rise}.`);
      }
      if (seed === 'garden-001' && kind === 'ramp') {
        await captureScreenshot(resolve('docs/images/walk-ramp-top.png'));
        screenshotPaths.push('docs/images/walk-ramp-top.png');
      }
      await placeWalker(top.feet, probe.yaw + Math.PI);
      const down = await walkTo(probe.start, 'down');
      if (down.feet.y > bottom.feet.y + 0.1 || down.cameraPosition.y > bottom.cameraPosition.y + 0.1) {
        throw new Error(`${seed} ${probe.id} did not walk back down.`);
      }
      connectorResults.push({ seed, id: probe.id, kind, expectedRise: probe.rise, feetRise, cameraRise, returnedTo: down.feet });
    }
    connectorSeeds.push(seed);
    await leaveRoaming();
  }
  if (connectorSeeds.length < 3) throw new Error(`Only ${connectorSeeds.length} seeds had both straight ramp and stair probes.`);
  if (errors.length) throw new Error(`Browser errors: ${errors.join(' | ')}`);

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
    connectorSeeds,
    connectorParams: layout.params,
    connectorResults,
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
