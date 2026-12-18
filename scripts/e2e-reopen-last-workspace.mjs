#!/usr/bin/env node
// Drive the BUILT app twice over the SAME scratch home: boot 1 opens the first row, a trusted click opens another workspace,
// the app quits; boot 2 must reopen on the clicked one. State assertions (the sidebar's `.ws-item.active`, localStorage) AND screenshots.
// Run through scripts/e2e-reopen-last-workspace.sh (own sway, env allowlist, scratch account dir).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { privateRuntimeDir } from './lib/rig-runtime.mjs';

const APP_DIR = process.argv[2];
const RIG = { wayland: process.env.RIG_WAYLAND ?? '', base: process.env.ORCHESTRA_HOME ?? '' };
for (const k of ['RIG_WAYLAND', 'ORCHESTRA_HOME', 'RIG_DIR']) if (!process.env[k]) { console.log(`REFUSED: ${k} unset — run through scripts/e2e-reopen-last-workspace.sh`); process.exit(3); }
if (process.env.DISPLAY || RIG.wayland === 'wayland-1') { console.log('REFUSED: would reach the human\'s display'); process.exit(3); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail !== undefined ? ` — ${detail}` : ''}`); };
async function waitFor(what, fn, ms = 20000, step = 150) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout ${ms}ms: ${what}`); await sleep(step); } }

class Cdp {
  static async connect(url) { const ws = new WebSocket(url); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('cdp ws error')); }); return new Cdp(ws); }
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); ws.onmessage = (m) => { const msg = JSON.parse(m.data); const p = msg.id && this.pending.get(msg.id); if (p) { this.pending.delete(msg.id); msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result); } }; }
  send(method, params = {}, ms = 15000) { const id = ++this.id; return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(`cdp timeout ${method}`)), ms); this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expression) { const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(`eval: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`); return r.result.value; }
}

// ── seed: real git repo + registered worktrees, scratch pinned account ──────────────────────────────────
const home = path.join(RIG.base, `reopen-${Date.now().toString(36)}`);
const fakeHome = path.join(home, 'home');
const repoDir = path.join(home, 'repo');
fs.mkdirSync(fakeHome, { recursive: true }); fs.mkdirSync(repoDir, { recursive: true });
const gitEnv = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: fakeHome, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.invalid', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd, args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' });
git(repoDir, ['init', '-q', '-b', 'main']); fs.writeFileSync(path.join(repoDir, 'README.md'), '# reopen seed\n'); git(repoDir, ['add', '.']); git(repoDir, ['commit', '-q', '-m', 'seed']);
const configDir = path.join(home, 'claude-config'); fs.mkdirSync(configDir, { recursive: true });
const live = [process.env.CLAUDE_CONFIG_DIR, path.join(os.userInfo().homedir, '.claude')].filter(Boolean).filter((p) => fs.existsSync(p)).map((p) => fs.realpathSync.native(p));
if (live.some((l) => fs.realpathSync.native(configDir) === l || fs.realpathSync.native(configDir).startsWith(l + path.sep))) { console.log('REFUSED: scratch config dir overlaps a live one'); process.exit(3); }
const account = { id: 'rig-reopen', label: 'rig (scratch config dir)', configDir };
let n = 0;
const mk = (tag) => {
  const wt = path.join(home, 'wt', tag);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repoDir, ['worktree', 'add', '-q', '-b', `e2e/${tag}`, wt]);
  return { id: `ws-${tag}`, name: tag, repoPath: repoDir, worktreePath: wt, branch: `e2e/${tag}`, baseBranch: 'main', createdAt: Date.now() + n++, status: 'idle', agent: 'claude', accountId: account.id };
};
const A = mk('reo-a'), B = mk('reo-b'), C = mk('reo-c');
const storeDir = path.join(home, 'userData', 'orchestra'); fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(path.join(storeDir, 'store.json'), JSON.stringify({ repos: [{ path: repoDir, name: 'reo-repo', defaultBranch: 'main', accountId: account.id }], workspaces: [A, B, C], accounts: [account], selfTuneRuns: [] }, null, 2));

const electron = path.join(APP_DIR, 'node_modules/electron/dist/electron');
const builtVersion = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version;
const shots = [];
let child = null, exited = true;
const sweep = () => { for (const d of fs.readdirSync('/proc')) { if (!/^\d+$/.test(d) || Number(d) === process.pid) continue; try { const e = fs.readFileSync(`/proc/${d}/environ`, 'latin1'); if (e.includes(`ORCHESTRA_HOME=${home}\0`)) process.kill(Number(d), 'SIGKILL'); } catch { /* */ } } };
async function quit() {
  if (!child) return;
  try { child.kill('SIGTERM'); } catch { /* */ }
  await waitFor('electron exit', () => exited, 8000, 200).catch(() => { try { child.kill('SIGKILL'); } catch { /* */ } });
  child = null;
}
async function finish(code) {
  await quit(); sweep();
  const bad = results.filter((r) => !r.ok).length;
  console.log(`\nRESULT: ${results.length - bad}/${results.length} clauses PASS; screenshots: ${shots.map((s) => `${s.file}=${s.md5}`).join(' ')}; distinct md5: ${new Set(shots.map((s) => s.md5)).size}/${shots.length}`);
  process.exit(code ?? (bad ? 1 : 0));
}
process.on('uncaughtException', async (e) => { console.log('FAIL rig error —', e.stack); await finish(1); });

