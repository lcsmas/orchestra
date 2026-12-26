// #1047: what a demande Slack is counted as — the REAL Slack process (spawned like main spawns it) against the fake Slack, main's REAL
// routes, fil lié file and question bridge; only the spawn and the send are faked. Read back from the feature store.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { serveRpc } from '../shared/acces-mobile-rpc.ts';
import { createSlackRoutes } from '../main/slack-routes.ts';
import { configureLinkedThread, linkedThreadKey, linkedThreadKeyOfWorkspace } from '../main/slack-linked-thread.ts';
import { createSlackQuestionBridge } from '../main/slack-question.ts';
import { counted } from '../main/feature-remote-testkit.ts';
import { ASK_USER_QUESTION } from '../shared/ask-user-question.ts';
import { startFakeSlack } from './fake-slack.ts';
import type { SlackBotHealth, SlackBotSettings } from '../shared/slack-bot.ts';
import type { AgentEvent } from '../shared/types.ts';

const OWNER = 'U0OWNER01';
const COLLEAGUE = 'U0OTHER002';
const TOKENS = { bot: 'xoxb-1111-secret-bot-token-AAAA', app: 'xapp-1-secret-app-token-BBBB' };
const CHAN = 'C0CHANNEL1';
const here = path.dirname(new URL(import.meta.url).pathname);
const settle = (ms = 400): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function harness(opts: { settings?: Partial<SlackBotSettings> } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-feature-count-'));
  configureLinkedThread(path.join(home, 'fil-lie.json'));
  const fake = await startFakeSlack(TOKENS);
  const settings: SlackBotSettings = { enabled: true, slackUserId: OWNER, defaultRepo: '/repos/orchestra', ...opts.settings };
  const health: SlackBotHealth[] = [];
  const sends: string[] = [];
  const app = { spawn: (): { ok: boolean; id?: string; error?: string; failed?: true } => ({ ok: true, id: 'ws-1' }), send: (): void => {} };
  let spawns = 0;
  const bridge = createSlackQuestionBridge({
    linkedThreadKeyOf: linkedThreadKeyOfWorkspace,
    postInThread: async () => {},
    ownerAllows: (op) => op.user === OWNER,
    answer: () => ({ ok: true }),
    answerPermission: () => ({ ok: true }),
    now: Date.now,
  });
  const routes = createSlackRoutes({
    settings: () => settings,
    tokens: async () => TOKENS,
    repos: () => [{ name: 'orchestra', path: '/repos/orchestra', hasAccount: true }, { name: 'bare', path: '/repos/bare', hasAccount: false }],
    spawn: async () => {
      spawns++;
      return app.spawn();
    },
    send: async (_id, text) => {
      app.send();
      sends.push(text);
    },
    workspaceState: () => 'live',
    unarchive: async () => {},
    mobileBase: () => '',
    apiBase: () => fake.apiBase,
    setHealth: (h) => void health.push(h),
    answerFromSlack: (i) => bridge.answerFromSlack(i),
    featureHome: () => home,
  });
  const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', path.join(here, 'index.ts')], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  child.stderr!.on('data', () => {});
  child.stdout!.on('data', () => {});
  const channel = child.stdio[3] as unknown as Parameters<typeof serveRpc>[0];
  (channel as unknown as { on(e: 'error', cb: () => void): void }).on('error', () => {});
  serveRpc(channel, routes.handlers);
  await fake.waitFor(() => fake.connections() === 1 && health.some((h) => h.state === 'connected'), 15000, 'the Slack process to connect');
  return {
    home,
    fake,
    routes,
    bridge,
    app,
    sends,
    spawns: () => spawns,
    async mention(ts: string, text: string, over: { user?: string; threadTs?: string } = {}) {
      await fake.deliver(fake.mention({ user: OWNER, channel: CHAN, text, ts, ...over }));
    },
    async stop() {
      child.stdin!.end();
      child.kill('SIGTERM');
      await fake.close();
      configureLinkedThread(null);
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

const DEMANDE = ['emploi Bot Slack human ok', 'emploi Create a workspace human ok'];

test('criterion 2: a demande Slack is one emploi of Bot Slack and one of the feature it uses, source human', { timeout: 40_000 }, async () => {
  const h = await harness();
  try {
    await h.mention('1700000001.000100', 'fix the thing');
    await h.fake.waitFor(() => h.spawns() === 1);
    await settle();
    assert.deepEqual(await counted(h.home), DEMANDE);
    await h.mention('1700000002.000100', 'and then this', { threadTs: '1700000001.000100' });
    await h.fake.waitFor(() => h.sends.length === 1);
    await settle();
    assert.deepEqual(await counted(h.home), [...DEMANDE, 'emploi Bot Slack human ok', 'emploi Send a message human ok'].sort());
  } finally {
    await h.stop();
  }
});

test('criterion 2: an owner’s answer to the agent’s question is an emploi of « answer questions and permissions »', { timeout: 40_000 }, async () => {
  const h = await harness();
  try {
    await h.mention('1700000001.000100', 'fix the thing');
    await h.fake.waitFor(() => h.spawns() === 1);
    await settle();
    h.bridge.onAgentEvent('ws-1', {
      type: 'permission-request',
      name: ASK_USER_QUESTION,
      requestId: 'req-1',
      input: { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }] },
    } as unknown as AgentEvent);
    await h.routes.handlers.call('/slack/answer', { key: linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000001.000100' }), text: '1', ts: '1700000002.000100', user: OWNER, fallbackSend: false });
    assert.deepEqual(await counted(h.home), [...DEMANDE, 'emploi Bot Slack human ok', 'emploi Answer questions and permissions human ok'].sort());
  } finally {
    await h.stop();
  }
});

test('criterion 5 (Slack): an owner’s unreadable answer to the agent’s question is refused', { timeout: 40_000 }, async () => {
  const h = await harness();
  try {
    await h.mention('1700000001.000100', 'fix the thing');
    await h.fake.waitFor(() => h.spawns() === 1);
    await settle();
    h.bridge.onAgentEvent('ws-1', { type: 'permission-request', name: 'Bash', requestId: 'req-2', title: 'run it?', input: {} } as unknown as AgentEvent);
    await h.routes.handlers.call('/slack/answer', { key: linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000001.000100' }), text: 'maybe', ts: '1700000002.000100', user: OWNER, fallbackSend: false });
    assert.deepEqual(await counted(h.home), [...DEMANDE, 'emploi Answer questions and permissions human refused', 'emploi Bot Slack human refused'].sort());
  } finally {
    await h.stop();
  }
});

test('criterion 3 (Slack): the process’s hello, health and settings calls, and a colleague’s mention, add nothing', { timeout: 40_000 }, async () => {
  const h = await harness();
  try {
    // connected = hello and health already went through; the colleague's event reads the settings
    await h.mention('1700000001.000100', 'do it', { user: COLLEAGUE });
    await settle(); // nothing is sent to a colleague (#1078); the control below proves the event path is live
    assert.deepEqual(await counted(h.home), []);
    await h.mention('1700000002.000100', 'control');
    await h.fake.waitFor(() => h.spawns() === 1);
    await settle();
    assert.deepEqual(await counted(h.home), DEMANDE, 'control: the same harness does record an act');
  } finally {
    await h.stop();
  }
});

test('criterion 5 (Slack): a demande whose start fails is failed; a later send that breaks is failed', { timeout: 40_000 }, async () => {
  const h = await harness();
  try {
    h.app.spawn = () => ({ ok: false, error: 'spawn ENOENT', failed: true });
    await h.mention('1700000001.000100', 'fix the thing');
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000001.000100').join() === 'x', 8000, '❌');
    assert.deepEqual(await counted(h.home), ['emploi Bot Slack human failed', 'emploi Create a workspace human failed']);
    h.app.spawn = () => ({ ok: true, id: 'ws-1' });
    await h.mention('1700000002.000100', 'again');
    await h.fake.waitFor(() => h.spawns() === 2);
    await settle();
    h.app.send = () => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    };
    await h.mention('1700000003.000100', 'more', { threadTs: '1700000002.000100' });
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000003.000100').join() === 'x', 8000, '❌');
    assert.deepEqual((await counted(h.home)).filter((l) => l.includes('Send a message')), ['emploi Send a message human failed']);
  } finally {
    await h.stop();
  }
});

test('criterion 5 (Slack): a demande refused before any start (repo with no Compte) is refused', { timeout: 40_000 }, async () => {
  const h = await harness({ settings: { defaultRepo: '/repos/bare' } });
  try {
    await h.mention('1700000001.000100', 'fix the thing');
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000001.000100').join() === 'x', 8000, '❌');
    await settle();
    assert.equal(h.spawns(), 0);
    assert.deepEqual(await counted(h.home), ['emploi Bot Slack human refused', 'emploi Create a workspace human refused']);
  } finally {
    await h.stop();
  }
});
