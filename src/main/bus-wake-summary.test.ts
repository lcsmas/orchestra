import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openBus, send, check, ack, type BusDb } from './bus.ts';
import { readPendingReaders } from './bus-wake.ts';
import { WAKE_ACK_LINE, buildWakeOrder, coalesceWakeOrderInto, isWakeOrder, wakeOrderRuns, wakeOrderSummary } from '../shared/bus-wake.ts';

// #774 rule 3 — the wake NAMES what waits: « N new message(s), M not acked, oldest at <time> », so an agent never reads « replay » as « nothing new ».
// MUTANT W1: `readPendingReaders` counts only the messages above the outstanding lot (M = N). MUTANT W2: `buildWakeOrder` drops the summary line.
// MUTANT W3: `isWakeOrder` refuses the summary line (the order stops being a wake order: coalescing and the Agent view's wake row break).

const RUN = 'run-S';
const READER = 'ws-member';

function tmpBus(t: { after: (fn: () => void) => void }): BusDb {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-wakesum-test-'));
  const db = openBus(path.join(dir, 'bus.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });
  return db;
}
const order = (db: BusDb, body: string) => send(db, { runId: RUN, sender: 'loop', kind: 'status', body, recipient: READER });
const summaryOf = (db: BusDb) => readPendingReaders(db, [{ reader: READER, runId: RUN }])[0].wakeSummary!;

test('nothing checked yet: every waiting message is new and not acked', (t) => {
  const db = tmpBus(t);
  order(db, 'CONNECT a');
  order(db, 'CONNECT b');
  const s = summaryOf(db);
  assert.equal(s.newCount, 2);
  assert.equal(s.unackedCount, 2);
  assert.ok(s.oldestAt !== null && s.oldestAt <= Date.now());
});

test('the OFF-2 shape: an unacked replayed lot + 2 newer orders — 2 new, 3 not acked, the oldest is the replayed one', (t) => {
  const db = tmpBus(t);
  order(db, 'CONNECT 1');
  check(db, RUN, READER); // the agent saw lot 1 and never acked it
  order(db, 'CONNECT 2');
  order(db, 'CONNECT 3');
  for (const n of [1, 2, 3]) db.prepare('UPDATE messages SET created_at = ? WHERE sequence = ?').run(1_000 * n, n); // distinct clocks: the sends land in one millisecond
  const first = { created_at: 1_000 };
  const s = summaryOf(db);
  assert.equal(s.newCount, 2, 'two messages no check has shown');
  assert.equal(s.unackedCount, 3, 'the replayed one is still not acked');
  assert.equal(s.oldestAt, first.created_at);
});

test('once a check showed everything, none is new but all are still not acked; an ack zeroes both', (t) => {
  const db = tmpBus(t);
  order(db, 'CONNECT 1');
  const lot = check(db, RUN, READER);
  order(db, 'CONNECT 2');
  check(db, RUN, READER);
  assert.deepEqual([summaryOf(db).newCount, summaryOf(db).unackedCount], [0, 2]);
  ack(db, RUN, READER, lot.delivery!.id);
  assert.deepEqual([summaryOf(db).newCount, summaryOf(db).unackedCount], [0, 0]);
});

test('the wake text carries the line and stays a wake order', () => {
  const text = buildWakeOrder(['run-S'], { newCount: 2, unackedCount: 3, oldestAt: Date.parse('2026-12-02T16:01:00Z') });
  assert.match(text, /^lot pending — .*\n2 new message\(s\), 3 not acked, oldest at 2026-12-02T16:01:00\.000Z\norchestra bus check --run run-S\nthen ack each lot you answered.*orchestra bus ack <lot-id>/);
  assert.equal(isWakeOrder(text), true);
  assert.deepEqual(wakeOrderRuns(text), ['run-S']);
  assert.equal(wakeOrderSummary(text), '2 new message(s), 3 not acked, oldest at 2026-12-02T16:01:00.000Z');
  // a summary alone names no run: not an order
  assert.equal(isWakeOrder(text.split('\n').slice(0, 2).join('\n')), false);
  // the pre-#774 shape is unchanged
  assert.equal(buildWakeOrder(['run-S']), `lot pending — run the check command(s) below, then ack each lot:\norchestra bus check --run run-S\n${WAKE_ACK_LINE}`); // #788: the ack command ends every order
  assert.equal(wakeOrderSummary(buildWakeOrder(['run-S'])), null);
});

test('coalescing two wake orders keeps the newest count', () => {
  const a = buildWakeOrder(['run-A'], { newCount: 1, unackedCount: 1, oldestAt: 1000 });
  const b = buildWakeOrder(['run-B'], { newCount: 2, unackedCount: 3, oldestAt: 1000 });
  const m = coalesceWakeOrderInto(b, [a])!;
  assert.deepEqual(wakeOrderRuns(m.mergedText), ['run-A', 'run-B']);
  assert.match(wakeOrderSummary(m.mergedText)!, /^2 new message\(s\), 3 not acked/);
});

// ── the RECEIPT of one message (rule 4's bus half) ───────────────────────────────────────────────────────────────
import { ackedThrough } from './bus.ts';
test('ackedThrough: false until the member acks the lot that holds the message, true after; null for a message that does not exist', (t) => {
  const db = tmpBus(t);
  const s1 = order(db, 'CONNECT 1');
  assert.equal(ackedThrough(db, READER, s1), false, 'never checked');
  const lot = check(db, RUN, READER);
  assert.equal(ackedThrough(db, READER, s1), false, 'shown but not acked: the receipt is the ACK');
  const s2 = order(db, 'CONNECT 2');
  ack(db, RUN, READER, lot.delivery!.id);
  assert.equal(ackedThrough(db, READER, s1), true);
  assert.equal(ackedThrough(db, READER, s2), false, 'a newer message is not acked by the older lot');
  assert.equal(ackedThrough(db, 'ws-other', s1), false, 'the receipt is per reader');
  assert.equal(ackedThrough(db, READER, 9999), null);
});

// ── the sweep's wake carries the line ────────────────────────────────────────────────────────────────────────────
import { sweepBusWake, setWakeRoster, setWakeDeliver, __setBusReaderForTests, __resetBusWakeForTests, __freezeSwitchForTests } from './bus-wake.ts';
test('the sweep wakes a reader with an order that names what waits (2 new, 3 not acked behind a replayed lot)', async (t) => {
  const db = tmpBus(t);
  t.after(() => __resetBusWakeForTests());
  const wakes: string[] = [];
  __resetBusWakeForTests();
  __setBusReaderForTests(() => db);
  setWakeRoster(() => [{ reader: READER, wakeable: true, runId: RUN }]);
  setWakeDeliver(async (_r, text) => { wakes.push(text); return true; });
  __freezeSwitchForTests(true);
  order(db, 'CONNECT 1');
  check(db, RUN, READER);
  order(db, 'CONNECT 2');
  order(db, 'CONNECT 3');
  await sweepBusWake();
  assert.equal(wakes.length, 1);
  assert.equal(isWakeOrder(wakes[0]), true);
  assert.match(wakes[0], /\n2 new message\(s\), 3 not acked, oldest at \d{4}-\d\d-\d\dT[\d:.]+Z\n/);
  assert.deepEqual(wakeOrderRuns(wakes[0]), [RUN]);
});
