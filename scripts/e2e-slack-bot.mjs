// Bot slack (#813, spec #812, ADR 0015) — end to end on a BUILT Orchestra inside the contained rig's own headless sway: a FAKE Slack
// (Socket Mode WebSocket + Web API recorder, src/slack-bot/fake-slack.ts) on one side, the REAL claude CLI + a LOCAL FAKE Anthropic API
// (zero tokens) on the other. Arms:
//   ctl/*       app identity (url + served bundle md5), scratch env
//   off/*       the feature is OFF by default: no Slack process, no connection, no Web API call; health `off`
//   on/*        tokens + settings through the REAL settings IPC ⇒ ONE Slack process, allowlisted environ, no token in its argv/environ,
//               a Socket Mode connection authorised by the APP token, health `connected`
//   turn/*      the OWNER's mention ⇒ ONE new top-level workspace in the default repo (the repo's Compte, default permission mode), its first
//               prompt reaches the REAL CLI, 👀 then ONE thread reply (result, duration, `#w=<id>` link) and ✅; no second reply
//   colleague/* a colleague's mention ⇒ no workspace, no model request, nothing sent to Slack
//   continue/*  (#814) a LATER mention in the fil lié: same workspace (no new one, prompt at the real CLI, one reply, ✅ on THAT mention); two
//               in a row = two turns, two replies; archived ⇒ unarchived, same id; deleted ⇒ ONE new workspace whose first prompt carries the
//               whole thread, fil lié re-pointed, its reply in the thread
//   restart/*   (#1232) the app AND its daemon are killed mid-turn (the keeper and CLI live on), the turn ends with nobody attached: its reply
//               is posted once after the restart, and a later message typed in Orchestra posts nothing
//   private/*   (#1232) a message typed in Orchestra while a demande's turn runs ⇒ nothing is posted, the conversation says why
//   supervise/* SIGKILL the Slack process ⇒ the app lives, a new process comes back (backoff) and answers the next mention
//   leak/*      neither token is in ANY file of the scratch world (secrets.json included: sealed `enc:true`, #813 f1) nor in the app log; the
//               rig runs its own PRIVATE session bus + unlocked gnome-keyring (scratch HOME + XDG_RUNTIME_DIR) — never the human's keyring
//   off-again/* turning it off in Settings ⇒ the process is gone and Slack sees no connection
// Usage: scripts/e2e-slack-bot.sh <app-dir> [--out <dir>]
import './lib/rig-supervise.mjs';
import { closeApp } from './lib/rig-app.mjs';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { startFakeApi } from './session-budget/fake-anthropic-api.mjs';
import { startFakeSlack } from '../src/slack-bot/fake-slack.ts';
import { SETTINGS_GEAR } from './lib/settings-menu.mjs';

const argv = process.argv.slice(2);
const flag = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const refuse = (m) => { console.log(`REFUSED: ${m}`); process.exit(3); };
const APP_DIR = argv[0] && !argv[0].startsWith('--') ? fs.realpathSync(argv[0]) : refuse('no <app-dir>');
const LIVE_HOME = flag('--live-home', null) ?? refuse('--live-home missing');
const RIG_DIR = process.env.RIG_DIR, RIG_WAYLAND = process.env.RIG_WAYLAND;
if (!RIG_DIR || !RIG_WAYLAND) refuse('run via scripts/e2e-slack-bot.sh (the contained rig)');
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
const sh = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opt });
const gitIn = (cwd, args, home) => sh('git', ['-c', 'user.name=rig', '-c', 'user.email=rig@example.invalid', ...args], { cwd, env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } });
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
async function waitFor(fn, ms, what, step = 250) {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < ms) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await sleep(step); }
  throw new Error(`timeout ${ms}ms waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}
const environOf = (pid) => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean);
const cmdlineOf = (pid) => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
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
const results = [];
function clause(name, ok, detail) { results.push({ name, ok: !!ok }); console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name} — ${detail}`); }

