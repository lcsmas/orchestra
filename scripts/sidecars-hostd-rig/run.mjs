#!/usr/bin/env node
// #844 (B8) — the sidecars rig: Slack bot, Accès mobile and the « Mise à jour disponible » monitor with the DAEMON as the only host (no app, no window).
//   pnpm run test:sidecars-hostd [-- --app <dir>/orchestra] [--arms a,b] [--base <scratch>]
// REAL path, zero tokens: the PACKAGED app (rebuilt from THIS tree unless --app) started with ORCHESTRA_ROLE=hostd + fleetHost=daemon inside a headless sway (scripts/e2e-contained-rig.sh), scratch
// ORCHESTRA_HOME / HOME, the REAL slack-bot / acces-mobile processes + `claude` CLI against a FAKE Slack (src/slack-bot/fake-slack.ts) and a scripted fake Anthropic API. Every `SC-ARM <name> PASS|FAIL`.
//   slack        criterion 1  a fake-Slack demande starts a workspace and is answered in the thread — no app, no window
//   phone        criterion 2  `/api/workspaces` lists and `/api/send` reaches the member as the human — no app
//   update       criterion 3  the update monitor ticked (`orchestra bus-status` reads « available ») — the strip's state a client reads on its next attach
//   off          criterion 4  every setting off ⇒ no sidecar process, nothing connects, `bus-status` says off
//   stopstart    criterion 4+5 stop the daemon ⇒ the SAME slack + phone steps fail (must-FAIL), nothing left running; start it ⇒ both answer again
//   locked       criterion 5  Slack tokens stored but undecryptable (a keyring that is not open) ⇒ no process, `bus-status` reads « jetons Slack manquants »
// Exit: 0 every arm passed · 1 an arm FAILED · 3 VOID (host below the bar, tooling missing).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { initBase, preflight, startApi, makeRig, seedRuns, startBusReader, census, kindOf, teardown, runCli, say, sleep, textOf } from '../pause-canary/lib.mjs';
import { fleetSpec } from '../pause-canary/ids.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const REAL_HOME = os.userInfo().homedir;
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const ALL_ARMS = ['slack', 'phone', 'update', 'off', 'stopstart', 'locked'];
const ARMS = opt('arms', ALL_ARMS.join(',')).split(',');
const BASE = path.resolve(opt('base', path.join(REAL_HOME, '.cache', 'sidecars-hostd-rig')));

