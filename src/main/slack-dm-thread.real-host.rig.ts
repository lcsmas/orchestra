// #1080 criteria tests. The whole flow, wired as the product wires it: a direct message at the FAKE Slack → the REAL Slack process → main's real routes and
// fil lié file → the REAL spawn (a git worktree of a scratch repo) → the REAL session queue, where only the SDK's `query` is replaced; the agent's commands
// are the REAL CLI over the REAL hooks socket with the session's own key. Run by slack-dm-thread-criteria.test.ts under scripts/.r2-register.mjs.
// All names, ids and messages are invented (public repo).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-dm-'));
for (const k of Object.keys(process.env)) if (k.startsWith('ORCHESTRA_')) delete process.env[k];
process.env.ORCHESTRA_HOME = path.join(root, '.orchestra');
process.env.HOME = root;
process.env.XDG_RUNTIME_DIR = root; // the hooks socket stays in the scratch dir
process.env.DOCKER_HOST = 'unix:///nonexistent-docker.sock';
fs.mkdirSync(process.env.ORCHESTRA_HOME, { recursive: true });

const { startFakeSlack } = await import('../slack-bot/fake-slack.ts');
const TOKENS = { bot: 'xoxb-1111-fake-bot-token-AAAA', app: 'xapp-1-fake-app-token-BBBB' };
const fake = await startFakeSlack(TOKENS);
process.env.ORCHESTRA_SLACK_API_BASE = fake.apiBase;

const { initPlatform } = await import('./platform/index.ts');
initPlatform({
  kind: 'headless-slack-dm-test', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => root, getLogsDir: () => `${root}/logs`, getAppVersion: () => '0.0.0-test', getAppMetrics: () => [],
  isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8'),
} as never);
const { store } = await import('./store.ts');
await (store as unknown as { load?: () => Promise<void> }).load?.();
const sdk = await import('./agent-sdk.ts');
const host = await import('./slack-host.ts');
const hooks = await import('./hooks-server.ts');
const workspaces = await import('./workspaces.ts');
const { setSlackToken } = await import('./secrets.ts');
const { registerSessionKey } = await import('./session-identity-host.ts');
const { resolveLinkedThread } = await import('./slack-linked-thread.ts');

const OWNER = 'U0OWNER01';
const ALICE = 'U0ALICE01';
const DM = 'D0OWNERDM1';
const COLLEAGUE_DM = 'D0COLLEAG1';
const OTHER_DM = 'D0ELSEWHERE';
const TEAM = 'T0TEAM';

// ---------- the fake SDK: what a `claude` session would be handed, turn by turn ----------

interface Turn { ws: string; text: string }
const turns: Turn[] = [];
const holding = new Set<string>();
const running = new Map<string, () => void>();
interface Session { env: Record<string, string>; canUseTool: (name: string, input: unknown, o: unknown) => Promise<{ behavior: string; updatedInput?: { answers?: unknown } }> }
const sessions = new Map<string, Session>();
const wsOfCwd = (cwd: string): string => store.workspaces.find((w) => w.worktreePath === cwd)?.id ?? '?';

