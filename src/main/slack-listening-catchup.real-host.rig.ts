// #1077 criteria tests (one per numbered criterion): a message posted while nobody was listening still wakes the agent, once. The flow is
// #1075's (slack-listening.real-host.rig.ts): real CLI → real hooks socket → real host → real Slack process → FAKE Slack → real routes → real
// session queue, with only the SDK's `query` replaced. Run by slack-listening-catchup-criteria.test.ts. All names and ids are invented.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'catchup-'));
for (const k of Object.keys(process.env)) if (k.startsWith('ORCHESTRA_')) delete process.env[k];
process.env.ORCHESTRA_HOME = path.join(root, '.orchestra');
process.env.HOME = root;
process.env.XDG_RUNTIME_DIR = root; // the hooks socket stays in the scratch dir
process.env.DOCKER_HOST = 'unix:///nonexistent-docker.sock'; // a delete must not look at the real docker
fs.mkdirSync(process.env.ORCHESTRA_HOME, { recursive: true });

const { startFakeSlack } = await import('../slack-bot/fake-slack.ts');
const TOKENS = { bot: 'xoxb-1111-fake-bot-token-AAAA', app: 'xapp-1-fake-app-token-BBBB' };
const fake = await startFakeSlack(TOKENS);
process.env.ORCHESTRA_SLACK_API_BASE = fake.apiBase;

