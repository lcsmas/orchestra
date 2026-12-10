// #846 criteria 3 + 4 (+ 5): relaunchApp's decision, no processes. Real-process arms: hostd-relaunch-rig.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRelauncher, type RelaunchDeps } from './app-relaunch.ts';
import { relaunchArgv, decideRelaunchMode, type AppUpdateState, type RelaunchRole } from '../shared/app-update.ts';

const NEW: AppUpdateState = { kind: 'installed', version: '0.5.400', key: 'k' };
function rig(role: RelaunchRole, o: { systemd?: boolean; unit?: boolean; update?: AppUpdateState; now?: () => number } = {}) {
  const c = { spawned: [] as string[][], quits: 0, restarts: 0, timers: [] as { fn: () => void; ms: number }[], logs: [] as string[] };
  let t = 1_000;
  const deps: RelaunchDeps = {
    target: '/opt/Orchestra.AppImage', pid: 4242, update: () => o.update ?? NEW, executable: () => true, role: () => role, systemdManaged: () => !!o.systemd,
    restartUnit: () => (o.unit === false ? null : async () => { c.restarts++; return { ok: true }; }),
    spawnExec: (argv) => { c.spawned.push(argv); }, quit: () => { c.quits++; }, after: (fn, ms) => { c.timers.push({ fn, ms }); },
    now: o.now ?? (() => t), log: (m) => c.logs.push(m),
  };
  return { relaunch: createRelauncher(deps), c, tick: (ms: number) => { t += ms; }, flush: () => { for (const x of c.timers.splice(0)) x.fn(); } };
}

test('criterion 4: the app role / in-app host relaunch as today — detached sh with the existing argv, quit after the delay, even inside a systemd scope', () => {
  for (const role of ['host', 'app'] as const)
    for (const systemd of [false, true]) {
      const r = rig(role, { systemd });
      assert.deepEqual(r.relaunch({ requireUpdate: true, quitDelayMs: 500, by: 'desktop' }), { ok: true });
      assert.deepEqual(r.c.spawned, [relaunchArgv(4242, '/opt/Orchestra.AppImage')], `${role}/${systemd}: today's argv`);
      assert.equal(r.c.restarts, 0, 'the unit is never touched');
      assert.deepEqual(r.c.timers.map((t) => t.ms), [500]);
      assert.equal(r.c.quits, 0, 'not before the delay');
      r.flush();
      assert.equal(r.c.quits, 1);
    }
});

test('criterion 4: refusals unchanged and decided before anything quits (no update, dev build, not executable)', () => {
  assert.equal(rig('host', { update: { kind: 'none' } }).relaunch({ requireUpdate: true, quitDelayMs: 0, by: 'desktop' }).code, 'no-update');
  const r = rig('host');
  const dev = createRelauncher({ target: '', pid: 1, update: () => NEW, executable: () => true, role: () => 'host', systemdManaged: () => false, restartUnit: () => null, spawnExec: () => assert.fail('no spawn'), quit: () => assert.fail('no quit'), after: () => {}, now: () => 0, log: () => {} });
  assert.equal(dev({ requireUpdate: false, quitDelayMs: 0, by: 'phone' }).code, 'no-installed-app');
  assert.equal(r.c.spawned.length, 0);
});

test('criterion 3: the daemon role under systemd restarts the unit and spawns / quits nothing; twice within 60 s restarts once; after 60 s again', async () => {
  const r = rig('hostd', { systemd: true });
  assert.deepEqual(r.relaunch({ requireUpdate: false, quitDelayMs: 500, by: 'phone' }), { ok: true });
  assert.deepEqual(r.relaunch({ requireUpdate: false, quitDelayMs: 500, by: 'phone' }), { ok: true });
  assert.equal(r.c.timers.length, 1, 'one restart scheduled');
  r.flush();
  await new Promise((res) => setImmediate(res));
  assert.equal(r.c.restarts, 1);
  assert.deepEqual([r.c.spawned.length, r.c.quits], [0, 0], 'no detached sh, no quit: systemd stops and starts it');
  r.tick(61_000);
  r.relaunch({ requireUpdate: false, quitDelayMs: 0, by: 'phone' });
  assert.equal(r.c.timers.length, 1, 'the guard expired');
});

test('the daemon role: a failed unit restart re-arms the guard; an unwired unit refuses BEFORE anything happens; a foreground daemon (no systemd) takes the exec form', async () => {
  let ok = false;
  const c = { restarts: 0, timers: [] as (() => void)[] };
  const relaunch = createRelauncher({ target: '/opt/x', pid: 1, update: () => NEW, executable: () => true, role: () => 'hostd', systemdManaged: () => true, restartUnit: () => async () => { c.restarts++; return ok ? { ok: true } : { ok: false, error: 'boom' }; }, spawnExec: () => assert.fail('no sh'), quit: () => assert.fail('no quit'), after: (fn) => c.timers.push(fn), now: () => 5, log: () => {} });
  relaunch({ requireUpdate: false, quitDelayMs: 0, by: 'phone' });
  c.timers.shift()!();
  await new Promise((res) => setImmediate(res));
  ok = true;
  relaunch({ requireUpdate: false, quitDelayMs: 0, by: 'phone' });
  assert.equal(c.timers.length, 1, 'retry allowed after a failed restart');
  assert.equal(rig('hostd', { systemd: true, unit: false }).relaunch({ requireUpdate: false, quitDelayMs: 0, by: 'phone' }).code, 'no-unit-control');
  const fg = rig('hostd', { systemd: false });
  fg.relaunch({ requireUpdate: false, quitDelayMs: 0, by: 'phone' });
  assert.equal(fg.c.spawned.length, 1, 'foreground daemon: nothing supervises it');
});

test('decideRelaunchMode: only a daemon inside a unit restarts the unit', () => {
  assert.equal(decideRelaunchMode({ role: 'hostd', systemdManaged: true }), 'unit-restart');
  for (const [role, systemdManaged] of [['hostd', false], ['app', true], ['host', true], ['app', false]] as const) assert.equal(decideRelaunchMode({ role, systemdManaged }), 'exec');
});

test('host wiring: app-update-host binds createRelauncher, the phone route still calls relaunchApp, the strip is computed against the daemon', () => {
  const read = (p: string) => fs.readFileSync(path.join(import.meta.dirname, '../..', p), 'utf8');
  const host = read('src/main/app-update-host.ts');
  assert.match(host, /export const relaunchApp = createRelauncher\(/);
  assert.match(host, /spawn\('\/bin\/sh', argv, \{ detached: true, stdio: 'ignore', env: process\.env \}\)/);
  assert.match(read('src/main/app-strip.ts'), /decideStrip\(\{ boot: m\?\.current\(\)/);
  assert.match(host, /bindDaemonBuild\(setDaemonBuild\)/, 'the attach client (#457) feeds the strip');
  assert.match(host, /strip\.hasDaemon\(\) \? 'app'/);
  assert.match(host, /BOOT_SYSTEMD = !!process\.env\.INVOCATION_ID && !!process\.env\.ORCHESTRA_HOSTD_UNIT/, 'INVOCATION_ID alone is not « I am the unit’s MainPID »');
  assert.match(read('src/main/acces-mobile-routes.ts'), /relaunchApp\(\{ requireUpdate: false, quitDelayMs: 500, by: 'phone' \}\)/);
});
