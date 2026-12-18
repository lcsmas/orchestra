// #612 — the no-agent pane's pure half: the log filter / tail, the journal → ticket rows fold, the dashboard counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ago, boardView, emptyBoard, filterLog, foldEvent, foldJournal, lineTone, parsePlanTitles, shortTurn, splitStamp, type JournalEvent } from './noagent-pane.ts';

const T = (n: number): string => `2026-12-15T00:${String(n).padStart(2, '0')}:00.000Z`;
const fold = (evs: JournalEvent[]) => { const b = emptyBoard(); for (const e of evs) foldEvent(b, e); return b; };

test('filterLog hides Chromium noise and counts it, keeps order, most recent last', () => {
  const text = ['ok one', '[1:ERROR:ozone_platform_x11.cc] Missing X server', 'ERR: boom', 'ok two', 'Display.cpp:1 x', 'EGL bad', 'viz_main', 'GPU stall', 'gl_display', 'gl_ozone', '', 'ok three'].join('\n');
  const v = filterLog(text, false);
  assert.deepEqual(v.lines, ['ok one', 'ok two', 'ok three']);
  assert.equal(v.hidden, 8);
  assert.equal(v.cut, false);
});

test('filterLog: a cut window drops its partial first line; the tail keeps only the last `max` visible lines', () => {
  const v = filterLog('rtial line\na\nb\nc\nd', true, 2);
  assert.deepEqual(v.lines, ['c', 'd']);
  assert.equal(v.cut, true);
  assert.deepEqual(filterLog('x\ny', false, 5).lines, ['x', 'y']);
});

test('splitStamp / lineTone', () => {
  assert.deepEqual(splitStamp('2026-12-15T00:14:49.045Z pass 98 start'), { t: '00:14:49', rest: 'pass 98 start' });
  assert.deepEqual(splitStamp('no stamp'), { t: '', rest: 'no stamp' });
  assert.equal(lineTone('904 merged PR 907'), 'ok');
  assert.equal(lineTone('gh run view failed'), 'err');
  assert.equal(lineTone('pass 98 took 3s'), 'dim');
  assert.equal(lineTone('stalled 896'), 'warn');
  assert.equal(lineTone('reviewer reads 901'), '');
});

test('the fold: a ticket walks planned → started → nominated → merged; PR from pr-open, kept by merge', () => {
  const b = fold([
    { kind: 'plan', reason: 'plan-accepted', tickets: ['A', 'B', 'C'], ts: T(0) },
    { kind: 'start', ticket: 'A', actor: 'aaaaaaaa-1111-2222-3333-444444444444', ts: T(1) },
    { kind: 'state', ticket: 'A', status: 'started', why: 'has no candidate', turn: 'the implementer aaaaaaaa-1111-2222-3333-444444444444', ts: T(2) },
  ]);
  assert.equal(b.rows.A.state, 'started');
  assert.equal(b.rows.A.turn, 'implementer aaaaaaaa');
  assert.equal(b.rows.A.why, 'has no candidate');
  assert.equal(b.rows.B.state, 'planned');
  foldEvent(b, { kind: 'nominate', ticket: 'A', ts: T(3) });
  foldEvent(b, { kind: 'pr-open', ticket: 'A', pr: 907, ts: T(4) });
  assert.equal(b.rows.A.state, 'nominated');
  assert.equal(b.rows.A.pr, 907);
  assert.equal(b.rows.A.since, T(3), 'pr-open does not restart the clock of a ticket already in review');
  foldEvent(b, { kind: 'merge', ticket: 'A', pr: 907, ts: T(5) });
  assert.equal(b.rows.A.state, 'merged');
  assert.equal(b.rows.A.since, T(5));
  assert.equal(b.rows.A.turn, '');
  foldEvent(b, { kind: 'state', ticket: 'A', status: 'nominated', why: 'late periodic', turn: 'the reviewer x', ts: T(6) });
  assert.equal(b.rows.A.state, 'merged', 'a merged ticket never goes back');
});

test('since moves when the ticket changes state or hands the turn over — not when only the parenthesis changes', () => {
  const b = fold([
    { kind: 'state', ticket: 'A', status: 'nominated', why: 'w', turn: 'the reviewer r1 (reading)', ts: T(1) },
    { kind: 'state', ticket: 'A', status: 'nominated', why: 'w', turn: 'the reviewer r1 (still reading)', ts: T(2) },
  ]);
  assert.equal(b.rows.A.since, T(1));
  foldEvent(b, { kind: 'state', ticket: 'A', status: 'nominated', why: 'w', turn: 'the implementer i1 (red: suite)', ts: T(3) });
  assert.equal(b.rows.A.since, T(3));
});

