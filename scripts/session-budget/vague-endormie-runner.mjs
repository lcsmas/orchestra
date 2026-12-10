// One Vague-endormie rig run (#428), INSIDE the session-budget containment (harness.mjs `runVagueArm`): Orchestra's REAL path — agent-sdk.ts `sdkSend` → the real keeper + real `claude` CLI against the
// local fake API (zero tokens) — with the PRODUCTION asleep-vague sweep (vague-endormie-host.ts: store + REAL bus roster, kernel-scope census, `deliverRelance` → `sdkStartAndDeliver` behind Admission).
// Five vagues (a coordinator + one member each) run side by side with SHORTENED delays (quiet 10 s, process bound 45 s); the rig observes what the fleet observes: did the COORDINATOR get a turn, which, how
// many. The kernel scope is the one thing not real (a FAKE cgroup tree fed every 100 ms from a REAL /proc scan of the scripts' sessions). `cfg.vague=false` is the control arm: never started.
// Last stdout line: `{"vague": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, arm, mutant = null, vague = true, timeoutMs = 280_000 } = cfg;
const VS = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const QUIET_MS = 10_000;
const PROCESS_MS = 45_000;
const HERE = path.join(REPO, 'scripts', 'session-budget');

const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const orchHome = path.join(root, 'orchestra');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('vague-endormie-runner: cfg.live is absent or empty — refusing to run without the scratch guard\'s live list');
for (const [label, p] of [['HOME', home], ['ORCHESTRA_HOME', orchHome], ['CLAUDE_CONFIG_DIR', cfgDir]]) assertScratch(label, p, root, cfg.live);
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(orchHome, { recursive: true });
process.env.HOME = home;
process.env.ORCHESTRA_HOME = orchHome;
process.env.CLAUDE_CONFIG_DIR = cfgDir;

const UID = process.getuid();
const cgRoot = path.join(root, 'cgroup');
const slice = path.join(cgRoot, 'user.slice', `user-${UID}.slice`, `user@${UID}.service`, 'app.slice');
fs.mkdirSync(slice, { recursive: true });
assertScratch('ORCHESTRA_CGROUP_ROOT', cgRoot, root, cfg.live);
process.env.ORCHESTRA_CGROUP_ROOT = cgRoot;
delete process.env.ORCHESTRA_MEMORY_SCOPE_PREFIX;
delete process.env.ORCHESTRA_RELANCE;

if (mutant) register(pathToFileURL(`${HERE}/mutants.mjs`).href, { parentURL: import.meta.url, data: { mutant } });

const { startFakeApi } = await import(`${HERE}/fake-anthropic-api.mjs`);
const sigDir = path.join(root, 'sig');
fs.mkdirSync(sigDir, { recursive: true });

// what each member's model does on its prompt: `PROMPT-LAUNCH` = launch N detached scripts and end; `PROMPT-SLEEP` = a FOREGROUND command that keeps the turn running for a while
const PLAN = {};
const scriptCmd = (mark, k) => {
  const d = path.join(sigDir, `ws-impl-${mark}`);
  return `setsid sh -c ': VAGSCRIPT-${mark}-${k}; echo $$ > ${d}/pid-${k}; while [ ! -e ${d}/rel-${k} ]; do sleep 0.2; done' </dev/null >/dev/null 2>&1 &`;
};
const launchCommand = (mark) => {
  const lines = [];
  for (let k = 1; k <= PLAN[mark].scripts; k++) lines.push(scriptCmd(mark, k));
  lines.push('sleep 0.6', 'echo launched');
  return lines.join('\n');
};

