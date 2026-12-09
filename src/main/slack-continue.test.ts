import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContinueFilLie, continueFilLie, takeHandledDemande, type ContinuePorts } from './slack-continue.ts';

// Slack bot #814: what Orchestra does for a LATER demande of a fil lié. The ports are the host's own calls, recorded; the decisions are real.
function harness(opts: { ws?: Record<string, { archived?: boolean }>; createFails?: boolean; sendFails?: boolean; whole?: boolean } = {}) {
    const calls: string[] = [];
  const table = new Map<string, { workspaceId: string; lastReplyTs?: string }>([['T1/C1/100.1', { workspaceId: 'w-old', lastReplyTs: '100.5' }]]);
  const live = { 'w-old': {}, ...(opts.ws ?? {}) } as Record<string, { archived?: boolean }>;
  if (opts.ws && !('w-old' in opts.ws)) delete live['w-old'];
  let n = 0;
  let turns = 0;
  const ports: ContinuePorts = {
    resolveFilLie: (k) => table.get(k),
    recordFilLie: (k, id) => {
      calls.push(`record ${k} -> ${id}`);
      table.set(k, { workspaceId: id, lastReplyTs: table.get(k)?.lastReplyTs });
    },
    getWorkspace: (id) => (live[id] ? { id, ...live[id] } : undefined),
    unarchive: async (id) => {
      calls.push(`unarchive ${id}`);
      live[id] = { archived: false };
    },
    send: async (id, p) => {
      if (opts.sendFails) throw new Error('run en pause');
      calls.push(`send ${id}: ${p}`);
      return `turn-${++turns}`;
    },
    create: async ({ repoPath, task }) => {
      if (opts.createFails) return { ok: false, error: 'boom' };
      const id = `w-new${++n}`;
      calls.push(`create ${repoPath}: ${task}`);
      live[id] = {};
      return { ok: true, id };
    },
    defaultRepo: () => '/repos/default',
    ...(opts.whole ? { wholeThreadPrompt: async (_k: string, _ts: string, p: string) => `THREAD[a: hi | b: ${p}]` } : {}),
  };
  return { calls, table, live, cont: createContinueFilLie(ports) };
}

test('second mention in the thread ⇒ the prompt goes to the SAME workspace, none is created', async () => {
  const h = harness();
  const r = await h.cont('T1/C1/100.1', 'and now the other branch', '101.1');
  assert.deepEqual(r, { ok: true, workspaceId: 'w-old', how: 'sent' });
  assert.deepEqual(h.calls, ['send w-old: and now the other branch']);
});

test('archived workspace ⇒ unarchived BEFORE the prompt is delivered, same workspace, fil lié untouched', async () => {
  const h = harness({ ws: { 'w-old': { archived: true } } });
  const r = await h.cont('T1/C1/100.1', 'resume', '102.1');
  assert.deepEqual(r, { ok: true, workspaceId: 'w-old', how: 'unarchived' });
  assert.deepEqual(h.calls, ['unarchive w-old', 'send w-old: resume']);
  assert.equal(h.table.get('T1/C1/100.1')?.workspaceId, 'w-old');
});

test('deleted workspace ⇒ a new workspace with the WHOLE thread, the fil lié re-pointed, lastReplyTs kept', async () => {
  const h = harness({ ws: {}, whole: true });
  const r = await h.cont('T1/C1/100.1', 'redo it', '103.1');
  assert.deepEqual(r, { ok: true, workspaceId: 'w-new1', how: 'recreated' });
  assert.deepEqual(h.calls, ['create /repos/default: THREAD[a: hi | b: redo it]', 'record T1/C1/100.1 -> w-new1']);
  assert.deepEqual(h.table.get('T1/C1/100.1'), { workspaceId: 'w-new1', lastReplyTs: '100.5' });
  // the next demande reaches the NEW workspace
  assert.deepEqual(await h.cont('T1/C1/100.1', 'next', '104.1'), { ok: true, workspaceId: 'w-new1', how: 'sent' });
});

test('deleted workspace, no thread reader ⇒ the demande alone starts the new workspace', async () => {
  const h = harness({ ws: {} });
  assert.equal((await h.cont('T1/C1/100.1', 'redo', '103.1')).ok, true);
  assert.equal(h.calls[0], 'create /repos/default: redo');
});

test('two demandes at once on a deleted workspace create ONE workspace (serialised per fil lié)', async () => {
  const h = harness({ ws: {} });
  const [a, b] = await Promise.all([h.cont('T1/C1/100.1', 'one', '1.1'), h.cont('T1/C1/100.1', 'two', '1.2')]);
  assert.deepEqual([a, b], [{ ok: true, workspaceId: 'w-new1', how: 'recreated' }, { ok: true, workspaceId: 'w-new1', how: 'sent' }]);
  assert.equal(h.calls.filter((c) => c.startsWith('create')).length, 1);
});

test('mid-turn demandes: each is its own turn, and a turn answers ITS demande (a first or desktop turn answers none)', async () => {
  const h = harness();
  await h.cont('T1/C1/100.1', 'a', '5.1');
  await h.cont('T1/C1/100.1', 'b', '5.2');
  assert.equal(takeHandledDemande('w-old', 'turn-0-the-first-demande'), undefined);
  assert.deepEqual(takeHandledDemande('w-old', 'turn-2'), { key: 'T1/C1/100.1', ts: '5.2' });
  assert.deepEqual(takeHandledDemande('w-old', 'turn-1'), { key: 'T1/C1/100.1', ts: '5.1' });
  assert.equal(takeHandledDemande('w-old', 'turn-1'), undefined);
});

test('a redelivered event (same ts) is not sent twice; an empty demande is refused', async () => {
  const h = harness();
  await h.cont('T1/C1/100.1', 'a', '7.1');
  await h.cont('T1/C1/100.1', 'a', '7.1');
  assert.equal(h.calls.filter((c) => c.startsWith('send')).length, 1);
  assert.deepEqual(await h.cont('T1/C1/100.1', '  ', '7.2'), { ok: false, error: 'empty demande' });
  takeHandledDemande('w-old', 'turn-1'); // module state: leave it empty
});

test('refusals: unknown fil lié, a refused send , no default repo, a failed create (nothing re-pointed)', async () => {
  const h = harness();
  assert.equal((await h.cont('nope', 'x', '1.1')).ok, false);
  const s = harness({ sendFails: true });
  assert.deepEqual(await s.cont('T1/C1/100.1', 'x', '9.1'), { ok: false, error: 'run en pause' });
  assert.equal(s.table.get('T1/C1/100.1')?.workspaceId, 'w-old');
  const c = harness({ ws: {}, createFails: true });
  assert.deepEqual(await c.cont('T1/C1/100.1', 'x', '1.1'), { ok: false, error: 'boom' });
  assert.equal(c.table.get('T1/C1/100.1')?.workspaceId, 'w-old');
});

test('the exported continueFilLie refuses (never drops) until the host configured it', async () => {
  assert.deepEqual(await continueFilLie('k', 'p', '1.1'), { ok: false, error: 'slack continue is not configured' });
});
