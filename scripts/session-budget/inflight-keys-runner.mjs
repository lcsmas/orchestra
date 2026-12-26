// One in-flight-keys rig run (#1215), INSIDE the session-budget containment (harness.mjs `runInflightKeysArm`): Ctrl/Cmd+Enter and
// Escape through the window's own handlers (`agentSdkSendNow` / `agentSdkInterrupt` / `agentSdkSend`), the REAL session path (agent-sdk.ts →
// keeper → `claude` CLI) against the fake API (zero tokens). Each scenario is its own workspace running a REAL Bash command that writes
// `<name>.started`, sleeps, then writes `<name>.done`: what the model received BEFORE `.done` exists is what was read during the command.
// Last stdout line: `{"inflightKeys": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync, execFile } from 'node:child_process';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, mutant = null, timeoutMs = 120_000 } = cfg;
const HERE = path.join(REPO, 'scripts', 'session-budget');

const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const orchHome = path.join(root, 'orchestra');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('inflight-keys-runner: cfg.live is absent or empty — refusing to run without the scratch guard\'s live list');
for (const [label, p] of [['HOME', home], ['ORCHESTRA_HOME', orchHome], ['CLAUDE_CONFIG_DIR', cfgDir]]) assertScratch(label, p, root, cfg.live);
fs.mkdirSync(cfgDir, { recursive: true });
fs.mkdirSync(orchHome, { recursive: true });
process.env.HOME = home;
process.env.ORCHESTRA_HOME = orchHome;
process.env.CLAUDE_CONFIG_DIR = cfgDir;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const COMMAND_SECONDS = 9;

if (mutant) register(pathToFileURL(`${HERE}/mutants.mjs`).href, { parentURL: import.meta.url, data: { mutant } });
const { startFakeApi } = await import(`${HERE}/fake-anthropic-api.mjs`);

// One repo per scenario: sessions sharing a directory would resume each other's conversation.
const repoOf = (name) => path.join(root, 'repos', name);
function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# in-flight keys rig\n');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: dir });
}

// The model: `CMD-<name>` starts the command once; a request carrying `SLOW-<...>` is answered late; anything else is a short reply.
const started = new Set();
const textsOf = (m) => (typeof m?.content === 'string' ? [m.content] : (m?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text));
const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => {
    if (!(rec.tools > 0)) return undefined;
    const msgs = rec.messages ?? [];
    for (const m of msgs) {
      for (const t of textsOf(m)) {
        const cmd = /CMD-([a-z0-9]+)/.exec(t);
        if (m.role === 'user' && cmd && !started.has(cmd[1])) {
          started.add(cmd[1]);
          return { toolUse: { name: 'Bash', input: { command: `touch ${repoOf(cmd[1])}/${cmd[1]}.started; sleep ${COMMAND_SECONDS}; touch ${repoOf(cmd[1])}/${cmd[1]}.done`, description: `command ${cmd[1]}` } } };
        }
      }
    }
    // The newest USER message (the CLI may append `system` ones after it).
    const last = JSON.stringify(msgs.findLast((m) => m.role === 'user')?.content ?? '');
    return { text: 'REPLY', ...(last.includes('SLOW-') ? { delayMs: 5000 } : {}) };
  },
});
if (api.proxyUrl !== process.env.HTTPS_PROXY || process.env.NODE_USE_ENV_PROXY !== '1') {
  throw new Error(`inflight-keys-runner: not routed through the recording proxy (HTTPS_PROXY=${process.env.HTTPS_PROXY}, proxy=${api.proxyUrl})`);
}
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: 'sk-ant-api03-inflight-keys-rig-fake-key-not-real',
  HTTPS_PROXY: api.proxyUrl, HTTP_PROXY: api.proxyUrl, https_proxy: api.proxyUrl, http_proxy: api.proxyUrl,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
});

