// #134 (LEAD ruling D1) — starting + FREEZING the bus run at the NEAREST
// COORDINATOR, tested against a REAL SQLite bus by driving the REAL
// `maybeStartRunAtAnchor` + the REAL nearest-orchestrator resolvers.
//
// The whole point of D1: the OPS gets its OWN run (nested under the LEAD via
// parent_run_id), so a flip freezes PER WAVE, not once for the LEAD's lifetime.
// These arms build the AnchorInfo exactly as `resolveAnchorInfo` does (from the
// pure resolvers driven here) and start the run against a real `openBus` DB.
//
// `workspaces.ts` is un-importable under `node --test` (its `./platform`
// dir-import), so the anchor decision is pure exports (`nearestCoordinatorId` /
// `parentCoordinatorId`, wave-run-id.ts) and the effect is a platform-free fn
// (`maybeStartRunAtAnchor`) driven for real — never a re-implementation.
//
// Every claim carries its must-FAIL twin, driven in-process (carry-forward 1).
// THE D1 must-FAIL: the tree-root (walkToRootId) model would put a member on the
// LEAD's old run and read the STALE flip value — the arm below reddens on it.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openBus, type BusDb } from './bus.ts';
import { startRun, getRun, runFlags, refreezeRun, refreezeMissionRun } from './bus-runs.ts';
import {
  maybeStartRunAtAnchor,
  isParentless,
  startRunsForParentless,
  type BusRunAnchorDeps,
  type AnchorInfo,
} from './bus-run-anchor.ts';
import {
  nearestCoordinatorId,
  parentCoordinatorId,
  walkToRootId,
  type WaveNode,
} from './wave-run-id.ts';
import { DEFAULT_BUS_SWITCHES, BUS_MECHANISMS, type BusSwitches } from '../shared/bus-switches.ts';

function tmpDb(): { db: BusDb; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'bus-run-anchor-134-'));
  return { db: openBus(path.join(dir, 'bus.sqlite')), dir };
}
function cleanup(db: BusDb | null, dir: string) {
  try {
    db?.close();
  } catch {
    /* already closed */
  }
  rmSync(dir, { recursive: true, force: true });
}

const ALL_OFF: BusSwitches = { ...DEFAULT_BUS_SWITCHES };
function switches(over: Partial<BusSwitches>): BusSwitches {
  return { ...ALL_OFF, ...over };
}

function lookupOf(nodes: WaveNode[]): (id: string) => WaveNode | undefined {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return (id) => byId.get(id);
}

/** Build AnchorInfo exactly as `resolveAnchorInfo` does — from the REAL
 *  resolvers — so this rig drives the shipped anchor semantics, not a copy. */
function anchorInfoOf(ws: WaveNode, lookup: (id: string) => WaveNode | undefined): AnchorInfo {
  const anchorId = nearestCoordinatorId(ws, lookup);
  const anchorWs = anchorId === ws.id ? ws : lookup(anchorId);
  const isOrch = anchorWs
    ? anchorWs.delegates === true || anchorWs.ownsRun === true
    : false;
  return {
    wsId: ws.id,
    anchorId,
    anchorCoordinates: isOrch,
    anchorOwnsRun: isOrch || (anchorId === ws.id && isParentless(ws, lookup)),
    parentRunId: anchorWs ? parentCoordinatorId(anchorWs, lookup) : null,
  };
}

/** Deps wired to a real bus + a mutable live-switch box, with a warn spy. */
function deps(db: BusDb | null, live: { v: BusSwitches }): BusRunAnchorDeps & { warns: string[] } {
  const warns: string[] = [];
  return {
    getBus: () => db,
    startRun,
    getRun,
    refreezeRun,
    getLiveSwitches: () => live.v,
    warn: (m) => warns.push(m),
    warns,
  };
}

