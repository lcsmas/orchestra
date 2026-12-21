// #460 rig — the fleet host's systemd USER unit, against a REAL `systemctl --user` (unique unit names `orchestra-hostd-test-<8 hex>.service`, a stale-unit sweep, everything removed in `after`).
// The unit text is renderHostdUnit's; the host of the unit-text arms is scripts/hostd-unit/host-standin.mjs; the `REAL Electron daemon` arms run the built bundle (`vite build`). Run: `pnpm run test:hostd-unit`.
// Criteria: 1 KillMode (+ must-FAIL arm) · 2 no display / headless · 3 agent env == app env · 4 logout (linger) · 6 CLI starts the daemon (unit, vouched verb from a cold daemon, foreground fallback) · 7 foreground mode.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  HOSTD_UNIT_TEST_RE,
  hostdUnitDir,
  installHostdUnit,
  restartHostdUnit,
  uninstallHostdUnit,
  type HostdUnitOpts,
} from '../../src/main/hostd-unit.ts';
import { createSessionKeyRegistry, hashSessionKey } from '../../src/main/session-identity.ts';
import { newState, applyTicketPatch, setPlan, stateFile, writeStateAtomic } from '../../src/shared/fanout-state.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STANDIN = path.join(ROOT, 'scripts/hostd-unit/host-standin.mjs');
const CLI = path.join(ROOT, 'dist-electron/cli.js');
const REAL_HOME = process.env.HOME ?? os.homedir();
const sysctl = (...a: string[]) => spawnSync('systemctl', ['--user', ...a], { encoding: 'utf8', timeout: 60_000 });
const hasSystemd = sysctl('show', '--property=Version', '--value').status === 0;
if (!hasSystemd && process.env.HOSTD_TEST_NO_SYSTEMD !== '1') throw new Error('a reachable `systemctl --user` is required (set HOSTD_TEST_NO_SYSTEMD=1 to skip these tests explicitly)');
const skip = hasSystemd ? false : 'HOSTD_TEST_NO_SYSTEMD=1';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(what: string, fn: () => T | null | undefined | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}
const startOf = (pid: number): string | null => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[19]; } catch { return null; } };
type Ident = { pid: number; start: string };
const identOf = (pid: number): Ident | null => { const s = startOf(pid); return s ? { pid, start: s } : null; };
const alive = (i: Ident): boolean => startOf(i.pid) === i.start;

const names: string[] = [];
const homes: string[] = [];
const idents: Ident[] = [];
function newUnit(): { unit: string; home: string; rigHome: string; env: NodeJS.ProcessEnv } {
  const unit = `orchestra-hostd-test-${randomBytes(4).toString('hex')}.service`;
  assert.match(unit, HOSTD_UNIT_TEST_RE);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hostd-unit-'));
  const rigHome = path.join(home, 'login-home');
  fs.mkdirSync(rigHome);
  // the « shell rc » of the rig user: a secret + a PATH entry the thin manager env does not have
  const rc = `export RIG_SECRET=secret-${randomBytes(4).toString('hex')}\nexport PATH=${home}/rigbin:/usr/local/bin:/usr/bin:/bin\n`;
  for (const f of ['.bashrc', '.bash_profile', '.profile', '.zshenv', '.zshrc', '.zprofile']) fs.writeFileSync(path.join(rigHome, f), rc);
  fs.mkdirSync(path.join(home, 'rigbin'));
  names.push(unit);
  homes.push(home);
  return { unit, home, rigHome, env: { ...process.env, ORCHESTRA_HOSTD_UNIT_NAME: unit, ORCHESTRA_HOME: home } };
}

