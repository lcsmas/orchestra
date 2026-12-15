// #932 — the CLI is the Electron binary: on a host with no display (the daemon's) Chromium's GPU process tries EGL on an X display and prints ~20 ANGLE / viz / dbus lines on the CLI's stderr
// (only on a command that lives long enough for the process to start, i.e. one that reaches the host). In CLI mode the main process disables hardware acceleration (no ANGLE/EGL init at all)
// and sets Chromium's log level to FATAL (the dbus lines). The real-binary proof is scripts/e2e-cli-no-gpu.mjs (`pnpm run test:cli-no-gpu`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { applyCliChromiumQuiet, CLI_KEEP_CHROMIUM_ENV } from './cli-chromium.ts';

const fakeApp = () => {
  const calls: string[] = [];
  return { calls, app: { disableHardwareAcceleration: () => void calls.push('disableHardwareAcceleration'), commandLine: { appendSwitch: (n: string, v?: string) => void calls.push(v === undefined ? `--${n}` : `--${n}=${v}`) } } };
};

test('CLI mode: hardware acceleration off (no ANGLE / EGL init) and Chromium logs at FATAL only', () => {
  const { app, calls } = fakeApp();
  assert.equal(applyCliChromiumQuiet(app, {}), true);
  assert.deepEqual(calls, ['disableHardwareAcceleration', '--log-level=3']);
});

test(`${CLI_KEEP_CHROMIUM_ENV}=1 keeps Chromium's own behaviour (to debug a real GPU problem; also the rig's must-FAIL control)`, () => {
  const { app, calls } = fakeApp();
  assert.equal(applyCliChromiumQuiet(app, { [CLI_KEEP_CHROMIUM_ENV]: '1' }), false);
  assert.deepEqual(calls, []);
});

test('wiring: src/main/index.ts applies it in the CLI-mode block, before the CLI module is loaded (the switches must precede app ready)', () => {
  const src = fs.readFileSync(path.resolve(import.meta.dirname, '../main/index.ts'), 'utf8');
  const block = src.slice(src.indexOf('if (ORCHESTRA_CLI_MODE) {'));
  const apply = block.indexOf('applyCliChromiumQuiet(app, process.env)');
  const load = block.indexOf("import('../cli')");
  assert.ok(apply > 0 && load > 0 && apply < load, `applyCliChromiumQuiet must precede import('../cli') in the CLI block (apply=${apply}, load=${load})`);
});