// The topology: LEAD (coordinator) → OPS (promoted worktree) → IMPL (member).
const LEAD: WaveNode = { id: 'lead', kind: 'scratch', delegates: true };
const OPS: WaveNode = { id: 'ops', parentId: 'lead', kind: 'worktree', ownsRun: true };
const IMPL: WaveNode = { id: 'impl', parentId: 'ops', kind: 'worktree' };
const WAVE = lookupOf([LEAD, OPS, IMPL]);

// ─── G3 — a run row is created (and frozen) AT THE ANCHOR ────────────────────

test('G3 — a coordinator launch creates its run row frozen from live switches', () => {
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ liveness: true }) };
    const d = deps(db, live);
    assert.equal(getRun(db, 'ops'), null, 'no OPS run row before it launches');

    const row = maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));
    assert.ok(row, 'the OPS creates its run row');
    assert.equal(row.id, 'ops');
    assert.equal(row.coordinator, 'ops');
    assert.equal(row.parent_run_id, 'lead', 'D1: nested under the LEAD');
    assert.equal(row.flags.liveness, true, 'frozen liveness=ON from live');
    assert.equal(runFlags(db, 'ops').liveness, true);

    // must-FAIL TWIN: no real startRun (the reproduced defect) → no row.
    const { db: db2, dir: dir2 } = tmpDb();
    try {
      const noop: BusRunAnchorDeps = { ...deps(db2, live), startRun: (() => ({}) as never) };
      maybeStartRunAtAnchor(noop, anchorInfoOf(OPS, WAVE));
      assert.equal(getRun(db2, 'ops'), null, 'CONTROL: without a real startRun the row is ABSENT');
    } finally {
      cleanup(db2, dir2);
    }
  } finally {
    cleanup(db, dir);
  }
});

// ─── G5 — a MEMBER shares the anchor run; lazily creates a missing OPS row ────

test('G5 — a member launch anchors on the OPS run and lazily creates it if missing', () => {
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ wake: true }) };
    const d = deps(db, live);
    // The OPS row does NOT exist yet; the MEMBER launches first (lazy path).
    const row = maybeStartRunAtAnchor(d, anchorInfoOf(IMPL, WAVE));
    assert.ok(row, 'the member lazily created the OPS run row');
    assert.equal(row.id, 'ops', 'D1: the member anchors on the OPS, not the LEAD, not itself');
    assert.equal(row.parent_run_id, 'lead', 'and the lazily-created OPS row nests under the LEAD');
    assert.equal(getRun(db, 'impl'), null, 'NO run row keyed on the member id');
    assert.equal(getRun(db, 'lead'), null, 'and the member did NOT create the LEAD row');
    assert.equal(runFlags(db, 'ops').wake, true, 'the member reads the OPS frozen flags');

    // must-FAIL TWIN (the D1 defect): the tree-root model would anchor the member
    // on the LEAD. Prove the resolver DISAGREES with walkToRootId here.
    assert.notEqual(
      nearestCoordinatorId(IMPL, WAVE),
      walkToRootId(IMPL, WAVE),
      'nearest-orchestrator (ops) MUST differ from tree-root (lead) — the D1 fix',
    );
    assert.equal(walkToRootId(IMPL, WAVE), 'lead', 'the tree-root mutant would use lead');
  } finally {
    cleanup(db, dir);
  }
});

// ─── G4 — the FREEZE (T118.2) + D1 nested promote-after-flip ─────────────────

