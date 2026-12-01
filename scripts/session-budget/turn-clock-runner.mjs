// One turn-clock-rig run (#747 case 2), INSIDE the session-budget containment (harness.mjs `runTurnClockArm`): Orchestra's REAL path — agent-sdk.ts `sdkSend` (turn 1), then the loop's order as the host
// delivers it (`sdkStartAndDeliver`, turn 2), through the real keeper and the real `claude` CLI, against the local fake API (zero tokens). It records the SESSION's own turn clock (`sdkTurnClock`) around
// each turn: the host's knowledge of "a turn started after the order / ended at" that does not depend on the hook spool (this rig has NO attached UI, so the spool is never drained — the case the clock exists for).
// Last stdout line: `{"turnClock": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, arm, mutant = null, timeoutMs = 90_000, exitDelayMs = 0, cold = false } = cfg;
const HERE = path.join(REPO, 'scripts', 'session-budget');

const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const orchHome = path.join(root, 'orchestra');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('turn-clock-runner: cfg.live is absent or empty — refusing to run without the scratch guard\'s live list');
for (const [label, p] of [['HOME', home], ['ORCHESTRA_HOME', orchHome], ['CLAUDE_CONFIG_DIR', cfgDir]]) assertScratch(label, p, root, cfg.live);
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(orchHome, { recursive: true });
process.env.HOME = home;
process.env.ORCHESTRA_HOME = orchHome;
process.env.CLAUDE_CONFIG_DIR = cfgDir;

if (mutant) register(pathToFileURL(`${HERE}/mutants.mjs`).href, { parentURL: import.meta.url, data: { mutant } });

const { startFakeApi } = await import(`${HERE}/fake-anthropic-api.mjs`);

// A tiny git repo: turn 2 CREATES a file, so the file half of the rewind is observable too.
const repoDir = path.join(root, 'repo');
fs.mkdirSync(repoDir, { recursive: true });
fs.writeFileSync(path.join(repoDir, 'README.md'), '# turn-clock rig\n');
// `exitDelayMs`: a SessionEnd hook that holds a gracefully-stopped CLI alive — widens the window in which the next
// send can attach to the dying CLI (a real workspace's shutdown is slower than this bare fixture's ~25 ms).
if (exitDelayMs) {
  fs.mkdirSync(path.join(repoDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.claude', 'settings.json'), JSON.stringify({
    hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `sleep ${exitDelayMs / 1000}` }] }] },
  }));
}
execFileSync('git', ['init', '-q'], { cwd: repoDir });
execFileSync('git', ['add', '.'], { cwd: repoDir });
execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: repoDir });
const created = path.join(repoDir, 'created-by-turn-2.txt');

// Each prompt carries a marker; the fake model answers by the LAST user message's marker. NEW is checked before T1:
// a wrong cut merges the dangling T1 prompt and the new prompt into one user message.
const lastUser = (msgs) => JSON.stringify([...(msgs ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '');
const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    const last = lastUser(rec.messages);
    if (last.includes('PROMPT-ORDER')) return { text: 'REPLY-ORDER' };
    if (last.includes('PROMPT-T1')) return { text: 'REPLY-T1' };
    return { text: 'REPLY-UNROUTED' };
  },
});
if (api.proxyUrl !== process.env.HTTPS_PROXY || process.env.NODE_USE_ENV_PROXY !== '1') {
  throw new Error(`turn-clock-runner: not routed through the recording proxy (HTTPS_PROXY=${process.env.HTTPS_PROXY}, proxy=${api.proxyUrl})`);
}
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: 'sk-ant-api03-turn-clock-rig-fake-key-not-real',
  HTTPS_PROXY: api.proxyUrl, HTTP_PROXY: api.proxyUrl, https_proxy: api.proxyUrl, http_proxy: api.proxyUrl,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
});