test('park / unpark, adopt merged-on-forge, errors (retried vs all), pass, end, and the reset of a fresh state', () => {
  const b = fold([
    { kind: 'plan', reason: 'plan-accepted', tickets: ['A', 'B'], ts: T(0) },
    { kind: 'park', ticket: 'A', reason: 'deadline', ts: T(1) },
    { kind: 'park', ticket: 'B', reason: 'manual-park', detail: 'ticket design', ts: T(1) },
    { kind: 'error', reason: 'port-error-retried', label: 'A ci-preread', ts: T(2) },
    { kind: 'error', reason: 'host-pause-unreadable', ts: T(2) },
    { kind: 'pass', pass: 7, ts: T(2) },
  ]);
  assert.equal(b.rows.A.state, 'parked');
  assert.equal(b.rows.B.why, 'ticket design');
  assert.equal(b.errors, 2);
  assert.equal(b.retried, 1);
  assert.equal(b.passes, 7);
  foldEvent(b, { kind: 'unpark', ticket: 'A', ts: T(3) });
  assert.equal(b.rows.A.state, 'started');
  foldEvent(b, { kind: 'adopt', ticket: 'B', reason: 'merged-on-forge', pr: 12, ts: T(3) });
  assert.deepEqual([b.rows.B.state, b.rows.B.pr], ['merged', 12]);
  foldEvent(b, { kind: 'adopt', ticket: 'A', reason: 'branch-twin', ts: T(3) });
  assert.equal(b.rows.A.state, 'started', 'only an adoption of a merged PR merges');
  foldEvent(b, { kind: 'end', phase: 'settled', reason: 'every-ticket-settled', exit: 0, merged: 2, parked: 0, ts: T(4) });
  foldEvent(b, { kind: 'end', phase: 'exit', reason: 'exit', exit: 0, passes: 7, ts: T(4) });
  foldEvent(b, { kind: 'end', phase: 'release', reason: 'exit', exit: 3, ts: T(4) });
  assert.deepEqual(b.end, { at: T(4), exit: 0, merged: 2, parked: 0, reason: 'every-ticket-settled', pass: null });
  foldEvent(b, { kind: 'pass', pass: 8, ts: T(5) });
  assert.equal(b.end, null, 'a later pass = the run is on again');
  foldEvent(b, { kind: 'plan', reason: 'state-initialised', ts: T(6) });
  assert.deepEqual(b.order, [], 'a fresh state forgets the rows of the run before it');
});

test('foldJournal: reads lines, counts the ones that do not parse, ignores unknown kinds', () => {
  const b = emptyBoard();
  const bad = foldJournal(b, [JSON.stringify({ kind: 'start', ticket: 'A', ts: T(1) }), '{"kind":"sta', 'null', JSON.stringify({ kind: 'weird', ticket: 'Z', ts: T(1) }), ''].join('\n'));
  assert.equal(bad, 2);
  assert.deepEqual(b.order, ['A']);
});

test('boardView: titles, sort (in progress, in review, planned, parked, merged; stable) and the tiles', () => {
  const b = fold([
    { kind: 'plan', reason: 'plan-accepted', tickets: ['1', '2', '3', '4', '5', '6'], ts: T(0) },
    { kind: 'merge', ticket: '1', pr: 10, ts: T(1) },
    { kind: 'state', ticket: '2', status: 'nominated', why: '', turn: '', ts: T(1) },
    { kind: 'state', ticket: '3', status: 'started', why: '', turn: '', ts: T(1) },
    { kind: 'state', ticket: '4', status: 'started', why: '', turn: '', ts: T(1) },
    { kind: 'park', ticket: '5', reason: 'deadline', ts: T(1) },
    { kind: 'error', reason: 'x-retried', ts: T(1) },
  ]);
  const v = boardView(b, { '1': 'one', '3': 'three' });
  assert.deepEqual(v.rows.map((r) => r.ticket), ['3', '4', '2', '6', '5', '1']);
  assert.deepEqual(v.rows.map((r) => r.title), ['three', '', '', '', '', 'one']);
  assert.deepEqual([v.total, v.merged, v.inReview, v.inProgress, v.parked, v.retried], [6, 1, 1, 2, 1, 1]);
});

test('parsePlanTitles tolerates garbage', () => {
  assert.deepEqual(parsePlanTitles('{"tickets":[{"id":"A","title":"a"},{"id":7,"title":"x"},{"id":"B"}]}'), { A: 'a' });
  assert.deepEqual(parsePlanTitles('not json'), {});
  assert.deepEqual(parsePlanTitles('{"tickets":3}'), {});
});

test('shortTurn / ago', () => {
  assert.equal(shortTurn('the implementer f7baa7a0-ab24-4408-8445-9f992a7f6857 (red: suite)'), 'implementer f7baa7a0 (red: suite)');
  assert.equal(shortTurn('CI / the forge (the loop merges when green)'), 'CI / the forge (the loop merges when green)');
  const now = '2026-12-15T12:00:00.000Z';
  assert.equal(ago('2026-12-15T11:59:30.000Z', now), '30 s');
  assert.equal(ago('2026-12-15T11:30:00.000Z', now), '30 min');
  assert.equal(ago('2026-12-15T08:53:00.000Z', now), '3 h 07');
  assert.equal(ago('2026-12-10T12:00:00.000Z', now), '5 d');
  assert.equal(ago(null, now), '');
  assert.equal(ago('2026-12-15T13:00:00.000Z', now), '0 s', 'a clock skew never prints a negative');
});

