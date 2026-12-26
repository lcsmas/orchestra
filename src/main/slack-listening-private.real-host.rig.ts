// #1082 criteria tests (one per numbered criterion): the REAL CLI → hooks socket → REAL host → REAL Slack process against a FAKE Slack → main's real
// routes and files → the REAL session queue; only the SDK's `query` is replaced. What the Slack process sends main is tapped on its fd 3.
// Run by slack-listening-private-criteria.test.ts under scripts/.r2-register.mjs. All names, ids and messages are invented (public repo).

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoute-dm-'));
for (const k of Object.keys(process.env)) if (k.startsWith('ORCHESTRA_')) delete process.env[k];
process.env.ORCHESTRA_HOME = path.join(root, '.orchestra');
process.env.HOME = root;
process.env.XDG_RUNTIME_DIR = root; // the hooks socket stays in the scratch dir
process.env.DOCKER_HOST = 'unix:///nonexistent-docker.sock';
fs.mkdirSync(process.env.ORCHESTRA_HOME, { recursive: true });

// Everything this process or the logger prints, to prove a token / a dropped message never shows there.
let printed = '';
for (const stream of [process.stdout, process.stderr] as const) {
  const write = stream.write.bind(stream);
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    printed += String(chunk);
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stream.write;
}

/** What the Slack process wrote to main (fd 3), and what it printed. */
const TAP = path.join(os.tmpdir(), `ecoute-dm-tap-${process.pid}.log`);
const TAP_MODULE = path.join(root, 'tap.mjs');
fs.writeFileSync(TAP_MODULE, `import net from 'node:net';
import fs from 'node:fs';
const FILE = ${JSON.stringify(TAP)};
const socketWrite = net.Socket.prototype.write;
net.Socket.prototype.write = function (chunk, ...rest) {
  if (this._handle?.fd === 3) fs.appendFileSync(FILE, 'MAIN ' + String(chunk));
  return socketWrite.call(this, chunk, ...rest);
};
const err = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => { fs.appendFileSync(FILE, 'ERR ' + String(chunk)); return err(chunk, ...rest); };
`);

const { startFakeSlack } = await import('../slack-bot/fake-slack.ts');
const TOKENS = { bot: 'xoxb-1111-fake-bot-token-AAAA', app: 'xapp-1-fake-app-token-BBBB', user: 'xoxp-2222-fake-user-token-CCCC' };
const fake = await startFakeSlack(TOKENS);
process.env.ORCHESTRA_SLACK_API_BASE = fake.apiBase;

const { initPlatform } = await import('./platform/index.ts');
initPlatform({
  kind: 'headless-ecoute-dm-test', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => root, getLogsDir: () => `${root}/logs`, getAppVersion: () => '0.0.0-test', getAppMetrics: () => [],
  isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8'),
} as never);
const { store } = await import('./store.ts');
await (store as unknown as { load?: () => Promise<void> }).load?.();
const sdk = await import('./agent-sdk.ts');
const host = await import('./slack-host.ts');
const hooks = await import('./hooks-server.ts');
const { apiHandlers } = await import('./api-handlers.ts');
const { setSlackToken } = await import('./secrets.ts');
const { registerSessionKey } = await import('./session-identity-host.ts');
const ecoutes = await import('./slack-listening.ts');
const { createSlackApi } = await import('../slack-bot/api.ts');
const { parseSlackListeningPrompt } = await import('../shared/slack-listening.ts');
const { wakePlace } = await import('../shared/slack-listening-view.ts');

const OWNER = 'U0OWNER01';
const ALICE = 'U0ALICE01';
const BOB = 'U0BOB0001';
const STRANGER = 'U0OTHER001';
const CHAN = 'C0CHANNEL1';
/** The owner's 1:1 conversations (the bot is in none of them) and the owner's conversation with the bot. */
const DM_ALICE = 'D0ALICE001';
const DM_BOB = 'D0BOB00001';
const DM_STRANGER = 'D0OTHER001';
const DM_BOT = 'D0OWNBOT01';
const USER_IMS = [{ id: DM_ALICE, user: ALICE }, { id: DM_BOB, user: BOB }, { id: DM_STRANGER, user: STRANGER }, { id: DM_BOT, user: 'U0BOT' }];
const READS = ['auth.test', 'conversations.history', 'conversations.list', 'conversations.replies'];