const lastUser = (msgs) => JSON.stringify([...(msgs ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '');
const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    const last = lastUser(rec.messages);
    if (last.includes('[orchestra] Relance')) return { text: 'REPLY-RELANCE' };
    if (last.includes('tool_result')) return { text: 'REPLY-DONE' };
    if (/PROMPT-BG MARK-f/.test(last)) return { toolUse: { name: 'Bash', input: { command: 'timeout 220 tail -f /dev/null', description: 'a background task of the session', run_in_background: true } } };
    // a turn that stays `running` on a SLOW model reply — no tool in flight (a long foreground command is itself a task the CLI tracks, which protects the vague on its own)
    const slow = /PROMPT-SLOW MARK-([a-z0-9]+) SECS-(\d+)/.exec(last);
    if (slow) return { text: 'REPLY-SLOW', delayMs: Number(slow[2]) * 1000 };
    const mark = /PROMPT-LAUNCH MARK-([a-z0-9]+)/.exec(last)?.[1];
    if (mark && PLAN[mark]) return { toolUse: { name: 'Bash', input: { command: launchCommand(mark), description: 'launch detached scripts' } } };
    return { text: 'REPLY' };
  },
});
if (api.proxyUrl !== process.env.HTTPS_PROXY || process.env.NODE_USE_ENV_PROXY !== '1') {
  throw new Error(`vague-endormie-runner: not routed through the recording proxy (HTTPS_PROXY=${process.env.HTTPS_PROXY}, proxy=${api.proxyUrl})`);
}
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: 'sk-ant-api03-vague-rig-fake-key-not-real',
  HTTPS_PROXY: api.proxyUrl, HTTP_PROXY: api.proxyUrl, https_proxy: api.proxyUrl, http_proxy: api.proxyUrl,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
});

const keeperSrc = path.join(REPO, 'dist-electron', 'keeper.js');
if (!fs.existsSync(keeperSrc)) throw new Error('dist-electron/keeper.js missing — run `pnpm run build:keeper` (harness.ensureBuilt does)');
fs.mkdirSync(path.join(orchHome, 'bin'), { recursive: true });
fs.copyFileSync(keeperSrc, path.join(orchHome, 'bin', 'keeper.js'));

