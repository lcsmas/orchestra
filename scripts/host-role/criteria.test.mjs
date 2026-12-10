// #847 — the criteria tests of the ticket that drive the REAL rigs (minutes; real `claude` + bwrap): `pnpm run test:host-role-rigs` (LOCAL_ONLY). Criterion 3 is in host-role.test.mjs.
// Each test runs the rig's own entry point as a user does (`node scripts/...` with HOST_ROLE=…) and judges its exit code + its `HOST-ROLE` result line.
// While the tree has no daemon (src/main/hostd.ts, #456) a hostd run must read VOID (exit 3) — never PASS; once it has one, the same tests demand the real PASS. The `+standin` runs prove the rigs' own plumbing
// (role env, witness, stop arm) through scripts/host-role/standin-hostd.ts and are never the daemon's record.
// canary:pause is driven on the packaged app by default (6 workers × 1 cycle, per client mode, ~10 min each, heavy rig); HOST_ROLE_SKIP_CANARY=1 skips those legs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseRoleLine, missingRoleRuns } from '../lib/host-role.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOSTD_FILE = path.join(REPO, 'src', 'main', 'hostd.ts');
// the node-enterable daemon entry of the frozen interface (#456 v1); 456's head has the file but no `runHostd` (the daemon is the Electron main's bootWindowless) — open point on 456
const HOSTD = fs.existsSync(HOSTD_FILE) && /export (async )?function runHostd/.test(fs.readFileSync(HOSTD_FILE, 'utf8'));
const HOSTD_FILE_EXISTS = fs.existsSync(HOSTD_FILE);
const STANDIN = path.join(REPO, 'scripts', 'host-role', 'standin-hostd.ts');
const STRIP = ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs'];
const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'host-role-record-')), 'record.txt');

const RIGS = {
  'test:vague': ['node', ['scripts/session-budget/vague-endormie.mjs']],
  'test:relance': ['node', ['scripts/session-budget/relance.mjs']],
  'test:composed-night': ['node', [...STRIP, 'scripts/e2e-composed-night.mjs']],
  'canary:pause': ['node', ['scripts/pause-canary/run.mjs']],
};

