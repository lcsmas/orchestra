// The labels of a Boucle's page: who is awaited, per ticket. Journal lines shaped like the loop's (`events.jsonl`).
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardView, emptyBoard, foldEvent, stateText, type Board, type JournalEvent } from './noagent-pane.ts';
import { PHASE_OF, type Stage } from './fanout-loop-timing.ts';

const at = (min: number): string => new Date(Date.UTC(2026, 11, 23, 15, min)).toISOString();
const H1 = 'aaaaaaaaaaaa', H2 = 'bbbbbbbbbbbb';
const fold = (evs: JournalEvent[], b: Board = emptyBoard()): Board => { for (const [i, e] of evs.entries()) foldEvent(b, { ts: at(i + 1), ...e }); return b; };
const label = (b: Board, id: string): string => stateText(b.rows[id].state, b.rows[id].waitsFor).label;
/** The label, and the bar the timeline draws right now: never two stories. */
const shows = (b: Board, id: string, want: string): void => {
  assert.equal(label(b, id), want);
  const x = b.timing.tickets[id];
  assert.equal(x.segments.at(-1)!.phase, PHASE_OF[b.rows[id].state as Stage], `bar of ${id} (${want})`);
};
const pass = (...tickets: string[]): JournalEvent => ({ kind: 'pass', reason: 'poll', pass: 1, tickets });
const start = (t: string): JournalEvent => ({ kind: 'start', ticket: t, actor: 'i1i1i1i1', reason: 'first-start' });

test('a head handed in is « CI running » until a reviewer is briefed, then « in review »', () => {
  const b = fold([
    start('1075'),
    { kind: 'nominate', ticket: '1075', reason: 'implementer-nominated', head: H1 },
    { kind: 'nominate', ticket: '1075', reason: 'nominated', head: H1, status: 'nominated' },
    { kind: 'pr-open', ticket: '1075', reason: 'nominated', pr: 1087, head: H1 },
    { kind: 'criteria-ci', ticket: '1075', head: H1, reason: 'ci-wait' },
    pass('1075 nominated@aaaaaaaa waits review-spawn'),
  ]);
  shows(b, '1075', 'CI running');
  assert.equal(boardView(b, {}).inReview, 0);
  fold([{ kind: 'review-brief', ticket: '1075', reason: 'first-brief', head: H1 }, pass('1075 nominated@aaaaaaaa waits review r1r1r1r1')], b);
  shows(b, '1075', 'in review');
  assert.equal(boardView(b, {}).inReview, 1);
});

test('an early nomination behind another ticket is « waiting for #1075 », never « in review »', () => {
  const b = fold([
    start('1078'),
    { kind: 'nominate', ticket: '1078', reason: 'implementer-nominated', head: H1, follows: '1075=1' },
    { kind: 'head', ticket: '1078', reason: 'new-head', head: H1, status: 'started' },
  ]);
  shows(b, '1078', 'coding'); // nothing says yet what it waits for
  fold([pass('1078 started@aaaaaaaa waits connect-wait 1075')], b);
  shows(b, '1078', 'waiting for #1075');
  assert.equal(boardView(b, {}).inReview, 0);
  assert.equal(boardView(b, {}).waiting, 1);
  fold([{ kind: 'order', order: 'connect', ticket: '1078', upstream: '1075', head: H2, reason: 'upstream-approved' }], b);
  shows(b, '1078', 'coding');
});

test('corrections: « fixing », then « CI running » on the corrected head even though its reviewer is kept, then « in review »', () => {
  const b = fold([
    start('A'),
    { kind: 'nominate', ticket: 'A', reason: 'nominated', head: H1 },
    { kind: 'review-brief', ticket: 'A', reason: 'first-brief', head: H1 },
    { kind: 'record', ticket: 'A', verdict: 'changes-requested', head: H1 },
    pass('A nominated@aaaaaaaa waits corrections i1i1i1i1'),
  ]);
  shows(b, 'A', 'fixing');
  fold([{ kind: 'nominate', ticket: 'A', reason: 'nominated', head: H2 }, pass('A nominated@bbbbbbbb waits review r1r1r1r1')], b);
  shows(b, 'A', 'CI running');
  fold([{ kind: 'review-brief', ticket: 'A', reason: 'new-head', head: H2 }], b);
  shows(b, 'A', 'in review');
});

test('a red CI order stays « fixing » across the passes that still wait for a review; approved, behind an upstream, held, merged', () => {
  const b = fold([
    start('A'),
    { kind: 'nominate', ticket: 'A', reason: 'nominated', head: H1 },
    { kind: 'order', order: 'ci', ticket: 'A', reason: 'ci-red-early', head: H1 },
    pass('A nominated@aaaaaaaa waits review-spawn'),
  ]);
  shows(b, 'A', 'fixing');
  fold([{ kind: 'review-brief', ticket: 'A', head: H1, reason: 'first-brief' }, { kind: 'record', ticket: 'A', verdict: 'approve', head: H1 }, pass('A gated@aaaaaaaa waits ci')], b);
  shows(b, 'A', 'approved');
  fold([pass('A gated@aaaaaaaa waits upstream 9,10')], b);
  shows(b, 'A', 'approved, after #9, #10');
  fold([{ kind: 'order', order: 'sync', ticket: 'A', head: H1, reason: 'conflicting' }], b);
  shows(b, 'A', 'fixing');
  fold([{ kind: 'merge', ticket: 'A', pr: 3 }], b);
  assert.equal(label(b, 'A'), 'merged');
});

test('a state note of an older stage goes when the row moves; the one written in the same pass stays', () => {
  const b = fold([
    start('A'),
    { kind: 'state', ticket: 'A', status: 'started', pass: 3, why: 'old', turn: 'the implementer i1' },
    { kind: 'review-brief', ticket: 'A', head: H1, reason: 'first-brief' },
  ]);
  assert.deepEqual([b.rows.A.why, b.rows.A.turn], ['', '']);
  fold([{ kind: 'state', ticket: 'A', status: 'nominated', pass: 4, why: 'w', turn: 'CI' }, { ...pass('A gated@aaaaaaaa waits ci'), pass: 4 }], b);
  assert.deepEqual([b.rows.A.state, b.rows.A.why], ['approved', 'w']);
});
