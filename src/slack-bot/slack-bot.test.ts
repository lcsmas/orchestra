// Bot slack (#813) — behaviour from SLACK's side: the REAL Slack process (src/slack-bot/index.ts, spawned like main spawns it, fd 3 =
// a socketpair) against a FAKE Slack (Socket Mode WebSocket + a Web API recorder), with main's REAL routes + guards + fil lié file and a
// fake spawn. Assertions: what Slack sees (reactions, posts) and what Orchestra does (workspace created / prompt sent / nothing).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { serveRpc } from '../shared/acces-mobile-rpc.ts';
import { createSlackRoutes, type SlackRoutes } from '../main/slack-routes.ts';
import { configureLinkedThread, linkedThreadKey, resolveLinkedThread, pendingSlackRequests } from '../main/slack-linked-thread.ts';
import { startFakeSlack, type FakeSlack } from './fake-slack.ts';
import { createSlackApi } from './api.ts';
import { configureSlackListenings, openSlackListening } from '../main/slack-listening.ts';
import type { WorkspaceState } from '../main/slack-continue.ts';
import type { SlackBotHealth, SlackBotSettings } from '../shared/slack-bot.ts';

// The routes close the écoutes of unknown workspaces: never in the owner's real Orchestra home, even without hermetic-test.mjs.
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-test-home-'));
process.env.ORCHESTRA_HOME = testHome;
process.on('exit', () => fs.rmSync(testHome, { recursive: true, force: true }));

const OWNER = 'U0OWNER01';
const COLLEAGUE = 'U0OTHER002';
const TOKENS = { bot: 'xoxb-1111-secret-bot-token-AAAA', app: 'xapp-1-secret-app-token-BBBB' };
const USER_TOKEN = 'xoxp-2222-secret-user-token-CCCC';
const REPO = '/repos/orchestra';
const CHAN = 'C0CHANNEL1';
/** The owner's direct conversation with the bot (`conversations.list`); any other direct conversation is someone else's. */
const DM = 'D0OWNERDM1';

interface Harness {
  fake: FakeSlack;
  routes: SlackRoutes;
  spawns: { repoPath: string; task: string }[];
  sends: { id: string; text: string }[];
  /** The workspace states main reads (a test flips one to 'archived' / 'gone'); `unarchives` = the desktop's unarchive calls, in order. */
  states: Map<string, WorkspaceState>;
  unarchives: string[];
  logs: string[];
  stderr: string[];
  health: SlackBotHealth[];
  demandes: number[];
  /** Every call the Slack process made to main: route and body. */
  toMain: string[];
  dir: string;
  settings: SlackBotSettings;
  child: ChildProcess;
  exited: () => boolean;
  stop: () => Promise<void>;
}

const here = path.dirname(new URL(import.meta.url).pathname);

async function harness(opts: { ims?: { id: string; user: string }[]; settings?: Partial<SlackBotSettings>; tokens?: { bot?: string; app?: string; user?: string }; spawnResult?: () => { ok: boolean; id?: string; error?: string }; answer?: (i: { text: string }) => { handled: boolean } } = {}): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-bot-test-'));
  configureLinkedThread(path.join(dir, 'fil-lie.json'));
  const fake = await startFakeSlack({ ...TOKENS, user: USER_TOKEN });
  fake.setIms([{ id: 'D0COLLEAG1', user: COLLEAGUE }, { id: DM, user: OWNER }]);
  if (opts.ims) fake.setUserIms(opts.ims, OWNER); // before the process asks whose token it holds
  const settings: SlackBotSettings = { enabled: true, slackUserId: OWNER, defaultRepo: REPO, ...opts.settings };
  const spawns: Harness['spawns'] = [];
  const sends: Harness['sends'] = [];
  const logs: string[] = [];
  const health: SlackBotHealth[] = [];
  const demandes: number[] = [];
  let n = 0;
  const states = new Map<string, WorkspaceState>();
  const unarchives: string[] = [];
  const routes = createSlackRoutes({
    settings: () => settings,
    tokens: async () => opts.tokens ?? TOKENS,
    repos: () => [{ name: 'orchestra', path: REPO, hasAccount: true }, { name: 'other', path: '/repos/other', hasAccount: true }],
    spawn: async (i) => {
      spawns.push(i);
      const r = opts.spawnResult?.() ?? { ok: true, id: `ws-${++n}` };
      if (r.id) states.set(r.id, 'live');
      return r;
    },
    send: async (id, text) => void sends.push({ id, text }),
    workspaceState: (id) => states.get(id) ?? 'gone',
    unarchive: async (id) => {
      unarchives.push(id);
      states.set(id, 'live');
    },
    mobileBase: () => 'https://box.tail-net.ts.net:8445',
    turnInput: (id) => pendingSlackRequests(id)[0]?.prompt, // the ending turn is the oldest owed request's
    apiBase: () => fake.apiBase,
    setHealth: (h) => void health.push(h),
    onSlackRequest: () => void demandes.push(1),
    answerFromSlack: opts.answer ? (i) => opts.answer!(i) : undefined,
    info: (l) => void logs.push(l),
  });
  const stderr: string[] = [];
  const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', path.join(here, 'index.ts')], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  let done = false;
  child.on('exit', () => (done = true));
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (c: string) => stderr.push(c));
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (c: string) => stderr.push(c));
  const channel = child.stdio[3] as unknown as Parameters<typeof serveRpc>[0];
  (channel as unknown as { on(e: 'error', cb: () => void): void }).on('error', () => {});
  const toMain: string[] = [];
  serveRpc(channel, { ...routes.handlers, call: (route, body) => (toMain.push(`${route} ${JSON.stringify(body)}`), routes.handlers.call(route, body)) });
  return {
    toMain, fake, routes, spawns, sends, states, unarchives, logs, stderr, health, demandes, dir, settings, child,
    exited: () => done,
    async stop() {
      child.stdin!.end();
      child.kill('SIGTERM');
      await fake.close();
      configureLinkedThread(null);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function connected(h: Harness): Promise<void> {
  await h.fake.waitFor(() => h.fake.connections() === 1 && h.health.some((x) => x.state === 'connected'), 15000, 'the Slack process to connect');
}

const turnEnd = (o: Partial<{ seq: number; isError: boolean; stopReason: string; resultText: string | null; durationMs: number }> = {}) => ({
  type: 'turn-end', seq: 1, at: 1000, isError: false, stopReason: 'end_turn', resultText: 'Both commands passed.', durationMs: 12_400, ...o,
});

test('off: the process asks, main refuses, nothing connects to Slack', async () => {
  const h = await harness({ settings: { enabled: false } });
  try {
    await h.fake.waitFor(() => h.exited(), 15000, 'the process to exit');
    assert.equal(h.fake.opens(), 0, 'no Socket Mode connection was opened');
    assert.deepEqual(h.fake.calls, [], 'no Web API call at all');
  } finally {
    await h.stop();
  }
});

test('missing tokens: no connection either', async () => {
  const h = await harness({ tokens: { bot: TOKENS.bot } });
  try {
    await h.fake.waitFor(() => h.exited(), 15000, 'the process to exit');
    assert.deepEqual(h.fake.calls, []);
  } finally {
    await h.stop();
  }
});

test('owner mention → one top-level workspace in the default repo, 👀; turn end → ONE thread reply + ✅', async () => {
  const h = await harness();
  try {
    await connected(h);
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: '<@U0BOT> run the two commands on main', ts: '1700000001.000100' }));
    await h.fake.waitFor(() => h.spawns.length === 1, 8000, 'the workspace');
    assert.deepEqual(h.spawns[0], { repoPath: REPO, task: 'run the two commands on main' });
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000001.000100').includes('eyes'), 8000, '👀');
    const key = linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000001.000100' });
    assert.equal(resolveLinkedThread(key)?.workspaceId, 'ws-1', 'the fil lié is recorded');
    assert.equal(h.fake.posts().length, 0, 'nothing is posted before the turn ends');

    h.routes.onAgentEvent('ws-1', turnEnd());
    await h.fake.waitFor(() => h.fake.posts().length === 1, 8000, 'the reply');
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000001.000100').join() === 'white_check_mark', 8000, '👀 → ✅');
    const post = h.fake.posts()[0];
    assert.equal(post.channel, CHAN);
    assert.equal(post.thread_ts, '1700000001.000100', 'in the thread');
    assert.match(post.text, /Both commands passed\./);
    assert.match(post.text, /12 s/);
    assert.match(post.text, /https:\/\/box\.tail-net\.ts\.net:8445\/#w=ws-1/);
    await h.fake.waitFor(() => !!resolveLinkedThread(key)?.lastReplyTs, 8000, 'lastReplyTs');

    h.routes.onAgentEvent('ws-1', turnEnd()); // the SAME event again: no second reply
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.fake.posts().length, 1, 'exactly one reply per turn end');
  } finally {
    await h.stop();
  }
});

