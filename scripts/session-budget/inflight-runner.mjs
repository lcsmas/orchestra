// One in-flight-history rig run (#1213), INSIDE the session-budget containment (harness.mjs `runInflightArm`): the captured
// transcript is the workspace's conversation, and Orchestra's real `sdkHistory` / `sdkRewind` / `recycleSession` run over it with
// the real keeper and the real `claude` CLI against the local fake API (zero tokens). Last stdout line: `{"inflight": {...}}`.
import fs from 'node:fs';
import path from 'node:path';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

const cfg = JSON.parse(process.env.SB_CONFIG ?? '{}');
const { REPO, root, arm, scenario, mutant = null, timeoutMs = 90_000 } = cfg;
const HERE = path.join(REPO, 'scripts', 'session-budget');

const { assertScratch } = await import(`${HERE}/scratch-guard.mjs`);
const home = path.join(root, 'home');
const orchHome = path.join(root, 'orchestra');
const cfgDir = path.join(home, '.claude');
if (!Array.isArray(cfg.live) || cfg.live.length === 0) throw new Error('inflight-runner: cfg.live is absent or empty — refusing to run without the scratch guard\'s live list');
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
fs.writeFileSync(path.join(repoDir, 'README.md'), '# in-flight rig\n');
execFileSync('git', ['init', '-q'], { cwd: repoDir });
execFileSync('git', ['add', '.'], { cwd: repoDir });
execFileSync('git', ['-c', 'user.email=rig@invalid', '-c', 'user.name=rig', 'commit', '-qm', 'init'], { cwd: repoDir });

const api = await startFakeApi({
  apiPort: cfg.apiPort, proxyPort: cfg.proxyPort, keepMessages: true,
  reply: (rec) => (rec.tools > 0 ? { text: 'REPLY-RIG' } : undefined),
});
if (api.proxyUrl !== process.env.HTTPS_PROXY || process.env.NODE_USE_ENV_PROXY !== '1') {
  throw new Error(`inflight-runner: not routed through the recording proxy (HTTPS_PROXY=${process.env.HTTPS_PROXY}, proxy=${api.proxyUrl})`);
}
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
Object.assign(process.env, {
  ANTHROPIC_BASE_URL: api.url,
  ANTHROPIC_API_KEY: 'sk-ant-api03-inflight-rig-fake-key-not-real',
  HTTPS_PROXY: api.proxyUrl, HTTP_PROXY: api.proxyUrl, https_proxy: api.proxyUrl, http_proxy: api.proxyUrl,
  NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
});

const keeperSrc = path.join(REPO, 'dist-electron', 'keeper.js');
if (!fs.existsSync(keeperSrc)) throw new Error('dist-electron/keeper.js missing — run `pnpm run build:keeper` (harness.ensureBuilt does)');
fs.mkdirSync(path.join(orchHome, 'bin'), { recursive: true });
fs.copyFileSync(keeperSrc, path.join(orchHome, 'bin', 'keeper.js'));

const { initPlatform } = await import(`${REPO}/src/main/platform/index.ts`);
const events = [];
initPlatform({
  kind: 'headless-inflight-rig',
  broadcast: (channel, _wsId, ev) => { if (channel === 'agent:event' && ev) events.push(ev); },
  broadcastPtyData: () => {}, canBroadcast: () => true, isFocused: () => false, hasAttachedUi: () => false,
  notify: () => {}, openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {},
  openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => orchHome, getLogsDir: () => `${orchHome}/logs`, getAppVersion: () => '0.0.0-inflight-rig',
  getAppMetrics: () => [], isEncryptionAvailable: () => false, encryptString: (s) => s, decryptString: (s) => s,
});

const { store } = await import(`${REPO}/src/main/store.ts`);
const sdk = await import(`${REPO}/src/main/agent-sdk.ts`);
const keeper = await import(`${REPO}/src/main/keeper-client.ts`);
const { mangleProjectDir } = await import(`${REPO}/src/main/workspaces.ts`);
const { emptySession, foldEvent, foldEvents } = await import(`${REPO}/src/shared/agent-events.ts`);
const { pendingPromptKey } = await import(`${REPO}/src/shared/pending-prompts.ts`);
const { previousRewindId } = await import(`${REPO}/src/shared/rewind-target.ts`);

// The captured transcript, as this workspace's session.
const captured = fs.readFileSync(path.join(REPO, 'src', 'shared', 'fixtures', 'inflight-transcript.jsonl'), 'utf8');
const lines = captured.split('\n').filter(Boolean).map((l) => JSON.parse(l));
const sessionId = lines.find((e) => e.sessionId)?.sessionId;
const transcript = path.join(cfgDir, 'projects', mangleProjectDir(repoDir), `${sessionId}.jsonl`);
fs.mkdirSync(path.dirname(transcript), { recursive: true });
// `long`: more than the 4 MiB `sdkHistory` reads follows the messages (lines of a type the CLI and the history ignore).
const filler = scenario === 'recovery-long' ? Array.from({ length: 6 }, () => ({ type: 'rig-filler', pad: 'x'.repeat(1024 * 1024) })) : [];
fs.writeFileSync(transcript, [...lines, ...filler].map((e) => JSON.stringify(e.cwd ? { ...e, cwd: repoDir } : e)).join('\n') + '\n');
const planted = lines.length + filler.length;