// ---------- the fake SDK ----------

const turns: { ws: string; text: string }[] = [];
const cwdToWs = new Map<string, string>();
sdk.__setQueryFactoryForTests((({ prompt, options }: { prompt: AsyncIterable<{ message?: { content?: unknown } }>; options?: { cwd?: string } }) => {
  const ws = cwdToWs.get(options?.cwd ?? '') ?? '?';
  const out: unknown[] = [{ type: 'system', subtype: 'init', session_id: `s-${ws}`, tools: [], slash_commands: [] }];
  let notify: (() => void) | null = null;
  let closed = false;
  const push = (m: unknown): void => { out.push(m); notify?.(); notify = null; };
  void (async () => {
    for await (const m of prompt) {
      const content = m.message?.content;
      turns.push({ ws, text: typeof content === 'string' ? content : JSON.stringify(content) });
      setTimeout(() => push({ type: 'result', subtype: 'success', session_id: `s-${ws}`, is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, result: `done for ${ws}` }), 20);
    }
  })().catch(() => {});
  return {
    async *[Symbol.asyncIterator]() {
      while (!closed) {
        while (out.length) yield out.shift();
        await new Promise<void>((r) => { notify = r; });
      }
    },
    close: () => { closed = true; notify?.(); },
    interrupt: async () => undefined,
    request: async () => ({ subtype: 'success', response: undefined }),
    setModel: async () => {}, setPermissionMode: async () => {}, applyFlagSettings: async () => {},
    mcpServerStatus: async () => [], supportedCommands: async () => [], supportedModels: async () => [],
    getContextUsage: async () => { await new Promise(() => {}); },
  };
}) as never);

const turnsOf = (ws: { id: string }): { text: string }[] => turns.filter((t) => t.ws === ws.id);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Long enough for a delivered event to have been handled. */
const quiet = (): Promise<void> => sleep(1200);
const until = async (pred: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};

// ---------- the world ----------

let n = 0;
async function workspace(label: string): Promise<{ id: string; key: string }> {
  const id = `ws-${label}-${++n}`;
  const dir = path.join(root, 'trees', id);
  fs.mkdirSync(dir, { recursive: true });
  cwdToWs.set(dir, id);
  await store.upsertWorkspace({ id, name: label, branch: label, kind: 'scratch', repoPath: '', worktreePath: dir, status: 'idle', createdAt: Date.now(), hasInput: false } as never);
  const key = `key-${id}`;
  registerSessionKey(id, key);
  return { id, key };
}

const cli = (ws: { id: string; key: string }, argv: string[]): Promise<{ code: number; out: string; err: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--input-type=module', '-e', "const { runCli } = await import('./src/cli/index.ts'); await runCli(process.argv.slice(1));", '--', ...argv], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, HOME: root, ORCHESTRA_HOME: process.env.ORCHESTRA_HOME, XDG_RUNTIME_DIR: root, ORCHESTRA_SOCK: hooks.getHookSocketPath()!, ORCHESTRA_WS_ID: ws.id, ORCHESTRA_SESSION_KEY: ws.key, ORCHESTRA_NO_AUTOSTART: '1' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });

let tsN = 0;
/** A Slack ts of now: a private message is only ever read from the écoute's opening on. */
const now = (): string => (Date.now() / 1000 + ++tsN / 100_000).toFixed(6);
let threadN = 0;
const thread = (): { ts: string; link: string } => {
  const base = 1_700_000_000 + ++threadN * 1000;
  return { ts: `${base}.000100`, link: `https://team.slack.com/archives/${CHAN}/p${base}000100` };
};

async function open(ws: { id: string; key: string }, ...people: string[]): Promise<{ id: string; out: string; thread: { ts: string; link: string } }> {
  const t = thread();
  const r = await cli(ws, ['slack', 'open', t.link, ...people.flatMap((p) => ['--await', p])]);
  assert.equal(r.code, 0, r.err || r.out);
  return { id: /^listening (\S+)/.exec(r.out)![1], out: r.out, thread: t };
}
const dm = (user: string, channel: string, text: string, ts = now()): Promise<void> => fake.deliver(fake.dm({ user, channel, text, ts }));
const userCalls = (): { method: string; body: Record<string, unknown> }[] => fake.calls.filter((c) => c.as === 'user');
/** Anything written into one of the owner's 1:1 conversations (a message, an edit, a reaction), since call `from`. */
const writesInPrivate = (from: number): string[] => fake.calls.slice(from).filter((c) => /^(chat|reactions)\./.test(c.method) && String(c.body.channel).startsWith('D') && c.body.channel !== DM_BOT).map((c) => `${c.method} ${String(c.body.channel)}`);
const tapped = (): string => (fs.existsSync(TAP) ? fs.readFileSync(TAP, 'utf8') : '');

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(p) : e.isFile() ? [p] : [];
  });
}
/** Where `needle` shows: files of the scratch home, the host's output, what the process printed. */
const holding = (needle: string): string[] => [
  ...filesUnder(root).filter((f) => fs.readFileSync(f).includes(needle)).map((f) => path.relative(root, f)),
  ...(printed.includes(needle) ? ['host output'] : []),
];

