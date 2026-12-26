// One in-flight-rig run (#1214), INSIDE the session-budget containment (harness.mjs `runInFlightArm`): Orchestra's REAL path —
// agent-sdk.ts `sdkSend` / `sdkQueueRemove` / `sdkQueueEdit` / `sdkRestart`, the real keeper and the real `claude` CLI, against the
// local fake API (zero tokens). What the MODEL received is read off the fake API; what the HUMAN sees, off the `agent:event` stream.
// Each scenario runs in its own workspace (its own session). Last stdout line: `{"inFlight": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, arm, mutant = null, only = null } = cfg;
const HERE = path.join(REPO, 'scripts', 'session-budget');

const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const orchHome = path.join(root, 'orchestra');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('in-flight-runner: cfg.live is absent or empty — refusing to run without the scratch guard\'s live list');
for (const [label, p] of [['HOME', home], ['ORCHESTRA_HOME', orchHome], ['CLAUDE_CONFIG_DIR', cfgDir]]) assertScratch(label, p, root, cfg.live);
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(orchHome, { recursive: true });
process.env.HOME = home;
process.env.ORCHESTRA_HOME = orchHome;
process.env.CLAUDE_CONFIG_DIR = cfgDir;

if (mutant) register(pathToFileURL(`${HERE}/mutants.mjs`).href, { parentURL: import.meta.url, data: { mutant } });

const { startFakeApi } = await import(`${HERE}/fake-anthropic-api.mjs`);

const repoDir = path.join(root, 'repo');
fs.mkdirSync(path.join(repoDir, '.claude', 'commands'), { recursive: true });
fs.writeFileSync(path.join(repoDir, 'README.md'), '# in-flight rig\n');
fs.writeFileSync(path.join(repoDir, '.claude', 'commands', 'if-cmd.md'), 'CUSTOM-COMMAND-BODY $ARGUMENTS\n');
execFileSync('git', ['init', '-q'], { cwd: repoDir });
execFileSync('git', ['add', '.'], { cwd: repoDir });
execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: repoDir });

const flat = (m) => JSON.stringify(m?.content ?? '');
const lastUser = (msgs) => [...(msgs ?? [])].reverse().find((m) => m.role === 'user');
const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    const u = lastUser(rec.messages);
    const last = flat(u);
    // A tool result: the model changes its plan when the SAME request carries a steering message.
    if (last.includes('tool_result')) return { text: last.includes('STEER') ? 'CHANGED-PLAN' : 'DONE' };
    const tool = /RUN-TOOL(\d+)/.exec(last);
    if (tool) return { toolUse: { name: 'Bash', input: { command: `sleep ${tool[1]}; echo done` } } };
    if (last.includes('RUN-ASK')) return { toolUse: { name: 'AskUserQuestion', input: { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] } } };
    if (last.includes('N-NEXT')) return { text: 'NEXT-REPLY', delayMs: 1500 }; // the second turn stays open long enough to be read
    if (last.includes('RUN-SLOW')) return { text: 'SLOW-REPLY', delayMs: 2500 };
    return { text: 'OK' };
  },
});
if (api.proxyUrl !== process.env.HTTPS_PROXY || process.env.NODE_USE_ENV_PROXY !== '1') {
  throw new Error(`in-flight-runner: not routed through the recording proxy (HTTPS_PROXY=${process.env.HTTPS_PROXY}, proxy=${api.proxyUrl})`);
}
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: 'sk-ant-api03-in-flight-rig-fake-key-not-real',
  HTTPS_PROXY: api.proxyUrl, HTTP_PROXY: api.proxyUrl, https_proxy: api.proxyUrl, http_proxy: api.proxyUrl,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
});

const keeperSrc = path.join(REPO, 'dist-electron', 'keeper.js');
if (!fs.existsSync(keeperSrc)) throw new Error('dist-electron/keeper.js missing — run `pnpm run build:keeper` (harness.ensureBuilt does)');
fs.mkdirSync(path.join(orchHome, 'bin'), { recursive: true });
fs.copyFileSync(keeperSrc, path.join(orchHome, 'bin', 'keeper.js'));

