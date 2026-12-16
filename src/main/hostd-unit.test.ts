// #460 — the unit text and the start decision, pure. The real `systemctl --user` proof is scripts/hostd-unit/hostd-unit.rig.test.ts.
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostdForegroundEnv, renderHostdUnit, resolveHostdCommand, HOSTD_UNSET_ENV, restartHostdUnit, wireHostdUnitRestart, wireHostdUnitRestartFrom, hostdUnitPath, HOSTD_UNIT_MARKER, HOSTD_KEYRING_WAIT_SCRIPT } from './hostd-unit.ts';
import { spawnSync } from 'node:child_process';
import { decideHostdStart, ensureHostd } from '../cli/ensure-hostd.ts';

test('the unit: KillMode=process, headless ozone, no display, restart policy, journal, linger-friendly target', () => {
  const t = renderHostdUnit({ exec: '/opt/Orchestra.AppImage', env: { ORCHESTRA_HOME: '/h' } });
  assert.match(t, /^KillMode=process$/m);
  assert.match(t, /^SendSIGKILL=no$/m);
  assert.match(t, /^ExecStart="\/opt\/Orchestra\.AppImage" "--ozone-platform=headless"$/m);
  assert.match(t, /^Environment="ORCHESTRA_ROLE=hostd"$/m);
  assert.match(t, /^Environment="ORCHESTRA_HOSTD_UNIT=orchestra-hostd\.service"$/m, '#846: relaunchApp needs the unit name beside INVOCATION_ID');
  assert.match(renderHostdUnit({ exec: '/x', unitName: 'orchestra-hostd-test-0a0a0a0a.service' }), /^Environment="ORCHESTRA_HOSTD_UNIT=orchestra-hostd-test-0a0a0a0a\.service"$/m);
  assert.match(t, /^Environment="ELECTRON_OZONE_PLATFORM_HINT=headless"$/m, 'f1: index.ts relaunches the daemon out of the unit unless the hint is already headless');
  assert.doesNotMatch(t.match(/^UnsetEnvironment=.*$/m)![0], /OZONE/);
  assert.match(t, new RegExp(`^UnsetEnvironment=${HOSTD_UNSET_ENV.join(' ')}$`, 'm'));
  assert.match(t, /^Restart=on-failure$/m);
  assert.match(t, /^RestartSec=5$/m);
  assert.match(t, /^StartLimitBurst=5$/m);
  assert.match(t, /^StandardOutput=journal$/m);
  assert.match(t, /^WantedBy=default\.target$/m);
  assert.match(renderHostdUnit({ exec: '/x', killMode: 'control-group' }), /^KillMode=control-group$/m, 'only the rig\'s must-FAIL arm asks for it');
});

test('the unit waits for the login keyring to unlock before starting (boot race); an isolated instance does not', () => {
  const pre = renderHostdUnit({ exec: '/x' }).match(/^ExecStartPre=.*$/gm);
  assert.equal(pre?.length, 1);
  assert.ok(pre![0].startsWith('ExecStartPre=-/bin/sh -c "'), "'-': a timeout or a missing keyring never blocks the start");
  assert.ok(pre![0].indexOf('ExecStartPre') < renderHostdUnit({ exec: '/x' }).indexOf('ExecStart='));
  assert.doesNotMatch(renderHostdUnit({ exec: '/x', env: { ORCHESTRA_HOME: '/h' } }), /^ExecStartPre=/m);
});