test('G4 D1 — a member is anchored on its OPS run, NOT the LEAD (tree-root mutant reddens)', () => {
  const { db, dir } = tmpDb();
  try {
    // The discriminating D1 property is the ANCHOR RESOLUTION, independent of the
    // flag values: a member's run is its OPS, never the LEAD. To make the arm
    // detect a tree-root regression by the FLAG a member would read, give the two
    // runs DIFFERENT frozen values: LEAD frozen wake=OFF, OPS frozen wake=ON. A
    // correct member reads the OPS (ON); a tree-root mutant reads the LEAD (OFF).
    //
    // NOTE the mission is a SEPARATE topology here (LEAD with NO child promoted in
    // the same step), so D1b's wave-boundary re-freeze does not fire: we start the
    // LEAD, flip, then start the OPS as its own wave. D1b re-freezes the mission
    // to the new value — which is asserted in G4b — so here we assert the ANCHOR,
    // not "LEAD keeps old".
    const live = { v: switches({ wake: false }) };
    const d = deps(db, live);
    maybeStartRunAtAnchor(d, anchorInfoOf(LEAD, WAVE)); // mission frozen OFF
    live.v = switches({ wake: true });
    maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE)); // OPS wave frozen ON

    assert.equal(runFlags(db, 'ops').wake, true, 'the OPS wave froze the NEW value');

    const memberAnchor = anchorInfoOf(IMPL, WAVE);
    assert.equal(memberAnchor.anchorId, 'ops', 'D1: the member anchors on the OPS, not the LEAD');
    assert.equal(runFlags(db, memberAnchor.anchorId).wake, true, 'member reads the OPS wake=ON');

    // must-FAIL TWIN: the tree-root mutant anchors the member on the LEAD run.
    // D1b re-froze the LEAD to ON when the OPS started, so to make this arm
    // reddenable we compare the ANCHOR IDS themselves (the load-bearing D1 fix):
    // nearest-orchestrator (ops) MUST differ from tree-root (lead).
    assert.equal(walkToRootId(IMPL, WAVE), 'lead', 'the tree-root mutant would anchor on the LEAD');
    assert.notEqual(
      memberAnchor.anchorId,
      walkToRootId(IMPL, WAVE),
      'nearest-orchestrator (ops) MUST differ from tree-root (lead) — a mutant using the latter reddens',
    );
  } finally {
    cleanup(db, dir);
  }
});

// ─── G4b (D1b) — the MISSION row is re-frozen at each wave boundary ──────────

test('G4b — starting a NEW OPS re-freezes the LEAD mission row to the latest flip', () => {
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ wake: false }) };
    const d = deps(db, live);
    // The LEAD mission starts frozen wake=OFF.
    maybeStartRunAtAnchor(d, anchorInfoOf(LEAD, WAVE));
    assert.equal(runFlags(db, 'lead').wake, false);

    // Human flips wake ON; the LEAD then promotes/starts a new OPS (wave boundary).
    live.v = switches({ wake: true });
    maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));

    // D1b: the mission row is RE-FROZEN to the new value, so the LEAD's plain
    // children spawned now track the latest flip.
    assert.equal(runFlags(db, 'lead').wake, true, 'the mission row was re-frozen to the flipped value');
    // And the new OPS wave froze the same new value on its OWN row.
    assert.equal(runFlags(db, 'ops').wake, true);

    // must-FAIL TWIN: with the re-freeze REMOVED, the mission stays stale OFF.
    // Prove refreezeRun is load-bearing by driving a deps whose refreezeRun is a
    // no-op and showing the mission would NOT track the flip.
    const { db: db2, dir: dir2 } = tmpDb();
    try {
      const live2 = { v: switches({ wake: false }) };
      const noRefreeze = { ...deps(db2, live2), refreezeRun: () => false };
      maybeStartRunAtAnchor(noRefreeze, anchorInfoOf(LEAD, WAVE));
      live2.v = switches({ wake: true });
      maybeStartRunAtAnchor(noRefreeze, anchorInfoOf(OPS, WAVE));
      assert.equal(runFlags(db2, 'lead').wake, false, 'CONTROL: no re-freeze ⇒ mission stays STALE OFF');
    } finally {
      cleanup(db2, dir2);
    }
  } finally {
    cleanup(db, dir);
  }
});