const events = new Map(); // wsId -> agent events, in order
const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
initPlatform({
  kind: 'headless-in-flight-rig',
  broadcast: (channel, wsId, ev) => {
    if (channel !== 'agent:event' || !ev) return;
    (events.get(wsId) ?? events.set(wsId, []).get(wsId)).push(ev);
  },
  broadcastPtyData: () => {}, canBroadcast: () => true, isFocused: () => false, hasAttachedUi: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => orchHome, getLogsDir: () => `${orchHome}/logs`, getAppVersion: () => '0.0.0-in-flight-rig',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const keeper = await import(`${REPO}/src/main/keeper-client.ts`);
const { foldEvents, emptySession } = await import(`${REPO}/src/shared/agent-events.ts`);
// #1216: the automatic-message clauses drive the real fleet host — its bus, its wake sweep and its Pause trap.
const busMod = await import(`${REPO}/src/main/bus.ts`);
const busRuns = await import(`${REPO}/src/main/bus-runs.ts`);
const busPause = await import(`${REPO}/src/main/bus-pause.ts`);
const wake = await import(`${REPO}/src/main/bus-wake.ts`);
const { isWakeOrder } = await import(`${REPO}/src/shared/bus-wake.ts`);
const { DEFAULT_BUS_SWITCHES } = await import(`${REPO}/src/shared/bus-switches.ts`);
const delivery = await import(`${REPO}/src/main/sdk-delivery.ts`);
const { mergedTurnStart } = await import(`${REPO}/src/shared/turn-clock.ts`);
await store.load?.();
busMod.initBus();
const db = busMod.getBus();
const SWITCHES = { ...DEFAULT_BUS_SWITCHES, wake: true, pause: true };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, pred, ms = 25_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(20);
  }
};

const used = [];
async function workspace(id) {
  used.push(id);
  events.set(id, []);
  await store.upsertWorkspace({ id, name: id, kind: 'scratch', repoPath: '', worktreePath: repoDir, status: 'idle', createdAt: Date.now(), hasInput: true });
  return id;
}
const evs = (ws) => events.get(ws) ?? [];
const of = (ws, type) => evs(ws).filter((e) => e.type === type);
const send = (ws, text, images) => sdk.sdkSend(ws, text, images, undefined, undefined, false, false, 'human');
const waitTool = (ws) => until('the tool call', () => of(ws, 'tool-use')[0]);
const waitTurns = (ws, n) => until(`turn ${n} to end`, () => of(ws, 'turn-end').length >= n, 45_000);
const tray = (ws) => (of(ws, 'queue-update').at(-1)?.queued ?? []).map((q) => q.text);
const trayId = (ws, text) => of(ws, 'queue-update').at(-1)?.queued.find((q) => q.text === text)?.id;
const userEvent = (ws, text) => of(ws, 'user-message').find((e) => e.text === text);
/** Every model request of this run that carries `marker` anywhere in its messages. */
const requestsWith = (marker) => api.requests.filter((r) => r.type === 'model' && r.tools > 0 && JSON.stringify(r.messages ?? []).includes(marker));
const times = (hay, needle) => hay.split(needle).length - 1;
/** How many times the last request carrying `marker` carries it. */
const copies = (marker) => times(JSON.stringify(requestsWith(marker).at(-1)?.messages ?? []), marker);
const inSameUser = (marker, other) => requestsWith(marker).some((r) => (r.messages ?? []).some((m) => m.role === 'user' && flat(m).includes(marker) && flat(m).includes(other)));
const toolResultRequest = (marker) => requestsWith(marker).find((r) => flat(lastUser(r.messages)).includes('tool_result'));

