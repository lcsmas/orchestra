// #843 — an agent's `orchestra browser` call with the DAEMON as host and the app attached as its client (criteria 1-3, 5 of the ticket), REAL path:
// the packaged app twice in one scratch ORCHESTRA_HOME — first as the windowless daemon (ORCHESTRA_ROLE=hostd, fleetHost=daemon), later as the app
// (attaches, #457) — and the REAL CLI bundle as two workspaces' agents. Page assertions read an independent oracle: the app's own remote-debugging port.
// Arms: no-app (« open Orchestra », no hang) → attached (own workspace's page: open / snapshot / click / screenshot) → detached (« open Orchestra » again).
// Must-FAIL: `--mutant daemon-serves-locally` patches the built bundle so the daemon serves the panel itself — `attached` must read RED, controls GREEN.
// Usage (via scripts/e2e-browser-daemon.sh): <app-dir> --live-home <real $HOME> [--mutant <name>] [--list]
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket as WS } from 'ws';
import { abLayout } from '../src/main/agent-browser-daemon.ts';
import { privateRuntimeDir } from './lib/rig-runtime.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const ARMS = ['no-app', 'attached', 'detached'];
const MUTANTS = {
  'daemon-serves-locally': { edit: [/panelsHere:(\w+)([,}])/, 'panelsHere:()=>!0$2'], arms: ['attached'], why: 'the daemon serves the /browser call itself (its panel host test is always true) instead of forwarding it to the attached app: no panel, no window' },
};
if (argv.includes('--list')) { console.log(`arms: ${ARMS.join(' ')}\nmutants: ${Object.keys(MUTANTS).join(' ')}`); process.exit(0); }
const APP_DIR = argv[0] && !argv[0].startsWith('--') ? fs.realpathSync(argv[0]) : null;
const LIVE_HOME = flag('--live-home', null);
const MUTANT = flag('--mutant', null);
const refuse = (m) => { console.log(`REFUSED: ${m}`); process.exit(3); };
if (!APP_DIR) refuse('no <app-dir>');
if (!LIVE_HOME) refuse('--live-home missing');
if (MUTANT && !MUTANTS[MUTANT]) refuse(`unknown mutant ${MUTANT}`);
const RIG_DIR = process.env.RIG_DIR, RIG_WAYLAND = process.env.RIG_WAYLAND;
if (!RIG_DIR || !RIG_WAYLAND) refuse('RIG_DIR / RIG_WAYLAND unset — run via scripts/e2e-browser-daemon.sh');
if (process.env.DISPLAY) refuse(`X11 DISPLAY=${process.env.DISPLAY} is set`);
if (process.env.WAYLAND_DISPLAY !== RIG_WAYLAND || RIG_WAYLAND === 'wayland-1') refuse(`WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY} != marker-verified ${RIG_WAYLAND}`);

const RIG_BASE = fs.realpathSync(path.dirname(RIG_DIR));
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const LIVE_DIRS = [...fs.readdirSync(LIVE_HOME).filter((n) => n === '.claude' || n.startsWith('.claude-')).map((n) => path.join(LIVE_HOME, n)), path.join(LIVE_HOME, '.orchestra'), path.join(LIVE_HOME, '.config')].map(real);
const mustBeScratch = (what, p) => { const r = real(p); if (LIVE_DIRS.some((l) => r === l || r.startsWith(l + path.sep) || l.startsWith(r + path.sep)) || !(r === RIG_BASE || r.startsWith(RIG_BASE + path.sep))) refuse(`${what}=${p} is not a rig scratch dir`); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
async function waitFor(fn, ms, what) { const t0 = Date.now(); let last; while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(200); } throw new Error(`timeout ${ms}ms waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`); }
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const sh = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opt });
const git = (cwd, args, home) => sh('git', ['-c', 'user.name=rig', '-c', 'user.email=rig@example.invalid', ...args], { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } });
const refOf = (snapshot, role, name) => { const m = new RegExp(`${role} "${name}\\s*"[^\\n]*\\[ref=(e\\d+)\\]`).exec(snapshot); return m ? `@${m[1]}` : null; };

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); ws.onmessage = (ev) => { const m = JSON.parse(ev.data); const p = m.id && this.pending.get(m.id); if (p) { this.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } }; }
  static async connect(url) { const ws = new WS(url); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); }); return new Cdp(ws); }
  send(method, params = {}) { const id = ++this.id; return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`CDP ${method} timed out`)), 20000); this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(`eval threw: ${r.exceptionDetails.text}`); return r.result.value; }
  close() { try { this.ws.close(); } catch {} }
}