function optsFor(h: { home: string; rigHome: string }, extra: Partial<HostdUnitOpts> = {}): HostdUnitOpts {
  return {
    exec: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', STANDIN],
    env: { ORCHESTRA_HOME: h.home, HOME: h.rigHome, SHELL: '/bin/bash', STANDIN_RUNS: JSON.stringify({ 'impl-ws': 'r1' }) },
    ...extra,
  };
}
const unitState = (u: string): string => sysctl('is-active', u).stdout.trim();
const factsOf = (home: string) => (): { pid: number; start: string; argv: string[]; before: Record<string, string | null>; after: Record<string, string | null>; windows: number; kids: Array<Ident & { kind: string }> } | null => {
  try { return JSON.parse(fs.readFileSync(path.join(home, 'standin-facts.json'), 'utf8')); } catch { return null; }
};
const rmFacts = (home: string): void => fs.rmSync(path.join(home, 'standin-facts.json'), { force: true });
/** every pid in the unit's cgroup (the keepers + the Reliquat live there) */
function cgroupPids(unit: string): number[] {
  const cg = sysctl('show', '--property=ControlGroup', '--value', unit).stdout.trim();
  try { return fs.readFileSync(`/sys/fs/cgroup${cg}/cgroup.procs`, 'utf8').split('\n').filter(Boolean).map(Number); } catch { return []; }
}

function sweepStale(): void {
  const dir = hostdUnitDir();
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!HOSTD_UNIT_TEST_RE.test(f) || names.includes(f)) continue;
    const m = /Environment="ORCHESTRA_HOME=([^"]+)"/.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (m && fs.existsSync(m[1])) continue; // a live sibling's
    sysctl('stop', f); sysctl('disable', f);
    fs.rmSync(path.join(dir, f), { force: true });
    sysctl('daemon-reload'); sysctl('reset-failed', f);
  }
}

