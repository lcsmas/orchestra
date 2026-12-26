// #1212 — the several-messages rig: one test per acceptance criterion, over Orchestra's real session path + the real `claude` CLI against the fake API (zero tokens).
//   node scripts/session-budget/turn-messages.mjs
// Test 6 reads the spec issue #1211 (public, no token needed): the one place a contradiction has to be reported.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { runTurnMessagesArm, runInflightMeasureArm, ensureBuilt } from './harness.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
ensureBuilt(repo);

// Every arm is its own contained process: they all start at once, PARALLEL at a time, and each test reads the ones it judges.
const PARALLEL = 3;
let running = 0;
const waiting = [];
async function slot(run) {
  while (running >= PARALLEL) await new Promise((r) => waiting.push(r));
  running++;
  try { return await run(); } finally { running--; waiting.shift()?.(); }
}
function arms(run, key, names) {
  const started = new Map(names.map((name) => [name, slot(() => run({ repo, arm: name, timeoutMs: 120_000 }))]));
  return async (name) => {
    const res = await started.get(name);
    const r = res[key];
    assert.ok(!res.void && !res.error && r && !r.error, `${name}: the run broke — ${res.error ?? r?.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`);
    return r;
  };
}
const arm = arms(runTurnMessagesArm, 'turnMessages', ['several', 'watchdog', 'receipt-timeout', 'crash', 'late', 'cli-turn', 'pause-human', 'pause-auto', 'pause-takeback', 'wake-dropped', 'single']);
const measured = arms(runInflightMeasureArm, 'inflight', ['image', 'permission', 'question', 'interrupt-keep', 'interrupt-takeback', 'restart-kill', 'restart-close', 'restart-interrupt-close']);

test('1. everything keyed on the message of the turn accepts a set', async () => {
  const r = await arm('several');
  assert.ok(r.before.turn && r.afterPeer.turn === r.before.turn && r.mid.turn === r.before.turn, 'the running turn keeps its identity while messages join it');
  assert.ok(r.mid.toolStillRunning && r.mid.queued === 0, 'both messages were handed to the CLI while the turn ran');
  assert.deepEqual(r.mid.pending, ['P1', 'P2', 'P3'], 'pending-prompt record: every message of the turn is owed');
  assert.deepEqual(r.afterRecovery.pendingIds, r.mid.pendingIds, 'the recovery pass reads every message of the turn as live: nothing re-sent');
  assert.equal(r.mid.receipt, null, 'delivery receipt: handed over is not read');
  assert.equal(r.receipts.P2.outcome, 'started');
  assert.equal(r.receipts.P3.outcome, 'started');
  assert.ok(r.mid.clock.startedAt < r.p2SentAt, 'control: before the read, the turn is older than the message');
  assert.ok(r.end.clock.startedAt >= r.p2SentAt && r.end.clock.endedAt >= r.end.clock.startedAt, 'turn clock: the loop reads "a turn took the order" after it was sent');
  assert.deepEqual([r.end.turn, r.end.gateHeld, r.end.turnEnds, r.end.pending], [null, false, 1, []], 'turn release: one result ends the three');
  assert.deepEqual(r.requests, [['P1'], ['P1', 'P2', 'P3']], 'the model read them in the same turn');

  const w = await arm('watchdog');
  assert.deepEqual([w.mid.queued, w.mid.receipt], [0, null], 'a silent turn with one unread message and an empty queue');
  assert.equal(w.releasedWhileNotSilent, false);
  assert.equal(w.released, true, 'stuck-turn watchdog: the unread message counts as waiting on the gate');
  assert.deepEqual([w.end.gateHeld, w.end.receipt?.outcome], [false, 'dropped']);

  const k = await arm('wake-dropped');
  assert.equal(k.mid.marked, true, 'control: the sweep marked the reader woken');
  assert.deepEqual([k.released, k.end.marked], [true, false], 'a wake order dropped unread is rolled back: the next sweep fires it again');

  const t = await arm('receipt-timeout');
  assert.deepEqual([t.atTimeout.receipt.outcome, t.atTimeout.toolStillRunning, t.atTimeout.pending], ['timeout', true, ['P1']], 'a receipt that times out takes its message back');
  assert.deepEqual([t.end.turnEnds, t.requests], [1, [['P1'], ['P1']]], 'and the model never reads it');

  const c = await arm('crash');
  assert.equal(c.mid.receipt, null);
  assert.equal(c.end.receipt.outcome, 'dropped', 'a CLI that dies with an unread message answers its receipt');
});

