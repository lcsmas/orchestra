// #873 — `orchestra slack edit`: identity is the host-resolved caller; only the fil lié workspace edits; nothing the caller sends names a channel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { slackEditReply, dispatchSlackEditRequest, setSlackEditDeps, type SlackEditDeps } from './slack-edit-host.ts';

function fake(opts: { linked?: Record<string, string>; result?: Awaited<ReturnType<SlackEditDeps['edit']>> } = {}) {
  const edits: { id: string; ts: string; text: string }[] = [];
  const deps: SlackEditDeps = {
    verify: (_id, key) => (key === 'good' ? 'ok' : key === 'old' ? 'superseded' : 'unregistered'),
    isLiveWorkspace: (id) => id !== 'gone',
    linkedThreadKeyOf: (id) => (opts.linked ?? { ws1: 'T:C1:111' })[id],
    edit: async (id, ts, text) => {
      edits.push({ id, ts, text });
      return opts.result ?? { ok: true };
    },
  };
  return { deps, edits };
}

test('the fil lié workspace edits by ts; a channel / thread / workspace id sent by the caller is ignored', async () => {
  const f = fake();
  const r = await slackEditReply({ id: 'ws1', key: 'good', ts: '1733740800.000100', text: 'fixed', channel: 'C9', threadTs: '1.1', workspaceId: 'ws2' }, f.deps);
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(f.edits, [{ id: 'ws1', ts: '1733740800.000100', text: 'fixed' }]);
});

test('refused: a spawned agent, no session key, a replaced session, an unknown key, an archived workspace, no ts, an empty text', async () => {
  const f = fake();
  const code = async (msg: Record<string, unknown>) => { const r = await slackEditReply(msg, f.deps); return r.ok ? 'ok' : r.code; };
  const ts = '1733740800.000100';
  assert.equal(await code({ id: 'ws-spawned', key: 'good', ts, text: 'x' }), 'no-fil-lie');
  assert.equal(await code({ id: 'ws1', ts, text: 'x' }), 'unregistered');
  assert.equal(await code({ id: 'ws1', key: 'old', ts, text: 'x' }), 'superseded');
  assert.equal(await code({ id: 'ws1', key: 'nope', ts, text: 'x' }), 'unregistered');
  assert.equal(await code({ id: 'gone', key: 'good', ts, text: 'x' }), 'unknown-workspace');
  assert.equal(await code({ id: 'ws1', key: 'good', text: 'x' }), 'bad-request');
  assert.equal(await code({ id: 'ws1', key: 'good', ts, text: '  ' }), 'bad-request');
  assert.equal(await code({ id: 'ws1', key: 'good', ts, text: 42 }), 'bad-request');
  assert.deepEqual(f.edits, []);
});

test('the edit\'s refusal (not your message, feature off, process down) is the command\'s error', async () => {
  const f = fake({ result: { ok: false, error: 'this workspace did not post that message' } });
  const r = await slackEditReply({ id: 'ws1', key: 'good', ts: '1733740800.000100', text: 'x' }, f.deps);
  assert.ok(!r.ok && r.code === 'unavailable' && /did not post/.test(r.error));
});

test('with the bot off (no seam registered) the route answers "not running"', async () => {
  setSlackEditDeps(undefined);
  const r = await dispatchSlackEditRequest({ id: 'ws1', key: 'good', ts: '1.1', text: 'x' });
  assert.ok(!r.ok && /not running/.test(r.error));
});

test('wiring: hooks serves /slackEdit through dispatchSlackEditRequest, the CLI sends only {id, key, ts, text}, slack-host registers the seam', () => {
  const hooks = fs.readFileSync(new URL('./hooks-server.ts', import.meta.url), 'utf8');
  assert.match(hooks, /route === '\/slackEdit'[\s\S]{0,500}dispatchSlackEditRequest\(msg\)/);
  const cli = fs.readFileSync(new URL('../cli/index.ts', import.meta.url), 'utf8');
  const verb = cli.slice(cli.indexOf("case 'slack': {"), cli.indexOf("case 'browser': {"));
  assert.match(verb, /'\/slackEdit', \{ id: edId, key: process\.env\.ORCHESTRA_SESSION_KEY \?\? '', ts: edTs, text: edText, \.\.\.\(edTo\.value \? \{ to: edTo\.value \} : \{\}\) \}/);
  assert.doesNotMatch(verb.slice(verb.indexOf("args[0] === 'edit'")), /--channel|--thread|threadTs/);
  const host = fs.readFileSync(new URL('./slack-host.ts', import.meta.url), 'utf8');
  assert.match(host, /registerSlackEdit\(\);/);
});
