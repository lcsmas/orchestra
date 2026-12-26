// #1048 — each mécanisme fired through its REAL path (store, bus, sessions, host code) with the host's own feature counting started; one arm per process.
// Only the edges a test cannot own are faked: the `claude` stream (query factory), the kernel-scope census, the host's memory reading, the clock.
// Run: node --experimental-strip-types --import ./scripts/.r2-register.mjs scripts/e2e-feature-mechanisms.mjs <arm>   (E2E_HOME = scratch dir)

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARM = process.argv[2];
const root = process.env.E2E_HOME ?? path.join(os.homedir(), '.cache', 'e2e-feature-mechanisms', ARM);
if (!process.env.E2E_KEEP) fs.rmSync(root, { recursive: true, force: true });
const HOME = path.join(root, '.orchestra');
fs.mkdirSync(path.join(HOME, 'inbox'), { recursive: true });
process.env.ORCHESTRA_HOME = HOME;
process.env.HOME = root;
process.env.ORCHESTRA_HIBERNATE_AFTER_MS = '200';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(25); } return false; };

const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
initPlatform({
  kind: 'headless-e2e-1048', broadcast: (ch, ...a) => { if (process.env.E2E_TRACE && ch === 'agent:event') console.error('EV', JSON.stringify(a).slice(0, 200)); }, broadcastPtyData: () => true, canBroadcast: () => true,
  isFocused: () => false, hasAttachedUi: () => false, notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {}, getUserDataDir: () => root, getLogsDir: () => `${root}/logs`,
  getAppVersion: () => '0.0.0-e2e1048', getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
// a store really read from disk, as on a running host (the host's destructive passes judge nobody otherwise)
if (!fs.existsSync(path.join(root, 'orchestra', 'store.json'))) {
  fs.mkdirSync(path.join(root, 'orchestra'), { recursive: true });
  fs.writeFileSync(path.join(root, 'orchestra', 'store.json'), JSON.stringify({ workspaces: [], repos: [] }));
}
await store.load();
const guard = await import(`${REPO}/src/main/memory-guard.ts`);
let memBytes = 16 * 1024 ** 3;
guard.__rebuildMemoryGuardForTests({ schedule: () => ({}), cancel: () => {} }, () => memBytes).start();

const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const delivery = await import(`${REPO}/src/main/sdk-delivery.ts`);
const busMod = await import(`${REPO}/src/main/bus.ts`);
const busRuns = await import(`${REPO}/src/main/bus-runs.ts`);
const activity = await import(`${REPO}/src/main/activity.ts`);
const spool = await import(`${REPO}/src/main/events-spool.ts`);
const fm = await import(`${REPO}/src/main/feature-mechanisms.ts`);
const { DEFAULT_BUS_SWITCHES } = await import(`${REPO}/src/shared/bus-switches.ts`);

let skew = 0;
const clock = () => Date.now() + skew;
if (ARM === 'unwritable') fs.mkdirSync(path.join(HOME, 'feature-usage.sqlite'));
if (!process.env.E2E_NO_COUNTING) fm.startFeatureMechanisms({ home: HOME, now: clock, sweepMs: 3_600_000 });
const figures = (feature) => fm.mechanismFigures(HOME, feature, 90);
const rows = () => {
  const out = {};
  for (const f of ['veille', 'reveil', 'relance', 'vague-endormie', 'auto-reprise', 'quota-resume', 'end-notice', 'admission', 'memory-cap', 'docker-limits', 'auto-restarts']) {
    const v = figures(f);
    if (v.firings) out[f] = v;
  }
  return out;
};
const sources = async () => {
  const { openFeatureStore } = await import(`${REPO}/src/main/feature-store.ts`);
  return openFeatureStore(HOME).prepare('SELECT feature, source FROM firings ORDER BY id').all();
};

// ── The fake `claude` stream: each turn ends the way `turnResult` says ────────────────────────────────────────────────
let turnResult = 'success'; // 'success' | 'error' | 'limit'
const sent = [];
/** A live CLI also runs its UserPromptSubmit hook for every prompt it takes; the arms that leave the hooks to the CLI set this. */
let cliHooks = false;
sdk.__setQueryFactoryForTests(({ prompt, options }) => {
  const wsId = path.basename(options?.cwd ?? '');
  const queue = [];
  let wake = () => {};
  void (async () => {
    try { for await (const m of prompt) { sent.push(JSON.stringify(m?.message?.content ?? '')); queue.push(1); wake(); } } catch { /* torn down */ }
  })();
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'system', subtype: 'init', session_id: 's1048', tools: [], slash_commands: [] };
      for (;;) {
        while (queue.length === 0) await new Promise((r) => { wake = r; });
        queue.shift();
        if (cliHooks) { hook(wsId, 'submit'); await sleep(500); }
        await sleep(60);
        const kind = turnResult;
        if (kind === 'limit') yield { type: 'rate_limit_event', session_id: 's1048', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
        // an API failure is a `success` result with is_error and its HTTP status (429 = the usage limit)
        yield { type: 'result', subtype: 'success', session_id: 's1048', is_error: kind !== 'success', ...(kind === 'success' ? {} : { api_error_status: kind === 'limit' ? 429 : 400 }),
          num_turns: 1, duration_ms: 1, total_cost_usd: 0, result: kind === 'success' ? 'done' : 'boom' };
      }
    },
    interrupt: async () => {}, setModel: async () => {}, setPermissionMode: async () => {}, mcpServerStatus: async () => ({}),
    supportedCommands: async () => [], supportedModels: async () => [], getContextUsage: async () => { await new Promise(() => {}); },
  };
});

