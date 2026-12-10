// #846 criteria 2, 3, 5 — REAL processes. The test plays systemd for a stand-in daemon (test-fixtures/hostd-relaunch-fixture.mjs runs the
// product's relaunch / handshake / strip modules): `Restart=always` on MainPID, `systemctl --user restart` = SIGTERM MainPID + start a new
// one, KillMode=process = the keeper (started by the "unit", not by the daemon) is never signalled. The must-FAIL arm is the same rig with
// a daemon that does not know it runs in a unit (today's detached-sh relaunch): two daemons.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRelauncher } from './app-relaunch.ts';
import { createAppUpdateMonitor } from './app-update.ts';
import { checkHelloReply, helloLine, HOSTD_PROTOCOL } from '../shared/hostd-handshake.ts';
import { appUpdateTitle, decideStrip } from '../shared/app-update.ts';

const FIXTURE = path.join(import.meta.dirname, 'test-fixtures/hostd-relaunch-fixture.mjs');
const NODE_ARGS = ['--experimental-strip-types', '--no-warnings'];
const DAEMON_BUILD = '0.5.400';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** /proc/<pid>/stat field 22 (starttime): a pid reused by another process cannot fake « the same process ». */
const startTime = (pid: number) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[19];

function line(sockPath: string, msg: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.connect(sockPath, () => c.write(msg.endsWith('\n') ? msg : `${msg}\n`));
    let buf = '';
    c.on('data', (d) => { buf += d; if (buf.includes('\n')) { c.destroy(); resolve(buf.trim()); } });
    c.on('error', reject);
  });
}

