import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const godot = process.env.GODOT_PATH ?? (
  process.platform === 'win32'
    ? 'F:/godot/Godot_v4.7.2-stable_win64_console.exe'
    : 'godot'
);
if (process.platform === 'win32' && !existsSync(godot)) {
  throw new Error(`Godot was not found at ${godot}. Set GODOT_PATH.`);
}

const temporary = mkdtempSync(join(tmpdir(), 'pcg-godot-'));
const samples = join(temporary, 'samples');
mkdirSync(samples, { recursive: true });
copyFileSync(resolve('tests/godot/project.godot'), join(temporary, 'project.godot'));
copyFileSync(resolve('tests/godot/verify.gd'), join(temporary, 'verify.gd'));

async function run(command, args) {
  console.log(`+ ${command} ${args.join(' ')}`);
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => process.stdout.write(chunk));
  child.stderr.on('data', (chunk) => process.stderr.write(chunk));
  const code = await new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', resolveExit);
  });
  if (code !== 0) throw new Error(`Command exited with ${code}: ${command}`);
}

try {
  await run(process.execPath, [resolve('scripts/generate-samples.mjs'), samples, '10', 'godot']);
  // Keep the narrow-stair regression alongside the general acceptance seeds.
  await run(process.execPath, [resolve('scripts/generate-samples.mjs'), samples, '6', 'arch-r3']);
  await run(godot, ['--headless', '--path', temporary, '--editor', '--import', '--quit']);
  await run(godot, ['--headless', '--path', temporary, '--script', 'res://verify.gd']);
} finally {
  if (process.env.GODOT_KEEP_TEMP === '1') console.log(`Godot temporary project: ${temporary}`);
  else rmSync(temporary, { recursive: true, force: true });
}
