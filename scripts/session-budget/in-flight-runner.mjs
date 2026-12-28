// One in-flight-rig run (#1214), INSIDE the session-budget containment (harness.mjs `runInFlightArm`): Orchestra's REAL path —
// agent-sdk.ts `sdkSend` / `sdkQueueRemove` / `sdkQueueEdit` / `sdkRestart`, the real keeper and the real `claude` CLI, against the
// local fake API (zero tokens). What the MODEL received is read off the fake API; what the HUMAN sees, off the `agent:event` stream.
// Each scenario runs in its own workspace (its own session). Last stdout line: `{"inFlight": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync, execFile } from 'node:child_process';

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
/** Everything the request adds since the model last spoke. A message read mid-turn is in the tool result's own `user`
 *  message (CLI 2.1.355) or in a `system` message after it (2.1.325, what CI runs). */
const newInput = (msgs) => (msgs ?? []).slice((msgs ?? []).findLastIndex((m) => m.role === 'assistant') + 1).map(flat).join('\n');
let failedOnce = false;
const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    const last = newInput(rec.messages);
    // #1215: a command that says when it started and when it finished; a reply slow enough to be cut by Ctrl+Enter.
    const long = /CMDLONG-(ws-now-[a-z-]+)/.exec(last); // still running when the 30 s retry fires
    if (long && !last.includes('tool_result')) return { toolUse: { name: 'Bash', input: { command: `touch ${root}/${long[1]}/started; node -e "setTimeout(() => {}, 90000)"`, description: long[1] } } };
    if (last.includes('FAIL-ONCE') && !failedOnce) { failedOnce = true; return { status: 529 }; }
    if (last.includes('HOLD-REPLY')) return { text: 'HELD-REPLY', delayMs: 6000 };
    const marked = /CMD-(ws-now-[a-z-]+)/.exec(last);
    if (marked && !last.includes('tool_result')) return { toolUse: { name: 'Bash', input: { command: `touch ${root}/${marked[1]}/started; sleep 9; touch ${root}/${marked[1]}/done`, description: marked[1] } } };
    if (last.includes('KEYS-SLOW') && !last.includes('tool_result')) return { text: 'SLOW-REPLY', delayMs: 5000 };
    // the reply that follows a message read while the app was away is streamed slowly: the turn still runs at the reattach
    if (last.includes('tool_result') && last.includes('AWAY')) return { text: 'DONE', stallMs: 9000 };
    // A tool result: the model changes its plan when the SAME request carries a steering message.
    if (last.includes('tool_result')) return { text: last.includes('STEER') ? 'CHANGED-PLAN' : 'DONE' };
    const tool = /RUN-TOOL(\d+)/.exec(last);
    // a long one is not a `sleep`: CLI 2.1.325 blocks `sleep 30; …` outright
    if (tool) return { toolUse: { name: 'Bash', input: { command: Number(tool[1]) < 20 ? `sleep ${tool[1]}; echo done` : `node -e "setTimeout(() => console.log('done'), ${tool[1]}000)"` } } };
    if (last.includes('RUN-ASK')) return { toolUse: { name: 'AskUserQuestion', input: { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] } } };
    if (last.includes('N-NEXT')) return { text: 'NEXT-REPLY', delayMs: 1500 }; // the second turn stays open long enough to be read
    if (last.includes('RUN-BG')) return { toolUse: { name: 'Bash', input: { command: 'sleep 2', run_in_background: true } } };
    // the turn the CLI starts by itself when the background task ends: slow, so a message lands during it
    if (/task-notification|SYSTEM NOTIFICATION/.test(last) && !last.includes('tool_result')) return { text: 'BG-REPLY', stallMs: 3000 }; // streaming: the CLI's turn has output when the message is typed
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
  CLAUDE_CODE_MAX_RETRIES: '0', // #1215: a refused request ends the turn at once, so the host's own retry is what re-sends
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
const phoneFeed = await import(`${REPO}/src/main/acces-mobile-feed.ts`); // the phone's own binding
const { formatPeerMessage } = await import(`${REPO}/src/shared/peer-messages.ts`);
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
  // Its own directory: sessions sharing one would RESUME each other's transcript, and every check would read the others' turns.
  const dir = path.join(root, id);
  fs.cpSync(repoDir, dir, { recursive: true });
  await store.upsertWorkspace({ id, name: id, kind: 'scratch', repoPath: '', worktreePath: dir, status: 'idle', createdAt: Date.now(), hasInput: true });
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
const toolResultRequest = (marker) => requestsWith(marker).find((r) => newInput(r.messages).includes('tool_result'));

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** A message handed during a tool call, then the app goes away (the keeper and CLI live on) and comes back. */
async function relaunched(id, marker, held, seconds = 20, whileAway, images) {
  const ws = await workspace(id);
  await send(ws, `${marker} RUN-TOOL${seconds}`);
  await waitTool(ws);
  await send(ws, held, images);
  await sleep(800);
  sdk.__detachSessionForTests(ws);
  events.set(ws, []);
  await whileAway?.();
  await sdk.sdkAttachIfDetached(ws);
  await sdk.forgetPreviousRunPrompts(ws); // as opening the conversation does
  if (!whileAway) await until('the tray to show it again', () => tray(ws).includes(held), 15_000);
  return ws;
}