class Rig {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostd-relaunch-'));
  installed = path.join(this.dir, 'Orchestra.AppImage');
  daemonSock = path.join(this.dir, 'daemon.sock');
  supSock = path.join(this.dir, 'sup.sock');
  main: ChildProcess | null = null;
  restarts = 0;
  private stopping = false;
  private restarting = false;
  private sup: net.Server | null = null;
  keeper: { pid: number; start: string } | null = null;
  mutant: string;
  constructor(mutant: string) {
    this.mutant = mutant;
    this.writeInstalled('v1');
  }
  writeInstalled(tag: string, version?: string) {
    const tmp = `${this.installed}.tmp`;
    fs.writeFileSync(tmp, `#!/bin/sh\n# ${tag}\nexec ${process.execPath} ${NODE_ARGS.join(' ')} '${FIXTURE}'\n`, { mode: 0o755 });
    fs.renameSync(tmp, this.installed);
    if (version) {
      const st = fs.statSync(this.installed);
      fs.writeFileSync(`${this.installed}.version`, `${version} ${st.ino} ${st.size}\n`);
    }
  }
  private env() {
    return { ...process.env, ORCHESTRA_ROLE: 'hostd', INVOCATION_ID: 'rig-unit', ORCHESTRA_HOSTD_UNIT: 'orchestra-hostd.service', FIX_DIR: this.dir, FIX_INSTALLED: this.installed, FIX_TARGET: this.installed, FIX_SOCK: this.daemonSock, FIX_SUP_SOCK: this.supSock, FIX_BUILD: DAEMON_BUILD, FIX_MUTANT: this.mutant };
  }
  private startMain() {
    const p = spawn(process.execPath, [...NODE_ARGS, FIXTURE], { env: this.env(), stdio: 'ignore' });
    this.main = p;
    // Restart=always: MainPID gone and nobody asked for it ⇒ the unit starts it again
    p.on('exit', () => { if (!this.stopping && !this.restarting && this.main === p) setTimeout(() => this.startMain(), 50); });
  }
  async restartUnit() {
    this.restarts++;
    this.restarting = true;
    const old = this.main!;
    const gone = new Promise((r) => (old.exitCode !== null ? r(0) : old.on('exit', r)));
    old.kill('SIGTERM'); // KillMode=process: MainPID only
    await gone;
    this.startMain();
    this.restarting = false;
  }
  async start() {
    this.sup = net.createServer((s) => { s.on('data', async () => { await this.restartUnit(); s.end(`${JSON.stringify({ ok: true })}\n`); }); s.on('error', () => {}); });
    await new Promise<void>((r) => this.sup!.listen(this.supSock, r));
    const k = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    k.unref();
    this.keeper = { pid: k.pid!, start: startTime(k.pid!) };
    this.startMain();
    return this.daemonPid();
  }
  async daemonPid(notPid = 0, timeoutMs = 10_000): Promise<number> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const pid = JSON.parse(await line(this.daemonSock, 'ping')).pid;
        if (pid !== notPid) return pid;
      } catch { /* not up yet */ }
      await sleep(50);
    }
    throw new Error('daemon did not answer');
  }
  daemonPids(): number[] {
    return fs.readdirSync(this.dir).filter((f) => /^daemon-\d+$/.test(f)).map((f) => Number(f.slice(7))).filter(alive);
  }
  log() { return fs.readFileSync(path.join(this.dir, 'daemon.log'), 'utf8'); }
  async stop() {
    this.stopping = true;
    for (const p of this.daemonPids()) try { process.kill(p, 'SIGKILL'); } catch {}
    if (this.keeper) try { process.kill(this.keeper.pid, 'SIGKILL'); } catch {}
    this.sup?.close();
    await sleep(100);
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** The phone's « Relancer » (acces-mobile-routes `/mobile/relaunch` → relaunchApp, by 'phone') twice in a row at the old daemon, then once more at the new one. */
async function phoneScenario(mutant: string) {
  const rig = new Rig(mutant);
  try {
    const pid0 = await rig.start();
    rig.writeInstalled('v2', '0.5.999'); // the AppImage replaced under the running daemon
    const stripBefore = JSON.parse(await line(rig.daemonSock, 'strip'));
    const first = JSON.parse(await line(rig.daemonSock, 'relaunch phone'));
    const second = JSON.parse(await line(rig.daemonSock, 'relaunch phone'));
    const pid1 = await rig.daemonPid(pid0);
    await sleep(1500); // settle: a second host (a detached sh's exec, a late Restart=) would be up by now
    const restartsAfterTwo = rig.restarts;
    const livePids = rig.daemonPids();
    const stripAfter = mutant ? null : JSON.parse(await line(rig.daemonSock, 'strip'));
    let pid2 = pid1;
    if (!mutant) { // a relaunch across the restart: still exactly one host
      await line(rig.daemonSock, 'relaunch phone');
      pid2 = await rig.daemonPid(pid1);
      await sleep(500);
    }
    return {
      pid0, pid1, pid2, stripBefore, stripAfter, first, second, restartsAfterTwo, restartsTotal: rig.restarts, livePids, finalPids: rig.daemonPids(),
      keeperSame: !!rig.keeper && alive(rig.keeper.pid) && startTime(rig.keeper.pid) === rig.keeper.start,
      log: rig.log(),
    };
  } finally {
    await rig.stop();
  }
}
type PhoneRun = Awaited<ReturnType<typeof phoneScenario>>;
/** « exactly one daemon, the keeper untouched » — the predicate the must-FAIL arm has to FAIL. */
const oneHost = (r: PhoneRun) => r.livePids.length === 1 && r.finalPids.length === 1 && r.keeperSame && !/relaunching into/.test(r.log);

test('criteria 2+3: phone « Relancer » ×2 in 60 s restarts the daemon through its unit — one restart, exactly one daemon, the keeper keeps pid + start time, the new daemon runs the new image', { timeout: 60_000 }, async () => {
  const r = await phoneScenario('');
  assert.equal(r.stripBefore.kind, 'installed', 'the daemon itself reports the replaced AppImage');
  assert.equal(r.stripBefore.version, '0.5.999');
  assert.deepEqual([r.first.ok, r.second.ok], [true, true]);
  assert.notEqual(r.pid1, r.pid0, 'a NEW daemon answers');
  assert.equal(r.restartsAfterTwo, 1, 'the 60 s guard: the second request did not restart again');
  assert.deepEqual(r.livePids, [r.pid1], 'exactly one daemon');
  assert.equal(r.keeperSame, true, 'the keeper (the unit’s, not the daemon’s child) kept its pid and start time');
  assert.match(r.log, /restarting the daemon unit \(phone\)/);
  assert.doesNotMatch(r.log, /relaunching into/, 'no detached sh under systemd');
  assert.equal(r.stripAfter.kind, 'none', 'the restarted daemon runs the installed image');
  assert.equal(r.restartsTotal, 2, 'a relaunch across the restart is a new request');
  assert.deepEqual(r.finalPids, [r.pid2], 'still exactly one daemon');
  assert.ok(oneHost(r));
});

test('criterion 5 (must-FAIL arm): a daemon that relaunches by a detached sh under systemd ends with TWO daemons — the same predicate fails', { timeout: 60_000 }, async () => {
  const r = await phoneScenario('ignore-systemd');
  assert.match(r.log, /relaunching into/, 'the arm really took the sh form');
  assert.equal(r.livePids.length, 2, 'Restart= and the sh both start one');
  assert.equal(oneHost(r), false);
});

test('criterion 2 (desktop): AppImage replaced ⇒ the strip says the installed version is newer than the DAEMON’s; « Relancer » restarts the app only — the daemon and its keeper are untouched', { timeout: 60_000 }, async () => {
  const rig = new Rig('');
  try {
    const pid0 = await rig.start();
    // the app attaches: the daemon's build comes from the handshake, not from the app
    const app = { build: '0.5.999', protocol: HOSTD_PROTOCOL };
    const hello = checkHelloReply(await line(rig.daemonSock, helloLine(app)), app);
    assert.equal(hello.decision.ok, true);
    assert.equal(hello.daemon?.build, DAEMON_BUILD);
    rig.writeInstalled('v2', '0.5.999');
    // the app (booted from the NEW file, e.g. already relaunched once) vs the RUNNING daemon
    const st = (p: string) => { try { const s = fs.statSync(p); return { ino: s.ino, size: s.size, mtimeMs: s.mtimeMs }; } catch { return null; } };
    const read = (p: string) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
    const monitor = createAppUpdateMonitor({ path: rig.installed, stat: st, read, push: () => {} });
    monitor.check();
    const strip = (daemonBuild: string | null) => decideStrip({ boot: monitor.current(), installed: monitor.installed(), daemonBuild });
    const state = strip(hello.daemon!.build);
    assert.equal(state.kind, 'installed');
    assert.equal(state.kind === 'installed' && state.version, '0.5.999');
    assert.equal(state.kind === 'installed' && state.daemon, DAEMON_BUILD);
    assert.match(appUpdateTitle(state), /0\.5\.999.*daemon.*0\.5\.400/);
    // must-FAIL arm: comparing against the APP's own version (getAppVersion) says nothing is newer
    assert.equal(strip('0.5.999').kind, 'none');

    // « Relancer » from the desktop (requireUpdate): the app's own relaunch, real sh exec of the installed file
    const appPid = spawn('sleep', ['30'], { stdio: 'ignore' });
    const marker = path.join(rig.dir, 'app-started');
    const spawned: string[][] = [];
    let quit = 0, unitRestarts = 0;
    const relaunch = createRelauncher({
      target: rig.installed, pid: appPid.pid!, update: () => state, executable: () => true, role: () => 'app', systemdManaged: () => true,
      restartUnit: () => async () => { unitRestarts++; return { ok: true }; },
      spawnExec: (argv) => { spawned.push(argv); spawn('/bin/sh', ['-c', `echo started > '${marker}'`], { stdio: 'ignore' }).unref(); },
      quit: () => { quit++; appPid.kill(); }, after: (fn) => setImmediate(fn), now: () => Date.now(), log: () => {},
    });
    assert.deepEqual(relaunch({ requireUpdate: true, quitDelayMs: 0, by: 'desktop' }), { ok: true });
    await sleep(500);
    assert.equal(spawned.length, 1);
    assert.equal(quit, 1, 'the app quits');
    assert.equal(unitRestarts, 0, 'the daemon unit is not touched');
    assert.ok(fs.existsSync(marker));
    assert.equal(await rig.daemonPid(), pid0, 'the same daemon process');
    assert.equal(rig.restarts, 0);
    assert.deepEqual(rig.daemonPids(), [pid0]);
    assert.ok(alive(rig.keeper!.pid) && startTime(rig.keeper!.pid) === rig.keeper!.start);
  } finally {
    await rig.stop();
  }
});