const connected = (): Promise<void> => until(() => fake.connections() === 1 && host.slackBotView().health.state === 'connected', 'the Slack process to connect', 25_000);

before(async () => {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.test', '-c', 'user.name=t', ...a]);
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'seed');
  const configDir = path.join(root, 'account');
  fs.mkdirSync(configDir);
  await store.setAccounts([{ id: 'acc-test', label: 'test', configDir }]);
  await store.addRepo({ path: repo, name: 'demo', defaultBranch: 'main', accountId: 'acc-test' } as never);
  await store.setSlackBotSettings({ enabled: true, slackUserId: OWNER, defaultRepo: repo, waitDelayMin: 0, quietStart: '00:00', quietEnd: '00:00' });
  await setSlackToken('bot', TOKENS.bot);
  await setSlackToken('app', TOKENS.app);
  fake.setUsers([
    { id: OWNER, name: 'olive', profile: { display_name: 'Olive' } },
    { id: ALICE, name: 'alice.martin', real_name: 'Alice Martin', profile: { display_name: 'Alice' } },
    { id: BOB, name: 'bob.durand', real_name: 'Bob Durand', profile: { display_name: 'Bob' } },
    { id: STRANGER, name: 'carol', profile: { display_name: 'Carol' } },
    { id: 'U0BOT', name: 'orchestra', profile: { display_name: 'Orchestra' } },
  ]);
  fake.setUserIms(USER_IMS, OWNER);
  fake.setIms([{ id: DM_BOT, user: OWNER }]); // the BOT token's list: the one conversation a demande may come from (#1080)
  await hooks.startHooksServer();
  host.setSlackBotScriptForTest(path.join(ROOT, 'src/slack-bot/index.ts'), ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--import', pathToFileURL(TAP_MODULE).href]);
  host.startSlackBotHost();
  await connected();
});

