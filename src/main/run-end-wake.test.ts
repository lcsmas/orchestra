// #788 rules 1 + 2 on a REAL bus: the loop's run is marked ended (`closeRunsCoordinatedBy`, what the host's `end` op calls) ⇒ its members are pending for nobody; a lot every message of which a `check` showed is not ordered again by the #183 bound.
// The v413 OFF-2 shape: member checked lot 287, never acked it, « 0 new message(s), 4 not acked » — 338 wakes in 28 h.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openBus, send, check, type BusDb } from './bus.ts';
import { startRun } from './bus-runs.ts';
import { closeRunsCoordinatedBy, closedRunIds, reconcileRunClosure, reopenRunsCoordinatedBy } from './bus-run-close.ts';
import { readPendingReaders } from './bus-wake.ts';
import { REWAKE_BOUND_MS, decideWake, type ReaderSessionState } from '../shared/bus-wake.ts';
import { DEFAULT_BUS_SWITCHES } from '../shared/bus-switches.ts';

const RUN = 'run-loop-end';
const MEMBER = 'ws-member';
const SESSION: ReaderSessionState = { reader: MEMBER, wakeable: true } as ReaderSessionState;
const here = path.dirname(fileURLToPath(import.meta.url));

function tmpBus(t: { after: (fn: () => void) => void }): BusDb {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'orchestra-runend-test-'));
  const db = openBus(path.join(dir, 'bus.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });
  startRun(db, { id: RUN, kind: 'vague', coordinator: RUN }, { ...DEFAULT_BUS_SWITCHES, wake: true });
  return db;
}
const order = (db: BusDb, body: string) => send(db, { runId: RUN, sender: RUN, kind: 'status', body, recipient: MEMBER });
const state = (db: BusDb) => readPendingReaders(db, [{ reader: MEMBER, runId: RUN }])[0];

test('R2 a lot the member CHECKED and never acked (0 new, 4 not acked) is not ordered again 5 min, 1 h, 28 h later; a message that arrives is', (t) => {
  const db = tmpBus(t);
  for (let i = 0; i < 4; i++) order(db, `CONNECT ${i}`);
  check(db, RUN, MEMBER); // the member saw the lot and answered « nothing new » without acking
  const p = state(db);
  assert.deepEqual([p.wakeSummary!.newCount, p.wakeSummary!.unackedCount], [0, 4]);
  const t0 = Date.now();
  const prev = { reader: MEMBER, wokeThroughSeq: p.pendingThroughSeq, wokeLotSeq: p.pendingThroughSeq, wokeGateSeq: 0, wokeRunId: RUN, lastWakeAt: t0 } as never;
  for (const min of [5, 6, 60, 28 * 60]) assert.equal(decideWake(p, SESSION, prev, true, false, undefined, t0 + min * 60_000).kind, 'skip', `no wake at +${min} min`);
  order(db, 'CONNECT 5'); // something new
  const q = state(db);
  assert.deepEqual([q.wakeSummary!.newCount, q.wakeSummary!.unackedCount], [1, 5]);
  assert.equal(decideWake(q, SESSION, prev, true, false, undefined, t0 + REWAKE_BOUND_MS + 1).kind, 'fire', 'the new order wakes it at the bound');
});

test('R1 the run marked ended: its member is pending for nobody (the sweep wakes none), whatever it left unacked; the run led again is pending again', (t) => {
  const db = tmpBus(t);
  order(db, 'CONNECT a');
  assert.equal(state(db).pending, true);
  assert.deepEqual(closeRunsCoordinatedBy(db, [RUN]), [RUN], 'what the host `end` op calls');
  const p = state(db);
  assert.equal(p.pending, false, 'a member of an ended run has nothing pending');
  assert.equal(decideWake(p, SESSION, undefined, true).kind, 'skip');
  assert.deepEqual(reopenRunsCoordinatedBy(db, [RUN]), [RUN], 'what the host `begin` op calls');
  assert.equal(state(db).pending, true);
});

test('R1 the production wiring: `end` closes the run on the bus, `begin` reopens it (source pin — the Electron-only module cannot load here)', () => {
  const src = fs.readFileSync(path.join(here, 'fanout-acceptance-wiring.ts'), 'utf8');
  assert.match(src, /closeRun: \(run\) => \{ const db = getBus\(\); if \(db\) closeRunsCoordinatedBy\(db, \[run\]\); \}/);
  assert.match(src, /reopenRun: \(run\) => \{ const db = getBus\(\); if \(db\) reopenRunsCoordinatedBy\(db, \[run\]\); \}/);
});

test('R1 the app-start reconcile never reopens a run the loop ended (its coordinator, the no-agent workspace, is still live): `keepClosed`; every other closed run of a live coordinator is reopened as before', (t) => {
  const db = tmpBus(t);
  closeRunsCoordinatedBy(db, [RUN]);
  assert.deepEqual(reconcileRunClosure(db, () => 'live', Date.now(), (run) => run === RUN), { closed: [], reopened: [] });
  assert.ok(closedRunIds(db).has(RUN), 'still closed');
  assert.deepEqual(reconcileRunClosure(db, () => 'live'), { closed: [], reopened: [RUN] }, 'without the mark: the #437 rule');
});

test('R1 the production wiring of the reaper (source pin — Electron-only modules cannot load here): started at app start, the reconcile is told which runs the loop ended', () => {
  const idx = fs.readFileSync(path.join(here, 'host-services.ts'), 'utf8'); // #455: the host start list
  assert.match(idx, /try \{ startFanoutLoopReaper\(\); \} catch/);
  const wiring = fs.readFileSync(path.join(here, 'fanout-acceptance-wiring.ts'), 'utf8');
  assert.match(wiring, /export function startFanoutLoopReaper\(\): void \{[\s\S]*reapDeadLoops\(\{[\s\S]*closeRun: \(run\) => \{ const db = getBus\(\); if \(db\) closeRunsCoordinatedBy\(db, \[run\]\); \},[\s\S]*setInterval\(look, LOOP_REAP_EVERY_MS\)\.unref\(\);/);
  const ws = fs.readFileSync(path.join(here, 'workspaces.ts'), 'utf8');
  assert.match(ws, /reconcileRunClosureFromStore\(db, \(id\) => store\.getWorkspace\(id\), store\.workspaces\.length, \(run\) => \{ try \{ return readLoopState\(orchestraHome\(\), run\)\?\.loop\.ended != null;/);
});