/** The host's wake sweep over ONE reader, as the app wires it (roster literal: the store walk is wake-roster's own tests). */
function startWakeFor(reader, runId) {
  wake.__resetBusWakeForTests();
  wake.__setBusReaderForTests(() => db);
  wake.setWakeSwitchReader(() => true);
  wake.setAskGateSwitchReader(() => true);
  wake.setWakeRoster(() => [{ reader, wakeable: true, runId }]);
  wake.setWakeDeliver((wsId, text) => delivery.sdkStartAndDeliver(wsId, text));
  wake.startBusWake();
}
const peer = { kind: 'peer', from: 'ws-if-coord', name: 'coord-branch' };
async function pauseScenario(mode) {
  const coord = `ws-if-coord-${mode}`;
  await store.upsertWorkspace({ id: coord, name: coord, kind: 'scratch', repoPath: '', worktreePath: repoDir, status: 'idle', createdAt: Date.now(), hasInput: true });
  busRuns.startRun(db, { id: coord, kind: 'mission', coordinator: coord }, SWITCHES);
  const ws = await workspace(`ws-if-pause-${mode}`);
  await store.upsertWorkspace({ ...store.getWorkspace(ws), parentId: coord });
  const host = await import(`${REPO}/src/main/pause-trap-host.ts`);
  const trap = await import(`${REPO}/src/main/pause-trap.ts`);
  const tag = mode.toUpperCase();
  await sdk.sdkSend(ws, `${tag}-BASE RUN-TOOL5`); // automatic: the trap may interrupt it
  await waitTool(ws);
  await sdk.sdkSend(ws, `${tag}-AUTO mail`); // automatic, handed to the CLI during the turn
  await until('the automatic message to wait', () => tray(ws).includes(`${tag}-AUTO mail`), 10_000);
  await sleep(500);
  trap.startPauseTrap({ ...host.buildPauseTrapDeps(), storeReady: () => true }); // the scratch home had no store.json to load
  busPause.setRunPause(db, coord, true, coord, mode);
  await until('the turn to end', () => of(ws, 'turn-end').length >= 1, 30_000);
  await sleep(3000);
  const paused = {
    autoSeen: requestsWith(`${tag}-AUTO`).length,
    ends: of(ws, 'turn-end').length,
    running: sdk.sdkRunningTurn(ws),
    held: tray(ws).includes(`${tag}-AUTO mail`),
  };
  await send(ws, `${tag}-HUMAN question`);
  await until('the human message to reach the model', () => requestsWith(`${tag}-HUMAN`).length > 0, 20_000);
  await until('the human turn to end', () => of(ws, 'turn-end').length >= paused.ends + 1, 20_000);
  const humanWhilePaused = requestsWith(`${tag}-AUTO`).length === 0;
  busPause.setRunPause(db, coord, false, coord);
  await until('the held message to reach the model', () => requestsWith(`${tag}-AUTO`).length > 0, 30_000);
  await sleep(4000);
  trap.stopPauseTrap();
  return {
    interrupted: of(ws, 'turn-end')[0]?.stopReason === 'interrupted' || of(ws, 'turn-end')[0]?.isError === true,
    paused,
    humanWhilePaused,
    once: copies(`${tag}-AUTO`) === 1 && of(ws, 'user-message').filter((e) => e.text === `${tag}-AUTO mail`).length === 1,
  };
}