test('G4b × #324 (LEAD Q17 option A) — the wave-boundary re-freeze takes every flip EXCEPT memoryCap: an already-open mission frozen OFF stays OFF while the new OPS freezes the live default ON', () => {
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ wake: false, memoryCap: false }) };
    const d = deps(db, live);
    maybeStartRunAtAnchor(d, anchorInfoOf(LEAD, WAVE));   // the mission froze BEFORE the default flip: wake OFF, memoryCap OFF
    assert.equal(runFlags(db, 'lead').memoryCap, false);
    // the flip: memory_cap becomes ON by default (and the human also flips wake); the LEAD then launches a new OPS (wave boundary)
    live.v = switches({ wake: true, memoryCap: true });
    maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));
    assert.equal(runFlags(db, 'lead').wake, true, 'control: the re-freeze still tracks the other flips (D1b)');
    assert.equal(runFlags(db, 'lead').memoryCap, false, 'the mission row KEEPS memoryCap OFF — its plain children are not capped under a running fleet');
    assert.equal(runFlags(db, 'ops').memoryCap, true, 'the NEW OPS run froze the live default');
    // a frozen ON stays ON as well (the row keeps whatever it froze at creation)
    const live2 = { v: switches({ memoryCap: true }) };
    const { db: db2, dir: dir2 } = tmpDb();
    try {
      const d2 = deps(db2, live2);
      maybeStartRunAtAnchor(d2, anchorInfoOf(LEAD, WAVE));
      live2.v = switches({ memoryCap: false });
      maybeStartRunAtAnchor(d2, anchorInfoOf(OPS, WAVE));
      assert.equal(runFlags(db2, 'lead').memoryCap, true, 'a mission frozen ON keeps ON when the live setting is later turned off');
    } finally {
      cleanup(db2, dir2);
    }
  } finally {
    cleanup(db, dir);
  }
});

test('G4b × #324 — the D1b call hands refreezeRun the wave keep list (the dep receives it as its 4th argument), so a fake dep sees exactly [memoryCap]', () => {
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ memoryCap: false }) };
    const seen: unknown[][] = [];
    const d = { ...deps(db, live), refreezeRun: (...a: unknown[]) => { seen.push(a); return false; } } as BusRunAnchorDeps;
    maybeStartRunAtAnchor(d, anchorInfoOf(LEAD, WAVE));
    live.v = switches({ memoryCap: true });
    maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));
    assert.equal(seen.length, 1, 'one wave-boundary re-freeze');
    assert.equal(seen[0][1], 'lead');
    assert.deepEqual([...(seen[0][3] as string[])], ['memoryCap'], 'the automatic path passes the keep list');
  } finally {
    cleanup(db, dir);
  }
});

test('G4b F1 — an OPS (vague) row is NEVER re-frozen: byte-identical across a member spawn', () => {
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ liveness: true }) };
    const d = deps(db, live);
    // The OPS wave starts frozen liveness=ON.
    maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));
    const before = JSON.stringify(runFlags(db, 'ops'));

    // Flip mid-wave, then spawn a MEMBER under the OPS — this must NOT re-freeze
    // the OPS row (F1); a member spawn reads the existing row, never re-freezes.
    live.v = switches({ liveness: false, wake: true });
    maybeStartRunAtAnchor(d, anchorInfoOf(IMPL, WAVE));
    const after = JSON.stringify(runFlags(db, 'ops'));
    assert.equal(after, before, 'the OPS (vague) row is byte-identical across a member spawn (F1)');

    // Directly assert refreezeRun REFUSES a vague row even if called explicitly.
    const changed = refreezeRun(db, 'ops', switches({ liveness: false, wake: true }));
    assert.equal(changed, false, 'refreezeRun is a NO-OP on a vague (OPS) row — mission rows only');
    assert.equal(JSON.stringify(runFlags(db, 'ops')), before, 'and the OPS flags are untouched');
  } finally {
    cleanup(db, dir);
  }
});

