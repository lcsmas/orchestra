import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { slackReadReply, dispatchSlackReadRequest, setSlackReadDeps, type SlackReadDeps } from './slack-read-host.ts';
import type { SlackThreadMessage } from '../shared/slack-thread-prompt.ts';

const OWNER = 'UOWNER';
const m = (n: number, text: string, user = 'UCOL'): SlackThreadMessage => ({ ts: `1733740${String(n).padStart(3, '0')}.000100`, user, text });

/** A fake Slack: two linked threads, a record of which one was read. */
function fake(opts: { linked?: Record<string, string>; keyOk?: boolean } = {}) {
  const threads: Record<string, SlackThreadMessage[]> = {
    'T:C1:111': Array.from({ length: 30 }, (_, i) => m(i + 1, `mine-${i + 1}`)),
    'T:C2:222': [m(1, 'SOMEONE ELSE\'S THREAD')],
  };
  const reads: string[] = [];
  const deps: SlackReadDeps = {
    verify: (_id, key) => (key === 'good' && opts.keyOk !== false ? 'ok' : key === 'old' ? 'superseded' : 'unregistered'),
    isLiveWorkspace: (id) => id !== 'gone',
    linkedThreadKeyOf: (id) => (opts.linked ?? { ws1: 'T:C1:111', ws2: 'T:C2:222' })[id],
    readThread: async (k) => { reads.push(k); return threads[k] ?? []; },
    ownerId: () => OWNER,
  };
  return { deps, reads };
}

test('returns more of the thread, bounded, oldest first, for the calling workspace\'s fil lié', async () => {
  const f = fake();
  const r = await slackReadReply({ id: 'ws1', key: 'good', limit: 10 }, f.deps);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.match(r.text, /mine-21[\s\S]*mine-30/);
  assert.doesNotMatch(r.text, /mine-20\b/);
  assert.match(r.text, /20 older messages remain. Read them with `orchestra slack read --before /);
  assert.deepEqual(f.reads, ['T:C1:111']);
});

test('--before pages back; limit is capped at 100 even if the caller sends more', async () => {
  const f = fake();
  const r = await slackReadReply({ id: 'ws1', key: 'good', limit: 5, before: m(11, '').ts }, f.deps);
  assert.ok(r.ok && /mine-6[\s\S]*mine-10/.test(r.text) && !/mine-11\b/.test(r.text));
  const big = await slackReadReply({ id: 'ws1', key: 'good', limit: 1_000_000 }, f.deps);
  assert.ok(big.ok && (big.text.match(/^### /gm) ?? []).length <= 100);
});

test('ONLY the calling workspace\'s fil lié: a channel / thread / key sent by the caller is ignored, another workspace\'s thread is unreachable', async () => {
  const f = fake();
  const r = await slackReadReply({ id: 'ws1', key: 'good', channel: 'C2', threadTs: '222', linkedThreadKey: 'T:C2:222', thread: 'T:C2:222' }, f.deps);
  assert.ok(r.ok);
  assert.deepEqual(f.reads, ['T:C1:111']);
  assert.ok(r.ok && !r.text.includes('SOMEONE ELSE'));
  // ws2's own call reads ws2's thread; ws1's session key does not open ws2 (the registry says per workspace)
  const own = await slackReadReply({ id: 'ws2', key: 'good', limit: 5 }, f.deps);
  assert.ok(own.ok && own.text.includes('SOMEONE ELSE'));
});

test('refused: no session key, a replaced session, an unknown key, an archived workspace, a workspace with no fil lié', async () => {
  const f = fake({ linked: { ws1: 'T:C1:111' } });
  const code = async (msg: Record<string, unknown>) => { const r = await slackReadReply(msg, f.deps); return r.ok ? 'ok' : r.code; };
  assert.equal(await code({ id: 'ws1' }), 'unregistered');
  assert.equal(await code({ key: 'good' }), 'unregistered');
  assert.equal(await code({ id: 'ws1', key: 'old' }), 'superseded');
  assert.equal(await code({ id: 'ws1', key: 'nope' }), 'unregistered');
  assert.equal(await code({ id: 'gone', key: 'good' }), 'unknown-workspace');
  assert.equal(await code({ id: 'ws9', key: 'good' }), 'no-fil-lie');
  assert.equal(await code({ id: 'ws1', key: 'good', before: 'yesterday' }), 'bad-request');
  assert.equal(await code({ id: 'ws1', key: 'good', limit: '5' }), 'bad-request');
  assert.deepEqual(f.reads, [], 'no Slack call is made for a refused request');
});

test('a Slack failure is an error reply, never a throw', async () => {
  const f = fake();
  f.deps.readThread = async () => { throw new Error('ratelimited'); };
  const r = await slackReadReply({ id: 'ws1', key: 'good' }, f.deps);
  assert.ok(!r.ok && r.code === 'unavailable' && /ratelimited/.test(r.error));
});

test('with the bot off (no seam registered) the route answers "not running", not an empty reply', async () => {
  setSlackReadDeps(undefined);
  const r = await dispatchSlackReadRequest({ id: 'ws1', key: 'good' });
  assert.ok(!r.ok && /not running/.test(r.error));
});

test('wiring: the hooks socket serves /slackRead through dispatchSlackReadRequest (and only there); the CLI verb sends no thread argument', () => {
  const hooks = fs.readFileSync(new URL('./hooks-server.ts', import.meta.url), 'utf8');
  assert.match(hooks, /route === '\/slackRead'[\s\S]{0,400}dispatchSlackReadRequest\(msg\)/);
  const cli = fs.readFileSync(new URL('../cli/index.ts', import.meta.url), 'utf8');
  const verb = cli.slice(cli.indexOf("case 'slack': {"), cli.indexOf("case 'browser': {"));
  assert.match(verb, /'\/slackRead',\s*\{ id, key: process\.env\.ORCHESTRA_SESSION_KEY \?\? '', limit: parsed\.limit/);
  assert.doesNotMatch(verb, /--channel|--thread|threadTs/);
});