async function boot(tag) {
  const port = await new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const env = {
    PATH: '/usr/local/bin:/usr/bin:/bin', HOME: fakeHome, XDG_RUNTIME_DIR: privateRuntimeDir(), XDG_CONFIG_HOME: path.join(fakeHome, '.config'), XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
    WAYLAND_DISPLAY: RIG.wayland, SWAYSOCK: process.env.SWAYSOCK ?? '', LANG: 'C.UTF-8', ELECTRON_OZONE_PLATFORM_HINT: 'wayland', ORCHESTRA_OZONE: 'wayland', ORCHESTRA_OZONE_RELAUNCHED: '1',
    ORCHESTRA_HOME: home, ORCHESTRA_DEBUG_PORT: String(port), ORCHESTRA_SELF_TUNE_CMD: '/bin/true', CLAUDE_CONFIG_DIR: configDir,
  };
  const logFd = fs.openSync(path.join(home, `app-${tag}.log`), 'w');
  exited = false;
  child = spawn(electron, [APP_DIR, '--ozone-platform=wayland'], { cwd: APP_DIR, env, stdio: ['ignore', logFd, logFd] });
  child.on('exit', () => { exited = true; });
  const targets = await waitFor('CDP target', async () => { try { const j = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); const t = j.filter((x) => x.type === 'page' && x.url.includes('dist/index.html')); return t.length ? t : null; } catch { return null; } }, 40000, 300);
  const cdp = await Cdp.connect(targets[0].webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  check(`${tag} identity: the driven page is MY build`, targets[0].url.includes(APP_DIR), targets[0].url);
  const runningVersion = await cdp.eval('window.orchestra.getAppVersion()');
  check(`${tag} identity: running version == built version`, runningVersion === builtVersion, `${runningVersion} vs ${builtVersion}`);
  await waitFor('sidebar rows rendered', () => cdp.eval(`document.querySelectorAll('.ws-item').length >= 3`), 30000);
  await sleep(1500);
  return cdp;
}
const activeRow = (cdp) => cdp.eval(`(() => { const a = [...document.querySelectorAll('.ws-item.active')]; return a.length === 1 ? a[0].innerText.split('\\n')[0].trim() : 'count=' + a.length; })()`);
const saved = (cdp) => cdp.eval(`localStorage.getItem('orchestra:lastActiveWorkspace')`);
const rowRect = (cdp, tag) => cdp.eval(`(() => { const el = [...document.querySelectorAll('.ws-item')].find((e) => e.innerText.includes(${JSON.stringify(tag)})); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
async function shot(cdp, name) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, 20000);
  const buf = Buffer.from(r.data, 'base64'); const file = path.join(home, `${name}.png`); fs.writeFileSync(file, buf);
  shots.push({ file, md5: crypto.createHash('md5').update(buf).digest('hex').slice(0, 10) }); console.log(`SHOT ${file} md5=${shots.at(-1).md5} ${buf.length}B`);
}

// ── boot 1: nothing saved → the first row; a trusted click on reo-c ────────────────────────────────────
let cdp = await boot('boot1');
check('account pinned to a scratch dir under ORCHESTRA_HOME', configDir.startsWith(home) && A.accountId === account.id, `accountId=${A.accountId} account.id=${account.id} configDir=${configDir}`);
const first = await activeRow(cdp);
check('boot1: with nothing saved the first row is open', first.includes('reo-a'), first);
await shot(cdp, '01-boot1-first-row-active');
const rc = await rowRect(cdp, 'reo-c');
for (const [type, extra] of [['mouseMoved', {}], ['mousePressed', { button: 'left', clickCount: 1 }], ['mouseReleased', { button: 'left', clickCount: 1 }]]) await cdp.send('Input.dispatchMouseEvent', { type, x: rc.x + rc.w / 2, y: rc.y + rc.h / 2, ...extra });
await waitFor('reo-c active after the click', async () => (await activeRow(cdp)).includes('reo-c'), 10000);
await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 900, y: 600 });
check('boot1: the click opens reo-c and saves its id', (await saved(cdp)) === C.id, `active ${first} -> ${await activeRow(cdp)}; saved=${await saved(cdp)}`);
await sleep(500);
await shot(cdp, '02-boot1-clicked-reo-c');
await quit(); sweep();
await sleep(1500);

// ── boot 2: same home → reopens on reo-c ───────────────────────────────────────────────────────────────
cdp = await boot('boot2');
const reopened = await activeRow(cdp);
check('boot2: the app reopens on reo-c (the first row would be reo-a)', reopened.includes('reo-c'), `boot1 start ${first} -> boot2 start ${reopened}; saved=${await saved(cdp)}`);
const pane = await cdp.eval(`(() => { const r = document.querySelector('.ws-item.active')?.getBoundingClientRect(); return r ? r.width > 0 && r.height > 0 : false; })()`);
check('boot2: the active row is painted', pane === true);
await shot(cdp, '03-boot2-reopened-on-reo-c');
check('screenshots are all distinct (no step no-opped)', new Set(shots.map((s) => s.md5)).size === shots.length);
await finish();
