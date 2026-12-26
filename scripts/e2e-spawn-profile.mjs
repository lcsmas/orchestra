// #1160 (ADR 0019, was #401) — every workspace browses on the profil principal however it is created, end to end on a BUILT Orchestra in the contained rig's own
// headless sway. The REAL claude CLI (structured session) runs against a LOCAL FAKE Anthropic API — zero tokens. The fixture site (#395:
// scripts/fixtures/browser-site) is the "website": /signin sets a random `sid` cookie, pages/spawn-profile.html shows it in the TITLE (`who:<sid>` | `who:anon`).
// The store is a PRE-UPDATE one: profiles "Staging admin" (the oldest) and "Prod"; ws-ops has no record, ws-bare is in navigation éphémère.
//   a0  ws-ops signs in through ITS panel (the principal); ws-bare's panel is signed out
//   a1  a workspace the HUMAN creates (the app window's own createWorkspace) → nothing recorded, signed in
//   a2  `orchestra workspace spawn` by an agent, without and with `--profile` (the principal: "carried"; another profile: warning) → signed in
//   a3  `spawn --detached`, and a spawn by the agent of an EPHEMERAL workspace → signed in
//   a4  a HOSTILE /spawn body cannot record anything on the new workspace nor touch ws-bare's choice; no CLI verb switches a profile
//   a5  the skill the app INSTALLED in a spawned worktree says the pane is signed in and comes first
// Usage: scripts/e2e-spawn-profile.sh <app-dir> [--arms a1,a2,…] [--out <dir>]   (build first: pnpm run build:bundles && pnpm run build:bus-abi)
import './lib/rig-supervise.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { startFakeApi } from './session-budget/fake-anthropic-api.mjs';
import { privateRuntimeDir } from './lib/rig-runtime.mjs';

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const refuse = (m) => { console.log(`REFUSED: ${m}`); process.exit(3); };
const APP_DIR = argv[0] && !argv[0].startsWith('--') ? fs.realpathSync(argv[0]) : refuse('no <app-dir>');
const LIVE_HOME = flag('--live-home', null) ?? refuse('--live-home missing');
const ARMS = new Set(flag('--arms', 'a0,a1,a2,a3,a4,a5').split(','));
const RIG_DIR = process.env.RIG_DIR, RIG_WAYLAND = process.env.RIG_WAYLAND;
if (!RIG_DIR || !RIG_WAYLAND) refuse('run via scripts/e2e-spawn-profile.sh (the contained rig)');
if (process.env.DISPLAY) refuse('X11 DISPLAY set — would reach the human screen');
if (process.env.WAYLAND_DISPLAY !== RIG_WAYLAND || RIG_WAYLAND === 'wayland-1') refuse(`WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY} is not the rig's`);
const OUT = flag('--out', path.join(RIG_DIR, 'shots'));

const RIG_BASE = fs.realpathSync(path.dirname(RIG_DIR));
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const LIVE = [...fs.readdirSync(LIVE_HOME).filter((n) => n === '.claude' || n.startsWith('.claude-')).map((n) => path.join(LIVE_HOME, n)), path.join(LIVE_HOME, '.orchestra'), path.join(LIVE_HOME, '.config')].map(real);
const mustBeScratch = (what, p) => {
  const r = real(p);
  if (LIVE.some((l) => r === l || r.startsWith(l + path.sep))) refuse(`${what}=${p} is a live dir`);
  if (!(r === RIG_BASE || r.startsWith(RIG_BASE + path.sep))) refuse(`${what}=${p} is outside the rig base`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const sh = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opt });
