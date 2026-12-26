// #977 — the Boucle's PHASE on a no-agent workspace's sidebar row, driven on a BUILT Orchestra in the contained rig (own headless sway, private runtime dir, scratch ORCHESTRA_HOME + scratch account dir; NO agent runs, no API).
// Three no-agent workspaces (`spawn --no-agent`, detached `sleep` commands): A = a Boucle différée that is released then killed, B = a Boucle that ends, C = a plain script (no journal). The journals are written with the REAL `appendEvent` / `parseNotBefore` of src/shared.
//   ctl/*     app identity (url + served bundle md5 + version), scratch env, account pin
//   phase/*   différée → en cours N/M → arrêtée (A), en cours → terminée (B), no note for C; each text read from the DOM AFTER the state change, a screenshot per state
// Usage: scripts/e2e-boucle-phase.sh <app-dir> [--out <dir>]
import './lib/rig-supervise.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { appendEvent, eventsFile } from '../src/shared/fanout-loop-events.ts';
import { parseNotBefore } from '../src/shared/fanout-loop-deferred.ts';

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const refuse = (m) => { console.log(`REFUSED: ${m}`); process.exit(3); };
const APP_DIR = argv[0] && !argv[0].startsWith('--') ? fs.realpathSync(argv[0]) : refuse('no <app-dir>');
const LIVE_HOME = flag('--live-home', null) ?? refuse('--live-home missing');
const RIG_DIR = process.env.RIG_DIR, RIG_WAYLAND = process.env.RIG_WAYLAND;
if (!RIG_DIR || !RIG_WAYLAND) refuse('run via scripts/e2e-boucle-phase.sh (the contained rig)');
if (process.env.DISPLAY) refuse('X11 DISPLAY set — would reach the human screen');
if (process.env.WAYLAND_DISPLAY !== RIG_WAYLAND || RIG_WAYLAND === 'wayland-1') refuse(`WAYLAND_DISPLAY=${process.env.WAYLAND_DISPLAY} is not the rig's`);
const OUT = flag('--out', path.join(RIG_DIR, 'shots'));
const RIG_BASE = fs.realpathSync(path.dirname(RIG_DIR));
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const LIVE = [...fs.readdirSync(LIVE_HOME).filter((n) => n === '.claude' || n.startsWith('.claude-')).map((n) => path.join(LIVE_HOME, n)), path.join(LIVE_HOME, '.orchestra'), path.join(LIVE_HOME, '.config')].map(real);
const mustBeScratch = (what, p) => { const r = real(p); if (LIVE.some((l) => r === l || r.startsWith(l + path.sep))) refuse(`${what}=${p} is a live dir`); if (!(r === RIG_BASE || r.startsWith(RIG_BASE + path.sep))) refuse(`${what}=${p} is outside the rig base`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');
const sh = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opt });
const gitIn = (cwd, args, home) => sh('git', ['-c', 'user.name=rig', '-c', 'user.email=rig@example.invalid', ...args], { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } });
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function waitFor(fn, ms, what, step = 250) { const t0 = Date.now(); let last; while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(step); } throw new Error(`timeout ${ms}ms waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`); }
const environOf = (pid) => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean);
const ticksOf = (pid) => { try { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); const r = s.slice(s.lastIndexOf(')') + 2).split(' '); return r[0] === 'Z' ? null : Number(r[19]); } catch { return null; } };
const alive = (pid) => ticksOf(pid) !== null;

class Cdp {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); ws.onmessage = (ev) => { const m = JSON.parse(ev.data); const p = m.id && this.pending.get(m.id); if (p) { this.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } }; }
  static async connect(url) { const ws = new WebSocket(url); await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); }); return new Cdp(ws); }
  send(method, params = {}, ms = 20000) { const id = ++this.id; return new Promise((res, rej) => { const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`CDP ${method} timed out`)); }, ms); this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(`eval threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`); return r.result.value; }
  async shot() { const r = await this.send('Page.captureScreenshot', { format: 'png' }, 25000); return Buffer.from(r.data, 'base64'); }
  close() { try { this.ws.close(); } catch { /* */ } }
}