test('G4b F1 (review-F1) — the LAZY member-spawn creates the OPS row but does NOT re-freeze the mission', () => {
  // The bug review-F1 caught: the lazy path (a MEMBER launches under an OPS whose
  // row does not exist yet) was firing refreezeRun('lead') when it created the OPS
  // row — re-freezing the MISSION on a MEMBER spawn, which D1b explicitly forbids
  // ("re-freeze only at wave boundaries, never on member spawn"). G4b's existing
  // arm missed it because it creates the OPS row FIRST (early-return, lazy path
  // never exercised). This arm drives the lazy path with NO wave boundary between
  // the flip and the member spawn.
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ wake: false }) };
    const d = deps(db, live);
    // Mission starts frozen wake=OFF. The OPS row is deliberately NOT created here.
    maybeStartRunAtAnchor(d, anchorInfoOf(LEAD, WAVE));
    assert.equal(runFlags(db, 'lead').wake, false, 'mission frozen OFF');
    assert.equal(getRun(db, 'ops'), null, 'the OPS row does NOT exist yet (lazy path precondition)');

    // Human flips wake ON. NO wave boundary follows (no OPS spawns-as/promote) —
    // then a MEMBER spawns under the OPS, lazily creating the OPS row.
    live.v = switches({ wake: true });
    const memberAnchor = anchorInfoOf(IMPL, WAVE); // wsId=impl, anchorId=ops (a member launch)
    assert.notEqual(memberAnchor.wsId, memberAnchor.anchorId, 'this IS a member launch (lazy path)');
    maybeStartRunAtAnchor(d, memberAnchor);

    // The lazy path DID nest the OPS: its row + parent_run_id exist.
    assert.ok(getRun(db, 'ops'), 'the lazy member-spawn created the OPS row');
    assert.equal(getRun(db, 'ops')!.parent_run_id, 'lead', 'and nested it under the LEAD');
    // The OPS froze the flipped value (it is a NEW run at the moment of creation).
    assert.equal(runFlags(db, 'ops').wake, true, 'the OPS wave froze the live value at creation');

    // THE F1 ASSERTION: the mission was NOT re-frozen — a member spawn is not a
    // wave boundary. The unfixed code (refreeze on any new nested run) flips this
    // false→true and reddens the arm.
    assert.equal(
      runFlags(db, 'lead').wake,
      false,
      'D1b: the mission is NOT re-frozen on a member spawn (stays its wave-start OFF)',
    );
  } finally {
    cleanup(db, dir);
  }
});

test('G4 — flipping the live switch AFTER a run started does NOT change that run', () => {
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ wake: false }) };
    const d = deps(db, live);
    maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));
    assert.equal(runFlags(db, 'ops').wake, false);
    live.v = switches({ wake: true });
    // Re-launch of the SAME anchor — idempotent, no re-freeze (F1).
    maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));
    assert.equal(runFlags(db, 'ops').wake, false, 'the running OPS run STILL reads its frozen OFF value');
  } finally {
    cleanup(db, dir);
  }
});

// ─── #433 — a top-level workspace owns a mission from birth; a plain child owns none yet ───

test('#433 — a parentless plain workspace starts its MISSION row, frozen from the live switches', () => {
  const { db, dir } = tmpDb();
  try {
    const solo: WaveNode = { id: 'solo', kind: 'worktree' };
    const d = deps(db, { v: switches({ wake: true, memoryCap: true }) });
    const info = anchorInfoOf(solo, lookupOf([solo]));
    assert.equal(info.anchorCoordinates, false, 'a plain solo is not a coordinator');
    assert.equal(info.anchorOwnsRun, true, 'but it is top-level: it owns a run');
    const row = maybeStartRunAtAnchor(d, info);
    assert.equal(row?.kind, 'mission');
    assert.equal(row?.coordinator, 'solo');
    assert.equal(getRun(db, 'solo')?.parent_run_id ?? null, null);
    assert.equal(runFlags(db, 'solo').wake, true, 'the switches froze at birth');
  } finally {
    cleanup(db, dir);
  }
});