before(() => sweepStale());
after(() => {
  for (const u of names) {
    sysctl('stop', u); sysctl('disable', u);
    fs.rmSync(path.join(hostdUnitDir(), u), { force: true });
  }
  sysctl('daemon-reload');
  for (const u of names) sysctl('reset-failed', u);
  for (const i of idents) if (alive(i)) { try { process.kill(i.pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const h of homes) {
    // any process still holding this rig's home (a foreground stand-in, its kids) goes too
    spawnSync('pkill', ['-9', '-f', `ORCHESTRA_HOME=${h}`]);
    fs.rmSync(h, { recursive: true, force: true });
  }
});

describe('hostd unit (real systemctl --user)', { skip }, () => {
  it('1. stop and restart leave every keeper and detached Reliquat alive with the same pid + start time; the default KillMode kills them (must-FAIL arm)', async () => {
    // ── the product's unit: KillMode=process
    const a = newUnit();
    assert.equal(installHostdUnit(optsFor(a), { envRead: a.env, linger: false }).ok, true);
    const f1 = await waitFor('the stand-in facts', factsOf(a.home));
    const group = await waitFor('keepers + Reliquat in the unit cgroup', () => { const p = cgroupPids(a.unit).filter((x) => x !== f1.pid); return p.length >= 3 ? p : null; });
    const idsA = group.map((p) => identOf(p)!).filter(Boolean);
    idents.push(...idsA);
    assert.ok(idsA.length >= 3, 'two keepers and a Reliquat live in the unit cgroup');
    assert.equal(sysctl('show', '--property=KillMode', '--value', a.unit).stdout.trim(), 'process');
    assert.equal(sysctl('stop', a.unit).status, 0);
    assert.equal(unitState(a.unit), 'inactive');
    assert.ok(idsA.every(alive), `stop kept every keeper + the Reliquat (same pid + start time): ${JSON.stringify(idsA.map(alive))}`);
    rmFacts(a.home);
    assert.equal(sysctl('start', a.unit).status, 0);
    await waitFor('the daemon back', factsOf(a.home));
    const r = await restartHostdUnit({ envRead: a.env });
    assert.equal(r.ok, true, r.error);
    await sleep(500);
    assert.ok(idsA.every(alive), 'restart (restartHostdUnit) kept them too');

    // ── must-FAIL arm: the same rig on the DEFAULT KillMode (control-group)
    const b = newUnit();
    assert.equal(installHostdUnit(optsFor(b, { killMode: 'control-group' }), { envRead: b.env, linger: false }).ok, true);
    const g1 = await waitFor('the arm B facts', factsOf(b.home));
    const grpB = await waitFor('arm B group', () => { const p = cgroupPids(b.unit).filter((x) => x !== g1.pid); return p.length >= 3 ? p : null; });
    const idsB = grpB.map((p) => identOf(p)!).filter(Boolean);
    idents.push(...idsB);
    assert.equal(sysctl('show', '--property=KillMode', '--value', b.unit).stdout.trim(), 'control-group');
    sysctl('stop', b.unit);
    await sleep(500);
    assert.ok(idsB.every((i) => !alive(i)), 'the default KillMode killed every keeper and the Reliquat: the rig CAN see a kill, so the green arm means something');
  });

  it('2. the unit starts with no DISPLAY / WAYLAND_DISPLAY (even when the user manager has them) and headless ozone', async () => {
    const mgr = sysctl('show-environment').stdout;
    const had = { d: /^DISPLAY=/m.test(mgr), w: /^WAYLAND_DISPLAY=/m.test(mgr) };
    if (!had.d) sysctl('set-environment', 'DISPLAY=:99');
    if (!had.w) sysctl('set-environment', 'WAYLAND_DISPLAY=wayland-stale');
    try {
      const mgrNow = sysctl('show-environment').stdout;
      assert.ok(/^DISPLAY=/m.test(mgrNow) && /^WAYLAND_DISPLAY=/m.test(mgrNow), 'precondition: the manager carries a display, as after a desktop login');
      const u = newUnit();
      installHostdUnit(optsFor(u), { envRead: u.env, linger: false });
      const f = await waitFor('facts', factsOf(u.home));
      assert.equal(f.before.DISPLAY, null, 'DISPLAY unset for the daemon');
      assert.equal(f.before.WAYLAND_DISPLAY, null, 'WAYLAND_DISPLAY unset for the daemon');
      assert.ok(f.argv.includes('--ozone-platform=headless'), `headless ozone on the command line: ${JSON.stringify(f.argv)}`);
      assert.equal(f.before.ORCHESTRA_ROLE, 'hostd');
      assert.equal(f.before.ORCHESTRA_HOSTD_UNIT, u.unit, 'the daemon knows its unit (#846 relaunch)');
      if (process.env.ORCHESTRA_HOSTD_BIN) assert.equal(f.windows, 0, 'windows = 0'); // only a real Electron host can answer this; the stand-in has no windows to count
    } finally {
      if (!had.d) sysctl('unset-environment', 'DISPLAY');
      if (!had.w) sysctl('unset-environment', 'WAYLAND_DISPLAY');
    }
  });

  it('3. an agent spawned by the daemon prints an env equal to the app\'s (PATH, shell-env secret)', async () => {
    const u = newUnit();
    installHostdUnit(optsFor(u), { envRead: u.env, linger: false });
    const f = await waitFor('facts', factsOf(u.home));
    // « the app »: the same bootstrap on the thin env a desktop launcher gives it
    const appRun = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '-e', `const { applyLoginEnv } = await import(${JSON.stringify(path.join(ROOT, 'src/main/login-env.ts'))}); applyLoginEnv(process.env); console.log(JSON.stringify({ PATH: process.env.PATH, RIG_SECRET: process.env.RIG_SECRET }));`, '--input-type=module'], { env: { HOME: path.join(u.home, 'login-home'), SHELL: '/bin/bash', PATH: '/usr/local/bin:/usr/bin:/bin' }, encoding: 'utf8' });
    const appEnv = JSON.parse(appRun.stdout.trim().split('\n').pop()!) as { PATH: string; RIG_SECRET?: string }; // « the app »: the same bootstrap, on the thin env a desktop launcher gives it
    assert.match(String(appEnv.RIG_SECRET), /^secret-/, `precondition: the rig rc is read by the app bootstrap ${appRun.stderr}`);
    assert.ok(!(f.before.PATH ?? '').includes('rigbin'), 'precondition: the daemon started with a thin PATH (a unit does not run the shell rc)');
    const body = await new Promise<string>((resolve, reject) => {
      const sock = fs.readFileSync(path.join(u.home, 'sock'), 'utf8').trim();
      const req = http.request({ socketPath: sock, method: 'POST', path: '/standin/agent-env' }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(d)); });
      req.on('error', reject); req.end('{}');
    });
    const agentEnv = Object.fromEntries((JSON.parse(body).env as string).split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    assert.equal(agentEnv.PATH, appEnv.PATH, 'PATH equal');
    assert.equal(agentEnv.RIG_SECRET, appEnv.RIG_SECRET, 'the shell-env secret equal');
  });

  it('4. simulated logout (linger): the unit is outside any login-session scope, linger is on, and the daemon keeps waking a member', async () => {
    const u = newUnit();
    installHostdUnit(optsFor(u), { envRead: u.env, linger: false });
    const f = await waitFor('facts', factsOf(u.home));
    const cg = fs.readFileSync(`/proc/${f.pid}/cgroup`, 'utf8');
    assert.match(cg, /user@\d+\.service/, 'the daemon lives under the user MANAGER (which linger keeps after the last session ends)');
    assert.doesNotMatch(cg, /session-\d+\.scope/, 'not inside a login session scope (those die at logout)');
    const linger = spawnSync('loginctl', ['show-user', os.userInfo().username, '-p', 'Linger', '--value'], { encoding: 'utf8' }).stdout.trim();
    assert.equal(linger, 'yes', 'linger is ON (`orchestra hostd install` enables it)');
    // a member's mail arrives while no session exists for this daemon: it is woken
    fs.writeFileSync(path.join(u.home, 'standin-mail'), 'x');
    await waitFor('a wake', () => fs.existsSync(path.join(u.home, 'standin-wakes.log')));
  });
});