const results = [], shots = [];
function clause(name, ok, detail) { results.push({ name, ok: !!ok }); console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`); }
function saveShot(name, buf) { fs.mkdirSync(OUT, { recursive: true }); const f = path.join(OUT, name); fs.writeFileSync(f, buf); shots.push({ file: f, md5: md5(buf) }); console.log(`  shot ${f} md5 ${md5(buf)}`); return f; }

// ── world: one repo, a scratch account, NO workspace seeded (the three no-agent workspaces are spawned through the built CLI) ──
const world = (() => {
  const d = path.join(RIG_DIR, 'world');
  const fakeHome = path.join(d, 'home'), ohome = path.join(d, 'oh'), cfg = path.join(d, 'cfg'), repo = path.join(d, 'repo');
  for (const x of [fakeHome, ohome, cfg, repo]) { fs.mkdirSync(x, { recursive: true }); mustBeScratch('seed', x); }
  gitIn(repo, ['init', '-q', '-b', 'main'], fakeHome); fs.writeFileSync(path.join(repo, 'README.md'), '#\n'); gitIn(repo, ['add', '.'], fakeHome); gitIn(repo, ['commit', '-q', '-m', 'seed'], fakeHome);
  return { d, fakeHome, ohome, cfg, repo };
})();
const storeDir = path.join(world.ohome, 'userData', 'orchestra'); fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(path.join(storeDir, 'store.json'), JSON.stringify({ repos: [{ path: world.repo, name: 'rig-repo', defaultBranch: 'main', accountId: 'acc-rig' }], workspaces: [], accounts: [{ id: 'acc-rig', label: 'rig', configDir: world.cfg }] }));
const stubDir = path.join(world.d, 'bin'); fs.mkdirSync(stubDir, { recursive: true });
try { fs.symlinkSync(fs.realpathSync(path.join(LIVE_HOME, '.local/bin/claude')), path.join(stubDir, 'claude')); } catch { /* no agent runs here: the stub only has to exist */ }
const CLI = path.join(APP_DIR, 'dist-electron', 'cli.js');
const baseEnv = (port) => ({ PATH: `${stubDir}:/usr/local/bin:/usr/bin:/bin`, HOME: world.fakeHome, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, XDG_CONFIG_HOME: path.join(world.fakeHome, '.config'), XDG_CACHE_HOME: path.join(world.fakeHome, '.cache'), DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
  WAYLAND_DISPLAY: RIG_WAYLAND, SWAYSOCK: process.env.SWAYSOCK, XDG_SESSION_TYPE: 'wayland', ORCHESTRA_OZONE: 'wayland', ORCHESTRA_OZONE_RELAUNCHED: '1',
  ORCHESTRA_HOME: world.ohome, ORCHESTRA_DEBUG_PORT: String(port), ORCHESTRA_SELF_TUNE_CMD: '/bin/true', CLAUDE_CONFIG_DIR: world.cfg, LANG: 'C.UTF-8' });
for (const k of ['HOME', 'ORCHESTRA_HOME', 'CLAUDE_CONFIG_DIR']) mustBeScratch(`env.${k}`, baseEnv(0)[k]);
sh('swaymsg', ['output', 'HEADLESS-1', 'resolution', '1400x900']);

let app = null, cdp = null, cdpPort = 0, exitCode = 1;
async function launchApp() {
  const port = cdpPort = await freePort();
  const fd = fs.openSync(path.join(world.d, 'app.log'), 'w');
  app = spawn(path.join(APP_DIR, 'node_modules/electron/dist/electron'), [APP_DIR, '--ozone-platform=wayland'], { cwd: APP_DIR, env: baseEnv(port), stdio: ['ignore', fd, fd], detached: true });
  console.log(`app pid ${app.pid}, cdp ${port}`);
  const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === 'page' && x.url.includes('dist/index.html')) || null, 60000, 'app page target');
  cdp = await Cdp.connect(target.webSocketDebuggerUrl); await cdp.send('Page.enable');
  return target;
}
function orch(args) {
  let sock = ''; try { sock = fs.readFileSync(path.join(world.ohome, 'sock'), 'utf8').trim(); } catch { /* */ }
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 90000, env: { PATH: process.env.PATH, HOME: world.fakeHome, ORCHESTRA_HOME: world.ohome, ...(sock ? { ORCHESTRA_SOCK: sock } : {}) } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const ws = {};
const spawnNoAgent = (tag, command) => { const r = orch(['workspace', 'spawn', '--detached', '--no-agent', '--name', `boucle-${tag}`, '--run-command', command, '--repo', world.repo]); const m = /^Spawned (\S+) on branch (\S+)$/m.exec(r.stdout); if (m) ws[tag] = { id: m[1], branch: m[2] }; return { r, m }; };
const rec = (tag) => JSON.parse(fs.readFileSync(path.join(world.ohome, 'noagent', `${ws[tag].id}.json`), 'utf8'));
const killCommand = (tag) => { const r = rec(tag); try { process.kill(-r.pid, 'SIGKILL'); } catch { try { process.kill(r.pid, 'SIGKILL'); } catch { /* gone */ } } };
const NOW = () => new Date().toISOString();
const put = (tag, e) => appendEvent(eventsFile(world.ohome, ws[tag].id), { ts: NOW(), pass: null, step: 'rig', ...e }, true);
/** the row of a workspace: its name, the phase note under it (if any) and the geometry of both */
const rowOf = (tag) => cdp.eval(`(() => { const name = [...document.querySelectorAll('.ws-name')].find((x) => x.textContent.includes(${JSON.stringify(`boucle-${tag}`)})); if (!name) return null; const item = name.closest('.ws-item'); const note = item.querySelector('.boucle-phase'); const box = (e) => { const b = e.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom), inside: b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight }; };
  return { text: note ? note.textContent : null, kind: note ? note.getAttribute('data-fanout-loop-phase') : null, color: note ? getComputedStyle(note).color : null, noteBox: note ? box(note) : null, itemBox: box(item), otherNotes: item.querySelectorAll('.ws-status-note:not(.boucle-phase)').length, dot: item.querySelector('.ws-glyph, .ws-dot') ? item.querySelector('.ws-glyph, .ws-dot').getAttribute('class') : null }; })()`);
const phaseIs = (tag, re) => waitFor(async () => { const r = await rowOf(tag); return r && r.text && re.test(r.text) ? r : null; }, 20000, `${tag} phase ${re}`, 500);
const varColor = (name) => cdp.eval(`(() => { const e = document.createElement('i'); e.style.color = 'var(${name})'; document.body.appendChild(e); const c = getComputedStyle(e).color; e.remove(); return c; })()`);
const cleanup = [];

try {
  const target = await launchApp();
  clause('ctl/app-identity-path', target.url.includes(APP_DIR) && !target.url.includes('app.asar'), `target url ${target.url}`);
  await waitFor(() => cdp.eval(`!!document.querySelector('.sidebar')`), 60000, 'sidebar');
  const bundle = (await cdp.eval(`[...document.querySelectorAll('script[src]')].map((s) => s.src)`)).find((s) => /assets\/index-.*\.js/.test(s));
  const frameId = (await cdp.send('Page.getResourceTree')).frameTree.frame.id;
  const rc = await cdp.send('Page.getResourceContent', { frameId, url: bundle });
  const served = Buffer.from(rc.content, rc.base64Encoded ? 'base64' : 'utf8');
  const ver = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version;
  const marker = fs.readFileSync(path.join(APP_DIR, 'dist', bundle.split('/dist/')[1]), 'utf8').includes('data-fanout-loop-phase');
  clause('ctl/app-identity-bundle', md5(served) === md5(fs.readFileSync(path.join(APP_DIR, 'dist', bundle.split('/dist/')[1]))) && marker, `served ${path.basename(bundle)} md5 ${md5(served)} carries the #977 row; package.json version ${ver}`);
  const st = JSON.parse(fs.readFileSync(path.join(storeDir, 'store.json'), 'utf8'));
  clause('ctl/account-pin', st.repos[0].accountId === st.accounts[0].id && !LIVE.some((l) => real(st.accounts[0].configDir).startsWith(l)) && real(st.accounts[0].configDir).startsWith(RIG_BASE), `repo accountId ${st.repos[0].accountId} == account.id ${st.accounts[0].id}; configDir ${st.accounts[0].configDir} (scratch, empty: no agent runs in this drive)`);

  // ── three no-agent workspaces ──
  for (const tag of ['attente', 'fini', 'script']) {
    const s = spawnNoAgent(tag, 'exec sleep 3000');
    clause(`spawn/${tag}`, s.r.code === 0 && !!s.m, `rc ${s.r.code} ${s.r.stdout.trim().slice(0, 100)} ${s.r.stderr.trim().slice(0, 100)}`);
    if (s.m) cleanup.push(tag);
  }
  await waitFor(() => cdp.eval(`document.querySelectorAll('.ws-name').length >= 3`), 30000, '3 rows');
  // the app main overwrites its own environ block (it reads as its cmdline tail): the scratch env is read from the HOST's child, the no-agent command, whose env the host built
  const cmdEnv = environOf(rec('script').pid);
  clause('ctl/scratch-env', cmdEnv.includes(`ORCHESTRA_HOME=${world.ohome}`) && !cmdEnv.some((e) => e.startsWith('DISPLAY=')) && cmdEnv.includes(`HOME=${world.fakeHome}`), `the host's command (pid ${rec('script').pid}) runs with ORCHESTRA_HOME=${world.ohome}, HOME=${world.fakeHome}, no DISPLAY`);
  const idleBefore = await rowOf('attente');
  clause('phase/before-a-journal-exists', idleBefore && idleBefore.text === null, `row of boucle-attente BEFORE any journal: note ${JSON.stringify(idleBefore?.text)}, dot class «${idleBefore?.dot}» (today's row)`);

  // ── state 1: A deferred, B running, C plain ──
  const nb = parseNotBefore('2026-12-21 09:07');
  put('attente', { kind: 'deferred', phase: 'start', reason: 'conditions', notBefore: nb, afterClosed: [965], since: NOW(), resumed: false });
  put('attente', { kind: 'deferred', phase: 'check', reason: 'waiting', dateHeld: false, open: [965], waiting: 'x' });
  put('fini', { kind: 'plan', reason: 'applied', tickets: ['T1', 'T2', 'T3'] });
  put('fini', { kind: 'merge', ticket: 'T1', pr: 11, reason: 'merged' });
  const a1 = await phaseIs('attente', /^différée — \d\d\/12 \d\d:\d\d \+ #965 fermé$/);
  const b1 = await phaseIs('fini', /^en cours — 1\/3 fusionnés$/);
  const c1 = await rowOf('script');
  const yellow = await varColor('--yellow'), accent = await varColor('--accent');
  clause('phase/deferred-row', a1.kind === 'deferred' && a1.noteBox.inside && a1.color === yellow, `A: «${a1.text}» kind ${a1.kind}; colour ${a1.color} == var(--yellow) ${yellow}; note rect ${JSON.stringify(a1.noteBox)} inside the window`);
  clause('phase/running-row', b1.kind === 'running' && b1.noteBox.inside && b1.color === accent, `B: «${b1.text}»; colour ${b1.color} == var(--accent) ${accent}`);
  clause('phase/plain-script-keeps-today-row', c1 && c1.text === null && c1.otherNotes === 0, `C: no phase note (${JSON.stringify(c1?.text)}), no other note`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1380, y: 880 });
  await sleep(400);
  saveShot('01-deferred-running-plain.png', await cdp.shot());

  // ── the pane of B: who waits for whom, and what changed as sentences; a pass adds none ──
  const paneB = () => cdp.eval(`(() => { const v = document.querySelector('.av-view.active [data-testid="noagent-pane"]'); if (!v) return null; const feed = v.querySelector('[data-testid="noagent-feed"]'); const b = feed && feed.getBoundingClientRect(); return { tree: [...v.querySelectorAll('[data-depth]')].map((x) => x.dataset.depth + ':' + x.dataset.ticket), feed: [...v.querySelectorAll('.av-noagent-item')].map((x) => x.lastElementChild.textContent), states: [...v.querySelectorAll('.av-noagent-tlrow[data-ticket]')].map((x) => x.dataset.ticket + ':' + x.dataset.state), fits: !!b && b.left >= 0 && b.right <= innerWidth && v.scrollWidth <= v.clientWidth }; })()`);
  put('fini', { kind: 'start', ticket: 'T2', reason: 'first-start', pass: 1 });
  put('fini', { kind: 'hold', ticket: 'T3', reason: 'admission', why: 'x', pass: 1 }); // held for memory: no `start` event ever comes
  const at = await cdp.eval(`(() => { const b = [...document.querySelectorAll('.ws-name')].find((x) => x.textContent.includes('boucle-fini')).getBoundingClientRect(); return { x: b.left + 10, y: b.top + b.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
  const p1 = await waitFor(async () => { const p = await paneB(); return p?.feed.length ? p : null; }, 20000, 'the pane of boucle-fini');
  put('fini', { kind: 'pass', pass: 1, reason: 'poll', tickets: ['T2 started@none waits implementing aaaaaaaa', 'T3 started@bbbbbbbb waits connect-wait T2'] });
  const p2 = await waitFor(async () => { const p = await paneB(); return p?.tree.join() === '0:T2,1:T3' ? p : null; }, 20000, 'the tree of waits');
  clause('pane/tree-of-waits', p1.tree.join() !== p2.tree.join() && p2.states.includes('T3:waiting') && p2.fits, `«${p1.tree}» -> «${p2.tree}», states ${p2.states}, inside the window ${p2.fits}`);
  put('fini', { kind: 'nominate', ticket: 'T2', reason: 'implementer-nominated', head: 'cccccccccccc' });
  const p3 = await waitFor(async () => { const p = await paneB(); return p?.feed.length > p2.feed.length ? p : null; }, 20000, 'a new sentence');
  clause('pane/a-change-is-a-sentence-a-pass-is-none', p2.feed.join() === p1.feed.join() && /T2.*first version handed in$/.test(p3.feed[0]) && p3.feed.some((x) => /merged \(PR #11\)$/.test(x)), `after a pass ${p2.feed.length} (was ${p1.feed.length}), after a hand-in: ${JSON.stringify(p3.feed)}`);
  await cdp.eval(`document.querySelector('[data-testid="noagent-feed"]').scrollIntoView({ block: 'end' })`);
  await sleep(300);
  saveShot('04-pane-waits-and-feed.png', await cdp.shot());

  // ── state 2: A released and merging 2/3, B ended ──
  put('attente', { kind: 'deferred', phase: 'release', reason: 'conditions-held', waitedMs: 7200000, since: NOW() });
  put('attente', { kind: 'plan', reason: 'applied', tickets: ['T1', 'T2', 'T3'] });
  put('attente', { kind: 'merge', ticket: 'T1', pr: 21, reason: 'merged' });
  put('attente', { kind: 'merge', ticket: 'T2', pr: 22, reason: 'merged' });
  put('fini', { kind: 'merge', ticket: 'T2', pr: 12, reason: 'merged' });
  put('fini', { kind: 'merge', ticket: 'T3', pr: 13, reason: 'merged' });
  put('fini', { kind: 'end', phase: 'exit', reason: 'all-settled', exit: 0, passes: 9 });
  const a2 = await phaseIs('attente', /^en cours — 2\/3 fusionnés$/);
  const b2 = await phaseIs('fini', /^terminée — all-settled$/);
  clause('phase/deferred-to-running', a1.text !== a2.text && /^différée/.test(a1.text) && /^en cours/.test(a2.text), `A: «${a1.text}» -> «${a2.text}» (the command process is the same, alive: pid ${rec('attente').pid})`);
  clause('phase/running-to-done', b1.text !== b2.text && b2.kind === 'done', `B: «${b1.text}» -> «${b2.text}» kind ${b2.kind}; colour ${b2.color} == var(--green) ${await varColor('--green')}`);
  await sleep(300);
  saveShot('02-running-and-done.png', await cdp.shot());

  // ── state 3: A's process is killed with no end event ──
  const pidA = rec('attente').pid;
  killCommand('attente'); await waitFor(() => !alive(pidA), 10000, 'A process gone');
  const a3 = await phaseIs('attente', /^arrêtée$/);
  clause('phase/killed-is-stopped', a3.kind === 'stopped' && a2.text !== a3.text, `A: «${a2.text}» -> «${a3.text}» after SIGKILL of pid ${pidA} (no end event in its journal); colour ${a3.color} == var(--red) ${await varColor('--red')}`);
  const c3 = await rowOf('script');
  clause('phase/plain-script-unchanged', c3.text === null, `C still has no phase note`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1380, y: 880 });
  await sleep(300);
  saveShot('03-stopped-done-plain.png', await cdp.shot());

  const dupes = shots.map((s) => s.md5).filter((m, i, a) => a.indexOf(m) !== i);
  clause('ctl/screenshots-distinct', dupes.length === 0, shots.map((s) => `${path.basename(s.file)}=${s.md5}`).join('  '));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} clauses PASS${failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(', ')}` : ''}`);
  exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.log(`DRIVE ERROR: ${e.stack ?? e}`);
  try { if (cdp) saveShot('99-error-state.png', await cdp.shot()); } catch { /* */ }
} finally {
  try { cdp?.close(); } catch { /* */ }
  for (const tag of cleanup) { try { killCommand(tag); } catch { /* */ } }
  // the app AND the daemon it starts (a foreground hostd, #460) and their children: by identity — the home in their environ, or this build's own electron binary in their cmdline (never a pattern on a shared path)
  const electronBin = path.join(APP_DIR, 'node_modules');
  const mine = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map(Number).filter((p) => { try { return p !== process.pid && (environOf(p).includes(`ORCHESTRA_HOME=${world.ohome}`) || fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes(electronBin + '/.pnpm/electron')); } catch { return false; } });
  for (const p of mine) { try { process.kill(p, 'SIGTERM'); } catch { /* */ } }
  await sleep(1500);
  for (const p of mine) { try { process.kill(p, 'SIGKILL'); } catch { /* */ } }
  console.log(`teardown: killed ${mine.length} rig process(es) by identity (ORCHESTRA_HOME), ${mine.filter((p) => alive(p)).length} left`);
}
process.exit(exitCode);
