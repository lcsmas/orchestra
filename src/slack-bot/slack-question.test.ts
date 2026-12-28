// #818 — an agent's question of a fil lié, from SLACK's side: the REAL Slack process against the FAKE Slack, main's REAL routes + fil lié
// file + question bridge (wired as slack-host.ts wires it), a fake spawn and a fake session that keeps `sdkAnswerAskUserQuestion`'s
// first-answer-wins rule. Assertions: what Slack sees (the question once, notes, the normal reply) and what the agent receives.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { serveRpc } from '../shared/acces-mobile-rpc.ts';
import { createSlackRoutes, type SlackRoutes } from '../main/slack-routes.ts';
import { configureLinkedThread, linkedThreadKey, linkedThreadKeyOfWorkspace, resolveLinkedThread, pendingSlackRequests } from '../main/slack-linked-thread.ts';
import { createSlackQuestionBridge, type SlackQuestionBridge } from '../main/slack-question.ts';
import { startFakeSlack, type FakeSlack } from './fake-slack.ts';
import type { AgentEvent } from '../shared/types.ts';
import type { SlackBotSettings } from '../shared/slack-bot.ts';

const OWNER = 'U0OWNER01';
const COLLEAGUE = 'U0OTHER002';
const TOKENS = { bot: 'xoxb-1111-secret-bot-token-AAAA', app: 'xapp-1-secret-app-token-BBBB' };
const REPO = '/repos/orchestra';
const CHAN = 'C0CHANNEL1';
const ROOT = '1700000100.000100';
const INPUT = { questions: [{ question: 'Which branch?', options: [{ label: 'main', description: 'the trunk' }, { label: 'dev' }] }] };
const here = path.dirname(new URL(import.meta.url).pathname);

interface H {
  fake: FakeSlack;
  routes: SlackRoutes;
  bridge: SlackQuestionBridge;
  sends: { id: string; text: string }[];
  /** The agent's parked questions: requestId → settle. */
  parked: Map<string, (a: Record<string, string[]>) => void>;
  received: Record<string, string[]>[];
  /** What Orchestra's own UI does: answers the parked question, as `sdkAnswerAskUserQuestion` does. */
  answerInOrchestra: (requestId: string, answers: Record<string, string[]>) => boolean;
  ask: (wsId: string, requestId: string) => void;
  plain: (text: string, ts: string, user?: string) => Promise<void>;
  stop: () => Promise<void>;
  child: ChildProcess;
}

async function harness(): Promise<H> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-question-test-'));
  configureLinkedThread(path.join(dir, 'fil-lie.json'));
  const fake = await startFakeSlack(TOKENS);
  const settings: SlackBotSettings = { enabled: true, slackUserId: OWNER, defaultRepo: REPO };
  const sends: H['sends'] = [];
  const health: string[] = [];
  const parked: H['parked'] = new Map();
  const received: H['received'] = [];
  let routes!: SlackRoutes;
  let bridge!: SlackQuestionBridge;
  const sessionAnswer = (wsId: string, requestId: string, answers: Record<string, string[]>) => {
    const settle = parked.get(requestId);
    if (!settle) return { ok: false as const, error: 'already answered, or no longer pending' };
    parked.delete(requestId);
    received.push(answers);
    settle(answers);
    bridge.onAgentEvent(wsId, { type: 'answerable-resolved', kind: 'permission', requestId, seq: 0 } as unknown as AgentEvent);
    return { ok: true as const };
  };
  bridge = createSlackQuestionBridge({
    linkedThreadKeyOf: linkedThreadKeyOfWorkspace,
    postInThread: async (key, text) => void routes.postNote(key, text),
    ownerAllows: (op) => settings.enabled && op.user === settings.slackUserId,
    answer: sessionAnswer,
    now: Date.now,
  });
  routes = createSlackRoutes({
    settings: () => settings,
    tokens: async () => TOKENS,
    repos: () => [{ name: 'repo', path: REPO, hasAccount: true }], // #816's row shape, met on integration
    spawn: async () => ({ ok: true, id: 'ws-1' }),
    send: async (id, text) => void sends.push({ id, text }),
    workspaceState: () => 'live',
    unarchive: async () => {},
    mobileBase: () => 'https://box.tail-net.ts.net:8445',
    turnInput: (id) => pendingSlackRequests(id)[0]?.prompt, // the ending turn is the oldest owed request's
    apiBase: () => fake.apiBase,
    setHealth: (h) => void health.push(h.state),
    answerFromSlack: (i) => ({ handled: bridge.answerFromSlack(i).handled }),
  });
  const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', path.join(here, 'index.ts')], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const channel = child.stdio[3] as unknown as Parameters<typeof serveRpc>[0];
  (channel as unknown as { on(e: 'error', cb: () => void): void }).on('error', () => {});
  child.stderr!.resume();
  child.stdout!.resume();
  serveRpc(channel, routes.handlers);
  await fake.waitFor(() => fake.connections() === 1 && health.includes('connected'), 15000, 'the Slack process to connect');
  return {
    fake, routes, bridge, sends, parked, received, child,
    answerInOrchestra: (id, answers) => sessionAnswer('ws-1', id, answers).ok,
    ask: (wsId, requestId) => {
      new Promise<Record<string, string[]>>((resolve) => parked.set(requestId, resolve));
      bridge.onAgentEvent(wsId, { type: 'permission-request', requestId, toolUseId: null, name: 'AskUserQuestion', input: INPUT, seq: 1 } as unknown as AgentEvent);
    },
    plain: (text, ts, user = OWNER) => fake.deliver({ team_id: 'T0TEAM', event: { type: 'message', channel_type: 'channel', user, channel: CHAN, text, ts, thread_ts: ROOT } }),
    async stop() {
      child.stdin!.end();
      child.kill('SIGTERM');
      await fake.close();
      configureLinkedThread(null);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const KEY = linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: ROOT });