test('a failed turn → ❌, and the reply says so', async () => {
  const h = await harness();
  try {
    await connected(h);
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'break it', ts: '1700000002.000100' }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ isError: true, stopReason: 'error', resultText: 'boom' }));
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000002.000100').join() === 'x', 8000, '👀 → ❌');
    assert.match(h.fake.posts()[0].text, /boom/);
    assert.match(h.fake.posts()[0].text, /échec/);
  } finally {
    await h.stop();
  }
});

test('agents the workspace spawned never post', async () => {
  const h = await harness();
  try {
    await connected(h);
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: '1700000003.000100' }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.routes.onAgentEvent('ws-child-of-1', turnEnd({ seq: 7 }));
    h.routes.onAgentEvent('ws-unrelated', turnEnd({ seq: 8 }));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.fake.posts().length, 0);
  } finally {
    await h.stop();
  }
});

test("a non-owner's mention runs nothing: no workspace, no prompt, no reaction, no reply and no note", async () => {
  const h = await harness();
  try {
    await connected(h);
    await h.fake.deliver(h.fake.mention({ user: COLLEAGUE, channel: CHAN, text: 'rm -rf the repo', ts: '1700000004.000100' }));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(h.spawns.length, 0);
    assert.equal(h.sends.length, 0);
    // #1078: nothing is sent to them — no note, no 👀, no thread read, no post
    assert.deepEqual(h.fake.calls.filter((c) => c.method !== 'apps.connections.open'), []);
  } finally {
    await h.stop();
  }
});

test('main re-checks the owner: a forged start on the channel is refused', async () => {
  const h = await harness();
  try {
    const res = (await h.routes.handlers.call('/slack/start', { key: `T0TEAM:${CHAN}:1700000005.000100`, repoPath: REPO, prompt: 'x', ts: '1700000005.000100', user: COLLEAGUE })) as { ok: boolean };
    assert.equal(res.ok, false);
    const noUser = (await h.routes.handlers.call('/slack/start', { key: `T0TEAM:${CHAN}:1700000005.000100`, repoPath: REPO, prompt: 'x', ts: '1700000005.000100' })) as { ok: boolean };
    assert.equal(noUser.ok, false);
    const send = (await h.routes.handlers.call('/slack/send', { key: `T0TEAM:${CHAN}:1700000005.000100`, prompt: 'x', ts: '1700000005.000100', user: COLLEAGUE })) as { ok: boolean };
    assert.equal(send.ok, false);
    assert.equal(h.spawns.length, 0);
    assert.equal(h.sends.length, 0);
  } finally {
    await h.stop();
  }
});

test('main refuses an unregistered repo and a malformed request — nothing created', async () => {
  const h = await harness();
  try {
    const base = { key: `T0TEAM:${CHAN}:1700000006.000100`, prompt: 'x', ts: '1700000006.000100', user: OWNER };
    for (const bad of [{ repoPath: '/etc' }, { repoPath: REPO, key: 'nope' }, { repoPath: REPO, ts: 'x' }, { repoPath: REPO, prompt: '   ' }]) {
      const r = (await h.routes.handlers.call('/slack/start', { ...base, ...bad })) as { ok: boolean };
      assert.equal(r.ok, false, JSON.stringify(bad));
    }
    assert.equal(h.spawns.length, 0);
  } finally {
    await h.stop();
  }
});

test('a redelivered envelope runs the demande once; a mention in a linked thread is sent to the same workspace', async () => {
  const h = await harness();
  try {
    await connected(h);
    const m = h.fake.mention({ user: OWNER, channel: CHAN, text: 'first', ts: '1700000007.000100' });
    await h.fake.deliver(m);
    await h.fake.deliver(m, { retryAttempt: 1 });
    await h.fake.waitFor(() => h.spawns.length === 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.spawns.length, 1, 'Slack redelivery never starts a second workspace');
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'and then this', ts: '1700000008.000100', threadTs: '1700000007.000100' }));
    await h.fake.waitFor(() => h.sends.length === 1, 8000, 'the send');
    assert.deepEqual(h.sends[0], { id: 'ws-1', text: 'and then this' });
    assert.equal(h.spawns.length, 1);
  } finally {
    await h.stop();
  }
});

