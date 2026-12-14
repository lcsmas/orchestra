import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// #883 criteria tests. Run from the repo root: node --test scripts/criteria/883-hostd-daemon.test.mjs
const ROOT = process.cwd();
const DOC = 'docs/codebase-map/hostd.md';
const SELF = 'scripts/criteria/883-hostd-daemon.test.mjs';

test('883.1 hostd.md daemon paragraph: app attaches as client (#457), daemon is the systemd user unit (#460), no « later tickets »', () => {
  const md = fs.readFileSync(path.join(ROOT, DOC), 'utf8');
  const start = md.indexOf('## The daemon (#456');
  assert.ok(start >= 0, 'section « The daemon (#456 » exists');
  const body = md.slice(md.indexOf('\n', start) + 1);
  const para = body.slice(0, body.indexOf('\n\n')).trim();
  assert.ok(para.includes('`ORCHESTRA_ROLE=hostd`'), 'first paragraph of the section is the daemon one');
  assert.doesNotMatch(para, /later tickets?/i);
  assert.match(para, /app attaches to a live daemon as its client \(#457\)/);
  assert.match(para, /daemon runs as the systemd user unit \(#460\)/);
});

test('883.2 only docs/codebase-map/hostd.md changes (plus this criteria file)', (t) => {
  const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
  let base = '';
  for (const ref of ['origin/master', 'master']) {
    try { base = git('merge-base', 'HEAD', ref); break; } catch { /* next */ }
  }
  if (!base) { t.skip('no origin/master or master ref in this checkout'); return; }
  const changed = git('diff', '--name-only', base).split('\n').filter(Boolean);
  assert.ok(changed.includes(DOC), 'hostd.md is changed');
  assert.deepEqual(changed.filter((f) => f !== DOC && f !== SELF), []);
});