// help.ts first, as the CLI entry does: feature-cmd ⇄ help is an import cycle since #1050
const featureCmd = async () => { await import(`${REPO}/src/cli/help.ts`); return import(`${REPO}/src/cli/feature-cmd.ts`); };
const addWs = async (id, extra = {}) => {
  const dir = path.join(root, 'wt', id);
  fs.mkdirSync(dir, { recursive: true });
  await store.upsertWorkspace({ id, name: id, kind: 'scratch', repoPath: '', worktreePath: dir, branch: id, status: 'idle', createdAt: Date.now() - 3_600_000, hasInput: false, ...extra });
};
/** The hooks a live CLI writes: the events spool, tailed by the real tailer. */
let seq = 0;
const hook = (ws, event, tool) => {
  fs.mkdirSync(spool.getEventsDir(), { recursive: true });
  fs.appendFileSync(path.join(spool.getEventsDir(), `${ws}.jsonl`), `${JSON.stringify({ seq: ++seq, event, ...(tool ? { tool } : {}) })}\n`);
};
spool.startEventsSpool();
const sweep = () => fm.sweepFeatureMechanisms(HOME);
const openBus = () => { const { initBus, getBus } = busMod; initBus(); return getBus(); };
const startRun = (db, id, extra = {}) => busRuns.startRun(db, { id, kind: 'mission', coordinator: id, ...extra }, { ...DEFAULT_BUS_SWITCHES, wake: true, pause: true });

async function bootWake(ws = 'w1') {
  const wake = await import(`${REPO}/src/main/bus-wake.ts`);
  await addWs(ws);
  const db = openBus();
  startRun(db, 'run-1');
  wake.__resetBusWakeForTests();
  wake.__setBusReaderForTests(() => db);
  wake.setWakeRoster(() => [{ reader: ws, wakeable: true, runId: 'run-1' }]);
  wake.setWakeDeliver((w, t) => delivery.sdkStartAndDeliver(w, t));
  wake.__freezeSwitchForTests(() => true);
  return { db, wake, send: async () => { busMod.send(db, { runId: 'run-1', sender: 'ops', kind: 'dispatch', body: 'hello', recipient: ws }); await wake.sweepBusWake(); } };
}

