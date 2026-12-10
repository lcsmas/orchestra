// #142 — the pure re-parent-run decision, tested with explicit must-PASS and
// must-FAIL arms (each names the mutant that reddens it). The effectful
// orchestration (`reconcileRunAfterReparent`, workspaces.ts) cannot load under
// `node --test` (Electron/store seam), so the honest end-to-end arm lives in the
// rig + VERIFY-G's packaged drive; this file pins the DECISION so a change to it
// is caught here, and a source-binding test (reparent-run-binding.test.ts) proves
// the handlers actually call the reconcile.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideReparentAction,
  type ReparentCandidate,
} from './reparent-run.ts';

const LIVE = (over: Partial<ReparentCandidate> = {}): ReparentCandidate => ({
  oldAnchorId: 'run-old',
  newAnchorId: 'run-new',
  live: true,
  ...over,
});

// ── G3/G5 core: anchor CHANGED is the necessary condition ────────────────────

test('anchor UNCHANGED → noop, even with a live session (no gratuitous restart)', () => {
  // must-FAIL for a mutant that drops the oldAnchor===newAnchor short-circuit and
  // restarts unconditionally: it would return 'restart' here and interrupt a
  // conversation whose run did not move.
  const a = decideReparentAction(LIVE({ oldAnchorId: 'r', newAnchorId: 'r' }), false);
  assert.deepEqual(a, { kind: 'noop' });
  // …and the no-restart variant is still a noop (nothing to mark stale).
  assert.deepEqual(
    decideReparentAction(LIVE({ oldAnchorId: 'r', newAnchorId: 'r' }), true),
    { kind: 'noop' },
  );
});

test('anchor changed + COLD workspace → notice-only (no restart / no stale marker)', () => {
  // must-FAIL for a mutant that ignores `live` and always restarts: it would try
  // to restart a workspace with no live session (a needless relaunch), or mark a
  // cold workspace stale (a false block on a session that will re-read the env at
  // its next launch anyway).
  assert.deepEqual(decideReparentAction(LIVE({ live: false }), false), { kind: 'notice-only' });
  // noRestart must NOT downgrade a cold workspace to mark-stale — there is no live
  // session holding the old run, so there is nothing to block.
  assert.deepEqual(decideReparentAction(LIVE({ live: false }), true), { kind: 'notice-only' });
});

test('anchor changed + LIVE + restart allowed → restart (G3/G5 default path)', () => {
  // must-FAIL for a mutant that swaps the noRestart branches: it would mark stale
  // when a restart was allowed, leaving a live session on the old run.
  assert.deepEqual(decideReparentAction(LIVE(), false), { kind: 'restart' });
});

test('anchor changed + LIVE + --no-restart → mark-stale (G4 refusal path)', () => {
  // must-FAIL for a mutant that ignores noRestart and always restarts: G4 requires
  // the session to be LEFT on the old run and marked stale, not silently moved.
  assert.deepEqual(decideReparentAction(LIVE(), true), { kind: 'mark-stale' });
});

// ── #379 / ADR 0008 — a session the HOST answers per call needs neither the restart nor the stale state ──

test('#379 anchor changed + LIVE + a host key → host-resolved, whatever --no-restart says (no restart, no stale)', () => {
  // must-FAIL for a mutant that drops the hostAnswers branch: a working promoted OPS would again be restarted (refused mid-turn) → marked stale (#171).
  assert.deepEqual(decideReparentAction(LIVE({ hostAnswers: true }), false), { kind: 'host-resolved' });
  assert.deepEqual(decideReparentAction(LIVE({ hostAnswers: true }), true), { kind: 'host-resolved' });
});

test('#379 hostAnswers never overrides the earlier gates: unchanged anchor stays noop, a COLD workspace stays notice-only', () => {
  // must-FAIL for a mutant that tests hostAnswers FIRST: a cold or unmoved workspace would be reported host-resolved (and get a marker file for nothing).
  assert.deepEqual(decideReparentAction(LIVE({ hostAnswers: true, oldAnchorId: 'r', newAnchorId: 'r' }), false), { kind: 'noop' });
  assert.deepEqual(decideReparentAction(LIVE({ hostAnswers: true, live: false }), false), { kind: 'notice-only' });
});

test('#379 a keyless live session (pre-#379 keeper) keeps today\'s restart / mark-stale behaviour', () => {
  assert.deepEqual(decideReparentAction(LIVE({ hostAnswers: false }), false), { kind: 'restart' });
  assert.deepEqual(decideReparentAction(LIVE({ hostAnswers: false }), true), { kind: 'mark-stale' });
  assert.deepEqual(decideReparentAction(LIVE(), false), { kind: 'restart' }, 'absent = keyless');
});
