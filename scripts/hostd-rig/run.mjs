#!/usr/bin/env node
// #456 — the hostd rig (makes the #139 prototype's measurements permanent, and red-arms them):  pnpm run test:hostd [-- --app <dir>/orchestra] [--arms a,b] [--samples N] [--base <scratch>]
// REAL path, zero tokens: the PACKAGED app (rebuilt from THIS tree unless --app) started with ORCHESTRA_ROLE=hostd (no window) inside a headless sway (scripts/e2e-contained-rig.sh), scratch
// ORCHESTRA_HOME / HOME / CLAUDE_CONFIG_DIR, the REAL keepers + `claude` CLI against a scripted local fake Anthropic API. Every line `HD <key> <json>` is a measurement; every arm ends in
// `HD-ARM <name> PASS|FAIL`. A must-FAIL arm (`mf-*`) PASSES only when its instrument reads the broken state RED.
//   wake              criterion 1  a member is woken by the daemon with NO app running, with its latency (send → the member's first request carrying the wake order)
//   keeper            criterion 2  keepers survive a daemon stop and the NEXT daemon serves them: same pid + start time, a row sent while no host ran is delivered
//   secondhost        criterion 3  a second daemon launched while the daemon runs exits; an app launched then is its client (#457), never a second host; socket path, inode, lock and pointer file unchanged
//   liveprobe         criterion 4  a live listener on the socket (no lock record) is never unlinked; a stale socket file is
//   appnohost         criterion 5 (#462)  the app role with no daemon and ORCHESTRA_NO_AUTOSTART=1 never hosts: it exits 1 with the prompt, takes no host lock, binds no socket — and no member is woken by it
//   mf-keeper-respawn, mf-secondhost-unguarded, mf-liveprobe-unguarded, mf-appnohost-ignored   the must-FAIL arms (criterion 7)
// Exit: 0 every arm as expected · 1 an arm FAILED · 3 VOID (host below the bar, tooling missing: nothing measured).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { initBase, preflight, startApi, makeRig, seedRuns, startBusReader, census, kindOf, teardown, runCli, say, sleep, textOf } from '../pause-canary/lib.mjs';
import { fleetSpec } from '../pause-canary/ids.mjs';
import { makeMutantApp } from './mutants.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const REAL_HOME = os.userInfo().homedir;
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const ALL_ARMS = ['wake', 'keeper', 'secondhost', 'liveprobe', 'appnohost', 'mf-keeper-respawn', 'mf-secondhost-unguarded', 'mf-liveprobe-unguarded', 'mf-appnohost-ignored'];
const ARMS = opt('arms', ALL_ARMS.join(',')).split(',');
const SAMPLES = Number(opt('samples', '4'));
const BASE = path.resolve(opt('base', path.join(REAL_HOME, '.cache', 'hostd-rig')));

