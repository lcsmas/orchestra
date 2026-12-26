// #1081 — a listening agent's questions to the owner. The whole flow, wired as the product wires it: the REAL CLI (`orchestra slack open`) → the REAL hooks
// socket → the REAL host (`startSlackBotHost`) → the REAL Slack process against a FAKE Slack → the REAL session queue and `canUseTool` bridge, where only
// the SDK's `query` is replaced. A question is what the CLI would ask (`AskUserQuestion`); an Orchestra answer is `sdkAnswerAskUserQuestion`.
// Run by slack-owner-question-criteria.test.ts under scripts/.r2-register.mjs. All names, ids and messages are invented (public repo).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-q-'));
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
  kind: 'headless-owner-question-test', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => root, getLogsDir: () => `${root}/logs`, getAppVersion: () => '0.0.0-test', getAppMetrics: () => [],
  isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8'),
} as never);
const { store } = await import('./store.ts');
await (store as unknown as { load?: () => Promise<void> }).load?.();
const sdk = await import('./agent-sdk.ts');
const host = await import('./slack-host.ts');
const hooks = await import('./hooks-server.ts');
const { setSlackToken } = await import('./secrets.ts');
const { registerSessionKey } = await import('./session-identity-host.ts');
const { recordLinkedThread, linkedThreadKey } = await import('./slack-linked-thread.ts');

const OWNER = 'U0OWNER01';
const ALICE = 'U0ALICE01';
/** The direct message of the owner and the bot, as Slack names it. */
const DM = 'D0OWNER01';
const CHAN = 'C0CHANNEL1';
const TEAM = 'T0TEAM';

// ---------- the fake SDK: the CLI side of a session ----------

interface Turn { ws: string; text: string }
const turns: Turn[] = [];
/** Workspaces whose turns stay running until `finish(ws)`. */
const holding = new Set<string>();
const running = new Map<string, () => void>();
const cwdToWs = new Map<string, string>();
type CanUseTool = (name: string, input: Record<string, unknown>, o: { toolUseID: string; requestId: string; signal: AbortSignal }) => Promise<{ behavior: string; updatedInput?: Record<string, unknown> }>;
const canUseTools = new Map<string, CanUseTool>();