const gitIn = (cwd, args, home) => sh('git', ['-c', 'user.name=rig', '-c', 'user.email=rig@example.invalid', ...args], { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } });
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function waitFor(fn, ms, what) {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(250); }
  throw new Error(`timeout ${ms}ms waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}
const environOf = (pid) => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean);

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); ws.onmessage = (ev) => { const m = JSON.parse(ev.data); const p = m.id && this.pending.get(m.id); if (p) { this.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } }; }
  static async connect(url) { const ws = new WebSocket(url); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); }); return new Cdp(ws); }
  send(method, params = {}, ms = 20000) { const id = ++this.id; return new Promise((res, rej) => { const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`CDP ${method} timed out`)); }, ms); this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(`eval threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`); return r.result.value; }
  async click(x, y) { for (const [type, extra] of [['mouseMoved', {}], ['mousePressed', { button: 'left', clickCount: 1 }], ['mouseReleased', { button: 'left', clickCount: 1 }]]) { await this.send('Input.dispatchMouseEvent', { type, x, y, ...extra }); await sleep(60); } }
  close() { try { this.ws.close(); } catch {} }
}
const results = [], shots = [];
function clause(name, ok, detail) { results.push({ name, ok: !!ok }); console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`); }
function grim(name) { fs.mkdirSync(OUT, { recursive: true }); const f = path.join(OUT, name); sh('grim', ['-o', 'HEADLESS-1', f], { env: { PATH: process.env.PATH, WAYLAND_DISPLAY: RIG_WAYLAND, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } }); const b = fs.readFileSync(f); shots.push({ file: f, md5: md5(b) }); console.log(`  shot ${f} md5 ${md5(b)}`); return f; }

// ── live-config fingerprint (structure, not content — siblings rewrite contents all day) ──
function liveFingerprint() {
  const verdict = {};
  for (const d of LIVE.filter((l) => path.basename(l).startsWith('.claude'))) {
    const n = path.basename(d);
    for (const f of ['CLAUDE.md', 'settings.json', 'LESSONS.md']) { try { const st = fs.lstatSync(path.join(d, f)); verdict[`${n}/${f}`] = st.isSymbolicLink() ? `symlink -> ${fs.readlinkSync(path.join(d, f))}` : 'file'; } catch { verdict[`${n}/${f}`] = 'absent'; } }
    try { const sk = path.join(d, 'skills'); verdict[`${n}/skills`] = `${fs.lstatSync(sk).isSymbolicLink() ? 'symlink' : 'dir'}: ${fs.readdirSync(sk).sort().join(',')}`; } catch { verdict[`${n}/skills`] = 'absent'; }
  }
  return verdict;
}
const liveBefore = liveFingerprint();