// ───────────────────────────── outer: build the packaged app, then run the inner drive inside the contained rig ─────────────────────────────
if (!process.env.RIG_DIR) {
  const sh = (cmd, a, o = {}) => spawnSync(cmd, a, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20, ...o });
  const mem = Number(/MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1]) / 1048576;
  for (const t of ['sway', 'swaymsg', 'python3']) if (sh('which', [t]).status !== 0) { say(`HOSTD-RIG: VOID — \`${t}\` not on PATH`); process.exit(3); }
  if (mem < 4 && process.env.PC_IGNORE_HOST !== '1') { say(`HOSTD-RIG: VOID — MemAvailable ${mem.toFixed(1)} GB < 4`); process.exit(3); }
  const claudeBin = [path.join(REAL_HOME, '.local/bin/claude'), ...String(process.env.PATH ?? '').split(':').map((d) => path.join(d, 'claude'))].find((c) => fs.existsSync(c));
  if (!claudeBin) { say('HOSTD-RIG: VOID — no `claude` CLI found'); process.exit(3); }
  const srcStamp = () => { // rebuild what you exec: a stale bundle reproduces perfectly. Uncommitted app source is NEVER reused.
    const paths = ['src', ':(exclude)src/**/*.test.ts', 'package.json', 'pnpm-lock.yaml', 'vite.config.ts', 'vite.cli.config.ts', 'vite.keeper.config.ts', 'scripts/after-pack-check.cjs'];
    const dirty = sh('git', ['status', '--porcelain', '-uall', '--', ...paths]).stdout.trim();
    return crypto.createHash('sha256').update('hostd1' + sh('git', ['ls-files', '-s', '--', ...paths]).stdout + (dirty ? `dirty-${Date.now()}` : '')).digest('hex').slice(0, 12);
  };
  const ensureApp = () => {
    if (opt('app', null)) return path.resolve(opt('app'));
    const dir = path.join(BASE, 'apps', `src-${srcStamp()}`);
    if (fs.existsSync(path.join(dir, 'orchestra'))) { say(`app: reusing ${dir} (source stamp unchanged)`); return path.join(dir, 'orchestra'); }
    say(`app: building the PACKAGED app from ${REPO} …`);
    for (const [c, a] of [['pnpm', ['run', 'build:bus-abi']], ['pnpm', ['run', 'build:bundles']], ['npx', ['electron-builder', '--dir']]]) {
      if (c === 'pnpm' && a[1] === 'build:bundles') for (const d of ['dist', 'dist-electron', 'release']) fs.rmSync(path.join(REPO, d), { recursive: true, force: true });
      const r = sh(c, a); if (r.status !== 0) { say(`HOSTD-RIG: VOID — ${c} ${a.join(' ')} failed: ${(r.stdout + r.stderr).slice(-400)}`); process.exit(3); }
    }
    const unpacked = fs.readdirSync(path.join(REPO, 'release')).find((d) => /-unpacked$/.test(d));
    if (!unpacked) { say('HOSTD-RIG: VOID — electron-builder produced no *-unpacked dir'); process.exit(3); }
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    sh('cp', ['-a', '--reflink=auto', path.join(REPO, 'release', unpacked), dir]);
    return path.join(dir, 'orchestra');
  };
  const appBin = ensureApp();
  fs.mkdirSync(path.join(BASE, 'rigs'), { recursive: true }); fs.mkdirSync(path.join(BASE, 'pin-cfg'), { recursive: true });
  const child = spawn('bash', [path.join(REPO, 'scripts', 'e2e-contained-rig.sh'), process.execPath, '--no-warnings', '--experimental-strip-types', fileURLToPath(import.meta.url), '--app', appBin, '--claude', claudeBin, '--base', BASE, '--arms', ARMS.join(','), '--samples', String(SAMPLES)],
    { cwd: REPO, env: { PATH: process.env.PATH, HOME: REAL_HOME, E2E_RIG_BASE: path.join(BASE, 'rigs'), CLAUDE_CONFIG_DIR_PIN: path.join(BASE, 'pin-cfg') }, stdio: 'inherit' });
  child.on('close', (c, s) => process.exit(c ?? (s ? 1 : 0)));
} else {
  await inner();
}

