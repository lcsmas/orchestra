// One no-client rig run (#458), INSIDE the session-budget containment (harness.mjs `runNoClientArm`): the REAL session path
// (agent-sdk.ts `sdkSend` → real keeper → real `claude` CLI against the fake API, zero tokens) parks REAL permission requests and
// AskUserQuestions with NO desktop client attached; the PRODUCTION host-clients (`connectedClientKinds` / `parkedRequests` /
// `noteClientsChanged`), the production phone routes (`mobileRpcHandlers`) and the production Slack bridge answer them.
//   arm `no-client`: phone / Slack / a desktop that attaches later answer; the member waits; « parked » is reported with none connected.
//   arm `restart`  : phase A (a child process = the host) parks a permission and is SIGKILLed; this process (= the restarted host)
//                    sees the record, a client attaches, the request is re-raised and the phone's answer reaches the member's turn.
//   mutants (src rewrites, mutants.mjs `nc-*`): each must turn exactly its clause RED (see no-client.mjs).
// Last stdout line: `{"noClient": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, arm, mutant = null, timeoutMs = 90_000 } = cfg;
const PHASE = process.env.NC_PHASE ?? 'main';
const HERE = path.join(REPO, 'scripts', 'session-budget');

const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const orchHome = path.join(root, 'orchestra');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('no-client-runner: cfg.live is absent or empty — refusing to run without the scratch guard\'s live list');
for (const [label, p] of [['HOME', home], ['ORCHESTRA_HOME', orchHome], ['CLAUDE_CONFIG_DIR', cfgDir]]) assertScratch(label, p, root, cfg.live);
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(orchHome, { recursive: true });
process.env.HOME = home;
process.env.ORCHESTRA_HOME = orchHome;
process.env.CLAUDE_CONFIG_DIR = cfgDir;

const repoDir = path.join(root, 'repo');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lastUser = (msgs) => JSON.stringify([...(msgs ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '');
const ASK = (n) => ({ questions: [{ question: `Which branch (${n})?`, header: 'Branch', multiSelect: false, options: [{ label: `main-${n}`, description: 'the trunk' }, { label: `dev-${n}`, description: 'the integration branch' }] }] });

let api = null;
// the mutant rewrites src as it loads — in the parking host (phase A) too, or a record-writing mutant would never bite
if (mutant) register(pathToFileURL(`${HERE}/mutants.mjs`).href, { parentURL: import.meta.url, data: { mutant } });
if (PHASE === 'main') {
  const { startFakeApi } = await import(`${HERE}/fake-anthropic-api.mjs`);
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# no-client rig\n');
  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: repoDir });
  api = await startFakeApi({
    apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
    reply: (rec) => {
      if (!(rec.tools > 0)) return undefined;
      const last = lastUser(rec.messages);
      if (last.includes('tool_result')) return { text: 'REPLY-AFTER-TOOL' };
      const perm = /PROMPT-PERM-([A-Z0-9]+)/.exec(last);
      if (perm) return { toolUse: { name: 'Bash', input: { command: `touch ${repoDir}/perm-${perm[1]}.ran`, description: `touch perm-${perm[1]}.ran` } } };
      const ask = /PROMPT-ASK-(\d)/.exec(last);
      if (ask) return { toolUse: { name: 'AskUserQuestion', input: ASK(ask[1]) } };
      return { text: 'REPLY-UNROUTED' };
    },
  });
  if (api.proxyUrl !== process.env.HTTPS_PROXY || process.env.NODE_USE_ENV_PROXY !== '1') {
    throw new Error(`no-client-runner: not routed through the recording proxy (HTTPS_PROXY=${process.env.HTTPS_PROXY}, proxy=${api.proxyUrl})`);
  }
  delete process.env.NODE_USE_ENV_PROXY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  Object.assign(process.env, {
    ANTHROPIC_BASE_URL: api.url,
    ANTHROPIC_API_KEY: 'sk-ant-api03-no-client-rig-fake-key-not-real',
    HTTPS_PROXY: api.proxyUrl, HTTP_PROXY: api.proxyUrl, https_proxy: api.proxyUrl, http_proxy: api.proxyUrl,
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  });
}

