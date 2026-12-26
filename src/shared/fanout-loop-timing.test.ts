import test from 'node:test';
import assert from 'node:assert/strict';
import { axisTicks, emptyTiming, foldTiming, median, panWindow, phaseShares, timingEnd, took, zoomWindow } from './fanout-loop-timing.ts';

const at = (min: number): string => new Date(Date.UTC(2026, 11, 22, 10, 0, min * 60)).toISOString();
const fold = (...evs: Array<[number, Record<string, unknown>]>) => { const t = emptyTiming(); for (const [m, e] of evs) foldTiming(t, { ...e, ts: at(m) }); return t; };
const A = { ticket: 'A' };
const shape = (t: ReturnType<typeof fold>, id = 'A') => t.tickets[id].segments.map((s) => [s.phase, s.from, s.to]);

test('a ticket walks every phase; a respawned implementer changes nothing; a corrected head leaves « Corrections » for the wait on its CI', () => {
  const t = fold(
    [0, { kind: 'plan', reason: 'state-initialised' }], [3, { kind: 'start', ...A }], [10, { kind: 'nominate', ...A }], [11, { kind: 'nominate', ...A }],
    [20, { kind: 'review-brief', ...A }], [25, { kind: 'record', verdict: 'changes-requested', ...A }], [26, { kind: 'start', reason: 'respawn-after-release', ...A }],
    [27, { kind: 'nominate', ...A }], [40, { kind: 'review-brief', ...A }], [45, { kind: 'record', verdict: 'approve', ...A }], [50, { kind: 'merge', ...A }], [55, { kind: 'state', ...A }],
  );
  assert.deepEqual(shape(t), [['impl', at(3), at(10)], ['wait', at(10), at(20)], ['review', at(20), at(25)], ['fix', at(25), at(27)], ['wait', at(27), at(40)], ['review', at(40), at(45)], ['merge', at(45), at(50)]]);
  assert.deepEqual([t.start, t.last, t.tickets.A.start, t.tickets.A.end], [at(0), at(55), at(3), at(50)]);
});

test('a Boucle différée starts at its release; a fresh state starts the clock and the tickets again', () => {
  assert.equal(fold([0, { kind: 'deferred', phase: 'start' }], [30, { kind: 'deferred', phase: 'check' }], [50, { kind: 'deferred', phase: 'release' }], [51, { kind: 'pass' }]).start, at(50));
  const t = fold([0, { kind: 'plan', reason: 'state-initialised' }], [1, { kind: 'start', ...A }], [9, { kind: 'plan', reason: 'state-initialised' }]);
  assert.deepEqual([t.start, t.tickets], [at(9), {}]);
});

test('park closes, unpark opens again with a hole; a refused reopen and a branch-twin adopt do nothing', () => {
  const t = fold([0, { kind: 'start', ...A }], [5, { kind: 'park', ...A }], [6, { kind: 'reopen', reason: 'refused', ...A }], [20, { kind: 'unpark', ...A }], [22, { kind: 'adopt', reason: 'branch-twin', ...A }]);
  assert.deepEqual(shape(t), [['impl', at(0), at(5)], ['impl', at(20), null]]);
  assert.equal(t.tickets.A.end, null);
  foldTiming(t, { kind: 'adopt', reason: 'merged-on-forge', ...A, ts: at(30) });
  assert.equal(t.tickets.A.end, at(30));
});

test('timingEnd: the end the journal said, else now while running, else the newest event', () => {
  const t = fold([0, { kind: 'pass' }], [7, { kind: 'pass' }]);
  assert.equal(timingEnd(t, { endedAt: at(5), running: true, now: at(60) }), at(5));
  assert.equal(timingEnd(t, { endedAt: null, running: true, now: at(60) }), at(60));
  assert.equal(timingEnd(t, { endedAt: null, running: false, now: at(60) }), at(7));
});

test('phaseShares: an open segment runs to the end; nothing started = zeros', () => {
  const s = phaseShares(fold([0, { kind: 'start', ...A }], [10, { kind: 'nominate', ...A }]), at(40));
  assert.deepEqual([s.impl, s.wait, s.review], [0.25, 0.75, 0]);
  assert.equal(phaseShares(emptyTiming(), at(1)).impl, 0);
});

