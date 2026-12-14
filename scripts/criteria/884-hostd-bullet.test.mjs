// #884 criteria tests (outside the src/**/*.test.ts suite) — run: node --test scripts/criteria/884-hostd-bullet.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const repo = process.env.REPO ?? path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const doc = 'docs/codebase-map/hostd.md';

test('criterion 1: the "Where each rig runs" bullet names host-role-rigs.yml as where test:host-role-rigs runs', () => {
  const lines = fs.readFileSync(path.join(repo, doc), 'utf8').split('\n');
  const bullet = lines.find((l) => l.startsWith('- **Where each rig runs**'));
  assert.ok(bullet, 'bullet present');
  assert.ok(bullet.includes('`.github/workflows/host-role-rigs.yml`'), 'names the workflow');
  assert.ok(fs.existsSync(path.join(repo, '.github/workflows/host-role-rigs.yml')), 'the named workflow exists');
  // the claim must be attached to test:host-role-rigs, and the stale "by hand" LOCAL_ONLY wording must be gone
  const seg = bullet.slice(bullet.indexOf('`test:host-role-rigs`'));
  assert.ok(seg.includes('host-role-rigs.yml'), 'workflow named in test:host-role-rigs clause');
  assert.ok(!/test:host-role-rigs`\s+LOCAL_ONLY/.test(bullet) && !bullet.includes('by hand before'), 'stale wording gone');
  assert.ok(!bullet.includes('`test:vague`') && !bullet.includes('`canary:pause`'), 'ci-rigs.json-owned rig details not repeated');
});

test('criterion 2: only docs/codebase-map/hostd.md changes against origin/master', () => {
  const base = execFileSync('git', ['-C', repo, 'merge-base', 'origin/master', 'HEAD'], { encoding: 'utf8' }).trim();
  const committed = execFileSync('git', ['-C', repo, 'diff', '--name-only', base], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  // this test file is the one carrier the run requires on the head (choice 2)
  assert.deepEqual(committed.filter((f) => f !== 'scripts/criteria/884-hostd-bullet.test.mjs'), [doc]);
});