sdk.__setQueryFactoryForTests((({ prompt, options }: { prompt: AsyncIterable<{ message?: { content?: unknown } }>; options: { cwd: string } & Session }) => {
  const ws = wsOfCwd(options.cwd);
  sessions.set(ws, options);
  // As the keeper spawn does (only the SDK's `query` is replaced here): the host learns the session's key, which the agent's CLI sends.
  registerSessionKey(ws, options.env.ORCHESTRA_SESSION_KEY);
  const out: unknown[] = [];
  let notify: (() => void) | null = null;
  const push = (m: unknown): void => { out.push(m); notify?.(); notify = null; };
  let closed = false;
  // As the CLI: the answer, then the turn's result (the first output is what confirms a fresh agent started).
  const result = (text: string): void => {
    push({ type: 'assistant', session_id: `s-${ws}`, parent_tool_use_id: null, uuid: `u-${ws}-${out.length}-${turns.length}`, message: { id: `m-${ws}-${turns.length}`, role: 'assistant', content: [{ type: 'text', text }] } });
    push({ type: 'result', subtype: 'success', session_id: `s-${ws}`, is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, result: text });
  };
  let started = false;
  void (async () => {
    for await (const m of prompt) {
      // As the CLI: a fresh session inits only after its first user message (an earlier init reads as a reattach: the opening task is then not owed).
      if (!started) push({ type: 'system', subtype: 'init', session_id: `s-${ws}`, tools: [], slash_commands: [] });
      started = true;
      const content = m.message?.content;
      turns.push({ ws, text: typeof content === 'string' ? content : JSON.stringify(content) });
      const n = turns.filter((t) => t.ws === ws).length;
      if (holding.has(ws)) running.set(ws, () => result(`answer ${n}`));
      else setTimeout(() => result(`answer ${n}`), 20);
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

const finish = (ws: string): void => { const r = running.get(ws); running.delete(ws); r?.(); };
const turnsOf = (ws: string): Turn[] => turns.filter((t) => t.ws === ws);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};

// ---------- the world ----------

/** The workspace linked to a direct message's thread. */
const linkedTo = (root_: string): string | undefined => resolveLinkedThread(`${TEAM}:${DM}:${root_}`)?.workspaceId;
const dm = (text: string, ts: string, o: { threadTs?: string; channel?: string; user?: string } = {}): Promise<void> =>
  fake.deliver(fake.dm({ user: o.user ?? OWNER, channel: o.channel ?? DM, text, ts, ...(o.threadTs ? { threadTs: o.threadTs } : {}) }));
const postsSince = (n: number): { channel: string; thread_ts?: string; text: string }[] => fake.posts().slice(n);
const agentsNow = (): string[] => store.workspaces.map((w) => w.id);

const cli = (ws: string, argv: string[]): Promise<{ code: number; out: string; err: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './scripts/.r2-register.mjs', '--input-type=module', '-e', "const { runCli } = await import('./src/cli/index.ts'); await runCli(process.argv.slice(1));", '--', ...argv], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, HOME: root, ORCHESTRA_HOME: process.env.ORCHESTRA_HOME, XDG_RUNTIME_DIR: root, ORCHESTRA_SOCK: hooks.getHookSocketPath()!, ORCHESTRA_WS_ID: ws, ORCHESTRA_SESSION_KEY: sessions.get(ws)!.env.ORCHESTRA_SESSION_KEY, ORCHESTRA_NO_AUTOSTART: '1' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });

const connected = (): Promise<void> => until(() => fake.connections() === 1 && host.slackBotView().health.state === 'connected', 'the Slack process to connect', 25_000);

before(async () => {
  const repo = path.join(root, 'demo-repo');
  fs.mkdirSync(repo);
  const git = (...a: string[]): void => void execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'dev@example.invalid');
  git('config', 'user.name', 'dev');
  fs.writeFileSync(path.join(repo, 'README.md'), 'demo\n');
  git('add', '.');
  git('commit', '-m', 'init');
  await store.setAccounts([{ id: 'acc-demo', label: 'demo', configDir: path.join(root, 'claude-config') }]);
  await store.addRepo({ name: 'demo', path: repo, defaultBranch: 'main', accountId: 'acc-demo' });
  await store.setSlackBotSettings({ enabled: true, slackUserId: OWNER, defaultRepo: repo, waitDelayMin: 0, quietStart: '00:00', quietEnd: '00:00' });
  await setSlackToken('bot', TOKENS.bot);
  await setSlackToken('app', TOKENS.app);
  fake.setIms([{ id: COLLEAGUE_DM, user: ALICE }, { id: DM, user: OWNER }]);
  await hooks.startHooksServer();
  host.setSlackBotScriptForTest(path.join(ROOT, 'src/slack-bot/index.ts'), ['--experimental-strip-types', '--disable-warning=ExperimentalWarning']);
  host.startSlackBotHost();
  await connected();
});

after(async () => {
  host.stopSlackBotHost();
  hooks.stopHooksServer();
  await fake.close().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------- one test per criterion ----------

/** Two subjects, born from two direct messages (test 1; later tests continue them). */
const A = { ts: '1699999000.000100', ws: '' };
const B = { ts: '1699999100.000100', ws: '' };

test('1. a direct message outside a thread starts a new workspace; its reply, questions and reactions land in the thread of that message', async () => {
  const before_ = agentsNow();
  await dm('check the nightly build', A.ts);
  await until(() => linkedTo(A.ts) !== undefined, 'the workspace of the first message');
  A.ws = linkedTo(A.ts)!;
  assert.equal(before_.includes(A.ws), false, 'a new workspace');
  await until(() => fake.posts().some((p) => p.thread_ts === A.ts && p.text.includes('answer 1')), 'the reply in the thread');
  await until(() => fake.reactionsOn(DM, A.ts).join() === 'white_check_mark', '👀 → ✅ on the message');
  assert.match(turnsOf(A.ws)[0].text, /check the nightly build/);
  // a second subject is its own thread and its own workspace
  await dm('draft the release note', B.ts);
  await until(() => linkedTo(B.ts) !== undefined, 'the second workspace');
  B.ws = linkedTo(B.ts)!;
  assert.notEqual(B.ws, A.ws);
  await until(() => fake.posts().some((p) => p.thread_ts === B.ts), 'its reply');
  // a question of the second one is posted in ITS thread and answered there
  const at = fake.posts().length;
  const asked = sessions.get(B.ws)!.canUseTool('AskUserQuestion', { questions: [{ question: 'Which branch?', header: 'Branch', multiSelect: false, options: [{ label: 'main', description: 'm' }, { label: 'next', description: 'n' }] }] }, { toolUseID: 'tu-1', requestId: 'req-1', signal: new AbortController().signal });
  await until(() => postsSince(at).some((p) => p.text.includes('Which branch?')), 'the question');
  assert.deepEqual(postsSince(at).map((p) => [p.channel, p.thread_ts]), [[DM, B.ts]]);
  const answerTs = '1700000100.000100';
  await dm('2', answerTs, { threadTs: B.ts });
  const answered = await asked;
  assert.equal(answered.behavior, 'allow');
  assert.deepEqual(answered.updatedInput?.answers, { 'Which branch?': 'next' });
  await until(() => fake.reactionsOn(DM, answerTs).includes('white_check_mark'), '✅ on the answer');
  assert.ok(fake.posts().filter((p) => p.channel === DM).every((p) => p.thread_ts === A.ts || p.thread_ts === B.ts), 'nothing at the top level of the conversation');
});

test('2. a reply in that thread continues the same workspace, unarchives it, and gives only the messages since the bot\'s last reply', async () => {
  assert.ok(A.ws, 'test 1 made the workspace');
  await workspaces.archiveWorkspace(A.ws);
  assert.equal(store.getWorkspace(A.ws)!.archived, true);
  const ws = agentsNow();
  const later = '1700000210.000100';
  fake.setThread(DM, [
    { ts: A.ts, thread_ts: A.ts, user: OWNER, text: 'check the nightly build' },
    { ts: '1700000000.000050', thread_ts: A.ts, bot_id: 'B0BOT', text: 'an old bot line before its last reply' },
    { ts: '1700000200.000100', thread_ts: A.ts, user: OWNER, text: 'note written after the last reply' },
    { ts: later, thread_ts: A.ts, user: OWNER, text: 'and the flaky test?' },
  ]);
  const before_ = turnsOf(A.ws).length;
  await dm('and the flaky test?', later, { threadTs: A.ts });
  await until(() => turnsOf(A.ws).length === before_ + 1, 'the turn in the same workspace');
  assert.ok(!store.getWorkspace(A.ws)!.archived, 'unarchived');
  assert.deepEqual(agentsNow(), ws, 'no new workspace');
  const text = turnsOf(A.ws).at(-1)!.text;
  assert.match(text, /since your last reply/);
  assert.match(text, /note written after the last reply/);
  assert.match(text, /and the flaky test\?/);
  assert.doesNotMatch(text, /check the nightly build/, 'nothing from before the bot\'s last reply');
  assert.doesNotMatch(text, /an old bot line/);
  await until(() => fake.reactionsOn(DM, later).join() === 'white_check_mark', '✅');
  assert.deepEqual(fake.posts().filter((p) => p.text.includes('answer 2')).map((p) => p.thread_ts), [A.ts]);
});

test('3. reading, posting and editing from the agent work on that thread', async () => {
  const at = fake.calls.length;
  const read = await cli(A.ws, ['slack', 'read']);
  assert.equal(read.code, 0, read.err);
  assert.match(read.out, /note written after the last reply/);
  const replies = fake.calls.slice(at).filter((c) => c.method === 'conversations.replies');
  assert.deepEqual(replies.map((c) => [c.body.channel, c.body.ts]), [[DM, A.ts]]);
  const posted = await cli(A.ws, ['slack', 'reply', 'the flaky test is fixed']);
  assert.equal(posted.code, 0, posted.err);
  const ts = /posted (\S+)/.exec(posted.out)![1];
  const post = fake.posts().find((p) => p.text.includes('the flaky test is fixed'))!;
  assert.deepEqual([post.channel, post.thread_ts], [DM, A.ts]);
  const edited = await cli(A.ws, ['slack', 'edit', ts, 'the flaky test is fixed, twice']);
  assert.equal(edited.code, 0, edited.err);
  const update = fake.calls.filter((c) => c.method === 'chat.update').at(-1)!;
  assert.deepEqual([update.body.channel, update.body.ts], [DM, ts]);
  assert.match(String(update.body.text), /twice/);
  // the other subject's thread is not a place it may write in
  const other = await cli(A.ws, ['slack', 'reply', '--to', `https://team.slack.com/archives/${DM}/p${B.ts.replace('.', '')}`, 'x']);
  assert.notEqual(other.code, 0);
  assert.match(other.err, /not a place you may write in/);
});

test('4. on upgrade the former single link of the conversation is dropped without touching its workspace; a demande still owed a reply gets it', async () => {
  // the state the former version left: one link for the whole conversation, one demande whose turn is still running
  const old = '1699998000.000100';
  await dm('long job', old);
  await until(() => linkedTo(old) !== undefined, 'a workspace');
  const ws = linkedTo(old)!;
  await until(() => fake.posts().some((p) => p.thread_ts === old), 'its first reply');
  holding.add(ws);
  const owed = '1700000300.000100';
  const before_ = turnsOf(ws).length;
  await sdk.sdkSend(ws, 'long job, continued', undefined, undefined, undefined, false, false, 'human');
  await until(() => turnsOf(ws).length === before_ + 1, 'the running turn');
  host.stopSlackBotHost();
  const file = path.join(process.env.ORCHESTRA_HOME!, 'slack', 'fil-lie.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Record<string, unknown>; pending: Record<string, unknown[]> };
  delete state.entries[`${TEAM}:${DM}:${old}`];
  state.entries[`${TEAM}:${DM}`] = { workspaceId: ws };
  state.pending[ws] = [{ ts: owed, at: Date.now(), key: `${TEAM}:${DM}` }];
  fs.writeFileSync(file, JSON.stringify(state));
  const record = JSON.stringify(store.getWorkspace(ws));
  host.startSlackBotHost(); // the upgraded app
  await connected();
  assert.equal(resolveLinkedThread(`${TEAM}:${DM}`), undefined, 'the former link is gone');
  assert.ok(!store.getWorkspace(ws)!.archived, 'not archived, not deleted');
  assert.equal(JSON.parse(record).id, store.getWorkspace(ws)!.id, 'the workspace is untouched');
  const at = fake.posts().length;
  holding.delete(ws);
  finish(ws);
  await until(() => postsSince(at).length === 1, 'the owed reply');
  assert.equal(postsSince(at)[0].channel, DM);
  assert.match(postsSince(at)[0].text, /answer/);
  await until(() => fake.reactionsOn(DM, owed).join() === 'white_check_mark', '✅ on the owed demande');
  await until(() => !(`${TEAM}:${DM}` in (JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: object }).entries), 'the file rewritten without it');
  // a new message of the conversation starts a new workspace, not the old one
  const fresh = '1700000400.000100';
  await dm('a fresh subject', fresh);
  await until(() => linkedTo(fresh) !== undefined, 'a new workspace');
  assert.notEqual(linkedTo(fresh), ws);
  await until(() => fake.reactionsOn(DM, fresh).includes('white_check_mark'), 'its reply'); // else it lands in test 5's count
});

test('5. only the conversation between the owner and the bot may start or continue work; any other direct message starts nothing', async () => {
  const ws = agentsNow();
  const posts = fake.posts().length;
  const n = turns.length;
  const cases: [string, Parameters<typeof dm>[2]][] = [
    ['to a colleague, by the owner', { channel: OTHER_DM }],
    ['to a colleague, by the owner, in a thread', { channel: OTHER_DM, threadTs: A.ts }],
    ['by the colleague to the bot', { channel: COLLEAGUE_DM, user: ALICE }],
    ['by the colleague, in the owner\'s thread', { user: ALICE, threadTs: A.ts }],
  ];
  let k = 0;
  for (const [what, o] of cases) {
    const ts = `1700000500.00${++k}100`;
    await dm(what, ts, o);
    await sleep(400);
    assert.deepEqual(fake.reactionsOn(o!.channel ?? DM, ts), [], `${what}: no reaction`);
  }
  await sleep(600);
  assert.deepEqual(agentsNow(), ws, 'no workspace');
  assert.equal(turns.length, n, 'no turn');
  assert.equal(fake.posts().length, posts, 'nothing sent');
  // nothing of those messages is kept: no file under Orchestra's home holds their text
  const kept = fs.readdirSync(process.env.ORCHESTRA_HOME!, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.parentPath.includes(`${path.sep}worktrees`));
  for (const e of kept) assert.doesNotMatch(fs.readFileSync(path.join(e.parentPath, e.name), 'utf8'), /to a colleague, by the owner/, e.name);
  // the identification is by the channel id of conversations.list (types=im), asked with the bot token
  const lists = fake.calls.filter((c) => c.method === 'conversations.list');
  assert.ok(lists.length >= 1);
  assert.ok(lists.every((c) => c.as === 'bot' && c.body.types === 'im'));
  // not identified (Slack refuses the list, a fresh process): even the owner's own message starts nothing
  fake.setMissingScope('conversations.list', 'im:read');
  host.stopSlackBotHost();
  host.startSlackBotHost();
  await connected();
  await dm('while the list is refused', '1700000600.000100');
  await sleep(600);
  assert.deepEqual(agentsNow(), ws);
});

test('6. must-fail: a reply in one thread reaches only its own workspace, and another conversation starts nothing', async () => {
  // a fresh process with the list readable again (test 5 left it refused)
  fake.setMissingScope('conversations.list', null);
  host.stopSlackBotHost();
  host.startSlackBotHost();
  await connected();
  // the workspaces are found by what their agent received, not by the fil lié table: a shared link shows as one workspace for both
  const holds = (text: string): string[] => turns.filter((t) => t.text.includes(text)).map((t) => t.ws);
  const x = { ts: '1699997000.000100', text: 'subject about the parser' };
  const y = { ts: '1699997100.000100', text: 'subject about the billing' };
  for (const t of [x, y]) {
    await dm(t.text, t.ts);
    await until(() => holds(t.text).length > 0, 'its turn');
    await until(() => fake.reactionsOn(DM, t.ts).includes('white_check_mark'), 'its reply');
  }
  assert.notEqual(holds(x.text)[0], holds(y.text)[0], 'two subjects never share an agent');
  await dm('only for the parser', '1700000700.000100', { threadTs: x.ts });
  await until(() => holds('only for the parser').length > 0, 'the reply delivered');
  await sleep(400);
  assert.deepEqual(holds('only for the parser'), [holds(x.text)[0]], 'the thread\'s workspace, and no other');
  const ws = agentsNow();
  await dm('start something from elsewhere', '1700000800.000100', { channel: OTHER_DM });
  await sleep(1200);
  assert.deepEqual(agentsNow(), ws, 'another conversation starts nothing');
});