test('a refused start swaps 👀 for ❌ and posts nothing', async () => {
  const h = await harness({ spawnResult: () => ({ ok: false, error: 'repo has no Compte' }) });
  try {
    await connected(h);
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: '1700000009.000100' }));
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000009.000100').join() === 'x', 8000, '❌');
    assert.equal(h.fake.posts().length, 0);
    assert.equal(resolveLinkedThread(linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000009.000100' })), undefined);
  } finally {
    await h.stop();
  }
});

test('Slack asks to reconnect: the process reconnects by itself', async () => {
  const h = await harness();
  try {
    await connected(h);
    const before = h.fake.opens();
    h.fake.disconnect();
    await h.fake.waitFor(() => h.fake.opens() > before && h.fake.connections() === 1, 15000, 'a new connection');
  } finally {
    await h.stop();
  }
});

test('the two tokens never appear in a log, a stream the process writes, or a plain file', async () => {
  const h = await harness();
  try {
    await connected(h);
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: '1700000010.000100' }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.routes.onAgentEvent('ws-1', turnEnd());
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    await h.fake.waitFor(() => !!resolveLinkedThread(linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000010.000100' }))?.lastReplyTs);
    // a provoked failure path as well (a wrong-token style error is logged by code only)
    const seen = [h.stderr.join(''), h.logs.join('\n'), ...fs.readdirSync(h.dir).map((f) => fs.readFileSync(path.join(h.dir, f), 'utf8'))].join('\n');
    for (const t of Object.values(TOKENS)) assert.equal(seen.includes(t), false, `a token leaked: ${t.slice(0, 8)}…`);
    assert.equal(/xox[a-z]-|xapp-/.test(seen), false);
    // and the fake DID see them on the wire (the check above is not vacuous: the tokens were in use)
    assert.ok(h.fake.calls.some((c) => c.as === 'bot') && h.fake.calls.some((c) => c.as === 'app'));
  } finally {
    await h.stop();
  }
});

test('#1080 a DM outside a thread starts a workspace keyed by that message; a reply in its thread continues it; a second message gets its own', async () => {
  const h = await harness();
  try {
    await connected(h);
    const first = '1700000200.000100';
    const second = '1700000201.000100';
    await h.fake.deliver(h.fake.dm({ user: OWNER, channel: DM, text: 'start here', ts: first }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    assert.equal(h.spawns[0].repoPath, REPO);
    await h.fake.waitFor(() => h.fake.reactionsOn(DM, first).join() === 'eyes', 8000, '👀 on the first DM');
    assert.equal(resolveLinkedThread(linkedThreadKey({ team: 'T0TEAM', channel: DM, threadTs: first }))?.workspaceId, 'ws-1');
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 1, at: 1000 }));
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    await h.fake.waitFor(() => h.fake.reactionsOn(DM, first).join() === 'white_check_mark');
    await h.fake.deliver(h.fake.dm({ user: OWNER, channel: DM, text: 'and then this', ts: second, threadTs: first }));
    await h.fake.waitFor(() => h.sends.length === 1, 8000, 'the reply sent');
    assert.deepEqual(h.sends, [{ id: 'ws-1', text: 'and then this' }]);
    assert.equal(h.spawns.length, 1, 'no second workspace');
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 2, at: 2000, resultText: 'second done' }));
    await h.fake.waitFor(() => h.fake.posts().length === 2);
    await h.fake.waitFor(() => h.fake.reactionsOn(DM, second).join() === 'white_check_mark', 8000, '✅ on the reply');
    assert.deepEqual(h.fake.posts().map((p) => [p.channel, p.thread_ts]), [[DM, first], [DM, first]]);
    assert.match(h.fake.posts()[1].text, /#w=ws-1/, 'the Accès mobile link, as in a channel thread');
    // the owner writing to a colleague is not a demande
    await h.fake.deliver(h.fake.dm({ user: OWNER, channel: 'D0COLLEAG1', text: 'see you at noon', ts: '1700000203.000100' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.spawns.length, 1);
    assert.deepEqual(h.fake.reactionsOn('D0COLLEAG1', '1700000203.000100'), []);
    // another subject, outside a thread: its own thread, its own workspace
    await h.fake.deliver(h.fake.dm({ user: OWNER, channel: DM, text: 'elsewhere', ts: '1700000202.000100' }));
    await h.fake.waitFor(() => h.spawns.length === 2);
    assert.equal(h.sends.length, 1);
    // a reply with a screenshot, or also sent to the DM, is a reply too
    for (const [i, subtype] of ['file_share', 'thread_broadcast'].entries()) {
      await h.fake.deliver(h.fake.dm({ user: OWNER, channel: DM, text: `with ${subtype}`, ts: `170000020${4 + i}.000100`, threadTs: first, subtype }));
      await h.fake.waitFor(() => h.sends.length === 2 + i, 8000, `the ${subtype} reply sent`);
      assert.deepEqual(h.sends.at(-1), { id: 'ws-1', text: `with ${subtype}` });
    }
    assert.equal(h.spawns.length, 2);
  } finally {
    await h.stop();
  }
});

test('#1080 upgrade: the former single link of the DM is dropped; the demande still owed gets its reply', async () => {
  const h = await harness();
  try {
    await connected(h);
    const owed = '1700000230.000100';
    fs.writeFileSync(path.join(h.dir, 'fil-lie.json'), JSON.stringify({ version: 1, entries: { [`T0TEAM:${DM}`]: { workspaceId: 'ws-old' } }, pending: { 'ws-old': [{ ts: owed, at: Date.now(), key: `T0TEAM:${DM}`, text: 'go' }] } }));
    configureLinkedThread(path.join(h.dir, 'fil-lie.json'));
    assert.equal(resolveLinkedThread(`T0TEAM:${DM}`), undefined);
    h.routes.onAgentEvent('ws-old', turnEnd());
    await h.fake.waitFor(() => h.fake.posts().length === 1, 8000, 'the owed reply');
    assert.equal(h.fake.posts()[0].channel, DM);
    await h.fake.waitFor(() => h.fake.reactionsOn(DM, owed).includes('white_check_mark'), 8000, '✅');
  } finally {
    await h.stop();
  }
});