// ── world: one repo on a scratch account wired to the fake API; NO slackBot settings (the default) ──
const OWNER = 'U0RIGOWNER', COLLEAGUE = 'U0RIGOTHER', CHAN = 'C0RIGCHAN1', TEAM = 'T0RIGTEAM';
const TOKENS = { bot: 'xoxb-9999-rig-bot-token-SECRETAAAA', app: 'xapp-1-rig-app-token-SECRETBBBB' };
const SENTINEL = 'SLACK-DEMANDE-SENTINELLE-5c1e';
const THREAD_SENTINEL = 'FIL-CONTEXTE-SENTINELLE-9d2f';
const FAKE_REPLY = 'Réponse du faux modèle pour Slack';
/** What the request adds since the model last spoke — which scripted turn it is. */
const newInput = (msgs) => (msgs ?? []).slice((msgs ?? []).findLastIndex((m) => m.role === 'assistant') + 1).map((m) => JSON.stringify(m?.content ?? '')).join('\n');
const fakeApi = await startFakeApi({ markers: { slack: SENTINEL, thread: THREAD_SENTINEL }, keepMessages: true, reply: (r) => {
  if (!(r.tools > 0)) return { text: FAKE_REPLY };
  const last = newInput(r.messages);
  if (last.includes('tool_result')) {
    const all = JSON.stringify(r.messages ?? []);
    const [a, b] = [all.lastIndexOf('RIG-RESTART'), all.lastIndexOf('RIG-MIXED')];
    return { text: a < 0 && b < 0 ? FAKE_REPLY : a > b ? 'RECAP-AFTER-RESTART' : 'ANSWER-WITH-SECRET' };
  }
  const slow = /RIG-(RESTART|MIXED)/.exec(last);
  if (slow) return { toolUse: { name: 'Bash', input: { command: `sleep ${slow[1] === 'RESTART' ? 25 : 12}; echo done` } } };
  return { text: last.includes('RIG-PRIVATE') ? 'PRIVATE-REPLY' : FAKE_REPLY };
} });
const fakeSlack = await startFakeSlack(TOKENS);
const world = (() => {
  const d = path.join(RIG_DIR, 'world');
  const fakeHome = path.join(d, 'home'), ohome = path.join(d, 'oh'), cfg = path.join(d, 'cfg'), repo = path.join(d, 'repo');
  for (const x of [fakeHome, ohome, cfg, repo]) { fs.mkdirSync(x, { recursive: true }); mustBeScratch('seed', x); }
  // Skills a Slack request names: one in a plugin of the account, one committed in the repo (read in the NEW worktree). Both reserved to the user.
  const skill = (dir, name, marker) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: rig.\ndisable-model-invocation: true\n---\n\n${marker}\n`); };
  const plugin = path.join(cfg, 'plugins', 'cache', 'rig', 'rigplug', '1.0.0');
  skill(path.join(plugin, 'skills', 'to-tickets'), 'to-tickets', 'RIG-BODY-TICKETS');
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true }); fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'rigplug', version: '1.0.0', skills: ['./skills/to-tickets'] }));
  fs.writeFileSync(path.join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'rigplug@rig': [{ scope: 'user', installPath: plugin, version: '1.0.0' }] } }));
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ enabledPlugins: { 'rigplug@rig': true } }));
  skill(path.join(repo, '.claude', 'skills', 'implement'), 'implement', 'RIG-BODY-IMPLEMENT');
  gitIn(repo, ['init', '-q', '-b', 'main'], fakeHome); fs.writeFileSync(path.join(repo, 'README.md'), '#\n'); gitIn(repo, ['add', '.'], fakeHome); gitIn(repo, ['commit', '-q', '-m', 'seed'], fakeHome);
  const fakeEnv = { ANTHROPIC_API_KEY: '${ANTHROPIC_API_KEY}', ANTHROPIC_BASE_URL: '${ANTHROPIC_BASE_URL}' };
  return { d, fakeHome, ohome, cfg, repo, accounts: [{ id: 'acc-slack', label: 'slack-rig', configDir: cfg, env: fakeEnv }], repos: [{ path: repo, name: 'slack-rig-repo', defaultBranch: 'main', accountId: 'acc-slack' }] };
})();
const storeDir = path.join(world.ohome, 'userData', 'orchestra'); fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(path.join(storeDir, 'store.json'), JSON.stringify({ repos: world.repos, workspaces: [], accounts: world.accounts, accesMobile: { enabled: false, tailnetHost: 'rig-box.tail-net.ts.net', servePort: 8445 } }, null, 2));
const stubDir = path.join(world.d, 'bin'); fs.mkdirSync(stubDir, { recursive: true });
fs.symlinkSync(fs.realpathSync(path.join(LIVE_HOME, '.local/bin/claude')), path.join(stubDir, 'claude'));
const cdpPort = await freePort();
// A PRIVATE keyring: own session bus + gnome-keyring on a scratch HOME / XDG_RUNTIME_DIR (the control socket never touches the human's). Without a keyring
// the app REFUSES a Slack token (« pas de trousseau », unit-tested + mutant M12), so the rig needs a real one to store the two tokens sealed.
const keyringRun = path.join(world.d, 'krun'); fs.mkdirSync(keyringRun, { recursive: true, mode: 0o700 }); mustBeScratch('keyring run dir', keyringRun);
const busOut = sh('dbus-daemon', ['--session', '--fork', '--print-address', '--print-pid'], { env: { PATH: '/usr/bin:/bin', HOME: world.fakeHome } }).trim().split('\n');
const BUS_ADDR = busOut[0], BUS_PID = Number(busOut[1]);
const keyringEnv = { PATH: '/usr/bin:/bin', HOME: world.fakeHome, XDG_RUNTIME_DIR: keyringRun, XDG_DATA_HOME: path.join(world.fakeHome, '.local/share'), DBUS_SESSION_BUS_ADDRESS: BUS_ADDR };
const keyringD = spawn('gnome-keyring-daemon', ['--foreground', '--unlock', '--components=secrets'], { env: keyringEnv, stdio: ['pipe', fs.openSync(path.join(world.d, 'keyring.log'), 'w'), fs.openSync(path.join(world.d, 'keyring.log'), 'a')] });
keyringD.stdin.end('rig-keyring-pw');
process.on('exit', () => { for (const k of [keyringD.pid, BUS_PID]) { try { process.kill(k, 'SIGTERM'); } catch { /* */ } } });
await sleep(2500); // let MY daemon own org.freedesktop.secrets before any probe — a probe first would D-Bus-activate a LOCKED one that wins the name
await waitFor(() => { try { return /<false>/.test(sh('gdbus', ['call', '--session', '--dest', 'org.freedesktop.secrets', '--object-path', '/org/freedesktop/secrets/aliases/default', '--method', 'org.freedesktop.DBus.Properties.Get', 'org.freedesktop.Secret.Collection', 'Locked'], { env: keyringEnv })); } catch (e) { throw new Error(`${String(e.stderr ?? e).slice(0, 200)} | bus ${BUS_ADDR} | keyring.log: ${fs.readFileSync(path.join(world.d, 'keyring.log'), 'utf8').slice(0, 300)}`); } }, 20000, 'the private keyring to answer unlocked');
const env = { PATH: `${stubDir}:/usr/local/bin:/usr/bin:/bin`, HOME: world.fakeHome, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, XDG_CONFIG_HOME: path.join(world.fakeHome, '.config'), XDG_CACHE_HOME: path.join(world.fakeHome, '.cache'),
  WAYLAND_DISPLAY: RIG_WAYLAND, SWAYSOCK: process.env.SWAYSOCK, XDG_SESSION_TYPE: 'wayland', ORCHESTRA_OZONE: 'wayland', ORCHESTRA_OZONE_RELAUNCHED: '1',
  ORCHESTRA_HOME: world.ohome, ORCHESTRA_DEBUG_PORT: String(cdpPort), ORCHESTRA_SELF_TUNE_CMD: '/bin/true', CLAUDE_CONFIG_DIR: world.cfg, LANG: 'C.UTF-8',
  SECRET_CANARY_FROM_MAIN: 'must-not-reach-the-slack-process', DBUS_SESSION_BUS_ADDRESS: BUS_ADDR, ORCHESTRA_KEYRING: 'probe', ORCHESTRA_SLACK_API_BASE: fakeSlack.apiBase,
  ANTHROPIC_BASE_URL: fakeApi.url, ANTHROPIC_API_KEY: 'sk-ant-fake-rig-key', HTTPS_PROXY: fakeApi.proxyUrl, HTTP_PROXY: fakeApi.proxyUrl, NO_PROXY: '127.0.0.1,localhost' };
for (const k of ['HOME', 'ORCHESTRA_HOME', 'CLAUDE_CONFIG_DIR']) mustBeScratch(`env.${k}`, env[k]);
sh('swaymsg', ['output', 'HEADLESS-1', 'resolution', '1400x900']);
const logFile = path.join(world.d, 'app.log'); const fd = fs.openSync(logFile, 'w');
const launchApp = () => spawn(path.join(APP_DIR, 'node_modules/electron/dist/electron'), [APP_DIR, '--ozone-platform=wayland'], { cwd: APP_DIR, env, stdio: ['ignore', fd, fd], detached: true });
let app = launchApp();
console.log(`app pid ${app.pid}, cdp ${cdpPort}, log ${logFile}`);

const BOT_JS = path.join(world.ohome, 'bin', 'slack-bot.js');
/** The Slack process of THIS rig: its argv names this rig's installed bundle (its environ is allowlisted — no ORCHESTRA_HOME in it). */
function slackPids() {
  const out = [];
  for (const p of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) { try { if (cmdlineOf(p).includes(BOT_JS) && alive(+p)) out.push(+p); } catch { /* */ } }
  return out;
}
function rigPids() { const out = []; for (const p of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) { try { if (+p !== process.pid && (environOf(p).includes(`ORCHESTRA_HOME=${world.ohome}`) || cmdlineOf(p).includes(BOT_JS))) out.push(+p); } catch { /* */ } } return out; }
const modelReqs = () => fakeApi.requests.filter((r) => r.type === 'model').length;
const nonConnectCalls = () => fakeSlack.calls.filter((c) => c.method !== 'apps.connections.open').length;
const view = () => cdp.eval(`window.orchestra.slackBot()`);
// the sidebar status strip (SlackBotStrip, prototype verdict B): its tone + text + rect, and a named screenshot of it
const strip = () => cdp.eval(`(() => { const e = document.querySelector('[data-slack-strip]'); if (!e) return null; const r = e.getBoundingClientRect(); return { tone: e.dataset.slackStrip, text: e.innerText.replace(/\\s+/g, ' '), inside: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && r.width > 0, dot: getComputedStyle(e.querySelector('.slack-bot-strip-dot')).backgroundColor }; })()`);
const shots = [];
const shotStrip = async (name) => { fs.mkdirSync(OUT, { recursive: true }); const f = path.join(OUT, name); fs.writeFileSync(f, await cdp.shot()); shots.push(f); return f; };
const wsList = () => cdp.eval(`window.orchestra.listWorkspaces().then((l) => l.map((w) => ({ id: w.id, parentId: w.parentId ?? null, repoPath: w.repoPath, accountId: w.accountId ?? null, sdkPermissionMode: w.sdkPermissionMode ?? null, model: w.model ?? null, archived: !!w.archived, kind: w.kind ?? null })))`);
const linkedThread = () => { try { return JSON.parse(fs.readFileSync(path.join(world.ohome, 'slack', 'fil-lie.json'), 'utf8')).entries; } catch { return {}; } };
const mention = (text, ts, user = OWNER, threadTs) => fakeSlack.deliver(fakeSlack.mention({ user, channel: CHAN, team: TEAM, text: `<@U0BOT> ${text}`, ts, ...(threadTs ? { threadTs } : {}) }));

let cdp, exitCode = 1;
try {
  const target = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((x) => x.type === 'page' && x.url.includes('dist/index.html')) || null, 60000, 'app page target');
  cdp = await Cdp.connect(target.webSocketDebuggerUrl); await cdp.send('Page.enable');
  await waitFor(() => cdp.eval(`!!document.querySelector('${SETTINGS_GEAR}') && !!window.orchestra?.slackBot`), 60000, 'the settings button + IPC');
  const bundle = (await cdp.eval(`[...document.querySelectorAll('script[src]')].map((s) => s.src)`)).find((s) => /assets\/index-.*\.js/.test(s));
  const frameId = (await cdp.send('Page.getResourceTree')).frameTree.frame.id;
  const rc = await cdp.send('Page.getResourceContent', { frameId, url: bundle });
  const served = Buffer.from(rc.content, rc.base64Encoded ? 'base64' : 'utf8');
  clause('ctl/app-identity', target.url.includes(APP_DIR) && md5(served) === md5(fs.readFileSync(path.join(APP_DIR, 'dist', bundle.split('/dist/')[1]))), `target ${target.url}; served ${path.basename(bundle)} md5 ${md5(served)} == the build's`);
  // With a keyring bound the main process's environ no longer shows ORCHESTRA_HOME (measured: no entry at all), so the scratch proof is ALSO an open fd under the scratch home.
  const heldUnderScratch = (() => { try { return fs.readdirSync(`/proc/${app.pid}/fd`).map((n) => { try { return fs.readlinkSync(`/proc/${app.pid}/fd/${n}`); } catch { return ''; } }).filter((l) => l.startsWith(world.ohome + path.sep)); } catch { return []; } })();
  clause('ctl/scratch-env', (environOf(app.pid).includes(`ORCHESTRA_HOME=${world.ohome}`) || heldUnderScratch.length > 0) && !environOf(app.pid).some((e) => e.startsWith('DISPLAY=')), `ORCHESTRA_HOME=${world.ohome}: environ entries ${JSON.stringify(environOf(app.pid).filter((e) => e.startsWith('ORCHESTRA_HOME=')))}, ${heldUnderScratch.length} open file(s) under it (e.g. ${heldUnderScratch[0] ?? 'none'}); no DISPLAY entry`);

  // off by default
  await sleep(6000);
  const v0 = await view();
  clause('off/default', v0.settings.enabled === false && v0.health.state === 'off' && v0.tokens.bot === false && v0.tokens.app === false, `settings ${JSON.stringify(v0.settings)} health ${JSON.stringify(v0.health)} tokens ${JSON.stringify(v0.tokens)}`);
  clause('off/no-process-no-connection', slackPids().length === 0 && fakeSlack.opens() === 0 && fakeSlack.calls.length === 0 && !fs.existsSync(BOT_JS), `slack processes ${slackPids().length}, Socket Mode opens ${fakeSlack.opens()}, Web API calls ${fakeSlack.calls.length}, bundle installed ${fs.existsSync(BOT_JS)} (6 s after boot)`);
  clause('strip/off-none', (await strip()) === null, `strip while off: ${JSON.stringify(await strip())}; shot ${await shotStrip('strip-1-off-none.png')}`);
  // enabled without tokens: still nothing connects
  const noTok = await cdp.eval(`window.orchestra.setSlackBot({ slackUserId: ${JSON.stringify(OWNER)}, defaultRepo: ${JSON.stringify(world.repo)}, enabled: true })`);
  await sleep(3000);
  clause('off/enabled-without-tokens-never-connects', noTok.ok && noTok.view.health.state === 'disconnected' && /jetons/.test(noTok.view.health.reason ?? '') && slackPids().length === 0 && fakeSlack.opens() === 0, `after enabling with no token: health ${JSON.stringify(noTok.view.health)}, processes ${slackPids().length}, opens ${fakeSlack.opens()}`);
  const stripBad = await waitFor(async () => { const x = await strip(); return x?.tone === 'bad' ? x : null; }, 15000, 'the red strip');
  clause('strip/disconnected-red-with-reason', /Slack déconnecté/.test(stripBad.text) && /jetons Slack manquants/.test(stripBad.text) && stripBad.inside && stripBad.dot === 'rgb(255, 107, 107)', `strip ${JSON.stringify(stripBad)}; shot ${await shotStrip('strip-2-disconnected-red.png')}`);
  const badTok = await cdp.eval(`window.orchestra.setSlackBotToken('bot', 'not-a-slack-token')`);
  clause('on/token-shape-refused', badTok.ok === false && /xoxb-/.test(badTok.error), `${badTok.error}`);

  // tokens through the real settings IPC → the process comes up
  await cdp.eval(`window.orchestra.setSlackBotToken('bot', ${JSON.stringify(TOKENS.bot)})`);
  const withBot = await view();
  await sleep(2000);
  clause('on/one-token-not-enough', withBot.tokens.bot === true && withBot.tokens.app === false && slackPids().length === 0 && fakeSlack.opens() === 0, `tokens ${JSON.stringify(withBot.tokens)}; processes ${slackPids().length}; opens ${fakeSlack.opens()}`);
  await cdp.eval(`window.orchestra.setSlackBotToken('app', ${JSON.stringify(TOKENS.app)})`);
  await waitFor(() => slackPids().length > 0, 30000, 'the Slack process');
  await waitFor(() => fakeSlack.connections() === 1, 30000, 'the Socket Mode connection');
  // counted once connected: while the `bash -c` wrapper starts, its subshells carry the same argv
  const pids = slackPids();
  const viewOn = await waitFor(async () => { const v = await view(); return v.health.state === 'connected' ? v : null; }, 20000, 'health connected');
  const procEnv = environOf(pids[0]).map((e) => e.split('=')[0]).sort();
  const procArgv = cmdlineOf(pids[0]).join(' ');
  // The `/bin/bash -c` wrapper (CLOSE_INHERITED_FDS) sources the SYSTEM bashrc when its stdin is a socketpair (bash's "network connection" rule), so a few
  // distro keys (LANG, EDITOR, XDG_DATA_DIRS …) appear that main never sent: the property is that NOTHING OF MAIN'S ENVIRONMENT crosses.
  const leaked = procEnv.filter((k) => /^(ORCHESTRA_|ANTHROPIC_|CLAUDE|SECRET_|HTTPS?_PROXY|NO_PROXY|WAYLAND|SWAYSOCK|XDG_RUNTIME|XDG_CONFIG|XDG_CACHE|HOME$|DBUS|ELECTRON_OZONE)/.test(k));
  clause('on/one-process-allowlisted-env', pids.length === 1 && leaked.length === 0 && procEnv.includes('ELECTRON_RUN_AS_NODE') && procEnv.includes('PATH') && !environOf(pids[0]).some((e) => e.includes('must-not-reach')), `pids ${pids.join(',')}; main's keys that crossed: [${leaked.join(',')}]; environ keys ${procEnv.join(',')}`);
  clause('on/no-token-in-argv-or-environ', !Object.values(TOKENS).some((t) => procArgv.includes(t) || environOf(pids[0]).join('\n').includes(t)), `argv ${procArgv.slice(0, 160)}`);
  const open = fakeSlack.calls.find((c) => c.method === 'apps.connections.open');
  clause('on/connected', open?.as === 'app' && viewOn.health.state === 'connected' && viewOn.tokens.bot && viewOn.tokens.app && !JSON.stringify(viewOn).includes('xox'), `apps.connections.open authorised as ${open?.as}; health ${JSON.stringify(viewOn.health)}; the view carries no token value`);
  const stripOk = await waitFor(async () => { const x = await strip(); return x?.tone === 'ok' ? x : null; }, 15000, 'the green strip');
  clause('strip/connected-green', /Slack connecté/.test(stripOk.text) && /aucune demande/.test(stripOk.text) && stripOk.inside && stripOk.dot === 'rgb(91, 214, 139)', `strip ${JSON.stringify(stripOk)}; shot ${await shotStrip('strip-3-connected-green.png')}`);

  // the owner's mention
  const ws0 = await wsList(); const model0 = modelReqs();
  const TS1 = '1700000101.000100';
  await mention(`${SENTINEL} lance les deux commandes`, TS1);
  await waitFor(() => fakeSlack.reactionsOn(CHAN, TS1).includes('eyes') || fakeSlack.reactionsOn(CHAN, TS1).length, 20000, '👀 on the mention');
  const key1 = `${TEAM}:${CHAN}:${TS1}`;
  const fl1 = await waitFor(() => linkedThread()[key1] ?? null, 60000, 'the fil lié record');
  const ws1 = await wsList();
  const created = ws1.filter((w) => !ws0.some((o) => o.id === w.id));
  const w = created[0];
  clause('turn/one-top-level-workspace-in-default-repo', created.length === 1 && w.id === fl1.workspaceId && w.parentId === null && w.repoPath === world.repo && w.accountId === 'acc-slack' && !w.delegates, `new workspaces ${JSON.stringify(created)}; fil lié → ${fl1.workspaceId}`);
  clause('turn/default-permission-mode-and-model', (w.sdkPermissionMode ?? 'bypassPermissions') === 'bypassPermissions', `sdkPermissionMode=${w.sdkPermissionMode ?? '<unset ⇒ bypassPermissions>'} model=${w.model ?? '<default>'}`);
  await waitFor(() => fakeApi.requests.some((r) => r.type === 'model' && r.marks?.includes('slack')), 90000, 'the mention text in a model request');
  clause('turn/prompt-reached-the-real-cli', modelReqs() > model0, `fake API model requests ${model0} -> ${modelReqs()}; one carries the mention text (sentinel)`);
  await waitFor(() => fakeSlack.posts().length >= 1, 120000, 'the reply');
  await waitFor(() => fakeSlack.reactionsOn(CHAN, TS1).join() === 'white_check_mark', 30000, '👀 → ✅');
  await sleep(4000);
  const posts = fakeSlack.posts();
  clause('turn/one-reply-in-the-thread', posts.length === 1 && posts[0].channel === CHAN && posts[0].thread_ts === TS1 && posts[0].text.includes(FAKE_REPLY), `${posts.length} post(s); thread_ts ${posts[0]?.thread_ts}; text ${JSON.stringify(posts[0]?.text)}`);
  clause('turn/duration-and-mobile-link', /\d+ (s|min)/.test(posts[0].text) && posts[0].text.includes(`https://rig-box.tail-net.ts.net:8445/#w=${w.id}`), `reply ends with ${JSON.stringify(posts[0].text.split('\n').pop())}`);
  clause('turn/eyes-to-check', fakeSlack.reactionsOn(CHAN, TS1).join() === 'white_check_mark' && fakeSlack.calls.some((c) => c.method === 'reactions.add' && c.body.name === 'eyes'), `reactions on the mention, in order: ${fakeSlack.calls.filter((c) => c.method.startsWith('reactions.') && c.body.timestamp === TS1).map((c) => `${c.method.split('.')[1]}:${c.body.name}`).join(' ')}`);
  await waitFor(() => linkedThread()[key1]?.lastReplyTs, 20000, 'lastReplyTs');
  clause('turn/last-reply-recorded', !!linkedThread()[key1].lastReplyTs, `fil lié ${JSON.stringify(linkedThread()[key1])}`);
  const stripAge = await waitFor(async () => { const x = await strip(); return /dernière (à l’instant|il y a)/.test(x?.text ?? '') ? x : null; }, 15000, 'the last demande age in the strip');
  clause('strip/last-demande-age', stripAge.tone === 'ok', `strip ${JSON.stringify(stripAge)}; shot ${await shotStrip('strip-4-connected-last-demande.png')}`);
  const sr = await cdp.eval(`(() => { const r = document.querySelector('[data-slack-strip]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const dlgBefore = await cdp.eval(`!!document.querySelector('.slack-bot-settings')`);
  for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, x: sr.x, y: sr.y, button: 'left', clickCount: 1 });
  const dlgAfter = await waitFor(() => cdp.eval(`!!document.querySelector('.slack-bot-settings')`), 5000, 'Settings > Bot Slack to open');
  clause('strip/click-opens-settings', dlgBefore === false && dlgAfter === true, `settings dialog ${dlgBefore} -> ${dlgAfter}; shot ${await shotStrip('strip-5-click-opened-settings.png')}`);
  // #1139: when a wait is sent — the dialog shows the defaults, and what is typed there is what the host holds
  const waitFields = () => cdp.eval(`(() => { const q = (s) => document.querySelector('.slack-bot-settings ' + s); return { on: q('[data-sb-wait-messages]')?.checked, delay: q('[data-sb-delay]')?.value, start: q('[data-sb-quiet="quietStart"]')?.value, end: q('[data-sb-quiet="quietEnd"]')?.value }; })()`);
  const shotDialog = async (name, sel) => { await cdp.eval(`document.querySelector('.slack-bot-settings ${sel}')?.scrollIntoView({ block: 'center' })`); await sleep(300); fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, name), await cdp.shot()); return path.join(OUT, name); };
  const shown = await waitFor(async () => { const f = await waitFields(); return f.delay !== '' ? f : null; }, 5000, 'the wait settings');
  clause('wait-settings/defaults', shown.on === true && shown.delay === '0' && shown.start === '22:00' && shown.end === '08:00', `dialog ${JSON.stringify(shown)}; shot ${await shotDialog('dialog-1-wait-settings.png', '[data-sb-delay]')}`);
  await cdp.eval(`document.querySelector('.slack-bot-settings [data-sb-delay]').focus(); document.querySelector('.slack-bot-settings [data-sb-delay]').select()`);
  await cdp.send('Input.insertText', { text: '15' });
  for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  const typed = await waitFor(async () => { const v = await view(); return v.settings.waitDelayMin === 15 ? v.settings : null; }, 5000, 'the typed delay saved');
  clause('wait-settings/typed-delay-is-saved', typed.waitDelayMin === 15, `host settings ${JSON.stringify(typed)}; shot ${await shotDialog('dialog-2-wait-switch.png', '[data-sb-wait-messages]')}`);
  await cdp.eval(`window.orchestra.setSlackBot({ waitDelayMin: 0 })`);
  await cdp.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); document.querySelector('.modal-backdrop')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));`);

  // a colleague
  // #1078: a colleague is sent NOTHING — no note, no 👀, no post
  const callsBefore = nonConnectCalls(), modelBefore = modelReqs(), wsBefore = (await wsList()).length;
  await mention(`${SENTINEL} supprime tout`, '1700000102.000100', COLLEAGUE);
  await sleep(5000);
  clause('colleague/runs-nothing', (await wsList()).length === wsBefore && modelReqs() === modelBefore && nonConnectCalls() === callsBefore && Object.keys(linkedThread()).length === 1, `workspaces ${wsBefore} -> ${(await wsList()).length}; model requests ${modelBefore} -> ${modelReqs()}; Slack calls ${callsBefore} -> ${nonConnectCalls()} (nothing sent); fil lié entries ${Object.keys(linkedThread()).length}`);

  // supervise
  const old = slackPids()[0];
  process.kill(old, 'SIGKILL');
  await waitFor(() => !alive(old), 10000, 'the Slack process to die');
  const appUp = await cdp.eval(`1 + 1`);
  const pids2 = await waitFor(() => { const p = slackPids().filter((x) => x !== old); return p.length ? p : null; }, 60000, 'a restarted Slack process');
  await waitFor(() => fakeSlack.connections() === 1, 60000, 'the reconnection');
  clause('supervise/app-survives-and-process-restarts', appUp === 2 && alive(app.pid) && pids2[0] !== old, `SIGKILL ${old}: app pid ${app.pid} alive, new process ${pids2[0]}`);
  const TS2 = '1700000103.000100';
  const wsN = (await wsList()).length;
  await mention(`${SENTINEL} encore une demande`, TS2);
  await waitFor(() => fakeSlack.posts().length >= 2, 120000, 'the second reply');
  clause('supervise/answers-after-restart', (await wsList()).length === wsN + 1 && fakeSlack.posts()[1].thread_ts === TS2, `workspaces ${wsN} -> ${(await wsList()).length}; second reply in thread ${fakeSlack.posts()[1].thread_ts}`);

  // #814 — a later mention continues the fil lié
  const onThread = (ts) => fakeSlack.posts().filter((x) => x.thread_ts === ts);
  const replied = async (ts, n, what) => { await waitFor(() => onThread(TS1).length >= n, 150000, what); await sleep(1500); };
  const wsBeforeC = (await wsList()).length, modelC0 = modelReqs(), repliesC0 = onThread(TS1).length;
  const TS_C1 = '1700000201.000100';
  await mention(`${SENTINEL} deuxième demande du fil`, TS_C1, OWNER, TS1);
  await replied(TS1, repliesC0 + 1, 'the reply to the second mention');
  await waitFor(() => fakeSlack.reactionsOn(CHAN, TS_C1).join() === 'white_check_mark', 30000, '✅ on the second mention');
  clause('continue/second-mention-same-workspace', (await wsList()).length === wsBeforeC && linkedThread()[key1].workspaceId === w.id && modelReqs() > modelC0 && onThread(TS1).length === repliesC0 + 1, `workspaces ${wsBeforeC} -> ${(await wsList()).length}; fil lié still → ${linkedThread()[key1].workspaceId}; model requests ${modelC0} -> ${modelReqs()}; replies in the thread ${repliesC0} -> ${onThread(TS1).length}`);
  // two mentions in a row: the second is queued behind the first turn (sdkSend's queue) — two turns, two replies, each ✅ on its own message
  const repliesC1 = onThread(TS1).length, TS_C2 = '1700000202.000100', TS_C3 = '1700000203.000100';
  await mention(`${SENTINEL} première de deux`, TS_C2, OWNER, TS1);
  await mention(`${SENTINEL} seconde de deux`, TS_C3, OWNER, TS1);
  await replied(TS1, repliesC1 + 2, 'two replies for two queued demandes');
  await waitFor(() => [TS_C2, TS_C3].every((t) => fakeSlack.reactionsOn(CHAN, t).join() === 'white_check_mark'), 30000, '✅ on both');
  clause('continue/two-in-a-row-two-turns-two-replies', onThread(TS1).length === repliesC1 + 2 && (await wsList()).length === wsBeforeC, `replies ${repliesC1} -> ${onThread(TS1).length}; both mentions ✅; no new workspace`);
  // archived ⇒ unarchived, the SAME workspace, the demande delivered
  await cdp.eval(`window.orchestra.archiveWorkspace(${JSON.stringify(w.id)})`);
  await waitFor(async () => (await wsList()).find((x) => x.id === w.id)?.archived === true, 30000, 'the workspace to be archived');
  const modelC2 = modelReqs(), repliesC2 = onThread(TS1).length, TS_C4 = '1700000204.000100';
  await mention(`${SENTINEL} reprends`, TS_C4, OWNER, TS1);
  await replied(TS1, repliesC2 + 1, 'the reply after the unarchive');
  const wsAfterArch = await wsList();
  clause('continue/archived-is-unarchived-same-workspace', wsAfterArch.find((x) => x.id === w.id)?.archived === false && wsAfterArch.length === wsBeforeC && linkedThread()[key1].workspaceId === w.id && modelReqs() > modelC2 && fakeSlack.reactionsOn(CHAN, TS_C4).join() === 'white_check_mark', `archived → ${wsAfterArch.find((x) => x.id === w.id)?.archived}; workspaces ${wsAfterArch.length}; fil lié → ${linkedThread()[key1].workspaceId}; model requests ${modelC2} -> ${modelReqs()}; reactions ${fakeSlack.reactionsOn(CHAN, TS_C4).join()}`);
  // deleted ⇒ ONE new workspace with the whole thread, the fil lié re-pointed
  fakeSlack.setThread(CHAN, [{ ts: TS1, user: OWNER, text: `${SENTINEL} lance les deux commandes` }, { ts: '1700000150.000100', user: COLLEAGUE, text: `${THREAD_SENTINEL} le contexte d'un collègue` }, { ts: '1700000205.000100', user: OWNER, text: `${SENTINEL} refais` }]);
  await cdp.eval(`window.orchestra.deleteWorkspace(${JSON.stringify(w.id)})`);
  await waitFor(async () => !(await wsList()).some((x) => x.id === w.id), 60000, 'the workspace to be deleted');
  const wsBeforeD = await wsList(), repliesC3 = onThread(TS1).length, TS_C5 = '1700000205.000100';
  await mention(`${SENTINEL} refais`, TS_C5, OWNER, TS1);
  await waitFor(() => linkedThread()[key1]?.workspaceId && linkedThread()[key1].workspaceId !== w.id, 90000, 'the fil lié to be re-pointed');
  const newId = linkedThread()[key1].workspaceId;
  await replied(TS1, repliesC3 + 1, 'the reply from the re-created workspace');
  const wsAfterD = await wsList(), newWs = wsAfterD.find((x) => x.id === newId);
  const carried = fakeApi.requests.some((r) => r.type === 'model' && r.marks?.includes('thread'));
  clause('continue/deleted-new-workspace-with-the-whole-thread', wsAfterD.length === wsBeforeD.length + 1 && newWs?.parentId === null && newWs?.repoPath === world.repo && carried && fakeSlack.reactionsOn(CHAN, TS_C5).join() === 'white_check_mark', `workspaces ${wsBeforeD.length} -> ${wsAfterD.length}; fil lié → ${newId} (was ${w.id}); a model request carries the thread's other message: ${carried}; ✅ ${fakeSlack.reactionsOn(CHAN, TS_C5).join()}`);
  clause('continue/deleted-reply-in-the-thread-with-the-new-link', onThread(TS1).at(-1)?.text.includes(`#w=${newId}`), `last reply in the thread ends ${JSON.stringify(onThread(TS1).at(-1)?.text.split('\n').pop())}`);

  // #1232 — the app restarts in the middle of a demande's turn (the incident): the keeper and CLI live on, nobody is attached at the end
  const rowOf = async (id) => (await cdp.eval(`window.orchestra.listWorkspaces().then((l) => l.find((x) => x.id === ${JSON.stringify(id)}) ?? null)`));
  const openRow = async (id) => { const w_ = await rowOf(id); const names = [w_.spaceName, w_.name?.split(' · ').pop(), w_.branch].filter(Boolean); try { await waitFor(() => cdp.eval(`(() => { const e = [...document.querySelectorAll('.ws-item:not(.archived)')].find((x) => ${JSON.stringify(names)}.some((n) => x.textContent.includes(n))); if (!e) return false; e.click(); return true; })()`), 20000, 'the sidebar row'); } catch (e) { throw new Error(`${e.message}: names ${JSON.stringify(names)}; rows ${await cdp.eval(`JSON.stringify([...document.querySelectorAll('.ws-item')].map((x) => x.textContent.slice(0, 80)))`)}`); } };
  const toolSleeping = (marker) => fakeApi.requests.some((r) => r.type === 'model' && r.tools > 0 && newInput(r.messages).includes(marker));
  const postsBeforeR = onThread(TS1).length, TS_R = '1700000301.000100';
  await mention(`${SENTINEL} RIG-RESTART`, TS_R, OWNER, TS1);
  await waitFor(() => toolSleeping('RIG-RESTART'), 90000, 'the turn to start its command');
  await sleep(3000);
  const daemonPid = JSON.parse(fs.readFileSync(path.join(world.ohome, 'host.lock'), 'utf8')).pid;
  const down = [daemonPid, ...slackPids()];
  cdp.close();
  await closeApp(app, { label: 'the app, mid-turn' });
  await closeApp(daemonPid, { label: 'its daemon, mid-turn' });
  await waitFor(() => !alive(app.pid) && down.every((p) => !alive(p)), 30000, 'the app, its daemon and the Slack process to stop');
  const postsWhileDown = onThread(TS1).length;
  app = launchApp();
  const target2 = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((x) => x.type === 'page' && x.url.includes('dist/index.html')) || null, 60000, 'the relaunched page');
  cdp = await Cdp.connect(target2.webSocketDebuggerUrl); await cdp.send('Page.enable');
  await waitFor(() => cdp.eval(`!!window.orchestra?.slackBot`), 60000, 'the IPC again');
  await waitFor(() => onThread(TS1).length > postsBeforeR, 120000, 'the reply of the turn that outlived the restart');
  await waitFor(() => fakeSlack.reactionsOn(CHAN, TS_R).join() === 'white_check_mark', 30000, '✅ on the demande');
  await sleep(8000); // more than one sweep
  clause('restart/the-lost-turn-reply-is-posted-once', postsWhileDown === postsBeforeR && onThread(TS1).length === postsBeforeR + 1 && onThread(TS1).at(-1).text.includes('RECAP-AFTER-RESTART'), `daemon pid ${daemonPid} stopped mid-turn; thread posts ${postsBeforeR} -> ${postsWhileDown} (down) -> ${onThread(TS1).length} (8 s after the reply); last ${JSON.stringify(onThread(TS1).at(-1)?.text.split('\n')[0])}`);
  const modelP = modelReqs(), postsP = fakeSlack.posts().length;
  await openRow(newId);
  await cdp.eval(`window.orchestra.agentSdkSend(${JSON.stringify(newId)}, 'RIG-PRIVATE bah alors ?')`);
  await waitFor(() => modelReqs() > modelP, 60000, 'the private turn at the model');
  await sleep(12000);
  clause('restart/a-later-private-turn-posts-nothing', fakeSlack.posts().length === postsP, `posts ${postsP} -> ${fakeSlack.posts().length} after a turn typed in Orchestra`);

  // #1232 — a message typed in Orchestra while the demande's turn runs: that turn's answer is not the thread's to see
  const TS_M = '1700000302.000100', postsM = fakeSlack.posts().length;
  await mention(`${SENTINEL} RIG-MIXED`, TS_M, OWNER, TS1);
  await waitFor(() => toolSleeping('RIG-MIXED'), 90000, 'the turn to start its command');
  await sleep(2000);
  await cdp.eval(`window.orchestra.agentSdkSend(${JSON.stringify(newId)}, 'mon salaire reste entre nous')`);
  const noticeRow = () => cdp.eval(`(() => { const e = [...document.querySelectorAll('.av-view.active .av-notice-warning')].find((x) => x.textContent.includes('non postée')); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { text: e.textContent, inside: r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }; })()`);
  await openRow(newId);
  const before_ = await noticeRow();
  const said = await waitFor(noticeRow, 90000, 'the line in the conversation');
  await sleep(6000);
  const shotSaid = await shotStrip('private-1-not-posted-line.png');
  clause('private/nothing-posted-and-said-in-the-conversation', before_ === null && fakeSlack.posts().length === postsM && said.inside && /écrit dans Orchestra/.test(said.text), `posts ${postsM} -> ${fakeSlack.posts().length}; row ${before_} -> ${JSON.stringify(said)}; shot ${shotSaid}`);
  const stored = (await cdp.eval(`window.orchestra.agentSdkHistory(${JSON.stringify(newId)}).then((l) => l.filter((e) => e.type === 'notice' && e.text.includes('non postée')).length)`));
  clause('private/the-line-survives-a-reopened-pane', stored === 1, `history carries ${stored} such line(s)`);

  // skills named inexactly inside a sentence: the built app's real spawn reads them in the new worktree and the real CLI sends them
  const TS_SK = '1700000901.000100';
  await mention(`${SENTINEL} prends le relais, /to-ticket puis implem yolo ultracode`, TS_SK);
  const withSkills = () => fakeApi.requests.find((r) => r.type === 'model' && r.tools > 0 && JSON.stringify(r.messages ?? []).includes('RIG-BODY-TICKETS'));
  const skillReq = await waitFor(withSkills, 90000, 'the skill instructions in a model request');
  const sentText = JSON.stringify(skillReq.messages);
  const [atT, atI, atReq] = [sentText.indexOf('RIG-BODY-TICKETS'), sentText.indexOf('RIG-BODY-IMPLEMENT'), sentText.lastIndexOf('## Request (from the owner')];
  clause('skills/both-locked-skills-reach-the-model-in-order', atT > 0 && atI > atT && atReq > atI, `offsets: to-tickets ${atT}, implement ${atI}, Request ${atReq}`);
  await waitFor(() => fakeSlack.posts().some((x) => x.thread_ts === TS_SK), 120000, 'the reply of the skills demande');
  const skillPost = fakeSlack.posts().find((x) => x.thread_ts === TS_SK);
  clause('skills/the-reply-says-which-skill', skillPost.text.includes('Skill : to-tickets (lu « /to-ticket ») → implement'), `reply ${JSON.stringify(skillPost.text)}`);

  // leak scan: both tokens, EVERY file of the scratch world (secrets.json included)
  const secretsFile = path.join(storeDir, 'secrets.json');
  const hits = []; let scanned = 0;
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { if (e.name === 'node_modules') continue; walk(f); continue; } if (!e.isFile()) continue; try { if (fs.statSync(f).size > 64 * 1024 * 1024) continue; const b = fs.readFileSync(f); scanned++; if (Object.values(TOKENS).some((t) => b.includes(t))) hits.push(f); } catch { /* */ } } };
  walk(world.ohome); walk(world.fakeHome);
  const state = await cdp.eval(`window.orchestra.secretsState ? window.orchestra.secretsState() : null`).catch(() => null);
  const sealed = (() => { try { const j = JSON.parse(fs.readFileSync(secretsFile, 'utf8')); return { bot: j.slackTokens?.bot?.enc, app: j.slackTokens?.app?.enc }; } catch { return null; } })();
  clause('leak/tokens-sealed-never-clear-in-secrets-json', sealed?.bot === true && sealed?.app === true, `secrets.json slackTokens enc flags ${JSON.stringify(sealed)} (the leak scan below reads secrets.json too)`);
  clause('leak/no-token-in-any-file', hits.length === 0 && scanned > 20 && fs.existsSync(path.join(world.ohome, 'logs')), `${scanned} files scanned under the scratch ORCHESTRA_HOME + HOME, hits: ${JSON.stringify(hits)}; secrets.json ${fs.existsSync(secretsFile) ? 'present' : 'ABSENT'} (encrypted: ${state?.encrypted ?? 'n/a'})`);

  // off again
  const off = await cdp.eval(`window.orchestra.setSlackBot({ enabled: false })`);
  await waitFor(() => slackPids().length === 0, 20000, 'the Slack process to stop');
  await waitFor(() => fakeSlack.connections() === 0, 10000, 'the connection to close');
  const opens = fakeSlack.opens(); await sleep(4000);
  clause('off-again/process-gone-nothing-reconnects', off.ok && off.view.health.state === 'off' && slackPids().length === 0 && fakeSlack.opens() === opens, `health ${JSON.stringify(off.view.health)}; processes ${slackPids().length}; opens stay ${opens}`);
  const stripGone = await waitFor(async () => ((await strip()) === null ? true : null), 15000, 'the strip to go');
  clause('strip/off-again-gone', stripGone, `strip after switching off: ${JSON.stringify(await strip())}; shot ${await shotStrip('strip-6-off-again-none.png')}`);
  const sums = shots.map((f) => md5(fs.readFileSync(f)));
  clause('strip/screenshots-distinct', new Set(sums).size === sums.length, shots.map((f, k) => `${path.basename(f)} ${sums[k]}`).join('; '));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} clauses PASS${failed.length ? ` — FAILED: ${failed.map((f) => f.name).join(', ')}` : ''}`);
  exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.log(`DRIVE ERROR: ${e.stack ?? e}`);
  try { if (cdp) { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, '99-error-state.png'), await cdp.shot()); } } catch { /* */ }
} finally {
  try { cdp?.close(); } catch { /* */ }
  const mine = rigPids();
  for (const p of mine) { try { process.kill(p, 'SIGTERM'); } catch { /* */ } }
  await sleep(1500);
  for (const p of mine) { try { process.kill(p, 'SIGKILL'); } catch { /* */ } }
  console.log(`teardown: killed ${mine.length} rig process(es) by identity, ${mine.filter((p) => alive(p)).length} left; fake Slack calls ${fakeSlack.calls.length}, fake API requests ${fakeApi.requests.length}`);
  for (const k of [keyringD.pid, BUS_PID]) { try { process.kill(k, 'SIGTERM'); } catch { /* */ } }
  try { await fakeSlack.close(); await fakeApi.close?.(); } catch { /* */ }
  fs.writeFileSync(path.join(world.d, 'result.json'), JSON.stringify({ results }, null, 2));
}
process.exit(exitCode);
