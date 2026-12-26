// #1139 — WHEN a wait is sent to the owner, for every kind of wait. The whole flow, wired as the product wires it: a turn end, a `canUseTool` request,
// `orchestra gate open` or a turn stopped on an error → the REAL judge host (#1135; only the `claude` program is replaced), wait sources and store →
// the REAL host (api-handlers, the daemon's focus, `startSlackBotHost`) → the REAL Slack process against a FAKE Slack → the REAL session queue, where
// only the SDK's `query` is replaced. The daemon's one clock (`Date.now`) is moved.
// Run by slack-wait-send-criteria.test.ts under scripts/.r2-register.mjs. All names, ids and messages are invented (public repo).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-send-'));
for (const k of Object.keys(process.env)) if (k.startsWith('ORCHESTRA_')) delete process.env[k];
process.env.ORCHESTRA_HOME = path.join(root, '.orchestra');
process.env.HOME = root;
process.env.XDG_RUNTIME_DIR = root; // the hooks socket stays in the scratch dir
process.env.DOCKER_HOST = 'unix:///nonexistent-docker.sock';
fs.mkdirSync(process.env.ORCHESTRA_HOME, { recursive: true });
/** One file per verdict still to give: `{match, out}`; the fake model consumes the one whose `match` is the judged message. */
const VERDICTS = path.join(root, 'verdicts');
const bin = path.join(root, 'bin');
fs.mkdirSync(bin);
fs.mkdirSync(VERDICTS);
fs.writeFileSync(path.join(bin, 'claude'), `#!${process.execPath}
const fs = require('fs'), path = require('path');
if (process.argv.includes('--version')) { console.log('2.1.355 (Claude Code)'); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const said = /<agent_final_message>\\n([\\s\\S]*?)\\n<\\/agent_final_message>/.exec(input)?.[1] ?? '';
  let out = { verdict: 'termine', sure: true, line: '' };
  for (const f of fs.readdirSync(${JSON.stringify(VERDICTS)})) {
    const at = path.join(${JSON.stringify(VERDICTS)}, f);
    const v = JSON.parse(fs.readFileSync(at, 'utf8'));
    if (said !== v.match) continue;
    out = v.out;
    fs.rmSync(at);
    break;
  }
  console.log(JSON.stringify({ is_error: false, result: '', structured_output: out }));
});
`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const { startFakeSlack } = await import('../src/slack-bot/fake-slack.ts');
const TOKENS = { bot: 'xoxb-1111-fake-bot-token-AAAA', app: 'xapp-1-fake-app-token-BBBB' };
const fake = await startFakeSlack(TOKENS);
process.env.ORCHESTRA_SLACK_API_BASE = fake.apiBase;

const { initPlatform } = await import('../src/main/platform/index.ts');
const focus = await import('../src/main/hostd-focus.ts'); // the daemon's « seen »: what the attached app says
initPlatform({
  kind: 'headless-wait-send-test', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => focus.hostdFocusPlatform.isFocused(), notify: () => {},
  openExternal: () => {}, showItemInFolder: () => {}, openPath: () => {}, openAccountLoginUrl: () => {}, closeAccountLogin: () => {},
  getUserDataDir: () => root, getLogsDir: () => `${root}/logs`, getAppVersion: () => '0.0.0-test', getAppMetrics: () => [],
  isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8'),
} as never);
const { store } = await import('../src/main/store.ts');
await (store as unknown as { load?: () => Promise<void> }).load?.();
const sdk = await import('../src/main/agent-sdk.ts');
const { apiHandlers } = await import('../src/main/api-handlers.ts'); // wires the daemon's focus to the open workspace, as at boot
const host = await import('../src/main/slack-host.ts');
const hooks = await import('../src/main/hooks-server.ts');
const { setSlackToken } = await import('../src/main/secrets.ts');
const { registerSessionKey } = await import('../src/main/session-identity-host.ts');
const { recordLinkedThread, linkedThreadKey } = await import('../src/main/slack-linked-thread.ts');
const { normalizeSlackBotSettings } = await import('../src/shared/slack-bot.ts');
const bus = await import('../src/main/bus.ts');
const gates = await import('../src/main/human-gates.ts');
const waits = await import('../src/main/human-waits.ts');
const sources = await import('../src/main/human-wait-sources.ts');
const wiring = await import('../src/main/human-wait-host.ts');
const judgeHost = await import('../src/main/wait-judge-host.ts');

const OWNER = 'U0OWNER01';
const ALICE = 'U0ALICE01';
/** The direct message of the owner and the bot, as Slack names it. */
const DM = 'D0OWNER01';
const CHAN = 'C0CHANNEL1';
const TEAM = 'T0TEAM';

// ---------- the fake SDK: the CLI side of a session ----------

interface Turn { ws: string; text: string }
const turns: Turn[] = [];
const realNow = Date.now.bind(Date);
/** Workspaces whose turns stay running until `finish(ws)`. */
const holding = new Set<string>();
const running = new Map<string, (extra?: Record<string, unknown>) => void>();
/** What the agent's next finished turn says. */
const says = new Map<string, string>();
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
  const result = (extra: Record<string, unknown> = {}): void =>
    push({ type: 'result', subtype: 'success', session_id: `s-${ws}`, is_error: false, num_turns: 1, duration_ms: 1, total_cost_usd: 0, result: says.get(ws) ?? `done for ${ws}`, ...extra });
  push({ type: 'system', subtype: 'init', session_id: `s-${ws}`, tools: [], slash_commands: [] });
  void (async () => {
    for await (const m of prompt) {
      const content = m.message?.content;
      turns.push({ ws, text: typeof content === 'string' ? content : JSON.stringify(content) });
      if (holding.has(ws)) running.set(ws, result);
      else setTimeout(() => result(), 20);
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
  const end = realNow() + ms;
  while (!pred()) {
    if (realNow() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};

// ---------- the world ----------

interface Ws { id: string; key: string; name: string }
let n = 0;
/** A live top-level workspace with a session key; its first turn is running (held). */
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

const MESSAGE = 'I drafted the monthly summary.\nShall I publish it? Reply SEND OK.';
let verdictN = 0;
/** The running turn (or a new machine one) ends on a message the judge (#1135) reads as a wait in words. */
async function endsWaiting(ws: Ws, line: string, o: { sure?: boolean } = {}) {
  // Numbered: a judgement still running for an earlier turn must not take this verdict.
  const message = `${MESSAGE}\n(tour ${++verdictN})`;
  const sure = o.sure !== false;
  const verdict = path.join(VERDICTS, `${verdictN}.json`);
  if (!running.has(ws.id)) {
    await until(() => !sdk.sdkRunningTurn(ws.id), 'the earlier turn to end');
    await sleep(100);
  }
  fs.writeFileSync(verdict, JSON.stringify({ match: message, out: { verdict: 'attend', sure, line } }));
  says.set(ws.id, message);
  holding.delete(ws.id);
  const end = running.get(ws.id);
  running.delete(ws.id);
  if (end) end();
  else await sdk.sdkSend(ws.id, 'go on');
  await until(() => waits.wordsWaitOf(ws.id)?.line === line && waits.wordsWaitOf(ws.id)?.sure === sure, `the wait « ${line} »`);
  return waits.wordsWaitOf(ws.id)!;
}
/** The running turn stops on an error nobody retries. */
async function stops(ws: Ws): Promise<void> {
  holding.delete(ws.id);
  const end = running.get(ws.id);
  running.delete(ws.id);
  end!({ is_error: true, api_error_status: 400, result: 'API Error: 400 invalid request' });
  await until(() => rows(ws).some((w) => w.kind === 'stopped'), `the stop of ${ws.name}`);
}
const rows = (ws: Ws) => waits.listHumanWaits().filter((w) => w.workspaceId === ws.id);
/** The agent asks the human through the fleet's gate, with the real command. */
async function gate(ws: Ws, question: string): Promise<number> {
  const r = await cli(ws, ['gate', 'open', '--to', 'human', question]);
  assert.equal(r.code, 0, r.err || r.out);
  await until(() => rows(ws).some((w) => w.kind === 'gate'), `the gate of ${ws.name}`);
  return gates.readHumanGates().find((g) => g.askedByWorkspaceId === ws.id)!.id;
}
const openGatesOf = (ws: Ws): number => gates.readHumanGates().filter((g) => g.askedByWorkspaceId === ws.id).length;
/** Ends every wait still listed, so that no later move of the clock may post it. */
async function settleAll(...list: Ws[]): Promise<void> {
  for (const ws of list) for (const w of rows(ws)) await cli(HUMAN, ['wait', 'settle', w.id]);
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

/** A human's shell: no workspace identity. */
const HUMAN = { id: '', key: '', name: 'human' };
const setByCli = async (key: string, value: string): Promise<void> => {
  const r = await cli(HUMAN, ['settings', 'set', key, value]);
  assert.equal(r.code, 0, r.err || r.out);
};

const connected = (): Promise<void> => until(() => fake.connections() === 1 && host.slackBotView().health.state === 'connected', 'the Slack process to connect', 25_000);

// ---------- the clock of the send rule, and what the human has in front of him ----------

// The one clock of the daemon is moved: the wait store, the send rule and the quiet hours read the same `Date.now`.
let offset = 0;
Date.now = () => realNow() + offset;
const now = (): number => Date.now();
/** Moves the clock FORWARD to the next local h:m. */
const clockTo = (h: number, m = 0): void => {
  const d = new Date(now());
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= now()) d.setDate(d.getDate() + 1);
  offset = d.getTime() - realNow();
};
const advance = (minutes: number): void => void (offset += minutes * 60_000);
/** The attached app, its window focused on `ws` (the two calls the app makes). */
const look = async (ws: Ws): Promise<void> => {
  focus.setFocus(true);
  await apiHandlers.setActiveWorkspace(ws.id);
};
/** He goes to another screen. */
const leave = async (): Promise<void> => void (await apiHandlers.setActiveWorkspace(null));

/** Long enough for a message that is due to have left (the sender looks every 100 ms; a workspace just left is held 2 s). */
const quiet = (): Promise<void> => sleep(2_800);
const mine = (ws: Ws): ReturnType<typeof fake.posts> => fake.posts().filter((p) => p.text.startsWith(`*${ws.name}* — `));
const sentOnce = async (ws: Ws): Promise<void> => {
  await until(() => mine(ws).length >= 1, `the message of ${ws.name}`);
  await quiet();
  assert.equal(mine(ws).length, 1, `one message for one wait of ${ws.name}`);
};
/** The human answers in Orchestra: the wait is over, and no later move of the clock may post it. */
const answerHere = (ws: Ws, requestId: string): void => void assert.equal(sdk.sdkAnswerAskUserQuestion(ws.id, requestId, { [QUESTION]: ['dev'] }).ok, true);
async function listening(name: string): Promise<Ws> {
  const ws = await workspace(name);
  await listen(ws);
  return ws;
}

before(async () => {
  clockTo(12);
  host.setWaitSendTimingForTest({ tickMs: 100, startupGraceMs: 0 });
  bus.initBus();
  wiring.startProductionHumanWaitSources();
  judgeHost.startWaitJudgeHost();
  gates.startHumanGatesWatcher();
  gates.reconcileHumanGates();
  // Messages, delay and quiet hours are left at their defaults: on, 0 minute, 22:00 to 08:00.
  await store.setSlackBotSettings(normalizeSlackBotSettings({ enabled: true, slackUserId: OWNER, defaultRepo: '' }));
  await setSlackToken('bot', TOKENS.bot);
  await setSlackToken('app', TOKENS.app);
  fake.setUsers([{ id: OWNER, name: 'olive' }, { id: ALICE, name: 'alice.martin', profile: { display_name: 'Alice' } }]);
  fake.setIms([{ id: DM, user: OWNER }]);
  await hooks.startHooksServer();
  focus.attachFocusClient();
  focus.notificationsReady(); // as the app does once it has said its focus
  host.setSlackBotScriptForTest(path.join(ROOT, 'src/slack-bot/index.ts'), ['--experimental-strip-types', '--disable-warning=ExperimentalWarning']);
  host.startSlackBotHost();
  await connected();
  await setByCli('wait-judge.enabled', 'true');
});

after(async () => {
  host.stopSlackBotHost();
  gates.stopHumanGatesWatcher();
  judgeHost.stopWaitJudgeHost();
  sources.stopHumanWaitSources();
  hooks.stopHooksServer();
  bus.closeBus();
  await fake.close().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

test('1. a wait that opens while its workspace is seen posts nothing; leaving it unanswered posts it; answering first posts nothing', async () => {
  clockTo(12);
  const left = await workspace('Seen then left');
  await look(left);
  await endsWaiting(left, 'Valider le récapitulatif');
  await quiet();
  assert.equal(mine(left).length, 0, 'nothing for a workspace in front of him');
  await leave();
  await sentOnce(left);
  assert.match(mine(left)[0].text, /Valider le récapitulatif/);

  const answered = await workspace('Seen then answered');
  await look(answered);
  await endsWaiting(answered, 'Choisir la variante');
  await quiet();
  await (apiHandlers as unknown as { agentSdkSend(id: string, text: string): Promise<void> }).agentSdkSend(answered.id, 'the second one'); // the composer
  await until(() => rows(answered).length === 0, 'the wait ended by the answer');
  await leave();
  await quiet();
  assert.equal(mine(answered).length, 0, 'answered before he left: nothing');
  await settleAll(left);
});

test('2. with a delay, an answer within it means no message; the delay runs from the opening, or from leaving the workspace', async () => {
  clockTo(12);
  await setByCli('slack.wait-delay-min', '10');
  const quick = await workspace('Answered in time');
  await endsWaiting(quick, 'Confirmer la date');
  advance(5);
  await quiet();
  assert.equal(mine(quick).length, 0);
  await settleAll(quick);
  advance(30);
  await quiet();
  assert.equal(mine(quick).length, 0, 'answered within the delay: nothing, ever');

  const slow = await workspace('From the opening');
  await endsWaiting(slow, 'Donner l’accès');
  advance(9);
  await quiet();
  assert.equal(mine(slow).length, 0, '9 of 10 minutes');
  advance(1);
  await sentOnce(slow);

  const watched = await workspace('From leaving');
  await look(watched);
  await endsWaiting(watched, 'Relire le brouillon');
  advance(30);
  await quiet();
  await leave();
  advance(9);
  await quiet();
  assert.equal(mine(watched).length, 0, '9 minutes after he left, 39 after the opening');
  advance(1);
  await sentOnce(watched);
  await settleAll(slow, watched);
  await setByCli('slack.wait-delay-min', '0');
});

test('3. during quiet hours nothing is posted; at their end each wait still open gets one message in its own thread, oldest first, no recap', async () => {
  clockTo(23);
  // Opened first: the bus dates a gate with its own clock, which the rig does not move.
  const gated = await workspace('Night gate');
  await gate(gated, 'Publish the draft today?');
  const words = await workspace('Night words');
  await endsWaiting(words, 'Valider l’envoi');
  advance(5);
  const gone = await workspace('Night answered');
  await endsWaiting(gone, 'Choisir le format');
  advance(5);
  const stopped = await workspace('Night stop');
  await stops(stopped);
  advance(5);
  const question = await listening('Night question');
  const q = ask(question);
  await quiet();
  const all = [gated, words, stopped, question];
  const before = fake.posts().length;
  await settleAll(gone);
  assert.equal(all.reduce((n, ws) => n + mine(ws).length, 0), 0, 'nothing at night');
  clockTo(8);
  await until(() => all.every((ws) => mine(ws).length >= 1), 'the messages of the morning');
  await quiet();
  const sent = fake.posts().slice(before);
  assert.deepEqual(sent.map((p) => p.text.slice(0, p.text.indexOf(' — '))), all.map((ws) => `*${ws.name}*`), 'one each, oldest first, nothing else: no recap');
  assert.deepEqual(sent.map((p) => p.thread_ts), [undefined, undefined, undefined, undefined], 'each is the root of its own thread');
  answerHere(question, q.requestId);
  await settleAll(...all);
});

test('4. quiet hours that cross midnight, and a computer that slept through their end', async () => {
  clockTo(23, 30);
  const ws = await workspace('Across midnight');
  await endsWaiting(ws, 'Valider la note');
  await quiet();
  clockTo(1);
  await quiet();
  assert.equal(mine(ws).length, 0, 'still quiet after midnight');
  clockTo(9, 47); // the lid stayed closed past 08:00: no tick saw the end
  await sentOnce(ws);
  await settleAll(ws);
});

test('5. formal questions, permissions, gates and error stops follow the same rule, and the answer in the thread does what it says', async () => {
  clockTo(23);
  // Agents that listen to nothing: every one of these asks the owner now.
  const question = await workspace('Formal question');
  const permission = await workspace('Permission');
  const gated = await workspace('Fleet gate');
  const stopped = await workspace('Error stop');
  await sdk.sdkSetPermissionMode(permission.id, 'default'); // in bypass a tool is allowed without asking
  const q = ask(question);
  let decision = '';
  void canUseTools.get(permission.id)!('Bash', { command: 'true' }, { toolUseID: 'tu-perm', requestId: 'req-perm', signal: new AbortController().signal }).then((r) => (decision = r.behavior));
  const gateId = await gate(gated, 'Ship the release?');
  await stops(stopped);
  const all = [question, permission, gated, stopped];
  await quiet();
  assert.equal(all.reduce((n, ws) => n + mine(ws).length, 0), 0, 'nothing in quiet hours');
  await look(permission);
  clockTo(8);
  await until(() => [question, gated, stopped].every((ws) => mine(ws).length >= 1), 'the messages of the morning');
  await quiet();
  assert.equal(mine(permission).length, 0, 'nothing while he looks at it');
  await leave();
  await sentOnce(permission);
  for (const ws of all) assert.equal(mine(ws).length, 1, `one message for ${ws.name}`);
  const listed = (): string[] => host.sentSlackWaits().filter((w) => all.some((ws) => ws.id === w.workspaceId)).map((w) => w.workspaceId).sort();
  await until(() => listed().length === 4, 'every kind told to the owner counts as a sent wait');
  assert.deepEqual(listed(), all.map((ws) => ws.id).sort());

  await ownerReplies(mine(question)[0] as { ts: string }, '2');
  await until(() => !!q.answered(), 'the answer at the agent');
  assert.deepEqual(q.answered(), { [QUESTION]: 'dev' });
  await ownerReplies(mine(permission)[0] as { ts: string }, 'oui');
  await until(() => decision === 'allow', 'the permission given from its thread');
  assert.equal(openGatesOf(gated), 1);
  await ownerReplies(mine(gated)[0] as { ts: string }, 'yes, after lunch');
  await until(() => openGatesOf(gated) === 0, 'the gate resolved from its thread');
  const asked = turnsOf(stopped.id).length;
  await ownerReplies(mine(stopped)[0] as { ts: string }, 'try again');
  await until(() => turnsOf(stopped.id).length > asked, 'the stopped agent got the answer');
  assert.ok(turnsOf(stopped.id).at(-1)!.text.includes('try again'));
  await until(() => rows(stopped).length === 0, 'the stop is over');
  await until(() => listed().length === 0, 'no answered wait stays listed as sent');
  await settleAll(...all);
});

test('6. a question of a listening agent follows the rule; an agent started from Slack still asks in its thread at once', async () => {
  clockTo(23);
  const born = await workspace('Born from Slack');
  const rootTs = thread();
  recordLinkedThread(linkedThreadKey({ team: TEAM, channel: CHAN, threadTs: rootTs.ts }), born.id);
  await look(born);
  const posted = fake.posts().length;
  const b = ask(born);
  await until(() => fake.posts().length > posted, 'the question in its thread, at night, with the workspace seen');
  assert.deepEqual(fake.posts().slice(posted).map((p) => [p.channel, p.thread_ts]), [[CHAN, rootTs.ts]]);
  answerHere(born, b.requestId);
  await leave();

  const ws = await listening('Listening at night');
  const q = ask(ws);
  await quiet();
  assert.equal(mine(ws).length, 0, 'the listening agent waits for the morning');
  clockTo(8);
  await sentOnce(ws);
  await ownerReplies(mine(ws)[0] as { ts: string }, '2');
  await until(() => !!q.answered(), 'the answer at the agent');
  assert.deepEqual(q.answered(), { [QUESTION]: 'dev' });
});

test('7. the messages are on by default; the delay and the quiet hours are settings in the CLI and the app', async () => {
  clockTo(12);
  const view = (await apiHandlers.slackBot()).settings;
  assert.deepEqual([view.waitMessages, view.waitDelayMin, view.quietStart, view.quietEnd], [true, 0, '22:00', '08:00']);
  assert.match((await cli(HUMAN, ['settings', 'get', 'slack.wait-messages'])).out, /true/);
  for (const [key, value] of [['slack.wait-delay-min', '1441'], ['slack.quiet-start', '25:00']]) {
    const refused = await cli(HUMAN, ['settings', 'set', key, value]);
    assert.notEqual(refused.code, 0, `${key} ${value} is refused: ${refused.out}`);
  }
  await setByCli('slack.quiet-start', '11:00');
  await setByCli('slack.quiet-end', '13:00');
  const ws = await workspace('Quiet at noon');
  await endsWaiting(ws, 'Valider le devis');
  await quiet();
  assert.equal(mine(ws).length, 0, 'the new quiet hours hold at noon');
  // The app's Settings writes through the same host method: none any more, and what was held goes.
  assert.equal((await apiHandlers.setSlackBot({ quietStart: '00:00', quietEnd: '00:00' })).ok, true);
  await sentOnce(ws);
  await settleAll(ws);
  await apiHandlers.setSlackBot({ quietStart: '22:00', quietEnd: '08:00' });

  // Switched off, nothing of any kind leaves.
  await setByCli('slack.wait-messages', 'false');
  const off = await listening('Switched off');
  const q = ask(off);
  const gated = await workspace('Switched off gate');
  await gate(gated, 'Merge it?');
  await quiet();
  assert.equal(mine(off).length + mine(gated).length, 0);
  // Switched on again with the connection up: what still waits goes, the question included.
  await setByCli('slack.wait-messages', 'true');
  await sentOnce(off);
  await sentOnce(gated);
  answerHere(off, q.requestId);
  await settleAll(gated);
});

test('8. must fail: a message for a workspace the human is looking at, two messages for one wait, a message at 03:00', async () => {
  clockTo(12);
  const ws = await workspace('Three refusals');
  await look(ws);
  await endsWaiting(ws, 'Valider le plan');
  advance(60);
  await quiet();
  assert.equal(mine(ws).length, 0, 'looked at for an hour: nothing');
  clockTo(3);
  await leave();
  await quiet();
  assert.equal(mine(ws).length, 0, 'nothing at 03:00');
  clockTo(8);
  await sentOnce(ws);
  // Judged again as the same wait, and seen then left again: still one message.
  await endsWaiting(ws, 'Valider le plan');
  await look(ws);
  await leave();
  await quiet();
  assert.equal(mine(ws).length, 1);
  await settleAll(ws);

  // A post Slack refuses is tried again, but the new try follows the rule too: here he opens the workspace in between.
  for (const [name, open] of [['Refused words', (w: Ws) => endsWaiting(w, 'Valider la version')], ['Refused question', async (w: Ws) => void ask(w)]] as const) {
    const refused = await listening(name);
    fake.failNext('chat.postMessage', 'internal_error');
    await open(refused);
    await until(() => mine(refused).length === 1, 'the refused try');
    await look(refused);
    await quiet();
    assert.equal(mine(refused).length, 1, `${name}: no second try while he looks at it`);
    await leave();
    await until(() => mine(refused).length === 2, 'the try that goes through');
    await quiet();
    assert.equal(mine(refused).length, 2);
    await settleAll(refused);
  }

  // An app that attached and has not said yet what is in front of the human: nothing leaves until it has.
  focus.detachFocusClient();
  focus.attachFocusClient();
  const reattached = await workspace('App reattaching');
  await endsWaiting(reattached, 'Valider le titre');
  await quiet();
  assert.equal(mine(reattached).length, 0);
  await look(reattached);
  focus.notificationsReady();
  await quiet();
  assert.equal(mine(reattached).length, 0, 'it was in front of him');
  await leave();
  await sentOnce(reattached);

  // The connection drops and comes back (what waits is offered again), and he opens and leaves the workspace again.
  const later = await listening('Offered again');
  const l = ask(later);
  await sentOnce(later);
  await apiHandlers.setSlackBot({ enabled: false });
  await until(() => fake.connections() === 0, 'the Slack process to stop');
  await apiHandlers.setSlackBot({ enabled: true });
  await connected();
  await look(later);
  await leave();
  advance(120);
  await quiet();
  assert.equal(mine(later).length, 1, 'still one message');
  assert.equal(mine(reattached).length, 1, 'still one message');
  answerHere(later, l.requestId);
  await settleAll(reattached);
});

test('9. in a settled thread of any kind a bare approval is not passed on; a wait ended in Orchestra marks its message; a gate shows its whole question', async () => {
  clockTo(12);
  const gated = await workspace('Long gate');
  const long = `Which of these <!channel> options? ${'x'.repeat(200)} Option A: publish. Option B: hold.`;
  await gate(gated, long);
  await sentOnce(gated);
  assert.ok(mine(gated)[0].text.includes('Option A: publish. Option B: hold.'), mine(gated)[0].text);
  assert.ok(mine(gated)[0].text.includes('&lt;!channel&gt;'), 'escaped');
  assert.ok(!mine(gated)[0].text.includes('done for'), 'no message of an earlier turn');
  await settleAll(gated);

  const marked = (ts: unknown): Promise<void> => until(() => updates().some((u) => u.ts === ts && u.text.includes('Répondu dans Orchestra')), 'the mark');
  const notes = (ts: string): number => fake.posts().filter((p) => p.thread_ts === ts && /déjà réglée|déjà reçu une réponse/.test(p.text)).length; // the bridge says it in its 5 min grace
  async function refused(ws: Ws, ts: string, text: string): Promise<void> {
    const before = turnsOf(ws.id).length;
    const noted = notes(ts);
    await ownerReplies({ ts }, text);
    await until(() => notes(ts) > noted, `« ${text} » refused`);
    await sleep(300);
    assert.equal(turnsOf(ws.id).length, before, `« ${text} » never reaches the agent`);
  }

  const question = await workspace('Settled question');
  const q = ask(question);
  await sentOnce(question);
  const qts = (mine(question)[0] as { ts: string }).ts;
  answerHere(question, q.requestId);
  await marked(qts);
  await refused(question, qts, 'ok');
  advance(6); // past the grace: the persisted thread alone refuses it
  await refused(question, qts, 'oui');

  for (const [name, end] of [
    ['Cleared permission', async (ws: Ws) => settleAll(ws)],
    ['Interrupted permission', async (_ws: Ws, abort: AbortController) => abort.abort()],
  ] as const) {
    const ws = await workspace(name);
    await sdk.sdkSetPermissionMode(ws.id, 'default');
    const abort = new AbortController();
    void canUseTools.get(ws.id)!('Bash', { command: 'true' }, { toolUseID: `tu-${ws.id}`, requestId: `req-${ws.id}`, signal: abort.signal });
    await sentOnce(ws);
    const ts = (mine(ws)[0] as { ts: string }).ts;
    await end(ws, abort);
    await marked(ts);
    await refused(ws, ts, 'oui');
    assert.equal(updates().filter((u) => u.ts === ts).length, 1, `${name}: marked once`);
  }
});

test('10. left while a refused post waits to be tried again: the delay runs from then', async () => {
  clockTo(12);
  await setByCli('slack.wait-delay-min', '30');
  for (const [name, open] of [['Left words', (w: Ws) => endsWaiting(w, 'Valider la suite')], ['Left question', async (w: Ws) => void ask(w)]] as const) {
    const ws = await workspace(name);
    await open(ws);
    await quiet();
    fake.failNext('chat.postMessage', 'internal_error');
    advance(30);
    await until(() => mine(ws).length === 1, 'the refused try');
    await look(ws);
    await sleep(200);
    await leave();
    advance(29);
    await quiet();
    assert.equal(mine(ws).length, 1, `${name}: 29 minutes after he left`);
    advance(1);
    await until(() => mine(ws).length === 2, 'the try that goes through');
    await settleAll(ws);
  }
  await setByCli('slack.wait-delay-min', '0');
});