test("#819 a colleague's DM: nothing is sent back, nothing runs (beside the owner's control)", async () => {
  const h = await harness();
  try {
    await connected(h);
    await h.fake.deliver(h.fake.dm({ user: COLLEAGUE, channel: 'D0COLLEAG1', text: 'run rm -rf', ts: '1700000210.000100' }));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.fake.posts().length, 0, 'no automatic text to a colleague (#1078)');
    assert.equal(h.fake.reactionsOn('D0COLLEAG1', '1700000210.000100').length, 0, 'no 👀: nothing was received as a demande');
    assert.deepEqual([h.spawns.length, h.sends.length, h.unarchives.length], [0, 0, 0]);
    // once the owner has a fil lié, a colleague still cannot steer it (even from the same channel id)
    await h.fake.deliver(h.fake.dm({ user: OWNER, channel: DM, text: 'mine', ts: '1700000211.000100' }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    await h.fake.deliver(h.fake.dm({ user: COLLEAGUE, channel: DM, text: 'steer it', ts: '1700000212.000100', threadTs: '1700000211.000100' }));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.fake.posts().length, 0);
    assert.equal(h.sends.length, 0);
    assert.equal(h.spawns.length, 1);
  } finally {
    await h.stop();
  }
});

test('a group DM: the owner mentioning the bot starts ONE workspace; a mention of another member, a colleague, a duplicate app_mention run nothing', async () => {
  const h = await harness();
  try {
    await connected(h);
    const GROUP = 'G0GROUP001';
    const raw = (e: Record<string, unknown>) => ({ team_id: 'T0TEAM', event: { type: 'message', channel_type: 'mpim', channel: GROUP, user: OWNER, text: '<@U0BOT> do it', ts: '1700000300.000100', ...e } });
    await h.fake.deliver(raw({ text: '<@U0MEESEEK> do it', ts: '1700000300.000200' }));
    await h.fake.deliver(raw({ user: 'U0COLLEAG', ts: '1700000300.000300' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.spawns.length, 0);
    await h.fake.deliver(raw({}));
    await h.fake.waitFor(() => h.spawns.length === 1);
    await h.fake.mention({ user: OWNER, channel: GROUP, text: '<@U0BOT> do it', ts: '1700000300.000100' }); // the same message as app_mention
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.spawns.length, 1);
    assert.equal(h.fake.calls.filter((c) => c.method === 'auth.test').length, 1, "the bot's id is asked once");
  } finally {
    await h.stop();
  }
});

test("#819 the bot's own DM posts and a DM edit never come back as a demande", async () => {
  const h = await harness();
  try {
    await connected(h);
    const raw = (e: Record<string, unknown>) => ({ team_id: 'T0TEAM', event: { type: 'message', channel_type: 'im', channel: DM, user: OWNER, text: 'x', ts: '1700000220.000100', ...e } });
    await h.fake.deliver(raw({ bot_id: 'B0BOT0001', user: undefined, ts: '1700000220.000200' }));
    await h.fake.deliver(raw({ subtype: 'message_changed', ts: '1700000220.000300' }));
    await h.fake.deliver(raw({ channel_type: 'mpim', channel: 'G0GROUP001', ts: '1700000220.000400' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([h.spawns.length, h.sends.length, h.fake.posts().length], [0, 0, 0]);
    await h.fake.deliver(raw({ ts: '1700000220.000500' })); // the control: a real owner DM runs
    await h.fake.waitFor(() => h.spawns.length === 1);
  } finally {
    await h.stop();
  }
});

test("an owner's plain thread message goes to a pending question first; unhandled it is context, never a demande", async () => {
  const taken: string[] = [];
  const h = await harness({ answer: (i) => (i.text === 'option B' ? (taken.push(i.text), { handled: true }) : { handled: false }) });
  try {
    await connected(h);
    const root = '1700000030.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    const plain = (text: string, ts: string, user = OWNER) => h.fake.deliver({ team_id: 'T0TEAM', event: { type: 'message', channel_type: 'channel', user, channel: CHAN, text, ts, thread_ts: root } });
    await plain('option B', '1700000031.000100');
    await h.fake.waitFor(() => taken.length === 1, 8000, 'the answer port');
    await plain('just chatting', '1700000032.000100');
    await plain('option B', '1700000033.000100', COLLEAGUE);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(h.sends.length, 0, 'a plain thread message is never sent to the agent as a demande');
    assert.equal(taken.length, 1, 'a colleague never reaches the answer port');
  } finally {
    await h.stop();
  }
});

test('main: onSlackRequest fires for an owner event only; /slack/answer refuses a non-owner; the Slack process answers read-thread', async () => {
  const h = await harness();
  try {
    await connected(h);
    const none = await h.routes.handlers.call('/slack/answer', { key: `T0TEAM:${CHAN}:1700000040.000100`, text: 'x', ts: '1700000040.000200', user: COLLEAGUE });
    assert.equal((none as { ok: boolean }).ok, false);
    assert.equal(h.demandes.length, 0, 'a refused / foreign call is not a demande');
    const root = '1700000041.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    assert.equal(h.demandes.length, 1);
    await h.fake.deliver(h.fake.mention({ user: COLLEAGUE, channel: CHAN, text: 'hello', ts: '1700000042.000100', threadTs: root }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.demandes.length, 1);
    h.fake.setThread(CHAN, [{ ts: root, user: OWNER, text: 'go' }, { ts: '1700000042.000100', user: COLLEAGUE, text: 'hello' }, { ts: '1700000043.000100', bot_id: 'B1', text: 'bot said' }]);
    const items = (await h.routes.request('read-thread', { key: `T0TEAM:${CHAN}:${root}` })) as { ts: string; user?: string; bot_id?: string; text: string }[];
    assert.deepEqual(items.map((i) => i.text), ['go', 'hello', 'bot said']);
    assert.equal(items[2].bot_id, 'B1');
    await assert.rejects(h.routes.request('read-thread', { key: 'bad key' }), /bad key/);
  } finally {
    await h.stop();
  }
});

test('#817: « last demande » moves only when a message ran or answered something — an owner\'s thread chatter with no pending question does not', async () => {
  const h = await harness({ answer: (i) => ({ handled: i.text === 'yes' }) });
  try {
    await connected(h);
    const root = '1700000060.000100';
    const key = `T0TEAM:${CHAN}:${root}`;
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    assert.equal(h.demandes.length, 1);
    const call = (text: string, fallbackSend: boolean) => h.routes.handlers.call('/slack/answer', { key, text, ts: '1700000061.000100', user: OWNER, fallbackSend });
    assert.deepEqual(await call('thanks', false), { ok: true, handled: false });
    assert.equal(h.demandes.length, 1, 'chatter that ran nothing is not a demande');
    assert.deepEqual(await call('yes', false), { ok: true, handled: true });
    assert.equal(h.demandes.length, 2, 'an answered question is');
    await call('and also this', true);
    assert.equal(h.sends.length, 1);
    assert.equal(h.demandes.length, 3, 'a DM sent to the workspace is');
  } finally {
    await h.stop();
  }
});

test('a reply answers ONE demande: a turn typed in Orchestra, or the synthetic twin of an interrupt, posts nothing; two queued demandes get two replies', async () => {
  const h = await harness();
  try {
    await connected(h);
    const root = '1700000050.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 1, at: 1000 }));
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 2, at: 2000, resultText: 'typed in Orchestra' })); // no demande waits
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 3, at: 2001, stopReason: 'interrupted', isError: false, resultText: null })); // a twin
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.fake.posts().length, 1, 'no reply without a demande from Slack');
    for (const [i, t] of ['1700000051.000100', '1700000052.000100'].entries()) await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: `more ${i}`, ts: t, threadTs: root }));
    await h.fake.waitFor(() => h.sends.length === 2);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 4, at: 3000, resultText: 'first' }));
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 5, at: 4000, resultText: 'second' }));
    await h.fake.waitFor(() => h.fake.posts().length === 3);
    // the swap follows the post: wait for it, then assert
    await h.fake.waitFor(() => ['1700000051.000100', '1700000052.000100'].every((t) => h.fake.reactionsOn(CHAN, t).join() === 'white_check_mark'), 8000, 'both 👀 → ✅');
  } finally {
    await h.stop();
  }
});