sdk.__setQueryFactoryForTests((({ prompt, options }: { prompt: AsyncIterable<{ message?: { content?: unknown } }>; options?: { cwd?: string; canUseTool?: CanUseTool } }) => {
  const ws = cwdToWs.get(options?.cwd ?? '') ?? '?';
  if (options?.canUseTool) canUseTools.set(ws, options.canUseTool);
  const out: unknown[] = [];
  let notify: (() => void) | null = null;
  const push = (m: unknown): void => { out.push(m); notify?.(); notify = null; };
  let closed = false;
  const result = (): void => push({ type: 'result', subtype: 'success', session_id: `s-${ws}`, is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, result: `done for ${ws}` });
  push({ type: 'system', subtype: 'init', session_id: `s-${ws}`, tools: [], slash_commands: [] });
  void (async () => {
    for await (const m of prompt) {
      const content = m.message?.content;
      turns.push({ ws, text: typeof content === 'string' ? content : JSON.stringify(content) });
      if (holding.has(ws)) running.set(ws, result);
      else setTimeout(result, 20);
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
    interrupt: async () => {},
    request: async () => ({ subtype: 'success' }),
    setModel: async () => {}, setPermissionMode: async () => {}, applyFlagSettings: async () => {},
    mcpServerStatus: async () => [], supportedCommands: async () => [], supportedModels: async () => [],
    getContextUsage: async () => { await new Promise(() => {}); },
  };
}) as never);

const finish = (ws: string): void => { const r = running.get(ws); running.delete(ws); r?.(); };
const turnsOf = (ws: string): Turn[] => turns.filter((t) => t.ws === ws);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (pred: () => boolean, what: string, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};

// ---------- the world ----------

interface Ws { id: string; key: string; name: string }
let n = 0;
/** A live workspace with a session key and a running session, as a spawned agent working on a turn has one. */
async function workspace(name: string): Promise<Ws> {
  const id = `ws-q-${++n}`;
  const dir = path.join(root, 'trees', id);
  fs.mkdirSync(dir, { recursive: true });
  cwdToWs.set(dir, id);
  await store.upsertWorkspace({ id, name: id, branch: id, spaceName: name, kind: 'scratch', repoPath: '', worktreePath: dir, status: 'idle', createdAt: Date.now(), hasInput: false } as never);
  const key = `key-${id}`;
  registerSessionKey(id, key);
  holding.add(id);
  await sdk.sdkSend(id, 'start working', undefined, undefined, undefined, false, false, 'human');
  await until(() => canUseTools.has(id), `the session of ${id}`);
  return { id, key, name };
}

const cli = (ws: Ws, argv: string[]): Promise<{ code: number; out: string; err: string }> =>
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

let threadN = 0;
const thread = (): { ts: string; link: string } => {
  const base = 1_700_000_000 + ++threadN * 1000;
  return { ts: `${base}.000100`, link: `https://team.slack.com/archives/${CHAN}/p${base}000100` };
};
/** Makes `ws` listen to a fresh thread of the channel, through the real command. */
async function listen(ws: Ws): Promise<{ ts: string; link: string }> {
  const t = thread();
  const r = await cli(ws, ['slack', 'open', t.link, '--await', ALICE]);
  assert.equal(r.code, 0, r.err || r.out);
  return t;
}

let msgN = 0;
const nextTs = (): string => `1900000${String(++msgN).padStart(3, '0')}.000100`;

// ---------- the question ----------

const QUESTION = 'Which branch?';
const input = (question: string = QUESTION): Record<string, unknown> => ({ questions: [{ question, header: 'Branch', options: [{ label: 'main', description: 'the trunk' }, { label: 'dev' }] }] });
let reqN = 0;
/** The CLI asks: the call stays parked until someone answers, as in a real session. */
function ask(ws: Ws, question: string = QUESTION): { requestId: string; answered: () => Record<string, string> | undefined } {
  const requestId = `req-${++reqN}`;
  let answers: Record<string, string> | undefined;
  void canUseTools.get(ws.id)!('AskUserQuestion', input(question), { toolUseID: `tu-${reqN}`, requestId, signal: new AbortController().signal }).then((r) => {
    answers = r.updatedInput?.answers as Record<string, string> | undefined;
  });
  return { requestId, answered: () => answers };
}
const parked = (ws: Ws): number => (sdk.sdkLiveAnswerables(ws.id) ?? []).length;
const updates = (): { ts: unknown; text: string }[] => fake.calls.filter((c) => c.method === 'chat.update').map((c) => ({ ts: c.body.ts, text: String(c.body.text) }));
/** The question posted for `name`, once Slack has it. */
async function questionOf(name: string, nth = 1): Promise<{ channel: string; thread_ts?: string; text: string; ts: string }> {
  const mine = (): ReturnType<typeof fake.posts> => fake.posts().filter((p) => p.text.startsWith(`*${name}* — `));
  await until(() => mine().length >= nth, `the question of ${name}`);
  return mine()[nth - 1];
}
/** The owner writes in a thread of their direct message with the bot. */
const ownerReplies = (root: { ts: string }, text: string, user = OWNER): Promise<void> => fake.deliver(fake.dm({ user, channel: DM, text, ts: nextTs(), threadTs: root.ts }));

const connected = (): Promise<void> => until(() => fake.connections() === 1 && host.slackBotView().health.state === 'connected', 'the Slack process to connect', 25_000);

before(async () => {
  await store.setSlackBotSettings({ enabled: true, slackUserId: OWNER, defaultRepo: '', waitDelayMin: 0, quietStart: '00:00', quietEnd: '00:00' });
  await setSlackToken('bot', TOKENS.bot);
  await setSlackToken('app', TOKENS.app);
  fake.setUsers([{ id: OWNER, name: 'olive' }, { id: ALICE, name: 'alice.martin', profile: { display_name: 'Alice' } }]);
  fake.setIms([{ id: DM, user: OWNER }]); // #1080: only the bot's DM with the owner is read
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

test('1. a question of a listening workspace with no fil lié opens a thread in the direct messages, with its name and the options', async () => {
  const ws = await workspace('Export comptable');
  await listen(ws);
  ask(ws);
  const q = await questionOf(ws.name);
  assert.equal(q.channel, OWNER, 'posted to the member id: the direct message of the owner and the bot');
  assert.equal(q.thread_ts, undefined, 'the question is the root of its own thread');
  assert.match(q.text, /^\*Export comptable\* — /);
  assert.match(q.text, /dans ce fil/);
  assert.match(q.text, /Which branch\?/);
  assert.match(q.text, /1\. \*main\* — the trunk/);
  assert.match(q.text, /2\. \*dev\*/);
  assert.equal(parked(ws), 1, 'and it still shows in Orchestra');
});

test("2. the owner's answer in the thread reaches the agent and closes the question; an answer in Orchestra marks the Slack one", async () => {
  const ws = await workspace('Relance mensuelle');
  await listen(ws);
  const first = ask(ws);
  const q1 = await questionOf(ws.name);
  await ownerReplies(q1, '2');
  await until(() => !!first.answered(), 'the answer at the agent');
  assert.deepEqual(first.answered(), { [QUESTION]: 'dev' });
  assert.equal(parked(ws), 0, 'closed in Orchestra');
  await until(() => fake.calls.some((c) => c.method === 'reactions.add' && c.body.channel === DM && c.body.name === 'white_check_mark'), '✅ on the answer');
  assert.equal(updates().filter((u) => u.ts === q1.ts).length, 0, 'an answer given in Slack needs no mark');
  assert.equal(turnsOf(ws.id).length, 1, 'the answer is not also sent as a demande');

  const second = ask(ws, 'Deploy now?');
  const q2 = await questionOf(ws.name, 2);
  assert.equal(sdk.sdkAnswerAskUserQuestion(ws.id, second.requestId, { 'Deploy now?': ['main'] }).ok, true);
  await until(() => updates().some((u) => u.ts === q2.ts), 'the mark on the Slack question');
  const marked = updates().find((u) => u.ts === q2.ts)!;
  assert.ok(marked.text.startsWith(q2.text), 'the question stays readable');
  assert.match(marked.text, /Répondu dans Orchestra/);
  await ownerReplies(q2, '2');
  await until(() => fake.posts().some((p) => p.thread_ts === q2.ts && /déjà reçu une réponse/.test(p.text)), 'the late reply told');
  assert.deepEqual(second.answered(), { 'Deploy now?': 'main' });
});

test('3. two agents asking at the same time get two threads and each gets its own answer', async () => {
  const a = await workspace('Agent alpha');
  const b = await workspace('Agent beta');
  await listen(a);
  await listen(b);
  const qa = ask(a);
  const qb = ask(b);
  const pa = await questionOf(a.name);
  const pb = await questionOf(b.name);
  assert.notEqual(pa.ts, pb.ts);
  await ownerReplies(pb, '1');
  await until(() => !!qb.answered(), "beta's answer");
  assert.equal(qa.answered(), undefined, "alpha's question is still pending");
  await ownerReplies(pa, '2');
  await until(() => !!qa.answered(), "alpha's answer");
  assert.deepEqual(qa.answered(), { [QUESTION]: 'dev' });
  assert.deepEqual(qb.answered(), { [QUESTION]: 'main' });
});

test("4. a later message in a question's thread goes to the workspace that asked", async () => {
  const a = await workspace('Agent gamma');
  const b = await workspace('Agent delta');
  await listen(a);
  await listen(b);
  const qa = ask(a);
  ask(b);
  const pa = await questionOf(a.name);
  await questionOf(b.name);
  await ownerReplies(pa, '1');
  await until(() => !!qa.answered(), 'the answer');
  holding.delete(a.id);
  finish(a.id);
  const before = turnsOf(b.id).length;
  await ownerReplies(pa, 'also update the changelog');
  await until(() => turnsOf(a.id).some((t) => t.text.includes('also update the changelog')), 'the message at the workspace that asked');
  assert.equal(turnsOf(b.id).length, before, 'no other workspace');
  await until(() => fake.posts().some((p) => p.thread_ts === pa.ts && p.text.includes(`done for ${a.id}`)), 'its reply in that thread');
  assert.equal(fake.posts().filter((p) => p.text.includes(`done for ${a.id}`)).every((p) => p.channel === DM && p.thread_ts === pa.ts), true);
});

test('5. a workspace with a fil lié asks there only; with the messages off, a workspace without one asks in Orchestra only', async () => {
  const bound = await workspace('Born from a mention');
  await listen(bound);
  const root = thread();
  recordLinkedThread(linkedThreadKey({ team: TEAM, channel: CHAN, threadTs: root.ts }), bound.id);
  const posted = fake.posts().length;
  const q = ask(bound);
  await until(() => fake.posts().length > posted, 'the question in the fil lié');
  await sleep(600);
  const mine = fake.posts().slice(posted);
  assert.deepEqual(mine.map((p) => [p.channel, p.thread_ts]), [[CHAN, root.ts]], 'the fil lié only');
  assert.match(mine[0].text, /Which branch\?/);
  assert.equal(q.answered(), undefined);

  // Switched off (#1139): even a listening agent asks in Orchestra only.
  await host.setSlackBotSettings({ waitMessages: false });
  const alone = await workspace('Switched off');
  await listen(alone);
  const count = fake.posts().length;
  const asked = ask(alone);
  await sleep(900);
  assert.equal(fake.posts().length, count, 'nothing in Slack');
  assert.equal(parked(alone), 1, 'Orchestra shows it');
  assert.equal(sdk.sdkAnswerAskUserQuestion(alone.id, asked.requestId, { [QUESTION]: ['dev'] }).ok, true);
  await host.setSlackBotSettings({ waitMessages: true });
});

test('6. the question is never posted where a colleague can read it, outside a fil lié', async () => {
  const ws = await workspace('Private one');
  const t = await listen(ws);
  const from = fake.calls.length;
  const q = ask(ws, 'Which key may I give Alice?');
  const p = await questionOf(ws.name);
  // A colleague writes in the listened thread while the question is pending: still nothing leaves the direct messages.
  await fake.deliver(fake.channelMessage({ user: ALICE, channel: CHAN, text: '2', ts: nextTs(), threadTs: t.ts }));
  await sleep(600);
  assert.equal(q.answered(), undefined, "a colleague's message is not the answer");
  const writes = fake.calls.slice(from).filter((c) => c.method === 'chat.postMessage' || c.method === 'chat.update');
  assert.deepEqual(writes.filter((c) => c.body.channel !== OWNER).map((c) => c.body.channel), [], 'every write is to the owner alone');
  assert.equal(p.channel, OWNER);
  assert.equal(writes.filter((c) => String(c.body.text).includes('Which key may I give Alice?')).length, 1);
});

test('7. no answer reaches another agent, two answers are not both accepted, a colleague is never taken as the owner', async () => {
  const a = await workspace('Agent epsilon');
  const b = await workspace('Agent zeta');
  await listen(a);
  await listen(b);
  const qa = ask(a);
  const pa = await questionOf(a.name);
  const qb = ask(b);
  const pb = await questionOf(b.name);
  await ownerReplies(pb, '1', ALICE); // a colleague in the owner's thread
  await sleep(600);
  assert.equal(qb.answered(), undefined, "a colleague's message is not the answer");
  await ownerReplies(pb, '2'); // the thread of the SECOND agent: the older question stays pending
  await until(() => !!qb.answered() || !!qa.answered(), 'an answer');
  await sleep(300);
  assert.equal(qa.answered(), undefined, 'the answer did not reach another agent');
  assert.deepEqual(qb.answered(), { [QUESTION]: 'dev' });
  // Slack answered first: Orchestra's later answer is refused.
  assert.equal(sdk.sdkAnswerAskUserQuestion(b.id, qb.requestId, { [QUESTION]: ['main'] }).ok, false);
  assert.deepEqual(qb.answered(), { [QUESTION]: 'dev' });
  // Orchestra answered first: Slack's later answer changes nothing.
  assert.equal(sdk.sdkAnswerAskUserQuestion(a.id, qa.requestId, { [QUESTION]: ['main'] }).ok, true);
  await ownerReplies(pa, '2');
  await until(() => fake.posts().some((x) => x.thread_ts === pa.ts && /déjà reçu une réponse/.test(x.text)), 'told it was already answered');
  assert.deepEqual(qa.answered(), { [QUESTION]: 'main' });
});

test('6b. slack reply during a turn of a question thread posts in that thread, never in the listened place', async () => {
  const ws = await workspace('Agent eta');
  await listen(ws);
  const q = ask(ws);
  const p = await questionOf(ws.name);
  await ownerReplies(p, '1');
  await until(() => !!q.answered(), 'the answer');
  finish(ws.id);
  holding.add(ws.id);
  await ownerReplies(p, 'what did you find?');
  await until(() => turnsOf(ws.id).some((t) => t.text.includes('what did you find?')), 'the demande');
  const r = await cli(ws, ['slack', 'reply', 'two stale rows']);
  assert.equal(r.code, 0, r.err || r.out);
  await until(() => fake.posts().some((x) => x.text.startsWith('two stale rows')), 'the post');
  const post = fake.posts().find((x) => x.text.startsWith('two stale rows'))!;
  assert.deepEqual([post.channel, post.thread_ts], [DM, p.ts]);
});

test('1b. a question post Slack refuses once is tried again while the connection stays up', async () => {
  const ws = await workspace('Agent theta');
  await listen(ws);
  fake.failNext('chat.postMessage', 'internal_error');
  const q = ask(ws);
  const mine = (): ReturnType<typeof fake.posts> => fake.posts().filter((p) => p.text.startsWith(`*${ws.name}* — `));
  await until(() => mine().some((p) => p.ts), 'the question posted again');
  assert.equal(mine().length, 2, 'one refused post, one that went through');
  await ownerReplies(mine()[1], '2');
  await until(() => !!q.answered(), 'the answer from the new thread');
  assert.deepEqual(q.answered(), { [QUESTION]: 'dev' });
});