// ───────────────────────────── inner: the arms ─────────────────────────────
async function inner() {
  const APP = opt('app'), CLAUDE = opt('claude');
  initBase(BASE);
  preflight();
  const HD = (k, v) => say(`HD ${k} ${typeof v === 'string' ? v : JSON.stringify(v)}`);

  // scripted member: a wake ("lot pending") → `orchestra bus check`; every lot read → `orchestra bus ack` (an unacked lot keeps the latch)
  const userTexts = (ms) => ms.filter((m) => m.role === 'user').map((m) => textOf(m.content));
  const cmdsOf = (ms) => ms.filter((m) => m.role === 'assistant' && Array.isArray(m.content)).flatMap((m) => m.content.filter((b) => b.type === 'tool_use').map((b) => String(b.input?.command ?? '')));
  const bash = (command) => ({ tool: { name: 'Bash', input: { command, description: 'hd' } } });
  const seen = [];   // every main request the fake API decided on: who, when, whether its NEW tail carries a wake order
  const decide = ({ role, messages }) => {
    let la = -1; for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'assistant') { la = i; break; }
    const tail = messages.slice(la + 1).map((m) => textOf(m.content)).join('\n');
    seen.push({ t: Date.now(), role, wake: /lot pending|orchestra (?:bus )?check/.test(tail) });
    if (role !== 'w1') return { text: 'ok' };
    const ut = userTexts(messages), cmds = cmdsOf(messages);
    const wakes = ut.filter((t) => /lot pending/.test(t)).length;
    if (wakes > cmds.filter((c) => /orchestra (?:bus )?check/.test(c)).length) return bash('orchestra bus check --run "$ORCHESTRA_RUN_ID"');
    const tr = JSON.stringify(messages.filter((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result')));
    const pairs = [...new Set([...tr.matchAll(/\\"run\\":\\"([0-9a-f-]{36})\\",\\"reader\\":\\"[0-9a-f-]*\\",\\"lot\\":(\d+)/g)].map((x) => `${x[1]} ${x[2]}`))];
    const un = pairs.find((pr) => !cmds.some((c) => (c.includes(`orchestra bus ack --run ${pr}`) || c.includes(`orchestra bus ack --run ${pr}`))));
    if (un) return bash(`orchestra bus ack --run ${un}`);
    return { text: 'ok' };
  };

  const waitFor = async (f, ms, step = 200) => { const t0 = Date.now(); for (;;) { const v = await f(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(step); } };
  const median = (a) => { const b = a.filter((x) => x !== null).sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : null; };
  const sockPathOf = (H) => path.join(process.env.XDG_RUNTIME_DIR, `orchestra-${crypto.createHash('sha256').update(H).digest('hex').slice(0, 12)}.sock`);
  const pointerOf = (H) => path.join(H, 'sock');
  const lockOf = (H) => path.join(H, 'host.lock');
  const rd = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  const ino = (f) => { try { return fs.statSync(f).ino; } catch { return null; } };
  const appLog = (rig) => { const out = []; const walk = (d, depth) => { if (depth > 4) return; let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const f = path.join(d, e.name); if (e.isDirectory() && !/^(wt-|repo|remote|home|cfg|keepers|events|apps)/.test(e.name)) walk(f, depth + 1); else if (e.name === 'orchestra.log' || /^(hostd|second|app)-.*\.log$/.test(e.name)) { try { out.push(fs.readFileSync(f, 'utf8')); } catch { /* */ } } } }; walk(rig.H, 0); return [...new Set(out)].join('\n'); };
  const logLines = (rig, re) => appLog(rig).split('\n').filter((l) => re.test(l));
  const keepers = (rig) => census(rig).filter((p) => kindOf(p) === 'keeper').map((p) => `${p.pid}@${p.startTicks}`).sort();
  const claudes = (rig) => census(rig).filter((p) => kindOf(p) === 'claude').map((p) => `${p.pid}@${p.startTicks}`).sort();
  const alive = (id) => { const [pid, ticks] = id.split('@').map(Number); try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return Number(st.slice(st.lastIndexOf(')') + 2).split(' ')[19]) === ticks; } catch { return false; } };
  const swayWindowsOf = (pid) => { try { return (execFileSync('swaymsg', ['-t', 'get_tree'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', SWAYSOCK: process.env.SWAYSOCK, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } }).match(new RegExp(`"pid": ${pid}\\b`, 'g')) ?? []).length; } catch (e) { return `n/a ${e}`; } };

  async function newRig(label, _unused, { mode = 'none', appBin = APP } = {}) {
    const spec = fleetSpec(1);
    const api = await startApi({ decide });
    const rig = await makeRig({ label, spec, apiUrl: api.url, appBin, claudeBin: CLAUDE });
    seedRuns(rig, REPO, mode);
    const baseEnv = {
      PATH: `${rig.H}/bin:/usr/local/bin:/usr/bin:/bin`, HOME: path.join(rig.H, 'home'), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, LANG: 'C.UTF-8',
      WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY, SWAYSOCK: process.env.SWAYSOCK ?? '', ELECTRON_OZONE_PLATFORM_HINT: 'wayland', ORCHESTRA_OZONE: 'wayland', ORCHESTRA_OZONE_RELAUNCHED: '1',
      ORCHESTRA_HOME: rig.H, CLAUDE_CONFIG_DIR: rig.cfg,
    };
    // #460: a CLI `send` with no host must NOT start one — the `keeper` arm sends while no host runs and expects the NEXT rig daemon to deliver. CLI env ONLY: the daemon / keepers must not inherit it.
    const cli = (who, args, o = {}) => runCli(rig, { ...baseEnv, ORCHESTRA_NO_AUTOSTART: '1' }, who, args, o);
    return { spec, api, rig, baseEnv, cli };
  }
  /** Start the packaged binary as the windowless daemon (`role` = 'hostd') or as the app (`role` = null). */
  function startProc(R, tag, { role = 'hostd', app = R.rig.appBin, extra = {} } = {}) {
    const logf = path.join(R.rig.H, `${tag}-${Date.now()}.log`);
    const env = { ...R.baseEnv, ORCHESTRA_SELF_TUNE_CMD: '/bin/true', ...(role ? { ORCHESTRA_ROLE: role } : {}), ...extra };
    // `ulimit -c 0`: the headless daemon dies of a Chromium FATAL (SIGTRAP) on SIGTERM; on a runner whose core_pattern pipes to apport that dump holds it in D state for minutes (#857, CI run 48780260909).
    const p = spawn('/bin/sh', ['-c', 'ulimit -c 0; exec "$0" "$@"', app, '--ozone-platform=wayland'], { cwd: R.rig.H, env, stdio: ['ignore', fs.openSync(logf, 'w'), fs.openSync(logf, 'a')], detached: true });
    const exited = new Promise((r) => p.once('exit', (c, s) => r({ code: c, signal: s })));
    return { p, logf, exited, t0: Date.now() };
  }
  const stopProc = (h, sig = 'SIGTERM') => { try { process.kill(-h.p.pid, sig); } catch { /* gone */ } };
  /** SIGTERM + a BOUNDED wait (#857: an unbounded `await exited` hung the CI group 20 min with no line saying why). A hang prints the log tail + the group's processes, SIGKILLs, and reads as `hung: true`. */
  const stopWait = async (h, label, ms = 60000) => {
    stopProc(h);
    const r = await Promise.race([h.exited, sleep(ms).then(() => 'HUNG')]);
    if (r !== 'HUNG') return { exit: r, hung: false };
    let ps = ''; try { ps = execFileSync('ps', ['-o', 'pid,ppid,stat,etimes,args', '-g', String(h.p.pid)], { encoding: 'utf8' }).slice(0, 1500); } catch { /* gone */ }
    let core = ''; try { core = `core_pattern=${fs.readFileSync('/proc/sys/kernel/core_pattern', 'utf8').trim()} wchan=${rd(`/proc/${h.p.pid}/wchan`)} state=${(rd(`/proc/${h.p.pid}/status`) ?? '').match(/State:\s*(.*)/)?.[1]}`; } catch { /* gone */ }
    HD(`${label}.stopHung`, { afterMs: ms, core, logTail: (rd(h.logf) ?? '').split('\n').slice(-25).join('\n'), ps });
    stopProc(h, 'SIGKILL'); await h.exited;
    return { exit: null, hung: true };
  };
  /** the daemon is the host once its pointer file names a socket that answers */
  const hostUp = (R, ms = 60000) => waitFor(async () => { const t = rd(pointerOf(R.rig.H)); return t && fs.existsSync(t.trim()) && (await probe(t.trim())) === 'live'; }, ms, 250);
  const probe = (target) => new Promise((resolve) => { const s = net.createConnection(target); const t = setTimeout(() => { s.destroy(); resolve('unknown'); }, 2000); s.once('connect', () => { clearTimeout(t); s.destroy(); resolve('live'); }); s.once('error', (e) => { clearTimeout(t); resolve(e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? 'dead' : 'unknown'); }); });

  /** One wake sample: OPS sends a row to w1; latency = the row's created_at → the fake API's first w1 request carrying the wake order after it (`orchestra bus check`/`lot pending`). */
  async function wakeSample(R, label, i, { waitMs = 60000 } = {}) {
    const before = seen.length;
    const r = await R.cli(R.spec.ops, ['bus', 'send', '--type', 'status', '--to', R.spec.workers[0].id, `hd ${label} sample ${i}`], { run: R.spec.ops });
    const busr = startBusReader(R.rig, REPO);
    const row = (await busr.q('SELECT created_at FROM messages WHERE body LIKE ? ORDER BY sequence DESC LIMIT 1', `%hd ${label} sample ${i}%`))?.[0];
    busr.close();
    const tSent = row ? Number(row.created_at) : Date.now();
    let hit = null;
    for (let k = 0; k * 100 < waitMs && !hit; k++) { await sleep(100); hit = seen.slice(before).find((q) => q.role === 'w1' && q.wake); }
    await sleep(4000);   // let the member check + ack so the next sample starts from a drained latch
    const ms = hit ? hit.t - tSent : null;
    HD(`wake.${label}.${i}`, { sendRc: r.code, sendErr: r.err.slice(0, 160), latencyMs: ms, cold: i === 0 });
    return ms;
  }
  async function done(R) { const left = (await teardown(R.rig, null)).length; await R.api.stop(); return left; }

  const results = [];
  const arm = async (name, fn) => {
    if (!ARMS.includes(name)) return;
    say(`\n== arm ${name} ==`);
    let verdict;
    try { verdict = await fn(); } catch (e) { verdict = { ok: false, error: String(e?.stack ?? e).slice(0, 600) }; }
    HD(`${name}.verdict`, verdict);
    say(`HD-ARM ${name} ${verdict.ok ? 'PASS' : 'FAIL'}`);
    results.push({ name, ok: !!verdict.ok });
  };

  // ═══ 1. wake — the daemon wakes a member with NO app running ═══
  await arm('wake', async () => {
    const R = await newRig('wake', 'daemon');
    const hd = startProc(R, 'hostd');
    const up = await hostUp(R);
    await sleep(2000);
    const apps = census(R.rig).filter((p) => kindOf(p) === 'app' && !/--type=/.test(p.cmd));
    const noApp = { appProcs: apps.map((p) => p.pid), onlyTheDaemon: apps.length === 1 && apps[0].pid === hd.p.pid, swayWindowsOfDaemon: swayWindowsOf(hd.p.pid), pageTargets: !!rd(path.join(R.rig.H, 'DevToolsActivePort')) };
    HD('wake.noApp', noApp);
    const who = await R.cli(R.spec.lead, ['workspace', 'whoami'], { run: R.spec.lead });
    HD('wake.cliWhoami', { rc: who.code, out: who.out.slice(0, 100), err: who.err.slice(0, 120) });
    const lat = []; for (let i = 0; i < SAMPLES; i++) lat.push(await wakeSample(R, 'wake', i));
    HD('wake.latency', { coldMs: lat[0], warmMedianMs: median(lat.slice(1)), allMs: lat, roleLine: logLines(R.rig, /hostd ready/).pop() ?? null });
    const st = await stopWait(hd, 'wake');
    const left = await done(R);
    return { ok: !!up && noApp.onlyTheDaemon && noApp.swayWindowsOfDaemon === 0 && who.code === 0 && lat.every((x) => x !== null) && left === 0 && !st.hung, up: !!up, survivors: left, stopHung: st.hung };
  });

  // ═══ 2. keeper — keepers survive a daemon stop; the next daemon serves them (same pid + start time) ═══
  async function keeperDrive(label, { killKeepers }) {
    const R = await newRig(label, 'daemon');
    let hd = startProc(R, 'hostd');
    await hostUp(R);
    const lat0 = await wakeSample(R, label, 0);
    const k0 = keepers(R.rig), c0 = claudes(R.rig);
    HD(`${label}.before`, { keepers: k0, claudes: c0, wakeMs: lat0 });
    const st1 = await stopWait(hd, `${label}.first`); const ex = st1.exit;
    await sleep(2500);
    HD(`${label}.afterDaemonStop`, { exit: ex, keepersAlive: k0.map((k) => `${k}:${alive(k)}`), lockLeft: fs.existsSync(lockOf(R.rig.H)), pointerLeft: fs.existsSync(pointerOf(R.rig.H)), socketLeft: fs.existsSync(sockPathOf(R.rig.H)) });
    if (killKeepers) { for (const id of [...k0, ...c0]) try { process.kill(Number(id.split('@')[0]), 'SIGKILL'); } catch { /* gone */ } await sleep(1500); HD(`${label}.keepersKilled`, { keepers: keepers(R.rig), claudes: claudes(R.rig) }); }
    // a row sent while NO host runs: durable; the next daemon delivers it
    const before = seen.length;
    const r = await R.cli(R.spec.ops, ['bus', 'send', '--type', 'status', '--to', R.spec.workers[0].id, `hd ${label} sent while no host`], { run: R.spec.ops });
    const tSent = Date.now();
    HD(`${label}.sendWithNoHost`, { rc: r.code, err: r.err.slice(0, 200) });
    hd = startProc(R, 'hostd');
    await hostUp(R);
    const hit = await waitFor(() => seen.slice(before).find((q) => q.role === 'w1' && q.wake), 90000, 100);
    await sleep(2000);
    const k2 = keepers(R.rig);
    const sameKeeper = JSON.stringify(k2) === JSON.stringify(k0) && k0.length > 0;
    HD(`${label}.afterNextDaemon`, { delivered: !!hit, latencyFromSendMs: hit ? hit.t - tSent : null, keepersBefore: k0, keepersAfter: k2, sameKeeper });
    const st2 = await stopWait(hd, `${label}.second`);
    const left = await done(R);
    return { sameKeeper, delivered: !!hit, k0: k0.length, left, stopHung: st1.hung || st2.hung };
  }
  await arm('keeper', async () => { const r = await keeperDrive('keeper', { killKeepers: false }); return { ok: r.sameKeeper && r.delivered && r.left === 0 && !r.stopHung, ...r }; });
  // must-FAIL: the keepers are killed between the two daemons — the SAME instrument must read `sameKeeper false` (the #139 identity arm was never red-armed)
  await arm('mf-keeper-respawn', async () => { const r = await keeperDrive('mfkeeper', { killKeepers: true }); return { ok: r.sameKeeper === false && r.delivered && !r.stopHung, readsRed: r.sameKeeper === false, ...r }; });

  // ═══ 3. secondhost — a second host exits; socket path, inode and pointer file unchanged ═══
  const secondHost = async (label, { second }) => {
    const R = await newRig(label, 'daemon');
    const hd = startProc(R, 'hostd');
    await hostUp(R);
    const snap = () => ({ pointer: rd(pointerOf(R.rig.H)), pointerIno: ino(pointerOf(R.rig.H)), sockIno: ino(sockPathOf(R.rig.H)), lock: rd(lockOf(R.rig.H)), sockLive: null });
    const before = snap();
    HD(`${label}.before`, before);
    const sec = startProc(R, 'second', { role: 'hostd', app: second ?? R.rig.appBin });
    const exit = await Promise.race([sec.exited, sleep(45000).then(() => 'STILL-RUNNING')]);
    const app = startProc(R, 'secondapp', { role: null });   // an APP launched beside the daemon: a client, never a second host
    const appExit = await Promise.race([app.exited, sleep(45000).then(() => 'STILL-RUNNING')]);
    await sleep(1500);
    const after = snap();
    const live = await probe(sockPathOf(R.rig.H));
    HD(`${label}.after`, { secondHostExit: exit, appExit, ...after, sockAnswers: live, roles: logLines(R.rig, /hostd:|a host is already running|no daemon/).slice(-4) });
    if (exit === 'STILL-RUNNING') stopProc(sec, 'SIGKILL'); if (appExit === 'STILL-RUNNING') stopProc(app, 'SIGKILL');
    const unchanged = JSON.stringify(before) === JSON.stringify(after);
    // #457: an app beside a live daemon is its CLIENT (attached, still running) — it must never be a second HOST: the lock record, socket inode and pointer are unchanged (`unchanged`). Only the 2nd DAEMON must exit.
    const exited = exit !== 'STILL-RUNNING';
    stopProc(hd, 'SIGKILL'); await hd.exited; await sleep(500);
    const left = await done(R);
    return { exited, unchanged, live, left, appStayedAsClient: appExit === 'STILL-RUNNING' };
  };
  await arm('secondhost', async () => { const r = await secondHost('second', {}); return { ok: r.exited && r.unchanged && r.live === 'live', ...r }; });
  let mutantDir = null;
  const mutant = (name) => { mutantDir = mutantDir ?? path.join(BASE, 'apps'); const out = path.join(mutantDir, `mut-${name}`); const m = makeMutantApp(path.dirname(APP), name, out); HD(`mutant.${name}`, { edits: m.edits.map((e) => `${e.label} ×${e.hits}`), baseSha: m.baseSha, copySha: m.copySha }); return m; };
  await arm('mf-secondhost-unguarded', async () => { const m = mutant('unguarded'); const r = await secondHost('mfsecond', { second: m.bin }); return { ok: !(r.exited && r.unchanged), readsRed: !(r.exited && r.unchanged), ...r }; });

  // ═══ 4. liveprobe — a live listener on the socket (no lock record) is never unlinked; a stale socket file is ═══
  const squatterSrc = (target) => `require('net').createServer((c) => c.end()).listen(${JSON.stringify(target)}, () => console.log('up')); setInterval(() => {}, 1e6)`;
  const liveProbe = async (label, { app }) => {
    const R = await newRig(label, 'daemon', { appBin: app ?? APP });
    const target = sockPathOf(R.rig.H);
    const squat = spawn(process.execPath, ['-e', squatterSrc(target)], { stdio: ['ignore', 'pipe', 'inherit'], env: { PATH: process.env.PATH } });
    await new Promise((r) => squat.stdout.once('data', () => r()));
    const ino0 = ino(target);
    const hd = startProc(R, 'hostd', { app: app ?? R.rig.appBin });
    const exit = await Promise.race([hd.exited, sleep(60000).then(() => 'STILL-RUNNING')]);
    const live = await probe(target);
    const liveStep = { hostdExit: exit, socketInoBefore: ino0, socketInoAfter: ino(target), squatterAnswers: live, lockWritten: fs.existsSync(lockOf(R.rig.H)), line: logLines(R.rig, /live listener/).pop() ?? null };
    HD(`${label}.liveListener`, liveStep);
    if (exit === 'STILL-RUNNING') { stopProc(hd, 'SIGKILL'); await hd.exited; }
    // stale: the squatter dies WITHOUT unlinking its socket file — the next daemon must unlink it (probe says ECONNREFUSED) and host
    squat.kill('SIGKILL'); await new Promise((r) => squat.once('exit', r)); await sleep(500);
    const staleFile = fs.existsSync(target);
    fs.rmSync(lockOf(R.rig.H), { force: true });
    const hd2 = startProc(R, 'hostd2', { app: app ?? R.rig.appBin });
    const up = await hostUp(R, 60000);
    HD(`${label}.staleSocket`, { staleFileLeft: staleFile, nextDaemonHosts: !!up, socketInoNow: ino(target) });
    const st = await stopWait(hd2, label);
    const left = await done(R);
    return { stopHung: st.hung, liveRefused: exit?.code === 3 && liveStep.socketInoAfter === ino0 && live === 'live', staleTakenOver: staleFile && !!up, left, liveStep };
  };
  await arm('liveprobe', async () => { const r = await liveProbe('liveprobe', {}); return { ok: r.liveRefused && r.staleTakenOver && r.left === 0 && !r.stopHung, ...r }; });
  await arm('mf-liveprobe-unguarded', async () => { const m = mutant('no-probe'); const r = await liveProbe('mflive', { app: m.bin }); const unlinked = r.liveStep.socketInoAfter !== r.liveStep.socketInoBefore; return { ok: !r.liveRefused && unlinked, readsRed: !r.liveRefused, squatterSocketUnlinked: unlinked, ...r }; /* red = the LIVE listener's socket file was replaced, not merely a different exit code */ });

  // ═══ 5. appnohost (#462) — the app role with no daemon and no autostart never hosts: it exits 1, takes no host lock, binds no socket; a member is NOT woken by it ═══
  const appNoHost = async (label, { app }) => {
    const R = await newRig(label, null, { appBin: app ?? APP });
    const ap = startProc(R, 'app', { role: null, app: app ?? R.rig.appBin, extra: { ORCHESTRA_NO_AUTOSTART: '1' } });
    const exit = await Promise.race([ap.exited, sleep(60000).then(() => 'STILL-RUNNING')]);
    let woke = null;
    if (exit !== 'STILL-RUNNING') woke = await wakeSample(R, label, 0, { waitMs: 20000 });
    HD(`${label}.result`, { exit, pointerWritten: fs.existsSync(pointerOf(R.rig.H)), lockWritten: fs.existsSync(lockOf(R.rig.H)), wokeMs: woke, line: logLines(R.rig, /no daemon/).pop() ?? null });
    if (exit === 'STILL-RUNNING') { stopProc(ap, 'SIGKILL'); await ap.exited; }
    const left = await done(R);
    return { exit, woke, pointer: fs.existsSync(pointerOf(R.rig.H)), lock: fs.existsSync(lockOf(R.rig.H)), left };
  };
  await arm('appnohost', async () => { const r = await appNoHost('appnohost', {}); return { ok: r.exit?.code === 1 && r.woke === null && !r.pointer && !r.lock, ...r }; });
  // must-FAIL: the SAME instrument (is a member woken?) must read `woken` when a daemon DOES run — the appnohost arm's "nobody woke" is only evidence if this reads otherwise
  await arm('mf-appnohost-ignored', async () => {
    const R = await newRig('mffh');
    const hd = startProc(R, 'hostd'); await hostUp(R);
    const woke = await wakeSample(R, 'mffh', 0);
    const st = await stopWait(hd, 'mffh'); const left = await done(R);
    return { ok: woke !== null && !st.hung, readsRed: woke !== null, wokeMs: woke, left, stopHung: st.hung };
  });

  const bad = results.filter((r) => !r.ok);
  say(`\nHOSTD-RIG ${bad.length ? 'FAIL' : 'PASS'} arms=${results.length} failed=[${bad.map((r) => r.name).join(',')}]`);
  process.exit(bad.length ? 1 : 0);
}
