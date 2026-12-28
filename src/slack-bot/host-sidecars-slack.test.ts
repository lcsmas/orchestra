// #844 (B8) criteria 1, 4 and 5 for the Slack bot: a HOST WITH NO WINDOW — the real Slack process (src/slack-bot/index.ts, spawned like slack-host.ts spawns it,
// fd 3 = a socketpair) + main's real routes + fil lié, and a fake Slack — answers a demande; the same step fails once that host is stopped; a host with the
// setting off starts no process. The daemon role itself (#456) is not importable here: this is the host's Slack half with nothing Electron around it.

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
import type { SlackBotHealth, SlackBotSettings } from '../shared/slack-bot.ts';

const OWNER = 'U0OWNER01';
const TOKENS = { bot: 'xoxb-1111-secret-bot-token-AAAA', app: 'xapp-1-secret-app-token-BBBB' };
const REPO = '/repos/orchestra';
const CHAN = 'C0CHANNEL1';
const here = path.dirname(new URL(import.meta.url).pathname);

/** The host with no window: what `startSlackBotHost` does (settings gate → spawn the Slack process → serve its fd-3 routes), minus Electron. */
interface Host {
  fake: FakeSlack;
  routes: SlackRoutes;
  spawns: { repoPath: string; task: string }[];
  health: SlackBotHealth[];
  /** What `slack-host.ts` does at its `reconcile`: setting on + both tokens ⇒ ONE process; anything else ⇒ none. */
  start: () => void;
  /** What `stopSlackBotHost` does (the daemon stopping): the process is ended and the routes answer nobody. */
  stop: () => Promise<void>;
  processes: () => number;
  close: () => Promise<void>;
}

async function windowlessHost(settings: SlackBotSettings): Promise<Host> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-sidecars-slack-'));
  configureLinkedThread(path.join(dir, 'fil-lie.json'));
  const fake = await startFakeSlack(TOKENS);
  const spawns: Host['spawns'] = [];
  const health: SlackBotHealth[] = [];
  let n = 0;
  const routes = createSlackRoutes({
    settings: () => settings,
    tokens: async () => TOKENS,
    repos: () => [{ name: 'orchestra', path: REPO, hasAccount: true }],
    spawn: async (i) => {
      spawns.push(i);
      return { ok: true, id: `ws-${++n}` };
    },
    send: async () => {},
    workspaceState: () => 'live',
    unarchive: async () => {},
    mobileBase: () => 'https://box.tail-net.ts.net:8445',
    turnInput: (id) => pendingSlackRequests(id)[0]?.prompt, // the ending turn is the oldest owed request's
    apiBase: () => fake.apiBase,
    setHealth: (h) => void health.push(h),
    onSlackRequest: () => {},
    info: () => {},
  });
  let child: ChildProcess | null = null;
  let spawned = 0;
  const start = () => {
    if (!settings.enabled || child) return; // the gate of reconcile(): off ⇒ nothing is spawned, nothing connects
    const c = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', path.join(here, 'index.ts')], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    spawned++;
    c.stdout!.on('data', () => {});
    c.stderr!.on('data', () => {});
    const channel = c.stdio[3] as unknown as Parameters<typeof serveRpc>[0];
    (channel as unknown as { on(e: 'error', cb: () => void): void }).on('error', () => {});
    serveRpc(channel, routes.handlers);
    child = c;
  };
  const stop = async () => {
    const c = child;
    child = null;
    if (!c) return;
    const gone = new Promise<void>((r) => c.on('exit', () => r()));
    c.stdin!.end();
    c.kill('SIGTERM');
    await gone;
  };
  return {
    fake, routes, spawns, health, start, stop,
    processes: () => spawned,
    async close() {
      await stop();
      await fake.close();
      configureLinkedThread(null);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const ON: SlackBotSettings = { enabled: true, slackUserId: OWNER, defaultRepo: REPO };
const turnEnd = () => ({ type: 'turn-end', seq: 1, at: 1000, isError: false, stopReason: 'end_turn', resultText: 'Both commands passed.', durationMs: 12_400 });

test('criterion 1: with no app, the host answers a fake-Slack demande — a workspace starts and the reply lands in the thread', async () => {
  const h = await windowlessHost(ON);
  try {
    h.start();
    await h.fake.waitFor(() => h.fake.connections() === 1 && h.health.some((x) => x.state === 'connected'), 15000, 'the Slack process to connect');
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: '<@U0BOT> run the two commands on main', ts: '1700000001.000100' }));
    await h.fake.waitFor(() => h.spawns.length === 1, 8000, 'the workspace');
    assert.deepEqual(h.spawns[0], { repoPath: REPO, task: 'run the two commands on main' });
    h.routes.onAgentEvent('ws-1', turnEnd()); // the host's agent:event tap (slack-host.ts → routes.onAgentEvent) with no window to receive it
    await h.fake.waitFor(() => h.fake.posts().length === 1, 8000, 'the reply');
    const post = h.fake.posts()[0];
    assert.equal(post.thread_ts, '1700000001.000100', 'answered IN the thread');
    assert.match(post.text, /Both commands passed\./);
    assert.equal(resolveLinkedThread(linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: '1700000001.000100' }))?.workspaceId, 'ws-1');
  } finally {
    await h.close();
  }
});

test('criterion 5 must-FAIL: the same demande, with the host stopped, starts nothing and is answered nowhere', async () => {
  const h = await windowlessHost(ON);
  try {
    h.start();
    await h.fake.waitFor(() => h.fake.connections() === 1 && h.health.some((x) => x.state === 'connected'), 15000, 'control: connected while hosted');
    await h.stop();
    await h.fake.waitFor(() => h.fake.connections() === 0, 8000, 'the connection to close with the host');
    await h.fake.deliver(h.fake.mention({ user: OWNER, channel: CHAN, text: 'run it', ts: '1700000009.000100' })).catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(h.spawns.length, 0, 'no workspace without a host');
    assert.equal(h.fake.posts().length, 0, 'no reply without a host');
    assert.deepEqual(h.fake.reactionsOn(CHAN, '1700000009.000100'), [], 'no 👀 without a host');
  } finally {
    await h.close();
  }
});

test('criterion 4: a host whose Slack setting is off starts no process and nothing connects; turning it on then off again leaves none', async () => {
  const off = await windowlessHost({ ...ON, enabled: false });
  try {
    off.start();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(off.processes(), 0, 'no process spawned');
    assert.equal(off.fake.opens(), 0, 'no Socket Mode connection opened');
    assert.deepEqual(off.fake.calls, [], 'no Web API call');
  } finally {
    await off.close();
  }
  const on = await windowlessHost(ON);
  try {
    on.start();
    await on.fake.waitFor(() => on.fake.connections() === 1, 15000, 'connected while on');
    await on.stop(); // the daemon stopping
    await on.fake.waitFor(() => on.fake.connections() === 0, 8000, 'no connection once the host is stopped');
    on.start(); // the daemon starting again: an enabled sidecar restarts
    await on.fake.waitFor(() => on.fake.connections() === 1, 15000, 'reconnected after the restart');
    assert.equal(on.processes(), 2, 'one process per host life, never two at once');
  } finally {
    await on.close();
  }
});
