// #818 — the real bridge against a FAKE SLACK (records every thread post) and a fake session that keeps the
// first-answer-wins rule of `sdkAnswerAskUserQuestion` (a parked promise, settled once, `answerable-resolved` on settle).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSlackQuestionBridge, parseSlackAnswerOp, SETTLED_GRACE_MS, type SlackAnswerOp } from './slack-question.ts';
import type { AgentEvent } from '../shared/types.ts';

const OWNER = 'U0OWNER';
const KEY = 'T1:C1:111.000';
const WS = 'ws-fil-lie';
const INPUT = { questions: [{ question: 'Which branch?', options: [{ label: 'main' }, { label: 'dev' }] }] };

function rig(opts: { filLie?: Record<string, string>; ownerId?: string } = {}) {
  const filLie = opts.filLie ?? { [WS]: KEY };
  const slack: { key: string; text: string }[] = [];
  let clock = 1_000_000;
  const parked = new Map<string, { wsId: string; settle: (a: Record<string, string[]>) => void }>();
  const applied: { requestId: string; answers: Record<string, string[]> }[] = [];
  const bridgeRef: { b?: ReturnType<typeof createSlackQuestionBridge> } = {};
  const emitResolved = (wsId: string, requestId: string) =>
    bridgeRef.b!.onAgentEvent(wsId, { type: 'answerable-resolved', kind: 'permission', requestId, seq: 0 } as unknown as AgentEvent);
  const sessionAnswer = (wsId: string, requestId: string, answers: Record<string, string[]>) => {
    const p = parked.get(requestId);
    if (!p || p.wsId !== wsId) return { ok: false as const, error: 'already answered, or no longer pending' };
    parked.delete(requestId);
    applied.push({ requestId, answers });
    p.settle(answers);
    emitResolved(wsId, requestId);
    return { ok: true as const };
  };
  const bridge = createSlackQuestionBridge({
    filLieKeyOf: (wsId) => filLie[wsId],
    postInThread: async (key, text) => void slack.push({ key, text }),
    ownerAllows: (op: SlackAnswerOp) => op.user === (opts.ownerId ?? OWNER),
    answer: sessionAnswer,
    now: () => clock,
  });
  bridgeRef.b = bridge;
  /** The agent parks a question: returns the promise the turn is blocked on. */
  const ask = (wsId = WS, requestId = 'req-1', input: Record<string, unknown> = INPUT) => {
    const turn = new Promise<Record<string, string[]>>((resolve) => parked.set(requestId, { wsId, settle: resolve }));
    bridge.onAgentEvent(wsId, { type: 'permission-request', requestId, toolUseId: null, name: 'AskUserQuestion', input, seq: 0 } as unknown as AgentEvent);
    return turn;
  };
  const say = (user: string, text: string, key = KEY) => bridge.answerFromSlack({ key, user, text, ts: '222.000' });
  return { bridge, slack, ask, say, sessionAnswer, applied, parked, tick: (ms: number) => void (clock += ms), emitResolved };
}

test('a pending question is posted once in the thread, with its options', async () => {
  const r = rig();
  r.ask();
  // the same parked question announced again (a replayed event) is not posted twice
  r.bridge.onAgentEvent(WS, { type: 'permission-request', requestId: 'req-1', toolUseId: null, name: 'AskUserQuestion', input: INPUT, seq: 1 } as unknown as AgentEvent);
  await Promise.resolve();
  assert.equal(r.slack.length, 1);
  assert.equal(r.slack[0].key, KEY);
  assert.match(r.slack[0].text, /Which branch\?/);
  assert.match(r.slack[0].text, /1\. \*main\*/);
  assert.match(r.slack[0].text, /2\. \*dev\*/);
});

test('the owner answers in the thread: the parked turn continues with that answer', async () => {
  const r = rig();
  const turn = r.ask();
  assert.deepEqual(r.say(OWNER, '2'), { ok: true, handled: true, outcome: 'answered' });
  assert.deepEqual(await turn, { 'Which branch?': ['dev'] });
  assert.equal(r.bridge.pendingCount(KEY), 0);
});

test('answered in Orchestra first: a later thread answer is ignored, never a demande, never applied twice', async () => {
  const r = rig();
  const turn = r.ask();
  assert.equal(r.sessionAnswer(WS, 'req-1', { 'Which branch?': ['main'] }).ok, true);
  assert.deepEqual(await turn, { 'Which branch?': ['main'] });
  assert.deepEqual(r.say(OWNER, '2'), { ok: true, handled: true, outcome: 'already-answered' });
  await Promise.resolve();
  assert.match(r.slack[r.slack.length - 1].text, /déjà reçu une réponse/); // never silent
  assert.equal(r.applied.length, 1);
  assert.deepEqual(r.applied[0].answers, { 'Which branch?': ['main'] });
});

test('answered in the thread first: a later Orchestra answer is refused by the session', async () => {
  const r = rig();
  const turn = r.ask();
  r.say(OWNER, '1');
  assert.deepEqual(await turn, { 'Which branch?': ['main'] });
  assert.equal(r.sessionAnswer(WS, 'req-1', { 'Which branch?': ['dev'] }).ok, false);
  assert.equal(r.applied.length, 1);
  // a duplicate thread answer is ignored too
  assert.deepEqual(r.say(OWNER, '1'), { ok: true, handled: true, outcome: 'already-answered' });
});