async function linked(h: H): Promise<void> {
  await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: '<@U0BOT> ask me something', ts: ROOT }));
  await h.fake.waitFor(() => resolveLinkedThread(KEY)?.workspaceId === 'ws-1', 8000, 'the fil lié');
}
const turnEnd = { type: 'turn-end', seq: 2, at: 2000, isError: false, stopReason: 'end_turn', resultText: 'Used dev as asked.', durationMs: 5000 };
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

test('the question is posted ONCE in the thread with its options; the owner answers there; the turn ends with its normal reply', async () => {
  const h = await harness();
  try {
    await linked(h);
    h.ask('ws-1', 'req-1');
    h.bridge.onAgentEvent('ws-1', { type: 'permission-request', requestId: 'req-1', toolUseId: null, name: 'AskUserQuestion', input: INPUT, seq: 1 } as unknown as AgentEvent); // a replay
    await h.fake.waitFor(() => h.fake.posts().length >= 1, 8000, 'the question');
    await settle();
    const q = h.fake.posts();
    assert.equal(q.length, 1);
    assert.equal(q[0].thread_ts, ROOT);
    assert.match(q[0].text, /Which branch\?/);
    assert.match(q[0].text, /1\. \*main\* — the trunk/);
    assert.match(q[0].text, /2\. \*dev\*/);
    assert.equal(resolveLinkedThread(KEY)?.lastReplyTs, undefined, 'a question is not the bot\'s last reply');
    assert.deepEqual(h.fake.reactionsOn(CHAN, ROOT), ['eyes'], 'no reaction is swapped by a question');

    await h.plain('2', '1700000101.000100');
    await h.fake.waitFor(() => h.received.length === 1, 8000, 'the answer');
    assert.deepEqual(h.received[0], { 'Which branch?': ['dev'] });
    assert.equal(h.sends.length, 0, 'the answer is not also sent as a demande');

    h.routes.onAgentEvent('ws-1', turnEnd);
    await h.fake.waitFor(() => h.fake.posts().length === 2, 8000, 'the normal reply');
    assert.match(h.fake.posts()[1].text, /Used dev as asked\./);
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, ROOT).join() === 'white_check_mark', 8000, '✅');
  } finally {
    await h.stop();
  }
});

test("a colleague's answer in the thread resolves nothing", async () => {
  const h = await harness();
  try {
    await linked(h);
    h.ask('ws-1', 'req-1');
    await h.fake.waitFor(() => h.fake.posts().length === 1, 8000, 'the question');
    await h.plain('1', '1700000102.000100', COLLEAGUE);
    await settle(600);
    assert.equal(h.received.length, 0);
    assert.equal(h.parked.size, 1, 'the question is still parked');
    assert.equal(h.sends.length, 0);
    await h.plain('1', '1700000103.000100');
    await h.fake.waitFor(() => h.received.length === 1, 8000, 'the owner can still answer');
  } finally {
    await h.stop();
  }
});

test('answered in Orchestra first: the owner\'s later thread answer is ignored (a note, never applied, never a demande)', async () => {
  const h = await harness();
  try {
    await linked(h);
    h.ask('ws-1', 'req-1');
    await h.fake.waitFor(() => h.fake.posts().length === 1, 8000, 'the question');
    assert.equal(h.answerInOrchestra('req-1', { 'Which branch?': ['main'] }), true);
    await h.plain('2', '1700000104.000100');
    await h.fake.waitFor(() => h.fake.posts().length === 2, 8000, 'the note');
    assert.match(h.fake.posts()[1].text, /déjà reçu une réponse/);
    assert.equal(h.received.length, 1);
    assert.deepEqual(h.received[0], { 'Which branch?': ['main'] });
    assert.equal(h.sends.length, 0);
  } finally {
    await h.stop();
  }
});

test('answered in the thread first: Orchestra\'s later answer is refused', async () => {
  const h = await harness();
  try {
    await linked(h);
    h.ask('ws-1', 'req-1');
    await h.fake.waitFor(() => h.fake.posts().length === 1, 8000, 'the question');
    await h.plain('1', '1700000105.000100');
    await h.fake.waitFor(() => h.received.length === 1, 8000, 'the answer');
    assert.equal(h.answerInOrchestra('req-1', { 'Which branch?': ['dev'] }), false);
    assert.equal(h.received.length, 1);
  } finally {
    await h.stop();
  }
});

test('a question of a workspace that is not a fil lié (an agent it spawned) is never posted', async () => {
  const h = await harness();
  try {
    await linked(h);
    h.ask('ws-child', 'req-c');
    await settle(600);
    assert.equal(h.fake.posts().length, 0);
  } finally {
    await h.stop();
  }
});