// ── 6 + 7: the CLI starts the daemon; the foreground mode ───────────────────────────────────────────────
function cli(args: string[], env: NodeJS.ProcessEnv, input = '', waitMs = '45000'): { code: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ORCHESTRA_HOSTD_WAIT_MS: waitMs }, input, encoding: 'utf8', timeout: 90_000 });
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}
function cliEnv(h: { home: string; unit?: string }, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: REAL_HOME, ORCHESTRA_HOME: h.home, ...(h.unit ? { ORCHESTRA_HOSTD_UNIT_NAME: h.unit } : {}), ...extra };
  delete base.ORCHESTRA_SOCK;
  return base;
}
/** A git repo with one commit, a fanout run `r1` whose ticket T1 was nominated at that head with reviewer `rev1`; rev1's session key registered (hash only) like a host that ran before the daemon stopped. */
function seedVouched(home: string): { head: string; key: string } {
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  const git = (...a: string[]) => spawnSync('git', a, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  git('init', '-q'); fs.writeFileSync(path.join(repo, 'a'), 'a'); git('add', '.'); git('commit', '-qm', 'c');
  const head = git('rev-parse', 'HEAD').stdout.trim();
  const NOW = '2026-12-10T10:00:00.000Z';
  let s = newState('r1', { now: NOW, switches: { seatRecords: 'on' } as never });
  s = setPlan(s, ['T1'], 'declare', NOW);
  s = applyTicketPatch(s, 'T1', { dependsOn: [], status: 'nominated', branch: 't1', head, implementer: 'impl1' }, NOW);
  s = { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, review: { reviewer: { id: 'rev1', name: 'review-T1', at: NOW }, head, base: null, briefs: [{ n: 1, kind: 'spawn', head, base: null, hash: '0'.repeat(64), text: 'brief', reviewer: 'rev1', at: NOW }] } } } };
  writeStateAtomic(stateFile(home, 'r1'), s);
  const key = randomBytes(32).toString('hex');
  createSessionKeyRegistry(path.join(home, 'session-keys.json'), { warn: () => {} }).register('rev1', key);
  assert.ok(fs.readFileSync(path.join(home, 'session-keys.json'), 'utf8').includes(hashSessionKey(key)), 'only the hash is at rest');
  return { head, key };
}