test('every transition the loop and the verbs journal moves the row the way the state moved the ticket', () => {
  const b = fold([
    { kind: 'plan', reason: 'plan-accepted', tickets: ['A', 'B', 'C', 'D', 'E'], ts: T(0) },
    { kind: 'park', ticket: 'B', reason: 'upstream-parked', cause: 'upstream', upstream: 'A', by: 'cascade', detail: 'blocked by A', ts: T(1) },
    { kind: 'adopt', ticket: 'A', reason: 'merged-outside-the-loop', ts: T(1) }, // reconcile at a (re)start finds a merge made by hand
    { kind: 'command', ticket: 'C', reason: 'state-set', keys: ['status', 'mergedAccepted'], status: 'merged', ts: T(1) }, // state set --status merged --accept-merged
    { kind: 'drop', ticket: 'D', reason: 'nothing-to-change-verified', ts: T(1) },
    { kind: 'reopen', ticket: 'B', reason: 'refused', pr: 3, ts: T(2) },
    { kind: 'start', ticket: 'E', actor: 'e1e1e1e1-0000-0000-0000-000000000000', ts: T(1) },
  ]);
  assert.deepEqual(['A', 'B', 'C', 'D', 'E'].map((t) => b.rows[t].state), ['merged', 'parked', 'merged', 'dropped', 'started']);
  assert.equal(b.rows.B.why, 'blocked by A');
  foldEvent(b, { kind: 'park', ticket: 'D', reason: 'deadline', ts: T(3) });
  assert.equal(b.rows.D.state, 'dropped', 'dropped is final, like merged');
  foldEvent(b, { kind: 'unpark', ticket: 'B', reason: 'upstream-released', by: 'cascade', ts: T(3) });
  assert.equal(b.rows.B.state, 'started');
});

test('the pass that ends the run closes with its own `pass` event AFTER `end settled`: the counts stay; the next pass of a run led again clears them', () => {
  const b = fold([
    { kind: 'plan', reason: 'plan-accepted', tickets: ['A'], ts: T(0) },
    { kind: 'merge', ticket: 'A', pr: 1, ts: T(1) },
    { kind: 'end', phase: 'settled', reason: 'every-ticket-settled', exit: 0, merged: 1, parked: 0, pass: 35, ts: T(2) },
    { kind: 'pass', pass: 35, step: 'pass-end', ts: T(2) },
    { kind: 'end', phase: 'exit', reason: 'exit', exit: 0, passes: 35, pass: 35, ts: T(2) },
  ]);
  assert.deepEqual([b.end?.merged, b.end?.parked], [1, 0]);
  foldEvent(b, { kind: 'pass', pass: 1, ts: T(9) });
  assert.equal(b.end, null);
});

test('after the run ended, nobody has the turn: the loop-only line of a row still open is blank (a row parked behind an upstream is parked, not « waits for CONNECT »)', () => {
  const b = fold([
    { kind: 'plan', reason: 'plan-accepted', tickets: ['A', 'B'], ts: T(0) },
    { kind: 'state', ticket: 'A', status: 'started', why: 'is not nominated (no PR)', turn: 'waits for CONNECT from B (not reviewed yet)', ts: T(1) },
    { kind: 'state', ticket: 'B', status: 'started', why: 'w', turn: 'the implementer b1b1b1b1-0000-0000-0000-000000000000', ts: T(1) },
    { kind: 'end', phase: 'exit', reason: 'exit', exit: 1, passes: 3, ts: T(2) },
  ]);
  assert.deepEqual([b.rows.A.turn, b.rows.B.turn], ['', '']);
  assert.equal(b.rows.A.why, 'is not nominated (no PR)', 'a fact about the ticket stays');
});

test('a journal of the build before the cascade events: `end settled` says parked 2, one row folds parked → the one open row is the missing park (counts add up); anything else is not guessed', () => {
  const evs = [
    { kind: 'plan', reason: 'plan-accepted', tickets: ['A', 'B', 'C'], ts: T(0) },
    { kind: 'merge', ticket: 'C', pr: 9, ts: T(1) },
    { kind: 'state', ticket: 'B', status: 'started', why: 'is not nominated (no PR)', turn: 'waits for CONNECT from A (not reviewed yet)', ts: T(1) },
    { kind: 'park', ticket: 'A', reason: 'same-situation', cause: 'situation', ts: T(2) },
    { kind: 'end', phase: 'settled', reason: 'every-ticket-settled', exit: 3, merged: 1, parked: 2, ts: T(3) },
  ];
  const b = fold(evs);
  assert.deepEqual(['A', 'B', 'C'].map((t) => b.rows[t].state), ['parked', 'parked', 'merged']);
  assert.equal(boardView(b, {}).parked, 2);
  assert.equal(b.rows.B.turn, '');
  const wrong = fold(evs.map((e) => (e.kind === 'end' ? { ...e, parked: 1 } : e))); // 1 parked + 1 merged = 2 of 3: the counts do not say what B is
  assert.equal(wrong.rows.B.state, 'started');
});