const scenarios = {
  // Criteria 1, 3 and the Status part of 9: two messages during a command.
  async steer() {
    const ws = await workspace('ws-if-steer');
    await send(ws, 'P1 RUN-TOOL3');
    await waitTool(ws);
    const clock0 = sdk.sdkTurnClock(ws);
    await send(ws, 'STEER-A stop that');
    await send(ws, 'B-SECOND also this');
    await sleep(300);
    const atSend = { tray: tray(ws), inConversation: !!userEvent(ws, 'STEER-A stop that') || !!userEvent(ws, 'B-SECOND also this') };
    await waitTurns(ws, 1);
    await sleep(800);
    const req = toolResultRequest('STEER-A');
    const lastText = flat(lastUser(req?.messages));
    const seq = evs(ws).map((e) => (e.type === 'user-message' ? `user:${e.text.split(' ')[0]}` : e.type === 'tool-use' ? 'tool' : e.type === 'turn-end' ? 'end' : e.type === 'text-delta' || (e.type === 'block-start' && e.kind === 'text') ? 'reply' : null)).filter(Boolean);
    const state = foldEvents(emptySession(ws), evs(ws));
    const readA = userEvent(ws, 'STEER-A stop that');
    return {
      sameTurn: lastText.indexOf('STEER-A') >= 0 && lastText.indexOf('STEER-A') < lastText.indexOf('B-SECOND') && of(ws, 'turn-end').length === 1,
      changedPlan: of(ws, 'turn-end')[0]?.resultText === 'CHANGED-PLAN',
      atSend,
      readLater: !!readA && readA.midTurn === true && readA.rewindId === undefined,
      order: seq.indexOf('tool') < seq.indexOf('user:STEER-A') && seq.indexOf('user:STEER-A') < seq.lastIndexOf('reply') && seq.indexOf('user:STEER-A') < seq.indexOf('user:B-SECOND'),
      trayEmpty: tray(ws).length === 0,
      clock: { started: clock0?.startedAt ?? null, after: sdk.sdkTurnClock(ws), running: sdk.sdkRunningTurn(ws), foldRunning: state.running, turnStart: state.lastTurn?.type },
      seq,
    };
  },
  // Criterion 2 (first half) and the Working… part of 9: a message during a reply with no tool call.
  async text() {
    const ws = await workspace('ws-if-text');
    await send(ws, 'P2 RUN-SLOW');
    await sleep(900);
    await send(ws, 'N-NEXT after the reply');
    const first = await until('turn 1 to end', () => of(ws, 'turn-end')[0]);
    const between = { running: sdk.sdkRunningTurn(ws), clock: sdk.sdkTurnClock(ws) };
    await waitTurns(ws, 2);
    await sleep(500);
    const state = foldEvents(emptySession(ws), evs(ws).filter((e) => e !== of(ws, 'turn-end').at(-1)));
    const read = userEvent(ws, 'N-NEXT after the reply');
    return {
      notInFirst: !JSON.stringify(requestsWith('P2 RUN-SLOW')[0]?.messages ?? []).includes('N-NEXT'),
      opensNext: of(ws, 'turn-end').length === 2 && copies('N-NEXT') === 1,
      rewindable: !!read && typeof read.rewindId === 'string' && read.midTurn === undefined,
      firstEndedAt: first.at,
      between,
      after: sdk.sdkRunningTurn(ws),
      clockEnd: sdk.sdkTurnClock(ws),
      runningWhileSecond: state.running === true,
    };
  },
  // Criterion 2 (second half): a slash command sent during a turn.
  async slash() {
    const ws = await workspace('ws-if-slash');
    await send(ws, 'P3 RUN-TOOL3');
    await waitTool(ws);
    await send(ws, '/if-cmd SLASH-ARG');
    await waitTurns(ws, 2);
    const mid = toolResultRequest('P3 RUN-TOOL3');
    return {
      notFolded: !JSON.stringify(mid?.messages ?? []).includes('SLASH-ARG'),
      ranAsCommand: JSON.stringify(requestsWith('SLASH-ARG').at(-1)?.messages ?? []).includes('CUSTOM-COMMAND-BODY SLASH-ARG'),
      turns: of(ws, 'turn-end').length,
    };
  },
  // Criterion 4.
  async cancel() {
    const ws = await workspace('ws-if-cancel');
    await send(ws, 'P4 RUN-TOOL3');
    await waitTool(ws);
    await send(ws, 'X-CANCEL me');
    await send(ws, 'Y-KEEP me');
    const removed = await sdk.sdkQueueRemove(ws, trayId(ws, 'X-CANCEL me'));
    const trayAfter = tray(ws);
    await waitTurns(ws, 1);
    await sleep(800);
    const never = requestsWith('X-CANCEL').length === 0 && !userEvent(ws, 'X-CANCEL me');
    // After read: the human is told.
    const ws2 = await workspace('ws-if-cancel-read');
    await send(ws2, 'P4B RUN-TOOL2');
    await waitTool(ws2);
    await send(ws2, 'Z-READ me');
    const zid = trayId(ws2, 'Z-READ me');
    await until('Z to be read', () => userEvent(ws2, 'Z-READ me'));
    const lateRemove = await sdk.sdkQueueRemove(ws2, zid);
    await waitTurns(ws2, 1);
    return { removed, trayAfter, never, keptOther: copies('Y-KEEP') === 1, lateRemove };
  },
  // Criterion 5.
  async edit() {
    const ws = await workspace('ws-if-edit');
    await send(ws, 'P5 RUN-TOOL3');
    await waitTool(ws);
    await send(ws, 'E-A first');
    await send(ws, 'E-B-OLD second');
    await send(ws, 'E-C third');
    const trayIds = () => (of(ws, 'queue-update').at(-1)?.queued ?? []).map((q) => q.id).join();
    const idsBefore = trayIds();
    const edited = await sdk.sdkQueueEdit(ws, trayId(ws, 'E-B-OLD second'), 'E-B-NEW second');
    const trayAfter = tray(ws);
    const idsKept = trayIds() === idsBefore; // the tray's ids survive the re-send, or an open editor would read « already read »
    await waitTurns(ws, 1);
    await sleep(1500);
    const all = JSON.stringify(requestsWith('P5 RUN-TOOL3').at(-1)?.messages ?? []);
    const order = ['E-A', 'E-B-NEW', 'E-C'].map((m) => all.indexOf(m));
    // A message handed again by an edit can still be cancelled.
    const ws3 = await workspace('ws-if-edit-cancel');
    await send(ws3, 'P5C RUN-TOOL3');
    await waitTool(ws3);
    await send(ws3, 'F-A first');
    await send(ws3, 'F-B-OLD second');
    await send(ws3, 'F-CANCEL third');
    await sleep(500);
    await sdk.sdkQueueEdit(ws3, trayId(ws3, 'F-B-OLD second'), 'F-B-NEW second');
    const cancelledAfterEdit = await sdk.sdkQueueRemove(ws3, trayId(ws3, 'F-CANCEL third'));
    await waitTurns(ws3, 1);
    await sleep(800);
    const afterEdit = cancelledAfterEdit === true && requestsWith('F-CANCEL').length === 0 && copies('F-B-NEW') === 1;
    const ws2 = await workspace('ws-if-edit-read');
    await send(ws2, 'P5B RUN-TOOL2');
    await waitTool(ws2);
    await send(ws2, 'W-ORIGINAL text');
    const wid = trayId(ws2, 'W-ORIGINAL text');
    await until('W to be read', () => userEvent(ws2, 'W-ORIGINAL text'));
    const lateEdit = await sdk.sdkQueueEdit(ws2, wid, 'W-REWRITTEN text');
    await waitTurns(ws2, 1);
    await sleep(1500);
    return {
      edited,
      idsKept,
      afterEdit,
      cancelledAfterEdit,
      trayAfter,
      noOld: requestsWith('E-B-OLD').length === 0,
      orderKept: order.every((i) => i >= 0) && order[0] < order[1] && order[1] < order[2],
      once: ['E-A', 'E-B-NEW', 'E-C'].every((m) => times(all, m) === 1),
      lateEdit,
      nothingTwice: requestsWith('W-REWRITTEN').length === 0 && copies('W-ORIGINAL') === 1 && of(ws2, 'turn-end').length === 1,
    };
  },
  // #1216: a dispatch / ask / status to a busy worker — the mail's wake order reaches the model in the SAME turn.
  async mail() {
    const out = {};
    for (const kind of ['dispatch', 'ask', 'status']) {
      const ws = await workspace(`ws-if-mail-${kind}`);
      const run = `run-if-${kind}`;
      busRuns.startRun(db, { id: run, kind: 'mission', coordinator: 'ws-if-coord' }, SWITCHES);
      await send(ws, `M-${kind} RUN-TOOL6`);
      await waitTool(ws);
      startWakeFor(ws, run);
      busMod.send(db, { runId: run, sender: 'ws-if-coord', kind: kind === 'ask' ? 'question' : kind, recipient: ws, body: `BODY-${kind}` }); // `bus ask` files a `question` row
      await until(`the ${kind} wake`, () => tray(ws).some((t) => isWakeOrder(t)) || of(ws, 'user-message').some((e) => isWakeOrder(e.text)), 10_000);
      await waitTurns(ws, 1);
      await sleep(1000);
      wake.stopBusWake();
      const req = toolResultRequest(`M-${kind}`);
      out[kind] = { sameTurn: flat(lastUser(req?.messages)).includes(`bus check --run ${run}`), turns: of(ws, 'turn-end').length };
    }
    return out;
  },
  // #1216: a second wake while the first is unread (the reader acked mid-turn and new mail arrived) — ONE order outstanding.
  async wake() {
    const ws = await workspace('ws-if-wake');
    const [runA, runB] = ['run-if-wake-a', 'run-if-wake-b'];
    busRuns.startRun(db, { id: runA, kind: 'mission', coordinator: 'ws-if-coord' }, SWITCHES);
    busRuns.startRun(db, { id: runB, kind: 'mission', coordinator: 'ws-if-coord' }, SWITCHES);
    await send(ws, 'W1 RUN-TOOL8');
    await waitTool(ws);
    // The order as the sweep builds it, delivered as the host delivers it, twice — the second while the first is held by the CLI.
    const { buildWakeOrder } = await import(`${REPO}/src/shared/bus-wake.ts`);
    await delivery.sdkStartAndDeliver(ws, buildWakeOrder([runA]));
    await until('the first order', () => tray(ws).some((t) => isWakeOrder(t)), 10_000);
    await sleep(500);
    await delivery.sdkStartAndDeliver(ws, buildWakeOrder([runB]));
    await sleep(800);
    const outstanding = tray(ws).filter((t) => isWakeOrder(t));
    await waitTurns(ws, 1);
    await sleep(1500);
    const seen = JSON.stringify(requestsWith('W1 RUN-TOOL8').at(-1)?.messages ?? []);
    return {
      outstanding: outstanding.length,
      merged: outstanding[0]?.includes(runA) === true && outstanding[0]?.includes(runB) === true,
      reachedOnce: times(seen, `bus check --run ${runA}`) === 1 && times(seen, `bus check --run ${runB}`) === 1,
      turns: of(ws, 'turn-end').length,
    };
  },
  // #1216: « delivered live » only once read; not read in time = taken back, never delivered twice; the agent's row stays compact.
  async peer() {
    const ws = await workspace('ws-if-peer');
    await send(ws, 'PEER-BASE RUN-TOOL3');
    await waitTool(ws);
    const outcome = await delivery.sdkDeliverConfirmed(ws, 'PEER-LIVE correction', peer);
    const readWhenReported = requestsWith('PEER-LIVE').length > 0 || !!userEvent(ws, 'PEER-LIVE correction');
    await waitTurns(ws, 1);
    await sleep(800);
    const live = userEvent(ws, 'PEER-LIVE correction');
    const ws2 = await workspace('ws-if-peer-late');
    await send(ws2, 'PEER-SLOW RUN-TOOL5');
    await waitTool(ws2);
    const late = await delivery.sdkDeliverConfirmed(ws2, 'PEER-LATE never', peer, 1500);
    await waitTurns(ws2, 1);
    await sleep(1500);
    return {
      outcome,
      readWhenReported,
      late,
      lateNever: requestsWith('PEER-LATE').length === 0,
      lateTray: tray(ws2).length,
      compact: !!live?.origin && live.midTurn === true && copies('PEER-LIVE') === 1,
    };
  },
  // #1216: a fanout loop's order (what `deliverOrderNow` sends) read mid-turn: once, and the loop's reading of the turn sees it.
  async order() {
    const ws = await workspace('ws-if-order');
    await send(ws, 'O1 RUN-TOOL3');
    await waitTool(ws);
    const clock0 = sdk.sdkTurnClock(ws);
    await sleep(50);
    const sentAt = Date.now();
    await delivery.sdkStartAndDeliver(ws, 'SYNC ORDER-READ now');
    await waitTurns(ws, 1);
    await sleep(800);
    const clock = sdk.sdkTurnClock(ws);
    return {
      once: copies('ORDER-READ') === 1 && of(ws, 'user-message').filter((e) => e.text === 'SYNC ORDER-READ now').length === 1,
      taken: (mergedTurnStart(undefined, clock) ?? -1) >= sentAt,
      startKept: clock.startedAt === clock0.startedAt,
    };
  },
  // #1216: a Pause (dure / douce) takes back the unread automatic messages before the interrupt, starts no turn, the Resume delivers once;
  // a person's message is still read.
  'pause-hard': () => pauseScenario('hard'),
  'pause-soft': () => pauseScenario('soft'),
  // Criterion 7.
  async image() {
    const ws = await workspace('ws-if-image');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n').toString('base64');
    await send(ws, 'P7 RUN-TOOL3');
    await waitTool(ws);
    await send(ws, 'IMG-STEER look', [{ mediaType: 'image/png', dataBase64: png }, { mediaType: 'application/pdf', dataBase64: pdf }]);
    await sleep(200);
    const waiting = tray(ws).includes('IMG-STEER look') && !userEvent(ws, 'IMG-STEER look');
    await waitTurns(ws, 1);
    await sleep(500);
    const req = toolResultRequest('IMG-STEER');
    const kinds = (req?.attachments ?? []).map((a) => a.type).sort();
    const read = userEvent(ws, 'IMG-STEER look');
    // The CLI drops a PDF from a mid-turn read: the model is given the file it can Read, byte for byte.
    const file = /Attached PDF saved to (\S+\.pdf)/.exec(JSON.stringify(req?.messages ?? []))?.[1];
    const pdfGiven = !!file && fs.existsSync(file) && fs.readFileSync(file).toString('base64') === pdf;
    return { waiting, sameTurn: of(ws, 'turn-end').length === 1, kinds, pdfGiven, shown: read?.images?.length ?? 0 };
  },
  // Criterion 8.
  async question() {
    const ws = await workspace('ws-if-ask');
    await send(ws, 'P8 RUN-ASK');
    const ask = await until('the question', () => of(ws, 'permission-request')[0]);
    await send(ws, 'Q-STEER meanwhile');
    await sleep(1500);
    const whilePending = { tray: tray(ws), inConversation: !!userEvent(ws, 'Q-STEER meanwhile'), turns: of(ws, 'turn-end').length };
    const answered = sdk.sdkAnswerAskUserQuestion(ws, ask.requestId, { 'Which one?': ['A'] });
    await waitTurns(ws, 1);
    await sleep(500);
    const req = toolResultRequest('Q-STEER');
    return { whilePending, answered: answered.ok, readAfter: !!req && !!userEvent(ws, 'Q-STEER meanwhile') && of(ws, 'turn-end').length === 1 };
  },
  // Criterion 10: the session restarts while a message is unread.
  async restart() {
    const ws = await workspace('ws-if-restart');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await send(ws, 'P10 RUN-TOOL30');
    await waitTool(ws);
    await send(ws, 'R-UNREAD with a picture', [{ mediaType: 'image/png', dataBase64: png }]);
    await sleep(300);
    const before = { tray: tray(ws), sent: requestsWith('R-UNREAD').length };
    sdk.__backdateStreamForTests(ws, 30 * 60_000); // silent for long enough: the restart is allowed mid-turn
    await sdk.sdkRestart(ws, { fresh: false, trigger: 'toolbar' });
    await until('R to reach the model', () => requestsWith('R-UNREAD').length > 0);
    await until('the tray to empty', () => tray(ws).length === 0);
    await sleep(2500);
    const last = requestsWith('R-UNREAD').at(-1);
    return {
      before,
      once: times(JSON.stringify(last?.messages ?? []), 'R-UNREAD') === 1 && of(ws, 'user-message').filter((e) => e.text === 'R-UNREAD with a picture').length === 1,
      image: (last?.attachments ?? []).some((a) => a.type === 'image'),
      pendingLeft: (store.getWorkspace(ws)?.sdkPendingPrompts ?? []).filter((p) => p.text?.includes?.('R-UNREAD')).length,
    };
  },
};

const out = { arm, mutant, results: {}, errors: {} };
for (const [name, run] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  try {
    out.results[name] = await run();
  } catch (e) {
    out.errors[name] = String(e?.message ?? e);
  }
}

for (const id of used) {
  try {
    keeper.forbidKeeperLaunch(id);
    const tree = keeper.snapshotKeeperTree(id);
    await sdk.sdkStop?.(id).catch?.(() => {});
    await keeper.killKeeper(id, 'in-flight-rig-teardown').catch(() => {});
    await keeper.killKeeperTree(id, tree, 'in-flight-rig-teardown').catch(() => {});
  } catch (e) {
    out.errors.teardown = String(e?.stack ?? e);
  }
}
await api.stop().catch(() => {});
console.log(JSON.stringify({ inFlight: out }));
process.exit(0);