const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
// In the app the status dot and the idle clock are fed by the per-worktree HOOK scripts (UserPromptSubmit / PreToolUse / PostToolUse / Stop → events spool → `applyAgentEvent`); the rig installs no hooks, so the
// same lifecycle is derived from the SDK events the real CLI session emits and handed to the SAME funnel (activity.ts `applyAgentEvent`) — status `running` for a turn in flight, the idle clock stamped on every event.
const turnRunning = new Set();
let applyEvt = null;
function feedHooks(wsId, ev) {
  if (!applyEvt) return;
  try {
    if (ev.type === 'turn-end') { turnRunning.delete(wsId); applyEvt(wsId, 'stop', undefined); return; }
    if (!turnRunning.has(wsId) && ['user-message', 'block-start', 'text-delta', 'thinking-start', 'tool-use'].includes(ev.type)) { turnRunning.add(wsId); applyEvt(wsId, 'submit', undefined); }
    if (ev.type === 'tool-use') applyEvt(wsId, 'pretool', ev.name, undefined, undefined, ev.toolUseId);
    if (ev.type === 'tool-result') applyEvt(wsId, 'posttool', undefined, undefined, undefined, ev.toolUseId);
  } catch { /* the rig's feed must never break the session */ }
}
const turnEnds = new Map();
let errorEvent = null;
initPlatform({
  kind: 'headless-vague-rig',
  broadcast: (channel, wsId, ev) => {
    if (channel !== 'agent:event' || !ev) return;
    if (ev.type === 'turn-end') turnEnds.set(wsId, (turnEnds.get(wsId) ?? 0) + 1);
    if (ev.type === 'error' && !errorEvent) errorEvent = ev;
    feedHooks(wsId, ev);
  },
  broadcastPtyData: () => {}, canBroadcast: () => true, isFocused: () => false, hasAttachedUi: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => orchHome, getLogsDir: () => `${orchHome}/logs`, getAppVersion: () => '0.0.0-vague-rig',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const keeper = await import(`${REPO}/src/main/keeper-client.ts`);
const sdkDelivery = await import(`${REPO}/src/main/sdk-delivery.ts`);
const bus = await import(`${REPO}/src/main/bus.ts`);
const vagueHost = await import(`${REPO}/src/main/vague-endormie-host.ts`);
const vagueMod = await import(`${REPO}/src/main/vague-endormie.ts`);
const { getLastActivity } = await import(`${REPO}/src/main/hibernation-activity.ts`);
({ applyAgentEvent: applyEvt } = await import(`${REPO}/src/main/activity.ts`));
// #847: HOST_ROLE=hostd — this process IS the daemon of the scratch home (`fleetHost: 'daemon'` seeded BEFORE the store loads, then the daemon's own entry); the rig's measured sweep is re-seated below
const hostRole = process.env.HOST_ROLE === 'hostd' ? 'hostd' : 'app';
const hostLib = await import(`${REPO}/scripts/lib/host-role.mjs`);
if (hostRole === 'hostd') hostLib.seedFleetHost(path.join(orchHome, 'orchestra', 'store.json'), 'daemon');
await store.load?.();
bus.initBus(); // the REAL bus file under the scratch ORCHESTRA_HOME: the roster's released / waiting / held reads are the shipped queries
let daemon = null;
if (hostRole === 'hostd') {
  try {
    if (process.env.HOST_CLIENT === 'attached') throw new hostLib.HostdAbsent('HOST_CLIENT=attached needs the app attach protocol (#457), which this tree does not have');
    daemon = await hostLib.enterHostdInProcess({ repo: REPO, home: orchHome });
  } catch (e) {
    console.log(JSON.stringify({ vague: { arm, hostRole, ...(e instanceof hostLib.HostdAbsent ? { hostVoid: e.message } : { error: `daemon start: ${String(e?.stack ?? e)}` }) } }));
    process.exit(0);
  }
  hostLib.armStopAt(hostRole);
}

const deadline = Date.now() + timeoutMs;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wsIds = [];
const dirOf = (id) => path.join(sigDir, id); // per WORKSPACE: a coordinator's scope never holds its member's scripts

async function makeWs(id, over = {}) {
  const dir = path.join(root, `repo-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# vague rig\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: dir });
  await store.upsertWorkspace({ id, name: id, kind: 'scratch', repoPath: '', worktreePath: dir, status: 'idle', createdAt: Date.now() - 3600_000, hasInput: true, ...over });
  fs.mkdirSync(dirOf(id), { recursive: true });
  wsIds.push(id);
}

// ── the fake kernel (as in relance-runner): a scope per workspace holding the processes of its detached scripts' sessions (REAL /proc scan) ──
const scopeUnit = (id) => `orchestra-ws-${id}-aaaaaa.scope`;
function sessionsOf(id) {
  const d = dirOf(id);
  const sids = [];
  for (const n of fs.readdirSync(d)) {
    if (!n.startsWith('pid-')) continue;
    const v = Number(fs.readFileSync(path.join(d, n), 'utf8').trim());
    if (Number.isInteger(v) && v > 0) sids.push(v);
  }
  return sids;
}
function procsInSessions(sids) {
  const want = new Set(sids);
  const out = [];
  if (want.size === 0) return out;
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const st = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
      if (f[0] !== 'Z' && want.has(Number(f[3]))) out.push(Number(name));
    } catch { /* gone */ }
  }
  return out;
}
const listedEver = new Map();
function feedKernel() {
  for (const id of wsIds) {
    let pids = [];
    try { pids = procsInSessions(sessionsOf(id)); } catch { /* dir gone */ }
    const dir = path.join(slice, scopeUnit(id));
    if (pids.length === 0) { fs.rmSync(dir, { recursive: true, force: true }); continue; }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'cgroup.procs'), pids.join('\n') + '\n');
    listedEver.set(id, Math.max(listedEver.get(id) ?? 0, pids.length));
  }
}
const kernel = setInterval(() => { try { feedKernel(); } catch { /* next tick */ } }, 100);

const pidOf = (id, k) => Number(fs.readFileSync(path.join(dirOf(id), `pid-${k}`), 'utf8').trim());
const alive = (pid) => { try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st.slice(st.lastIndexOf(')') + 2)[0] !== 'Z'; } catch { return false; } };
async function waitFor(fn, ms) {
  const until = Math.min(deadline, Date.now() + ms);
  while (Date.now() < until) { if (await fn()) return true; await sleep(100); }
  return !!(await fn());
}

/** What a COORDINATOR observes: model requests of the real CLI whose last user message is a Relance about THIS vague (its member's task text), and the turns that ended in its own conversation. */
const vagueTurns = (v) => api.requests.filter((r) => r.type === 'model' && r.tools > 0 && lastUser(r.messages).includes('[orchestra] Relance — your vague is asleep') && lastUser(r.messages).includes(`TASK-${v}`));
/** The Relance as the CLI sent it (the last user message carries the system reminders first; cut at the header). */
const relanceText = (rec) => { if (!rec) return null; const t = lastUser(rec.messages); const i = t.indexOf('[orchestra] Relance'); return i < 0 ? null : t.slice(i, i + 2400); };
const coordTurnEnds = (v) => turnEnds.get(`ws-ops-${v}`) ?? 0;
const lastActAge = (id) => Date.now() - (getLastActivity(id) ?? 0);

async function runTurn(id, prompt) {
  const want = (turnEnds.get(id) ?? 0) + 1;
  await sdk.sdkSend(id, prompt);
  if (!(await waitFor(() => (turnEnds.get(id) ?? 0) >= want || errorEvent, 60_000)) || errorEvent) throw new Error(`turn of ${id} never ended${errorEvent ? `: ${errorEvent.message}` : ''}`);
}
async function launch(v, scripts) {
  const id = `ws-impl-${v}`;
  PLAN[v] = { scripts };
  await runTurn(id, `PROMPT-LAUNCH MARK-${v} go`);
  if (!(await waitFor(() => fs.readdirSync(dirOf(`ws-impl-${v}`)).filter((n) => n.startsWith('pid-')).length >= scripts, 10_000))) throw new Error(`${id}: the Bash tool did not launch ${scripts} detached script(s)`);
}

const out = { arm, mutant, vague, hostRole, quietMs: QUIET_MS, processMs: PROCESS_MS, vagues: {} };
let error = null;
try {
  // a: idle member with a task, nothing alive.   b: same + a live detached script (protects < 45 s, then is named).   c: a member whose turn runs for a while (active).
  // d: its task is finished (worker_done on the REAL bus, not re-tasked).   e: a hand-made workspace under the coordinator, no dispatched task.
  // f: the member ends its turn on a `run_in_background` command — a task its CLI session tracks (no detached process the census could see).
  // g: a coordinator with NO parent (the human's conversation) — the vague is declared, its coordinator is never told. The others are OPS under a LEAD.
  await makeWs('ws-lead', { name: 'lead', status: 'idle', ownsRun: true });
  for (const v of VS) {
    await makeWs(`ws-ops-${v}`, { name: `ops-${v}`, status: 'idle', ownsRun: true, ...(v === 'g' ? {} : { parentId: 'ws-lead' }) });
    await makeWs(`ws-impl-${v}`, { name: `impl-${v}`, parentId: `ws-ops-${v}`, ...(v === 'e' ? {} : { lastTask: `TASK-${v}: finish the ${v} fix and push` }) });
  }
  await launch('a', 0);
  await launch('b', 1);
  await launch('d', 0);
  await launch('e', 0);
  await launch('g', 0);
  await runTurn('ws-impl-f', 'PROMPT-BG MARK-f go');
  out.fBackgroundTaskAtStart = await waitFor(() => sdkDelivery.sdkHasBackgroundTasks('ws-impl-f'), 15_000);
  // d reported done and was not re-tasked: a POSITIVE completion marker on the real bus
  bus.send(bus.getBus(), { runId: 'ws-ops-d', sender: 'ws-impl-d', recipient: 'ws-ops-d', kind: 'worker_done', body: 'done' });
  await waitFor(() => (listedEver.get('ws-impl-b') ?? 0) >= 1, 5_000);
  out.scriptAliveAtStart = alive(pidOf('ws-impl-b', 1));

  // the production deps, with the delivery observed: how long each member had been QUIET when its coordinator was told (the delay is pinned on the real path)
  const deliverAge = {};
  const vagueDeps = {
    ...vagueHost.productionVagueDeps,
    bounds: () => ({ quietMs: QUIET_MS, processMs: PROCESS_MS }),
    rosterTrusted: () => true, // the rig's scratch store is fresh on purpose (production: store.loadedFromDisk)
    deliver: (id, text) => {
      const v = id.replace('ws-ops-', '');
      if (!(v in deliverAge)) deliverAge[v] = lastActAge(`ws-impl-${v}`);
      return vagueHost.productionVagueDeps.deliver(id, text);
    },
  };
  out.deliverAgeMs = deliverAge;
  // hostd: the daemon's start list already runs the production sweep (10-minute delays) — stop it and re-seat the rig's shortened one (the control arm leaves it stopped); the rest of the daemon's services keep running
  if (hostRole === 'hostd') { vagueMod.stopVagueEndormie(); vagueMod.__resetVagueEndormieForTests(); }
  if (vague) vagueMod.startVagueEndormie(vagueDeps, 2_000);
  const t0 = Date.now();
  // c: a member turn that stays `running` for 26 s on a slow model reply — no tool in flight
  PLAN.c = { scripts: 0 };
  turnRunning.add('ws-impl-c');
  applyEvt('ws-impl-c', 'submit', undefined); // the UserPromptSubmit hook of the app (the rig installs none): the turn is running from its first second
  await sdk.sdkSend('ws-impl-c', 'PROMPT-SLOW MARK-c SECS-26 go');
  await waitFor(() => store.getWorkspace('ws-impl-c')?.status === 'running', 15_000);

  if (!vague) {
    // CONTROL: the mechanism never runs. Long enough for every vague to have been quiet past the delay AND for b's process bound to lapse; nobody may get a turn.
    await sleep(PROCESS_MS + 25_000);
    for (const v of VS) out.vagues[v] = { relances: vagueTurns(v).length, coordinatorTurnEnds: coordTurnEnds(v) };
    out.finalQuietAgeMs = Object.fromEntries(VS.map((v) => [v, lastActAge(`ws-impl-${v}`)]));
    out.bScriptAlive = alive(pidOf('ws-impl-b', 1));
    throw new Error('__control_done__');
  }
  // a falls asleep ⇒ its coordinator is told (once). Wait for it, then for b / d / e to have been quiet LONGER than the delay, and sample
  const aTold = await waitFor(() => coordTurnEnds('a') >= 1, 60_000);
  await waitFor(() => lastActAge('ws-impl-b') > QUIET_MS + 2_000 && lastActAge('ws-impl-d') > QUIET_MS + 2_000 && lastActAge('ws-impl-e') > QUIET_MS + 2_000 && lastActAge('ws-impl-f') > QUIET_MS + 2_000 && lastActAge('ws-impl-g') > QUIET_MS + 2_000 && lastActAge('ws-impl-c') > QUIET_MS + 7_000, 40_000); // c: silent for well beyond the delay (a coordinator told at the delay would be told by now) while its turn still runs
  out.sample = {
    aTold,
    cStatus: store.getWorkspace('ws-impl-c')?.status,
    cRunningForMs: Date.now() - t0,
    quietAgeMs: { b: lastActAge('ws-impl-b'), d: lastActAge('ws-impl-d'), e: lastActAge('ws-impl-e') },
    turns: Object.fromEntries(VS.map((v) => [v, vagueTurns(v).length])),
    bScriptAlive: alive(pidOf('ws-impl-b', 1)),
    fBackgroundTask: sdkDelivery.sdkHasBackgroundTasks('ws-impl-f'),
    quietAgeF: lastActAge('ws-impl-f'),
    quietAgeG: lastActAge('ws-impl-g'),
    quietAgeC: lastActAge('ws-impl-c'),
    // deliveries ATTEMPTED so far (a coordinator's session start takes seconds before its model request exists — a count of requests alone would miss a Relance already on its way)
    delivered: Object.keys(deliverAge),
  };
  out.aView = vagueMod.asleepVagues().find((x) => x.runId === 'ws-ops-a') ?? null;
  out.aText = relanceText(vagueTurns('a')[0]);
  out.gView = vagueMod.asleepVagues().find((x) => x.runId === 'ws-ops-g') ?? null;
  out.aCoordinatorSessionLive = sdkDelivery.sdkSessionLive('ws-ops-a');

  // c's turn ends ⇒ it was active the whole time; THEN it falls quiet ⇒ its coordinator is told
  await waitFor(() => store.getWorkspace('ws-impl-c')?.status !== 'running', 40_000);
  out.cTurnEndedAtMs = Date.now() - t0;
  out.cToldAfterQuiet = await waitFor(() => coordTurnEnds('c') >= 1, 40_000);
  // b: the script (alive, no agent activity) protects the vague until PROCESS_MS of inactivity, then is NAMED
  out.bToldAfterBound = await waitFor(() => coordTurnEnds('b') >= 1, PROCESS_MS + 30_000);
  out.bText = relanceText(vagueTurns('b')[0]);
  out.bQuietAgeAtTold = lastActAge('ws-impl-b');
  // f: the tracked background task protects the same way, then is NAMED (a task the census cannot see)
  out.fToldAfterBound = await waitFor(() => coordTurnEnds('f') >= 1, PROCESS_MS + 30_000);
  out.fText = relanceText(vagueTurns('f')[0]);
  out.fBackgroundTaskAtTold = sdkDelivery.sdkHasBackgroundTasks('ws-impl-f');
  out.fQuietAgeAtTold = lastActAge('ws-impl-f');
  // a stays ONE Relance for the whole episode: wait two more delays
  await sleep(2 * QUIET_MS + 3_000);
  out.aBeforeResume = vagueTurns('a').length;
  out.aEpisodeStillOpen = vagueMod.asleepVagues().some((x) => x.runId === 'ws-ops-a' && x.declaredAt === out.aView?.declaredAt);
  // a RESTART of the app (the sweep's module state gone, its file kept): the episode already nudged is not nudged again, whatever the restart does to the clocks
  const declaredAtBefore = out.aView?.declaredAt;
  vagueMod.stopVagueEndormie();
  vagueMod.__resetVagueEndormieForTests();
  vagueMod.startVagueEndormie(vagueDeps, 2_000);
  await sleep(2 * QUIET_MS + 3_000);
  out.aAfterRestart = vagueTurns('a').length;
  out.aEpisodeKeptAcrossRestart = vagueMod.asleepVagues().some((x) => x.runId === 'ws-ops-a' && x.declaredAt === declaredAtBefore && x.relance === 'sent');
  out.restartRelancesElsewhere = Object.fromEntries(['b', 'c', 'f'].map((v) => [v, vagueTurns(v).length]));
  // a member of a resumes: the episode ENDS; it falls quiet again ⇒ a NEW episode ⇒ the coordinator is told a second time
  await runTurn('ws-impl-a', 'PROMPT-LAUNCH MARK-a again');
  await sleep(2_500);
  out.aEpisodeEndedByResume = !vagueMod.asleepVagues().some((x) => x.runId === 'ws-ops-a' && x.declaredAt === out.aView?.declaredAt);
  out.aSecondEpisodeTold = await waitFor(() => vagueTurns('a').length >= 2, QUIET_MS + 30_000);
  await sleep(QUIET_MS + 3_000);
  out.aFinal = vagueTurns('a').length;
  for (const v of VS) out.vagues[v] = { relances: vagueTurns(v).length, coordinatorTurnEnds: coordTurnEnds(v) };
  out.counters = vagueMod.vagueCounters();
  out.finalQuietAgeMs = Object.fromEntries(VS.map((v) => [v, lastActAge(`ws-impl-${v}`)]));
} catch (e) {
  if (!String(e?.message ?? e).includes('__control_done__')) error = String(e?.stack ?? e);
}

clearInterval(kernel);
// the daemon is still the host at the end of the run (identity + socket): a daemon stopped mid-rig reads RED here, whatever else the arms saw
if (daemon) out.daemon = await hostLib.witness(daemon);
vagueMod.stopVagueEndormie?.();
for (const id of wsIds) {
  try { for (const n of fs.readdirSync(dirOf(id))) if (n.startsWith('pid-')) fs.writeFileSync(path.join(dirOf(id), `rel-${n.slice(4)}`), ''); } catch { /* none */ }
}
for (const id of wsIds) {
  try {
    keeper.forbidKeeperLaunch(id);
    const tree = keeper.snapshotKeeperTree(id);
    await sdk.sdkStop?.(id).catch?.(() => {});
    await keeper.killKeeper(id, 'vague-rig-teardown').catch(() => {});
    await keeper.killKeeperTree(id, tree, 'vague-rig-teardown').catch(() => {});
  } catch (e) {
    error = error ?? `teardown: ${String(e?.stack ?? e)}`;
  }
}
await api.stop().catch(() => {});
bus.closeBus();
if (error) out.error = error;
console.log(JSON.stringify({ vague: out }));
process.exit(0);
