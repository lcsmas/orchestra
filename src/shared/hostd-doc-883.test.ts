import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// #883 — the « daemon role » paragraph of docs/codebase-map/hostd.md must say the
// attach client (#457) and the systemd unit (#460) are merged, not "later tickets".

const ROOT = process.cwd(); // the suite runs from the repo root
const DOC = 'docs/codebase-map/hostd.md';

function daemonParagraph(): string {
  const md = fs.readFileSync(path.join(ROOT, DOC), 'utf8');
  const start = md.indexOf('## The daemon (#456');
  assert.ok(start >= 0, 'section « The daemon (#456 » exists');
  const rest = md.slice(start);
  const next = rest.indexOf('\n\n', rest.indexOf('\n') + 2); // heading, blank, paragraph
  const para = rest.slice(rest.indexOf('\n') + 1, next < 0 ? undefined : next).trim();
  assert.ok(para.includes('`ORCHESTRA_ROLE=hostd`'), 'first paragraph of the section is the daemon one');
  return para;
}

test('883.1 hostd.md daemon paragraph: app attaches as client (#457), daemon is the systemd user unit (#460), no « later tickets »', () => {
  const para = daemonParagraph();
  assert.doesNotMatch(para, /later tickets?/i);
  assert.match(para, /app attaches to a live daemon as its client \(#457\)/);
  assert.match(para, /daemon runs as the systemd user unit \(#460\)/);
});

test('883.2 only docs/codebase-map/hostd.md changes (plus this criteria test)', (t) => {
  const git = (...a: string[]) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8' }).trim();
  let base = '';
  for (const ref of ['origin/master', 'master']) {
    try { base = git('merge-base', 'HEAD', ref); break; } catch { /* try next */ }
  }
  if (!base) { t.skip('no origin/master or master ref in this checkout'); return; }
  const changed = git('diff', '--name-only', base).split('\n').filter(Boolean);
  const allowed = new Set([DOC, 'src/shared/hostd-doc-883.test.ts']);
  assert.ok(changed.includes(DOC), 'hostd.md is changed');
  assert.deepEqual(changed.filter((f) => !allowed.has(f)), []);
});