test('#433 — a plain workspace WITH a parent starts no row (its run is #434)', () => {
  const { db, dir } = tmpDb();
  try {
    const P: WaveNode = { id: 'p', kind: 'worktree' };
    const C: WaveNode = { id: 'c', parentId: 'p', kind: 'worktree' };
    const info = anchorInfoOf(C, lookupOf([P, C]));
    assert.equal(info.anchorOwnsRun, false);
    assert.equal(maybeStartRunAtAnchor(deps(db, { v: switches({ liveness: true }) }), info), null);
    assert.equal(getRun(db, 'c'), null);
  } finally {
    cleanup(db, dir);
  }
});

test('#433 — a workspace whose parent link dangles (parent deleted) is top-level too', () => {
  const orphan: WaveNode = { id: 'orphan', parentId: 'gone', kind: 'worktree' };
  assert.equal(isParentless(orphan, lookupOf([orphan])), true);
  assert.equal(isParentless({ id: 'k', parentId: 'orphan', kind: 'worktree' }, lookupOf([orphan])), false);
});

test('#433 sweep — only run-less parentless workspaces get a mission; existing rows and plain children are untouched', () => {
  const { db, dir } = tmpDb();
  try {
    const A: WaveNode = { id: 'a', kind: 'worktree' };
    const B: WaveNode = { id: 'b', kind: 'scratch', delegates: true };
    const HAS: WaveNode = { id: 'has', kind: 'worktree' };
    const KID: WaveNode = { id: 'kid', parentId: 'a', kind: 'worktree' };
    const live = { v: switches({ wake: false }) };
    const d = deps(db, live);
    startRun(db, { id: 'has', kind: 'mission', coordinator: 'has' }, switches({ wake: true }));
    live.v = switches({ wake: true });
    const nodes = [A, B, HAS, KID];
    assert.deepEqual(startRunsForParentless(d, nodes, lookupOf(nodes)).sort(), ['a', 'b']);
    assert.equal(getRun(db, 'kid'), null, 'a plain child gets no run from the sweep');
    assert.equal(runFlags(db, 'a').wake, true, 'frozen from the live switches at the sweep');
    assert.deepEqual(startRunsForParentless(d, nodes, lookupOf(nodes)), [], 'idempotent');
  } finally {
    cleanup(db, dir);
  }
});

test('#433 sweep — never re-freezes an existing mission and survives a down bus', () => {
  const { db, dir } = tmpDb();
  try {
    const LEAD: WaveNode = { id: 'lead', kind: 'scratch', delegates: true };
    const S: WaveNode = { id: 's', kind: 'worktree' };
    const live = { v: switches({ wake: false }) };
    startRun(db, { id: 'lead', kind: 'mission', coordinator: 'lead' }, switches({ wake: false }));
    live.v = switches({ wake: true });
    startRunsForParentless(deps(db, live), [LEAD, S], lookupOf([LEAD, S]));
    assert.equal(runFlags(db, 'lead').wake, false, 'an existing mission keeps what it froze');
    assert.deepEqual(startRunsForParentless(deps(null, live), [S], lookupOf([S])), [], 'bus down → nothing, no throw');
  } finally {
    cleanup(db, dir);
  }
});

// ─── #156 — the FLAT-mission gap D1b leaves, and the refreeze that closes it ──