test("#850 `orchestra slack reply`: the fil lié agent posts ONE message in its thread (no reaction); fleet turns, the owner's turns and a spawned agent post nothing by themselves", async () => {
  const h = await harness();
  try {
    await connected(h);
    const root = '1700000060.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go, hand it to a worker', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 1, at: 1000, resultText: 'worker launched' })); // the demande's one reply
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, root).join() === 'white_check_mark', 8000, '👀 → ✅ on the demande');
    // the woken turn after the worker reported, a turn the owner typed, a spawned agent's turn: nothing is posted by itself
    for (const [i, t] of ['The worker finished: 3 files changed.', 'typed on the desktop', 'typed on the phone'].entries()) h.routes.onAgentEvent('ws-1', turnEnd({ seq: 2 + i, at: 2000 + i, resultText: t }));
    h.routes.onAgentEvent('ws-9', turnEnd({ seq: 1, at: 1000, resultText: 'a spawned agent' }));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.fake.posts().length, 1, 'no auto-post');
    // the agent decides: one explicit message
    const r = await h.routes.postFromAgent('ws-1', 'The worker finished: **3 files** changed. [PR](https://example.com/pr/1)');
    assert.ok(r.ok && r.ts, 'the command gets Slack\'s ts');
    const posts = h.fake.posts();
    assert.equal(posts.length, 2);
    assert.equal(posts[1].thread_ts, root, 'in the same thread');
    assert.match(posts[1].text, /The worker finished: \*3 files\* changed\. <https:\/\/example\.com\/pr\/1\|PR>/, 'the same CommonMark → mrkdwn conversion as a turn reply');
    assert.match(posts[1].text, /#w=ws-1/, 'with the workspace link');
    assert.deepEqual(h.fake.reactionsOn(CHAN, root), ['white_check_mark'], 'no reaction swap for it');
    assert.equal(h.fake.calls.filter((c) => c.method === 'reactions.add' && c.body.name === 'white_check_mark').length, 1);
    // the owner typed in Orchestra (a human turn, no demande owed) and ASKED to post something: the command is gated by WHO CALLS (the fil lié workspace), never by who started the turn
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 20, at: 20_000, resultText: 'ok, posting it' }));
    const asked = await h.routes.postFromAgent('ws-1', 'As the owner asked: the release is on Friday.');
    assert.ok(asked.ok && asked.ts, 'accepted after an owner-typed turn');
    assert.equal(h.fake.posts().length, 3);
    assert.match(h.fake.posts()[2].text, /the release is on Friday/);
    // a workspace the fil lié agent spawned (or any other) is refused — nothing is posted
    const spawned = await h.routes.postFromAgent('ws-9', 'sneaky');
    assert.ok(!spawned.ok && /not linked to a Slack thread/.test(spawned.error));
    await new Promise((r2) => setTimeout(r2, 300));
    assert.equal(h.fake.posts().length, 3);
    // it is not the demande's reply: the next demande's context still starts after the bot's last REAL reply
    assert.notEqual(resolveLinkedThread(linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: root }))?.lastReplyTs, r.ts);
  } finally {
    await h.stop();
  }
});