const keeperSrc = path.join(REPO, 'dist-electron', 'keeper.js');
if (!fs.existsSync(keeperSrc)) throw new Error('dist-electron/keeper.js missing — run `pnpm run build:keeper` (harness.ensureBuilt does)');
fs.mkdirSync(path.join(orchHome, 'bin'), { recursive: true });
fs.copyFileSync(keeperSrc, path.join(orchHome, 'bin', 'keeper.js'));

const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
const events = new Map(); // wsId → every event the window would receive
initPlatform({
  kind: 'headless-inflight-keys-rig',
  broadcast: (channel, wsId, ev) => {
    if (channel !== 'agent:event' || !ev) return;
    (events.get(wsId) ?? events.set(wsId, []).get(wsId)).push(ev);
  },
  broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => orchHome, getLogsDir: () => `${orchHome}/logs`, getAppVersion: () => '0.0.0-inflight-keys-rig',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const keeper = await import(`${REPO}/src/main/keeper-client.ts`);
const { apiHandlers } = await import(`${REPO}/src/main/api-handlers.ts`);
const { dispatchCallRequest } = await import(`${REPO}/src/main/call-route-host.ts`);
const { registerSessionKey } = await import(`${REPO}/src/main/session-identity-host.ts`);
const { emptySession, foldEvents } = await import(`${REPO}/src/shared/agent-events.ts`);

await store.load?.();
const ids = [];
const SESSIONS = {}; // scenario → the workspaces it opened
let scenario = null;
async function workspace(name) {
  const id = `ws-${name}`;
  (SESSIONS[scenario] ??= []).push(id);
  makeRepo(repoOf(name));
  await store.upsertWorkspace({ id, name: id, kind: 'scratch', repoPath: '', worktreePath: repoOf(name), status: 'idle', createdAt: Date.now(), hasInput: true });
  ids.push(id);
  return id;
}

const deadline = () => Date.now() + 40_000;
async function until(pred, what, by = deadline()) {
  while (!(await pred())) {
    if (Date.now() > by) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}
const file = (name, ext) => path.join(repoOf(name), `${name}.${ext}`);
/** Model requests of the session whose first prompt is `CMD-<name>` or `SLOW-<name>`. */
const requestsOf = (name) => api.requests.filter((r) => r.type === 'model' && r.tools > 0 && (r.messages ?? []).some((m) => textsOf(m).some((t) => t.includes(`CMD-${name}`) || t.includes(`SLOW-${name}`))));
const conversation = (name) => requestsOf(name).at(-1)?.messages ?? [];
const userTexts = (msgs) => msgs.filter((m) => m.role === 'user').flatMap(textsOf).filter((t) => !t.startsWith('<system-reminder>'));
const occurrences = (name, mark) => userTexts(conversation(name)).reduce((n, t) => n + t.split(mark).length - 1, 0);
const toolResults = (name) => JSON.stringify(conversation(name).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result'));
/** Error rows the window would show, over every session of the scenario. */
const errorsOf = (name) => (SESSIONS[name] ?? []).flatMap((ws) => (events.get(ws) ?? []).filter((e) => e.type === 'error').map((e) => e.message));
const turnEnds = (ws) => (events.get(ws) ?? []).filter((e) => e.type === 'turn-end').length;
const view = (ws) => foldEvents(emptySession(ws), events.get(ws) ?? []);
const bubbles = (ws) => view(ws).messages.filter((m) => m.role === 'user').map((m) => ({ text: m.text, queued: m.queued === true }));

/** Send `CMD-<name>` as the composer does and wait for its command to be running. */
async function running(name) {
  const ws = await workspace(name);
  await apiHandlers.agentSdkSend(ws, `CMD-${name} run it`);
  await until(() => fs.existsSync(file(name, 'started')), `${name}: the command to start`);
  return ws;
}
/** The first request that carries `mark`, and whether the command was still running when it reached the model. */
async function readOf(name, mark) {
  await until(() => requestsOf(name).some((r) => userTexts(r.messages).some((t) => t.includes(mark))), `${name}: ${mark} to reach the model`);
  return { duringCommand: !fs.existsSync(file(name, 'done')) };
}
const inOrder = (name, marks) => {
  const all = userTexts(conversation(name)).join('\n');
  const at = marks.map((m) => all.indexOf(m));
  return at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]));
};

// The built CLI → the real /call route (an agent is vouched by its session key; a human's shell sends none).
const CLI = path.join(REPO, 'dist-electron', 'cli.js');
const sock = path.join(root, 'orch.sock');
const server = http.createServer((req, res) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', async () => {
    let reply = {};
    try { reply = req.url === '/call' ? await dispatchCallRequest(JSON.parse(data || '{}')) : {}; } catch (e) { reply = { ok: false, error: String(e?.message ?? e) }; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(reply));
  });
});
await new Promise((r) => server.listen(sock, r));
const AGENT = 'ws-other-agent';
const AGENT_KEY = 'key-of-another-agent-0123456789';
registerSessionKey(AGENT, AGENT_KEY);
const cli = (args, agent) => new Promise((resolve) => {
  const env = { PATH: process.env.PATH, HOME: home, ORCHESTRA_HOME: orchHome, ORCHESTRA_SOCK: sock, NO_COLOR: '1', ...(agent ? { ORCHESTRA_WS_ID: AGENT, ORCHESTRA_SESSION_KEY: AGENT_KEY } : {}) };
  execFile(process.execPath, [CLI, ...args], { env, cwd: root, encoding: 'utf8' }, (err, _stdout, stderr) => resolve({ code: err ? 1 : 0, stderr: stderr.trim().slice(0, 400) }));
});

