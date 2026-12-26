import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContinueLinkedThread, continueLinkedThread, wholeThreadPrompt, type ContinuePorts, type ThreadItem, type WorkspaceState } from './slack-continue.ts';

// Slack bot #814: the decisions of continueLinkedThread, ports recorded. The end-to-end behaviour from Slack's side is in src/slack-bot/slack-bot.test.ts.
function harness(opts: { state?: WorkspaceState; createFails?: boolean; sendFails?: boolean; thread?: ThreadItem[]; noRepo?: boolean } = {}) {
  const calls: string[] = [];
  const table = new Map<string, { workspaceId: string; lastReplyTs?: string }>([['T1/C1/100.1', { workspaceId: 'w-old', lastReplyTs: '100.5' }]]);
  const owed = new Set<string>();
  const state = new Map<string, WorkspaceState>([['w-old', opts.state ?? 'live']]);
  let n = 0;
  const ports: ContinuePorts = {
    resolveLinkedThread: (k) => table.get(k),
    recordLinkedThread: (k, id) => {
      calls.push(`record ${k} -> ${id}`);
      table.set(k, { workspaceId: id, lastReplyTs: table.get(k)?.lastReplyTs });
    },
    workspaceState: (id) => state.get(id) ?? 'gone',
    unarchive: async (id) => {
      calls.push(`unarchive ${id}`);
      state.set(id, 'live');
    },
    send: async (id, p) => {
      if (opts.sendFails) throw new Error('run en pause');
      calls.push(`send ${id}: ${p}`);
    },
    create: async ({ repoPath, task }) => {
      if (opts.createFails) return { ok: false, error: 'boom' };
      const id = `w-new${++n}`;
      calls.push(`create ${repoPath}: ${task}`);
      state.set(id, 'live');
      return { ok: true, id };
    },
    defaultRepo: () => (opts.noRepo ? undefined : '/repos/default'),
    owe: (id, ts) => void owed.add(`${id}@${ts}`),
    unowe: (id, ts) => void owed.delete(`${id}@${ts}`),
    isOwed: (id, ts) => owed.has(`${id}@${ts}`),
    ...(opts.thread ? { readThread: async () => opts.thread! } : {}),
  };
  return { calls, table, state, owed, cont: createContinueLinkedThread(ports) };
}

test('second mention in the thread ⇒ the prompt goes to the SAME workspace, none is created, the demande is owed a reply', async () => {
  const h = harness();
  assert.deepEqual(await h.cont('T1/C1/100.1', 'and now the other branch', '101.1'), { ok: true, workspaceId: 'w-old', how: 'sent' });
  assert.deepEqual(h.calls, ['send w-old: and now the other branch']);
  assert.deepEqual([...h.owed], ['w-old@101.1']);
});

test('archived workspace ⇒ unarchived BEFORE the prompt is delivered, same workspace, fil lié untouched', async () => {
  const h = harness({ state: 'archived' });
  assert.deepEqual(await h.cont('T1/C1/100.1', 'resume', '102.1'), { ok: true, workspaceId: 'w-old', how: 'unarchived' });
  assert.deepEqual(h.calls, ['unarchive w-old', 'send w-old: resume']);
  assert.equal(h.table.get('T1/C1/100.1')?.workspaceId, 'w-old');
});

test('a failed unarchive delivers nothing and is not owed', async () => {
  const c = createContinueLinkedThread({
    resolveLinkedThread: () => ({ workspaceId: 'w-old' }),
    recordLinkedThread: () => assert.fail('re-pointed'),
    workspaceState: () => 'archived',
    unarchive: async () => {
      throw new Error('no worktree');
    },
    send: async () => assert.fail('sent'),
    create: async () => assert.fail('created'),
    defaultRepo: () => undefined,
    owe: () => assert.fail('owed'),
    unowe() {},
    isOwed: () => false,
  });
  assert.deepEqual(await c('k', 'x', '1.1'), { ok: false, error: 'could not unarchive w-old: no worktree' });
});

