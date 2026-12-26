// One Slack-question rig run (#818), INSIDE the session-budget containment (harness.mjs `runSlackQuestionArm`): the REAL session path
// (agent-sdk.ts `sdkSend` → real keeper → real `claude` CLI against the fake API, zero tokens) parks a REAL AskUserQuestion in a workspace
// the rig declares a fil lié; the PRODUCTION bridge (src/main/slack-question.ts) is tapped onto the session's events with a FAKE SLACK
// (every thread post recorded) and the real `sdkAnswerAskUserQuestion`. Two questions: the first is answered by a colleague (nothing),
// then the owner in the thread; the second by Orchestra first, then the owner in the thread (ignored). Last stdout line: `{"slackQuestion": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, arm, mutant = null, timeoutMs = 90_000 } = cfg;
const HERE = path.join(REPO, 'scripts', 'session-budget');

const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const orchHome = path.join(root, 'orchestra');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('slack-question-runner: cfg.live is absent or empty — refusing to run without the scratch guard\'s live list');
for (const [label, p] of [['HOME', home], ['ORCHESTRA_HOME', orchHome], ['CLAUDE_CONFIG_DIR', cfgDir]]) assertScratch(label, p, root, cfg.live);
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(orchHome, { recursive: true });
process.env.HOME = home;
process.env.ORCHESTRA_HOME = orchHome;
process.env.CLAUDE_CONFIG_DIR = cfgDir;

if (mutant) register(pathToFileURL(`${HERE}/mutants.mjs`).href, { parentURL: import.meta.url, data: { mutant } });

const { startFakeApi } = await import(`${HERE}/fake-anthropic-api.mjs`);

const repoDir = path.join(root, 'repo');
fs.mkdirSync(repoDir, { recursive: true });
fs.writeFileSync(path.join(repoDir, 'README.md'), '# slack-question rig\n');
execFileSync('git', ['init', '-q'], { cwd: repoDir });
execFileSync('git', ['add', '.'], { cwd: repoDir });
execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: repoDir });