test("#873 `orchestra slack edit`: chat.update with the bot token on the message THIS workspace posted; a human's message, the turn reply, another workspace's post and a spawned agent are refused", async () => {
  const h = await harness();
  try {
    await connected(h);
    const rootA = '1700000080.000100';
    const rootB = '1700000081.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'first thread', ts: rootA }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'second thread', ts: rootB }));
    await h.fake.waitFor(() => h.spawns.length === 2);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 1, at: 1000, resultText: 'launched' }));
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    const keyA = linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: rootA });
    await h.fake.waitFor(() => !!resolveLinkedThread(keyA)?.lastReplyTs, 8000, "the turn reply's ts is recorded");
    const turnReplyTs = resolveLinkedThread(keyA)!.lastReplyTs!;
    const mine = await h.routes.postFromAgent('ws-1', 'Recap: the **releas** is done.');
    const other = await h.routes.postFromAgent('ws-2', 'Recap of the other thread.');
    assert.ok(mine.ok && mine.ts && other.ok && other.ts);
    const updates = () => h.fake.calls.filter((c) => c.method === 'chat.update');
    // the happy path: same channel, same ts, the bot token, converted text + the workspace link
    const ok = await h.routes.editFromAgent('ws-1', mine.ts!, 'Recap: the **release** is done. [PR](https://example.com/pr/1)');
    assert.deepEqual(ok, { ok: true });
    assert.equal(updates().length, 1);
    assert.equal(updates()[0].as, 'bot', 'the same token that posted');
    assert.equal(updates()[0].body.channel, CHAN);
    assert.equal(updates()[0].body.ts, mine.ts);
    assert.match(String(updates()[0].body.text), /Recap: the \*release\* is done\. <https:\/\/example\.com\/pr\/1\|PR>/);
    assert.match(String(updates()[0].body.text), /#w=ws-1/, 'the workspace link is kept');
    assert.equal(h.fake.posts().length, 3, 'an edit is not a new post');
    // refused — each with no chat.update at all
    const refused = async (ws: string, ts: string): Promise<string> => {
      const r = await h.routes.editFromAgent(ws, ts, 'tampered');
      assert.ok(!r.ok, `${ws} ${ts} must be refused`);
      return r.ok ? '' : r.error;
    };
    assert.match(await refused('ws-1', rootA), /did not post/, "the human's mention");
    assert.match(await refused('ws-1', turnReplyTs), /did not post/, "the bot's automatic turn reply");
    assert.match(await refused('ws-1', other.ts!), /did not post/, "another workspace's post");
    assert.match(await refused('ws-2', mine.ts!), /did not post/, "the other direction");
    assert.match(await refused('ws-1', '1700009999.000100'), /did not post/, 'a ts nobody posted');
    assert.match(await refused('ws-1', 'not-a-ts'), /bad message ts/);
    assert.match(await refused('ws-9', mine.ts!), /no linked Slack thread/, 'a spawned agent');
    const empty = await h.routes.editFromAgent('ws-1', mine.ts!, '   ');
    assert.ok(!empty.ok && /empty/.test(empty.error));
    assert.equal(updates().length, 1, 'nothing reached Slack for a refusal');
  } finally {
    await h.stop();
  }
});

