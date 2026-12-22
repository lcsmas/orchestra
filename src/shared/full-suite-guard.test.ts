import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REFUSAL, refusesFullSuite } from '../../scripts/full-suite-guard.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const script = path.join(root, 'scripts', 'full-suite-guard.mjs');
const AGENT = { ORCHESTRA_WS_ID: 'ws-1' };
// Built from scratch: the runner's own CI / ORCHESTRA_* must not leak into the arms.
const run = (file: string, env: Record<string, string>) =>
  spawnSync(process.execPath, [file], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' });

test('an agent session outside CI is refused', () => {
  assert.equal(refusesFullSuite(AGENT), true);
});

test('no or empty ORCHESTRA_WS_ID (a human terminal) is allowed', () => {
  assert.equal(refusesFullSuite({}), false);
  assert.equal(refusesFullSuite({ ORCHESTRA_WS_ID: '' }), false);
});

test('GITHUB_ACTIONS is allowed', () => {
  assert.equal(refusesFullSuite({ ...AGENT, GITHUB_ACTIONS: 'true' }), false);
});

test('CI is allowed', () => {
  assert.equal(refusesFullSuite({ ...AGENT, CI: 'true' }), false);
});

test('only FULL_SUITE=1 overrides', () => {
  assert.equal(refusesFullSuite({ ...AGENT, FULL_SUITE: '1' }), false);
  assert.equal(refusesFullSuite({ ...AGENT, FULL_SUITE: '0' }), true);
  assert.equal(refusesFullSuite({ ...AGENT, FULL_SUITE: '' }), true);
});

test('the script exits 1 with the message when refused, 0 and silent otherwise', () => {
  const refused = run(script, AGENT);
  assert.equal(refused.status, 1);
  assert.equal(refused.stderr, `${REFUSAL}\n`);
  const allowed = run(script, { ...AGENT, FULL_SUITE: '1' });
  assert.deepEqual([allowed.status, allowed.stdout, allowed.stderr], [0, '', '']);
});

test('the script still refuses when reached through a symlink', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'suite-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(root, path.join(dir, 'repo'));
  assert.equal(run(path.join(dir, 'repo', 'scripts', 'full-suite-guard.mjs'), AGENT).status, 1);
});

test('pretest runs the guard before building; the CI shard scripts do not run it', () => {
  const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(scripts.pretest, 'node scripts/full-suite-guard.mjs && pnpm run build:cli');
  assert.equal(scripts['presuite:shard'], 'pnpm run build:cli');
});