// ── world ──
const P = { id: 'bp-0123456789ab', name: 'Staging admin', createdAt: 1 }, Q = { id: 'bp-fedcba987654', name: 'Prod', createdAt: 2 };
const EPH = 'ephemeral';
const KEY_OPS = crypto.randomBytes(16).toString('hex'), KEY_BARE = crypto.randomBytes(16).toString('hex');
const fakeApi = await startFakeApi({ markers: {}, reply: () => ({ text: 'ok' }) });
const world = (() => {
  const d = path.join(RIG_DIR, 'world');
  const fakeHome = path.join(d, 'home'), ohome = path.join(d, 'oh'), cfg = path.join(d, 'cfg'), repo = path.join(d, 'repo-prof');
  for (const x of [fakeHome, ohome, cfg, repo]) { fs.mkdirSync(x, { recursive: true }); mustBeScratch('seed', x); }
  gitIn(repo, ['init', '-q', '-b', 'main'], fakeHome); fs.writeFileSync(path.join(repo, 'README.md'), '#\n'); gitIn(repo, ['add', '.'], fakeHome); gitIn(repo, ['commit', '-q', '-m', 'seed'], fakeHome);
  const wtOps = path.join(d, 'wt-ops'), wtBare = path.join(d, 'wt-bare');
  gitIn(repo, ['worktree', 'add', '-q', '-b', 'ops-rig-parent', wtOps], fakeHome);
  gitIn(repo, ['worktree', 'add', '-q', '-b', 'ops-rig-bare', wtBare], fakeHome);
  const fakeEnv = { ANTHROPIC_API_KEY: '${ANTHROPIC_API_KEY}', ANTHROPIC_BASE_URL: '${ANTHROPIC_BASE_URL}' };
  const accounts = [{ id: 'acc-rig', label: 'rig', configDir: cfg, env: fakeEnv }];
  const base = { baseBranch: 'main', createdAt: Date.now(), agent: 'claude', status: 'idle', accountId: 'acc-rig', ownsRun: true, branchManuallySet: true, repoPath: repo };
  const workspaces = [
    { ...base, id: 'ws-ops', name: `${path.basename(repo)} · ops-rig-parent`, worktreePath: wtOps, branch: 'ops-rig-parent' },
    { ...base, id: 'ws-bare', name: `${path.basename(repo)} · ops-rig-bare`, worktreePath: wtBare, branch: 'ops-rig-bare', browserProfileId: EPH },
  ];
  return { d, fakeHome, ohome, cfg, repo, accounts, workspaces, repos: [{ path: repo, name: 'rig-repo', defaultBranch: 'main', accountId: 'acc-rig' }] };
})();
const storeDir = path.join(world.ohome, 'userData', 'orchestra'); fs.mkdirSync(storeDir, { recursive: true });
const readStore = () => JSON.parse(fs.readFileSync(path.join(storeDir, 'store.json'), 'utf8'));
fs.writeFileSync(path.join(storeDir, 'store.json'), JSON.stringify({ repos: world.repos, workspaces: world.workspaces, accounts: world.accounts, browserProfiles: [P, Q] }, null, 2));
// the host's registry file (hashes only) — what a fresh session start would have registered for each seeded workspace
fs.writeFileSync(path.join(world.ohome, 'session-keys.json'), JSON.stringify({ version: 1, sessions: { 'ws-ops': { hash: sha256(KEY_OPS), issuedAt: Date.now() }, 'ws-bare': { hash: sha256(KEY_BARE), issuedAt: Date.now() } } }), { mode: 0o600 });
const stubDir = path.join(world.d, 'bin'); fs.mkdirSync(stubDir, { recursive: true });
fs.symlinkSync(fs.realpathSync(path.join(LIVE_HOME, '.local/bin/claude')), path.join(stubDir, 'claude'));
const cdpPort = await freePort();
// incident Q2 (ledger #405): the app runs in the contained rig's PRIVATE runtime world — privateRuntimeDir() REFUSES anything but `<rig dir>/xdg` (never the human's runtime dir); the session bus is the rig's pinned, nonexistent one
const XDG = privateRuntimeDir();
if (!process.env.DBUS_SESSION_BUS_ADDRESS || !process.env.DBUS_SESSION_BUS_ADDRESS.startsWith(`unix:path=${RIG_DIR}/`)) refuse(`DBUS_SESSION_BUS_ADDRESS=${process.env.DBUS_SESSION_BUS_ADDRESS} is not the rig's pinned nonexistent bus`);
const env = { PATH: `${stubDir}:/usr/local/bin:/usr/bin:/bin`, HOME: world.fakeHome, XDG_RUNTIME_DIR: XDG, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, XDG_CONFIG_HOME: path.join(world.fakeHome, '.config'), XDG_CACHE_HOME: path.join(world.fakeHome, '.cache'),
  WAYLAND_DISPLAY: RIG_WAYLAND, SWAYSOCK: process.env.SWAYSOCK, XDG_SESSION_TYPE: 'wayland', ORCHESTRA_OZONE: 'wayland', ORCHESTRA_OZONE_RELAUNCHED: '1',
  ORCHESTRA_HOME: world.ohome, ORCHESTRA_DEBUG_PORT: String(cdpPort), ORCHESTRA_SELF_TUNE_CMD: '/bin/true', CLAUDE_CONFIG_DIR: world.cfg, LANG: 'C.UTF-8',
  ANTHROPIC_BASE_URL: fakeApi.url, ANTHROPIC_API_KEY: 'sk-ant-fake-rig-key', HTTPS_PROXY: fakeApi.proxyUrl, HTTP_PROXY: fakeApi.proxyUrl, NO_PROXY: '127.0.0.1,localhost' };
for (const k of ['HOME', 'ORCHESTRA_HOME', 'CLAUDE_CONFIG_DIR']) mustBeScratch(`env.${k}`, env[k]);
sh('swaymsg', ['output', 'HEADLESS-1', 'resolution', '1400x900']); sh('swaymsg', ['default_border', 'none']);

// the fixture site, from THE TREE UNDER TEST
const fx = spawn(process.execPath, [path.join(APP_DIR, 'scripts/fixtures/browser-site/server.mjs'), '0'], { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'inherit'] });
const FX = await new Promise((res, rej) => { let buf = ''; fx.stdout.on('data', (c) => { buf += c; const m = /LISTENING (\d+)/.exec(buf); if (m) res(`http://127.0.0.1:${m[1]}`); }); setTimeout(() => rej(new Error('fixture site did not start')), 10000); });

