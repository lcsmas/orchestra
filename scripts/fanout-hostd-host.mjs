// #845 — the WINDOWLESS HOST the fanout-hostd rig drives: the real hooks-server + store + bus + the host services of the fanout loop (the dead-loop reaper, the Pause trap + Reprise sweep),
// in its own node process with NO window (platform `hasAttachedUi: false`). It is what `ORCHESTRA_ROLE=hostd` runs in the packaged binary (#456), minus Electron: the rig can kill it (SIGKILL) and start it COLD.
// The ONLY fake is the agents: the SDK delivery seam RECORDS every turn pushed into a member's session (`HOSTD_TURNS`), like composed-night; with HOSTD_FORGE_MIDTURN=1 each Pause finds its members mid-turn and
// their interrupt lands (the trap's `activityOf` / `interrupt`), everything else of the Pause (snapshot, Bilan, Reprise sweep, the resume turn through the Réveil's own delivery) is the shipped code.
// Env: ORCHESTRA_HOME, HOME, HOSTD_REPO (the repo root of the src tree), HOSTD_READY (file written once the socket listens), HOSTD_TURNS (jsonl of the turns), HOSTD_FORGE_MIDTURN.
import fs from 'node:fs';
import path from 'node:path';

const REPO = process.env.HOSTD_REPO;
const READY = process.env.HOSTD_READY;
const TURNS = process.env.HOSTD_TURNS;
if (!REPO || !READY || !TURNS || !process.env.ORCHESTRA_HOME) { console.error('HOSTD_REPO / HOSTD_READY / HOSTD_TURNS / ORCHESTRA_HOME unset'); process.exit(2); }
const home = process.env.ORCHESTRA_HOME;
const mod = (f) => import(`${REPO}/${f}`);

const { initPlatform } = await mod('src/main/platform/index.ts');
initPlatform({
  kind: 'headless-hostd-rig', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => true, isFocused: () => false, hasAttachedUi: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => path.dirname(home), getLogsDir: () => path.join(path.dirname(home), 'logs'), getAppVersion: () => '0.0.0-hostd-rig', getAppMetrics: () => [],
  isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});
(await mod('src/main/logger.ts')).initLogger();
const { store } = await mod('src/main/store.ts');
await store.load?.();
const busMod = await mod('src/main/bus.ts');
await mod('src/main/agent-sdk.ts'); // registers the REAL delivery seam; the recording stub below replaces it
const delivery = await mod('src/main/sdk-delivery.ts');
const ws = await mod('src/main/workspaces.ts');
busMod.initBus();
// the host's bus boot sweeps (index.ts, after initBus): a top-level workspace gets its run, owners their vague, closed runs reconciled
if (store.loadedFromDisk) { await ws.startRunsForParentlessWorkspaces(); await ws.startRunsForOwnerWorkspaces(); ws.reconcileRunClosureAtStart(); }
if (!String(busMod.busPath()).startsWith(path.dirname(home))) { console.error(`SAFETY: bus resolved outside the scratch: ${busMod.busPath()}`); process.exit(2); }

const turn = (o) => fs.appendFileSync(TURNS, `${JSON.stringify({ t: Date.now(), ...o })}\n`);
delivery.registerSdkDelivery({
  hasSession: () => true, hasBackgroundTask: () => false,
  awaitFirstTurn: async () => ({ state: 'ok' }),
  send: async (wsId, text) => { turn({ wsId, text, how: 'send' }); },
  sendAwaitingStart: async (wsId, text) => { turn({ wsId, text, how: 'awaiting' }); return 'started'; },
  start: async (wsId, text) => { turn({ wsId, text, how: 'start' }); },
  stop: async () => {},
});

// ── the host services of the fanout loop, in the order the host path starts them (index.ts: the bus block, the hooks server, the Pause trap) ──
const hooks = await mod('src/main/hooks-server.ts');
await hooks.startHooksServer();
const { startFanoutLoopReaper } = await mod('src/main/fanout-acceptance-wiring.ts');
startFanoutLoopReaper();
const trap = await mod('src/main/pause-trap.ts');
const trapHost = await mod('src/main/pause-trap-host.ts');
const deps = trapHost.buildPauseTrapDeps();
if (process.env.HOSTD_FORGE_MIDTURN === '1') {
  deps.activityOf = async () => ({ surface: 'sdk', turnRunning: true, inFlightTools: [], bgTasks: [] });
  deps.interrupt = async () => 'interrupted';
}
trap.startPauseTrap(deps);

fs.writeFileSync(READY, JSON.stringify({ pid: process.pid, sock: hooks.getHookSocketPath(), at: Date.now() }));
setInterval(() => {}, 1000);
const bye = () => process.exit(0);
process.on('SIGTERM', bye);
process.on('SIGINT', bye);