test('median, axisTicks, took; an event with no readable time is ignored', () => {
  assert.deepEqual([median([]), median([3, 1, 2]), median([4, 1, 2, 3])], [0, 2, 2.5]);
  assert.deepEqual(axisTicks(159 * 60000), [0, 30, 60, 90, 120]);
  for (const m of [0, 0.5, 8, 61, 652, 5000, 40000]) assert.ok(axisTicks(m * 60000).length <= 8, String(m));
  assert.deepEqual([40e3, 59.6e3, 720e3, 3599e3, 158.7 * 60e3, 27 * 3600e3].map(took), ['40 s', '1 min', '12 min', '1 h 00', '2 h 39', '1 d 03 h']);
  const t = emptyTiming(); foldTiming(t, { kind: 'start', ...A, ts: 'x' }); assert.deepEqual(t, emptyTiming());
});

test('the same head journaled again on every pass cuts neither the correction nor the review; the new head does', () => {
  const again = { kind: 'nominate', reason: 'nominated', head: 'aaaaaaaaaaaa', ...A };
  const pass = (turn: string) => ({ kind: 'pass', tickets: [`A nominated@aaaaaaaa waits ${turn} x`] });
  const t = fold(
    [0, { kind: 'start', ...A }], [10, again], [12, { kind: 'review-brief', head: 'aaaaaaaaaaaa', ...A }], [13, again], [14, pass('review')],
    [20, { kind: 'record', verdict: 'changes-requested', head: 'aaaaaaaaaaaa', ...A }], [21, again], [22, { kind: 'order', order: 'corrections', head: 'aaaaaaaaaaaa', ...A }],
    [23, again], [24, pass('corrections')], [25, again], [30, { kind: 'nominate', reason: 'nominated', head: 'bbbbbbbbbbbb', ...A }],
  );
  assert.deepEqual(shape(t), [['impl', at(0), at(10)], ['wait', at(10), at(12)], ['review', at(12), at(20)], ['fix', at(20), at(30)], ['wait', at(30), null]]);
});

test('the zoom keeps the time under the pointer in place, stops at 2 min, stays inside the run and ends on « everything »', () => {
  const min = 60000, span = 100 * min;
  assert.deepEqual(zoomWindow(null, span, 2, 0.5), { from: 25 * min, to: 75 * min });
  assert.deepEqual(zoomWindow({ from: 25 * min, to: 75 * min }, span, 2, 0), { from: 25 * min, to: 50 * min });
  assert.deepEqual(zoomWindow(null, span, 1000, 1), { from: 98 * min, to: 100 * min });
  assert.equal(zoomWindow({ from: 25 * min, to: 75 * min }, span, 0.5, 0.2), null);
  assert.equal(zoomWindow(null, min, 2, 0.5), null, 'a run shorter than the smallest window has no zoom');
  assert.deepEqual(panWindow({ from: 25 * min, to: 75 * min }, span, 90 * min), { from: 50 * min, to: 100 * min });
  assert.deepEqual(panWindow({ from: 25 * min, to: 75 * min }, span, -90 * min), { from: 0, to: 50 * min });
  assert.equal(panWindow(null, span, min), null);
  assert.deepEqual(axisTicks(10 * min, 42 * min), [45, 50]);
});

