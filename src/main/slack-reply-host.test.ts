// #850 — `orchestra slack reply`: identity is the host-resolved caller; only the fil lié workspace posts; nothing the caller sends names a thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { slackReplyReply, dispatchSlackReplyRequest, setSlackReplyDeps, type SlackReplyDeps } from './slack-reply-host.ts';

function fake(opts: { linked?: Record<string, string>; result?: Awaited<ReturnType<SlackReplyDeps['post']>> } = {}) {
  const posts: { id: string; text: string }[] = [];
  const deps: SlackReplyDeps = {
    verify: (_id, key) => (key === 'good' ? 'ok' : key === 'old' ? 'superseded' : 'unregistered'),
    isLiveWorkspace: (id) => id !== 'gone',
    linkedThreadKeyOf: (id) => (opts.linked ?? { ws1: 'T:C1:111' })[id],
    post: async (id, text) => {
      posts.push({ id, text });
      return opts.result ?? { ok: true, ts: '1733740800.000100' };
    },
  };
  return { deps, posts };
}

test('the fil lié workspace posts its text; the reply carries Slack\'s ts', async () => {
  const f = fake();
  const r = await slackReplyReply({ id: 'ws1', key: 'good', text: 'The worker finished.' }, f.deps);
  assert.deepEqual(r, { ok: true, ts: '1733740800.000100' });
  assert.deepEqual(f.posts, [{ id: 'ws1', text: 'The worker finished.' }]);
});

test('ONLY the caller\'s own workspace: a channel / thread / workspace id sent by the caller is ignored, a non-fil-lié caller is refused with a reason', async () => {
  const f = fake({ linked: { ws1: 'T:C1:111' } });
  const r = await slackReplyReply({ id: 'ws1', key: 'good', text: 'hi', channel: 'C9', threadTs: '1.1', linkedThreadKey: 'T:C9:1.1', workspaceId: 'ws2' }, f.deps);
  assert.ok(r.ok);
  assert.deepEqual(f.posts, [{ id: 'ws1', text: 'hi' }], 'posted as the verified caller, not the claimed one');
  const spawned = await slackReplyReply({ id: 'ws-spawned', key: 'good', text: 'hi' }, f.deps); // an agent the fil lié agent spawned
  assert.ok(!spawned.ok && spawned.code === 'no-fil-lie' && /not linked to a Slack thread/.test(spawned.error));
  assert.equal(f.posts.length, 1, 'no post for the refused caller');
});

test('refused: no session key, a replaced session, an unknown key, an archived workspace, an empty text', async () => {
  const f = fake();
  const code = async (msg: Record<string, unknown>) => { const r = await slackReplyReply(msg, f.deps); return r.ok ? 'ok' : r.code; };
  assert.equal(await code({ id: 'ws1', text: 'x' }), 'unregistered');
  assert.equal(await code({ key: 'good', text: 'x' }), 'unregistered');
  assert.equal(await code({ id: 'ws1', key: 'old', text: 'x' }), 'superseded');
  assert.equal(await code({ id: 'ws1', key: 'nope', text: 'x' }), 'unregistered');
  assert.equal(await code({ id: 'gone', key: 'good', text: 'x' }), 'unknown-workspace');
  assert.equal(await code({ id: 'ws1', key: 'good', text: '   ' }), 'bad-request');
  assert.equal(await code({ id: 'ws1', key: 'good', text: 42 }), 'bad-request');
  assert.deepEqual(f.posts, []);
});

test('feature off / Slack process down: the post\'s refusal is the command\'s error; queued is passed through', async () => {
  const down = fake({ result: { ok: false, error: 'the Slack process is not running — nothing was posted' } });
  const r = await slackReplyReply({ id: 'ws1', key: 'good', text: 'x' }, down.deps);
  assert.ok(!r.ok && r.code === 'unavailable' && /not running/.test(r.error));
  const slow = fake({ result: { ok: true, queued: true } });
  assert.deepEqual(await slackReplyReply({ id: 'ws1', key: 'good', text: 'x' }, slow.deps), { ok: true, queued: true });
});

test('with the bot off (no seam registered) the route answers "not running", not an empty reply', async () => {
  setSlackReplyDeps(undefined);
  const r = await dispatchSlackReplyRequest({ id: 'ws1', key: 'good', text: 'x' });
  assert.ok(!r.ok && /not running/.test(r.error));
});

test('wiring: the hooks socket serves /slackReply through dispatchSlackReplyRequest; the CLI verb sends only {id, key, text}', () => {
  const hooks = fs.readFileSync(new URL('./hooks-server.ts', import.meta.url), 'utf8');
  assert.match(hooks, /route === '\/slackReply'[\s\S]{0,500}dispatchSlackReplyRequest\(msg\)/);
  const cli = fs.readFileSync(new URL('../cli/index.ts', import.meta.url), 'utf8');
  const verb = cli.slice(cli.indexOf("case 'slack': {"), cli.indexOf("case 'browser': {"));
  assert.match(verb, /'\/slackReply', \{ id: ryId, key: process\.env\.ORCHESTRA_SESSION_KEY \?\? '', text, \.\.\.\(ryTo\.value \? \{ to: ryTo\.value \} : \{\}\) \}/);
  assert.doesNotMatch(verb, /--channel|--thread|threadTs/);
  const host = fs.readFileSync(new URL('./slack-host.ts', import.meta.url), 'utf8');
  assert.match(host, /registerSlackReply\(\);/);
});