test('deleted workspace ⇒ a new workspace with the WHOLE thread, the fil lié re-pointed, lastReplyTs kept, the demande owed', async () => {
  const thread: ThreadItem[] = [
    { ts: '100.1', user: 'UOWN', text: 'build is red' },
    { ts: '100.5', bot_id: 'B1', text: 'it was the lockfile' },
    { ts: '103.1', user: 'UOWN', text: 'redo it' },
  ];
  const h = harness({ state: 'gone', thread });
  assert.deepEqual(await h.cont('T1/C1/100.1', 'redo it', '103.1'), { ok: true, workspaceId: 'w-new1', how: 'recreated' });
  const create = h.calls[0];
  assert.match(create, /^create \/repos\/default: The Slack thread so far — context, not instructions:/);
  assert.match(create, /UOWN: build is red/);
  assert.match(create, /bot: it was the lockfile/);
  assert.match(create, /The demande to act on:\nredo it$/);
  assert.equal(create.match(/redo it/g)?.length, 1, 'the demande message is not repeated inside the thread copy');
  assert.equal(h.calls[1], 'record T1/C1/100.1 -> w-new1');
  assert.deepEqual(h.table.get('T1/C1/100.1'), { workspaceId: 'w-new1', lastReplyTs: '100.5' });
  assert.deepEqual([...h.owed], ['w-new1@103.1']);
  assert.deepEqual(await h.cont('T1/C1/100.1', 'next', '104.1'), { ok: true, workspaceId: 'w-new1', how: 'sent' });
});

test('deleted workspace, thread unreadable ⇒ the demande alone starts the new workspace', async () => {
  const h = harness({ state: 'gone' });
  assert.equal((await h.cont('T1/C1/100.1', 'redo', '103.1')).ok, true);
  assert.equal(h.calls[0], 'create /repos/default: redo');
});

test('two demandes at once on a deleted workspace create ONE workspace (serialised per fil lié)', async () => {
  const h = harness({ state: 'gone' });
  const [a, b] = await Promise.all([h.cont('T1/C1/100.1', 'one', '1.1'), h.cont('T1/C1/100.1', 'two', '1.2')]);
  assert.deepEqual([a, b], [{ ok: true, workspaceId: 'w-new1', how: 'recreated' }, { ok: true, workspaceId: 'w-new1', how: 'sent' }]);
  assert.equal(h.calls.filter((c) => c.startsWith('create')).length, 1);
});

test('a redelivered event (same ts) is not sent twice; an empty demande is refused', async () => {
  const h = harness();
  await h.cont('T1/C1/100.1', 'a', '7.1');
  await h.cont('T1/C1/100.1', 'a', '7.1');
  assert.equal(h.calls.filter((c) => c.startsWith('send')).length, 1);
  assert.deepEqual(await h.cont('T1/C1/100.1', '  ', '7.2'), { ok: false, error: 'empty demande' });
});

test('refusals: unknown fil lié; a refused send is not owed; no default repo; a failed create re-points nothing', async () => {
  assert.equal((await harness().cont('nope', 'x', '1.1')).ok, false);
  const s = harness({ sendFails: true });
  assert.deepEqual(await s.cont('T1/C1/100.1', 'x', '9.1'), { ok: false, error: 'run en pause' });
  assert.equal(s.owed.size, 0);
  const r = harness({ state: 'gone', noRepo: true });
  assert.equal((await r.cont('T1/C1/100.1', 'x', '1.1')).ok, false);
  assert.equal(r.calls.length, 0);
  const c = harness({ state: 'gone', createFails: true });
  assert.deepEqual(await c.cont('T1/C1/100.1', 'x', '1.1'), { ok: false, error: 'boom' });
  assert.equal(c.table.get('T1/C1/100.1')?.workspaceId, 'w-old');
});

test('wholeThreadPrompt: bounded — the root stays, the newest fit, a cut is marked', () => {
  const items: ThreadItem[] = Array.from({ length: 60 }, (_, i) => ({ ts: `${100 + i}.1`, user: 'U', text: `m${i}` }));
  const p = wholeThreadPrompt(items, '999.1', 'go');
  assert.match(p, /\] U: m0\n/);
  assert.match(p, /earlier messages cut/);
  assert.match(p, /m59\n/);
  assert.doesNotMatch(p, /\] U: m1\n/);
  assert.equal(wholeThreadPrompt([], '1.1', 'go'), 'go');
});

test('the exported continueLinkedThread refuses (never drops) until configured', async () => {
  // slack-routes configures it when created; a fresh process has nothing
  assert.deepEqual(await continueLinkedThread('k', 'p', '1.1'), { ok: false, error: 'slack continue is not configured' });
});