// ───────────────────────────── outer: build the packaged app, then run the inner drive inside the contained rig ─────────────────────────────
if (!process.env.RIG_DIR) {
  const sh = (cmd, a, o = {}) => spawnSync(cmd, a, { cwd: REPO, encoding: 'utf8', maxBuffer: 64 << 20, ...o });
  const mem = Number(/MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1]) / 1048576;
  for (const t of ['sway', 'swaymsg', 'python3']) if (sh('which', [t]).status !== 0) { say(`SIDECARS-RIG: VOID — \`${t}\` not on PATH`); process.exit(3); }
  if (mem < 4 && process.env.PC_IGNORE_HOST !== '1') { say(`SIDECARS-RIG: VOID — MemAvailable ${mem.toFixed(1)} GB < 4`); process.exit(3); }
  const claudeBin = [path.join(REAL_HOME, '.local/bin/claude'), ...String(process.env.PATH ?? '').split(':').map((d) => path.join(d, 'claude'))].find((c) => fs.existsSync(c));
  if (!claudeBin) { say('SIDECARS-RIG: VOID — no `claude` CLI found'); process.exit(3); }
  const srcStamp = () => { // rebuild what you exec: a stale bundle reproduces perfectly. Uncommitted app source is NEVER reused.
    const paths = ['src', ':(exclude)src/**/*.test.ts', 'package.json', 'pnpm-lock.yaml', 'vite.config.ts', 'vite.cli.config.ts', 'vite.keeper.config.ts', 'scripts/after-pack-check.cjs'];
    const dirty = sh('git', ['status', '--porcelain', '-uall', '--', ...paths]).stdout.trim();
    return crypto.createHash('sha256').update('sidecars1' + sh('git', ['ls-files', '-s', '--', ...paths]).stdout + (dirty ? `dirty-${Date.now()}` : '')).digest('hex').slice(0, 12);
  };
  const ensureApp = () => {
    if (opt('app', null)) return path.resolve(opt('app'));
    const dir = path.join(BASE, 'apps', `src-${srcStamp()}`);
    if (fs.existsSync(path.join(dir, 'orchestra'))) { say(`app: reusing ${dir} (source stamp unchanged)`); return path.join(dir, 'orchestra'); }
    say(`app: building the PACKAGED app from ${REPO} …`);
    for (const [c, a] of [['pnpm', ['run', 'build:bus-abi']], ['pnpm', ['run', 'build:bundles']], ['npx', ['electron-builder', '--dir']]]) {
      if (c === 'pnpm' && a[1] === 'build:bundles') for (const d of ['dist', 'dist-electron', 'release']) fs.rmSync(path.join(REPO, d), { recursive: true, force: true });
      const r = sh(c, a); if (r.status !== 0) { say(`SIDECARS-RIG: VOID — ${c} ${a.join(' ')} failed: ${(r.stdout + r.stderr).slice(-400)}`); process.exit(3); }
    }
    const unpacked = fs.readdirSync(path.join(REPO, 'release')).find((d) => /-unpacked$/.test(d));
    if (!unpacked) { say('SIDECARS-RIG: VOID — electron-builder produced no *-unpacked dir'); process.exit(3); }
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    sh('cp', ['-a', '--reflink=auto', path.join(REPO, 'release', unpacked), dir]);
    return path.join(dir, 'orchestra');
  };
  const appBin = ensureApp();
  fs.mkdirSync(path.join(BASE, 'rigs'), { recursive: true }); fs.mkdirSync(path.join(BASE, 'pin-cfg'), { recursive: true });
  const child = spawn('bash', [path.join(REPO, 'scripts', 'e2e-contained-rig.sh'), process.execPath, '--no-warnings', '--experimental-strip-types', fileURLToPath(import.meta.url), '--app', appBin, '--claude', claudeBin, '--base', BASE, '--arms', ARMS.join(',')],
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
  const { startFakeSlack } = await import('../../src/slack-bot/fake-slack.ts');
  const am = await import('../../src/shared/acces-mobile.ts');
  const { readTokenIn } = await import('../../src/main/acces-mobile-token.ts');
  const { ACCT_A } = await import('../pause-canary/lib.mjs');
  const SC = (k, v) => say(`SC ${k} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  const OWNER = 'U0OWNER01', CHAN = 'C0CHANNEL1', LOGIN = 'rig@mobile.test';
  const TOKENS = { bot: 'xoxb-1111-secret-bot-token-AAAA', app: 'xapp-1-secret-app-token-BBBB' };
  const REPLY = 'Réponse du faux modèle pour Slack';
  const waitFor = async (f, ms, step = 200) => { const t0 = Date.now(); for (;;) { const v = await f(); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(step); } };
  const rd = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
  const swayWindowsOf = (pid) => { try { return (execFileSync('swaymsg', ['-t', 'get_tree'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', SWAYSOCK: process.env.SWAYSOCK, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } }).match(new RegExp(`"pid": ${pid}\\b`, 'g')) ?? []).length; } catch (e) { return `n/a ${e}`; } };
  const probe = (target) => new Promise((resolve) => { const s = net.createConnection(target); const t = setTimeout(() => { s.destroy(); resolve('unknown'); }, 2000); s.once('connect', () => { clearTimeout(t); s.destroy(); resolve('live'); }); s.once('error', (e) => { clearTimeout(t); resolve(e.code ?? 'error'); }); });

  // a tiny « published versions » server for the update monitor (ORCHESTRA_CLAUDE_RELEASES_URL): every path answers 99.0.0
  const releases = await new Promise((res) => { const s = (async () => (await import('node:http')).createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/plain' }); r.end('99.0.0\n'); }))(); s.then((srv) => srv.listen(0, '127.0.0.1', () => res(srv))); });
  const releasesUrl = `http://127.0.0.1:${releases.address().port}`;

  /** One world = scratch home + fake API + fake Slack + the daemon's store (fleetHost=daemon, the settings under test) + the Slack tokens file. */
  async function newWorld(label, { slack = true, phone = true, tokens = 'plain' } = {}) {
    const spec = fleetSpec(1);
    const humanTexts = [];
    const api = await startApi({ decide: ({ messages }) => { humanTexts.push(messages.slice(-3).map((m) => textOf(m.content)).join('\n')); return { text: REPLY }; } });
    const fake = await startFakeSlack(TOKENS);
    const repo = path.join(BASE, `h-${label}`, 'repo');
    const rig = await makeRig({
      label, spec, apiUrl: api.url, appBin: APP, claudeBin: CLAUDE,
      storeExtra: {
        fleetHost: 'daemon',
        repos: [{ path: repo, name: 'sidecars-rig', defaultBranch: 'master', accountId: ACCT_A }],
        slackBot: { enabled: slack, slackUserId: OWNER, defaultRepo: repo },
        accesMobile: { enabled: phone, allowedLogin: LOGIN, tailnetHost: 'rig-box.tail-net.ts.net', servePort: 8445 },
      },
    });
    seedRuns(rig, REPO, 'none');
    // The tokens file the daemon reads. `plain` = stored without a keyring (readable); `undecryptable` = ciphertext this home's keyring cannot open (what a daemon started before any login finds).
    if (tokens !== 'none') {
      const one = (v) => (tokens === 'plain' ? { value: v, enc: false } : { value: crypto.randomBytes(48).toString('base64'), enc: true });
      fs.writeFileSync(path.join(rig.H, 'userData/orchestra/secrets.json'), JSON.stringify({ slackTokens: { bot: one(TOKENS.bot), app: one(TOKENS.app) } }), { mode: 0o600 });
    }
    const baseEnv = {
      PATH: `${rig.H}/bin:/usr/local/bin:/usr/bin:/bin`, HOME: path.join(rig.H, 'home'), XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, LANG: 'C.UTF-8',
      WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY, SWAYSOCK: process.env.SWAYSOCK ?? '', ELECTRON_OZONE_PLATFORM_HINT: 'wayland', ORCHESTRA_OZONE: 'wayland', ORCHESTRA_OZONE_RELAUNCHED: '1',
      ORCHESTRA_HOME: rig.H, CLAUDE_CONFIG_DIR: rig.cfg,
    };
    const cli = (who, args, o = {}) => runCli(rig, { ...baseEnv }, who, args, o);
    const hash = crypto.createHash('sha256').update(rig.H).digest('hex').slice(0, 12);
    const amDir = path.join(rig.H, 'acces-mobile');
    const sock = () => am.accesMobileSocketPath(am.pickSocketDir(process.env.XDG_RUNTIME_DIR, fs.statSync, process.getuid(), amDir), hash);
    return { spec, api, fake, rig, baseEnv, cli, humanTexts, repo, amDir, sock };
  }
  function startDaemon(W, tag = 'hostd') {
    const logf = path.join(W.rig.H, `${tag}-${Date.now()}.log`);
    const env = { ...W.baseEnv, ORCHESTRA_SELF_TUNE_CMD: '/bin/true', ORCHESTRA_ROLE: 'hostd', ORCHESTRA_SLACK_API_BASE: W.fake.apiBase, ORCHESTRA_CLAUDE_RELEASES_URL: releasesUrl };
    const p = spawn(W.rig.appBin, ['--ozone-platform=wayland'], { cwd: W.rig.H, env, stdio: ['ignore', fs.openSync(logf, 'w'), fs.openSync(logf, 'a')], detached: true });
    const exited = new Promise((r) => p.once('exit', (c, s) => r({ code: c, signal: s })));
    return { p, logf, exited };
  }
  // SIGTERM goes to the MAIN pid only (the daemon's own stop path); a group SIGTERM also kills Chromium's GPU child → FATAL abort that hangs the exit. SIGKILL takes the group.
  const stopDaemon = (h, sig = 'SIGTERM') => { try { process.kill(sig === 'SIGKILL' ? -h.p.pid : h.p.pid, sig); } catch { /* gone */ } };
  const hostUp = (W, ms = 90000) => waitFor(async () => { const t = rd(path.join(W.rig.H, 'sock')); return t && fs.existsSync(t.trim()) && (await probe(t.trim())) === 'live'; }, ms, 250);
  // The children do not carry ORCHESTRA_HOME in their environ (so `census` cannot see them): match the installed bundle path under THIS home in /proc/*/cmdline.
  const sidecarProcs = (W, file) => { const needle = path.join(W.rig.H, 'bin', file); const out = []; for (const d of fs.readdirSync('/proc')) { if (!/^\d+$/.test(d)) continue; try { if (fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').split('\0').includes(needle)) out.push(Number(d)); } catch { /* gone */ } } return out; };
  const slackProcs = (W) => sidecarProcs(W, 'slack-bot.js');
  const phoneProcs = (W) => sidecarProcs(W, 'acces-mobile.js');
  const busStatus = async (W) => (await W.cli(W.spec.lead, ['bus-status'], { run: W.spec.lead })).out;
  const storeWorkspaceIds = (W) => { try { return JSON.parse(rd(path.join(W.rig.H, 'userData/orchestra/store.json'))).workspaces.map((w) => w.id); } catch { return []; } };
  /** the phone's HTTP over its 0600 unix socket, with the Tailscale identity + token a real client sends */
  const phoneReq = (W, method, p, body) => new Promise((resolve) => {
    const token = readTokenIn(W.amDir);
    const headers = { 'Tailscale-User-Login': LOGIN, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) };
    const r = (async () => (await import('node:http')).request({ socketPath: W.sock(), path: p, method, headers }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b })); }))();
    r.then((q) => { q.on('error', (e) => resolve({ status: 0, error: e.code ?? String(e) })); q.setTimeout(15000, () => q.destroy(new Error('timeout'))); q.end(body ? JSON.stringify(body) : undefined); });
  });
  let ts = 1700000000;
  /** criterion 1's step: the owner's mention → a workspace and ONE reply in that thread. Returns what was observed. */
  async function slackStep(W, text) {
    const t = `${++ts}.000100`;
    const before = storeWorkspaceIds(W), posts0 = W.fake.posts().length;
    let delivered = true;
    try { await W.fake.deliver(W.fake.mention({ user: OWNER, channel: CHAN, text: `<@U0BOT0001> ${text}`, ts: t })); } catch { delivered = false; }
    const reply = await waitFor(() => W.fake.posts().slice(posts0).find((p) => p.thread_ts === t), delivered ? 90000 : 6000, 500);
    const newWs = storeWorkspaceIds(W).filter((id) => !before.includes(id));
    return { delivered, answered: !!reply && reply.text.includes(REPLY), newWorkspaces: newWs.length };
  }
  /** criterion 2's step: the phone lists the workspaces and sends as the human. */
  async function phoneStep(W, marker) {
    const list = await phoneReq(W, 'GET', '/api/workspaces');
    const ids = list.status === 200 ? (JSON.parse(list.body).workspaces ?? []).map((w) => w.id) : [];
    const id = W.spec.workers[0].id;
    const send = list.status === 200 ? await phoneReq(W, 'POST', `/api/send?id=${id}`, { text: marker }) : { status: 0 };
    const reached = send.status === 200 ? !!(await waitFor(() => W.humanTexts.some((x) => x.includes(marker)), 90000, 500)) : false;
    return { listStatus: list.status, listError: list.error, lists: ids.includes(id), sendStatus: send.status, reachedMember: reached };
  }
  async function done(W, ...hs) { for (const h of hs) { stopDaemon(h); await Promise.race([h.exited, sleep(15000)]); } const left = (await teardown(W.rig, null)).length; await W.api.stop(); await W.fake.close(); return left; }

  const results = [];
  const arm = async (name, fn) => {
    if (!ARMS.includes(name)) return;
    say(`\n== arm ${name} ==`);
    let verdict;
    try { verdict = await fn(); } catch (e) { verdict = { ok: false, error: String(e?.stack ?? e).slice(0, 600) }; }
    SC(`${name}.verdict`, verdict);
    say(`SC-ARM ${name} ${verdict.ok ? 'PASS' : 'FAIL'}`);
    results.push({ name, ok: !!verdict.ok });
  };
  const noApp = (W, hd) => { const apps = census(W.rig).filter((p) => kindOf(p) === 'app' && !/--type=/.test(p.cmd)); return { onlyTheDaemon: apps.length === 1 && apps[0].pid === hd.p.pid, swayWindows: swayWindowsOf(hd.p.pid) }; };

  await arm('slack', async () => {
    const W = await newWorld('slack', { phone: false });
    const hd = startDaemon(W);
    const up = await hostUp(W);
    const conn = await waitFor(() => W.fake.connections() === 1, 60000, 500);
    const na = noApp(W, hd);
    const step = await slackStep(W, 'run the two commands on main');
    const slackProcsSeen = slackProcs(W).length;
    SC('slack.step', { ...step, ...na, slackProcs: slackProcsSeen });
    const left = await done(W, hd);
    return { ok: !!up && !!conn && na.onlyTheDaemon && na.swayWindows === 0 && slackProcsSeen === 1 && step.answered && step.newWorkspaces >= 1 && left === 0, left };
  });

  await arm('phone', async () => {
    const W = await newWorld('phone', { slack: false });
    const hd = startDaemon(W);
    const up = await hostUp(W);
    const listening = await waitFor(() => fs.existsSync(W.sock()), 60000, 500);
    const na = noApp(W, hd);
    const step = await phoneStep(W, `phone-hello-${crypto.randomBytes(3).toString('hex')}`);
    const phoneProcsSeen = phoneProcs(W).length;
    SC('phone.step', { ...step, ...na, phoneProcs: phoneProcsSeen });
    const left = await done(W, hd);
    return { ok: !!up && !!listening && na.onlyTheDaemon && na.swayWindows === 0 && phoneProcsSeen === 1 && step.listStatus === 200 && step.lists && step.sendStatus === 200 && step.reachedMember && left === 0, left };
  });

  await arm('update', async () => {
    const W = await newWorld('update', { slack: false, phone: false });
    const hd = startDaemon(W);
    const up = await hostUp(W);
    const out = await waitFor(async () => { const o = await busStatus(W); return /claude update: available \(\S+ → 99\.0\.0\)/.test(o) ? o : null; }, 90000, 2000);
    const shown = (out ?? (await busStatus(W))).split('\n').filter((l) => /sidecars|slack:|phone:|claude update:/.test(l));
    SC('update.bus-status', shown);
    const left = await done(W, hd);
    return { ok: !!up && !!out && /sidecars \(hosted by the daemon\):/.test(out) && left === 0, shown, left };
  });

  await arm('off', async () => {
    const W = await newWorld('off', { slack: false, phone: false });
    const hd = startDaemon(W);
    const up = await hostUp(W);
    await sleep(12000); // a feature that is off would have spawned by now
    const out = await busStatus(W);
    const r = { slackProcs: slackProcs(W).length, phoneProcs: phoneProcs(W).length, slackOpens: W.fake.opens(), slackConnections: W.fake.connections(), phoneSocket: fs.existsSync(W.sock()), offLines: out.split('\n').filter((l) => /^\s+(slack|phone):/.test(l)) };
    SC('off.state', r);
    const left = await done(W, hd);
    return { ok: !!up && r.slackProcs === 0 && r.phoneProcs === 0 && r.slackOpens === 0 && r.slackConnections === 0 && !r.phoneSocket && r.offLines.join('|').includes('slack: off') && r.offLines.join('|').includes('phone: off') && left === 0, ...r, left };
  });

  await arm('stopstart', async () => {
    const W = await newWorld('stopstart');
    const hd = startDaemon(W, 'hostd1');
    const up = await hostUp(W);
    await waitFor(() => W.fake.connections() === 1, 60000, 500);
    const ctlSlack = await slackStep(W, 'first demande, host up');
    const ctlPhone = await phoneStep(W, `phone-up-${crypto.randomBytes(3).toString('hex')}`);
    SC('stopstart.control', { ctlSlack, ctlPhone });
    const tStop = Date.now(); stopDaemon(hd); const ex = await Promise.race([hd.exited, sleep(30000).then(() => 'STILL-RUNNING')]); const stopMs = Date.now() - tStop;
    if (ex === 'STILL-RUNNING') { stopDaemon(hd, 'SIGKILL'); await hd.exited; }
    await sleep(4000);
    const gone = { slackProcs: slackProcs(W).length, phoneProcs: phoneProcs(W).length, slackConnections: W.fake.connections() };
    // must-FAIL: the SAME two steps, host stopped — both must read red
    const downSlack = await slackStep(W, 'second demande, host stopped');
    const downPhone = await phoneStep(W, `phone-down-${crypto.randomBytes(3).toString('hex')}`);
    SC('stopstart.stopped', { exit: ex, stopMs, ...gone, downSlack, downPhone });
    const hd2 = startDaemon(W, 'hostd2'); // starting the daemon restarts the enabled sidecars
    const up2 = await hostUp(W);
    await waitFor(() => W.fake.connections() === 1, 60000, 500);
    const backSlack = await slackStep(W, 'third demande, host restarted');
    const backPhone = await phoneStep(W, `phone-back-${crypto.randomBytes(3).toString('hex')}`);
    SC('stopstart.restarted', { backSlack, backPhone });
    const left = await done(W, hd2);
    const ctlOk = ctlSlack.answered && ctlPhone.reachedMember;
    const readsRed = !downSlack.answered && downSlack.newWorkspaces === 0 && downPhone.listStatus !== 200 && !downPhone.reachedMember;
    return { ok: !!up && !!up2 && ex !== 'STILL-RUNNING' && ctlOk && readsRed && gone.slackProcs === 0 && gone.phoneProcs === 0 && gone.slackConnections === 0 && backSlack.answered && backPhone.reachedMember && left === 0, ctlOk, readsRed, left };
  });

  await arm('locked', async () => {
    const W = await newWorld('locked', { phone: false, tokens: 'undecryptable' });
    const hd = startDaemon(W);
    const up = await hostUp(W);
    const out = await waitFor(async () => { const o = await busStatus(W); return /slack: disconnected — jetons Slack manquants/.test(o) ? o : null; }, 60000, 2000);
    const r = { slackProcs: slackProcs(W).length, slackOpens: W.fake.opens(), line: (out ?? (await busStatus(W))).split('\n').find((l) => /slack:/.test(l)) ?? null };
    SC('locked.state', r);
    const left = await done(W, hd);
    return { ok: !!up && !!out && r.slackProcs === 0 && r.slackOpens === 0 && left === 0, ...r, left };
  });

  releases.close();
  const bad = results.filter((r) => !r.ok);
  say(`\nSIDECARS-RIG ${bad.length ? 'FAIL' : 'PASS'} arms=${results.length} failed=[${bad.map((r) => r.name).join(',')}]`);
  process.exit(bad.length ? 1 : 0);
}
