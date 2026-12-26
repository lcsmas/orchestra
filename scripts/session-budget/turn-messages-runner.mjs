// #1212 — one arm of the several-messages rig, INSIDE the session-budget containment (harness.mjs `runTurnMessagesArm`): Orchestra's REAL path — agent-sdk.ts `sdkSend` /
// `sdkSendAwaitingStart`, the real keeper and the real `claude` CLI against the local fake API (zero tokens); the Pause arms add the real bus and the real Pause trap.
// The ONE seam: `__setMidTurnPriorityForTests` gives a message sent during a turn the SDK priority `next` — what #1214 will do in production.
// Last stdout line: `{"turnMessages": {...}}` (facts only; `turn-messages.mjs` judges them).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, arm, timeoutMs = 90_000 } = cfg;
const HERE = path.join(REPO, 'scripts', 'session-budget');

const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const orchHome = path.join(root, 'orchestra');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('turn-messages-runner: cfg.live is absent or empty — refusing to run without the scratch guard\'s live list');
for (const [label, p] of [['HOME', home], ['ORCHESTRA_HOME', orchHome], ['CLAUDE_CONFIG_DIR', cfgDir]]) assertScratch(label, p, root, cfg.live);
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(orchHome, { recursive: true });
process.env.HOME = home;
process.env.ORCHESTRA_HOME = orchHome;
process.env.CLAUDE_CONFIG_DIR = cfgDir;
process.env.DOCKER_HOST = 'unix:///nonexistent-docker.sock';

const { startFakeApi } = await import(`${HERE}/fake-anthropic-api.mjs`);
const repoDir = path.join(root, 'repo');
fs.mkdirSync(repoDir, { recursive: true });
fs.writeFileSync(path.join(repoDir, 'README.md'), '# turn-messages rig\n');
execFileSync('git', ['init', '-q'], { cwd: repoDir });
execFileSync('git', ['add', '.'], { cwd: repoDir });
execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: repoDir });

const TAGS = ['P1', 'P2', 'P3'];
const carried = (msgs) => TAGS.filter((t) => JSON.stringify(msgs ?? []).includes(`MARK-${t}`));
const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    // The last USER message: Orchestra's sessions end a request with `system` notes.
    const content = [...(rec.messages ?? [])].reverse().find((m) => m.role === 'user')?.content;
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }];
    if (blocks.some((b) => b.type === 'tool_result')) return { text: 'REPLY-AFTER-TOOL' };
    // The CLI wraps the notification of a finished background task in a system reminder.
    if (blocks.some((b) => b.type === 'text' && b.text.includes('[SYSTEM NOTIFICATION'))) return { text: 'REPLY-NOTIFIED', delayMs: 3000 };
    // The prompt itself, never the CLI's own system reminders around it.
    const last = blocks.filter((b) => b.type === 'text' && !b.text.startsWith('<system-reminder>')).map((b) => b.text).join('\n');
    const sleepFor = /DO-SLEEP (\d+)/.exec(last)?.[1];
    if (sleepFor) return { toolUse: { name: 'Bash', input: { command: `sleep ${sleepFor}` } } };
    if (last.includes('DO-BACKGROUND')) return { toolUse: { name: 'Bash', input: { command: 'sleep 2', run_in_background: true } } };
    if (last.includes('HANG')) return { text: 'REPLY-HUNG', delayMs: 120_000 };
    const slow = /SLOW (\d+)/.exec(last)?.[1];
    return { text: 'REPLY', ...(slow ? { delayMs: Number(slow) } : {}) };
  },
});
if (api.proxyUrl !== process.env.HTTPS_PROXY || process.env.NODE_USE_ENV_PROXY !== '1') {
  throw new Error(`turn-messages-runner: not routed through the recording proxy (HTTPS_PROXY=${process.env.HTTPS_PROXY}, proxy=${api.proxyUrl})`);
}
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: 'sk-ant-api03-turn-messages-rig-fake-key-not-real',
  HTTPS_PROXY: api.proxyUrl, HTTP_PROXY: api.proxyUrl, https_proxy: api.proxyUrl, http_proxy: api.proxyUrl,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
});

const keeperSrc = path.join(REPO, 'dist-electron', 'keeper.js');
if (!fs.existsSync(keeperSrc)) throw new Error('dist-electron/keeper.js missing — run `pnpm run build:keeper` (harness.ensureBuilt does)');
fs.mkdirSync(path.join(orchHome, 'bin'), { recursive: true });
fs.copyFileSync(keeperSrc, path.join(orchHome, 'bin', 'keeper.js'));