const SCENARIOS = {
  // 1: Ctrl+Enter during a command: read before the command ends, the command moves to the background and finishes.
  async background() {
    const ws = await running('bg');
    await apiHandlers.agentSdkSendNow(ws, 'URGENT-bg');
    const read = await readOf('bg', 'URGENT-bg');
    const movedToBackground = toolResults('bg').includes('moved to the background');
    await until(() => fs.existsSync(file('bg', 'done')), 'bg: the backgrounded command to finish');
    return { ...read, movedToBackground, commandFinished: true };
  },
  // 2: with messages waiting: taken back and sent with the draft as one message, in order; each still its own bubble.
  async joined() {
    const ws = await running('join');
    await apiHandlers.agentSdkSend(ws, 'WAIT1-join');
    await apiHandlers.agentSdkSend(ws, 'WAIT2-join');
    const waitingBefore = sdk.sdkQueueList(ws).length;
    await apiHandlers.agentSdkSendNow(ws, 'DRAFT-join');
    const read = await readOf('join', 'DRAFT-join');
    const joinedMessage = requestsOf('join').some((r) => r.messages.some((m) => ['WAIT1-join', 'WAIT2-join', 'DRAFT-join'].every((k) => textsOf(m).some((t) => t === k))));
    await until(() => turnEnds(ws) >= 1, 'join: the turn to end');
    await sleep(2500); // a message left waiting would open a second turn here
    return {
      ...read, waitingBefore, joinedMessage,
      order: inOrder('join', ['WAIT1-join', 'WAIT2-join', 'DRAFT-join']),
      once: ['WAIT1-join', 'WAIT2-join', 'DRAFT-join'].map((m) => occurrences('join', m)),
      bubbles: bubbles(ws), waitingAfter: sdk.sdkQueueList(ws).length,
    };
  },
  // 3a: a message that stopped waiting while Ctrl+Enter was taking the others back is not sent by it.
  async gone() {
    const ws = await running('gone');
    await apiHandlers.agentSdkSend(ws, 'WAIT1-gone');
    await apiHandlers.agentSdkSend(ws, 'WAIT2-gone');
    const [, second] = sdk.sdkQueueList(ws);
    const now = apiHandlers.agentSdkSendNow(ws, 'DRAFT-gone'); // takes the first back, then awaits
    const removed = await sdk.sdkQueueRemove(ws, second.id); // the second is no longer waiting when its turn to be taken back comes
    await now;
    await readOf('gone', 'DRAFT-gone');
    await until(() => turnEnds(ws) >= 1, 'gone: the turn to end');
    await sleep(2500);
    return { removed, first: occurrences('gone', 'WAIT1-gone'), second: occurrences('gone', 'WAIT2-gone'), draft: occurrences('gone', 'DRAFT-gone') };
  },
  // 3b: a message READ just before Ctrl+Enter (the model holds it, its reply not out yet) is not sent again.
  async read() {
    const ws = await running('read');
    await apiHandlers.agentSdkSend(ws, 'SLOW-read'); // its reply takes 5 s: read, and not yet named by the stream
    await readOf('read', 'SLOW-read');
    await apiHandlers.agentSdkSendNow(ws, 'DRAFT-read');
    await readOf('read', 'DRAFT-read');
    await sleep(3000);
    return { times: occurrences('read', 'SLOW-read'), draft: occurrences('read', 'DRAFT-read') };
  },
  // 4: Ctrl+Enter with an empty composer sends the waiting messages at once.
  async empty() {
    const ws = await running('empty');
    await apiHandlers.agentSdkSend(ws, 'WAIT1-empty');
    await apiHandlers.agentSdkSend(ws, 'WAIT2-empty');
    await apiHandlers.agentSdkSendNow(ws, '');
    const read = await readOf('empty', 'WAIT1-empty');
    await until(() => turnEnds(ws) >= 1, 'empty: the turn to end');
    await sleep(2500);
    return {
      ...read, order: inOrder('empty', ['WAIT1-empty', 'WAIT2-empty']),
      once: ['WAIT1-empty', 'WAIT2-empty'].map((m) => occurrences('empty', m)),
      emptyBubble: bubbles(ws).some((b) => !b.text), waitingAfter: sdk.sdkQueueList(ws).length,
    };
  },
  // 5: no agent message or host prompt can have a message read at once.
  async humanOnly() {
    const ws = await running('only');
    const agent = await cli(['agent', 'send-now', ws, 'AGENT-only', '--json'], true);
    const peer = sdk.sdkSendAwaitingStart(ws, 'PEER-only', { kind: 'peer', from: AGENT, name: 'other' }, 30_000);
    await sdk.sdkSend(ws, 'HOST-only'); // a host prompt (wake, nudge): the default origin
    await until(() => fs.existsSync(file('only', 'done')) || toolResults('only').includes('moved to the background'), 'only: the command to end');
    const movedToBackground = toolResults('only').includes('moved to the background');
    await peer;
    await readOf('only', 'PEER-only');
    const agentTextSeen = occurrences('only', 'AGENT-only');
    // the positive control: the same command from a human's shell is obeyed
    const human = await running('shell');
    const shell = await cli(['agent', 'send-now', human, 'SHELL-only', '--json'], false);
    const shellRead = shell.code === 0 ? await readOf('shell', 'SHELL-only') : { duringCommand: false };
    return { agent, movedToBackground, agentTextSeen, shell, shellDuringCommand: shellRead.duringCommand };
  },
  // 1b: Ctrl+Enter while the agent only writes a reply: the reply is cut and the message read, with no error row.
  async cut() {
    const ws = await workspace('cut');
    await apiHandlers.agentSdkSend(ws, 'SLOW-cut think hard'); // its reply takes 5 s
    await until(() => requestsOf('cut').length === 1, 'cut: the slow reply to be requested');
    await sleep(500);
    const sentAt = Date.now();
    await apiHandlers.agentSdkSendNow(ws, 'NOW-cut');
    await readOf('cut', 'NOW-cut');
    const readAfterMs = Date.now() - sentAt;
    await sleep(6000);
    const replies = conversation('cut').filter((m) => m.role === 'assistant').length;
    return { readAfterMs, replies, once: occurrences('cut', 'NOW-cut'), running: view(ws).running };
  },
  // 1c: the reply cut, the message's own turn is still the app's: running until it ends.
  async cutSlow() {
    const ws = await workspace('cutslow');
    await apiHandlers.agentSdkSend(ws, 'SLOW-cutslow think hard');
    await until(() => requestsOf('cutslow').length === 1, 'cutslow: the slow reply to be requested');
    await sleep(500);
    await apiHandlers.agentSdkSendNow(ws, 'SLOW-again'); // its own reply takes 5 s
    await readOf('cutslow', 'SLOW-again');
    await sleep(1500);
    const gated = sdk.sdkRunningTurn(ws) !== null && sdk.sdkRunningTurn(ws) !== 'cli';
    await until(() => sdk.sdkRunningTurn(ws) === null, 'cutslow: the turn to end');
    return { gated };
  },
  // 2b: an agent's `agent send` and a slash command waiting are not taken along.
  async theirs() {
    const ws = await running('theirs');
    await cli(['agent', 'send', ws, 'AGENTSEND-theirs', '--json'], true);
    await apiHandlers.agentSdkSend(ws, '/context');
    await apiHandlers.agentSdkSend(ws, 'WAIT-theirs');
    await apiHandlers.agentSdkSendNow(ws, 'DRAFT-theirs');
    await readOf('theirs', 'DRAFT-theirs');
    const joined = requestsOf('theirs').flatMap((r) => r.messages).find((m) => textsOf(m).some((t) => t === 'DRAFT-theirs'));
    const took = textsOf(joined);
    await until(() => userTexts(conversation('theirs')).some((t) => t.includes('AGENTSEND-theirs')), 'theirs: the agent message, later');
    return { took };
  },
  // 6a: Escape stops the turn; the waiting messages are then read, in order.
  async escape() {
    const ws = await running('esc');
    await apiHandlers.agentSdkSend(ws, 'WAIT1-esc');
    await apiHandlers.agentSdkSend(ws, 'WAIT2-esc');
    await apiHandlers.agentSdkInterrupt(ws);
    await readOf('esc', 'WAIT2-esc');
    await until(() => occurrences('esc', 'WAIT2-esc') === 1, 'esc: the second message');
    await sleep(2500);
    return {
      interrupted: toolResults('esc').includes('doesn\'t want to proceed') || toolResults('esc').includes('interrupt'),
      commandKilled: !fs.existsSync(file('esc', 'done')),
      order: inOrder('esc', ['WAIT1-esc', 'WAIT2-esc']),
      once: ['WAIT1-esc', 'WAIT2-esc'].map((m) => occurrences('esc', m)),
      waitingAfter: sdk.sdkQueueList(ws).length,
    };
  },
  // 6b: with none waiting, it stays stopped.
  async escapeAlone() {
    const ws = await running('alone');
    const before = requestsOf('alone').length;
    await apiHandlers.agentSdkInterrupt(ws);
    await until(() => turnEnds(ws) >= 1, 'alone: the interrupted turn to end');
    await sleep((COMMAND_SECONDS + 2) * 1000);
    return { requestsAfter: requestsOf('alone').length - before, commandKilled: !fs.existsSync(file('alone', 'done')), running: view(ws).running };
  },
};

const out = { mutant, scenarios: {} };
let error = null;
try {
  for (const name of cfg.scenarios ?? Object.keys(SCENARIOS)) {
    scenario = name;
    try { out.scenarios[name] = { ...(await SCENARIOS[name]()), errors: errorsOf(name) }; }
    catch (e) { out.scenarios[name] = { error: String(e?.message ?? e) }; }
  }
} catch (e) {
  error = String(e?.stack ?? e);
}

try {
  for (const id of ids) {
    keeper.forbidKeeperLaunch(id);
    const tree = keeper.snapshotKeeperTree(id);
    await sdk.sdkStop?.(id).catch?.(() => {});
    await keeper.killKeeper(id, 'inflight-keys-rig-teardown').catch(() => {});
    await keeper.killKeeperTree(id, tree, 'inflight-keys-rig-teardown').catch(() => {});
  }
} catch (e) {
  error = error ?? `teardown: ${String(e?.stack ?? e)}`;
}
server.close();
await api.stop().catch(() => {});
if (error) out.error = error;
console.log(JSON.stringify({ inflightKeys: out }));
process.exit(0);