const keeperSrc = path.join(REPO, 'dist-electron', 'keeper.js');
if (!fs.existsSync(keeperSrc)) throw new Error('dist-electron/keeper.js missing — run `pnpm run build:keeper` (harness.ensureBuilt does)');
fs.mkdirSync(path.join(orchHome, 'bin'), { recursive: true });
fs.copyFileSync(keeperSrc, path.join(orchHome, 'bin', 'keeper.js'));

const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
let desktop = false; // THE desktop client: absent until the rig attaches one
let turnEnds = 0;
let errorEvent = null;
let bridge = null;
const events = [];
initPlatform({
  kind: 'headless-no-client-rig',
  broadcast: (channel, wsId, ev) => {
    if (channel !== 'agent:event' || !ev) return;
    bridge?.onAgentEvent(wsId, ev); // main's broadcast tap, as slack-host.ts feeds it in production
    events.push(ev);
    if (ev.type === 'turn-end') turnEnds++;
    if (ev.type === 'error' && !errorEvent) errorEvent = ev;
  },
  broadcastPtyData: () => true, canBroadcast: () => desktop, isFocused: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => orchHome, getLogsDir: () => `${orchHome}/logs`, getAppVersion: () => '0.0.0-no-client-rig',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const keeper = await import(`${REPO}/src/main/keeper-client.ts`);
const hc = await import(`${REPO}/src/main/host-clients.ts`);
const { createSlackQuestionBridge } = await import(`${REPO}/src/main/slack-question.ts`);
const { mobileRpcHandlers } = await import(`${REPO}/src/main/acces-mobile-routes.ts`);

const WS_ID = 'ws-no-client';
const KEY = 'T1:C1:1700000000.000100';
const OWNER = 'U0OWNER';
let phoneStreams = 0;
let slackUp = false;
hc.configureHostClients({
  desktopAttached: () => desktop,
  phoneConnected: () => phoneStreams > 0,
  slackConnected: () => slackUp,
  liveParked: sdk.sdkParkedByWorkspace,
  reattachSession: sdk.sdkAttachIfDetached,
  hasSession: sdk.sdkHasSession,
  home: () => orchHome,
});

await store.load?.();
if (PHASE === 'main') {
  await store.upsertWorkspace({
    id: WS_ID, name: 'no-client-rig', kind: 'scratch', repoPath: '', worktreePath: repoDir,
    status: 'idle', createdAt: Date.now(), hasInput: true, sdkPermissionMode: 'default', // `default`: a Bash call PARKS (bypass would auto-allow it)
  });
}

const deadline = Date.now() + timeoutMs;
async function until(pred, what) {
  while (!pred()) {
    if (errorEvent) throw new Error(`agent error event: ${errorEvent.message}`);
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}
const live = () => sdk.sdkLiveAnswerables(WS_ID) ?? [];
const parkedPerm = () => live().find((a) => a.type === 'permission-request' && a.name === 'Bash');
const parkedAsk = () => live().find((a) => a.type === 'permission-request' && a.name === 'AskUserQuestion');
const phone = (route, msg) => mobileRpcHandlers.call(route, msg);
const ran = (n) => fs.existsSync(path.join(repoDir, `perm-${n}.ran`));

// ───────────────────────────── phase A: the host that dies ─────────────────────────────
if (PHASE === 'A') {
  await sdk.sdkSend(WS_ID, 'PROMPT-PERM-R please run the tool.');
  await until(() => !!parkedPerm(), 'the permission to park (phase A)');
  process.stdout.write(`NC_A_PARKED ${parkedPerm().requestId}\n`);
  await new Promise(() => {}); // wait for the SIGKILL: the « daemon » dies here, its keeper + CLI do not
}

const out = { arm, mutant };
let error = null;
try {
  if (arm === 'no-client') {
    const toolResults = () => api.requests.filter((r) => r.type === 'model' && r.tools > 0 && lastUser(r.messages).includes('tool_result')).length;
    bridge = createSlackQuestionBridge({
      linkedThreadKeyOf: (wsId) => (wsId === WS_ID ? KEY : undefined),
      postInThread: async (key, text) => void thread.push({ key, text }),
      ownerAllows: (op) => op.user === OWNER,
      answer: sdk.sdkAnswerAskUserQuestion,
      answerPermission: sdk.sdkAnswerPermission,
      now: () => Date.now(),
    });
    var thread = [];

    // ── a permission request, no desktop: parked, waiting, nothing denied ──
    out.clientsAtStart = hc.connectedClientKinds();
    let want = turnEnds + 1;
    await sdk.sdkSend(WS_ID, 'PROMPT-PERM-1 run the tool.');
    await until(() => !!parkedPerm(), 'the first permission to park');
    await sleep(1500);
    out.stillParked = !!parkedPerm() && toolResults() === 0 && !ran('1') && turnEnds < want; // waiting: no tool_result, tool not run, turn open
    out.parkedNone = hc.parkedRequests().map((p) => p.wsId);
    phoneStreams = 1;
    out.parkedWithPhone = hc.parkedRequests().map((p) => p.wsId);
    out.clientsWithPhone = hc.connectedClientKinds();
    phoneStreams = 0; slackUp = true;
    out.parkedWithSlack = hc.parkedRequests().map((p) => p.wsId);
    out.clientsWithSlack = hc.connectedClientKinds();
    slackUp = false;
    out.parkedAgain = hc.parkedRequests().map((p) => p.wsId);
    // ── answered from the PHONE (allow) ──
    out.phoneAllow = await phone('/mobile/permission', { id: WS_ID, requestId: parkedPerm().requestId, behavior: 'allow' });
    await until(() => turnEnds >= want, 'turn 1 to end after the phone allowed');
    out.ran1 = ran('1');
    out.phoneAllowTwice = sdk.sdkAnswerPermission(WS_ID, 'does-not-matter', 'allow');

    // ── answered from the PHONE (deny): the tool does not run ──
    want = turnEnds + 1;
    await sdk.sdkSend(WS_ID, 'PROMPT-PERM-2 run the tool.');
    await until(() => !!parkedPerm(), 'the second permission to park');
    out.phoneDeny = await phone('/mobile/permission', { id: WS_ID, requestId: parkedPerm().requestId, behavior: 'deny' });
    await until(() => turnEnds >= want, 'turn 2 to end after the phone denied');
    out.ran2 = ran('2');

    // ── answered from SLACK (a permission of a fil lié: « oui ») ──
    want = turnEnds + 1;
    await sdk.sdkSend(WS_ID, 'PROMPT-PERM-3 run the tool.');
    await until(() => !!parkedPerm(), 'the third permission to park');
    for (let i = 0; i < 40 && thread.length < 1; i++) await sleep(50); // bounded: a bridge that never posts reads as a failed clause, not a crash
    out.slackPermPost = thread[thread.length - 1]?.text ?? null;
    out.slackColleague = bridge.answerFromSlack({ key: KEY, user: 'U0COLLEAGUE', text: 'oui', ts: '1700000001.000100' });
    await sleep(300);
    out.slackColleagueLeftParked = !!parkedPerm();
    out.slackPerm = bridge.answerFromSlack({ key: KEY, user: OWNER, text: 'oui', ts: '1700000002.000100' });
    for (let i = 0; i < 60 && turnEnds < want; i++) await sleep(50);
    out.ran3 = ran('3');
    if (turnEnds < want) { // Slack did not settle it: free the member through the phone so the next clauses still run (and the clause above reads RED)
      await phone('/mobile/permission', { id: WS_ID, requestId: parkedPerm().requestId, behavior: 'deny' });
      await until(() => turnEnds >= want, 'turn 3 to end after the rig freed it');
    }

    // ── an AskUserQuestion, no desktop: answered from SLACK ──
    want = turnEnds + 1;
    const posts = thread.length;
    await sdk.sdkSend(WS_ID, 'PROMPT-ASK-1 ask me which branch.');
    await until(() => thread.length > posts && !!parkedAsk(), 'the question to be posted in the thread');
    out.slackAsk = bridge.answerFromSlack({ key: KEY, user: OWNER, text: '2', ts: '1700000003.000100' });
    await until(() => turnEnds >= want, 'turn 4 to end after Slack answered the question');
    const askResult1 = api.requests.filter((r) => r.type === 'model' && lastUser(r.messages).includes('tool_result')).slice(-1)[0];
    out.askSlackResult = askResult1 ? lastUser(askResult1.messages) : null;

    // ── an AskUserQuestion, no desktop: answered from the PHONE ──
    want = turnEnds + 1;
    await sdk.sdkSend(WS_ID, 'PROMPT-ASK-2 ask me again.');
    await until(() => !!parkedAsk() && parkedAsk().input?.questions?.[0]?.question?.includes('(2)'), 'the second question to park');
    out.phoneAsk = await phone('/mobile/answer', { id: WS_ID, requestId: parkedAsk().requestId, answers: { 'Which branch (2)?': ['main-2'] } });
    await until(() => turnEnds >= want, 'turn 5 to end after the phone answered the question');
    const askResult2 = api.requests.filter((r) => r.type === 'model' && lastUser(r.messages).includes('tool_result')).slice(-1)[0];
    out.askPhoneResult = askResult2 ? lastUser(askResult2.messages) : null;

    // ── a permission raised with no client, answered by a DESKTOP that attaches later ──
    want = turnEnds + 1;
    await sdk.sdkSend(WS_ID, 'PROMPT-PERM-4 run the tool.');
    await until(() => !!parkedPerm(), 'the fourth permission to park');
    out.parkedBeforeDesktop = hc.parkedRequests().map((p) => p.wsId);
    desktop = true; // the desktop attaches
    hc.noteClientsChanged();
    out.parkedWithDesktop = hc.parkedRequests().map((p) => p.wsId);
    out.clientsWithDesktop = hc.connectedClientKinds();
    out.desktopAllow = sdk.sdkPermissionReply(WS_ID, parkedPerm().requestId, { behavior: 'allow', updatedInput: parkedPerm().input });
    await until(() => turnEnds >= want, 'turn 6 to end after the desktop allowed');
    out.ran4 = ran('4');
    out.deniedAnywhere = events.filter((e) => e.type === 'answerable-resolved').length; // informational
    out.recordLeft = fs.existsSync(path.join(orchHome, 'parked-requests.json'));
  } else if (arm === 'restart') {
    // phase A = the host that parks and dies
    const a = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { env: { ...process.env, NC_PHASE: 'A' }, stdio: ['ignore', 'pipe', 'inherit'] });
    let aOut = '';
    a.stdout.on('data', (d) => (aOut += d));
    await until(() => aOut.includes('NC_A_PARKED'), 'phase A to park a permission');
    out.requestIdA = aOut.split('NC_A_PARKED ')[1].trim();
    a.kill('SIGKILL'); // the daemon dies with the request parked; its keeper + CLI live on
    await new Promise((r) => a.on('close', r));
    await sleep(500);
    out.keeperAlive = (keeper.listLiveKeepers?.() ?? []).includes(WS_ID);
    // the restarted host: no session, a record on disk, no client
    out.sessionAfterRestart = sdk.sdkHasSession(WS_ID);
    out.recordAfterRestart = hc.parkedAcrossRestart();
    out.parkedBeforeClient = hc.parkedRequests().map((p) => p.wsId);
    out.raisedBeforeClient = live().length;
    desktop = true; // a client reattaches
    hc.noteClientsChanged();
    const want = turnEnds + 1;
    if (mutant) await sleep(4000); // a must-FAIL arm: bounded wait, the clause below reads « not re-raised »
    else await until(() => !!parkedPerm(), 'the parked request to be re-raised');
    out.reraised = !!parkedPerm();
    out.sameRequest = parkedPerm()?.requestId === out.requestIdA;
    if (parkedPerm()) {
      // answered from the PHONE — the desktop that attached need not be the one that answers
      out.answer = await phone('/mobile/permission', { id: WS_ID, requestId: parkedPerm().requestId, behavior: 'allow' });
      await until(() => turnEnds >= want, 'the member\'s turn to end after the answer');
    }
    out.ranR = ran('R');
    out.replyAfterAnswer = events.some((e) => JSON.stringify(e).includes('REPLY-AFTER-TOOL') && e.type !== 'permission-request');
    out.recordAfterAnswer = hc.parkedAcrossRestart();
  } else {
    throw new Error(`unknown arm ${arm}`);
  }
} catch (e) {
  error = String(e?.stack ?? e);
}

try {
  keeper.forbidKeeperLaunch(WS_ID);
  const tree = keeper.snapshotKeeperTree(WS_ID);
  await sdk.sdkStop?.(WS_ID).catch?.(() => {});
  await keeper.killKeeper(WS_ID, 'no-client-rig-teardown').catch(() => {});
  await keeper.killKeeperTree(WS_ID, tree, 'no-client-rig-teardown').catch(() => {});
} catch (e) {
  error = error ?? `teardown: ${String(e?.stack ?? e)}`;
}
await api?.stop().catch(() => {});
if (error) out.error = error;
console.log(JSON.stringify({ noClient: out }));
process.exit(0);