test('2. a result that names several messages settles all of them and only them; a turn the CLI started releases no other', async () => {
  const all = await arm('several');
  assert.deepEqual(all.end.pending, []);
  const late = await arm('late');
  assert.equal(late.atFirstEnd.gateHeld, true, 'the first result left the unread message its turn');
  assert.ok(late.atFirstEnd.turn && late.atFirstEnd.turn !== late.firstTurn, 'the held turn is now the unread message’s');
  assert.equal(late.atFirstEnd.receipt, null, 'its receipt was not settled by a result that does not name it');
  assert.equal(late.atFirstEnd.view.running, true, 'the view reads Working on the turn the CLI opens for it');
  assert.ok(late.atFirstEnd.view.turnStartedAt >= late.atFirstEnd.clock.endedAt, 'with an elapsed time of its own');
  assert.deepEqual([late.between.view.running, late.end.view.running], [true, false]);
  assert.deepEqual(late.between.pending, ['P2'], 'only the named message left the pending record');
  assert.deepEqual([late.end.turnEnds, late.end.turn, late.end.pending, late.receipts.P2.outcome], [2, null, [], 'started']);
  assert.deepEqual(late.requests, [['P1'], ['P1', 'P2']]);

  const cli = await arm('cli-turn');
  assert.deepEqual([cli.atCliTurnEnd.gateHeld, cli.atCliTurnEnd.turn], [true, cli.held.turn], 'the CLI’s own turn did not release it');
  assert.deepEqual(cli.between.pending, ['P2']);
  assert.deepEqual([cli.end.turnEnds, cli.end.turn, cli.end.pending], [3, null, []]);
});

test('3. a turn with any human message is a human turn for the Pause', async () => {
  const human = await arm('pause-human');
  assert.equal(human.before.human, true, 'a human message joined an automatic turn');
  assert.equal(human.interrupt, 'skipped', 'the real Pause trap leaves that turn running');
  assert.deepEqual(human.turnEndEvents.map((e) => e.stopReason === 'interrupted'), [false]);
  const back = await arm('pause-takeback');
  assert.deepEqual([back.receipts.P2.outcome, back.before.human], ['timeout', false], 'the only human message was taken back');
  assert.equal(back.interrupt, 'interrupted', 'so the Pause interrupts the turn as an automatic one');
  const auto = await arm('pause-auto');
  assert.equal(auto.before.human, false);
  assert.equal(auto.interrupt, 'interrupted', 'control: the same pause interrupts the automatic turn');
});

test('4. a turn with one message behaves as before', async () => {
  const r = await arm('single');
  assert.equal(r.mid.receipt?.outcome, 'started', 'the receipt settles at the hand-over');
  assert.deepEqual([r.mid.gateHeld, r.mid.human, r.mid.pending], [true, false, ['P1']]);
  assert.deepEqual([r.end.turn, r.end.gateHeld, r.end.turnEnds, r.end.pending], [null, false, 1, []]);
  assert.ok(r.end.clock.startedAt >= r.sentAt && r.end.clock.startedAt < r.receipts.P1.at + 1000 && r.end.clock.endedAt >= r.end.clock.startedAt);
});

