// #904 open point 4 — the BUILT CLI's dispatch: the registry's `<noun> <verb>` goes through /call, an unknown verb of a registry noun is refused with the verbs; the legacy switch is unchanged.
// Needs `pnpm run build:cli` (the `pretest` hook); a missing bundle FAILS, never skips.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '../..');
const cli = path.join(root, 'dist-electron/cli.js');
const run = (...argv: string[]) => {
  assert.ok(fs.existsSync(cli), 'dist-electron/cli.js missing — run `pnpm run build:cli`');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-dispatch-'));
  // #934: this test's own (absent) host — never the ambient ORCHESTRA_SOCK / identity of the agent running it (a direct `node --test` run sent `archiveWorkspace abc` to the LIVE host, as `(human)`).
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ORCHESTRA_')));
  env.ORCHESTRA_HOME = home;
  env.ORCHESTRA_SOCK = path.join(home, 'no-host.sock');
  const r = spawnSync(process.execPath, [cli, ...argv], { env, encoding: 'utf8', timeout: 30_000 });
  fs.rmSync(home, { recursive: true, force: true });
  return r;
};

test('a registry verb reaches the host through /call (the refusal is the grammar\'s, naming the verb), not the legacy switch\'s "unknown command"', () => {
  const r = run('workspace', 'archive', 'abc');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /orchestra workspace archive: /);
  assert.doesNotMatch(r.stderr, /unknown command/);
});

test('an unknown verb of a registry noun is refused (exit 2) listing its verbs; `workspace --help` is the generated page', () => {
  const r = run('workspace', 'bogus');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown verb "bogus" — verbs: list, create-scratch/);
  const h = run('workspace', '--help');
  assert.equal(h.status, 0);
  assert.match(h.stdout, /orchestra workspace — /);
  assert.match(h.stdout, /inbox-release-all/);
});

test('the legacy switch is untouched: a legacy command and an unknown first word behave as before', () => {
  const r = run('run', 'bogus');
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /orchestra run /);
  const u = run('definitely-not-a-command');
  assert.equal(u.status, 1);
  assert.match(u.stderr, /unknown command/);
});