const ASK = (n) => ({ questions: [{ question: `Which branch (${n})?`, header: 'Branch', multiSelect: false, options: [{ label: `main-${n}`, description: 'the trunk' }, { label: `dev-${n}`, description: 'the integration branch' }] }] });
const lastUser = (msgs) => JSON.stringify([...(msgs ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '');
const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    const last = lastUser(rec.messages);
    if (last.includes('tool_result')) return { text: 'REPLY-AFTER-ASK' };
    if (last.includes('PROMPT-ASK-1')) return { toolUse: { name: 'AskUserQuestion', input: ASK(1) } };
    if (last.includes('PROMPT-ASK-2')) return { toolUse: { name: 'AskUserQuestion', input: ASK(2) } };
    return { text: 'REPLY-UNROUTED' };
  },
});
if (api.proxyUrl !== process.env.HTTPS_PROXY || process.env.NODE_USE_ENV_PROXY !== '1') {
  throw new Error(`slack-question-runner: not routed through the recording proxy (HTTPS_PROXY=${process.env.HTTPS_PROXY}, proxy=${api.proxyUrl})`);
}
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: 'sk-ant-api03-slack-question-rig-fake-key-not-real',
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
let sawReply = 0;
let bridge = null;
initPlatform({
  kind: 'headless-slack-question-rig',
  broadcast: (channel, _wsId, ev) => {
    if (channel !== 'agent:event' || !ev) return;
    bridge?.onAgentEvent(_wsId, ev); // main's broadcast tap, as slack-host.ts feeds it in production
    if (ev.type === 'turn-end') turnEnds++;
    if (ev.type === 'error' && !errorEvent) errorEvent = ev;
    if (JSON.stringify(ev).includes('REPLY-AFTER-ASK') && ev.type !== 'permission-request') sawReply++;
  },
  broadcastPtyData: () => {}, canBroadcast: () => true, isFocused: () => false, hasAttachedUi: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => orchHome, getLogsDir: () => `${orchHome}/logs`, getAppVersion: () => '0.0.0-slack-question-rig',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const keeper = await import(`${REPO}/src/main/keeper-client.ts`);
const { createSlackQuestionBridge } = await import(`${REPO}/src/main/slack-question.ts`);

const WS_ID = 'ws-slack-question';
const KEY = 'T1:C1:1700000000.000100';
const OWNER = 'U0OWNER';
const COLLEAGUE = 'U0COLLEAGUE';
await store.load?.();
await store.upsertWorkspace({
  id: WS_ID, name: 'slack-question-rig', kind: 'scratch', repoPath: '', worktreePath: repoDir,
  status: 'idle', createdAt: Date.now(), hasInput: true,
});

/** FAKE SLACK: everything the bot would post in the thread. */
const thread = [];
bridge = createSlackQuestionBridge({
  linkedThreadKeyOf: (wsId) => (wsId === WS_ID ? KEY : undefined),
  postInThread: async (key, text) => void thread.push({ key, text }),
  ownerAllows: (op) => op.user === OWNER,
  answer: (wsId, requestId, answers) => sdk.sdkAnswerAskUserQuestion(wsId, requestId, answers),
  now: () => Date.now(),
});

const deadline = Date.now() + timeoutMs;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what) {
  while (!pred()) {
    if (errorEvent) throw new Error(`agent error event: ${errorEvent.message}`);
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}
const toolResultText = (rec) => {
  const m = [...(rec.messages ?? [])].reverse().find((x) => x.role === 'user');
  const c = (Array.isArray(m?.content) ? m.content : []).find((x) => x.type === 'tool_result')?.content;
  return typeof c === 'string' ? c : JSON.stringify(c ?? '');
};
const toolResultRequests = () => api.requests.filter((r) => r.type === 'model' && r.tools > 0 && lastUser(r.messages).includes('tool_result'));

const out = { arm, mutant };
let error = null;
try {
  // ── question 1: a colleague, then the owner, in the thread ──
  let want = turnEnds + 1;
  await sdk.sdkSend(WS_ID, 'PROMPT-ASK-1 ask me which branch.');
  await until(() => thread.length >= 1, 'the question to be posted in the thread');
  await sleep(600); // a second post would land here
  out.posted1 = thread.map((t) => t.text);
  out.live1 = sdk.sdkLiveAnswerables(WS_ID)?.length ?? -1;
  const requestId1 = sdk.sdkLiveAnswerables(WS_ID)?.[0]?.requestId;
  out.colleague = bridge.answerFromSlack({ key: KEY, user: COLLEAGUE, text: '1', ts: '1700000001.000100' });
  await sleep(500);
  out.liveAfterColleague = sdk.sdkLiveAnswerables(WS_ID)?.length ?? -1;
  out.turnEndedAfterColleague = turnEnds >= want;
  out.owner = bridge.answerFromSlack({ key: KEY, user: OWNER, text: '2', ts: '1700000002.000100' });
  await until(() => turnEnds >= want, 'turn 1 to end after the owner answered');
  const tr1 = toolResultRequests();
  out.toolResult1 = tr1.length ? toolResultText(tr1[tr1.length - 1]) : null;
  out.replyAfterAsk1 = sawReply > 0;
  // « vice versa »: Orchestra answering the same question afterwards is refused, never applied twice
  out.orchestraAfterSlack = requestId1 ? sdk.sdkAnswerAskUserQuestion(WS_ID, requestId1, { 'Which branch (1)?': ['main-1'] }) : { ok: null };
  out.toolResultsAfterQ1 = toolResultRequests().length;

  // ── question 2: Orchestra first, then the owner in the thread ──
  want = turnEnds + 1;
  const sawBefore = sawReply;
  const postsBefore2 = thread.length;
  await sdk.sdkSend(WS_ID, 'PROMPT-ASK-2 ask me again.');
  await until(() => thread.length > postsBefore2, 'the second question to be posted in the thread');
  await sleep(300);
  out.posted2 = thread.slice(postsBefore2).map((t) => t.text);
  const requestId2 = sdk.sdkLiveAnswerables(WS_ID)?.[0]?.requestId;
  out.orchestraFirst = requestId2 ? sdk.sdkAnswerAskUserQuestion(WS_ID, requestId2, { 'Which branch (2)?': ['main-2'] }) : { ok: null };
  await until(() => turnEnds >= want, 'turn 2 to end after Orchestra answered');
  const before = toolResultRequests().length;
  out.lateOwner = bridge.answerFromSlack({ key: KEY, user: OWNER, text: '2', ts: '1700000003.000100' });
  await sleep(500);
  const tr2 = toolResultRequests();
  out.toolResult2 = tr2.length ? toolResultText(tr2[tr2.length - 1]) : null;
  out.toolResultsAfterQ2 = tr2.length;
  out.noExtraRequestAfterLate = tr2.length === before;
  out.replyAfterAsk2 = sawReply > sawBefore;
  out.threadPosts = thread.length;
  out.lateNote = thread[thread.length - 1]?.text ?? null;
} catch (e) {
  error = String(e?.stack ?? e);
}

try {
  keeper.forbidKeeperLaunch(WS_ID);
  const tree = keeper.snapshotKeeperTree(WS_ID);
  await sdk.sdkStop?.(WS_ID).catch?.(() => {});
  await keeper.killKeeper(WS_ID, 'slack-question-rig-teardown').catch(() => {});
  await keeper.killKeeperTree(WS_ID, tree, 'slack-question-rig-teardown').catch(() => {});
} catch (e) {
  error = error ?? `teardown: ${String(e?.stack ?? e)}`;
}
await api.stop().catch(() => {});
if (error) out.error = error;
console.log(JSON.stringify({ slackQuestion: out }));
process.exit(0);