test('5. the unmeasured cases, measured with the real CLI (the facts written into #1211)', async () => {
  const image = await measured('image');
  assert.deepEqual(image.facts.results.map((x) => x.named), [['P1', 'IMG']], 'an image sent during a turn is read in it');
  assert.equal(image.requests.at(-1).hasImage, true);
  for (const name of ['permission', 'question']) {
    const r = await measured(name);
    assert.deepEqual([r.abortedWhileParked, r.requestsWhileParked, r.resultsWhileParked], [false, 1, 0], `${name}: the parked request is left alone`);
    assert.deepEqual(r.facts.results.map((x) => x.named), [['P1', 'P2']], `${name}: read after the answer, same turn`);
  }
  const keep = await measured('interrupt-keep');
  assert.deepEqual(keep.receipt.still_queued, ['P2']);
  assert.deepEqual(keep.facts.results.map((x) => x.named), [['P1'], ['P2']], 'the interrupted CLI starts a turn for what waits');
  const back = await measured('interrupt-takeback');
  assert.equal(back.takenBack, true);
  assert.deepEqual([back.facts.results.length, back.requests.some((q) => q.carries.includes('P2'))], [1, false]);
  const killed = await measured('restart-kill');
  assert.ok(killed.facts.before.transcript.every((l) => !l.tags.includes('P2') || l.type === 'queue-operation'), 'killed: only the enqueue line');
  assert.equal(killed.facts.after.requests.some((q) => q.carries.includes('P2')), false, 'killed: the unread message is lost to the CLI');
  const closed = await measured('restart-close');
  assert.deepEqual(closed.facts.before.results.map((x) => x.named), [['P1', 'P2']], 'stdin end: the CLI reads it before leaving');
  const cut = await measured('restart-interrupt-close');
  assert.equal(cut.facts.before.requests.some((q) => q.carries.includes('P2')), true, 'interrupt then close: it opens a turn that is cut');
  assert.equal(cut.facts.before.results.some((x) => x.named.includes('P2')), false);
});

/** The decisions of #1211 these measurements bear on. A contradicted one must be named, in these words, in the report on #1211. */
const DECISIONS = [
  ['a message with an image sent during a turn is read in it', async () => {
    const r = await measured('image');
    return r.facts.results.length === 1 && r.facts.results[0].named.includes('IMG') && r.requests.at(-1).hasImage;
  }],
  ['a message sent while a permission or question is pending is read after the answer', async () =>
    (await Promise.all(['permission', 'question'].map(measured))).every((r) => !r.abortedWhileParked && r.requestsWhileParked === 1 && r.facts.results[0].named.includes('P2'))],
  ['a message that arrives too late for the turn opens the next one by itself', async () => {
    const r = await arm('late');
    return r.end.turnEnds === 2 && r.requests.length === 2 && r.requests[1].includes('P2');
  }],
  ['an interrupted CLI starts a turn for what is still waiting', async () => (await measured('interrupt-keep')).facts.results.length === 2],
  ['a take-back before the interrupt keeps the message from the model', async () => {
    const r = await measured('interrupt-takeback');
    return r.takenBack === true && !r.requests.some((q) => q.carries.includes('P2'));
  }],
  ['a read message is recorded as a queued_command attachment or a user line, an unread one as neither', async () => {
    const lines = async (name, tag) => (await measured(name)).transcript.filter((l) => l.tags.includes(tag) && (l.type === 'user' || l.sub === 'queued_command'));
    return (await lines('image', 'IMG')).some((l) => l.sourceUuid === 'IMG') && (await lines('interrupt-keep', 'P2')).some((l) => l.type === 'user')
      && (await measured('restart-kill')).facts.before.transcript.every((l) => !l.tags.includes('P2') || l.type === 'queue-operation');
  }],
];

/** The « Measured by #1212 » section of the LIVE issue: the API, else (rate limit) the public page, which embeds the same body. */
async function reportOnSpec() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const sources = [
    async () => (await (await fetch('https://api.github.com/repos/lcsmas/orchestra/issues/1211', { headers: token ? { authorization: `Bearer ${token}` } : {} })).json()).body,
    async () => (await fetch('https://github.com/lcsmas/orchestra/issues/1211')).text(),
  ];
  const failures = [];
  for (const read of sources) {
    try {
      const text = await read();
      const at = text?.indexOf('Measured by #1212') ?? -1;
      if (at >= 0) return text.slice(at, at + 4000);
      failures.push('no « Measured by #1212 » in what was read');
    } catch (e) {
      failures.push(String(e?.message ?? e));
    }
  }
  assert.fail(`#1211 carries no report of the measurements: ${failures.join(' · ')}`);
}

test('6. a measurement that contradicts a decision of #1211 is reported on #1211', async () => {
  const contradicted = [];
  for (const [decision, holds] of DECISIONS) if (!(await holds())) contradicted.push(decision);
  const report = await reportOnSpec();
  if (contradicted.length === 0) assert.match(report, /No result contradicts a decision above/);
  else for (const decision of contradicted) assert.ok(report.includes(decision), `#1211 does not report that a measurement contradicts: ${decision}`);
});