test('no phantom correction: a verdict on a replaced head, an order sent mid-review or mid-coding, a head pushed before its verdict', () => {
  const H1 = 'aaaaaaaaaaaa', H2 = 'bbbbbbbbbbbb';
  const pass = (head: string, turn: string) => ({ kind: 'pass', tickets: [`A nominated@${head.slice(0, 8)} waits ${turn} x`] });
  const review: Array<[number, Record<string, unknown>]> = [[0, { kind: 'start', ...A }], [10, { kind: 'nominate', head: H1, ...A }], [12, { kind: 'review-brief', head: H1, ...A }]];
  const asked = { kind: 'record', verdict: 'changes-requested', head: H1, ...A };
  // #1078 of the run 29d1eeb2: the verdict on H1 came 10 min after H2; the wait must not be cut, even when the next pass is late
  assert.deepEqual(shape(fold(...review, [20, pass(H2, 'review')], [30, asked], [33, pass(H2, 'review')], [40, { kind: 'review-brief', head: H2, ...A }])).slice(2),
    [['review', at(12), at(20)], ['wait', at(20), at(40)], ['review', at(40), null]]);
  // the verdict on the CURRENT head still starts one
  assert.deepEqual(shape(fold(...review, [20, pass(H1, 'review')], [30, asked], [45, pass(H2, 'review')])).slice(3), [['fix', at(30), at(45)], ['wait', at(45), null]]);
  for (const order of ['ci', 'point']) assert.deepEqual(shape(fold(...review, [15, { kind: 'order', order, head: H1, ...A }], [18, pass(H1, 'review')])).slice(2), [['review', at(12), null]], order);
  assert.deepEqual(shape(fold([0, { kind: 'start', ...A }], [5, { kind: 'order', order: 'point', ...A }], [8, pass('none', 'implementing')])), [['impl', at(0), null]]);
  // under a minute from verdict to new head
  assert.deepEqual(shape(fold(...review, [30, asked], [30.5, { kind: 'review-brief', head: H2, ...A }])).slice(2), [['review', at(12), null]]);
  assert.deepEqual(shape(fold(...review, [30, asked], [30.5, pass(H2, 'review')])).slice(2), [['review', at(12), at(30)], ['wait', at(30), null]]);
});

test('a SYNC sent mid-review is a correction until the new head, whatever the passes and a re-sent brief say (#1082 of the run 0c9e43f9)', () => {
  const H1 = 'aaaaaaaaaaaa', H2 = 'bbbbbbbbbbbb';
  const pass = (head: string) => ({ kind: 'pass', tickets: [`A nominated@${head.slice(0, 8)} waits review x`] });
  const t = fold([0, { kind: 'start', ...A }], [10, { kind: 'nominate', head: H1, ...A }], [12, { kind: 'review-brief', head: H1, ...A }], [16, { kind: 'order', order: 'sync', head: H1, ...A }],
    [16.1, pass(H1)], [17, { kind: 'review-brief', head: H1, ...A }], [18, pass(H1)], [19, { kind: 'review-brief', head: H2, ...A }], [20, pass(H2)]);
  assert.deepEqual(shape(t).slice(2), [['review', at(12), at(16)], ['fix', at(16), at(19)], ['review', at(19), null]]);
});

test('#1151: a red sent WITH its re-run is still the wait on CI; the re-run confirming it starts the correction', () => {
  const H1 = 'aaaaaaaaaaaa';
  const pass = { kind: 'pass', tickets: [`A nominated@${H1.slice(0, 8)} waits review-spawn x`] };
  const start: Array<[number, Record<string, unknown>]> = [[0, { kind: 'start', ...A }], [10, { kind: 'nominate', head: H1, ...A }], [15, { kind: 'order', order: 'ci', reason: 'ci-red-rerunning', head: H1, ...A }], [18, pass]];
  assert.deepEqual(shape(fold(...start)).slice(1), [['wait', at(10), null]]);
  assert.deepEqual(shape(fold(...start, [20, { kind: 'skip', reason: 'ci-red-already-told', head: H1, ...A }])).slice(1), [['wait', at(10), at(20)], ['fix', at(20), null]]);
});

test('a ticket whose first start was held for memory (no `start` event) gets its clock from the loop\'s reading, and its wait is seen', () => {
  const pass = (turn: string) => ({ kind: 'pass', tickets: [`A started@none waits ${turn}`] });
  assert.equal(fold([0, { kind: 'hold', reason: 'admission', ...A }], [1, pass('start')]).tickets.A, undefined);
  const t = fold([0, { kind: 'hold', reason: 'admission', ...A }], [1, pass('implementing aaaaaaaa')], [9, pass('connect-wait B')]);
  assert.deepEqual(shape(t), [['impl', at(1), at(9)], ['wait', at(9), null]]);
  assert.deepEqual([t.tickets.A.stage, t.tickets.A.waitsFor], ['waiting', ['B']]);
});