const logFile = path.join(world.d, 'app.log'); const fd = fs.openSync(logFile, 'w');
const app = spawn(path.join(APP_DIR, 'node_modules/electron/dist/electron'), [APP_DIR, '--ozone-platform=wayland'], { cwd: APP_DIR, env, stdio: ['ignore', fd, fd], detached: true });
console.log(`app pid ${app.pid}, cdp ${cdpPort}, fixture ${FX}, log ${logFile}`);

const CLI = path.join(APP_DIR, 'dist-electron', 'cli.js');
let cdp, exitCode = 1;
/** Run the BUILT cli.js as `wsId` (+ its session key) against the rig's app socket. */
function orch(args, wsId, key) {
  const sock = fs.readFileSync(path.join(world.ohome, 'sock'), 'utf8').trim();
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 90000, env: { PATH: process.env.PATH, HOME: world.fakeHome, ORCHESTRA_HOME: world.ohome, ORCHESTRA_SOCK: sock, ...(wsId ? { ORCHESTRA_WS_ID: wsId } : {}), ...(key ? { ORCHESTRA_SESSION_KEY: key } : {}) } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
function postHooks(route, body) {
  const socketPath = fs.readFileSync(path.join(world.ohome, 'sock'), 'utf8').trim();
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const r = http.request({ socketPath, path: route, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve(JSON.parse(b))); });
    r.on('error', reject); r.end(payload);
  });
}
const wsRec = async (id) => cdp.eval(`window.orchestra.listWorkspaces().then((l) => { const w = l.find((x) => x.id === ${JSON.stringify(id)}); return w ? { id: w.id, branch: w.branch, worktreePath: w.worktreePath, parentId: w.parentId ?? null, browserProfileId: w.browserProfileId ?? null } : null; })`);
const spawnedId = (r) => /^Spawned (\S+) on branch (\S+)$/m.exec(r.stdout)?.[1];