async function pauseRelaunchScenario(mode) {
  const coord = `ws-if-coord-relaunch-${mode}`;
  await store.upsertWorkspace({ id: coord, name: coord, kind: 'scratch', repoPath: '', worktreePath: repoDir, status: 'idle', createdAt: Date.now(), hasInput: true });
  busRuns.startRun(db, { id: coord, kind: 'mission', coordinator: coord }, SWITCHES);
  const ws = await workspace(`ws-if-pause-relaunch-${mode}`);
  await store.upsertWorkspace({ ...store.getWorkspace(ws), parentId: coord });
  const host = await import(`${REPO}/src/main/pause-trap-host.ts`);
  const trap = await import(`${REPO}/src/main/pause-trap.ts`);
  const tag = `RL${mode.toUpperCase()}`;
  await sdk.sdkSend(ws, `${tag}-BASE RUN-TOOL20`);
  await waitTool(ws);
  await sdk.sdkSend(ws, `${tag}-AUTO mail`);
  await until('the automatic message to wait', () => tray(ws).includes(`${tag}-AUTO mail`), 10_000);
  await sleep(800);
  sdk.__detachSessionForTests(ws); // the app quit: the keeper and its CLI go on
  events.set(ws, []);
  trap.startPauseTrap({ ...host.buildPauseTrapDeps(), storeReady: () => true });
  busPause.setRunPause(db, coord, true, coord, mode);
  await until('the turn to end', () => of(ws, 'turn-end').length >= 1, 45_000);
  await sleep(3000);
  const paused = { autoSeen: requestsWith(`${tag}-AUTO`).length, held: tray(ws).includes(`${tag}-AUTO mail`), ends: of(ws, 'turn-end').length };
  busPause.setRunPause(db, coord, false, coord);
  await until('the held message to reach the model', () => requestsWith(`${tag}-AUTO`).length > 0, 30_000);
  await sleep(4000);
  trap.stopPauseTrap();
  return { paused, once: copies(`${tag}-AUTO`) === 1 && of(ws, 'user-message').filter((e) => e.text === `${tag}-AUTO mail`).length === 1 };
}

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

// ── #1215: Ctrl/Cmd+Enter and Escape, through the window's own handlers ────────────────────────────────────────────────────
const { apiHandlers } = await import(`${REPO}/src/main/api-handlers.ts`);
const { dispatchCallRequest } = await import(`${REPO}/src/main/call-route-host.ts`);
const { registerSessionKey } = await import(`${REPO}/src/main/session-identity-host.ts`);
const { configureTurnErrorRetry } = await import(`${REPO}/src/main/turn-error-retry.ts`);
const enter = (ws, text) => apiHandlers.agentSdkSend(ws, text);
const ctrlEnter = (ws, text) => apiHandlers.agentSdkSendNow(ws, text);
const escapeKey = (ws) => apiHandlers.agentSdkInterrupt(ws);
const done = (ws, name = 'done') => fs.existsSync(path.join(root, ws, name));
/** A workspace whose first command is running. */
async function commanding(name) {
  const ws = await workspace(`ws-now-${name}`);
  await enter(ws, `CMD-${ws} run it`);
  await until(`${ws}: the command to start`, () => done(ws, 'started'));
  return ws;
}
const reached = (marker) => until(`${marker} to reach the model`, () => requestsWith(marker)[0], 40_000);
/** What the model was last sent in the conversation that carries `marker`. */
const sentTo = (marker) => JSON.stringify(requestsWith(marker).at(-1)?.messages ?? []);
const inOrder = (hay, marks) => marks.map((m) => hay.indexOf(m)).every((i, n, at) => i >= 0 && (n === 0 || i > at[n - 1]));
const toolResultsOf = (marker) => JSON.stringify((requestsWith(marker).at(-1)?.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result'));
const fold = (ws) => foldEvents(emptySession(ws), evs(ws));
const errorRows = (ws) => of(ws, 'error').map((e) => e.message);

// The built CLI → the real /call route (an agent is vouched by its session key; a human's shell sends none).
const sock = path.join(root, 'orch.sock');
const callServer = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', async () => {
    let reply = {};
    try { reply = req.url === '/call' ? await dispatchCallRequest(JSON.parse(data || '{}')) : {}; } catch (e) { reply = { ok: false, error: String(e?.message ?? e) }; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(reply));
  });
});
await new Promise((r) => callServer.listen(sock, r));
const AGENT = 'ws-other-agent';
const AGENT_KEY = 'key-of-another-agent-0123456789';
registerSessionKey(AGENT, AGENT_KEY);
const cli = (args, agent) => new Promise((resolve) => {
  const env = { PATH: process.env.PATH, HOME: home, ORCHESTRA_HOME: orchHome, ORCHESTRA_SOCK: sock, NO_COLOR: '1', ...(agent ? { ORCHESTRA_WS_ID: AGENT, ORCHESTRA_SESSION_KEY: AGENT_KEY } : {}) };
  execFile(process.execPath, [path.join(REPO, 'dist-electron', 'cli.js'), ...args], { env, cwd: root, encoding: 'utf8' }, (err, _stdout, stderr) => resolve({ code: err ? 1 : 0, stderr: stderr.trim().slice(0, 300) }));
});