function runWait(answers: string[]): { calls: number; ms: number } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostd-kr-'));
  try {
    fs.writeFileSync(path.join(dir, 'answers'), answers.join('\n') + '\n');
    // fake gdbus: prints the next answer (an empty line = the call failed)
    fs.writeFileSync(path.join(dir, 'gdbus'), `#!/bin/sh\nn=$(($(cat ${dir}/n 2>/dev/null || echo 0)+1)); echo $n > ${dir}/n\na=$(sed -n "\${n}p" ${dir}/answers); [ -z "$a" ] && exit 1; echo "$a"\n`, { mode: 0o755 });
    const t0 = Date.now();
    const r = spawnSync('/bin/sh', ['-c', HOSTD_KEYRING_WAIT_SCRIPT], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    assert.equal(r.status, 0);
    return { calls: Number(fs.readFileSync(path.join(dir, 'n'), 'utf8')), ms: Date.now() - t0 };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('keyring wait: returns at once when unlocked, polls while locked, gives up after 5 failed probes', { skip: process.platform === 'win32' }, () => {
  assert.equal(runWait(['(<false>,)']).calls, 1);
  assert.equal(runWait(['(<true>,)', '(<true>,)', '(<false>,)']).calls, 3);
  assert.equal(runWait(['', '', '', '', '', '(<false>,)']).calls, 5, 'no Secret Service: stop after 5 tries, never the full 60 s');
});

test('the unit refuses a relative exec, a newline in a value, a bad env name; quotes %, $ and "', () => {
  assert.throws(() => renderHostdUnit({ exec: 'app' }));
  assert.throws(() => renderHostdUnit({ exec: '/x', env: { A: 'a\nExecStart=/bin/evil' } }));
  assert.throws(() => renderHostdUnit({ exec: '/x', env: { 'A B': 'x' } }));
  const t = renderHostdUnit({ exec: '/x y/app', args: ['--p=%h$HOME"'] });
  assert.match(t, /^ExecStart="\/x y\/app" "--p=%%h\$\$HOME\\"" "--ozone-platform=headless"$/m);
});

test('which binary hosts: override > AppImage > electron exec > the agent shim', () => {
  assert.deepEqual(resolveHostdCommand({ ORCHESTRA_HOSTD_BIN: '/b', ORCHESTRA_HOSTD_ARGS: '["a"]', APPIMAGE: '/i' }), { exec: '/b', args: ['a'] });
  assert.deepEqual(resolveHostdCommand({ APPIMAGE: '/i' }), { exec: '/i', args: [] });
  assert.deepEqual(resolveHostdCommand({}, { electron: true, execPath: '/e' }), { exec: '/e', args: [] });
  assert.deepEqual(resolveHostdCommand({}, { shimBody: '#!/bin/sh\nexec "/s/App.AppImage" cli "$@"\n' }), { exec: '/s/App.AppImage', args: [] });
  assert.equal(resolveHostdCommand({}), null);
});

test('foreground env: role set, display variables dropped', () => {
  const e = hostdForegroundEnv({ DISPLAY: ':0', WAYLAND_DISPLAY: 'w', PATH: '/p' });
  assert.equal(e.ORCHESTRA_ROLE, 'hostd');
  assert.equal(e.DISPLAY, undefined);
  assert.equal(e.WAYLAND_DISPLAY, undefined);
  assert.equal(e.ELECTRON_OZONE_PLATFORM_HINT, 'headless', 'f1: a wayland hint inherited from the user session is replaced, never dropped');
  assert.equal(hostdForegroundEnv({ ELECTRON_OZONE_PLATFORM_HINT: 'wayland' }).ELECTRON_OZONE_PLATFORM_HINT, 'headless');
  assert.equal(e.PATH, '/p');
});

test('restartHostdUnit refuses when no unit of ours is installed; wireHostdUnitRestart hands it to app-update-host\'s setter (#846 point)', async () => {
  const r = await restartHostdUnit({ envRead: { ORCHESTRA_HOSTD_UNIT_NAME: 'orchestra-hostd-test-00000000.service', XDG_CONFIG_HOME: '/nonexistent-460' } });
  assert.equal(r.ok, false);
  assert.match(r.error ?? '', /not installed/);
  let got: unknown = null;
  wireHostdUnitRestart((fn) => { got = fn; });
  assert.equal(typeof got, 'function');
});

const deps = (o: Partial<Parameters<typeof ensureHostd>[0]> & { answers?: boolean[] }) => {
  const answers = o.answers ?? [false];
  let i = 0;
  const calls: string[] = [];
  return {
    calls,
    d: {
      env: {},
      probe: async () => answers[Math.min(i++, answers.length - 1)],
      unit: () => 'none' as const,
      startUnit: () => { calls.push('unit'); return { ok: true }; },
      hostProcessAlive: () => false,
      startForeground: () => { calls.push('foreground'); return { ok: true }; },
      sleep: async () => {},
      waitMs: 50,
      log: () => {},
      ...o,
    },
  };
};

test('ensureHostd: a host that answers is left alone; a live host PROCESS is waited for, never joined; else the unit, else the foreground mode', async () => {
  let x = deps({ answers: [true] });
  assert.equal(await ensureHostd(x.d), 'answering');
  assert.deepEqual(x.calls, []);
  x = deps({ answers: [false, false, true], unit: () => 'ours' });
  assert.equal(await ensureHostd(x.d), 'unit');
  assert.deepEqual(x.calls, ['unit']);
  x = deps({ answers: [false, true] });
  assert.equal(await ensureHostd(x.d), 'foreground', 'no unit installed: the foreground mode, whatever the fleetHost setting');
  assert.deepEqual(x.calls, ['foreground']);
  // an app booting / relaunching (or a daemon starting) holds the single-instance lock: nothing is started behind it
  x = deps({ answers: [false, false, true], unit: () => 'ours', hostProcessAlive: () => true });
  assert.equal(await ensureHostd(x.d), 'waited');
  assert.deepEqual(x.calls, [], 'the unit is NOT started while another host process is alive');
  await assert.rejects(ensureHostd(deps({ answers: [false], hostProcessAlive: () => true }).d), /waited for the Orchestra host but nothing answered/);
  assert.equal(decideHostdStart({ unit: () => 'ours', hostProcessAlive: () => false }), 'unit');
});

test('hostProcessAlive: a SingletonLock symlink to a live pid is a host process; a dead pid or no lock is not', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { hostProcessAlive } = await import('../cli/ensure-hostd.ts');
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'hpa-'));
  try {
    const ud = path.join(home, 'userData');
    fs.mkdirSync(path.join(ud, 'orchestra'), { recursive: true });
    assert.equal(hostProcessAlive({ ORCHESTRA_HOME: home }), false);
    fs.symlinkSync(`host-${process.pid}`, path.join(ud, 'SingletonLock'));
    assert.equal(hostProcessAlive({ ORCHESTRA_HOME: home }), true);
    fs.rmSync(path.join(ud, 'SingletonLock'));
    fs.symlinkSync('host-999999999', path.join(ud, 'SingletonLock'));
    assert.equal(hostProcessAlive({ ORCHESTRA_HOME: home }), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('ensureHostd: a start that never answers throws (the verb says so); a failing start throws; ORCHESTRA_NO_AUTOSTART=1 starts nothing', async () => {
  await assert.rejects(ensureHostd(deps({ answers: [false], unit: () => 'ours' }).d), /nothing answered/);
  await assert.rejects(ensureHostd(deps({ unit: () => 'ours', startUnit: () => ({ ok: false, error: 'boom' }) }).d), /boom/);
  const x = deps({ env: { ORCHESTRA_NO_AUTOSTART: '1' }, unit: () => 'ours' });
  assert.equal(await ensureHostd(x.d), 'none');
  assert.deepEqual(x.calls, []);
});

test('the daemon boot wires restartHostdUnit into the module\'s setHostdUnitRestart when it exists (#846 point), and says so when it does not', () => {
  let got: unknown = null;
  assert.equal(wireHostdUnitRestartFrom({ setHostdUnitRestart: (fn: unknown) => { got = fn; } }), true);
  assert.equal(typeof got, 'function');
  assert.equal(wireHostdUnitRestartFrom({}), false);
  assert.match(readFileSync(new URL('./hostd.ts', import.meta.url), 'utf8'), /wireHostdUnitRestartFrom\(appUpdateHost\)/, 'runHostd calls it after the socket is bound');
});

test('restartHostdUnit never blocks: the daemon restarts ITS OWN unit, so a blocking `systemctl restart` froze it until the stop timeout + SIGABRT', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostd-noblock-'));
  const env = { ORCHESTRA_HOSTD_UNIT_NAME: 'orchestra-hostd-test-0000beef.service', XDG_CONFIG_HOME: dir };
  fs.mkdirSync(path.dirname(hostdUnitPath(env)), { recursive: true });
  fs.writeFileSync(hostdUnitPath(env), `${HOSTD_UNIT_MARKER}\n`);
  const calls: string[][] = [];
  const r = await restartHostdUnit({ envRead: env, sc: (a) => (calls.push(a), { status: 0, stdout: '', stderr: '' }) });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(calls, [['restart', '--no-block', 'orchestra-hostd-test-0000beef.service']]);
  fs.rmSync(dir, { recursive: true, force: true });
});