const WS_NAMES = ['b843-one', 'b843-two'];
function seedWorld(dir) {
  const fakeHome = path.join(dir, 'home'), ohome = path.join(dir, 'oh'), cfg = path.join(dir, 'claude-config'), repoDir = path.join(dir, 'repo');
  for (const d of [fakeHome, ohome, cfg, repoDir]) fs.mkdirSync(d, { recursive: true });
  for (const [k, v] of Object.entries({ HOME: fakeHome, ORCHESTRA_HOME: ohome, CLAUDE_CONFIG_DIR: cfg, repo: repoDir })) mustBeScratch(k, v);
  git(repoDir, ['init', '-q', '-b', 'main'], fakeHome);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# b843 seed repo\n');
  git(repoDir, ['add', '.'], fakeHome); git(repoDir, ['commit', '-q', '-m', 'seed'], fakeHome);
  const account = { id: 'rig-b843', label: 'rig (scratch config dir)', configDir: cfg };
  const workspaces = WS_NAMES.map((name, i) => {
    const wt = path.join(dir, 'wt', name); fs.mkdirSync(path.dirname(wt), { recursive: true });
    git(repoDir, ['worktree', 'add', '-q', '-b', `e2e/${name}`, wt], fakeHome);
    return { id: `ws-${name}`, name, repoPath: repoDir, worktreePath: wt, branch: `e2e/${name}`, baseBranch: 'main', createdAt: Date.now() + i, status: 'idle', agent: 'claude', accountId: account.id, key: crypto.randomBytes(24).toString('hex') };
  });
  const sd = path.join(ohome, 'userData', 'orchestra'); fs.mkdirSync(sd, { recursive: true });
  // fleetHost=daemon: the daemon role runs only when the Settings value says so (#456)
  fs.writeFileSync(path.join(sd, 'store.json'), JSON.stringify({ fleetHost: 'daemon', repos: [{ path: repoDir, name: 'b843-repo', defaultBranch: 'main', accountId: account.id }], workspaces: workspaces.map(({ key, ...w }) => w), accounts: [account], selfTuneRuns: [] }, null, 2));
  fs.writeFileSync(path.join(ohome, 'session-keys.json'), JSON.stringify({ version: 1, sessions: Object.fromEntries(workspaces.map((w) => [w.id, { hash: sha256(w.key), issuedAt: Date.now() }])) }), { mode: 0o600 });
  const stubDir = path.join(dir, 'stub-bin'); fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(path.join(stubDir, 'claude'), '#!/bin/sh\necho B843-STUB-CLAUDE "$@"\nsleep 3600\n', { mode: 0o755 });
  return { fakeHome, ohome, cfg, workspaces, stubDir };
}
const procsOf = (home) => { const out = []; for (const p of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) { try { if (fs.readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').includes(`ORCHESTRA_HOME=${home}`)) { out.push(+p); continue; } } catch {} try { if (fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(home)) out.push(+p); } catch {} } return out.filter((p) => p !== process.pid); };

const results = [];
function clause(arm, name, ok, detail) { results.push({ arm, clause: name, ok: !!ok, detail }); console.log(`  ${ok ? 'PASS' : 'FAIL'}  [${arm}] ${name} — ${detail}`); }
const show = (r) => `rc=${r.code} ${r.ms}ms stdout=${JSON.stringify(r.stdout.trim().slice(0, 140))} stderr=${JSON.stringify(r.stderr.trim().slice(0, 240))}`;

// ── the mutant: patch the BUILT bundle in place, restore byte-exact (cmp) ───────────────────────────────────────────────────────
let restore = null;
const MARKER = path.join(APP_DIR ?? '/nonexistent', 'dist-electron', '.b843-mutant-active');
function applyMutant() {
  if (fs.existsSync(MARKER)) refuse(`${MARKER} exists — an earlier mutant run died without restoring the bundle: ${fs.readFileSync(MARKER, 'utf8').trim()}`);
  if (!MUTANT) return;
  const chunkName = /\.\/(index-[A-Za-z0-9_-]+\.js)/.exec(fs.readFileSync(path.join(APP_DIR, 'dist-electron/main.js'), 'utf8'))?.[1];
  if (!chunkName) refuse('cannot resolve the main-process chunk');
  const file = path.join(APP_DIR, 'dist-electron', chunkName);
  let src = fs.readFileSync(file, 'utf8');
  const [from, to] = MUTANTS[MUTANT].edit; // the string replace below uses the regex's capture groups
  const hits = (src.match(new RegExp(from.source, 'g')) ?? []).length;
  if (hits !== 1) refuse(`mutant ${MUTANT}: ${from} occurs ${hits}x (must be exactly 1) — the bundle changed, update the mutant`);
  const backup = path.join(RIG_DIR, `mutant-backup-${chunkName}`);
  fs.copyFileSync(file, backup); fs.writeFileSync(MARKER, `${backup} -> ${file}\n`);
  fs.writeFileSync(file, src.replace(from, to));
  console.log(`[mutant] ${MUTANT} applied: ${MUTANTS[MUTANT].why}`);
  restore = () => { fs.copyFileSync(backup, file); try { sh('cmp', [backup, file]); fs.rmSync(MARKER, { force: true }); console.log(`[mutant] ${MUTANT} restored byte-exact (cmp OK)`); } catch { console.log('[mutant] RESTORE NOT BYTE-EXACT — rebuild'); process.exitCode = 4; } };
}
process.on('exit', () => { try { restore?.(); } catch {} });
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

async function main() {
  applyMutant();
  const dir = path.join(RIG_DIR, 'world'); fs.mkdirSync(dir, { recursive: true });
  const world = seedWorld(dir);
  const [W1, W2] = world.workspaces;
  const fixture = spawn(process.execPath, [path.join(repoRoot, 'scripts/fixtures/browser-site/server.mjs'), '0'], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'inherit'] });
  const FIX = await new Promise((res, rej) => { let b = ''; fixture.stdout.on('data', (d) => { b += d; const m = /LISTENING (\d+)/.exec(b); if (m) res(`http://127.0.0.1:${m[1]}`); }); fixture.on('exit', () => rej(new Error('fixture exited'))); setTimeout(() => rej(new Error('fixture timeout')), 15000); });
  sh('swaymsg', ['output', 'HEADLESS-1', 'resolution', '1400x900']);
  const port = await freePort();
  const baseEnv = { PATH: `${world.stubDir}:/usr/local/bin:/usr/bin:/bin`, HOME: world.fakeHome, XDG_RUNTIME_DIR: privateRuntimeDir(), DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? '', XDG_CONFIG_HOME: path.join(world.fakeHome, '.config'), XDG_CACHE_HOME: path.join(world.fakeHome, '.cache'),
    WAYLAND_DISPLAY: RIG_WAYLAND, SWAYSOCK: process.env.SWAYSOCK, ELECTRON_OZONE_PLATFORM_HINT: 'wayland', ORCHESTRA_OZONE: 'wayland', ORCHESTRA_OZONE_RELAUNCHED: '1',
    ORCHESTRA_HOME: world.ohome, ORCHESTRA_SELF_TUNE_CMD: '/bin/true', CLAUDE_CONFIG_DIR: world.cfg, LANG: 'C.UTF-8', ORCHESTRA_CDP_RELEASE_GRACE_MS: '1500' };
  for (const k of ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'ORCHESTRA_HOME', 'CLAUDE_CONFIG_DIR']) mustBeScratch(`env.${k}`, baseEnv[k]);
  if ('DISPLAY' in baseEnv || baseEnv.WAYLAND_DISPLAY !== RIG_WAYLAND) refuse('child env would reach the human display');
  { const bus = baseEnv.DBUS_SESSION_BUS_ADDRESS, p = bus.startsWith('unix:path=') ? bus.slice(10) : ''; if (!p || !p.startsWith(RIG_DIR + path.sep) || fs.existsSync(p)) refuse(`child D-Bus address '${bus}' is not the rig's private nonexistent bus`); }
  const start = (tag, extra) => { const logf = path.join(dir, `${tag}.log`); const fd = fs.openSync(logf, 'w'); const p = spawn(path.join(APP_DIR, 'node_modules/electron/dist/electron'), [APP_DIR, '--ozone-platform=wayland'], { cwd: APP_DIR, env: { ...baseEnv, ...extra }, stdio: ['ignore', fd, fd], detached: true }); console.log(`[rig] ${tag} pid ${p.pid} log ${logf}`); return { p, logf }; };
  const stop = (h, sig = 'SIGTERM') => { try { process.kill(-h.p.pid, sig); } catch {} };
  const exited = (h) => h.p.exitCode !== null || h.p.signalCode !== null;
  const agentCli = (W, args, timeoutMs = 60000) => new Promise((resolve) => {
    const env = { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: world.fakeHome, ORCHESTRA_HOME: world.ohome, ORCHESTRA_WS_ID: W.id, ORCHESTRA_SESSION_KEY: W.key, ORCHESTRA_AGENT_TMPDIR: path.join(world.fakeHome, 'agent-tmp', W.name), LANG: 'C.UTF-8' };
    fs.mkdirSync(env.ORCHESTRA_AGENT_TMPDIR, { recursive: true });
    const t0 = Date.now(); const c = spawn(process.execPath, [path.join(APP_DIR, 'dist-electron/cli.js'), 'browser', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], cwd: world.fakeHome, detached: true });
    let stdout = '', stderr = ''; c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} }, timeoutMs);
    c.on('close', (code, sig) => { clearTimeout(timer); resolve({ code: code ?? (sig ? 137 : 0), stdout, stderr, ms: Date.now() - t0 }); });
  });
  const hostPointer = () => { try { const t = fs.readFileSync(path.join(world.ohome, 'sock'), 'utf8').trim(); return fs.existsSync(t) ? t : null; } catch { return null; } };
  let daemon = null, appH = null, ui = null;
  const targets = async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json());
  const oracle = async (urlPrefix, ms = 20000) => { const t = await waitFor(async () => (await targets()).find((x) => x.type === 'page' && x.url.startsWith(urlPrefix)) || null, ms, `a panel page at ${urlPrefix}`); return Cdp.connect(t.webSocketDebuggerUrl); };
  try {
    // ── the daemon: the ONLY host, no window ──
    daemon = start('daemon', { ORCHESTRA_ROLE: 'hostd' });
    await waitFor(() => hostPointer(), 90000, 'the daemon\'s hooks socket pointer');
    await sleep(1500);
    const dlog = fs.readFileSync(daemon.logf, 'utf8');
    clause('ctl', 'daemon-is-the-host', !exited(daemon) && !fs.existsSync(path.join(world.ohome, 'DevToolsActivePort')), `daemon pid ${daemon.p.pid} alive, hooks socket ${hostPointer()}, no debug port / no page target (windowless)`);
    void dlog;
    { // the attach socket answers a protocol-1 hello with the daemon's own hello (what the app's handshake checks)
      const tok = fs.readFileSync(path.join(world.ohome, 'hostd-attach.token'), 'utf8').trim();
      const first = await new Promise((res) => { const c = net.createConnection(path.join(world.ohome, 'hostd-attach.sock')); let b = ''; const t = setTimeout(() => { c.destroy(); res(`TIMEOUT ${b}`); }, 8000); c.on('data', (d) => { b += d; if (b.includes('\n')) { clearTimeout(t); c.destroy(); res(b.split('\n')[0]); } }); c.on('error', (e) => res(`ERR ${e.message}`)); c.write(`${JSON.stringify({ hello: { build: 'rig', protocol: 1 }, pid: process.pid, token: tok })}\n`); });
      clause('ctl', 'daemon-answers-a-hello', /"protocol":\d+/.test(first), `first line: ${first.slice(0, 300)}`);
    }

    // ── 1. no app attached: a clear refusal, not a hang ──
    {
      const A = 'no-app';
      const r = await agentCli(W1, ['open', `${FIX}/cli.html`], 40000);
      clause(A, 'refused-naming-open-orchestra', r.code !== 0 && /open Orchestra/.test(r.stderr), show(r));
      clause(A, 'fails-fast-not-a-hang', r.ms < 15000, `${r.ms} ms (the forward timeout is 30 s, the CLI's 45 s)`);
    }

    // ── 2. the app attaches: each agent drives ITS workspace's panel ──
    {
      const A = 'attached';
      appH = start('app', { ORCHESTRA_DEBUG_PORT: String(port) });
      const t0 = Date.now();
      let open1 = null;
      for (let i = 0; i < 45 && !(open1 && open1.code === 0); i++) { open1 = await agentCli(W1, ['open', `${FIX}/cli.html`], 60000); if (open1.code !== 0) await sleep(2000); }
      clause(A, 'cli-open-w1-through-the-daemon', open1?.code === 0, `${show(open1)} after ${Date.now() - t0} ms of attach`);
      const ui1 = open1?.code === 0 ? await oracle(`${FIX}/cli.html`).catch(() => null) : null;
      clause(A, 'ctl/oracle-sees-w1-page-in-the-app', !!ui1 && (await ui1.eval('document.title')) === 'CLI fixture', `app's own debug port: page title ${ui1 ? JSON.stringify(await ui1.eval('document.title')) : 'no page'}`);
      const open2 = await agentCli(W2, ['open', `${FIX}/parity.html`]);
      clause(A, 'cli-open-w2-through-the-daemon', open2.code === 0, show(open2));
      const ui2 = open2.code === 0 ? await oracle(`${FIX}/parity.html`).catch(() => null) : null;
      const s1 = await agentCli(W1, ['snapshot', '-i']);
      const s2 = await agentCli(W2, ['snapshot']);
      clause(A, 'snapshot-w1-is-its-own-page', s1.code === 0 && !!refOf(s1.stdout, 'button', 'Go') && !/Parity fixture/.test(s1.stdout), show(s1));
      clause(A, 'snapshot-w2-is-its-own-page', s2.code === 0 && /Parity fixture/.test(s2.stdout) && !/CLI fixture/.test(s2.stdout), show(s2));
      const go = refOf(s1.stdout, 'button', 'Go');
      const click = go ? await agentCli(W1, ['click', go]) : { code: 1, stdout: '', stderr: 'no ref', ms: 0 };
      const clicked = ui1 ? await ui1.eval(`document.getElementById('out').textContent`).catch(() => null) : null;
      clause(A, 'click-lands-on-w1-page', click.code === 0 && clicked === 'clicked', `${show(click)} oracle #out=${JSON.stringify(clicked)}`);
      const shot = path.join(world.fakeHome, 'agent-tmp', W1.name, 'daemon-shot.png');
      const sr = await agentCli(W1, ['screenshot', shot]);
      const size = fs.existsSync(shot) ? fs.statSync(shot).size : 0;
      clause(A, 'screenshot-of-w1-page', sr.code === 0 && size > 1000, `${show(sr)} file ${size} bytes`);
      clause(A, 'daemon-alive-and-host', !exited(daemon) && !!hostPointer(), `the debug port ${port} answers for the APP's pages only (daemon pid ${daemon.p.pid})`);
      ui1?.close(); ui2?.close();
    }

    // ── 3. the app goes away mid-session: back to « open Orchestra » ──
    {
      const A = 'detached';
      stop(appH); await sleep(4000);
      if (!exited(appH)) { stop(appH, 'SIGKILL'); await sleep(1000); }
      let r = null;
      for (let i = 0; i < 10; i++) { r = await agentCli(W1, ['snapshot', '-i'], 40000); if (r.code !== 0 && /open Orchestra/.test(r.stderr)) break; await sleep(1500); }
      clause(A, 'refused-naming-open-orchestra-after-the-app-quit', r.code !== 0 && /open Orchestra/.test(r.stderr), show(r));
      clause(A, 'daemon-survived-the-app', !exited(daemon) && !!hostPointer(), `daemon pid ${daemon.p.pid} still the host`);
    }
  } catch (e) {
    clause('rig', 'completed', false, `ABORTED: ${e.stack || e}`);
  } finally {
    ui?.close();
    for (const h of [appH, daemon]) if (h) stop(h);
    await sleep(2500);
    for (const h of [appH, daemon]) if (h) stop(h, 'SIGKILL');
    try { fixture.kill('SIGKILL'); } catch {}
    { const l = abLayout(world.ohome, process.env.XDG_RUNTIME_DIR);
      for (const p of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) { try { if (fs.readFileSync(`/proc/${p}/environ`, 'utf8').split('\0').includes(`AGENT_BROWSER_SOCKET_DIR=${l.socketDir}`)) process.kill(+p, 'SIGKILL'); } catch {} }
      if (/\/orch-ab-[0-9a-f]{8}$/.test(l.socketDir) && l.socketDir.startsWith(`${process.env.XDG_RUNTIME_DIR ?? '/nonexistent'}/`)) fs.rmSync(l.socketDir, { recursive: true, force: true }); }
    for (const p of procsOf(world.ohome)) { try { process.kill(p, 'SIGKILL'); } catch {} }
    let left = procsOf(world.ohome);
    for (let i = 0; i < 20 && left.length; i++) { await sleep(250); left = procsOf(world.ohome); }
    clause('ctl', 'teardown-no-survivors', left.length === 0, `processes still carrying ${world.ohome}: ${left.length ? left.join(',') : 'none'}`);
  }
}
await main();
const bad = results.filter((r) => !r.ok);
const ctlBad = bad.filter((r) => r.arm === 'ctl' || r.arm === 'rig');
if (MUTANT) {
  const armsRed = MUTANTS[MUTANT].arms.every((a) => results.some((r) => r.arm === a && !r.ok));
  console.log(`\nMUTANT ${MUTANT}: ${armsRed && ctlBad.length === 0 ? 'KILLED (its arms read RED, controls GREEN)' : `SURVIVED or controls red — arms red: ${armsRed}, controls red: ${ctlBad.map((r) => r.clause)}`}`);
  process.exit(armsRed && ctlBad.length === 0 ? 0 : 1);
}
console.log(`\nVERDICT: ${bad.length ? `FAIL (${bad.length} of ${results.length} clauses red)` : `ALL GREEN: ${results.length} clauses over ${ARMS.length} arms`}`);
process.exit(bad.length ? 1 : 0);
