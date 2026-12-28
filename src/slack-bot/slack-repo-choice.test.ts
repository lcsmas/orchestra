// Bot slack (#816) — the repo of a demande, from SLACK's side: the REAL Slack process against the fake Slack, main's REAL routes + guards
// + fil lié file, a fake spawn. Each refusal sits beside a passing control; what Slack sees (reply, reactions) and what Orchestra does
// (workspace created or not) are asserted — nothing else.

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
import type { SlackRepoRow } from '../shared/slack-repo.ts';

const OWNER = 'U0OWNER01';
const COLLEAGUE = 'U0OTHER002';
const TOKENS = { bot: 'xoxb-1111-secret-bot-token-AAAA', app: 'xapp-1-secret-app-token-BBBB' };
const CHAN = 'C0CHANNEL1';
const REPOS: SlackRepoRow[] = [
  { name: 'orchestra', path: '/repos/orchestra', hasAccount: true },
  { name: 'api-v2', path: '/repos/api-v2', hasAccount: true },
  { name: 'bare', path: '/repos/bare', hasAccount: false },
];
const here = path.dirname(new URL(import.meta.url).pathname);

async function harness(settings: Partial<SlackBotSettings> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-repo-test-'));
  configureLinkedThread(path.join(dir, 'fil-lie.json'));
  const fake: FakeSlack = await startFakeSlack(TOKENS);
  const cfg: SlackBotSettings = { enabled: true, slackUserId: OWNER, defaultRepo: '/repos/orchestra', ...settings };
  const spawns: { repoPath: string; task: string }[] = [];
  const health: SlackBotHealth[] = [];
  let n = 0;
  const routes: SlackRoutes = createSlackRoutes({
    settings: () => cfg,
    tokens: async () => TOKENS,
    repos: () => REPOS,
    spawn: async (i) => {
      spawns.push(i);
      return { ok: true, id: `ws-${++n}` };
    },
    send: async () => {},
    live: () => true,
    mobileBase: () => 'https://box.tail-net.ts.net:8445',
    turnInput: (id) => pendingSlackRequests(id)[0]?.prompt, // the ending turn is the oldest owed request's
    apiBase: () => fake.apiBase,
    setHealth: (h) => void health.push(h),
  });
  const child: ChildProcess = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', path.join(here, 'index.ts')], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  child.stderr!.resume();
  child.stdout!.resume();
  const channel = child.stdio[3] as unknown as Parameters<typeof serveRpc>[0];
  (channel as unknown as { on(e: 'error', cb: () => void): void }).on('error', () => {});
  serveRpc(channel, routes.handlers);
  await fake.waitFor(() => fake.connections() === 1 && health.some((x) => x.state === 'connected'), 15000, 'the Slack process to connect');
  return {
    fake, routes, spawns,
    async mention(user: string, text: string, ts: string): Promise<void> {
      await fake.deliver(fake.mention({ user, channel: CHAN, text: `<@U0BOT> ${text}`, ts }));
    },
    linked: (ts: string) => resolveLinkedThread(linkedThreadKey({ team: 'T0TEAM', channel: CHAN, threadTs: ts })),
    async stop() {
      child.stdin!.end();
      child.kill('SIGTERM');
      await fake.close();
      configureLinkedThread(null);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('control: no repo named ⇒ the default repo runs the demande; no refusal reply', async () => {
  const h = await harness();
  try {
    await h.mention(OWNER, 'run the tests', '1700000101.000100');
    await h.fake.waitFor(() => h.spawns.length === 1, 8000, 'the workspace');
    assert.deepEqual(h.spawns[0], { repoPath: '/repos/orchestra', task: 'run the tests' });
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000101.000100').includes('eyes'));
    assert.equal(h.fake.posts().length, 0);
  } finally {
    await h.stop();
  }
});

test('control: a named registered repo is used instead of the default, the head is not in the prompt', async () => {
  const h = await harness();
  try {
    await h.mention(OWNER, 'in api-v2, fix the login', '1700000102.000100');
    await h.fake.waitFor(() => h.spawns.length === 1, 8000, 'the workspace');
    assert.deepEqual(h.spawns[0], { repoPath: '/repos/api-v2', task: 'fix the login' });
    assert.equal(h.fake.posts().length, 0);
  } finally {
    await h.stop();
  }
});

test('unknown repo name ⇒ ONE thread reply listing the registered repos, ❌ on the demande, no workspace, no fil lié', async () => {
  const h = await harness();
  try {
    const ts = '1700000103.000100';
    await h.mention(OWNER, 'in api-v3, fix the login', ts);
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, ts).join() === 'x', 8000, '👀 → ❌');
    const posts = h.fake.posts();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].thread_ts, ts, 'the reply is in the thread');
    for (const n of ['api-v3', 'orchestra', 'api-v2', 'bare']) assert.ok(posts[0].text.includes(n), `names ${n}`);
    assert.equal(h.spawns.length, 0);
    assert.equal(h.linked(ts), undefined);
  } finally {
    await h.stop();
  }
});

