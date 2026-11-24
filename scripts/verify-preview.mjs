import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const appPort = Number(process.env.PREVIEW_PORT ?? 5187);
const cdpPort = Number(process.env.CDP_PORT ?? 9333);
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
    '--headless=new',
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
    KeyD: { key: 'd', windowsVirtualKeyCode: 68 },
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
    await dispatchKey('keyUp', code);
  };
  const holdKeyAndMeasure = async (code) => {
    const start = await evaluate('window.__DIORAMA_DEBUG__.walkState().feet');
    for (let index = 0; index < 11; index += 1) {
      await dispatchKey('keyDown', code, { autoRepeat: index > 0 });
      await delay(100);
    }
    await dispatchKey('keyUp', code);
    const end = await evaluate('window.__DIORAMA_DEBUG__.walkState().feet');
    const distance = Math.hypot(end.x - start.x, end.z - start.z);
    if (distance <= 1) throw new Error(`${code} moved only ${distance.toFixed(3)}m; expected more than 1m.`);
    return { start, end, distance };
  };
  const clickElement = async (point) => {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  };

  await call('Page.enable');
  await call('Runtime.enable');
  await call('Log.enable');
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
  await evaluate("window.__DIORAMA_DEBUG__.setSeed('garden-001')");
  const clickWalkButton = async () => {
    const walkButton = await evaluate("(() => { const button = Array.from(document.querySelectorAll('.lil-gui button')).find((candidate) => candidate.textContent.includes('进入胶囊漫游')); const rect = button.getBoundingClientRect(); return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; })()");
    await clickElement(walkButton);
    await poll(async () => {
      const state = await evaluate('window.__DIORAMA_DEBUG__.walkState()');
      return state.active && state.onFloor;
    }, 'active grounded capsule roaming');
    await evaluate('new Promise((resolve) => setTimeout(resolve, 500))');
  };
  const leaveRoaming = async () => {
    await tapKey('Escape');
    await poll(() => evaluate("!document.querySelector('#status').textContent.includes('WASD')"), 'ESC to leave roaming');
  };
  await clickWalkButton();
  const initialWalkState = await evaluate('window.__DIORAMA_DEBUG__.walkState()');
  if (initialWalkState.respawns !== 0) throw new Error(`Capsule respawned ${initialWalkState.respawns} times.`);
  const roamingPath = resolve('docs/images/m6-m8-roaming.png');
  const roamingScreenshot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  writeFileSync(roamingPath, Buffer.from(roamingScreenshot.data, 'base64'));
  screenshotPaths.push('docs/images/m6-m8-roaming.png');
  const forwardMove = await holdKeyAndMeasure('KeyW');
  const rightMove = await holdKeyAndMeasure('KeyD');
  const walkState = await evaluate('window.__DIORAMA_DEBUG__.walkState()');
  if (walkState.respawns !== 0) throw new Error(`Capsule respawned ${walkState.respawns} times while moving.`);
  await leaveRoaming();
  await clickWalkButton();
  const reenteredMove = await holdKeyAndMeasure('KeyW');
  await leaveRoaming();
  if (errors.length) throw new Error(`Browser errors: ${errors.join(' | ')}`);

  console.log(JSON.stringify({
    panel: '全部中文标签存在',
    inactiveNumberInput: `数字键入生效：${numberInput.initialValue} -> ${typedNumber} -> ${numberInput.initialValue}`,
    randomSeed: '按钮已更新种子',
    rebuilds: after.rebuilds - before.rebuilds,
    before,
    after,
    summaries,
    walkState,
    walkMoves: {
      forward: forwardMove.distance,
      right: rightMove.distance,
      afterReentry: reenteredMove.distance,
    },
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