test('a colleague answer resolves nothing', async () => {
  const r = rig();
  r.ask();
  assert.deepEqual(r.say('U0COLLEAGUE', '1'), { ok: true, handled: false, outcome: 'not-owner' });
  assert.equal(r.applied.length, 0);
  assert.equal(r.bridge.pendingCount(KEY), 1);
  // …and the owner can still answer afterwards
  assert.equal(r.say(OWNER, '1').outcome, 'answered');
});

test('the owner check is made on the user id the op carries', () => {
  const r = rig({ ownerId: 'U0OTHEROWNER' });
  r.ask();
  assert.equal(r.say(OWNER, '1').outcome, 'not-owner');
  assert.equal(r.applied.length, 0);
});

test('a question of a workspace that is not a fil lié (an agent it spawned) is never posted', async () => {
  const r = rig();
  r.ask('ws-child', 'req-child');
  await Promise.resolve();
  assert.equal(r.slack.length, 0);
  assert.equal(r.say(OWNER, '1').outcome, 'no-pending');
});

test('an unreadable reply posts a hint, keeps the question pending and is not a demande', async () => {
  const r = rig();
  const turn = r.ask();
  assert.deepEqual(r.say(OWNER, '7'), { ok: true, handled: true, outcome: 'unclear' });
  await Promise.resolve();
  assert.equal(r.slack.length, 2);
  assert.match(r.slack[1].text, /n’existe pas/);
  assert.equal(r.bridge.pendingCount(KEY), 1);
  r.say(OWNER, 'main');
  assert.deepEqual(await turn, { 'Which branch?': ['main'] });
});

test('free text answers as « other »', async () => {
  const r = rig();
  const turn = r.ask();
  assert.equal(r.say(OWNER, 'use release/2').outcome, 'answered');
  assert.deepEqual(await turn, { 'Which branch?': ['use release/2'] });
});

test('nothing pending: the owner message is left to the host as an ordinary demande', () => {
  const r = rig();
  assert.deepEqual(r.say(OWNER, 'please run the tests'), { ok: true, handled: false, outcome: 'no-pending' });
});

test('after Orchestra answered, a FREE-TEXT thread message is a new demande, not swallowed', () => {
  const r = rig();
  r.ask();
  r.sessionAnswer(WS, 'req-1', { 'Which branch?': ['main'] });
  assert.deepEqual(r.say(OWNER, 'now run the tests'), { ok: true, handled: false, outcome: 'no-pending' });
});

test('the late-answer grace expires', () => {
  const r = rig();
  r.ask();
  r.sessionAnswer(WS, 'req-1', { 'Which branch?': ['main'] });
  r.tick(SETTLED_GRACE_MS + 1);
  assert.equal(r.say(OWNER, '2').outcome, 'no-pending');
});

test('a question that died with its turn is dropped and the message falls through', async () => {
  const r = rig();
  r.ask();
  r.parked.delete('req-1'); // the turn was interrupted: the session no longer holds it, and no resolved event came
  assert.deepEqual(r.say(OWNER, '1'), { ok: true, handled: false, outcome: 'stale' });
  assert.equal(r.bridge.pendingCount(KEY), 0);
});

test('two questions parked in one thread are answered oldest first', async () => {
  const r = rig();
  const a = r.ask(WS, 'req-a');
  const b = r.ask(WS, 'req-b');
  r.say(OWNER, '1');
  assert.deepEqual(await a, { 'Which branch?': ['main'] });
  assert.equal(r.bridge.pendingCount(KEY), 1);
  r.say(OWNER, '2');
  assert.deepEqual(await b, { 'Which branch?': ['dev'] });
});

test('the private-channel op is validated: every field present and bounded', () => {
  assert.deepEqual(parseSlackAnswerOp({ key: KEY, user: OWNER, text: '1', ts: '1.0' }), { key: KEY, user: OWNER, text: '1', ts: '1.0' });
  for (const bad of [null, {}, { key: KEY, user: OWNER, text: '1' }, { key: KEY, user: '', text: '1', ts: '1' }, { key: KEY, user: OWNER, text: 5, ts: '1' }, { key: 'k'.repeat(301), user: OWNER, text: '1', ts: '1' }]) {
    assert.ok('error' in (parseSlackAnswerOp(bad) as object), JSON.stringify(bad));
  }
});

test('a dead question never hides the live one parked after it', async () => {
  const r = rig();
  r.ask(WS, 'req-dead');
  r.parked.delete('req-dead'); // interrupted: no resolved event
  const live = r.ask(WS, 'req-live');
  assert.deepEqual(r.say(OWNER, '2'), { ok: true, handled: true, outcome: 'answered' });
  assert.deepEqual(await live, { 'Which branch?': ['dev'] });
  assert.equal(r.bridge.pendingCount(KEY), 0);
});

test('a settle is forgotten even when the fil lié lookup no longer answers', async () => {
  const filLie: Record<string, string> = { [WS]: KEY };
  const r = rig({ filLie });
  r.ask();
  delete filLie[WS]; // the fil lié was unlinked meanwhile
  r.sessionAnswer(WS, 'req-1', { 'Which branch?': ['main'] });
  assert.equal(r.bridge.pendingCount(KEY), 0);
});