test('repo with no default Compte (named or default) ⇒ a reply naming the repo, no workspace', async () => {
  const h = await harness();
  try {
    await h.mention(OWNER, 'in bare, go', '1700000104.000100');
    await h.fake.waitFor(() => h.fake.posts().length === 1, 8000, 'the reply');
    assert.match(h.fake.posts()[0].text, /bare/);
    assert.equal(h.spawns.length, 0);
    await h.fake.waitFor(() => h.fake.reactionsOn(CHAN, '1700000104.000100').join() === 'x', 8000, '👀 → ❌'); // the swap follows the reply: waited, not raced (flaked on PR #839)
  } finally {
    await h.stop();
  }
  const d = await harness({ defaultRepo: '/repos/bare' });
  try {
    await d.mention(OWNER, 'go', '1700000105.000100');
    await d.fake.waitFor(() => d.fake.posts().length === 1, 8000, 'the reply');
    assert.match(d.fake.posts()[0].text, /bare/);
    assert.equal(d.spawns.length, 0);
  } finally {
    await d.stop();
  }
});

test('no default repo and none named ⇒ a reply, no workspace; naming a repo still works with no default', async () => {
  const h = await harness({ defaultRepo: '' });
  try {
    await h.mention(OWNER, 'go', '1700000106.000100');
    await h.fake.waitFor(() => h.fake.posts().length === 1, 8000, 'the reply');
    assert.match(h.fake.posts()[0].text, /Settings &gt; Bot Slack/);
    assert.equal(h.spawns.length, 0);
    await h.mention(OWNER, 'in api-v2, go', '1700000107.000100');
    await h.fake.waitFor(() => h.spawns.length === 1, 8000, 'the named workspace');
    assert.equal(h.spawns[0].repoPath, '/repos/api-v2');
  } finally {
    await h.stop();
  }
});

test("a colleague's mention naming an unknown repo gets no reply: the owner check comes before the repo step", async () => {
  const h = await harness();
  try {
    await h.mention(COLLEAGUE, 'in api-v3, go', '1700000108.000100');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(h.spawns.length, 0);
    // #1078: nothing at all reaches the colleague — no note, no repo refusal, no reaction, no thread reply.
    assert.deepEqual(h.fake.calls.filter((c) => c.method !== 'apps.connections.open'), []);
  } finally {
    await h.stop();
  }
});

test('main re-checks: a forged /slack/start for a repo with no Compte or an unregistered path creates nothing', async () => {
  const h = await harness();
  try {
    const base = { key: `T0TEAM:${CHAN}:1700000109.000100`, prompt: 'x', ts: '1700000109.000100', user: OWNER };
    for (const repoPath of ['/repos/bare', '/etc']) {
      const r = (await h.routes.handlers.call('/slack/start', { ...base, repoPath })) as { ok: boolean };
      assert.equal(r.ok, false, repoPath);
    }
    assert.equal(h.spawns.length, 0);
    assert.equal(((await h.routes.handlers.call('/slack/start', { ...base, repoPath: '/repos/api-v2' })) as { ok: boolean }).ok, true, 'control');
    const repos = (await h.routes.handlers.call('/slack/repos', { user: COLLEAGUE })) as { ok: boolean };
    assert.equal(repos.ok, false, 'the repo list is owner-gated');
  } finally {
    await h.stop();
  }
});
