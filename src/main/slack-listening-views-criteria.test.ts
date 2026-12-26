// #1079 criteria tests on the real chain (slack-listening-views.real-host.rig.ts), run in a child under scripts/.r2-register.mjs; each test asserts ITS subtest passed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let whole: ReturnType<typeof spawnSync<string>> | undefined;
const passed = (n: number): void => {
  whole ??= spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--test', '--test-force-exit', 'src/main/slack-listening-views.real-host.rig.ts'], {
    cwd: ROOT, encoding: 'utf8', timeout: 180_000, env: { ...process.env, NODE_TEST_CONTEXT: undefined, ORCHESTRA_SESSION_KEY: '', ORCHESTRA_WS_ID: '', ORCHESTRA_SOCK: '' },
  });
  assert.match(String(whole.stdout), new RegExp(`^ok \\d+ - ${n}\\. `, 'm'), `subtest "${n}." did not pass (rig exit ${whole.status})\n${String(whole.stdout).slice(-4000)}\n${String(whole.stderr).slice(-1500)}`);
};

test('Stop closes the écoute on the host and every view follows', () => passed(5));
test('when Slack is disconnected every view reads down, the écoute staying open', () => passed(6));
test('a turn started by an écoute shows the Slack message that started it in the conversation', () => passed(7));
test('an écoute opened by the agent reaches every view with who, the channel name Slack gives and since when', () => passed(9));