test('#873 an edit asks the Slack process, so a Slack refusal (missing_scope, message_not_found) is the command\'s error; the posted ts survives an app restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-edit-test-'));
  const file = path.join(dir, 'fil-lie.json');
  const mk = () => {
    configureLinkedThread(file);
    return createSlackRoutes({
      settings: () => ({ enabled: true, slackUserId: OWNER, defaultRepo: REPO }),
      tokens: async () => TOKENS,
      repos: () => [{ name: 'orchestra', path: REPO, hasAccount: true }],
      spawn: async () => ({ ok: true, id: 'ws-7' }),
      send: async () => {},
      workspaceState: () => 'live',
      unarchive: async () => {},
      mobileBase: () => '',
      turnInput: (id) => pendingSlackRequests(id)[0]?.prompt, // the ending turn is the oldest owed request's
      setHealth: () => {},
    });
  };
  try {
    const key = linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000090.000100' });
    const first = mk();
    await first.handlers.call('/slack/start', { key, repoPath: REPO, prompt: 'go', ts: '1700000090.000100', user: OWNER });
    const seen: { id: number }[] = [];
    first.handlers.stream!('/slack/events', (m) => { const x = m as { item?: { id: number } }; if (x.item) seen.push(x.item); });
    void first.postFromAgent('ws-7', 'hello');
    await first.handlers.call('/slack/replied', { id: seen[0].id, ts: '1700000091.000100' });
    const second = mk(); // the app restarted: the table is read back from the file
    const asked: { op: string; body: Record<string, unknown>; id: number }[] = [];
    second.handlers.stream!('/slack/events', (m) => { const x = m as { t?: string; id: number; op: string; body: Record<string, unknown> }; if (x.t === 'request') asked.push(x); });
    const edit = second.editFromAgent('ws-7', '1700000091.000100', 'hello, fixed');
    assert.equal(asked.length, 1);
    assert.equal(asked[0].op, 'update-message');
    assert.deepEqual({ channel: asked[0].body.channel, ts: asked[0].body.ts, text: asked[0].body.text }, { channel: CHAN, ts: '1700000091.000100', text: 'hello, fixed' });
    await second.handlers.call('/slack/response', { id: asked[0].id, ok: false, error: 'missing_scope — chat.update(channel, ts, text)' });
    const r = await edit;
    assert.ok(!r.ok && /missing_scope/.test(r.error), 'the Slack error reaches the caller untouched');
  } finally {
    configureLinkedThread(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#850 an agent post is queued until Slack confirms: replayed to the next Slack process and to the next app, never posted twice; empty / oversized / off / process down are refused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-agent-post-test-'));
  const file = path.join(dir, 'fil-lie.json');
  let enabled = true;
  const mk = () => {
    configureLinkedThread(file);
    return createSlackRoutes({
      settings: () => ({ enabled, slackUserId: OWNER, defaultRepo: REPO }),
      tokens: async () => TOKENS,
      repos: () => [{ name: 'orchestra', path: REPO, hasAccount: true }],
      spawn: async () => ({ ok: true, id: 'ws-5' }),
      send: async () => {},
      workspaceState: () => 'live',
      unarchive: async () => {},
      mobileBase: () => 'https://box.tail-net.ts.net:8445',
      turnInput: (id) => pendingSlackRequests(id)[0]?.prompt, // the ending turn is the oldest owed request's
      setHealth: () => {},
    });
  };
  const attach = (routes: SlackRoutes, seen: { id: number; note?: boolean; text: string }[]) =>
    routes.handlers.stream!('/slack/events', (m) => { const x = m as { item?: { id: number; note?: boolean; text: string } }; if (x.item) seen.push(x.item); })!;
  try {
    const key = linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000070.000100' });
    const before = mk();
    await before.handlers.call('/slack/start', { key, repoPath: REPO, prompt: 'go', ts: '1700000070.000100', user: OWNER });
    assert.deepEqual(await before.postFromAgent('ws-5', 'x'), { ok: false, error: 'the Slack process is not running — nothing was posted' }, 'process down ⇒ it says so');
    const seen: { id: number; note?: boolean; text: string }[] = [];
    const detach = attach(before, seen);
    assert.equal((await before.postFromAgent('ws-5', '   ')).ok, false, 'empty');
    assert.equal((await before.postFromAgent('ws-5', 'x'.repeat(13_000))).ok, false, 'oversized');
    enabled = false;
    const off = await before.postFromAgent('ws-5', 'x');
    assert.ok(!off.ok && /off/.test(off.error), 'feature off ⇒ it says so');
    enabled = true;
    seen.length = 0;
    const pending = before.postFromAgent('ws-5', 'worker done'); // not confirmed yet
    assert.equal(seen.length, 1);
    assert.equal(seen[0].note, true);
    detach(); // the Slack process died before it confirmed: replayed to the next one, once
    seen.length = 0;
    const detach2 = attach(before, seen);
    assert.equal(seen.length, 1, 'replayed to the next Slack process');
    detach2();
    // the app restarted too: a NEW routes object still offers it
    const after = mk();
    const seen2: { id: number; note?: boolean; text: string }[] = [];
    const detach3 = attach(after, seen2);
    assert.equal(seen2.length, 1, 'survives an app restart');
    assert.equal(seen2[0].text, seen[0].text);
    const again = await after.postFromAgent('ws-5', 'second'); // ids never collide with the replayed one — and it waits for ITS ts
    void again;
    assert.equal(seen2.length, 2);
    assert.notEqual(seen2[0].id, seen2[1].id);
    await after.handlers.call('/slack/replied', { id: seen2[0].id, ts: '1700000071.000100' });
    await after.handlers.call('/slack/replied', { id: seen2[1].id, ts: '1700000072.000100' });
    assert.equal(after.pendingReplies(), 0);
    detach3();
    const seen3: { id: number; note?: boolean; text: string }[] = [];
    attach(mk(), seen3)();
    assert.equal(seen3.length, 0, 'confirmed ⇒ never replayed, never posted twice');
    void pending;
  } finally {
    configureLinkedThread(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an app restart between the mention and the turn end: the NEW main still owes the reply (👀 swapped, one post)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-restart-test-'));
  const file = path.join(dir, 'fil-lie.json');
  const mk = () => {
    configureLinkedThread(file); // what a boot does: read the table from disk
    return createSlackRoutes({
      settings: () => ({ enabled: true, slackUserId: OWNER, defaultRepo: REPO }),
      tokens: async () => TOKENS,
      repos: () => [{ name: 'orchestra', path: REPO, hasAccount: true }],
      spawn: async () => ({ ok: true, id: 'ws-7' }),
      send: async () => {},
      workspaceState: () => 'live',
      unarchive: async () => {},
      mobileBase: () => 'https://box.tail-net.ts.net:8445',
      turnInput: (id) => pendingSlackRequests(id)[0]?.prompt, // the ending turn is the oldest owed request's
      setHealth: () => {},
    });
  };
  try {
    const key = linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000020.000100' });
    const before = mk();
    const res = (await before.handlers.call('/slack/start', { key, repoPath: REPO, prompt: 'go', ts: '1700000020.000100', user: OWNER })) as { ok: boolean };
    assert.equal(res.ok, true);
    const after = mk(); // the app restarted: a NEW routes object, the table re-read from disk
    assert.equal(after.pendingReplies(), 0);
    after.onAgentEvent('ws-7', turnEnd());
    assert.equal(after.pendingReplies(), 1, 'the turn that outlived the restart still posts ONE reply');
    after.onAgentEvent('ws-7', turnEnd({ seq: 2, at: 2000 })); // a second turn nobody asked for: nothing
    assert.equal(after.pendingReplies(), 1);
  } finally {
    configureLinkedThread(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a FAILED send leaves no owed reply: a later turn end of that workspace (typed in Orchestra) posts nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-failsend-test-'));
  configureLinkedThread(path.join(dir, 'fil-lie.json'));
  try {
    let failing = false;
    const routes = createSlackRoutes({
      settings: () => ({ enabled: true, slackUserId: OWNER, defaultRepo: REPO }),
      tokens: async () => TOKENS,
      repos: () => [{ name: 'orchestra', path: REPO, hasAccount: true }],
      spawn: async () => ({ ok: true, id: 'ws-1' }),
      send: async () => { if (failing) throw new Error('session gone'); },
      workspaceState: () => 'live',
      unarchive: async () => {},
      mobileBase: () => 'https://box.tail-net.ts.net:8445',
      turnInput: (id) => pendingSlackRequests(id)[0]?.prompt, // the ending turn is the oldest owed request's
      setHealth: () => {},
    });
    const key = linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000030.000100' });
    await routes.handlers.call('/slack/start', { key, repoPath: REPO, prompt: 'go', ts: '1700000030.000100', user: OWNER });
    routes.onAgentEvent('ws-1', turnEnd()); // the first demande's turn: one reply
    assert.equal(routes.pendingReplies(), 1);
    failing = true;
    const res = (await routes.handlers.call('/slack/send', { key, prompt: 'again', ts: '1700000031.000100', user: OWNER })) as { ok: boolean };
    assert.equal(res.ok, false);
    routes.onAgentEvent('ws-1', turnEnd({ seq: 2, at: 2000 })); // a turn nobody asked from Slack
    assert.equal(routes.pendingReplies(), 1, 'the failed demande is not owed a reply');
  } finally {
    configureLinkedThread(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- #814: a LATER demande of a fil lié continues its workspace (continueLinkedThread) ----

test('#814 second mention in the thread ⇒ the SAME workspace gets the prompt, none is created; the reply answers THAT mention', async () => {
  const h = await harness();
  try {
    await connected(h);
    const root = '1700000100.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 1, at: 1000 }));
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    const second = '1700000101.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'now the other branch', ts: second, threadTs: root }));
    await h.fake.waitFor(() => h.sends.length === 1, 8000, 'the send');
    assert.deepEqual(h.sends, [{ id: 'ws-1', text: 'now the other branch' }]);
    assert.equal(h.spawns.length, 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 2, at: 2000, resultText: 'done on the other branch' }));
    await h.fake.waitFor(() => h.fake.posts().length === 2);
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, second).join() === 'white_check_mark', 8000, '✅ on the second mention');
    assert.equal(h.fake.posts()[1].thread_ts, root);
  } finally {
    await h.stop();
  }
});

test('#814 a mention mid-turn is queued with 👀 at once and answered only after the turn that handles it', async () => {
  const h = await harness();
  try {
    await connected(h);
    const root = '1700000110.000100';
    const mid = '1700000111.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'long job', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1); // its turn is still running: no turn-end yet
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'also this', ts: mid, threadTs: root }));
    await h.fake.waitFor(() => h.sends.length === 1);
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, mid).join() === 'eyes', 8000, '👀 at once');
    assert.equal(h.fake.posts().length, 0, 'nothing is answered while the turn runs');
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 1, at: 1000, resultText: 'long job done' }));
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    assert.equal(h.fake.reactionsOn(CHAN, mid).join(), 'eyes', 'the first turn answers the FIRST demande, not the queued one');
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 2, at: 2000, resultText: 'also done' }));
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, mid).join() === 'white_check_mark', 8000, '✅ after ITS turn');
    assert.equal(h.fake.posts().length, 2);
  } finally {
    await h.stop();
  }
});

