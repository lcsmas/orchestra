// #977 — the phase of a Boucle on its no-agent workspace's row: différée / en cours N/M / terminée / arrêtée, read from the run's JOURNAL (never the log, never the record) + whether the command process is alive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fanoutLoopPhase, emptyBoard, foldEvent, boardView } from './noagent-pane.ts';

const T = (m: number): string => new Date(Date.parse('2026-12-18T10:00:00Z') + m * 60_000).toISOString();
const fold = (evs: Array<Record<string, unknown>>) => { const b = emptyBoard(); for (const e of evs) foldEvent(b, e); return b; };
const start = (extra: Record<string, unknown> = {}) => ({ kind: 'deferred', phase: 'start', reason: 'conditions', ts: T(0), notBefore: '2026-12-21T09:07:00.000Z', afterClosed: [965], since: T(0), ...extra });
const check = (m: number, open: number[], dateHeld = false) => ({ kind: 'deferred', phase: 'check', reason: 'waiting', ts: T(m), dateHeld, open });
const phase = (b: ReturnType<typeof fold>, running: boolean) => fanoutLoopPhase(b, running, { utc: true });

test('a Boucle that waits reads « différée — <what it waits for> »; only what is still unmet', () => {
  const b = fold([start(), check(5, [965])]);
  assert.deepEqual(phase(b, true), { kind: 'deferred', text: 'différée — 21/12 09:07 + #965 fermé' });
  const dateReached = fold([start(), check(5, [965]), check(10, [965], true)]);
  assert.equal(phase(dateReached, true)!.text, 'différée — #965 fermé');
  assert.equal(phase(fold([start({ afterClosed: [], notBefore: '2026-12-21T09:07:00.000Z' })]), true)!.text, 'différée — 21/12 09:07', 'before the first check: the conditions it started with');
});

test('released: the vague starts — « en cours — N/M fusionnés » from the board (M = the plan\'s tickets)', () => {
  const evs = [start(), check(5, [965]), { kind: 'deferred', phase: 'release', reason: 'conditions-held', ts: T(9) }, { kind: 'plan', reason: 'applied', ts: T(10), tickets: ['A', 'B', 'C'] }];
  assert.equal(phase(fold(evs), true)!.text, 'en cours — 0/3 fusionnés');
  const merged = fold([...evs, { kind: 'merge', ticket: 'A', ts: T(30), pr: 1 }, { kind: 'merge', ticket: 'B', ts: T(31), pr: 2 }]);
  assert.deepEqual(phase(merged, true), { kind: 'running', text: 'en cours — 2/3 fusionnés', merged: ['A', 'B'] });
  assert.equal(phase(fold([{ kind: 'pass', pass: 1, ts: T(1) }]), true)!.text, 'en cours — démarrage', 'a plain Boucle with no plan yet');
});

test('the follow-ups the loop opens are counted apart: the plan\'s total never grows on its own', () => {
  const evs = [{ kind: 'plan', reason: 'applied', ts: T(1), tickets: ['7', '8'] }, { kind: 'merge', ticket: '7', ts: T(2), pr: 1 }, { kind: 'follow-up', ticket: '7-op3', point: 3, about: '7', ts: T(3) }, { kind: 'start', ticket: '7-op3', ts: T(4) }, { kind: 'start', ticket: '7-op4', ts: T(4) }];
  assert.equal(phase(fold(evs), true)!.text, 'en cours — 1/2 fusionnés · corrections 0/2');
  const b = fold([...evs, { kind: 'merge', ticket: '7-op3', ts: T(9), pr: 2 }]);
  assert.equal(phase(b, true)!.text, 'en cours — 1/2 fusionnés · corrections 1/2');
  assert.equal(boardView(b, { 7: 'Export' }).rows.find((r) => r.ticket === '7-op4')!.title, 'Correction 2 : Export');
});

test('an end event = « terminée — <exit reason> »; a pause is told as such; the next start of the process clears it', () => {
  const done = fold([{ kind: 'plan', reason: 'applied', ts: T(1), tickets: ['A'] }, { kind: 'merge', ticket: 'A', ts: T(5), pr: 1 }, { kind: 'end', phase: 'exit', exit: 0, reason: 'all-settled', ts: T(6) }]);
  assert.deepEqual(phase(done, false), { kind: 'done', text: 'terminée — all-settled', merged: ['A'] });
  assert.equal(phase(done, true)!.kind, 'done', 'the process may still be tearing down: the journal said it ended');
  const stalled = fold([{ kind: 'end', phase: 'exit', exit: 3, reason: 'stalled 240 min: A waiting', ts: T(6) }]);
  assert.equal(phase(stalled, false)!.text, 'terminée — exit 3: stalled 240 min: A waiting');
  const restarted = fold([{ kind: 'end', phase: 'exit', exit: 4, reason: 'paused: x', ts: T(6) }, start({ ts: T(20), since: T(20), reason: 'resumed', resumed: true })]);
  assert.equal(phase(restarted, true)!.kind, 'deferred', 'a restarted deferred Boucle waits again, it is no longer « terminée »');
});

test('« arrêtée »: the process is gone and the journal never said the end (a kill)', () => {
  assert.deepEqual(phase(fold([start(), check(5, [965])]), false), { kind: 'stopped', text: 'arrêtée' });
  assert.deepEqual(phase(fold([{ kind: 'pass', pass: 3, ts: T(1) }]), false), { kind: 'stopped', text: 'arrêtée' });
});

test('a workspace with no journal has no phase (null = its row stays as it is today)', () => {
  assert.equal(fanoutLoopPhase(null, true), null);
  assert.equal(fanoutLoopPhase(null, false), null);
  assert.equal(boardView(emptyBoard(), {}).total, 0);
});