const scenarios = {
  // Ctrl+Enter during a command: read before the command ends; the command moves to the background and finishes.
  async 'now-background'() {
    const ws = await commanding('bg');
    await ctrlEnter(ws, 'URGENT-bg');
    await reached('URGENT-bg');
    const duringCommand = !done(ws);
    const movedToBackground = toolResultsOf('URGENT-bg').includes('moved to the background');
    await until('the backgrounded command to finish', () => done(ws), 30_000);
    return { duringCommand, movedToBackground, errors: errorRows(ws) };
  },
  // While the agent only writes a reply: the reply is cut and the message read, with no error row.
  async 'now-cut'() {
    const ws = await workspace('ws-now-cut');
    await enter(ws, 'KEYS-SLOW-cut think hard');
    await reached('KEYS-SLOW-cut');
    await sleep(500);
    const at = Date.now();
    await ctrlEnter(ws, 'NOW-cut');
    await reached('NOW-cut');
    const readAfterMs = Date.now() - at;
    await sleep(6000);
    const replies = (requestsWith('NOW-cut').at(-1)?.messages ?? []).filter((m) => m.role === 'assistant').length;
    return { readAfterMs, replies, once: copies('NOW-cut'), running: fold(ws).running, errors: errorRows(ws) };
  },
  // The message that cut a reply keeps the turn (running, gated) until its own reply ends.
  async 'now-cut-turn'() {
    const ws = await workspace('ws-now-cut-turn');
    await enter(ws, 'KEYS-SLOW-first think');
    await reached('KEYS-SLOW-first');
    await sleep(500);
    await ctrlEnter(ws, 'KEYS-SLOW-again');
    await reached('KEYS-SLOW-again');
    await sleep(1500);
    const turn = sdk.sdkRunningTurn(ws);
    const running = fold(ws).running;
    await until('the turn to end', () => sdk.sdkRunningTurn(ws) === null, 20_000);
    return { gated: turn !== null && turn !== 'cli', running, errors: errorRows(ws) };
  },
  // With messages waiting: taken back and sent with the draft as one message, in order; one bubble each, live and reopened.
  async 'now-joined'() {
    const ws = await commanding('join');
    await enter(ws, 'WAIT1-join');
    await enter(ws, 'WAIT2-join');
    const waitingBefore = sdk.sdkQueueList(ws).length;
    await sleep(500); // handed to the CLI: they have to be taken back
    await ctrlEnter(ws, 'DRAFT-join');
    await reached('DRAFT-join');
    const duringCommand = !done(ws);
    const marks = ['WAIT1-join', 'WAIT2-join', 'DRAFT-join'];
    const oneMessage = (requestsWith('DRAFT-join')[0].messages ?? []).some((m) => marks.every((k) => flat(m).includes(k)));
    await waitTurns(ws, 1);
    await sleep(2500); // a message left waiting would open a second turn here
    const shown = fold(ws).messages.filter((m) => m.role === 'user' && m.text.endsWith('-join'));
    const reopened = (await sdk.sdkHistory(ws)).filter((e) => e.type === 'user-message' && e.text.endsWith('-join'));
    return {
      duringCommand, waitingBefore, oneMessage, order: inOrder(sentTo('DRAFT-join'), marks), once: marks.map(copies),
      live: shown.map((m) => m.text), rewindable: shown.filter((m) => m.rewindId).length, reopened: reopened.map((e) => e.text), waitingAfter: sdk.sdkQueueList(ws).length, errors: errorRows(ws),
    };
  },
  // Ctrl+Enter twice before the first is read: the joined message is taken back and each of ITS messages stays one bubble.
  async 'now-twice'() {
    const ws = await commanding('twice');
    await enter(ws, 'WAIT1-twice');
    await sleep(500);
    await ctrlEnter(ws, 'DRAFT1-twice');
    await ctrlEnter(ws, 'DRAFT2-twice');
    const marks = ['WAIT1-twice', 'DRAFT1-twice', 'DRAFT2-twice'];
    await reached('DRAFT2-twice');
    await waitTurns(ws, 1);
    await sleep(2500);
    const shown = fold(ws).messages.filter((m) => m.role === 'user' && m.text.endsWith('-twice'));
    const reopened = (await sdk.sdkHistory(ws)).filter((e) => e.type === 'user-message' && e.text.endsWith('-twice'));
    return { order: inOrder(sentTo('DRAFT2-twice'), marks), once: marks.map(copies), live: shown.map((m) => m.text), reopened: reopened.map((e) => e.text), errors: errorRows(ws) };
  },
  // An agent's `agent send` and a waiting slash command are not taken along.
  async 'now-theirs'() {
    const ws = await commanding('theirs');
    await cli(['agent', 'send', ws, 'AGENTSEND-theirs', '--json'], true);
    await enter(ws, '/if-cmd SLASH-theirs');
    await enter(ws, 'WAIT-theirs');
    await ctrlEnter(ws, 'DRAFT-theirs');
    await reached('DRAFT-theirs');
    const joined = (requestsWith('DRAFT-theirs')[0].messages ?? []).map(flat).find((t) => t.includes('DRAFT-theirs'));
    await reached('AGENTSEND-theirs');
    await reached('CUSTOM-COMMAND-BODY SLASH-theirs');
    return { waited: joined.includes('WAIT-theirs'), tookAgent: joined.includes('AGENTSEND-theirs'), tookSlash: joined.includes('SLASH-theirs'), errors: errorRows(ws) };
  },
  // A slash command from `agent send-now` is not read at once: it runs when the turn ends, and takes no waiting message along.
  async 'now-slash'() {
    const ws = await commanding('slash');
    await enter(ws, 'WAIT-slash');
    await sleep(500);
    const shell = await cli(['agent', 'send-now', ws, '/if-cmd NOWSLASH', '--json'], false);
    await reached('CUSTOM-COMMAND-BODY NOWSLASH');
    await reached('WAIT-slash');
    // the waiting message is read by the running turn, not with the command
    const alone = !JSON.stringify(requestsWith('WAIT-slash')[0].messages).includes('NOWSLASH');
    return { alone, shell: shell.code, commandFinished: done(ws), movedToBackground: toolResultsOf(`CMD-${ws}`).includes('moved to the background'), errors: errorRows(ws) };
  },
  // Escape after a Ctrl+Enter message was read mid-turn: the session is idle, and the next message is read.
  async 'now-then-escape'() {
    const ws = await commanding('then-esc');
    await ctrlEnter(ws, 'HOLD-REPLY after-now'); // its reply takes 6 s
    await reached('HOLD-REPLY after-now');
    await sleep(800);
    await escapeKey(ws);
    const idle = await until('the session to be idle', () => sdk.sdkRunningTurn(ws) === null, 15_000).then(() => true, () => false);
    const running = fold(ws).running;
    await enter(ws, 'AFTER-escape');
    await reached('AFTER-escape');
    return { idle, running, errors: errorRows(ws) };
  },
  // The turn that answers a Ctrl+Enter message errors: the host's retry re-sends that message, not the superseded prompt.
  async 'now-retry'() {
    const resent = [];
    configureTurnErrorRetry({ resend: async (_id, text) => { resent.push(text); } });
    const ws = await workspace('ws-now-retry');
    await enter(ws, `CMDLONG-${ws} run it`);
    await until('the command to start', () => done(ws, 'started'));
    await sleep(6000); // after ~4 s the CLI answers the message in the prompt's own turn, whose input then names both
    await ctrlEnter(ws, 'FAIL-ONCE instead');
    await until('the retry to fire', () => resent.length > 0, 50_000);
    return { resent };
  },
  // A message that stopped waiting while Ctrl+Enter was taking the others back is not sent by it.
  async 'now-gone'() {
    const ws = await commanding('gone');
    await enter(ws, 'WAIT1-gone');
    await enter(ws, 'WAIT2-gone');
    const [first] = sdk.sdkQueueList(ws);
    const now = ctrlEnter(ws, 'DRAFT-gone'); // takes the LAST back first
    const removed = await sdk.sdkQueueRemove(ws, first.id); // the first is no longer waiting when its turn to be taken back comes
    await now;
    await reached('DRAFT-gone');
    await waitTurns(ws, 1);
    await sleep(2500);
    return { removed, first: requestsWith('WAIT1-gone').length === 0 ? 0 : copies('WAIT1-gone'), second: copies('WAIT2-gone'), draft: copies('DRAFT-gone'), errors: errorRows(ws) };
  },
  // A message READ just before Ctrl+Enter (the model holds it, its reply not out yet) is not sent again.
  async 'now-read'() {
    const ws = await commanding('read');
    await enter(ws, 'KEYS-SLOW-read'); // read when the command ends; its reply takes 5 s
    await reached('KEYS-SLOW-read');
    await ctrlEnter(ws, 'DRAFT-read');
    await reached('DRAFT-read');
    await sleep(3000);
    return { times: copies('KEYS-SLOW-read'), draft: copies('DRAFT-read'), errors: errorRows(ws) };
  },
  // Ctrl+Enter with an empty composer sends the waiting messages at once.
  async 'now-empty'() {
    const ws = await commanding('empty');
    await enter(ws, 'WAIT1-empty');
    await enter(ws, 'WAIT2-empty');
    await sleep(500);
    await ctrlEnter(ws, '');
    await until('the joined message to reach the model before the command ends', () => done(ws) || (requestsWith('WAIT1-empty').length > 0), 40_000);
    const duringCommand = !done(ws);
    await reached('WAIT1-empty');
    await waitTurns(ws, 1);
    await sleep(2500);
    return {
      duringCommand, order: inOrder(sentTo('WAIT1-empty'), ['WAIT1-empty', 'WAIT2-empty']), once: ['WAIT1-empty', 'WAIT2-empty'].map(copies),
      emptyBubble: fold(ws).messages.some((m) => m.role === 'user' && !m.text), waitingAfter: sdk.sdkQueueList(ws).length, errors: errorRows(ws),
    };
  },
  // No agent message or host prompt can have a message read at once. One message per command: CLI 2.1.325 leaves a command in
  // the foreground when TWO `now` messages reach it in its first seconds, which would hide a broken build.
  async 'now-human-only'() {
    const ws = await commanding('only');
    const agent = await cli(['agent', 'send-now', ws, 'AGENT-only', '--json'], true);
    const peerWs = await commanding('peer');
    const peer = sdk.sdkSendAwaitingStart(peerWs, 'PEER-only', { kind: 'peer', from: AGENT, name: 'other' }, 40_000);
    const hostWs = await commanding('host');
    await sdk.sdkSend(hostWs, 'HOST-only'); // a host prompt (wake, nudge): the default origin
    const moved = (id) => toolResultsOf(`CMD-${id}`).includes('moved to the background');
    for (const id of [ws, peerWs, hostWs]) await until(`${id}: the command to end`, () => done(id) || moved(id), 30_000);
    const movedToBackground = [ws, peerWs, hostWs].filter(moved);
    await peer;
    await reached('PEER-only');
    // the positive control: the same command from a human's shell is obeyed
    const human = await commanding('shell');
    const shell = await cli(['agent', 'send-now', human, 'SHELL-only', '--json'], false);
    if (shell.code === 0) await reached('SHELL-only');
    return { agent, movedToBackground, agentTextSeen: requestsWith('AGENT-only').length, shell, shellDuringCommand: shell.code === 0 && !done(human), errors: [ws, peerWs, hostWs].flatMap(errorRows) };
  },
  // Escape stops the turn; the waiting messages are then read, in order.
  async 'esc'() {
    const ws = await commanding('esc');
    await enter(ws, 'WAIT1-esc');
    await enter(ws, 'WAIT2-esc');
    await sleep(500);
    await escapeKey(ws);
    await reached('WAIT2-esc');
    await sleep(3000);
    return {
      interrupted: toolResultsOf('WAIT2-esc').includes("doesn't want to proceed"), commandKilled: !done(ws),
      order: inOrder(sentTo('WAIT2-esc'), ['WAIT1-esc', 'WAIT2-esc']), once: ['WAIT1-esc', 'WAIT2-esc'].map(copies),
      waitingAfter: sdk.sdkQueueList(ws).length, errors: errorRows(ws),
    };
  },
  // With none waiting it stays stopped.
  async 'esc-alone'() {
    const ws = await commanding('alone');
    const before = requestsWith(`CMD-${ws}`).length;
    await escapeKey(ws);
    await waitTurns(ws, 1);
    await sleep(11_000);
    return { requestsAfter: requestsWith(`CMD-${ws}`).length - before, commandKilled: !done(ws), running: fold(ws).running, errors: errorRows(ws) };
  },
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
    const lastText = newInput(req?.messages);
    const seq = evs(ws).map((e) => (e.type === 'user-message' ? `user:${e.text.split(' ')[0]}` : e.type === 'tool-use' ? 'tool' : e.type === 'turn-end' ? 'end' : e.type === 'text-delta' || (e.type === 'block-start' && e.kind === 'text') ? 'reply' : null)).filter(Boolean);
    const state = foldEvents(emptySession(ws), evs(ws));
    // the elapsed clock the human sees: the fold's, just before the turn ends
    const open = foldEvents(emptySession(ws), evs(ws).filter((e) => e.type !== 'turn-end'));
    const elapsedFrom = open.turnStartedAt === of(ws, 'user-message')[0]?.at;
    const readA = userEvent(ws, 'STEER-A stop that');
    return {
      sameTurn: lastText.indexOf('STEER-A') >= 0 && lastText.indexOf('STEER-A') < lastText.indexOf('B-SECOND') && of(ws, 'turn-end').length === 1,
      changedPlan: of(ws, 'turn-end')[0]?.resultText === 'CHANGED-PLAN',
      atSend,
      readLater: !!readA && readA.midTurn === true && readA.rewindId === undefined,
      order: seq.indexOf('tool') < seq.indexOf('user:STEER-A') && seq.indexOf('user:STEER-A') < seq.lastIndexOf('reply') && seq.indexOf('user:STEER-A') < seq.indexOf('user:B-SECOND'),
      trayEmpty: tray(ws).length === 0,
      elapsedFrom,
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
  // #1228: a message opening with a file path, sent during a turn.
  async path() {
    const ws = await workspace('ws-if-path');
    await send(ws, 'P3P RUN-TOOL3');
    await waitTool(ws);
    await send(ws, '/home/me/file.ts PATH-LED is broken');
    await waitTurns(ws, 1);
    await sleep(1500);
    return { folded: JSON.stringify(toolResultRequest('P3P RUN-TOOL3')?.messages ?? []).includes('PATH-LED'), turns: of(ws, 'turn-end').length };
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
    // Escape pressed while an edit is under way: nothing it took back is handed again.
    const ws4 = await workspace('ws-if-edit-escape');
    await send(ws4, 'P5D RUN-TOOL4');
    await waitTool(ws4);
    await send(ws4, 'G-OLD first');
    await sleep(500);
    const editing = sdk.sdkQueueEdit(ws4, trayId(ws4, 'G-OLD first'), 'G-NEW first');
    await sdk.sdkInterrupt(ws4);
    await editing;
    await sleep(2500);
    // #1215: Escape throws nothing away — the message is read once, with its old text or the new one.
    const escaped = (requestsWith('G-NEW').length ? copies('G-NEW') : 0) + (requestsWith('G-OLD').length ? copies('G-OLD') : 0) === 1 && tray(ws4).length === 0;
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
      escaped,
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
      out[kind] = { sameTurn: newInput(req?.messages).includes(`bus check --run ${run}`), turns: of(ws, 'turn-end').length };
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
    const body = formatPeerMessage(peer.name, peer.from, 'PEER-LIVE correction'); // what `dispatchMessageRequest` sends
    const outcome = await delivery.sdkDeliverConfirmed(ws, body, peer);
    const readWhenReported = requestsWith('PEER-LIVE').length > 0 || !!userEvent(ws, body);
    await waitTurns(ws, 1);
    await sleep(800);
    const live = userEvent(ws, body);
    // Reopened: the history read off the transcript (the pane's own backfill) shows the same agent row, once.
    const rows = (await sdk.sdkHistory(ws)).filter((e) => e.type === 'user-message' && e.text.includes('PEER-LIVE'));
    const reopened = rows.length === 1 && rows[0].origin?.kind === live?.origin?.kind && !!rows[0].origin && rows[0].rewindId === undefined;
    const ws2 = await workspace('ws-if-peer-late');
    await send(ws2, 'PEER-SLOW RUN-TOOL5');
    await waitTool(ws2);
    const late = await delivery.sdkDeliverConfirmed(ws2, 'PEER-LATE never', peer, 1500);
    await waitTurns(ws2, 1);
    await sleep(1500);
    // A tool that runs longer than the standard bound: the sender waits, the message is read when the command ends.
    const ws3 = await workspace('ws-if-peer-long');
    await send(ws3, 'PEER-LONGBASE RUN-TOOL14');
    await waitTool(ws3);
    const long = await delivery.sdkDeliverConfirmed(ws3, formatPeerMessage(peer.name, peer.from, 'PEER-LONG wait for it'), peer);
    await waitTurns(ws3, 1);
    await sleep(800);
    const longTool = { outcome: long, sameTurn: newInput(toolResultRequest('PEER-LONGBASE')?.messages).includes('PEER-LONG wait'), turns: of(ws3, 'turn-end').length };
    // A restart carries an agent's unread message with its sender, so a recovery would re-send it tagged.
    const ws4 = await workspace('ws-if-peer-restart');
    await send(ws4, 'PEER-RSBASE RUN-TOOL20');
    await waitTool(ws4);
    const restartBody = formatPeerMessage(peer.name, peer.from, 'PEER-RESTART note');
    await sdk.sdkSend(ws4, restartBody, undefined, peer);
    await until('the agent message to wait', () => tray(ws4).includes(restartBody), 10_000);
    await sleep(800);
    sdk.__backdateStreamForTests(ws4, 30 * 60_000); // silent long enough: the restart is allowed mid-turn
    await sdk.sdkRestart(ws4, { fresh: false, trigger: 'toolbar' });
    const kept = (store.getWorkspace(ws4)?.sdkPendingPrompts ?? []).filter((p) => p.text === restartBody);
    const restartPeer = { kept: kept.length, from: kept[0]?.peer?.from ?? null };
    await until('it to reach the model', () => requestsWith('PEER-RESTART').length > 0, 30_000);
    return {
      longTool,
      restartPeer,
      outcome,
      readWhenReported,
      late,
      lateNever: requestsWith('PEER-LATE').length === 0,
      lateTray: tray(ws2).length,
      compact: !!live?.origin && live.midTurn === true && copies('PEER-LIVE') === 1,
      reopened,
    };
  },
  // #1216: a fanout loop's order (what `deliverOrderNow` sends) read mid-turn: once, and the loop's reading of the turn sees it.
  async order() {
    const ws = await workspace('ws-if-order');
    await send(ws, 'O1 RUN-TOOL3');
    await waitTool(ws);
    await sleep(50);
    const sentAt = Date.now();
    await delivery.sdkStartAndDeliver(ws, 'SYNC ORDER-READ now');
    await waitTurns(ws, 1);
    await sleep(800);
    const clock = sdk.sdkTurnClock(ws);
    return {
      once: copies('ORDER-READ') === 1 && of(ws, 'user-message').filter((e) => e.text === 'SYNC ORDER-READ now').length === 1,
      taken: (mergedTurnStart(undefined, clock) ?? -1) >= sentAt,
    };
  },
  // #1216: a Pause (dure / douce) takes back the unread automatic messages before the interrupt, starts no turn, the Resume delivers once;
  // a person's message is still read.
  'pause-hard': () => pauseScenario('hard'),
  'pause-soft': () => pauseScenario('soft'),
  // The app relaunched while the kept CLI holds an unread automatic message: a Pause attaches and takes it back.
  'pause-relaunch-hard': () => pauseRelaunchScenario('hard'),
  'pause-relaunch-soft': () => pauseRelaunchScenario('soft'),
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
  // #1215's join: one message carrying several parts shows each part, none rewindable.
  async parts() {
    const ws = await workspace('ws-if-parts');
    await send(ws, 'P11 RUN-TOOL3');
    await waitTool(ws);
    const id = await send(ws, 'J-ONE\n\nJ-TWO');
    const set = sdk.sdkQueueParts(ws, id, [{ text: 'J-ONE' }, { text: 'J-TWO' }]);
    await waitTurns(ws, 1);
    await sleep(500);
    const shown = of(ws, 'user-message').filter((e) => e.text.startsWith('J-'));
    return { set, shown: shown.map((e) => e.text), rewindable: shown.filter((e) => e.rewindId).length, midTurn: shown.every((e) => e.midTurn === true), sent: copies('J-TWO'), gone: sdk.sdkQueueParts(ws, id, []) };
  },
  // A message sent during a turn the CLI started by itself (not folded: text only) opens the next one — rewindable.
  async cliturn() {
    const ws = await workspace('ws-if-cliturn');
    await send(ws, 'P12 RUN-BG');
    await waitTurns(ws, 1);
    await until('the CLI’s own turn to be streaming', () => evs(ws).some((e) => e.type === 'text-delta' && e.text === 'BG-REPLY'));
    await send(ws, 'T-DURING the own turn');
    const read = await until('it to be read', () => userEvent(ws, 'T-DURING the own turn'), 40_000);
    await until('it to reach the model', () => requestsWith('T-DURING').length > 0);
    await sleep(500);
    return { rewindable: typeof read.rewindId === 'string', midTurn: read.midTurn === true, once: copies('T-DURING') === 1 };
  },
  // The app is relaunched while the CLI (in its keeper) holds an unread message: still in the tray, cancellable, read once.
  async relaunch() {
    const kept = await relaunched('ws-if-relaunch', 'K1', 'K1-HELD note');
    const inTray = tray(kept);
    await until('it to be read', () => userEvent(kept, 'K1-HELD note'), 45_000);
    await sleep(1500);
    const gone = await relaunched('ws-if-relaunch-cancel', 'K2', 'K2-HELD note');
    const cancelled = await sdk.sdkQueueRemove(gone, trayId(gone, 'K2-HELD note'));
    await sleep(100);
    return { inTray, shownOnce: of(kept, 'user-message').filter((e) => e.text === 'K1-HELD note').length, sentOnce: copies('K1-HELD') === 1, cancelled, never: requestsWith('K2-HELD').length === 0 && tray(gone).length === 0 };
  },
  // What the phone is told about waiting messages, through its own feed binding.
  async phone() {
    const ws = await workspace('ws-if-phone');
    await send(ws, 'P14 RUN-TOOL6');
    await waitTool(ws);
    await send(ws, '', [{ mediaType: 'image/png', dataBase64: PNG }]);
    await sdk.sdkSend(ws, formatPeerMessage('impl-7', 'abc-id', 'build is green'), undefined, { kind: 'peer', from: 'abc-id', name: 'impl-7' });
    const conversation = await phoneFeed.getMobileConversation(ws);
    return { rows: conversation.lines.filter((l) => l.waiting).map((l) => [l.text, l.from ?? null]) };
  },
  // Read while the app was away: in the history, not above the composer.
  async away() {
    const ws = await relaunched('ws-if-away', 'K3', 'K3-HELD AWAY note', 3, async () => {
      await until('the CLI to read it while the app is away', () => requestsWith('K3-HELD').length > 0, 30_000);
      await sleep(500);
    });
    await sleep(1500);
    const history = (await sdk.sdkHistory(ws)).filter((e) => e.type === 'user-message' && e.text.includes('K3-HELD')).length;
    return { tray: tray(ws), history, pending: (store.getWorkspace(ws)?.sdkPendingPrompts ?? []).filter((p) => p.text.includes('K3-HELD')).length, running: sdk.sdkRunningTurn(ws) !== null };
  },
  // A restored row keeps its picture when edited.
  async restored() {
    const ws = await relaunched('ws-if-restored', 'K4', 'K4-HELD note', 6, undefined, [{ mediaType: 'image/png', dataBase64: PNG }]);
    const edited = await sdk.sdkQueueEdit(ws, trayId(ws, 'K4-HELD note'), 'K4-NEW note');
    await until('the new text to reach the model', () => requestsWith('K4-NEW').length > 0, 45_000);
    const last = requestsWith('K4-NEW').at(-1);
    return { edited, image: (last.attachments ?? []).some((a) => a.type === 'image' && a.bytes === PNG.length), old: requestsWith('K4-HELD').length };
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
    // A restart that fails (the worktree is gone) loses nothing: the text is in the conversation, its pending prompt stays.
    const ws5 = await workspace('ws-if-restart-fail');
    await send(ws5, 'P10B RUN-TOOL30');
    await waitTool(ws5);
    await send(ws5, 'R2-KEPT note');
    await sleep(500);
    sdk.__backdateStreamForTests(ws5, 30 * 60_000);
    await store.upsertWorkspace({ ...store.getWorkspace(ws5), worktreePath: path.join(root, 'gone-worktree') });
    let failed = false;
    await sdk.sdkRestart(ws5, { fresh: false, trigger: 'toolbar' }).catch(() => { failed = true; });
    await sleep(500);
    const keptOnFailure = failed && !!userEvent(ws5, 'R2-KEPT note') && (store.getWorkspace(ws5)?.sdkPendingPrompts ?? []).some((p) => p.text === 'R2-KEPT note');
    return {
      keptOnFailure,
      before,
      once: times(JSON.stringify(last?.messages ?? []), 'R-UNREAD') === 1 && of(ws, 'user-message').filter((e) => e.text === 'R-UNREAD with a picture').length === 1,
      image: (last?.attachments ?? []).some((a) => a.type === 'image'),
      pendingLeft: (store.getWorkspace(ws)?.sdkPendingPrompts ?? []).filter((p) => p.text?.includes?.('R-UNREAD')).length,
    };
  },
};

const out = { arm, mutant, results: {}, errors: {} };
// Each scenario's sessions (CLI + keeper each) are stopped as it ends: ten of them, in three arms at once, do not fit a runner.
const stopUsed = async () => {
  for (const id of used.splice(0)) {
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
};
for (const [name, run] of Object.entries(scenarios)) {
  if (only && !only.includes(name)) continue;
  try {
    out.results[name] = await run();
  } catch (e) {
    out.errors[name] = String(e?.message ?? e);
  }
  await stopUsed();
}
callServer.close();
await api.stop().catch(() => {});
console.log(JSON.stringify({ inFlight: out }));
process.exit(0);