test('#156 — a FLAT mission (plain children only, no sub-OPS) NEVER re-freezes via D1b', () => {
  const { db, dir } = tmpDb();
  try {
    // A FLAT coordinator: a top-level coordinator whose only descendants are
    // PLAIN members (no promoted sub-OPS). Its children never cross D1b's wave
    // boundary (`anchor.wsId === anchor.anchorId` WITH a parent), so nothing ever
    // re-freezes the mission after its first anchor. This is the live bloc2 case.
    const FLAT: WaveNode = { id: 'flat-mission', kind: 'scratch', delegates: true };
    const MEMBER: WaveNode = { id: 'plain-child', parentId: 'flat-mission', kind: 'worktree' };
    const FLAT_WAVE = lookupOf([FLAT, MEMBER]);

    const live = { v: switches({ liveness: false, wake: false }) };
    const d = deps(db, live);

    // The mission launches, freezing all-OFF.
    maybeStartRunAtAnchor(d, anchorInfoOf(FLAT, FLAT_WAVE));
    assert.equal(runFlags(db, 'flat-mission').liveness, false, 'mission froze liveness OFF');

    // Human flips liveness + wake ON. Then a PLAIN member spawns — the only launch
    // a flat mission ever sees. Its anchor is the mission itself (nearest
    // coordinator), and it is a MEMBER launch (wsId !== anchorId), so D1b does NOT
    // fire (it fires only when `anchor.parentRunId && wsId === anchorId`).
    live.v = switches({ liveness: true, wake: true });
    const memberAnchor = anchorInfoOf(MEMBER, FLAT_WAVE);
    assert.equal(memberAnchor.anchorId, 'flat-mission', 'the member anchors on the flat mission');
    assert.equal(memberAnchor.parentRunId, null, 'the mission is top-level — no parent run');
    maybeStartRunAtAnchor(d, memberAnchor);

    // THE GAP: the mission is STILL frozen all-OFF. No shipped anchor path flipped
    // it — a flat mission can never pick up the liveness+wake flip.
    assert.equal(
      runFlags(db, 'flat-mission').liveness,
      false,
      '#156: the flat mission stays STALE OFF — D1b never fires for a flat orchestrator',
    );
    assert.equal(runFlags(db, 'flat-mission').wake, false);

    // #156 — the ADMIN refreeze closes the gap: children idle, take the live
    // switches, flip the mission row (driving the REAL refreezeMissionRun).
    const outcome = refreezeMissionRun(db, 'flat-mission', live.v, { hasLiveChild: false });
    assert.equal(outcome, 'refrozen', 'the admin refreeze re-froze the flat mission');
    assert.equal(runFlags(db, 'flat-mission').liveness, true, 'now it picks up liveness');
    assert.equal(runFlags(db, 'flat-mission').wake, true, 'and wake');
  } finally {
    cleanup(db, dir);
  }
});

// ─── D1 (bus never blocks a spawn) ───────────────────────────────────────────

test('D1 — a null bus returns null and never throws', () => {
  const d = deps(null, { v: switches({ liveness: true }) });
  let row: unknown;
  assert.doesNotThrow(() => {
    row = maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));
  });
  assert.equal(row, null);
});

test('D1 — a THROWING startRun is caught, logged, and returns null', () => {
  const { db, dir } = tmpDb();
  try {
    const d = deps(db, { v: ALL_OFF });
    const throwing: BusRunAnchorDeps = {
      ...d,
      startRun: () => {
        throw new Error('simulated corrupt bus');
      },
    };
    let row: unknown = 'unset';
    assert.doesNotThrow(() => {
      row = maybeStartRunAtAnchor(throwing, anchorInfoOf(OPS, WAVE));
    });
    assert.equal(row, null);
    assert.equal(d.warns.length, 1, 'the D1 failure was logged exactly once');
    assert.match(d.warns[0], /could not start run ops/);
  } finally {
    cleanup(db, dir);
  }
});

// ─── Idempotence across launches ─────────────────────────────────────────────

test('#134 — the anchor start is idempotent (INSERT OR IGNORE) across launches', () => {
  const { db, dir } = tmpDb();
  try {
    const live = { v: switches({ liveness: true, wake: true }) };
    const d = deps(db, live);
    for (let i = 0; i < 5; i++) {
      live.v = i % 2 === 0 ? switches({ liveness: true, wake: true }) : ALL_OFF;
      maybeStartRunAtAnchor(d, anchorInfoOf(OPS, WAVE));
    }
    const frozen = runFlags(db, 'ops');
    assert.equal(frozen.liveness, true, 'the FIRST launch snapshot survived every later call');
    assert.equal(frozen.wake, true);
    for (const m of BUS_MECHANISMS) {
      if (m !== 'liveness' && m !== 'wake') assert.equal(frozen[m], false);
    }
  } finally {
    cleanup(db, dir);
  }
});
