// #847 — the host-role plumbing the four composed rigs share (scripts/lib/host-role.mjs), and criterion 3 of the ticket. Fast: `pnpm run test:host-role` (RUNS_IN_CI).
// The rig-level criteria (1, 2, 4) are in criteria.test.mjs (`pnpm run test:host-role-rigs`: minutes, real claude + bwrap).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { COMPOSED_RIGS, ROLE_RUNS, parseHostRole, parseHostClient, formatRoleLine, parseRoleLine, missingRoleRuns, daemonVerdict, identityOf, socketAnswers, witness } from '../lib/host-role.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('HOST_ROLE / HOST_CLIENT: app is the default, hostd takes none|attached, anything else is refused', () => {
  assert.equal(parseHostRole(undefined), 'app');
  assert.equal(parseHostRole('hostd'), 'hostd');
  assert.throws(() => parseHostRole('daemon'), /expected app \| hostd/);
  assert.equal(parseHostClient('', 'app'), 'n/a');
  assert.throws(() => parseHostClient('attached', 'app'), /only means something under HOST_ROLE=hostd/);
  assert.equal(parseHostClient(undefined, 'hostd'), 'none');
  assert.equal(parseHostClient('attached', 'hostd'), 'attached');
  assert.throws(() => parseHostClient('both', 'hostd'), /expected none \| attached/);
});

test('a result line round-trips, and the record only counts PASS lines of the three runs per rig', () => {
  const l = { rig: 'test:vague', role: 'hostd', client: 'none', verdict: 'PASS', why: 'x' };
  assert.deepEqual(parseRoleLine(formatRoleLine(l)), l);
  assert.equal(parseRoleLine('vague: CLEAN'), null);
  const lines = [{ rig: 'test:vague', role: 'app', client: 'n/a', verdict: 'PASS' }, { rig: 'test:vague', role: 'hostd', client: 'none', verdict: 'VOID' }, { rig: 'test:vague', role: 'hostd', client: 'attached', verdict: 'FAIL' }];
  assert.deepEqual(missingRoleRuns(lines, 'test:vague'), ['hostd/none', 'hostd/attached']);
  assert.deepEqual(missingRoleRuns([], 'test:relance'), ROLE_RUNS.map((r) => `${r.role}/${r.client}`));
});

test('daemonVerdict: the same process answering is the only green; gone, replaced and mute are each red', () => {
  const id = { pid: 10, startTicks: 5 };
  assert.equal(daemonVerdict(id, id, true).ok, true);
  assert.match(daemonVerdict(id, null, true).why, /is gone/);
  assert.match(daemonVerdict(id, { pid: 10, startTicks: 6 }, true).why, /replaced/);
  assert.match(daemonVerdict(id, id, false).why, /socket does not answer/);
  assert.equal(daemonVerdict(null, id, true).ok, false);
});

test('witness reads a REAL process + socket: green while the daemon runs, red once it is stopped (the instrument of every must-FAIL arm)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'host-role-witness-'));
  const sock = path.join(home, 's.sock');
  const server = net.createServer((c) => c.end());
  await new Promise((r) => server.listen(sock, r));
  fs.writeFileSync(path.join(home, 'sock'), sock);
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  try {
    const daemon = { identity: identityOf(child.pid), home };
    assert.equal((await witness(daemon)).ok, true);
    assert.equal(await socketAnswers(sock), true);
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    assert.match((await witness(daemon)).why, /is gone/);
    await new Promise((r) => server.close(r));
    assert.equal(await socketAnswers(sock), false);
  } finally {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('criterion 3 — each composed rig has a stated class in .github/ci-rigs.json, covers the shared host-role lib, and the generated paths are current', () => {
  const file = JSON.parse(fs.readFileSync(path.join(REPO, '.github', 'ci-rigs.json'), 'utf8'));
  for (const id of [...COMPOSED_RIGS, 'test:host-role', 'test:host-role-rigs']) {
    const rig = file.rigs.find((r) => r.id === id);
    assert.ok(rig, `${id} has no entry`);
    assert.ok(rig.class === 'RUNS_IN_CI' || (rig.class === 'LOCAL_ONLY' && String(rig.reason ?? '').length > 20), `${id}: class ${rig.class} (a LOCAL_ONLY rig names its reason)`);
    assert.ok(Array.isArray(rig.paths), `${id}: no paths`);
  }
  for (const id of ['test:vague', 'test:relance', 'test:composed-night', 'canary:pause']) {
    const rig = file.rigs.find((r) => r.id === id);
    assert.ok(rig.paths.includes('scripts/lib/host-role.mjs'), `${id}: its paths do not cover scripts/lib/host-role.mjs (a change to the role plumbing would not select it)`);
  }
  const chk = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(REPO, 'scripts', 'ci', 'rigs.mjs'), 'paths', '--check'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(chk.status, 0, `rigs.mjs paths --check: ${(chk.stdout + chk.stderr).slice(-600)}`);
});
