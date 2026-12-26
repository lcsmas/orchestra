// #1081 — a question thread across a restart and after it settled: the REAL routes, bridge and fil lié file; only Slack (the op answers) and
// the session's answer are faked. The end-to-end flow is in slack-owner-question-criteria.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSlackRoutes } from './slack-routes.ts';
import { configureLinkedThread } from './slack-linked-thread.ts';
import { createSlackQuestionBridge } from './slack-question.ts';
import type { SlackListening } from '../shared/slack-listening.ts';
import type { AgentEvent } from '../shared/types.ts';

const OWNER = 'U0OWNER01';
const WS = 'ws-listening';
const INPUT = { questions: [{ question: 'Which branch?', options: [{ label: 'main' }, { label: 'dev' }] }] };
const ECOUTE = { id: 'e1', workspaceId: WS, team: 'T0TEAM', channel: 'C0CHANNEL1', threadTs: '1700000000.000100', awaited: [{ id: 'U0ALICE01', name: 'Alice' }], link: 'x', openedAt: 1 } as SlackListening;

/** One life of the app: its own routes and bridge over the same fil lié file. */
function life(file: string, updateFails = false, postFails = 0) {
  configureLinkedThread(file);
  const ops: { op: string; body: Record<string, unknown> }[] = [];
  const notes: string[] = [];
  const answered: string[] = [];
  const routes = createSlackRoutes({
    settings: () => ({ enabled: true, slackUserId: OWNER, defaultRepo: '' }),
    tokens: async () => ({}),
    repos: () => [],
    spawn: async () => ({ ok: false }),
    send: async () => {},
    workspaceState: () => 'live',
    unarchive: async () => {},
    mobileBase: () => '',
    setHealth: () => {},
    featureHome: () => path.dirname(file),
    ecoutes: () => [ECOUTE],
    mayAskOwner: () => true,
    workspaceName: () => 'Export comptable',
  });
  routes.handlers.stream!('/slack/events', (m) => {
    const msg = m as { t: string; id: number; op: string; body: Record<string, unknown>; item?: { text: string } };
    if (msg.t === 'reply') return void notes.push(msg.item!.text);
    ops.push({ op: msg.op, body: msg.body });
    const ok = !(updateFails && msg.op === 'update-message') && !(msg.op === 'post-owner-thread' && postFails-- > 0);
    void routes.handlers.call('/slack/response', { id: msg.id, ok, ...(ok ? { result: { team: 'T0TEAM', channel: 'D0OWNER01', ts: '1700000500.000100' } } : { error: 'msg_too_long' }) });
  });
  const bridge = createSlackQuestionBridge({
    linkedThreadKeyOf: (id) => routes.questionKey(id),
    openOwnerThread: (id, requestId, body) => routes.openOwnerThread(id, requestId, body),
    markAnswered: (t) => routes.markAnswered(t),
    postInThread: async (key, text) => void routes.postNote(key, text),
    ownerAllows: (op) => op.user === OWNER,
    answer: (_ws, requestId) => (answered.push(requestId), bridge.onAgentEvent(WS, resolved(requestId)), { ok: true }),
    answerPermission: (_ws, requestId) => (answered.push(requestId), { ok: true }),
    now: Date.now,
  });
  return { routes, bridge, ops, notes, answered };
}
const resolved = (requestId: string): AgentEvent => ({ type: 'answerable-resolved', kind: 'permission', requestId, seq: 0 }) as unknown as AgentEvent;
const question = (requestId: string): AgentEvent => ({ type: 'permission-request', requestId, toolUseId: null, name: 'AskUserQuestion', input: INPUT, seq: 1 }) as unknown as AgentEvent;
const permission = (requestId: string): AgentEvent => ({ type: 'permission-request', requestId, toolUseId: null, name: 'Bash', input: {}, seq: 1 }) as unknown as AgentEvent;
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
const tmp = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'owner-thread-')), 'fil-lie.json');
const reply = (text: string) => ({ key: 'T0TEAM:D0OWNER01:1700000500.000100', user: OWNER, text, ts: '1700000600.000100' });

test('a question raised again after a restart keeps its thread: the answer there closes it', async () => {
  const file = tmp();
  const before = life(file);
  before.bridge.onAgentEvent(WS, question('req-1'));
  await settle();
  assert.deepEqual(before.ops.map((o) => o.op), ['post-owner-thread']);
  const after = life(file); // restart: new memory, same file
  after.bridge.onAgentEvent(WS, question('req-1'));
  await settle();
  assert.deepEqual(after.ops, [], 'no second thread');
  assert.equal(after.bridge.answerFromSlack(reply('2')).outcome, 'answered');
  assert.deepEqual(after.answered, ['req-1']);
});

test('a late « oui » to a settled permission of an owner thread never reaches the agent as a message', async () => {
  const l = life(tmp());
  l.bridge.onAgentEvent(WS, permission('req-p'));
  await settle();
  l.bridge.onAgentEvent(WS, resolved('req-p')); // decided in Orchestra
  const r = l.bridge.answerFromSlack(reply('oui'));
  assert.deepEqual([r.handled, r.outcome], [true, 'already-answered']);
  assert.deepEqual(l.answered, []);
});

test('a failed thread post is tried again, and the thread then takes the answer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const l = life(tmp(), false, 1);
  const flush = async (): Promise<void> => void (await new Promise((r) => setImmediate(r)));
  l.bridge.onAgentEvent(WS, question('req-r'));
  await flush();
  assert.equal(l.ops.length, 1);
  t.mock.timers.tick(2_000);
  await flush();
  assert.deepEqual(l.ops.map((o) => o.op), ['post-owner-thread', 'post-owner-thread']);
  assert.equal(l.bridge.answerFromSlack(reply('1')).outcome, 'answered');
  assert.deepEqual(l.answered, ['req-r']);
});

test('a question answered in Orchestra while its post waits to be tried again is not posted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const l = life(tmp(), false, 1);
  const flush = async (): Promise<void> => void (await new Promise((r) => setImmediate(r)));
  l.bridge.onAgentEvent(WS, question('req-s'));
  await flush();
  l.bridge.onAgentEvent(WS, resolved('req-s'));
  t.mock.timers.tick(2_000);
  await flush();
  assert.equal(l.ops.length, 1);
});

test('a question too long to edit is told answered in its thread instead', async () => {
  const l = life(tmp(), true);
  l.bridge.onAgentEvent(WS, question('req-l'));
  await settle();
  l.bridge.onAgentEvent(WS, resolved('req-l'));
  await settle();
  assert.ok(l.notes.some((n) => n.includes('Répondu dans Orchestra')), l.notes.join('\n'));
  configureLinkedThread(null);
});

test('a held question keeps the age of its « T\'attend » row, also after a restart (#1139)', () => {
  const bridge = createSlackQuestionBridge({
    linkedThreadKeyOf: () => undefined,
    openOwnerThread: () => new Promise(() => {}),
    postInThread: async () => {},
    ownerAllows: () => true,
    answer: () => ({ ok: true }),
    now: Date.now,
    hold: { asksOwner: () => true, hasThread: () => false, stillParked: () => true, changed: () => {}, gaveUp: () => {}, openedAt: () => 1234, now: () => 9999 },
  });
  bridge.onAgentEvent(WS, question('req-age'));
  assert.deepEqual(bridge.heldPosts().map((p) => p.openedAt), [1234]);
});