const WS = 'ws-turn-messages';
const COORD = 'ws-turn-coordinator';
const { emptySession, foldEvent } = await import(`${REPO}/src/shared/agent-events.ts`);
/** What the window and the phone show: the SAME fold over the events the host emitted. */
const view = () => {
  const v = events.reduce(foldEvent, emptySession(WS));
  return { running: v.running, turnStartedAt: v.turnStartedAt ?? null };
};
const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
const turnEnds = [];
let onTurnEnd = () => {};
const events = [];
initPlatform({
  kind: 'headless-turn-messages-rig',
  broadcast: (channel, wsId, ev) => {
    if (channel !== 'agent:event' || !ev) return;
    if (wsId === WS) events.push(ev);
    if (ev.type !== 'turn-end') return;
    turnEnds.push({ isError: ev.isError === true, stopReason: ev.stopReason, at: Date.now() });
    // after the whole `result` branch, before the next stream message is consumed
    const n = turnEnds.length;
    queueMicrotask(() => onTurnEnd(n));
  },
  broadcastPtyData: () => {}, canBroadcast: () => true, isFocused: () => false, hasAttachedUi: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => orchHome, getLogsDir: () => `${orchHome}/logs`, getAppVersion: () => '0.0.0-turn-messages-rig',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
await (await import(`${REPO}/scripts/neutral-memory-guard.mjs`)).neutralizeMemoryGuard(REPO); // never read the HOST's real MemAvailable
fs.mkdirSync(path.join(orchHome, 'orchestra'), { recursive: true });
fs.writeFileSync(path.join(orchHome, 'orchestra', 'store.json'), '{}'); // the Pause trap refuses a store that was never loaded from disk
await store.load?.();
const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const keeper = await import(`${REPO}/src/main/keeper-client.ts`);

const paused = arm.startsWith('pause-');
let db = null;
if (paused || arm === 'wake-dropped') {
  const busMod = await import(`${REPO}/src/main/bus.ts`);
  const busRuns = await import(`${REPO}/src/main/bus-runs.ts`);
  const { DEFAULT_BUS_SWITCHES } = await import(`${REPO}/src/shared/bus-switches.ts`);
  busMod.initBus();
  db = busMod.getBus();
  if (!db || !String(busMod.busPath()).startsWith(root)) throw new Error('turn-messages-runner: no scratch bus');
  busRuns.startRun(db, { id: COORD, kind: 'vague', coordinator: COORD }, { ...DEFAULT_BUS_SWITCHES, pause: true, wake: true });
  await store.upsertWorkspace({ id: COORD, name: COORD, kind: 'scratch', repoPath: '', worktreePath: root, status: 'idle', createdAt: Date.now() - 3600_000 });
}
await store.upsertWorkspace({ id: WS, name: WS, kind: 'scratch', repoPath: '', worktreePath: repoDir, status: 'idle', createdAt: Date.now() - 3600_000, hasInput: true, ...(db ? { parentId: COORD } : {}) });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + timeoutMs;
const until = async (pred, what) => {
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};
const requests = () => api.requests.filter((r) => r.type === 'model' && r.tools > 0);
const pending = () => (store.getWorkspace(WS)?.sdkPendingPrompts ?? []).map((p) => TAGS.find((t) => p.text.includes(`MARK-${t}`)) ?? p.text);
const toolRunning = () => (sdk.sdkPauseActivity(WS)?.openTools.length ?? 0) > 0;
const state = () => ({
  turn: sdk.sdkRunningTurn(WS), gateHeld: sdk.sdkGateProbe(WS)?.gateHeld ?? null, human: sdk.sdkHumanTurnInFlight(WS),
  view: view(), pending: pending(), pendingIds: (store.getWorkspace(WS)?.sdkPendingPrompts ?? []).map((p) => p.id), queued: sdk.__unhandedCountForTests(WS), queuedHuman: sdk.sdkQueuedHumanPrompts(WS), turnEnds: turnEnds.length,
});
const midTurn = () => sdk.__setMidTurnPriorityForTests(() => 'next');
const receipts = {};
const sendAwaiting = (tag, text, origin = 'auto', waitMs = timeoutMs) => {
  receipts[tag] = null;
  void sdk.sdkSendAwaitingStart(WS, `MARK-${tag} ${text}`, undefined, waitMs, origin).then((outcome) => (receipts[tag] = { outcome, at: Date.now() }));
};
/** Handed to the running turn: it has left Orchestra's own queue. */
const handedOver = (n) => until(() => sdk.__unhandedCountForTests(WS) === 0 && pending().length >= n, 'the hand-over');

const out = { arm, receipts };
try {
  if (arm === 'single') {
    out.sentAt = Date.now();
    sendAwaiting('P1', 'DO-SLEEP 2');
    await until(toolRunning, 'the tool');
    out.mid = { ...state(), receipt: receipts.P1 };
    await until(() => turnEnds.length >= 1, 'the turn end');
    await sleep(1000);
    out.end = { ...state(), clock: sdk.sdkTurnClock(WS) };
  } else if (arm === 'several') {
    sendAwaiting('P1', 'DO-SLEEP 6');
    await until(toolRunning, 'the tool');
    out.before = state();
    midTurn();
    out.p2SentAt = Date.now();
    sendAwaiting('P2', 'a correction from a peer');
    await handedOver(2);
    out.afterPeer = state();
    sendAwaiting('P3', 'and one from the human', 'human');
    await handedOver(3);
    await sleep(300);
    out.mid = { ...state(), receipt: receipts.P2, toolStillRunning: toolRunning(), clock: sdk.sdkTurnClock(WS) };
    await sdk.recoverPendingPrompts(WS, []); // the recovery pass must see every message of the turn as live
    out.afterRecovery = state();
    await until(() => turnEnds.length >= 1, 'the turn end');
    await sleep(2000);
    out.end = { ...state(), clock: sdk.sdkTurnClock(WS) };
  } else if (arm === 'late') {
    sendAwaiting('P1', 'SLOW 3000');
    await until(() => requests().length >= 1, 'the first request');
    out.firstTurn = sdk.sdkRunningTurn(WS);
    onTurnEnd = (n) => { if (n === 1) out.atFirstEnd = { ...state(), receipt: receipts.P2, clock: sdk.sdkTurnClock(WS) }; };
    midTurn();
    sendAwaiting('P2', 'SLOW 2500');
    await handedOver(2);
    await until(() => turnEnds.length >= 1, 'the first turn end');
    await sleep(800);
    out.between = { ...state(), receipt: receipts.P2 };
    await until(() => turnEnds.length >= 2, 'the second turn end');
    await sleep(1000);
    out.end = state();
  } else if (arm === 'cli-turn') {
    sendAwaiting('P1', 'DO-BACKGROUND');
    await until(() => turnEnds.length >= 1, 'turn 1');
    await until(() => requests().some((r) => JSON.stringify((r.messages ?? []).filter((m) => m.role === 'user').at(-1)).includes('[SYSTEM NOTIFICATION')), 'the turn the CLI starts by itself');
    onTurnEnd = (n) => { if (n === 2) out.atCliTurnEnd = { ...state(), cliTurn: sdk.sdkCliTurn(WS) }; };
    sendAwaiting('P2', 'SLOW 1500');
    await until(() => sdk.__unhandedCountForTests(WS) === 0 && sdk.sdkGateProbe(WS)?.gateHeld === true, 'P2 handed over');
    out.held = state();
    await until(() => turnEnds.length >= 2, 'the CLI turn end');
    await sleep(500);
    out.between = state();
    await until(() => turnEnds.length >= 3, 'the turn of P2');
    await sleep(1000);
    out.end = state();
  } else if (arm === 'receipt-timeout') {
    sendAwaiting('P1', 'DO-SLEEP 5');
    await until(toolRunning, 'the tool');
    midTurn();
    sendAwaiting('P2', 'not read in time', 'auto', 1000);
    await until(() => receipts.P2 !== null, 'the receipt');
    out.atTimeout = { ...state(), receipt: receipts.P2, toolStillRunning: toolRunning() };
    await until(() => turnEnds.length >= 1, 'the turn end');
    await sleep(2000);
    out.end = state();
  } else if (arm === 'wake-dropped') {
    // The production wake path: bus mail → the sweep → `sdkStartAndDeliver` → the running turn.
    const busMod = await import(`${REPO}/src/main/bus.ts`);
    const wake = await import(`${REPO}/src/main/bus-wake.ts`);
    const delivery = await import(`${REPO}/src/main/sdk-delivery.ts`);
    sendAwaiting('P1', 'HANG');
    await until(() => requests().length >= 1, 'the hung request');
    midTurn();
    wake.setWakeRoster(() => [{ reader: WS, wakeable: true, runId: COORD }]);
    wake.setWakeDeliver((id, text) => delivery.sdkStartAndDeliver(id, text));
    wake.__freezeSwitchForTests(true);
    busMod.send(db, { runId: COORD, sender: COORD, recipient: WS, kind: 'status', body: 'MARK-P2 new mail' });
    await wake.sweepBusWake();
    await handedOver(2);
    out.mid = { ...state(), marked: !!wake.__peekWakeLedgerForTests(WS) };
    sdk.__backdateStreamForTests(WS, 11 * 60_000);
    out.released = sdk.sdkReleaseStrandedGate(WS, sdk.sdkRunningTurn(WS));
    out.end = { ...state(), marked: !!wake.__peekWakeLedgerForTests(WS) };
  } else if (arm === 'crash') {
    sendAwaiting('P1', 'HANG');
    await until(() => requests().length >= 1, 'the hung request');
    midTurn();
    sendAwaiting('P2', 'never read');
    await handedOver(2);
    out.mid = { receipt: receipts.P2 };
    process.kill((await keeper.probeKeeper(WS)).pid, 'SIGKILL');
    await until(() => receipts.P2 !== null, 'the receipt of the unread message');
    out.end = { receipt: receipts.P2 };
  } else if (arm === 'watchdog') {
    sendAwaiting('P1', 'HANG');
    await until(() => requests().length >= 1, 'the hung request');
    midTurn();
    sendAwaiting('P2', 'never read');
    await handedOver(2);
    out.mid = { ...state(), receipt: receipts.P2 };
    const turn = sdk.sdkRunningTurn(WS);
    out.releasedWhileNotSilent = sdk.sdkReleaseStrandedGate(WS, turn);
    sdk.__backdateStreamForTests(WS, 11 * 60_000);
    out.released = sdk.sdkReleaseStrandedGate(WS, turn);
    await sleep(500);
    out.end = { ...state(), receipt: receipts.P2 };
  } else if (paused) {
    const busPause = await import(`${REPO}/src/main/bus-pause.ts`);
    const { pauseRecordForMember } = await import(`${REPO}/src/main/bus-pause-records.ts`);
    const { sweepPauseTrap } = await import(`${REPO}/src/main/pause-trap.ts`);
    const { buildPauseTrapDeps } = await import(`${REPO}/src/main/pause-trap-host.ts`);
    sendAwaiting('P1', 'DO-SLEEP 8');
    await until(toolRunning, 'the tool');
    busPause.setRunPause(db, COORD, true, COORD);
    out.pausedAt = busPause.activePauseFor(db, COORD)?.pausedAt ?? null;
    if (arm === 'pause-human') {
      midTurn();
      sendAwaiting('P2', 'the human, during the pause', 'human');
      await handedOver(2);
    }
    if (arm === 'pause-takeback') {
      midTurn();
      sendAwaiting('P2', 'the human, not read in time', 'human', 1000);
      await until(() => receipts.P2 !== null, 'the receipt');
    }
    out.before = state();
    out.sweep = await sweepPauseTrap(buildPauseTrapDeps());
    out.interrupt = pauseRecordForMember(db, COORD, WS, out.pausedAt)?.activity?.interrupt ?? null;
    await until(() => turnEnds.length >= 1, 'the turn end');
    await sleep(1500);
    out.end = state();
  } else throw new Error(`unknown arm ${arm}`);
  out.turnEndEvents = turnEnds;
  out.requests = requests().map((r) => carried(r.messages));
} catch (e) {
  out.error = String(e?.stack ?? e);
  out.state = state();
}

try {
  keeper.forbidKeeperLaunch(WS);
  const tree = keeper.snapshotKeeperTree(WS);
  await sdk.sdkStop?.(WS).catch?.(() => {});
  await keeper.killKeeper(WS, 'turn-messages-rig-teardown').catch(() => {});
  await keeper.killKeeperTree(WS, tree, 'turn-messages-rig-teardown').catch(() => {});
} catch (e) {
  out.error = out.error ?? `teardown: ${String(e?.stack ?? e)}`;
}
await api.stop().catch(() => {});
console.log(JSON.stringify({ turnMessages: out }));
process.exit(0);