/** Select the workspace's row, make sure its browser pane is open, navigate its panel through the app's own IPC, return the page TITLE (who:<sid>|who:anon). */
async function panelWho(wsId, branch, tag) {
  const rowPos = await waitFor(() => cdp.eval(`(() => { const e = [...document.querySelectorAll('.ws-name')].find((x) => x.textContent.includes(${JSON.stringify(branch)})); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`), 30000, `the sidebar row ${branch}`);
  await cdp.click(rowPos.x, rowPos.y);
  await waitFor(() => cdp.eval(`!!document.querySelector('[aria-label="Show browser pane"], [aria-label="Hide browser pane"]')`), 30000, 'the browser pane toggle');
  if (!(await cdp.eval(`!!document.querySelector('.browser-url-input')`))) {
    const tb = await cdp.eval(`(() => { const b = document.querySelector('[aria-label="Show browser pane"]').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    await cdp.click(tb.x, tb.y);
    await waitFor(() => cdp.eval(`!!document.querySelector('.browser-url-input')`), 20000, 'the browser pane');
  }
  await sleep(500);
  const url = `${FX}/spawn-profile.html?w=${tag}`;
  await cdp.eval(`window.orchestra.browserNavigate(${JSON.stringify(wsId)}, ${JSON.stringify(url)})`);
  const st = await waitFor(async () => { const s = await cdp.eval(`window.orchestra.browserState(${JSON.stringify(wsId)})`); return s.url === url && !s.loading && /^who:/.test(s.title) ? s : null; }, 30000, `${branch}'s panel at ${url}`);
  await sleep(700);
  return { who: st.title.slice(4), state: st };
}

try {
  const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((x) => x.type === 'page' && x.url.includes('dist/index.html')) || null, 60000, 'app page target');
  clause('ctl/app-identity-path', target.url.includes(APP_DIR) && !target.url.includes('app.asar'), `target url ${target.url}`);
  cdp = await Cdp.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await waitFor(() => cdp.eval(`document.querySelectorAll('.ws-name').length >= 2`), 60000, 'the sidebar rows');
  const bundle = (await cdp.eval(`[...document.querySelectorAll('script[src]')].map((s) => s.src)`)).find((s) => /assets\/index-.*\.js/.test(s));
  const frameId = (await cdp.send('Page.getResourceTree')).frameTree.frame.id;
  const rc = await cdp.send('Page.getResourceContent', { frameId, url: bundle });
  const served = Buffer.from(rc.content, rc.base64Encoded ? 'base64' : 'utf8');
  const onDisk = path.join(APP_DIR, 'dist', bundle.split('/dist/')[1]);
  clause('ctl/app-identity-bundle', md5(served) === md5(fs.readFileSync(onDisk)), `served ${path.basename(bundle)} md5 ${md5(served)} == ${onDisk}`);
  clause('ctl/cli-bundle-has-the-flag', /["']--profile["']/.test(fs.readFileSync(CLI, 'utf8')), `${CLI} parses --profile`);
  // What the DRIVER handed the app — Chromium rewrites the main process's environ once DBUS_SESSION_BUS_ADDRESS is set, so /proc/<pid>/environ goes blind (#400 measured the same).
  clause('ctl/scratch-env', env.ORCHESTRA_HOME === world.ohome && env.CLAUDE_CONFIG_DIR === world.cfg && env.HOME === world.fakeHome && !('DISPLAY' in env) && env.WAYLAND_DISPLAY === RIG_WAYLAND, `handed env: ORCHESTRA_HOME=${env.ORCHESTRA_HOME} CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR} WAYLAND_DISPLAY=${env.WAYLAND_DISPLAY} DISPLAY=${'DISPLAY' in env ? env.DISPLAY : '<unset>'}`);
  clause('ctl/private-runtime-world', env.XDG_RUNTIME_DIR === XDG && XDG === `${RIG_DIR}/xdg` && env.DBUS_SESSION_BUS_ADDRESS.startsWith(`unix:path=${RIG_DIR}/`) && !fs.existsSync(env.DBUS_SESSION_BUS_ADDRESS.replace('unix:path=', '')), `handed env: XDG_RUNTIME_DIR=${env.XDG_RUNTIME_DIR} DBUS_SESSION_BUS_ADDRESS=${env.DBUS_SESSION_BUS_ADDRESS} (the socket path does not exist)`);
  clause('ctl/app-in-my-sway', new RegExp(`"pid":\\s*${app.pid}\\b`).test(sh('swaymsg', ['-t', 'get_tree'])), `app pid ${app.pid} present in my sway's get_tree`);
  const st0 = readStore();
  clause('ctl/account-pin', st0.accounts[0].id === st0.workspaces[0].accountId && !LIVE.some((l) => real(st0.accounts[0].configDir).startsWith(l)), `accountId ${st0.workspaces[0].accountId} == account.id ${st0.accounts[0].id}; configDir ${st0.accounts[0].configDir} (scratch)`);
  const opsRec0 = await wsRec('ws-ops');
  const profiles0 = readStore().browserProfiles;
  clause('ctl/seed', opsRec0.browserProfileId === null && profiles0.find((x) => x.id === P.id)?.name === 'Principal' && profiles0.find((x) => x.id === Q.id)?.name === 'Prod', `ws-ops record ${JSON.stringify(opsRec0)}; profiles ${JSON.stringify(profiles0)}`);
  const bareBefore = JSON.stringify(await wsRec('ws-bare'));

  // ── a0: sign in once, in one workspace ──
  let sidOps = null;
  {
    const parent0 = await panelWho('ws-ops', 'ops-rig-parent', 'ops-before');
    clause('a0/starts-signed-out', parent0.who === 'anon', `ws-ops panel title who:${parent0.who} (nothing signed in yet)`);
    const signin = `${FX}/signin`;
    await cdp.eval(`window.orchestra.browserNavigate('ws-ops', ${JSON.stringify(signin)})`);
    await waitFor(async () => { const s = await cdp.eval(`window.orchestra.browserState('ws-ops')`); return s.url === signin && !s.loading ? s : null; }, 20000, '/signin loaded');
    const parent1 = await panelWho('ws-ops', 'ops-rig-parent', 'ops-after');
    sidOps = parent1.who;
    clause('a0/signed-in-instrument-says-yes', /^[0-9a-f]{16}$/.test(sidOps) && parent1.state.profileId === P.id, `ws-ops panel who:${sidOps} on profileId ${parent1.state.profileId}`);
    const bare = await panelWho('ws-bare', 'ops-rig-bare', 'bare-eph');
    clause('a0/ephemeral-workspace-is-signed-out', bare.who === 'anon' && !bare.state.profileId, `ws-bare (navigation éphémère) panel who:${bare.who}`);
    grim('01-parent-signed-in.png');
  }

  /** The new workspace records nothing and its panel is signed in as ws-ops. */
  const signedIn = async (id, branch, tag) => {
    const rec = await wsRec(id);
    const onDisk = readStore().workspaces.find((w) => w.id === id);
    const w = await panelWho(id, branch, tag);
    return { ok: !!rec && rec.browserProfileId === null && !('browserProfileId' in onDisk) && w.who === sidOps && w.state.profileId === P.id, rec, detail: `record ${JSON.stringify(rec)}; panel who:${w.who} (parent sid ${sidOps}); panel profileId ${w.state.profileId ?? '(none)'}` };
  };
  const kids = {};
  const task = ['--task', 'reply ok and stop.'];
  // ── a1: the human creates a workspace ──
  if (ARMS.has('a1')) {
    const made = await cdp.eval(`window.orchestra.createWorkspace({ repoPath: ${JSON.stringify(world.repo)} })`);
    kids.human = made.id;
    const r = await signedIn(made.id, made.branch, 'human');
    clause('a1/a-workspace-the-human-creates-is-signed-in', r.ok && r.rec.parentId === null, r.detail);
    grim('02-human-created.png');
  }
  // ── a2: an agent spawns ──
  if (ARMS.has('a2')) {
    const r = orch(['workspace', 'spawn', '--name', 'impl-prof-plain', ...task], 'ws-ops', KEY_OPS);
    kids.plain = spawnedId(r);
    const w = await signedIn(kids.plain, 'impl-prof-plain', 'plain');
    clause('a2/a-worker-an-agent-spawns-is-signed-in', r.code === 0 && r.stderr === '' && w.ok && w.rec.parentId === 'ws-ops', `rc ${r.code}; ${w.detail}`);
    const h = orch(['workspace', 'spawn', '--name', 'impl-prof-honoured', ...task, '--profile', 'Principal'], 'ws-ops', KEY_OPS);
    kids.honoured = spawnedId(h);
    const hw = await signedIn(kids.honoured, 'impl-prof-honoured', 'honoured');
    clause('a2/profile-principal-is-answered-carried', h.code === 0 && h.stderr === '' && h.stdout.includes('Profile “Principal”: every workspace carries it') && hw.ok, `stdout «${h.stdout.trim()}»; ${hw.detail}`);
    const x = orch(['workspace', 'spawn', '--name', 'impl-prof-refused', ...task, '--profile', Q.name], 'ws-ops', KEY_OPS);
    kids.refused = spawnedId(x);
    const xw = await signedIn(kids.refused, 'impl-prof-refused', 'refused');
    clause('a2/another-profile-is-not-applied-and-the-worker-is-still-signed-in', x.code === 0 && /^warning: --profile not applied: only the profil principal can be carried/.test(x.stderr) && xw.ok, `stderr «${x.stderr.trim()}»; ${xw.detail}`);
    grim('03-workers.png');
  }
  // ── a3: detached, and spawned by an ephemeral workspace's agent ──
  if (ARMS.has('a3')) {
    const det = orch(['workspace', 'spawn', '--detached', '--name', 'impl-prof-detached', ...task], 'ws-ops', KEY_OPS);
    kids.detached = spawnedId(det);
    const d = await signedIn(kids.detached, 'impl-prof-detached', 'detached');
    clause('a3/a-detached-spawn-is-signed-in', det.code === 0 && d.ok && d.rec.parentId === null, `rc ${det.code}; ${d.detail}`);
    const eph = orch(['workspace', 'spawn', '--name', 'impl-prof-bare', ...task], 'ws-bare', KEY_BARE);
    kids.bare = spawnedId(eph);
    const e = await signedIn(kids.bare, 'impl-prof-bare', 'bare-child');
    clause('a3/a-child-of-an-ephemeral-workspace-is-signed-in', eph.code === 0 && e.ok && e.rec.parentId === 'ws-bare', e.detail);
  }
  // ── a4: nothing a caller sends records a choice ──
  if (ARMS.has('a4')) {
    const hostile = await postHooks('/spawn', { task: 'reply ok and stop.', name: 'impl-prof-hostile', from: 'ws-ops', profile: Q.id, id: 'ws-bare', workspaceId: 'ws-bare', target: 'ws-bare', holds: Q.id, browserProfileId: EPH });
    kids.hostile = hostile.id;
    const hRec = hostile.id ? await wsRec(hostile.id) : null;
    const onDisk = readStore().workspaces;
    clause('a4/a-hostile-body-records-nothing-on-the-new-workspace', hostile.ok === true && hostile.id !== 'ws-bare' && hostile.profile?.applied === false && hRec?.browserProfileId === null, `reply ${JSON.stringify(hostile).slice(0, 220)}; new record ${JSON.stringify(hRec)}`);
    const bareAfter = JSON.stringify(await wsRec('ws-bare'));
    clause('a4/the-humans-ephemeral-choice-is-untouched', bareAfter === bareBefore && onDisk.find((w) => w.id === 'ws-bare').browserProfileId === EPH, `ws-bare before ${bareBefore} / after ${bareAfter}`);
    const verbs = ['attach-profile', 'profile', 'browser-profile'].map((v) => orch([v, 'ws-bare', P.id], 'ws-ops', KEY_OPS));
    // `profile` is a noun since #1187 (`profile attach`): a guessed spelling is refused as an unknown command OR verb, never run
    clause('a4/guessed-cli-verbs-do-not-exist', verbs.every((v) => v.code !== 0 && /unknown (command|verb)/.test(v.stderr)), verbs.map((v) => `rc ${v.code} «${v.stderr.trim().split('\n')[0].slice(0, 70)}»`).join(' | '));
  }
  // ── a5: the skill the app installed ──
  if (ARMS.has('a5')) {
    const r = orch(['workspace', 'spawn', '--name', 'impl-prof-skill', ...task], 'ws-ops', KEY_OPS);
    const rec = await wsRec(spawnedId(r));
    const file = path.join(rec.worktreePath, '.claude', 'skills', 'orchestra-browser', 'SKILL.md');
    const text = await waitFor(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null), 30000, 'the installed browser skill');
    clause('a5/the-installed-skill-says-signed-in-and-first', /description:[^\n]*already signed in: use it FIRST/.test(text) && text.includes('**Use this pane first, before any other browser.**') && !/starts signed out/i.test(text), `${file} (${text.length} bytes): ${JSON.stringify(/description:[^\n]*/.exec(text)?.[0].slice(0, 160))}`);
  }

  // ── no live contact ──
  const liveAfter = liveFingerprint();
  const diffKeys = Object.keys({ ...liveBefore, ...liveAfter }).filter((k) => liveBefore[k] !== liveAfter[k]);
  clause('ctl/live-config-untouched', diffKeys.length === 0, `${Object.keys(liveBefore).length} structural entries of each ~/.claude* ${diffKeys.length ? `CHANGED: ${diffKeys.join(', ')}` : 'identical before/after'}`);
  const dupes = shots.map((s) => s.md5).filter((m, i, a) => a.indexOf(m) !== i);
  clause('ctl/screenshots-distinct', dupes.length === 0, shots.map((s) => `${path.basename(s.file)}=${s.md5}`).join('  '));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} clauses PASS${failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(', ')}` : ''}`);
  exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.log(`DRIVE ERROR: ${e.stack ?? e}`);
  try { if (cdp) grim('99-error-state.png'); } catch { /* */ }
} finally {
  try { cdp?.close(); } catch { /* */ }
  try { fx.kill('SIGTERM'); } catch { /* */ }
  // kill by resolved identity: every process whose environ names THIS rig's ORCHESTRA_HOME (app, keepers, claude CLIs)
  const mine = [];
  for (const p of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
    if (+p === process.pid) continue;
    try { if (environOf(p).includes(`ORCHESTRA_HOME=${world.ohome}`)) { mine.push(+p); continue; } } catch { /* */ }
    // Electron helpers re-exec with a clean environ: identify them by this world's --user-data-dir instead
    try { if (fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(`--user-data-dir=${path.join(world.ohome, 'userData')}`)) mine.push(+p); } catch { /* */ }
  }
  for (const p of mine) { try { process.kill(p, 'SIGTERM'); } catch { /* */ } }
  await sleep(1500);
  for (const p of mine) { try { process.kill(p, 'SIGKILL'); } catch { /* */ } }
  const left = mine.filter((p) => { try { process.kill(p, 0); return true; } catch { return false; } });
  console.log(`teardown: killed ${mine.length} rig process(es) by identity, ${left.length} left; fake API requests seen ${fakeApi.requests.length}`);
  try { await fakeApi.close?.(); } catch { /* */ }
  fs.writeFileSync(path.join(world.d, 'result.json'), JSON.stringify({ results, shots }, null, 2));
}
process.exit(exitCode);