const WS_ID = 'ws-inflight';
await store.load?.();
await store.upsertWorkspace({
  id: WS_ID, name: 'inflight-rig', kind: 'scratch', repoPath: '', worktreePath: repoDir,
  status: 'idle', createdAt: Date.now(), hasInput: true, sdkSessionId: sessionId,
});

const deadline = Date.now() + timeoutMs;
const until = async (what, fn) => {
  while (!(await fn())) {
    const failed = events.find((e) => e.type === 'error');
    if (failed) throw new Error(`agent error event: ${failed.message}`);
    if (Date.now() > deadline) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};
const turnEnds = () => events.filter((e) => e.type === 'turn-end').length;
const userRows = (session) => session.messages.filter((m) => m.role === 'user').map((m) => String(m.text ?? ''));
const reopen = async () => foldEvents(emptySession(WS_ID), await sdk.sdkHistory(WS_ID));
/** Everything the model was given by its latest request, as one string. */
const modelSaw = () => JSON.stringify([...api.requests].reverse().find((r) => r.type === 'model' && r.tools > 0)?.messages ?? []);

const out = { arm, mutant, scenario };
let error = null;
try {
  const history = await reopen();
  out.before = userRows(history);
  if (scenario === 'rewind') {
    const opening = history.messages.find((m) => m.text?.startsWith('OPENING-A'));
    // What the desktop sends: the opening message's target and its predecessor.
    const ev = await sdk.sdkRewind(WS_ID, opening.rewindId, previousRewindId(history.messages, opening.rewindId));
    out.live = userRows(foldEvent(history, ev));
    out.reopened = userRows(await reopen());
    const want = turnEnds() + 1;
    await sdk.sdkSend(WS_ID, 'PROMPT-NEW after the rewind.');
    await until('the turn after the rewind', () => turnEnds() >= want);
    const saw = modelSaw();
    out.model = { kept: saw.includes('OPENING-0'), dropped: !/OPENING-A|IN-FLIGHT|TOO-LATE|MERGED/.test(saw), hasNew: saw.includes('PROMPT-NEW') };
    out.reopenedAfterSend = userRows(await reopen());
  } else {
    // A crash with prompts still owed: what `sdkSend` persists (id = the send uuid). Every one but the last two was read.
    const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const promptOf = (e) => (e.type === 'attachment' ? e.attachment?.prompt : e.message?.content);
    const textOf = (c) => (typeof c === 'string' ? c : (c ?? []).filter((b) => b.type === 'text').map((b) => b.text).join(''));
    const sentText = (n) => {
      const own = lines.find((e) => (e.type === 'user' && e.uuid === uuid(n) && !e.mergedSendUuids) || e.attachment?.source_uuid === uuid(n));
      if (own) return textOf(promptOf(own));
      const merged = lines.find((e) => e.mergedSendUuids);
      return merged.message.content.filter((b) => b.type === 'text')[[...merged.mergedSendUuids, merged.uuid].indexOf(uuid(n))].text.replace(/\n$/, '');
    };
    const read = [1, 2, 3, 4, 5, 8, 9, 10];
    const sentAt = Date.parse(lines.find((e) => e.uuid === uuid(1)).timestamp) - 1000;
    const entry = (id, text, at) => ({ id, key: pendingPromptKey({ text }), text, at });
    const unread = ['UNREAD-ONE the crash came first.', sentText(2)]; // the second repeats a message read earlier
    await store.upsertWorkspace({
      ...store.getWorkspace(WS_ID),
      sdkPendingPrompts: [
        ...read.map((n) => entry(uuid(n), sentText(n), sentAt)),
        ...unread.map((text, i) => entry(uuid(100 + i), text, Date.now())),
      ],
    });
    out.unread = unread;
    const { recycleSession } = await import(`${REPO}/src/main/session-watchdog.ts`);
    const want = turnEnds() + unread.length;
    await recycleSession(WS_ID, 'in-flight rig: the session crashed', 'watchdog-stall');
    await until('the re-sent turns', () => turnEnds() >= want);
    await until('the pending prompts cleared', () => !store.getWorkspace(WS_ID)?.sdkPendingPrompts?.length);
    await recycleSession(WS_ID, 'in-flight rig: a second recovery', 'watchdog-stall');
    await new Promise((r) => setTimeout(r, 1500));
    out.resent = events.filter((e) => e.type === 'user-message').map((e) => String(e.text ?? ''));
    // What the CLI wrote after the crash: what the agent really received.
    out.received = fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean).slice(planted).map((l) => JSON.parse(l))
      .filter((e) => e.type === 'user' || e.attachment?.type === 'queued_command').map((e) => textOf(promptOf(e))).filter(Boolean);
  }
} catch (e) {
  error = String(e?.stack ?? e);
}

try {
  keeper.forbidKeeperLaunch(WS_ID);
  const tree = keeper.snapshotKeeperTree(WS_ID);
  await sdk.sdkStop?.(WS_ID).catch?.(() => {});
  await keeper.killKeeper(WS_ID, 'inflight-rig-teardown').catch(() => {});
  await keeper.killKeeperTree(WS_ID, tree, 'inflight-rig-teardown').catch(() => {});
} catch (e) {
  error = error ?? `teardown: ${String(e?.stack ?? e)}`;
}
await api.stop().catch(() => {});
if (error) out.error = error;
console.log(JSON.stringify({ inflight: out }));
process.exit(0);