after(async () => {
  host.stopSlackBotHost();
  hooks.stopHooksServer();
  await fake.close().catch(() => {});
  fs.rmSync(TAP, { force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

// A failed test must not leave écoutes that read the next one's conversations.
beforeEach(() => {
  for (const e of ecoutes.listSlackListenings()) ecoutes.closeSlackListening(e.id);
});

// Declared first: no user token yet.
test('8. without the token, écoutes still work in channels, and the command and the app say that direct messages are not covered', async () => {
  const w = await workspace('bare');
  const e = await open(w, ALICE);
  assert.match(e.out, /Direct messages are NOT covered: no user token/);
  assert.match((await cli(w, ['slack', 'list'])).out, /Direct messages are NOT covered/);
  assert.deepEqual((await apiHandlers.slackBot()).directMessages, { covered: false, reason: 'no user token (Settings > Bot Slack)' });
  assert.equal((await apiHandlers.slackEcoutes()).noDirectMessages, true);
  await dm(ALICE, DM_ALICE, 'private before any token');
  await quiet();
  assert.equal(turnsOf(w).length, 0, 'no token, no private message');
  await fake.deliver(fake.channelMessage({ user: ALICE, channel: CHAN, text: 'the channel still works', ts: now(), threadTs: e.thread.ts }));
  await until(() => turnsOf(w).length === 1, 'the channel wake');
  assert.match(turnsOf(w)[0].text, /the channel still works/);
  assert.equal(userCalls().length, 0);
  ecoutes.closeSlackListening(e.id);
});

/** Set from Settings (the entry the dialog calls); the process restarts with it. */
let withToken: Promise<void> | undefined;
const tokenSet = (): Promise<void> =>
  (withToken ??= (async () => {
    const res = await apiHandlers.setSlackBotToken('user', TOKENS.user);
    assert.equal(res.ok, true);
    await connected();
    assert.deepEqual((await apiHandlers.slackBot()).directMessages, { covered: true });
  })());

test("1. an écoute covers by default the owner's direct messages with its awaited people; the message says it came from a private conversation", async () => {
  await tokenSet();
  const w = await workspace('default');
  const e = await open(w, ALICE); // nothing asks for direct messages
  assert.match(e.out, /What they write your owner in a direct message wakes you too/);
  assert.equal((await apiHandlers.slackEcoutes()).noDirectMessages, undefined);
  const sent = now();
  await dm(ALICE, DM_ALICE, 'the key is in the safe', sent);
  await until(() => turnsOf(w).length === 1, 'the private wake');
  await until(() => ecoutes.listSlackListenings(w.id)[0].lastPrivateTs === sent, 'the private floor to be stored'); // what a restart reads
  assert.ok(turnsOf(w)[0].text.includes(`private conversation: a direct message to your owner (channel ${DM_ALICE}, écoute ${e.id})`), turnsOf(w)[0].text);
  assert.match(turnsOf(w)[0].text, /author: Alice[\s\S]*the key is in the safe/);
  // What the conversation view shows for that turn.
  assert.deepEqual(wakePlace(parseSlackListeningPrompt(turnsOf(w)[0].text)![0].place, {}), { text: 'message privé' });
  ecoutes.closeSlackListening(e.id);
});

test("2. a direct message whose author is not awaited is dropped in the Slack process: never sent to the host, stored or logged", async () => {
  await tokenSet();
  const w = await workspace('drop');
  const e = await open(w, ALICE);
  await dm(STRANGER, DM_STRANGER, 'MARKER-NOT-AWAITED');
  await dm(ALICE, 'D0ALICEBOT', 'MARKER-TO-THE-BOT'); // an awaited person writing to the BOT: not the owner's conversation
  await dm(ALICE, DM_ALICE, 'MARKER-AWAITED'); // control, handled after the other one
  await until(() => turnsOf(w).length === 1, 'the awaited one');
  assert.match(tapped(), /MARKER-AWAITED/, 'the tap sees what the process sends');
  assert.ok(holding(e.id).length > 0, 'the scan reads the stored files'); // the écoute store holds its id
  assert.doesNotMatch(tapped(), /MARKER-NOT-AWAITED|D0OTHER001/);
  assert.deepEqual(holding('MARKER-NOT-AWAITED'), []);
  assert.doesNotMatch(tapped(), /MARKER-TO-THE-BOT|D0ALICEBOT/);
  assert.deepEqual(holding('MARKER-TO-THE-BOT'), []);
  ecoutes.closeSlackListening(e.id);
});

test('3. a message by the owner to a colleague never starts a workspace, wakes an agent or gets a reaction', async () => {
  await tokenSet();
  const from = fake.calls.length;
  const w = await workspace('owner');
  const e = await open(w, ALICE);
  const workspaces = (): number => store.workspaces.length;
  const start = workspaces();
  // Control: the start path is live here — the owner's mention in a channel starts a workspace.
  await fake.deliver(fake.mention({ user: OWNER, channel: CHAN, text: '<@U0BOT> add a readme', ts: now() }));
  await until(() => workspaces() === start + 1, 'the mention to start a workspace', 40_000);
  const asked = fake.calls.length;
  await dm(OWNER, DM_ALICE, 'MARKER-OWNER could you send me the figures');
  await dm(OWNER, DM_ALICE, '<@U0BOT> MARKER-OWNER-MENTION');
  await sleep(4000);
  assert.equal(workspaces(), start + 1, 'no workspace');
  assert.equal(turnsOf(w).length, 0, 'no wake');
  assert.deepEqual(writesInPrivate(from), []);
  assert.deepEqual(fake.calls.slice(asked).filter((c) => String(c.body.channel) === DM_ALICE && c.as === 'bot'), []);
  assert.deepEqual(tapped().split('\n').filter((l) => l.startsWith('MAIN') && l.includes('MARKER-OWNER')), []);
  ecoutes.closeSlackListening(e.id);
});

test("4. the user token is kept in the keyring only, set from the settings and the wizard, never in a log, a setting or the process's environment, and only reads", async () => {
  await tokenSet();
  const keyring = JSON.parse(fs.readFileSync(path.join(root, 'orchestra', 'secrets.json'), 'utf8')) as { slackTokens: { user: { value: string } } };
  assert.equal(Buffer.from(keyring.slackTokens.user.value, 'base64').toString(), TOKENS.user, 'in the keyring file');
  assert.deepEqual(holding(TOKENS.user), [], 'in clear nowhere: no setting, no store, no log');
  assert.deepEqual(holding(keyring.slackTokens.user.value).filter((f) => f !== 'orchestra/secrets.json'), [], 'nor its sealed form outside the keyring');
  assert.doesNotMatch(JSON.stringify(await apiHandlers.slackBot()), /xoxp-/);
  assert.equal((await apiHandlers.slackBot()).tokens.user, true);
  assert.doesNotMatch(tapped().replace(/^MAIN .*$/gm, ''), /xoxp-/, 'not printed by the process');
  const pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
    try {
      return /^PPid:\s+(\d+)$/m.exec(fs.readFileSync(`/proc/${p}/status`, 'utf8'))?.[1] === String(process.pid) && fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('slack-bot/index.ts');
    } catch {
      return false;
    }
  });
  if (process.platform === 'linux') {
    assert.equal(pids.length, 1, 'the Slack process');
    const env = fs.readFileSync(`/proc/${pids[0]}/environ`, 'utf8') + fs.readFileSync(`/proc/${pids[0]}/cmdline`, 'utf8');
    assert.doesNotMatch(env, /xoxp-/);
  }
  assert.ok(userCalls().length > 0);
  assert.deepEqual([...new Set(userCalls().map((c) => c.method))].filter((m) => !READS.includes(m)), []);
  // Anything else is refused before it leaves the process.
  const api = createSlackApi({ botToken: TOKENS.bot, appToken: TOKENS.app, userToken: TOKENS.user, base: fake.apiBase });
  const sent = fake.calls.length;
  for (const method of ['chat.postMessage', 'chat.update', 'reactions.add', 'conversations.join'])
    assert.deepEqual(await api.call(method, { channel: DM_ALICE, text: 'x' }, { token: 'user' }), { ok: false, error: 'user_token_is_read_only' }, method);
  assert.equal(fake.calls.length, sent);
  // Settings and the wizard: a wrong shape is refused; the wizard asks for it hidden and keeps no copy.
  assert.equal((await apiHandlers.setSlackBotToken('user', TOKENS.bot)).ok, false);
  const wizard = fs.readFileSync(path.join(ROOT, 'scripts/slack-bot-wizard.sh'), 'utf8');
  assert.match(wizard, /ask_matching USER_TOKEN .* secret$/m);
  assert.deepEqual(wizard.split('\n').filter((l) => /\$\{?USER_TOKEN/.test(l) && />|tee|curl|env /.test(l)), []);
  // A token that is not the owner's reads nothing.
  fake.setUserIms(USER_IMS, STRANGER);
  assert.equal((await apiHandlers.setSlackBotToken('user', TOKENS.user)).ok, true);
  await connected();
  assert.deepEqual((await apiHandlers.slackBot()).directMessages, { covered: false, reason: 'the user token belongs to another Slack user than the owner' });
  fake.setUserIms(USER_IMS, OWNER);
  assert.equal((await apiHandlers.setSlackBotToken('user', TOKENS.user)).ok, true);
  await connected();
  assert.deepEqual((await apiHandlers.slackBot()).directMessages, { covered: true });
});

test("5. nothing is ever posted or reacted to in the owner's conversation with a colleague", async () => {
  await tokenSet();
  const from = fake.calls.length;
  const w = await workspace('silent');
  const e = await open(w, ALICE);
  await dm(ALICE, DM_ALICE, 'can you check the invoice');
  await until(() => turnsOf(w).length === 1, 'the private wake');
  await quiet(); // the turn has ended
  for (const to of [`https://team.slack.com/archives/${DM_ALICE}/p1700000000000100`, e.id]) {
    const r = await cli(w, ['slack', 'reply', '--to', to, 'answering in private']);
    if (to !== e.id) assert.notEqual(r.code, 0, r.out);
  }
  await fake.deliver(fake.channelMessage({ user: ALICE, channel: CHAN, text: 'and here in public', ts: now(), threadTs: e.thread.ts }));
  // Control: what IS written to Slack is recorded — the channel message gets its reaction.
  await until(() => fake.calls.some((c) => c.method === 'reactions.add' && c.body.channel === CHAN), 'the channel reaction');
  assert.deepEqual(writesInPrivate(from), []);
  ecoutes.closeSlackListening(e.id);
});

test("6. the agent's rules say not to repeat in a thread what was said in private, and to ask the owner instead", async () => {
  await tokenSet();
  const w = await workspace('rules');
  const e = await open(w, ALICE);
  await dm(ALICE, DM_ALICE, 'between us, the date slips');
  await until(() => turnsOf(w).length === 1, 'the private wake');
  const rule = /What someone told you in private stays private: ask the owner before repeating it in a thread\./;
  assert.match(turnsOf(w)[0].text, rule, 'with the private message itself');
  const { stdout } = await promisify(execFile)('curl', ['-s', '--max-time', '5', '--unix-socket', hooks.getHookSocketPath()!, '--data-binary', JSON.stringify({ id: w.id }), 'http://x/slackListeningRules']); // async: the server is this process
  assert.match(stdout, /"listening":true/);
  const { slackListeningRulesScript } = await import('../shared/slack-listening-rules.ts');
  assert.match(slackListeningRulesScript(), rule, 'and what the SessionStart hook re-injects');
  ecoutes.closeSlackListening(e.id);
});

test('7. the catch-up after a disconnection covers these conversations', async () => {
  await tokenSet();
  const from = fake.calls.length;
  // A question more than two read pages behind the floor, answered in its thread during the gap.
  const old = now();
  const between = Array.from({ length: 450 }, () => ({ ts: now(), user: OWNER, text: 'MARKER-OWNER-LINE' }));
  const before = now();
  await sleep(20);
  const w = await workspace('gap');
  const e = await open(w, ALICE);
  fake.setDown(true);
  await until(() => host.slackBotView().health.state !== 'connected', 'the disconnection');
  const asked = now(); // the owner's question, before the gap, answered in its thread during it
  const answer = now();
  const late = now();
  fake.setThread(DM_ALICE, [
    { ts: old, thread_ts: old, reply_count: 1, latest_reply: late, user: OWNER, text: 'MARKER-OLD-QUESTION' },
    { ts: late, thread_ts: old, user: ALICE, text: 'answered under an old question' },
    ...between,
    { ts: before, user: ALICE, text: 'MARKER-BEFORE-OPENING' },
    { ts: asked, thread_ts: asked, reply_count: 1, latest_reply: answer, user: OWNER, text: 'MARKER-OWNER-QUESTION' },
    { ts: answer, thread_ts: asked, user: ALICE, text: 'answered in the thread' },
    { ts: now(), user: ALICE, text: 'missed while away' },
    { ts: now(), user: OWNER, text: 'MARKER-OWNER-LINE' },
  ]);
  fake.setThread(DM_STRANGER, [{ ts: now(), user: STRANGER, text: 'MARKER-STRANGER-MISSED' }]);
  fake.setThread(CHAN, []);
  fake.setDown(false);
  await until(() => turnsOf(w).length === 1, 'the catch-up wake', 40_000);
  assert.match(turnsOf(w)[0].text, /private conversation[\s\S]*missed while away/);
  assert.match(turnsOf(w)[0].text, /answered in the thread/);
  assert.match(turnsOf(w)[0].text, /answered under an old question/);
  assert.doesNotMatch(turnsOf(w)[0].text, /MARKER-/);
  for (const marker of ['MARKER-BEFORE-OPENING', 'MARKER-OLD-QUESTION', 'MARKER-OWNER-QUESTION', 'MARKER-OWNER-LINE', 'MARKER-STRANGER-MISSED']) assert.deepEqual(tapped().split('\n').filter((l) => l.startsWith('MAIN') && l.includes(marker)).map((l) => l.slice(0, 600)), [], marker);
  assert.ok(!userCalls().some((c) => c.method === 'conversations.history' && c.body.channel === DM_STRANGER), 'a conversation with nobody awaited is not read');
  assert.deepEqual(writesInPrivate(from), []);
  // A second reconnection reads again and wakes nobody.
  fake.disconnect();
  await sleep(3000);
  assert.equal(turnsOf(w).length, 1);
  ecoutes.closeSlackListening(e.id);
});

// #1082 review: one side of the catch-up that cannot be read keeps the other waking.
test('7b. a private conversation that cannot be read does not hold back the channel, and is read again', async () => {
  await tokenSet();
  const w = await workspace('half');
  const e = await open(w, ALICE);
  fake.setThread(DM_ALICE, [{ ts: now(), user: ALICE, text: 'private, read on the second try' }]);
  fake.setThread(CHAN, [{ ts: e.thread.ts, user: OWNER, text: 'the question' }, { ts: now(), thread_ts: e.thread.ts, user: ALICE, text: 'public, read at once' }]);
  fake.setDown(true);
  await until(() => host.slackBotView().health.state !== 'connected', 'the disconnection');
  fake.failNext('conversations.history', 'access_denied'); // the thread is read with `replies`: only the private read meets it
  fake.setDown(false);
  await until(() => turnsOf(w).length === 1, 'the channel wake', 40_000);
  assert.match(turnsOf(w)[0].text, /public, read at once/);
  assert.doesNotMatch(turnsOf(w)[0].text, /private, read/);
  await fake.deliver(fake.channelMessage({ user: ALICE, channel: CHAN, text: 'live while the private read is behind', ts: now(), threadTs: e.thread.ts }));
  await until(() => turnsOf(w).length === 2, 'the live channel message', 4000); // before the 5 s retry
  await until(() => turnsOf(w).length === 3, 'the retried private read', 20_000);
  assert.match(turnsOf(w)[2].text, /private, read on the second try/);
  assert.equal(turnsOf(w).filter((t) => /public, read at once/.test(t.text)).length, 1);
  ecoutes.closeSlackListening(e.id);
});

test('9. group direct messages are not covered', async () => {
  await tokenSet();
  const w = await workspace('group');
  const e = await open(w, ALICE);
  await fake.deliver(fake.channelMessage({ user: ALICE, channel: 'G0GROUP001', text: 'MARKER-GROUP', ts: now(), extra: { channel_type: 'mpim' } }));
  await dm(ALICE, DM_ALICE, 'one to one'); // control
  await until(() => turnsOf(w).length === 1, 'the 1:1 wake');
  await quiet();
  assert.equal(turnsOf(w).length, 1);
  assert.doesNotMatch(turnsOf(w)[0].text, /MARKER-GROUP/);
  // The user token covers 1:1 conversations only: it lists no other kind, reads none, and the manifest subscribes to no other event for the owner.
  assert.deepEqual([...new Set(userCalls().filter((c) => c.method === 'conversations.list').map((c) => String(c.body.types)))], ['im']);
  assert.deepEqual(userCalls().filter((c) => c.body.channel && !String(c.body.channel).startsWith('D')), []);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/slack/app-manifest.json'), 'utf8'));
  assert.deepEqual(manifest.settings.event_subscriptions.user_events, ['message.im']);
  assert.ok(!manifest.oauth_config.scopes.user.some((x: string) => x.startsWith('mpim:')));
  ecoutes.closeSlackListening(e.id);
});

test('10. must-fail: a non-awaited direct message stored or logged; the owner’s message to a colleague starting a workspace; the user token used to post', async () => {
  await tokenSet();
  const from = fake.calls.length;
  const w = await workspace('must');
  const e = await open(w, BOB);
  ecoutes.closeSlackListening(e.id); // BOB is no longer awaited
  const still = await open(w, ALICE);
  const start = store.workspaces.length;
  await dm(BOB, DM_BOB, 'MARKER-CLOSED-ECOUTE');
  await dm(OWNER, DM_BOB, 'MARKER-OWNER-TO-BOB');
  await dm(ALICE, DM_ALICE, 'control');
  await until(() => turnsOf(w).length === 1, 'the control');
  await sleep(4000);
  assert.deepEqual(holding('MARKER-CLOSED-ECOUTE'), []);
  const sentToMain = (needle: string): string[] => tapped().split('\n').filter((l) => l.startsWith('MAIN') && l.includes(needle));
  assert.deepEqual(sentToMain('MARKER-CLOSED-ECOUTE'), []);
  assert.deepEqual(sentToMain('MARKER-OWNER-TO-BOB'), []);
  assert.equal(store.workspaces.length, start);
  assert.deepEqual(userCalls().filter((c) => !READS.includes(c.method)), []);
  assert.deepEqual(writesInPrivate(from), []);
  ecoutes.closeSlackListening(still.id);
});