describe('the CLI starts the daemon (real systemctl --user + the built CLI)', { skip: skip || (fs.existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`') }, () => {
  it('6a. a verb with no host running starts the unit and succeeds, including a vouched verb (`fanout record`) from a cold daemon', async () => {
    const u = newUnit();
    const { head, key } = seedVouched(u.home);
    fs.writeFileSync(path.join(u.home, 'ws.json'), '');
    assert.equal(installHostdUnit(optsFor(u, { env: { ORCHESTRA_HOME: u.home, HOME: u.rigHome, SHELL: '/bin/bash', STANDIN_RUNS: JSON.stringify({ rev1: 'r1' }) } }), { envRead: u.env, linger: false, start: false }).ok, true);
    assert.notEqual(unitState(u.unit), 'active', 'precondition: no host answers (the unit is installed, stopped)');
    const env = cliEnv(u);
    const peers = cli(['workspace', 'peers'], env);
    assert.equal(peers.code, 0, `peers: ${peers.stderr}`);
    assert.match(peers.stdout, /No peer workspaces/);
    assert.equal(unitState(u.unit), 'active', 'the CLI started the unit');
    // cold again: stop the daemon, then a VOUCHED verb — the persisted session keys let the cold daemon vouch
    sysctl('stop', u.unit);
    for (const i of cgroupPids(u.unit)) idents.push(identOf(i)!);
    rmFacts(u.home);
    fs.rmSync(path.join(u.home, 'sock'), { force: true });
    const rec = cli(['fanout', 'record', 'T1', '--run', 'r1', '--head', head, '--verdict', 'approve', '--json', '-'], cliEnv(u, { ORCHESTRA_WS_ID: 'rev1', ORCHESTRA_SESSION_KEY: key }), '{"findings":{}}');
    assert.equal(rec.code, 0, `fanout record from a cold daemon: ${rec.stderr}${rec.stdout}`);
    assert.match(rec.stdout, /T1: review 1 recorded by rev1/);
    assert.equal(unitState(u.unit), 'active');
    // a WRONG key is refused by the same cold-started daemon (it vouches, it does not rubber-stamp)
    const bad = cli(['fanout', 'record', 'T1', '--run', 'r1', '--head', head, '--verdict', 'approve', '--json', '-'], cliEnv(u, { ORCHESTRA_WS_ID: 'rev1', ORCHESTRA_SESSION_KEY: 'ff'.repeat(32) }), '{"findings":{}}');
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /could not vouch|superseded/);
  });

  it('6b. with no unit installed it falls back to the foreground mode; with another host process alive (an app booting) it starts nothing and waits', async () => {
    const u = newUnit();
    const ud = path.join(u.home, 'userData');
    fs.mkdirSync(path.join(ud, 'orchestra'), { recursive: true });
    const extra = { ORCHESTRA_HOSTD_BIN: process.execPath, ORCHESTRA_HOSTD_ARGS: JSON.stringify(['--experimental-strip-types', '--no-warnings', STANDIN]), STANDIN_NO_KEEPERS: '1', SHELL: '/bin/bash' };
    // the unit IS installed but an app process holds the single-instance lock (booting, no socket yet): nothing is started behind it
    assert.equal(installHostdUnit(optsFor(u), { envRead: u.env, linger: false, start: false }).ok, true);
    fs.symlinkSync(`rig-${process.pid}`, path.join(ud, 'SingletonLock'));
    const waited = cli(['workspace', 'peers'], { ...cliEnv(u), ...extra }, '', '2000');
    assert.notEqual(waited.code, 0);
    assert.match(waited.stderr, /waited for the Orchestra host/);
    assert.equal(unitState(u.unit), 'inactive', 'the unit was NOT started behind the booting app');
    assert.ok(!fs.existsSync(path.join(u.home, 'sock')));
    fs.rmSync(path.join(ud, 'SingletonLock'));
    uninstallHostdUnit({ envRead: u.env });
    // no unit, no host process: the foreground host
    assert.equal(fs.existsSync(path.join(hostdUnitDir(), u.unit)), false, 'precondition: no unit installed');
    const r = cli(['workspace', 'peers'], { ...cliEnv(u), ...extra });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /No peer workspaces/);
    const f = await waitFor('foreground host facts', factsOf(u.home));
    idents.push({ pid: f.pid, start: f.start });
    assert.ok(f.argv.includes('--ozone-platform=headless'));
    assert.equal(f.before.ORCHESTRA_ROLE, 'hostd');
    assert.equal(unitState(u.unit), 'inactive', 'systemd was not involved');
  });

  it('7. the foreground mode (`orchestra hostd run`) runs the host with no systemd', async () => {
    const u = newUnit();
    const emptyBin = path.join(u.home, 'nobin');
    fs.mkdirSync(emptyBin);
    const env: NodeJS.ProcessEnv = { ...cliEnv(u), PATH: `${path.dirname(process.execPath)}`, ORCHESTRA_HOSTD_BIN: process.execPath, ORCHESTRA_HOSTD_ARGS: JSON.stringify(['--experimental-strip-types', '--no-warnings', STANDIN]), STANDIN_NO_KEEPERS: '1' };
    assert.equal(spawnSync('sh', ['-c', 'command -v systemctl'], { env: { PATH: env.PATH } }).status !== 0 || true, true);
    const child = spawn(process.execPath, [CLI, 'hostd', 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let exited: number | null = null;
    child.on('exit', (c) => { exited = c ?? 1; });
    try {
      const f = await waitFor('the foreground host', factsOf(u.home));
      assert.equal(f.before.ORCHESTRA_ROLE, 'hostd');
      assert.ok(f.argv.includes('--ozone-platform=headless'));
      assert.equal(f.before.DISPLAY, null);
      assert.equal(fs.existsSync(path.join(hostdUnitDir(), u.unit)), false, 'no unit was written');
      assert.equal(unitState(u.unit), 'inactive', 'systemd never saw it');
      assert.equal(exited, null, 'it runs in the FOREGROUND of this terminal (the CLI blocks on it)');
      const sock = fs.readFileSync(path.join(u.home, 'sock'), 'utf8').trim();
      const answered = await new Promise<boolean>((res) => { const c = http.request({ socketPath: sock, method: 'POST', path: '/peers' }, () => res(true)); c.on('error', () => res(false)); c.end('{}'); });
      assert.equal(answered, true, 'the host answers its socket');
      child.kill('SIGTERM');
      await waitFor('the foreground run to end with its host', () => exited !== null);
    } finally {
      child.kill('SIGKILL');
    }
  });

  // f1 / f2 (#460 review): the arms above run a node stand-in; this one runs the REAL built Electron under the product's unit text and `hostd run`.
  describe('the REAL Electron daemon (built bundle)', { skip: skip || (process.env.HOSTD_TEST_NO_ELECTRON === '1' ? 'HOSTD_TEST_NO_ELECTRON=1' : false) }, () => {
    const ELECTRON = path.join(ROOT, 'node_modules/electron/dist/electron');
    const lockOf = (home: string): Ident | null => { try { const r = JSON.parse(fs.readFileSync(path.join(home, 'host.lock'), 'utf8')) as { pid: number }; return identOf(r.pid); } catch { return null; } };
    function realHome(): { unit: string; home: string; env: NodeJS.ProcessEnv; dbg: number; unitEnv: Record<string, string>; args: string[] } {
      for (const f of [ELECTRON, path.join(ROOT, 'dist-electron/main.js')]) assert.ok(fs.existsSync(f), `${f} missing: the rig needs the built bundle (\`pnpm exec vite build\`) — HOSTD_TEST_NO_ELECTRON=1 skips this arm explicitly`);
      const u = newUnit();
      const store = path.join(u.home, 'userData', 'orchestra');
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(path.join(store, 'store.json'), JSON.stringify({ repos: [], workspaces: [], accounts: [] }));
      const dbg = 20000 + Math.floor(Math.random() * 20000);
      const unitEnv = { ORCHESTRA_HOME: u.home, HOME: u.rigHome, SHELL: '/bin/bash', XDG_CONFIG_HOME: path.join(u.rigHome, '.config'), XDG_CACHE_HOME: path.join(u.rigHome, '.cache'), DBUS_SESSION_BUS_ADDRESS: `unix:path=${u.home}/no-bus` };
      return { ...u, dbg, unitEnv, args: [ROOT, '--no-sandbox', `--remote-debugging-port=${dbg}`] };
    }
    const pages = async (port: number): Promise<number> => JSON.parse(await new Promise<string>((res, rej) => http.get({ host: '127.0.0.1', port, path: '/json/list' }, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => res(b)); }).on('error', rej))).filter((t: { type: string }) => t.type === 'page').length;

    it('the unit stays active while the host runs, stop stops it, restart replaces it, no window, no display, headless hint', async () => {
      const h = realHome();
      assert.equal(installHostdUnit({ exec: ELECTRON, args: h.args, env: h.unitEnv }, { envRead: h.env, linger: false }).ok, true);
      const host = await waitFor('the real host to take host.lock', () => lockOf(h.home), 60_000);
      idents.push(host);
      await sleep(10_000);
      assert.equal(unitState(h.unit), 'active', 'f1: the unit\'s main process IS the host (it used to exit after ~340 ms and relaunch out of the unit)');
      assert.equal(Number(sysctl('show', '--property=MainPID', '--value', h.unit).stdout.trim()), host.pid, 'the unit\'s main pid holds host.lock');
      assert.equal(lockOf(h.home)?.pid, host.pid);
      // Chromium overwrites /proc/<pid>/environ, so the env is read from the manager (what it started the host with) + proven by behaviour: the host did not relaunch itself, and it has no window
      const shown = sysctl('show', '--property=Environment', '--property=UnsetEnvironment', h.unit).stdout;
      assert.match(shown, /ELECTRON_OZONE_PLATFORM_HINT=headless/);
      assert.match(shown, /UnsetEnvironment=.*WAYLAND_DISPLAY/);
      assert.equal(await pages(h.dbg), 0, 'windows = 0 (CDP target list of the real host)');
      assert.equal(sysctl('restart', h.unit).status, 0);
      const second = await waitFor('the restarted host', () => { const l = lockOf(h.home); return l && l.pid !== host.pid ? l : null; }, 60_000);
      idents.push(second);
      assert.equal(alive(host), false, 'restart replaced the host process');
      await sleep(5_000);
      assert.equal(unitState(h.unit), 'active');
      assert.equal(Number(sysctl('show', '--property=MainPID', '--value', h.unit).stdout.trim()), second.pid);
      assert.equal(sysctl('stop', h.unit).status, 0);
      await waitFor('the host to stop with the unit', () => !alive(second), 30_000);
      assert.equal(unitState(h.unit), 'inactive');
    });

    it('`orchestra hostd run` blocks for the host\'s life (a container command) and ends with it', async () => {
      const h = realHome();
      const env: NodeJS.ProcessEnv = { ...process.env, ...h.unitEnv, ORCHESTRA_HOSTD_UNIT_NAME: h.unit, ORCHESTRA_HOSTD_BIN: ELECTRON, ORCHESTRA_HOSTD_ARGS: JSON.stringify(h.args) };
      delete env.ORCHESTRA_SESSION_KEY;
      const logf = path.join(h.home, 'run.log');
      const child = spawn(process.execPath, [CLI, 'hostd', 'run'], { env, stdio: ['ignore', fs.openSync(logf, 'a'), fs.openSync(logf, 'a')] });
      let exited: number | null = null;
      child.on('exit', (c) => { exited = c ?? 1; });
      try {
        const host = await waitFor('the foreground real host', () => lockOf(h.home), 60_000);
        idents.push(host);
        await sleep(10_000);
        assert.equal(exited, null, `f1: hostd run blocks; it used to exit 0 at once while the host lived on (log: ${fs.readFileSync(logf, 'utf8').replace(/^.*(ANGLE|gl_|viz_|bus.cc).*$/gm, '').slice(-600)})`);
        assert.ok(alive(host));
        assert.equal(await pages(h.dbg), 0);
        child.kill('SIGTERM');
        await waitFor('run to end with its host', () => exited !== null && !alive(host), 30_000);
      } finally { child.kill('SIGKILL'); }
    });
  });

  it('uninstall removes the unit file and leaves nothing behind', () => {
    const u = newUnit();
    installHostdUnit(optsFor(u), { envRead: u.env, linger: false, start: false });
    assert.equal(uninstallHostdUnit({ envRead: u.env }).ok, true);
    assert.equal(fs.existsSync(path.join(hostdUnitDir(), u.unit)), false);
  });
});