const keeperSrc = path.join(REPO, 'dist-electron', 'keeper.js');
if (!fs.existsSync(keeperSrc)) throw new Error('dist-electron/keeper.js missing — run `pnpm run build:keeper` (harness.ensureBuilt does)');
fs.mkdirSync(path.join(orchHome, 'bin'), { recursive: true });
fs.copyFileSync(keeperSrc, path.join(orchHome, 'bin', 'keeper.js'));

const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
let turnEnds = 0;
let errorEvent = null;
const rewindEvents = [];
initPlatform({
  kind: 'headless-turn-clock-rig',
  broadcast: (channel, _wsId, ev) => {
    if (channel !== 'agent:event' || !ev) return;
    if (ev.type === 'turn-end') turnEnds++;
    if (ev.type === 'error' && !errorEvent) errorEvent = ev;
    if (ev.type === 'session/rewind') rewindEvents.push(ev);
  },
  broadcastPtyData: () => {}, canBroadcast: () => true, isFocused: () => false, hasAttachedUi: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => orchHome, getLogsDir: () => `${orchHome}/logs`, getAppVersion: () => '0.0.0-turn-clock-rig',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const keeper = await import(`${REPO}/src/main/keeper-client.ts`);

const WS_ID = 'ws-turn-clock';
await store.load?.();
await store.upsertWorkspace({
  id: WS_ID, name: 'turn-clock-rig', kind: 'scratch', repoPath: '', worktreePath: repoDir,
  status: 'idle', createdAt: Date.now(), hasInput: true,
});

const delivery = await import(`${REPO}/src/main/sdk-delivery.ts`);
const deadline = Date.now() + timeoutMs;
const waitTurnEnd = async (want, what) => {
  while (turnEnds < want && !errorEvent && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  if (errorEvent) throw new Error(`agent error event: ${errorEvent.message}`);
  if (turnEnds < want) throw new Error(`${what} never ended`);
};
const out = { arm, mutant };
let error = null;
try {
  out.clockBeforeAnyTurn = sdk.sdkTurnClock(WS_ID);
  const t1 = Date.now();
  await sdk.sdkSend(WS_ID, 'PROMPT-T1 reply alpha.');
  await waitTurnEnd(1, 'turn 1');
  out.t1 = { sentAt: t1, clock: sdk.sdkTurnClock(WS_ID) };
  await new Promise((r) => setTimeout(r, 1500)); // the session is idle now: a loop reading "idle since" must be the END of turn 1
  const t2 = Date.now(); // the loop's order, delivered the way the host does it (the Réveil's seam: a live session gets it as its next turn)
  const ok = await delivery.sdkStartAndDeliver(WS_ID, 'PROMPT-ORDER connect now.');
  out.orderDelivered = ok;
  await waitTurnEnd(2, 'the order turn');
  out.t2 = { sentAt: t2, clock: sdk.sdkTurnClock(WS_ID) };
  // what the SPOOL-fed state says: this rig drains no spool (no attached UI), so the workspace never got a turn-start stamp from hooks
  out.spoolStamp = store.getWorkspace(WS_ID)?.lastTurnStartAt ?? null;
  out.sawOrder = JSON.stringify(api.requests.filter((r) => r.type === 'model' && r.tools > 0).map((r) => r.messages ?? [])).includes('PROMPT-ORDER');
} catch (e) {
  error = String(e?.stack ?? e);
}

try {
  keeper.forbidKeeperLaunch(WS_ID);
  const tree = keeper.snapshotKeeperTree(WS_ID);
  await sdk.sdkStop?.(WS_ID).catch?.(() => {});
  await keeper.killKeeper(WS_ID, 'turn-clock-rig-teardown').catch(() => {});
  await keeper.killKeeperTree(WS_ID, tree, 'turn-clock-rig-teardown').catch(() => {});
} catch (e) {
  error = error ?? `teardown: ${String(e?.stack ?? e)}`;
}
await api.stop().catch(() => {});
if (error) out.error = error;
console.log(JSON.stringify({ turnClock: out }));
process.exit(0);