const { initPlatform } = await import('./platform/index.ts');
initPlatform({
  kind: 'headless-catchup-test', broadcast: () => {}, broadcastPtyData: () => true, canBroadcast: () => false, isFocused: () => false, notify: () => {},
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
const pauseGate = await import('./pause-gate.ts');
const ecoutes = await import('./slack-listening.ts');
const { parseSlackListeningPrompt } = await import('../shared/slack-listening.ts');

const OWNER = 'U0OWNER01';
const ALICE = 'U0ALICE01';
const BOB = 'U0BOB0001';
const STRANGER = 'U0OTHER001';
const CHAN = 'C0CHANNEL1';
const TEAM = 'T0TEAM';
const DEPLOYER = 'U0DEPLOY1';

// ---------- the fake SDK: what a `claude` session would be handed, turn by turn ----------

interface Turn { ws: string; text: string }
const turns: Turn[] = [];
/** Workspaces whose turns stay running until `finish(ws)`. */
const holding = new Set<string>();
const running = new Map<string, () => void>();
const cwdToWs = new Map<string, string>();

sdk.__setQueryFactoryForTests((({ prompt, options }: { prompt: AsyncIterable<{ message?: { content?: unknown } }>; options?: { cwd?: string } }) => {
  const ws = cwdToWs.get(options?.cwd ?? '') ?? '?';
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
    // As the CLI: an interrupted turn ends on `error_during_execution`.
    interrupt: async () => { if (running.delete(ws)) push({ type: 'result', subtype: 'error_during_execution', session_id: `s-${ws}`, is_error: true, num_turns: 1, duration_ms: 1, total_cost_usd: 0 }); },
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

const admission = await import('./admission.ts');
const bus = await import('./bus.ts');
// The throwaway bus is booted from scripts/: src/ non-test code never migrates one (#459 gate).
const { bootRigBus } = await import(path.join(ROOT, 'scripts/lib/rig-bus.mjs'));
const busRuns = await import('./bus-runs.ts');
const { DEFAULT_BUS_SWITCHES } = await import('../shared/bus-switches.ts');
const turnModule = await import('./slack-listening-turn.ts');

interface Ws { id: string; key: string; dir: string }
let n = 0;
async function workspace(label: string, parent?: Ws): Promise<Ws> {
  const id = `ws-${label}-${++n}`;
  const dir = path.join(root, 'trees', id);
  fs.mkdirSync(dir, { recursive: true });
  cwdToWs.set(dir, id);
  await store.upsertWorkspace({ id, name: label, branch: label, kind: 'scratch', repoPath: '', worktreePath: dir, status: 'idle', createdAt: Date.now(), hasInput: false, ...(parent ? { parentId: parent.id } : {}) } as never);
  const key = `key-${id}`;
  registerSessionKey(id, key);
  return { id, key, dir };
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

// Slack's clock: an écoute's floor is its opening time, so messages are stamped now.
let lastTs = 0;
const stamp = (): string => {
  lastTs = Math.max(Date.now() * 1000, lastTs + 1);
  return `${Math.floor(lastTs / 1e6)}.${String(lastTs % 1e6).padStart(6, '0')}`;
};
type Stored = { ts: string; thread_ts: string; user: string; text: string; type: 'message' };
/** What Slack stores for the channel; `conversations.replies` of the fake pages through it. */
const slack: Stored[] = [];
interface Thread { ts: string; link: string }
function thread(): Thread {
  const ts = stamp();
  slack.push({ type: 'message', ts, thread_ts: ts, user: OWNER, text: 'the question' });
  fake.setThread(CHAN, slack);
  return { ts, link: `https://team.slack.com/archives/${CHAN}/p${ts.replace('.', '')}` };
}
/** A message Slack stores and NEVER delivers to us: posted during a gap. */
function missed(t: Thread, user: string, text: string, extra: Record<string, unknown> = {}): string {
  const ts = stamp();
  slack.push({ type: 'message', ts, thread_ts: t.ts, user, text, ...extra });
  fake.setThread(CHAN, slack);
  return ts;
}
const live = (t: Thread, user: string, text: string, ts: string): Promise<void> => fake.deliver(fake.channelMessage({ user, channel: CHAN, text, ts, threadTs: t.ts }));
async function say(t: Thread, user: string, text: string): Promise<string> {
  const ts = missed(t, user, text);
  await live(t, user, text, ts);
  return ts;
}

async function open(ws: Ws, t: Thread, ...people: string[]): Promise<string> {
  await sleep(5); // the floor is a millisecond clock
  const r = await cli(ws, ['slack', 'open', t.link, ...people.flatMap((p) => ['--await', p])]);
  assert.equal(r.code, 0, r.err || r.out);
  await sleep(5);
  return /^listening (\S+)/.exec(r.out)![1];
}
const delivered = (ws: Ws): (string | undefined)[] => ecoutes.listSlackListenings(ws.id).map((e) => e.lastDeliveredTs);
const textsOf = (ws: Ws, i: number): string[] => (parseSlackListeningPrompt(turnsOf(ws.id)[i]?.text ?? '') ?? []).map((m) => m.text);
const readsOf = (t: Thread): Record<string, unknown>[] => fake.calls.filter((c) => c.method === 'conversations.replies' && c.body.ts === t.ts && c.body.oldest !== undefined).map((c) => c.body);

const state = (): string => host.slackBotView().health.state;
const connected = (): Promise<void> => until(() => fake.connections() === 1 && state() === 'connected', 'the Slack process to connect', 40_000);
/** Slack is unreachable while `during` runs. */
async function gap(during: () => unknown = () => {}): Promise<void> {
  fake.setDown(true);
  await until(() => state() === 'disconnected', 'the disconnection');
  await during();
  fake.setDown(false);
  await connected();
}
/** The app (or the daemon) restarts: nothing held in memory survives, the files do. */
async function restartHost(during: () => unknown = () => {}): Promise<void> {
  host.stopSlackBotHost();
  turnModule.configureSlackListeningTurn(null);
  ecoutes.configureSlackListenings(null);
  await until(() => fake.connections() === 0, 'the Slack process to stop');
  await during();
  host.startSlackBotHost();
  await connected();
}

before(async () => {
  await store.setSlackBotSettings({ enabled: true, slackUserId: OWNER, defaultRepo: '', waitDelayMin: 0, quietStart: '00:00', quietEnd: '00:00' });
  await setSlackToken('bot', TOKENS.bot);
  await setSlackToken('app', TOKENS.app);
  fake.setUsers([
    { id: OWNER, name: 'olive', profile: { display_name: 'Olive' } },
    { id: ALICE, name: 'alice.martin', profile: { display_name: 'Alice' } },
    { id: BOB, name: 'bob.durand', profile: { display_name: 'Bob' } },
    { id: DEPLOYER, name: 'deploy-bot', profile: { display_name: 'Deploy Bot' } },
  ]);
  fake.setBots([{ id: 'B0DEPLOY01', name: 'Deploy Bot', user_id: DEPLOYER }]);
  bootRigBus();
  await hooks.startHooksServer();
  host.setSlackBotScriptForTest(path.join(ROOT, 'src/slack-bot/index.ts'), ['--experimental-strip-types', '--disable-warning=ExperimentalWarning']);
  host.startSlackBotHost();
  await connected();
});

after(async () => {
  host.stopSlackBotHost();
  hooks.stopHooksServer();
  admission.stopAdmission();
  bus.closeBus();
  await fake.close().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------- one test per criterion ----------

// each test listens alone: every open écoute is read on a reconnection, and the fake's 429 goes to whichever read comes first
beforeEach(() => { for (const e of ecoutes.listSlackListenings()) ecoutes.closeSlackListening(e.id); });

test('1. on every reconnection each listened place is read from the last delivered message and what was missed wakes the agent, oldest first, in one turn', async () => {
  const w = await workspace('gap');
  const [a, b] = [thread(), thread()];
  await open(w, a, 'Alice');
  await open(w, b, 'Bob');
  const first = await say(a, ALICE, 'before the outage');
  await until(() => delivered(w)[0] === first, 'the live delivery');
  for (const round of ['one', 'two']) {
    const turnsBefore = turnsOf(w.id).length;
    const floor = delivered(w)[0]!;
    const reads = readsOf(a).length;
    const stamps: string[] = [];
    await gap(() => {
      stamps.push(missed(a, ALICE, `a1 ${round}`), missed(a, STRANGER, `not awaited ${round}`), missed(b, BOB, `b1 ${round}`), missed(a, ALICE, `a2 ${round}`));
    });
    await until(() => turnsOf(w.id).length > turnsBefore, 'the wake');
    await sleep(500);
    assert.equal(turnsOf(w.id).length, turnsBefore + 1, 'one turn for everything missed');
    assert.deepEqual(textsOf(w, turnsBefore), [`a1 ${round}`, `b1 ${round}`, `a2 ${round}`], 'oldest first across the places');
    assert.equal(readsOf(a)[reads].oldest, floor, 'read from the last delivered message');
    assert.ok(readsOf(b).length >= 1, 'every listened place is read');
    await until(() => delivered(w)[0] === stamps[3] && delivered(w)[1] === stamps[2], 'the delivery to be recorded');
    await until(() => fake.reactionsOn(CHAN, stamps[0]).join() === 'eyes', '👀 on a message read again');
    assert.deepEqual(fake.reactionsOn(CHAN, stamps[1]), []);
  }
});

test('1b. a whole-channel écoute is read again too: top level and threads, the thread of the last delivered message included', async () => {
  const w = await workspace('whole');
  const link = `https://team.slack.com/archives/${CHAN}`;
  await sleep(5);
  const opened = await cli(w, ['slack', 'open', link, '--whole-channel', '--await', 'Alice']);
  assert.equal(opened.code, 0, opened.err || opened.out);
  await sleep(5);
  const older = thread();
  await open(w, older, 'Alice'); // the same answer then reaches the workspace through two écoutes
  /** Slack marks a parent with its reply count and latest reply. */
  const reply = (parent: string, ts: string): void => {
    Object.assign(slack.find((m) => m.ts === parent)!, { reply_count: 1, latest_reply: ts });
  };
  const first = await say({ ts: older.ts, link }, ALICE, 'seen live, in a thread');
  reply(older.ts, first);
  await until(() => delivered(w).every((ts) => ts === first), 'the live delivery');
  assert.deepEqual(textsOf(w, 0), ['seen live, in a thread'], 'once, not once per écoute');
  await gap(() => {
    reply(older.ts, missed(older, ALICE, 'missed in that thread'));
    const ts = stamp();
    slack.push({ type: 'message', ts, thread_ts: ts, user: ALICE, text: 'missed at top level' });
    fake.setThread(CHAN, slack);
  });
  await until(() => turnsOf(w.id).length === 2, 'the wake');
  assert.deepEqual(textsOf(w, 1), ['missed in that thread', 'missed at top level']);
});

test('1c. a message read again reads as a live one, and Slack’s clock behind the host’s drops no live message', async () => {
  const w = await workspace('alike');
  const t = thread();
  await open(w, t, 'Alice', 'Deploy Bot');
  const behind = `${Math.floor(Date.now() / 1000) - 5}.000001`; // stamped before the opening by the host's clock
  await live(t, ALICE, 'slack clock behind', behind);
  await until(() => turnsOf(w.id).length === 1 && delivered(w)[0] === behind, 'the live delivery');
  await gap(() => {
    missed(t, ALICE, 'is done', { subtype: 'me_message' });
    missed(t, ALICE, '', { subtype: 'file_share', files: [{ id: 'F0FILE' }] });
    // a bot posting under a custom name: its bot id only, no `user`
    missed(t, '', 'deployment finished', { user: undefined, subtype: 'bot_message', bot_id: 'B0DEPLOY01' });
  });
  await until(() => turnsOf(w.id).length === 2, 'the wake');
  assert.deepEqual(textsOf(w, 1), ['is done', '[1 file shared — not readable here]', 'deployment finished']);
});

test('1d. a bot lookup that fails during a re-read has the place read again', async () => {
  const w = await workspace('lookup');
  const t = thread();
  await open(w, t, 'Deploy Bot');
  await restartHost(() => {
    // a fresh Slack process looks the bot up again
    fake.failNext('bots.info', 'internal_error');
    missed(t, '', 'deployment finished', { user: undefined, subtype: 'bot_message', bot_id: 'B0DEPLOY01' });
  });
  await until(() => turnsOf(w.id).length === 1, 'the wake');
  assert.deepEqual(textsOf(w, 0), ['deployment finished']);
});

test('2. a message seen both live and by the catch-up wakes once, and a newer live message never hides an older missed one', async () => {
  const w = await workspace('twice');
  const t = thread();
  await open(w, t, 'Alice');
  const stamps: string[] = [];
  await gap(() => {
    stamps.push(missed(t, ALICE, 'missed'), missed(t, ALICE, 'both ways'));
    fake.rateLimit('conversations.replies', 1, 2); // the read is still in flight when the live copies arrive
  });
  await live(t, ALICE, 'both ways', stamps[1]);
  await say(t, ALICE, 'newer, live');
  await until(() => turnsOf(w.id).length === 1, 'the wake');
  assert.deepEqual(textsOf(w, 0), ['missed', 'both ways', 'newer, live']);
  await live(t, ALICE, 'missed', stamps[0]); // Slack redelivers what the catch-up already delivered
  await gap();
  await sleep(1000);
  assert.equal(turnsOf(w.id).length, 1);
});

test('3. a message counts as delivered only once the host accepted the turn: a crash in between delivers it again, once', async () => {
  const w = await workspace('crash');
  const t = thread();
  await open(w, t, 'Alice');
  const owner = (text: string): Promise<unknown> => sdk.sdkSend(w.id, text, undefined, undefined, undefined, false, false, 'human');
  holding.add(w.id);
  await owner('a long task');
  await until(() => turnsOf(w.id).length === 1, 'the running turn');
  const ts = await say(t, ALICE, 'while you work');
  await until(() => fake.reactionsOn(CHAN, ts).join() === 'eyes', 'taken');
  await owner('a follow-up');
  finish(w.id); // the follow-up runs; the écoute turn is handed to the session, queued behind it
  await until(() => turnsOf(w.id).length === 2 && sdk.sdkPauseActivity(w.id)?.queued === 1, 'the écoute turn queued');
  await sleep(600);
  assert.deepEqual(delivered(w), [undefined], 'not delivered: the host has not accepted it');
  const queued = store.getWorkspace(w.id)!.sdkPendingPrompts!.filter((p) => typeof p !== 'string' && parseSlackListeningPrompt(p.text));
  assert.equal(queued.length, 1);
  await restartHost(async () => {
    holding.delete(w.id);
    await sdk.sdkStop(w.id); // the queued turn dies with the process
    await sleep(200);
    // …but a real crash leaves its pending-prompt copy behind, and a later Restart replays pending prompts
    await store.upsertWorkspace({ ...store.getWorkspace(w.id)!, sdkPendingPrompts: [...queued, { id: 'typed-1', key: 'k1', text: 'the owner typed this' }] } as never);
    await sdk.recoverPendingPrompts(w.id, []);
    await until(() => turnsOf(w.id).some((x) => x.text === 'the owner typed this'), 'control: another pending prompt is replayed');
  });
  const carrying = (): number => turnsOf(w.id).filter((x) => parseSlackListeningPrompt(x.text)?.some((m) => m.text === 'while you work')).length;
  await until(() => carrying() === 1, 'the message delivered again');
  await until(() => delivered(w)[0] === ts, 'recorded once started');
  await sleep(1000);
  assert.equal(carrying(), 1, 'once');
});

test('4. écoutes survive a restart of the app, the daemon and the Slack process', async () => {
  const w = await workspace('restarts');
  const t = thread();
  const id = await open(w, t, 'Alice');
  await restartHost(() => missed(t, ALICE, 'while the app was closed'));
  await until(() => turnsOf(w.id).length === 1, 'the wake after the restart');
  assert.deepEqual(textsOf(w, 0), ['while the app was closed']);
  await until(() => delivered(w)[0] !== undefined, 'recorded');
  const before_ = fake.opens();
  missed(t, ALICE, 'while the Slack process was restarting');
  await host.setSlackBotToken('bot', TOKENS.bot); // a fresh Slack process
  await until(() => fake.opens() > before_, 'a fresh Slack process', 40_000);
  await until(() => turnsOf(w.id).length === 2, 'the wake after the process restart');
  assert.deepEqual(textsOf(w, 1), ['while the Slack process was restarting']);
  assert.deepEqual(ecoutes.listSlackListenings(w.id).map((e) => e.id), [id]);
});

function memory(gb: number): void {
  admission.__rebuildAdmissionForTests({
    sample: () => ({ sampled: true, measured: true, availBytes: gb * 2 ** 30, readAt: 1, admission: gb < 6 ? 'held' : 'open', admissionEnabled: true, pause: 'none', episode: 1, pauseCycle: 0, mayReleaseOneStart: gb > 7, heldSince: null, pauseSince: null, admissionBytes: 6 * 2 ** 30, criticalBytes: 3 * 2 ** 30, releaseMarginBytes: 2 ** 30, sampleIntervalMs: 10_000 }),
    schedule: () => ({}), cancel: () => {}, sleep: async () => {}, info: () => {}, warn: () => {},
  });
}

test('5. an agent in Veille is resumed, through the same gates as other host-triggered turns', async () => {
  const coordinator = await workspace('coordinator');
  const w = await workspace('asleep', coordinator);
  const t = thread();
  await open(w, t, 'Alice');
  await say(t, ALICE, 'first');
  await until(() => turnsOf(w.id).length === 1 && delivered(w)[0] !== undefined, 'the first wake');
  await sdk.sdkStop(w.id, { hibernate: true });
  memory(4); // Admission holds every start of a sleeping member
  await gap(() => missed(t, ALICE, 'while you sleep'));
  await sleep(7000); // longer than the held retry
  assert.equal(turnsOf(w.id).length, 1, 'held by Admission');
  memory(20);
  await admission.kickAdmission();
  await until(() => turnsOf(w.id).length === 2, 'resumed', 30_000);
  assert.deepEqual(textsOf(w, 1), ['while you sleep']);
});

test('6. a paused agent is not woken during the Pause and gets everything at the Reprise', async () => {
  const w = await workspace('paused'); // it coordinates its own run: the Reprise releases it without the host's member sweep
  const t = thread();
  await open(w, t, 'Alice');
  busRuns.startRun(bus.getBus()!, { id: w.id, kind: 'vague', coordinator: w.id }, { ...DEFAULT_BUS_SWITCHES, pause: true });
  const run = async (...argv: string[]): Promise<void> => {
    const r = await cli(w, ['run', ...argv, '--run', w.id]);
    assert.equal(r.code, 0, r.err || r.out);
  };
  await run('pause', '--hard');
  await say(t, ALICE, 'live during the Pause');
  await gap(() => missed(t, ALICE, 'missed during the Pause'));
  await restartHost(() => missed(t, ALICE, 'while the app restarted'));
  await sleep(7000);
  assert.equal(turnsOf(w.id).length, 0, 'no turn during the Pause');
  assert.deepEqual(delivered(w), [undefined]);
  await run('resume');
  await until(() => turnsOf(w.id).length === 1, 'the wake at the Reprise', 30_000);
  assert.deepEqual(textsOf(w, 0), ['live during the Pause', 'missed during the Pause', 'while the app restarted']);
});

test("7. a gap longer than one page of history is read completely, and Slack's rate limit is respected", async () => {
  const w = await workspace('long');
  const t = thread();
  await open(w, t, 'Alice');
  const reads = readsOf(t).length;
  await gap(() => {
    for (let i = 0; i < 450; i++) missed(t, ALICE, `n${i}`);
    fake.rateLimit('conversations.replies', 1, 2);
  });
  await until(() => turnsOf(w.id).length === 1, 'the wake', 40_000);
  assert.deepEqual(textsOf(w, 0), Array.from({ length: 450 }, (_, i) => `n${i}`));
  const calls = fake.calls.filter((c) => c.method === 'conversations.replies' && c.body.ts === t.ts && c.body.oldest !== undefined).slice(reads);
  assert.deepEqual(calls.map((c) => c.body.cursor ?? ''), ['', '', '200', '400'], 'refused once, then three pages');
  assert.ok(calls[1].at - calls[0].at >= 1900, `waited what Slack asked (${calls[1].at - calls[0].at} ms)`);
});