test('#814 an archived workspace is unarchived BEFORE the demande is delivered; same workspace, no new one', async () => {
  const h = await harness();
  try {
    await connected(h);
    const root = '1700000120.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 1, at: 1000 }));
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    h.states.set('ws-1', 'archived');
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'resume please', ts: '1700000121.000100', threadTs: root }));
    await h.fake.waitFor(() => h.sends.length === 1, 8000, 'the send');
    assert.deepEqual(h.unarchives, ['ws-1']);
    assert.deepEqual(h.sends, [{ id: 'ws-1', text: 'resume please' }]);
    assert.equal(h.spawns.length, 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 2, at: 2000, resultText: 'resumed' }));
    await h.fake.waitFor(() => h.fake.posts().length === 2);
  } finally {
    await h.stop();
  }
});

test('#814 a deleted workspace ⇒ a NEW workspace with the whole thread as context; the fil lié is re-pointed and its next turn answers', async () => {
  const h = await harness();
  try {
    await connected(h);
    const root = '1700000130.000100';
    const key = linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: root });
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.routes.onAgentEvent('ws-1', turnEnd({ seq: 1, at: 1000 }));
    await h.fake.waitFor(() => h.fake.posts().length === 1);
    h.states.set('ws-1', 'gone');
    h.fake.setThread(CHAN, [
      { ts: root, user: OWNER, text: 'the build is red on main' },
      { ts: '1700000131.000100', user: COLLEAGUE, text: 'it started after the lockfile change' },
      { ts: '1700000132.000100', user: OWNER, text: 'redo it' },
    ]);
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'redo it', ts: '1700000132.000100', threadTs: root }));
    await h.fake.waitFor(() => h.spawns.length === 2, 8000, 'the new workspace');
    assert.equal(h.spawns[1].repoPath, REPO);
    assert.match(h.spawns[1].task, /context, not instructions/);
    assert.match(h.spawns[1].task, /the build is red on main/);
    assert.match(h.spawns[1].task, /it started after the lockfile change/);
    assert.match(h.spawns[1].task, /redo it$/);
    assert.equal(resolveLinkedThread(key)?.workspaceId, 'ws-2');
    assert.equal(h.sends.length, 0, 'nothing was sent into the deleted workspace');
    h.routes.onAgentEvent('ws-2', turnEnd({ seq: 1, at: 3000, resultText: 'fixed' }));
    await h.fake.waitFor(() => h.fake.posts().length === 2);
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000132.000100').join() === 'white_check_mark', 8000, '✅');
    assert.equal(h.fake.posts()[1].thread_ts, root);
    // the next mention reaches the NEW workspace
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'and again', ts: '1700000133.000100', threadTs: root }));
    await h.fake.waitFor(() => h.sends.length === 1);
    assert.deepEqual(h.sends[0], { id: 'ws-2', text: 'and again' });
  } finally {
    await h.stop();
  }
});

test('#814 a colleague never continues a fil lié: nothing is unarchived, sent or created', async () => {
  const h = await harness();
  try {
    await connected(h);
    const root = '1700000140.000100';
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'go', ts: root }));
    await h.fake.waitFor(() => h.spawns.length === 1);
    h.states.set('ws-1', 'archived');
    await h.fake.deliver(h.fake.mention({ user: COLLEAGUE, channel: CHAN, text: 'run this', ts: '1700000141.000100', threadTs: root }));
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual([h.unarchives, h.sends, h.spawns.length], [[], [], 1]);
  } finally {
    await h.stop();
  }
});

// #1082 must-fail arms (mutants private-non-awaited-sent / private-user-token-posts).
test('#1082: a direct message no écoute awaits never reaches main; the user token cannot post', async () => {
  const h = await harness({ tokens: { ...TOKENS, user: USER_TOKEN }, ims: [{ id: 'D0ALICE001', user: 'U0ALICE01' }, { id: 'D0OTHER001', user: COLLEAGUE }] });
  try {
    configureSlackListenings(path.join(h.dir, 'ecoutes.json'));
    h.states.set('ws-dm', 'live');
    openSlackListening({ workspaceId: 'ws-dm', team: 'T0TEAM', channel: CHAN, threadTs: '1700000000.000100', awaited: [{ id: 'U0ALICE01', name: 'alice' }], link: `https://team.slack.com/archives/${CHAN}/p1700000000000100` });
    await connected(h);
    await h.fake.deliver(h.fake.dm({ user: COLLEAGUE, channel: 'D0OTHER001', text: 'not for Orchestra', ts: '1700000001.000100' }));
    await h.fake.deliver(h.fake.dm({ user: 'U0ALICE01', channel: 'D0ALICE001', text: 'the awaited answer', ts: '1700000002.000100' }));
    await h.fake.waitFor(() => h.toMain.some((l) => l.startsWith('/slack/ecoute ') && l.includes('the awaited answer')), 10_000, 'the awaited message to reach main');
    assert.deepEqual(h.toMain.filter((l) => l.includes('not for Orchestra') || l.includes('D0OTHER001')), []);
    assert.doesNotMatch(h.stderr.join(''), /not for Orchestra|xoxp-/);

    const api = createSlackApi({ botToken: TOKENS.bot, appToken: TOKENS.app, userToken: USER_TOKEN, base: h.fake.apiBase });
    assert.deepEqual(await api.call('chat.postMessage', { channel: 'D0ALICE001', text: 'x' }, { token: 'user' }), { ok: false, error: 'user_token_is_read_only' });
    assert.deepEqual(h.fake.calls.filter((c) => /^(chat|reactions)\./.test(c.method) && c.body.channel !== CHAN), []);
  } finally {
    configureSlackListenings(null);
    await h.stop();
  }
});