const arms = {
  // Réveil: turn + action inside the window
  async reveil_effect() {
    const b = await bootWake();
    await b.send();
    hook('w1', 'submit'); hook('w1', 'pretool', 'Bash');
    await until(() => figures('reveil').effect === 1);
    return {};
  },
  // Réveil followed by nothing (and, `turn_only`, by a turn with no action)
  async reveil_nothing() {
    const b = await bootWake();
    await b.send();
    const beforeExpiry = figures('reveil');
    skew = 11 * 60_000; sweep();
    return { beforeExpiry };
  },
  async reveil_turn_only() {
    const b = await bootWake();
    await b.send();
    hook('w1', 'submit'); await sleep(700);
    skew = 11 * 60_000; sweep();
    return {};
  },
  // Réveil whose window is open when the host stops: run again with `after_restart` on the same home
  async reveil_left_pending() {
    const b = await bootWake();
    await b.send();
    return { pending: figures('reveil') };
  },
  async after_restart() {
    skew = 11 * 60_000; sweep(); // past the window: still not a failure
    return {};
  },

  async veille(comeBack) {
    await addWs('v1');
    await delivery.sdkStartAndDeliver('v1', 'first turn');
    await sleep(500);
    await store.upsertWorkspace({ ...store.getWorkspace('v1'), status: 'idle', autoUnread: false, sdkPendingPrompts: [] });
    const hib = await import(`${REPO}/src/main/hibernation.ts`);
    await sleep(300);
    const hibernated = await hib.sweepHibernation();
    const atVeille = figures('veille');
    turnResult = comeBack;
    await delivery.sdkStartAndDeliver('v1', 'come back');
    await until(() => figures('veille').effect + figures('veille').noEffect === 1);
    return { hibernated, atVeille };
  },
  veille_ok: () => arms.veille('success'),
  veille_error: () => arms.veille('error'),

  async quota(comeBack) {
    await addWs('q1', { sdkSessionId: 's1048' });
    const pq = await import(`${REPO}/src/main/prompt-queue.ts`);
    await activity.markStoppedOnUsageLimit('q1', Date.now() - 60_000);
    turnResult = comeBack;
    cliHooks = true;
    await pq.__tickForTests();
    await until(() => figures('quota-resume').effect + figures('quota-resume').noEffect === 1);
    return { marker: store.getWorkspace('q1')?.lastStopReason ?? null, sent: sent.length };
  },
  quota_goes_on: () => arms.quota('success'),
  // the same resume when the member had a prompt queued: the queue delivers it (on a fresh usage reading), and THAT is the resume
  async quota_queued() {
    fs.writeFileSync(path.join(root, 'orchestra', 'usage.json'), JSON.stringify({ fiveHour: { utilization: 1, resetsAt: null }, sevenDay: { utilization: 1, resetsAt: null }, fetchedAt: Date.now() + 60_000 }));
    await addWs('q1', { sdkSessionId: 's1048', queuedPrompts: [{ id: 'p', text: 'carry on', queuedAt: Date.now() - 7_200_000 }] });
    const pq = await import(`${REPO}/src/main/prompt-queue.ts`);
    await activity.markStoppedOnUsageLimit('q1', Date.now() - 60_000);
    cliHooks = true;
    await pq.__tickForTests();
    await until(() => figures('quota-resume').effect === 1);
    return { sent: sent.length, left: store.getWorkspace('q1')?.queuedPrompts?.length ?? 0 };
  },
  // the human presses « Send now » before the auto flush; a later, unrelated queued prompt is auto-flushed
  async quota_manual_send() {
    fs.writeFileSync(path.join(root, 'orchestra', 'usage.json'), JSON.stringify({ fiveHour: { utilization: 1, resetsAt: null }, sevenDay: { utilization: 1, resetsAt: null }, fetchedAt: Date.now() + 60_000 }));
    await addWs('q1', { sdkSessionId: 's1048', queuedPrompts: [{ id: 'p', text: 'carry on', queuedAt: Date.now() + 3_600_000 }] });
    const pq = await import(`${REPO}/src/main/prompt-queue.ts`);
    await activity.markStoppedOnUsageLimit('q1', Date.now() - 60_000);
    cliHooks = true;
    await pq.__tickForTests(); // hands the resume over to the queue; a prompt newer than the usage reading is not flushed
    const handed = store.getWorkspace('q1')?.lastStopReason ?? null;
    await pq.flushQueuedPrompts('q1', { force: true });
    await until(() => sent.length === 1);
    await store.upsertWorkspace({ ...store.getWorkspace('q1'), queuedPrompts: [{ id: 'later', text: 'unrelated', queuedAt: Date.now() - 7_200_000 }] });
    await pq.__tickForTests();
    await until(() => sent.length === 2);
    return { handed, sent: sent.length };
  },
  quota_same_limit: () => arms.quota('limit'),

  async reprise(comeBack) {
    await addWs('lead', { kind: 'scratch' });
    await addWs('m1', { parentId: 'lead', sdkSessionId: 's1048' });
    const db = openBus();
    startRun(db, 'lead');
    const host = await import(`${REPO}/src/main/pause-auto-host.ts`);
    host.startPauseAuto();
    await activity.markStoppedOnUsageLimit('m1', Date.now() - 3_600_000);
    await sleep(50);
    const paused = db.prepare("SELECT paused_at FROM runs WHERE id='lead'").get();
    host.pauseAutoDeps().now = () => Date.now() + 3_600_000; // past the wait for the Pause trap (not started here)
    const evaluated = await host.evaluatePausedRuns();
    const atReprise = figures('auto-reprise');
    hook('m1', 'submit');
    await sleep(700);
    if (comeBack === 'limit') await activity.markStoppedOnUsageLimit('m1', Date.now() + 3_600_000);
    else { skew = 11 * 60_000; sweep(); }
    return { wasPaused: !!paused?.paused_at, evaluated, atReprise };
  },
  reprise_goes_on: () => arms.reprise('success'),
  reprise_same_limit: () => arms.reprise('limit'),

  async avis() {
    await addWs('p1');
    await addWs('b1', { parentId: 'p1', noAgent: true });
    const db = openBus();
    startRun(db, 'p1');
    // the route the Boucle's own loop takes when it stops: its `end` request to the host, vouched by its session key
    const identity = await import(`${REPO}/src/main/session-identity-host.ts`);
    identity.registerSessionKey('b1', 'key-of-b1');
    const wiring = await import(`${REPO}/src/main/fanout-acceptance-wiring.ts`);
    const ended = await wiring.dispatchFanoutAcceptanceRequest({ op: 'end', run: 'b1', from: 'b1', key: 'key-of-b1', exit: 0, reason: '' });
    sweep();
    const unread = figures('end-notice');
    const lot = busMod.check(db, 'p1', 'p1');
    sweep();
    const taken = figures('end-notice');
    busMod.ack(db, 'p1', 'p1', lot.delivery.id);
    sweep();
    return { ended: ended.ok, error: undefined, unread, taken };
  },

  async relance() {
    await addWs('lead');
    await addWs('m1', { parentId: 'lead', lastTask: 'do it' });
    startRun(openBus(), 'lead');
    const host = await import(`${REPO}/src/main/nudge-host.ts`);
    const relance = await import(`${REPO}/src/main/nudge.ts`);
    let alive = true;
    let t = Date.now();
    const deps = { ...host.productionNudgeDeps, now: () => t, census: () => (alive ? [{ pid: 4242, ppid: 1, startTicks: 1, comm: 'sleep', cmd: 'sleep 100' }] : []) };
    await relance.sweepNudge(deps);
    t += 30_000;
    alive = false;
    await relance.sweepNudge(deps);
    t += 60_000;
    const fired = await relance.sweepNudge(deps);
    hook('m1', 'submit'); hook('m1', 'pretool', 'Bash');
    await until(() => figures('relance').effect === 1);
    return { fired };
  },

  async vague() {
    await addWs('lead');
    await addWs('ops', { parentId: 'lead', ownsRun: true });
    await addWs('m1', { parentId: 'ops', lastTask: 'do it' });
    const db = openBus();
    startRun(db, 'lead');
    startRun(db, 'ops', { kind: 'vague', parentRunId: 'lead' });
    hook('m1', 'submit'); hook('m1', 'stop'); // the vague has lived this run (else: dormant, never declared)
    await until(() => store.getWorkspace('m1')?.status === 'idle' && !!store.getWorkspace('m1')?.lastTurnStartAt);
    const host = await import(`${REPO}/src/main/asleep-wave-host.ts`);
    const mod = await import(`${REPO}/src/main/asleep-wave.ts`);
    let t = Date.now();
    const deps = { ...host.productionWaveDeps, now: () => t, census: () => [], bounds: () => ({ processMs: 1, quietMs: 1, humanMs: 10 ** 12 }), persist: undefined, rosterTrusted: () => true };
    const told = [...(await mod.sweepWavesNow(deps))];
    t += 3 * 60 * 60_000;
    told.push(...(await mod.sweepWavesNow(deps)));
    hook('m1', 'submit');
    await until(() => figures('vague-endormie').effect === 1);
    return { told };
  },

  // a memory Pause, then memory comes back: the host's own Reprise
  async memory_reprise(again) {
    await addWs('lead');
    await addWs('m1', { parentId: 'lead', sdkSessionId: 's1048' });
    const db = openBus();
    startRun(db, 'lead');
    const host = await import(`${REPO}/src/main/pause-memory-host.ts`);
    memBytes = 256 * 1024 ** 2;
    guard.sampleMemoryGuardNow();
    const imposed = host.reconcileMemoryPauseNow().imposed;
    host.memoryPauseDeps().now = () => Date.now() + 3_600_000; // past the wait for the Pause trap (not started here)
    memBytes = 16 * 1024 ** 3;
    guard.sampleMemoryGuardNow();
    const lifted = host.reconcileMemoryPauseNow().lifted;
    const atReprise = figures('auto-reprise');
    if (again) {
      memBytes = 256 * 1024 ** 2;
      guard.sampleMemoryGuardNow();
      host.reconcileMemoryPauseNow();
    } else {
      hook('m1', 'submit');
      await sleep(700);
      skew = 11 * 60_000;
      sweep();
    }
    return { imposed, lifted, atReprise };
  },
  memory_goes_on: () => arms.memory_reprise(false),
  memory_paused_again: () => arms.memory_reprise(true),

  async admission() {
    await addWs('lead');
    await addWs('m1', { parentId: 'lead' });
    openBus();
    memBytes = 1024 ** 3; // 1 GB available: under the Admission threshold
    guard.sampleMemoryGuardNow();
    const aw = await import(`${REPO}/src/main/admission-wake.ts`);
    const held = await aw.wakeHeldForMemory(store.getWorkspace('m1'), async () => {}, { site: 'resume' });
    const again = await aw.wakeHeldForMemory(store.getWorkspace('m1'), async () => {}, { site: 'flush' });
    return { held, again };
  },

  // Plafond mémoire + Docker limits (a container killed at its limit): the keeper writes its notice file, the host drains it.
  async plafond_and_oom() {
    await addWs('m1');
    openBus();
    const notice = await import(`${REPO}/src/main/memory-notice.ts`);
    const keeper = await import(`${REPO}/src/main/keeper-client.ts`);
    const { appendMemNotice } = await import(`${REPO}/src/shared/mem-notice-file.ts`);
    const { dockerOomRecord } = await import(`${REPO}/src/shared/docker-oom.ts`);
    notice.startMemoryNotices({ getWorkspace: (id) => store.getWorkspace(id), patchWorkspace: async (id, p) => store.upsertWorkspace({ ...store.getWorkspace(id), ...p }), emitLive: () => {}, sendToCoordinator: () => 'sent', resolveRunId: () => 'r', log: { info: () => {}, warn: () => {} } }, { onMemoryKill: keeper.onMemoryKill, onMemorySoft: keeper.onMemorySoft });
    fs.mkdirSync(keeper.keeperDir(), { recursive: true });
    const file = keeper.memNoticeFilePath('m1');
    appendMemNotice(file, { kind: 'kill', seq: 1, at: Date.now(), level: 'hard', command: 'node big.js', pid: 1, rssBytes: 1, candidates: [], unit: 'orchestra-m1.scope', hardBytes: 1 });
    appendMemNotice(file, dockerOomRecord('m1', 2, { id: 'abc', name: 'web', at: Date.now() }, 1));
    keeper.drainMemNotices('m1');
    keeper.drainMemNotices('m1'); // a second drain delivers nothing new
    await until(() => figures('memory-cap').firings === 1 && figures('docker-limits').firings === 1);
    await sleep(200);
    return {};
  },

  // Docker limits (a create refused for budget): the keeper's relay over a fake daemon → the keeper's firing file → the host's drain.
  async docker_refusal() {
    const { createDockerRelay } = await import(`${REPO}/src/keeper/docker-relay.ts`);
    const { appendKeeperFiring } = await import(`${REPO}/src/keeper/feature-firing.ts`);
    const { startFakeDaemon } = await import(`${REPO}/src/keeper/fake-docker-daemon.ts`);
    const { dockerLimitsFor } = await import(`${REPO}/src/shared/docker-limits.ts`);
    const daemon = await startFakeDaemon(path.join(root, 'd.sock'), { trackCreates: true });
    const limits = dockerLimitsFor({ capHardBytes: 1024 ** 3, hostTotalBytes: 64 * 1024 ** 3, cpus: 8, env: {} });
    const relay = createDockerRelay({ sockPath: path.join(root, 'r.sock'), upstream: path.join(root, 'd.sock'), ws: 'm1', run: 'r', log: () => {}, limits, onFiring: (kind) => appendKeeperFiring(fm.keeperFiringsFile(HOME), kind, () => {}) });
    await relay.start();
    const http = await import('node:http');
    const create = () => new Promise((resolve, reject) => {
      const body = JSON.stringify({ Image: 'x', HostConfig: { Memory: 1024 ** 3 } });
      const req = http.request({ socketPath: path.join(root, 'r.sock'), method: 'POST', path: '/v1.47/containers/create', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end(body);
    });
    const statuses = [await create(), await create()]; // the first takes the whole 1 GB budget, the second is refused
    relay.stop();
    await daemon.close();
    sweep();
    return { statuses };
  },

  async restarts() {
    await addWs('s1');
    await delivery.sdkStartAndDeliver('s1', 'first turn');
    await sleep(300);
    const wd = await import(`${REPO}/src/main/session-watchdog.ts`);
    await wd.recycleSession('s1', 'wedged (test)');
    return {};
  },

  // the host has started counting and nothing has fired
  async counted() {
    const cmd = await featureCmd();
    const report = JSON.parse(cmd.runFeatureCommand(['report', '--json'], { home: HOME, now: () => Date.now() }).stdout);
    return { since: report.features.filter((f) => f.mechanism).map((f) => [f.id, f.countedSince]), today: new Date().toISOString().slice(0, 10) };
  },
  // a store that cannot be written: the Réveil still happens, the report says something was not written
  async unwritable() {
    const b = await bootWake();
    await b.send();
    await until(() => sent.length === 1);
    const cmd = await featureCmd();
    const report = JSON.parse(cmd.runFeatureCommand(['report', '--json'], { home: HOME, now: () => Date.now() }).stdout);
    return { delivered: sent.length, gaps: report.gaps.length };
  },
  // the report over one Réveil with its effect, one without, one still pending — and, after `reveil_left_pending` on the same home, one unknown
  async report() {
    const b = await bootWake('w2');
    const again = async () => {
      b.wake.__resetBusWakeForTests();
      b.wake.__setBusReaderForTests(() => b.db);
      b.wake.setWakeRoster(() => [{ reader: 'w2', wakeable: true, runId: 'run-1' }]);
      b.wake.setWakeDeliver((w, t) => delivery.sdkStartAndDeliver(w, t));
      b.wake.__freezeSwitchForTests(() => true);
      await b.send();
    };
    await b.send();
    hook('w2', 'submit'); hook('w2', 'pretool', 'Bash');
    await until(() => figures('reveil').effect === 1);
    await again();
    skew = 11 * 60_000; sweep(); skew = 0;
    await again();
    const cmd = await featureCmd();
    const text = cmd.runFeatureCommand(['report'], { home: HOME, now: () => Date.now() }).stdout;
    const json = JSON.parse(cmd.runFeatureCommand(['report', '--json'], { home: HOME, now: () => Date.now() }).stdout);
    return { text, json: json.features.find((f) => f.id === 'reveil') };
  },
};

let out = {};
try {
  if (!arms[ARM]) throw new Error(`unknown arm ${ARM}`);
  out = await arms[ARM]();
  await sleep(100);
  console.log(JSON.stringify({ arm: ARM, ...out, rows: rows(), sources: ARM === 'unwritable' ? [] : await sources() }));
  process.exit(0);
} catch (e) {
  console.error(e);
  console.log(JSON.stringify({ arm: ARM, error: String(e?.stack ?? e), rows: rows() }));
  process.exit(1);
}