/** Run a rig entry point; resolves { code, out, lines } (lines = the HOST-ROLE lines it printed). */
function run(rig, extraArgs, env) {
  const [cmd, args] = RIGS[rig];
  return new Promise((resolve) => {
    const child = spawn(cmd, [...args, ...extraArgs], { cwd: REPO, env: { ...process.env, HOST_ROLE_RECORD: record, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code, sig) => resolve({ code: code ?? sig, out, lines: out.split('\n').map(parseRoleLine).filter(Boolean) }));
  });
}
const recorded = () => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').split('\n').map(parseRoleLine).filter(Boolean) : []);

test('criterion 1 — test:vague is green with HOST_ROLE=app (the package script: `--proof`: control + every mutant arm)', async () => {
  const r = await run('test:vague', ['--proof'], { HOST_ROLE: 'app' });
  assert.equal(r.code, 0, r.out.slice(-1500));
  assert.match(r.out, /^vague: CLEAN$/m);
  assert.ok(r.lines.some((l) => l.rig === 'test:vague' && l.role === 'app' && l.verdict === 'PASS'), 'no PASS result line of the app role');
});

test('criterion 2 — the 4 rigs run with HOST_ROLE=hostd (PASS with the daemon on the tree, VOID without — never a PASS of a role that did not run); both roles are recorded', async () => {
  // the app role of the two cheap rigs (vague's app role is criterion 1's record line)
  for (const rig of ['test:relance', 'test:composed-night']) {
    const a = await run(rig, [], { HOST_ROLE: 'app' });
    assert.equal(a.code, 0, `${rig} app: ${a.out.slice(-1200)}`);
  }
  for (const rig of ['test:vague', 'test:relance', 'test:composed-night']) {
    const h = await run(rig, [], { HOST_ROLE: 'hostd' });
    const l = h.lines.find((x) => x.rig === rig && x.role === 'hostd');
    assert.ok(l, `${rig} hostd printed no result line: ${h.out.slice(-800)}`);
    if (HOSTD) { assert.equal(h.code, 0, `${rig} hostd: ${h.out.slice(-1200)}`); assert.equal(l.verdict, 'PASS'); }
    else { assert.equal(h.code, 3); assert.equal(l.verdict, 'VOID'); assert.match(l.why, /is absent|exports no runHostd/); }
    // the plumbing through the stand-in entry: PASS, recorded under its own `+standin` id
    const s = await run(rig, [], { HOST_ROLE: 'hostd', HOST_ROLE_ENTRY: STANDIN });
    assert.equal(s.code, 0, `${rig} hostd (stand-in): ${s.out.slice(-1200)}`);
    assert.ok(s.lines.some((x) => x.rig === `${rig}+standin` && x.role === 'hostd' && x.verdict === 'PASS'), `${rig}: no +standin PASS line`);
  }
  // canary:pause: no daemon role on the tree ⇒ VOID before anything is built
  if (!HOSTD_FILE_EXISTS) {
    for (const client of ['attached', 'none']) {
      const v = await run('canary:pause', [], { HOST_ROLE: 'hostd', HOST_CLIENT: client });
      assert.equal(v.code, 3, v.out.slice(-600));
      assert.match(v.lines[0]?.why ?? '', /no daemon role/);
    }
  } else if (process.env.HOST_ROLE_SKIP_CANARY !== '1') {
    // the daemon is on the tree: the packaged canary RUNS under it — the window an attached client (#457), or no window (prompts through Accès mobile) — and reads PASS
    for (const client of ['attached', 'none']) {
      const c = await run('canary:pause', ['--exercise', 'dure', '--cycles', '1', '--members', '6'], { HOST_ROLE: 'hostd', HOST_CLIENT: client });
      assert.equal(c.code, 4, `${client}: ${c.out.slice(-1500)}`);   // 4 = green but PARTIAL (1 cycle, not the full shape)
      assert.ok(c.lines.some((l) => l.rig === 'canary:pause' && l.role === 'hostd' && l.client === client && l.verdict !== 'VOID'), `${client}: no non-VOID hostd line`);
    }
  }
  // both roles of the cheap rigs are in the record
  const lines = recorded();
  for (const rig of ['test:relance', 'test:composed-night']) {
    assert.ok(lines.some((l) => l.rig === rig && l.role === 'app' && l.verdict === 'PASS'), `${rig}: no app PASS in the record`);
    assert.ok(lines.some((l) => l.rig === rig && l.role === 'hostd'), `${rig}: no hostd line in the record`);
  }
  assert.deepEqual(missingRoleRuns(lines.filter((l) => !l.rig.includes('+standin')), 'test:composed-night').includes('app/n/a'), false);
});

test('criterion 4 — the daemon stopped mid-rig reddens each rig (the must-FAIL arm of test:vague, test:relance, test:composed-night; canary:pause via --inject daemon-stop)', async () => {
  const env = HOSTD ? { HOST_ROLE: 'hostd' } : { HOST_ROLE: 'hostd', HOST_ROLE_ENTRY: STANDIN };
  if (!HOSTD) {
    // no daemon on the tree: without the stand-in the stop arm itself must be VOID, not green
    const v = await run('test:composed-night', [], { HOST_ROLE: 'hostd', HOST_ROLE_STOP_AT_MS: '10000' });
    assert.equal(v.code, 3);
  }
  const cn = await run('test:composed-night', [], { ...env, HOST_ROLE_STOP_AT_MS: '10000' });
  assert.notEqual(cn.code, 0, 'a night whose daemon was stopped exited 0');
  assert.doesNotMatch(cn.out, /COMPOSED NIGHT: ALL PASS/);
  assert.ok(cn.lines.some((l) => l.rig.startsWith('test:composed-night') && l.verdict === 'FAIL'), cn.out.slice(-600));
  for (const [rig, label] of [['test:vague', 'vague-daemon-stopped'], ['test:relance', 'relance-daemon-stopped']]) {
    const r = await run(rig, ['--only', label], env);
    assert.equal(r.code, 0, `${rig}: ${r.out.slice(-1200)}`);   // the arm's own expectation (RED) was met
    assert.match(r.out, new RegExp(`^${label}: RED \\[.*\\] \\(expected\\)`, 'm'), r.out.slice(-1200));
    assert.doesNotMatch(r.out, /UNEXPECTED — a stopped daemon read PASS/);
  }
  if (!HOSTD_FILE_EXISTS) {
    const c = await run('canary:pause', ['--inject', 'daemon-stop'], { HOST_ROLE: 'hostd', HOST_CLIENT: 'attached' });
    assert.equal(c.code, 3);
  } else if (process.env.HOST_ROLE_SKIP_CANARY !== '1') {
    for (const client of ['attached', 'none']) {
      const c = await run('canary:pause', ['--inject', 'daemon-stop', '--exercise', 'dure', '--cycles', '1', '--members', '6'], { HOST_ROLE: 'hostd', HOST_CLIENT: client });
      assert.notEqual(c.code, 0, `${client}: ${c.out.slice(-1500)}`);
      assert.match(c.out, /RED \[dure c1\] daemon_still_the_host_after_inject/, `${client}: ${c.out.slice(-1500)}`);
    }
  }
});
