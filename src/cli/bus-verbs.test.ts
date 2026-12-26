import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bus from '../main/bus.ts';
import { withReceipt } from '../main/bus-receipts.ts';
import {
  BUS_KINDS,
  resolveRunId,
  describeBusOpenFailure,
  batchToOutput,
  renderBatchMarkdown,
  resolveBusIdentity,
  verbAck,
  verbAsk,
  verbCheck,
  verbGate,
  verbSend,
  verbToken,
  type BusVerbCtx,
} from './bus-verbs.ts';
import * as busRuns from '../main/bus-runs.ts';
import { startRun } from '../main/bus-runs.ts';
import { DEFAULT_BUS_SWITCHES } from '../shared/bus-switches.ts';

// These drive the verbs against a REAL SQLite bus on a real temp file, through
// the REAL src/main/bus.ts — no fake bus module. The whole class of bug #115 can
// have is "which rows does the reader get, and did the host ack for it", and a
// stand-in for the delivery table would just re-encode the answer I already
// believed. (The rig-measures-the-rig failure scripts/verify-bus-contention.mjs
// documents in its header is the same lesson, one layer down.)
//
// The RUNTIME half of the ticket — that the verbs work under real Electron and
// fail loudly under system node — cannot be asserted from inside this process,
// which IS system node. It is scripts/verify-bus-cli-verbs.sh, and the two
// halves are deliberately separate: a test that could pass under either runtime
// would tell us nothing about which one it ran on.
//
// EACH TEST NAMES THE PRODUCTION CLAUSE IT COVERS, so the C10 mutation arm has a
// target and a test that survives its own mutant is visible as decoration.

const RUN = 'run-cli';

interface Rig {
  /** `fencing` (#128) defaults to the unfenced path — no generation presented,
   *  switch OFF — so every pre-#128 verb test runs with the fence inert (a pass),
   *  which is what they assert. A fencing arm passes real values explicitly. */
  ctx: (
    handle: string,
    fencing?: { generation?: number | null; fencingOn?: boolean },
    runId?: string,
  ) => BusVerbCtx;
  db: import('../main/bus.ts').BusDb;
  out: string[];
  fails: string[];
  /** #129 — flip the `capability` switch the capability seam reads. Off by
   *  default (shadow mode), so the default rig exercises COUNTED-not-FIRED. */
  setCapabilityEnabled: (on: boolean) => void;
  /** #130: the receipt gating switch this rig reports to the verbs, mutable per
   *  test so both the ON (short-circuit) and OFF (counted-not-fired) arms run
   *  through the SAME code path a real CLI takes. */
  switchOn: boolean;
}

function rig(t: { after: (fn: () => void) => void }): Rig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-busverb-test-'));
  const db = bus.openBus(path.join(dir, 'bus.sqlite'));
  t.after(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const out: string[] = [];
  const fails: string[] = [];
  // #129 — default OFF: the wave-D shadow default, so a test that does not opt
  // in measures COUNTED-not-FIRED. flip via setCapabilityEnabled.
  let capOn = false;
  const r: Rig = {
    db,
    out,
    fails,
    switchOn: false,
    setCapabilityEnabled: (on: boolean) => {
      capOn = on;
    },
    ctx: (
      handle: string,
      fencing?: { generation?: number | null; fencingOn?: boolean },
      runId?: string,
    ) => ({
      db,
      // The bus slice index.ts injects (openBusForVerb): the real bus.ts verbs
      // plus the #130 receipt wrapper and a busSwitch reader. busSwitch is stubbed
      // to the rig's `switchOn` so a test drives both coexistence arms without a
      // run row — the production reader (bus-runs.busSwitch off the frozen flags)
      // is gated separately in bus-runs.test.ts.
      bus: {
        send: bus.send,
        check: bus.check,
        ack: bus.ack,
        openGate: bus.openGate,
        resolveGate: bus.resolveGate,
        getGate: bus.getGate,
        sendGateResolutionRewake: bus.sendGateResolutionRewake,
        openGatesForRecipient: bus.openGatesForRecipient,
        openGatesForRecipientInRuns: bus.openGatesForRecipientInRuns,
        getRelatedRunIds: busRuns.getRelatedRunIds,
        getRun: busRuns.getRun,
        // #128 fencing + #129 capability, the real bus.ts helpers.
        fencedWrite: bus.fencedWrite,
        mintCapability: bus.mintCapability,
        verifyCapability: bus.verifyCapability,
        // #167 — the recipient-side token retrieval (rotate-on-retrieve).
        rotateCapabilityForRecipient: bus.rotateCapabilityForRecipient,
        // #130 receipts + the frozen-flag reader. busSwitch is stubbed to the
        // rig's `switchOn` so a test drives both coexistence arms without a run
        // row (the production reader is gated in bus-runs.test.ts).
        withReceipt,
        busSwitch: () => r.switchOn,
      },
      id: { runId: runId ?? RUN, handle },
      out: (text) => out.push(text),
      // Mirrors index.ts's fail(): it THROWS, so a refusal genuinely stops the
      // verb. A fail that merely recorded would let execution run on into the
      // success path — which is issue #59's bug exactly, and a test whose fake
      // fail() returns could never catch a verb that forgot to stop.
      fail: ((message: string) => {
        fails.push(message);
        throw new Error(`FAIL: ${message}`);
      }) as BusVerbCtx['fail'],
      // #128 fencing (F2): carried explicitly so the verbs exercise the real
      // fence, not a no-op from an undefined field. Defaults are the unfenced path.
      generation: fencing?.generation ?? null,
      fencingOn: fencing?.fencingOn ?? false,
      // #129 — the capability seam, wired to the REAL bus.ts shadow counter and
      // a switch this rig controls (default OFF). index.ts wires the same two
      // through busCtx from busRuns.busSwitch(...,'capability') and
      // bus.countCapabilityReject.
      capabilityEnabled: () => capOn,
      countCapabilityReject: () => {
        bus.countCapabilityReject(db, RUN);
      },
    }),
  };
  return r;
}

/** a check message minus #774's additive `new` flag — what the pre-#774 contract carried */
const oldShape = ({ new: _n, ...rest }: { new: boolean }): Record<string, unknown> => rest;
const lastJson = (r: Rig): ReturnType<typeof batchToOutput> =>
  JSON.parse(r.out[r.out.length - 1]);

// ─── identity ───────────────────────────────────────────────────────────────

test('resolveBusIdentity: flag beats env, env beats default', () => {
  // COVERS: the precedence chain in resolveBusIdentity().
  assert.deepEqual(
    resolveBusIdentity({ run: 'r1', as: 'h1' }, { ORCHESTRA_RUN_ID: 'r2', ORCHESTRA_WS_ID: 'h2' }),
    { runId: 'r1', handle: 'h1' },
  );
  assert.deepEqual(resolveBusIdentity({}, { ORCHESTRA_RUN_ID: 'r2', ORCHESTRA_WS_ID: 'h2' }), {
    runId: 'r2',
    handle: 'h2',
  });
  // #433: no run named anywhere → no identity (there is no fallback run id).
  assert.equal(resolveBusIdentity({}, { ORCHESTRA_WS_ID: 'h2' }), null);
  assert.deepEqual(resolveBusIdentity({ run: 'r9' }, { ORCHESTRA_WS_ID: 'h2' }), { runId: 'r9', handle: 'h2' });
  // The fallback for a keeper born before #233: ORCHESTRA_WS_ID could be withheld there while
  // ORCHESTRA_WS_ID_IDENTITY was always set (see resolveSelfWorkspaceId in index.ts).
  // Without it the bus verbs would be unusable from such a surviving session.
  assert.deepEqual(resolveBusIdentity({}, { ORCHESTRA_WS_ID_IDENTITY: 'h3', ORCHESTRA_RUN_ID: 'r3' }), {
    runId: 'r3',
    handle: 'h3',
  });
});

test('resolveRunId: flag > env, and NO fallback id (#433)', () => {
  assert.equal(resolveRunId('r1', { ORCHESTRA_RUN_ID: 'r2' }), 'r1');
  assert.equal(resolveRunId(undefined, { ORCHESTRA_RUN_ID: ' r2 ' }), 'r2');
  assert.equal(resolveRunId('  ', {}), null, 'a blank flag and no env name no run');
  assert.equal(resolveRunId(undefined, {}), null);
});

test('resolveBusIdentity: no handle anywhere returns null, and whitespace is not a handle', () => {
  // COVERS: the `if (!handle) return null` clause. A '   ' handle would be a
  // DISTINCT reader on the (run_id, reader) unique index — a private universe
  // no relève would ever match — so trim-then-check, not truthiness.
  assert.equal(resolveBusIdentity({}, {}), null);
  assert.equal(resolveBusIdentity({ as: '   ' }, {}), null);
  assert.equal(resolveBusIdentity({}, { ORCHESTRA_WS_ID: '  ' }), null);
});

// ─── send ───────────────────────────────────────────────────────────────────

test('send appends a row and prints its sequence', (t) => {
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: 't-9', body: 'go' });
  // #129: a dispatch prints its sequence AND, on a second line, the minted
  // capability token. The sequence is still the FIRST line, unchanged for a
  // parser reading `out.split('\n')[0]`.
  const lines = r.out.join('').split('\n');
  assert.equal(lines[0], '1');
  assert.match(lines[1], /^dcap_[0-9a-f]{64}$/);
  const lot = bus.check(r.db, RUN, 'w1');
  assert.equal(lot.messages.length, 1);
  assert.equal(lot.messages[0].body, 'go');
  assert.equal(lot.messages[0].recipient, 'w1');
  assert.equal(lot.messages[0].thread_id, 't-9');
  assert.equal(lot.messages[0].sender, 'ops');
});

test('send refuses an unknown --type, and the refusal NAMES the legal set', (t) => {
  // COVERS: the BUS_KINDS guard in verbSend(). Named as well as refused because
  // an agent that guessed `--type note` needs to learn the vocabulary from the
  // error, not from reading bus.ts.
  const r = rig(t);
  assert.throws(() => verbSend(r.ctx('ops'), { kind: 'note', to: null, thread: null, body: 'x' }));
  assert.match(r.fails[0], /unknown --type "note"/);
  for (const k of BUS_KINDS) assert.ok(r.fails[0].includes(k), `refusal should list ${k}`);
  // And nothing was written — a refusal that still wrote would be worse than
  // no guard, since the caller believes it failed.
  assert.equal(bus.check(r.ctx('w1').db, RUN, 'w1').messages.length, 0);
});

test('send refuses a missing --type and an empty body', (t) => {
  const r = rig(t);
  assert.throws(() => verbSend(r.ctx('ops'), { kind: undefined, to: null, thread: null, body: 'x' }));
  assert.match(r.fails[0], /usage: orchestra bus send/);
  assert.throws(() => verbSend(r.ctx('ops'), { kind: 'status', to: null, thread: null, body: '   ' }));
  assert.match(r.fails[1], /body is empty/);
});

// ─── check: THE ticket's headline invariant ─────────────────────────────────

test('check does NOT ack: a second check replays the byte-identical lot', (t) => {
  // COVERS: the `if (a.ackPrevious)` gate in verbCheck() — i.e. the ABSENCE of
  // any ack on the plain path. This is #115's core promise and T115.4.
  //
  // THE MUTANT (C10): make verbCheck() ack unconditionally after taking a lot.
  // Then the second check below returns count 0 and this test goes RED.
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'first' });
  verbSend(r.ctx('ops'), { kind: 'status', to: null, thread: null, body: 'second' });

  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const one = lastJson(r);
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const two = lastJson(r);

  // POSITIVE terminator, not "no error": the lot is non-empty AND identical.
  // An assertion that only compared the two would pass on two empty lots — the
  // exact shape of "the host acked and there is nothing left", which is the
  // failure this test exists to catch.
  assert.equal(one.count, 2);
  assert.equal(one.lot, 1);
  assert.equal(one.replay, false);
  assert.equal(two.replay, true);
  assert.deepEqual(two.messages.map(oldShape), one.messages.map(oldShape));
  assert.equal(two.lot, one.lot);
  // #774: the replay says so per message — nothing in it is new
  assert.deepEqual(one.messages.map((m) => m.new), [true, true]);
  assert.deepEqual(two.messages.map((m) => m.new), [false, false]);
});

test('a message arriving mid-lot is folded into the next check as NEW, and ack closes exactly what was shown (#774 rules 1+2)', (t) => {
  // COVERS: check()'s outstanding-lot branch, from the CLI's side. The replayed lot is never the whole
  // answer while newer mail waits (v410 OFF-2: two orders hid behind an unacked lot read as « nothing new »).
  // MUTANT R1: the replay branch returns `shown` only (the pre-#774 rule). MUTANT R2: `extendDelivery` is dropped
  // (ack then closes only the first lot and leaves the shown newer message pending, or closes one never shown).
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'a' });
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const before = lastJson(r);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'b' });
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'c' });
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const after = lastJson(r);
  assert.equal(before.count, 1);
  assert.equal(after.replay, true);
  assert.equal(after.lot, before.lot);
  assert.deepEqual(after.messages.map((m) => [m.body, m.new]), [['a', false], ['b', true], ['c', true]]);
  assert.equal(after.newCount, 2);
  // a message that arrives AFTER this check is not in what was shown …
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'd' });
  // … so ack(lot) closes a, b, c and leaves d pending
  verbAck(r.ctx('w1'), String(after.lot));
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const next = lastJson(r);
  assert.equal(next.count, 1);
  assert.equal(next.messages[0].body, 'd');
  assert.equal(next.replay, false);
  // the markdown view names what is new
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'e' });
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: true, limit: 100 });
  assert.match(r.out.at(-1)!, /REPLAY — .*1 message\(s\) shown before, 1 NEW since/);
  assert.match(r.out.at(-1)!, /### \d+ · NEW · dispatch/);
});

test('check on an empty bus prints an empty lot, not a refusal', (t) => {
  // COVERS: check()'s `messages.length === 0` early return, mapped by
  // batchToOutput(). A reader woken by #117 will often find nothing; that must be
  // an ordinary RC-0 answer, not an error it has to distinguish from a fault.
  const r = rig(t);
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const o = lastJson(r);
  assert.deepEqual(o, {
    run: RUN,
    reader: 'w1',
    lot: null,
    replay: false,
    from: 0,
    to: 0,
    count: 0,
    newCount: 0,
    messages: [],
    gates: [], // #119: check always carries the (here empty) gate surface
  });
  assert.equal(r.fails.length, 0);
});

test('--ack-previous acks the OUTSTANDING lot then hands over the next one', (t) => {
  // COVERS: the `outstanding.replay` branch in verbCheck().
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'a' });
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const first = lastJson(r);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'b' });

  verbCheck(r.ctx('w1'), { ackPrevious: true, markdown: false, limit: 100 });
  const second = lastJson(r);
  assert.equal(first.messages[0].body, 'a');
  assert.equal(second.count, 1);
  assert.equal(second.messages[0].body, 'b');
  assert.notEqual(second.lot, first.lot);
});

test('--ack-previous with NO outstanding lot hands the fresh lot over UNACKED', (t) => {
  // COVERS: the `outstanding.delivery && !outstanding.replay` branch — the one
  // that is easy to get wrong. If --ack-previous acked whatever check() just
  // took, a reader using it in a loop would ack messages it has not seen, and a
  // crash in that window would lose them silently. The caller asked to close the
  // PREVIOUS lot; there was none.
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'only' });
  verbCheck(r.ctx('w1'), { ackPrevious: true, markdown: false, limit: 100 });
  const o = lastJson(r);
  assert.equal(o.count, 1);
  assert.equal(o.replay, false);
  // Still outstanding: a plain check replays it rather than returning empty.
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const again = lastJson(r);
  assert.equal(again.replay, true);
  assert.deepEqual(again.messages.map(oldShape), o.messages.map(oldShape));
});

test('check --limit bounds the lot and the remainder survives to the next lot', (t) => {
  const r = rig(t);
  for (let i = 0; i < 5; i++) {
    verbSend(r.ctx('ops'), { kind: 'status', to: null, thread: null, body: `m${i}` });
  }
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 2 });
  const o = lastJson(r);
  assert.equal(o.count, 2);
  assert.deepEqual(o.messages.map((m) => m.body), ['m0', 'm1']);
  verbAck(r.ctx('w1'), String(o.lot));
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 2 });
  assert.deepEqual(lastJson(r).messages.map((m) => m.body), ['m2', 'm3']);
});

// ─── ack ────────────────────────────────────────────────────────────────────

test('ack closes the lot and the cursor advances past it', (t) => {
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'a' });
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const lot = lastJson(r).lot;
  verbAck(r.ctx('w1'), String(lot));
  assert.equal(r.out[r.out.length - 1], `acked ${lot}\n`);
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  assert.equal(lastJson(r).count, 0);
});

test('ack REFUSES another reader\'s lot, and that lot stays outstanding for its owner', (t) => {
  // COVERS: verbAck()'s `if (!closed) fail(...)`, standing on bus.ack()'s
  // `AND run_id=? AND reader=?` predicate. #108 round-4 hardening 1: the ack
  // belongs to the reader. A silent no-op here would let w2 believe it had
  // acked while w1's lot replayed forever.
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'a' });
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const lot = lastJson(r).lot!;
  assert.throws(() => verbAck(r.ctx('w2'), String(lot)));
  assert.match(r.fails[0], /not an outstanding lot for w2/);
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  assert.equal(lastJson(r).replay, true);
});

test('a double ack is refused rather than silently succeeding', (t) => {
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: null, body: 'a' });
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: false, limit: 100 });
  const lot = lastJson(r).lot!;
  verbAck(r.ctx('w1'), String(lot));
  assert.throws(() => verbAck(r.ctx('w1'), String(lot)));
  assert.match(r.fails[0], /already acked, unknown id/);
});

test('ack refuses a non-numeric or absent lot id', (t) => {
  const r = rig(t);
  assert.throws(() => verbAck(r.ctx('w1'), undefined));
  assert.match(r.fails[0], /usage: orchestra bus ack/);
  assert.throws(() => verbAck(r.ctx('w1'), 'lot-3'));
  assert.match(r.fails[1], /is not a lot id/);
  assert.throws(() => verbAck(r.ctx('w1'), '0'));
  assert.match(r.fails[2], /is not a lot id/);
});

// ─── ask ────────────────────────────────────────────────────────────────────

test('ask writes ONE question row addressed to the target and prints its id', (t) => {
  // COVERS: verbAsk(). The kind is pinned to 'question' here rather than taken
  // from a flag — a reader scanning for open asks switches on that kind, so a
  // caller able to pick the kind could park an ask nothing would ever find.
  const r = rig(t);
  verbAsk(r.ctx('w1'), 'ops', 'may I proceed?');
  assert.equal(r.out.join(''), '1\n');
  const lot = bus.check(r.ctx('ops').db, RUN, 'ops');
  assert.equal(lot.messages.length, 1);
  assert.equal(lot.messages[0].kind, 'question');
  assert.equal(lot.messages[0].recipient, 'ops');
  assert.equal(lot.messages[0].sender, 'w1');
  assert.equal(lot.messages[0].body, 'may I proceed?');
});

test('ask refuses a missing --to or an empty question', (t) => {
  const r = rig(t);
  assert.throws(() => verbAsk(r.ctx('w1'), undefined, 'q'));
  assert.match(r.fails[0], /usage: orchestra bus ask/);
  assert.throws(() => verbAsk(r.ctx('w1'), '  ', 'q'));
  assert.match(r.fails[1], /usage: orchestra bus ask/);
  assert.throws(() => verbAsk(r.ctx('w1'), 'ops', '   '));
  assert.match(r.fails[2], /question is empty/);
});

// ─── gate ───────────────────────────────────────────────────────────────────

test('gate open prints the gate id and the gate reads back OPEN', (t) => {
  const r = rig(t);
  verbGate(r.ctx('lead'), 'open', ['ship', 'or', 'hold?']);
  assert.equal(r.out.join(''), '1\n');
  const g = bus.getGate(r.ctx('lead').db, 1)!;
  assert.equal(g.question, 'ship or hold?');
  assert.equal(g.asked_by, 'lead');
  assert.equal(g.resolved_at, null);
  assert.deepEqual(bus.openGates(r.ctx('lead').db, RUN).map((x) => x.id), [1]);
});

test('gate resolve records the ruling once and REFUSES to overwrite it', (t) => {
  // COVERS: verbGate()'s `if (!ok) fail(...)` on resolveGate's `resolved_at IS
  // NULL` predicate. Two agents racing to record the human's Ruling must not be
  // able to clobber each other, and the loser must KNOW it lost — a silent
  // success would have it report a ruling that is not the one on the bus.
  const r = rig(t);
  verbGate(r.ctx('lead'), 'open', ['ship?']);
  verbGate(r.ctx('lead'), 'resolve', ['1', 'ship', 'it']);
  assert.equal(r.out[r.out.length - 1], 'resolved 1\n');
  assert.throws(() => verbGate(r.ctx('ops'), 'resolve', ['1', 'hold', 'it']));
  assert.match(r.fails[0], /was NOT overwritten/);
  const g = bus.getGate(r.ctx('lead').db, 1)!;
  assert.equal(g.resolution, 'ship it');
  assert.equal(g.resolved_by, 'lead');
  assert.deepEqual(bus.openGates(r.ctx('lead').db, RUN), []);
});

test('gate refuses an unknown subcommand, an empty question and an empty ruling', (t) => {
  const r = rig(t);
  assert.throws(() => verbGate(r.ctx('lead'), 'close', ['1']));
  assert.match(r.fails[0], /usage: orchestra gate open/);
  assert.throws(() => verbGate(r.ctx('lead'), 'open', []));
  assert.match(r.fails[1], /usage: orchestra gate open/);
  verbGate(r.ctx('lead'), 'open', ['q?']);
  assert.throws(() => verbGate(r.ctx('lead'), 'resolve', ['1']));
  assert.match(r.fails[2], /ruling is empty/);
  assert.throws(() => verbGate(r.ctx('lead'), 'resolve', ['nope', 'x']));
  assert.match(r.fails[3], /usage: orchestra gate resolve/);
});

// ─── #158 — cross-run gate lookup: check surface + resolve→asker re-wake ──────

test('#158 arm1 (CLI) — a CROSS-RUN gate surfaces in the recipient\'s check via check --run <gateRun>, and plain check (related-run widening) too', (t) => {
  // The check-surface half of ledger #157 F-C5-1. A gate opened in the OPS run
  // (a descendant of the LEAD's run) addressed to the LEAD must surface when the
  // LEAD checks. `check --run <gateRun>` resolves gateRun directly; a PLAIN check
  // (own run) surfaces it via the #158 related-run widening.
  // MUTANT: revert verbCheck to `openGatesForRecipient(db, ctx.id.runId, handle)`
  //   (own run only) → the plain-check assertion returns [] → red.
  const r = rig(t);
  const LEAD_RUN = 'run-lead';
  const OPS_RUN = 'run-ops';
  startRun(r.ctx('x').db, { id: LEAD_RUN, kind: 'mission', coordinator: 'ws-lead' }, DEFAULT_BUS_SWITCHES);
  startRun(
    r.ctx('x').db,
    { id: OPS_RUN, kind: 'vague', coordinator: 'ws-ops', parentRunId: LEAD_RUN },
    DEFAULT_BUS_SWITCHES,
  );
  // OPS opens a gate addressed to the LEAD, in the OPS run.
  verbGate(r.ctx('ws-ops', undefined, OPS_RUN), 'open', ['--to', 'ws-lead', 'ship the stack?']);
  const gateId = Number(r.out[r.out.length - 1]);
  assert.ok(gateId > 0);

  // The LEAD runs `check --run <gateRun>` (what the wake order names).
  verbCheck(r.ctx('ws-lead', undefined, OPS_RUN), { ackPrevious: false, markdown: false, limit: 100 });
  const namedRun = lastJson(r) as unknown as { gates: Array<{ id: number }> };
  assert.deepEqual(namedRun.gates.map((g) => g.id), [gateId], 'check --run <gateRun> surfaces the cross-run gate');

  // The LEAD runs a PLAIN check in its OWN run — the related-run widening surfaces
  // the descendant-run gate here too, so a recipient checking on its own initiative
  // is not blind to it.
  verbCheck(r.ctx('ws-lead', undefined, LEAD_RUN), { ackPrevious: false, markdown: false, limit: 100 });
  const ownRun = lastJson(r) as unknown as { gates: Array<{ id: number }> };
  assert.deepEqual(ownRun.gates.map((g) => g.id), [gateId], 'a plain own-run check surfaces the cross-run gate (widened)');

  // A non-recipient in a related run does NOT see it (exact-recipient scope).
  verbCheck(r.ctx('ws-other', undefined, LEAD_RUN), { ackPrevious: false, markdown: false, limit: 100 });
  const other = lastJson(r) as unknown as { gates: Array<{ id: number }> };
  assert.deepEqual(other.gates, [], 'a non-recipient does not see the gate');
});

test('#158 arm4 (CLI) — resolve re-wakes the ASKER with the resolution: a threaded decision_gate reply lands in the asker\'s lot (own-run shape)', (t) => {
  // A gate carries no reply message, so pre-#158 a resolved gate left its opener
  // with no signal. Resolve must route the ruling back to the ASKER, threaded to
  // the gate, so the normal lot wake delivers it.
  // MUTANT: delete the `ctx.bus.send(...)` block in verbGate resolve → the asker's
  //   lot is empty → red.
  const r = rig(t);
  verbGate(r.ctx('ws-ops'), 'open', ['--to', 'ws-lead', 'ship?']);
  const gateId = Number(r.out[r.out.length - 1]);
  verbGate(r.ctx('ws-lead'), 'resolve', [String(gateId), '--resolution', 'ship it']);
  assert.equal(r.out[r.out.length - 1], `resolved ${gateId}\n`);

  // The asker (ws-ops) checks its lot — the resolution is there, threaded to the gate.
  verbCheck(r.ctx('ws-ops'), { ackPrevious: false, markdown: false, limit: 100 });
  const lot = lastJson(r);
  const reply = lot.messages.find((m) => m.thread_id === `gate:${gateId}`);
  assert.ok(reply, 'the asker receives a message threaded to the gate');
  assert.equal(reply!.body, 'ship it', 'carrying the resolution ruling');
  assert.equal(reply!.recipient, 'ws-ops', 'addressed to the asker');
  assert.equal(reply!.sender, 'ws-lead', 'from the resolver');
});

test('#158 arm4 (CLI) — resolve routes the reply to the GATE run so a CROSS-RUN asker (gate opened in its own run) receives it', (t) => {
  // The cross-run shape: an OPS opens a gate in the OPS run addressed to the LEAD
  // (in the mission run). The LEAD resolves. The reply must land in the GATE's run
  // (= the asker's own run), so the asker's own-run check surfaces it — not in the
  // resolver's run, which the asker would never check.
  // MUTANT: send the reply with runId = ctx.id.runId (the resolver's run) instead
  //   of gateBefore.run_id → the asker's own-run check is empty → red.
  const r = rig(t);
  const LEAD_RUN = 'run-lead';
  const OPS_RUN = 'run-ops';
  startRun(r.ctx('x').db, { id: LEAD_RUN, kind: 'mission', coordinator: 'ws-lead' }, DEFAULT_BUS_SWITCHES);
  startRun(
    r.ctx('x').db,
    { id: OPS_RUN, kind: 'vague', coordinator: 'ws-ops', parentRunId: LEAD_RUN },
    DEFAULT_BUS_SWITCHES,
  );
  verbGate(r.ctx('ws-ops', undefined, OPS_RUN), 'open', ['--to', 'ws-lead', 'ship?']);
  const gateId = Number(r.out[r.out.length - 1]);
  // The LEAD resolves from ITS run.
  verbGate(r.ctx('ws-lead', undefined, LEAD_RUN), 'resolve', [String(gateId), '--resolution', 'hold']);

  // The asker checks its OWN run (OPS_RUN) — the reply must be there.
  verbCheck(r.ctx('ws-ops', undefined, OPS_RUN), { ackPrevious: false, markdown: false, limit: 100 });
  const lot = lastJson(r);
  const reply = lot.messages.find((m) => m.thread_id === `gate:${gateId}`);
  assert.ok(reply, 'the asker receives the resolution in its OWN run (the gate run)');
  assert.equal(reply!.body, 'hold');
});

test('#158 F-R158-1 (CLI) — a CROSS-RUN gate appears in the recipient\'s `gate list` (widened, same as check)', (t) => {
  // The consistency gap review-158 found: `gate list` still used the own-run
  // lookup while `check` was widened, so a recipient running `orchestra gate list`
  // stayed blind to a cross-run gate — the same bug class the ticket removes.
  // MUTANT: revert verbGate 'list' to openGatesForRecipient(db, ctx.id.runId, h)
  //   (own run only) → the LEAD's list is [] → red.
  const r = rig(t);
  const LEAD_RUN = 'run-lead';
  const OPS_RUN = 'run-ops';
  startRun(r.ctx('x').db, { id: LEAD_RUN, kind: 'mission', coordinator: 'ws-lead' }, DEFAULT_BUS_SWITCHES);
  startRun(
    r.ctx('x').db,
    { id: OPS_RUN, kind: 'vague', coordinator: 'ws-ops', parentRunId: LEAD_RUN },
    DEFAULT_BUS_SWITCHES,
  );
  // OPS opens a gate addressed to the LEAD, in the OPS (descendant) run.
  verbGate(r.ctx('ws-ops', undefined, OPS_RUN), 'open', ['--to', 'ws-lead', 'ship?']);
  const gateId = Number(r.out[r.out.length - 1]);

  // The LEAD lists its gates FROM ITS OWN RUN — the cross-run gate must appear.
  verbGate(r.ctx('ws-lead', undefined, LEAD_RUN), 'list', []);
  const list = JSON.parse(r.out[r.out.length - 1]) as Array<{ id: number }>;
  assert.deepEqual(list.map((g) => g.id), [gateId], 'the cross-run gate appears in the recipient\'s own-run gate list');

  // A non-recipient in the same related run sees nothing (exact-recipient scope).
  verbGate(r.ctx('ws-other', undefined, LEAD_RUN), 'list', []);
  const other = JSON.parse(r.out[r.out.length - 1]) as unknown[];
  assert.deepEqual(other, [], 'a non-recipient does not see the gate in its list');
});

// ─── T119.2 — gate --to recipient, --resolution, list, re-resolve refused ─────

test('T119.2 gate open --to records the recipient; gate list surfaces it to R only', (t) => {
  // COVERS: verbGate 'open' --to parse + openGate(recipient) + 'list' via
  //   openGatesForRecipient.
  // MUTANT: pass `null` instead of `to.value` in verbGate open → the recipient is
  //   never stored and R's `gate list` returns [] → this arm red.
  const r = rig(t);
  verbGate(r.ctx('lead'), 'open', ['--to', 'ws-R', 'ship', 'or', 'hold?']);
  const gateId = Number(r.out[r.out.length - 1]);
  assert.ok(gateId > 0);
  const g = bus.getGate(r.ctx('lead').db, gateId)!;
  assert.equal(g.recipient, 'ws-R', 'the recipient is stored on the row');
  assert.equal(g.question, 'ship or hold?', '--to is stripped, not folded into the question');

  // R sees it via gate list; a NON-recipient does not (recipient-scoped).
  verbGate(r.ctx('ws-R'), 'list', []);
  const rList = JSON.parse(r.out[r.out.length - 1]) as Array<{ id: number; question: string }>;
  assert.deepEqual(rList.map((x) => x.id), [gateId]);
  verbGate(r.ctx('ws-other'), 'list', []);
  const otherList = JSON.parse(r.out[r.out.length - 1]) as unknown[];
  assert.deepEqual(otherList, [], 'a gate addressed to ws-R must not appear for ws-other');
});

test('T119.2 an unaddressed gate (no --to) appears in NOBODY\'s gate list', (t) => {
  // The coexistence-safe default: a gate with a NULL recipient wakes nobody and
  // is listed for nobody. (Positive control lives in the --to arm above.)
  // MUTANT: default recipient to ctx.id.handle instead of null → the opener would
  //   see it here → red.
  const r = rig(t);
  verbGate(r.ctx('lead'), 'open', ['unaddressed?']);
  verbGate(r.ctx('lead'), 'list', []);
  assert.deepEqual(JSON.parse(r.out[r.out.length - 1]), []);
});

test('T119.2 gate resolve --resolution records once; check of the run surfaces the resolution; re-resolve REFUSED', (t) => {
  // COVERS: --resolution flag path + resolveGate idempotent-by-refusal, AND that
  //   the RESOLUTION is readable (the gate leaves R's `check`/`gate list` once
  //   resolved).
  // MUTANT: drop the `WHERE resolved_at IS NULL` in resolveGate → the second
  //   resolve succeeds → the "REFUSED" assertion red.
  const r = rig(t);
  verbGate(r.ctx('lead'), 'open', ['--to', 'ws-R', 'ship?']);
  const gateId = Number(r.out[r.out.length - 1]);

  // Before resolve, R's check surfaces the open gate.
  verbCheck(r.ctx('ws-R'), { ackPrevious: false, markdown: false, limit: 100 });
  const beforeGates = (JSON.parse(r.out[r.out.length - 1]) as { gates: Array<{ id: number }> }).gates;
  assert.deepEqual(beforeGates.map((x) => x.id), [gateId], 'an open gate is surfaced by check to R');

  verbGate(r.ctx('lead'), 'resolve', [String(gateId), '--resolution', 'ship it now']);
  assert.equal(r.out[r.out.length - 1], `resolved ${gateId}\n`);
  const g = bus.getGate(r.ctx('lead').db, gateId)!;
  assert.equal(g.resolution, 'ship it now', 'the ruling text is recorded from --resolution');
  assert.equal(g.resolved_by, 'lead');

  // The resolution is readable and the gate is GONE from R's open surface.
  verbCheck(r.ctx('ws-R'), { ackPrevious: false, markdown: false, limit: 100 });
  const afterGates = (JSON.parse(r.out[r.out.length - 1]) as { gates: unknown[] }).gates;
  assert.deepEqual(afterGates, [], 'a resolved gate no longer surfaces to R');

  // Re-resolve is REFUSED, resolution unchanged.
  assert.throws(() => verbGate(r.ctx('ops'), 'resolve', [String(gateId), '--resolution', 'hold']));
  assert.match(r.fails[r.fails.length - 1], /was NOT overwritten/);
  assert.equal(bus.getGate(r.ctx('lead').db, gateId)!.resolution, 'ship it now', 'first ruling stands');
});

test('T119.2 --resolution needs a value; --to needs a recipient', (t) => {
  const r = rig(t);
  verbGate(r.ctx('lead'), 'open', ['q?']);
  assert.throws(() => verbGate(r.ctx('lead'), 'resolve', ['1', '--resolution']));
  assert.match(r.fails[r.fails.length - 1], /--resolution needs a ruling/);
  assert.throws(() => verbGate(r.ctx('lead'), 'open', ['--to']));
  assert.match(r.fails[r.fails.length - 1], /--to needs a recipient/);
});

// ─── output shapes ──────────────────────────────────────────────────────────

test('the markdown render names the lot, the replay and the ack command', (t) => {
  const r = rig(t);
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', thread: 'th', body: 'BODY-TEXT' });
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: true, limit: 100 });
  const md = r.out[r.out.length - 1];
  assert.match(md, /## Lot 1/);
  assert.ok(!md.includes('REPLAY'), 'a first take must not claim to be a replay');
  assert.match(md, /BODY-TEXT/);
  assert.match(md, /orchestra bus ack 1/);
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: true, limit: 100 });
  // The negative control for the marker above: the SAME assertion must flip on
  // the replay arm, or "no REPLAY" was proving nothing.
  assert.match(r.out[r.out.length - 1], /REPLAY/);
});

test('the empty markdown render says so instead of printing an empty lot header', (t) => {
  const r = rig(t);
  verbCheck(r.ctx('w1'), { ackPrevious: false, markdown: true, limit: 100 });
  assert.match(r.out[0], /No pending messages for w1 in run run-cli/);
});

test('renderBatchMarkdown and batchToOutput are pure over a lot', () => {
  const o = batchToOutput(
    { runId: 'r', handle: 'h' },
    {
      delivery: { id: 7, run_id: 'r', reader: 'h', from_seq: 3, to_seq: 4, taken_at: 0, acked_at: null },
      replay: false,
      messages: [
        {
          sequence: 4,
          run_id: 'r',
          thread_id: null,
          sender: 's',
          recipient: null,
          kind: 'status',
          body: 'b',
          created_at: 1,
        },
      ],
    },
  );
  assert.equal(o.lot, 7);
  assert.equal(o.from, 3);
  assert.equal(o.to, 4);
  assert.equal(o.count, 1);
  assert.match(renderBatchMarkdown(o), /seq 4\.\.4/);
});

// ─── the ABI diagnosis ──────────────────────────────────────────────────────

test('describeBusOpenFailure turns an ABI mismatch into an actionable sentence', () => {
  // COVERS: the ABI branch of describeBusOpenFailure(). #115 Boundaries: "a
  // system-node launch must fail loudly with a clear message, not silently."
  // The native message is accurate and useless — nothing in it says which
  // runtime you should have used. This is the hand-written failing input the
  // wave-A carry-forward 1 asks for: I do not need luck to find out whether the
  // gate is blind.
  const native = new Error(
    "The module '/x/better_sqlite3.node'\nwas compiled against a different Node.js version using\n" +
      'NODE_MODULE_VERSION 130. This version of Node.js requires\nNODE_MODULE_VERSION 127.',
  );
  const msg = describeBusOpenFailure(native, '/home/u/.orchestra/bus.sqlite');
  assert.match(msg, /ELECTRON_RUN_AS_NODE/);
  assert.match(msg, /build:bus-abi/);
  assert.match(msg, /\/home\/u\/\.orchestra\/bus\.sqlite/);
  // The underlying error is CARRIED, not swallowed — a diagnosis that hides the
  // evidence is worse than the raw error for anyone debugging a NEW cause.
  assert.match(msg, /NODE_MODULE_VERSION 130/);
});

test('describeBusOpenFailure does NOT claim an ABI problem for an unrelated one', () => {
  // The negative control for the marker above (carry-forward 2): a message as
  // specific as its claim. An ENOENT reported as "wrong Electron runtime" would
  // send every reader down the wrong path, and a matcher that fired on anything
  // would make the ABI arm above vacuous.
  const msg = describeBusOpenFailure(new Error('SQLITE_CANTOPEN: unable to open database file'), '/x/bus.sqlite');
  assert.match(msg, /SQLITE_CANTOPEN/);
  assert.ok(!msg.includes('ELECTRON_RUN_AS_NODE'), 'must not blame the runtime for a disk error');
  assert.ok(!msg.includes('NODE_MODULE_VERSION'), 'must not invent an ABI diagnosis');
});

// ─── #128 fencing THROUGH THE VERB PATH (review F2 — committed, not an E2E script) ─

// These drive the SHIPPED verbs (verbSend/verbAck/verbGate → fenced → bus.fencedWrite),
// not fencedWrite directly, so they cover the ordering (fence BEFORE write), the
// err.name→ctx.fail routing that keeps issue #59 at bay, and the atomic tx (F1).
// Each seeds a run with the `fencing` switch frozen ON and bumps the generation so
// a gen-0 caller is stale.

function seedFencedRun(db: bus.BusDb, opts: { fencingOn: boolean; gen: number }): void {
  startRun(db, { id: RUN, kind: 'vague', coordinator: 'ops' }, {
    ...DEFAULT_BUS_SWITCHES,
    fencing: opts.fencingOn,
  });
  for (let i = 0; i < opts.gen; i++) bus.bumpCoordinatorGeneration(db, RUN);
}

test('F2 — verbSend fences a stale generation: RC-refusal via ctx.fail, NO row, fence_events fired', (t) => {
  const r = rig(t);
  seedFencedRun(r.ctx('x').db, { fencingOn: true, gen: 1 }); // current = 1
  const before = (r.ctx('x').db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=?').get(RUN) as { n: number }).n;
  // The stale coordinator (gen 0) sends. fenced() catches the typed throw and
  // routes it through ctx.fail (which throws FAIL:) — so the send never runs.
  assert.throws(
    () => verbSend(r.ctx('ops', { generation: 0, fencingOn: true }), { kind: 'dispatch', to: 'peer', thread: null, body: 'stale' }),
    /FAIL: bus: stale coordinator generation/,
  );
  const after = (r.ctx('x').db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=?').get(RUN) as { n: number }).n;
  assert.equal(after, before, 'the send never ran — messages row count unchanged');
  const counts = bus.fenceEventCounts(r.ctx('x').db, RUN);
  assert.equal(counts.fired, 1, 'the rejection recorded a FIRED fence event (survives the tx rollback)');
  assert.equal(counts.counted, 0);
  // Must-PASS control: the LIVE generation sends fine through the same verb.
  verbSend(r.ctx('ops', { generation: 1, fencingOn: true }), { kind: 'dispatch', to: 'peer', thread: null, body: 'live' });
  const afterLive = (r.ctx('x').db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=?').get(RUN) as { n: number }).n;
  assert.equal(afterLive, before + 1, 'the live coordinator write lands');
});

test('F2 — verbSend with the switch OFF COUNTS a stale send but STILL writes (coexistence)', (t) => {
  const r = rig(t);
  seedFencedRun(r.ctx('x').db, { fencingOn: false, gen: 1 });
  const before = (r.ctx('x').db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=?').get(RUN) as { n: number }).n;
  // Switch OFF: no throw, the send lands, and the would-have-fenced event is counted.
  verbSend(r.ctx('ops', { generation: 0, fencingOn: false }), { kind: 'dispatch', to: 'peer', thread: null, body: 'shadow' });
  const after = (r.ctx('x').db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=?').get(RUN) as { n: number }).n;
  assert.equal(after, before + 1, 'old channel authoritative — the write lands');
  const counts = bus.fenceEventCounts(r.ctx('x').db, RUN);
  assert.equal(counts.counted, 1, 'COUNTED not FIRED while OFF');
  assert.equal(counts.fired, 0);
});

test('F2 — verbAck fences a stale ack: refused, lot stays outstanding (row unchanged)', (t) => {
  const r = rig(t);
  const db = r.ctx('x').db;
  seedFencedRun(db, { fencingOn: true, gen: 0 }); // start at gen 0
  bus.send(db, { runId: RUN, sender: 'peer', kind: 'dispatch', body: 'm1' });
  const lot = bus.check(db, RUN, 'ops'); // the COORDINATOR's own lot
  assert.ok(lot.delivery);
  bus.bumpCoordinatorGeneration(db, RUN); // coordinator superseded, now gen 1
  assert.throws(
    () => verbAck(r.ctx('ops', { generation: 0, fencingOn: true }), String(lot.delivery!.id)),
    /FAIL: bus: stale coordinator generation/,
  );
  const still = (db.prepare('SELECT acked_at FROM deliveries WHERE id=?').get(lot.delivery!.id) as { acked_at: number | null }).acked_at;
  assert.equal(still, null, 'the lot stays outstanding — the ack never ran');
});

test('F2 — verbGate resolve fences a stale coordinator: refused, gate stays open', (t) => {
  const r = rig(t);
  const db = r.ctx('x').db;
  seedFencedRun(db, { fencingOn: true, gen: 0 });
  const gateId = bus.openGate(db, RUN, 'ops', 'ruling?', 'lead');
  bus.bumpCoordinatorGeneration(db, RUN); // now gen 1
  assert.throws(
    () => verbGate(r.ctx('ops', { generation: 0, fencingOn: true }), 'resolve', [String(gateId), '--resolution', 'sneaky']),
    /FAIL: bus: stale coordinator generation/,
  );
  assert.equal(bus.getGate(db, gateId)?.resolved_at, null, 'the gate stays open — the resolve never ran');
});

test('#222 — a MEMBER with a stale generation acks, sends and resolves through the verbs (no refusal, no event)', (t) => {
  const r = rig(t);
  const db = r.ctx('x').db;
  seedFencedRun(db, { fencingOn: true, gen: 2 }); // the coordinator ('ops') restarted twice
  bus.send(db, { runId: RUN, sender: 'ops', kind: 'dispatch', body: 'm1', recipient: 'reader-1' });
  const lot = bus.check(db, RUN, 'reader-1');
  const gateId = bus.openGate(db, RUN, 'ops', 'ruling?', 'reader-1');
  const stale = { generation: 1, fencingOn: true }; // the env generation the member was spawned with
  verbAck(r.ctx('reader-1', stale), String(lot.delivery!.id));
  verbSend(r.ctx('reader-1', stale), { kind: 'status', to: 'ops', thread: null, body: 'member-status' });
  verbGate(r.ctx('reader-1', stale), 'resolve', [String(gateId), '--resolution', 'member ruling']);
  assert.notEqual((db.prepare('SELECT acked_at FROM deliveries WHERE id=?').get(lot.delivery!.id) as { acked_at: number | null }).acked_at, null, 'ack landed');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=? AND body=?').get(RUN, 'member-status') as { n: number }).n, 1, 'send landed');
  assert.ok(bus.getGate(db, gateId)?.resolved_at, 'gate resolved');
  assert.equal(bus.fenceEvents(db, RUN).length, 0, 'no fence_events row for any member write');
  assert.deepEqual(r.fails, [], 'no refusal was raised');
});

test('F1 — the fence and the write are ONE transaction: the generation is read AT write time', (t) => {
  // Review F1 (TOCTOU): with a separate fence-check then write, a bump landing in
  // the window lets a superseded coordinator write. The atomic form reads the
  // generation INSIDE the same IMMEDIATE tx as the write, so the decision uses the
  // generation current when the write happens — not a stale pre-read.
  //
  // In-process this is proven by: seed current=1, a gen-1 caller (live) writes; but
  // if a gen-0 caller is checked against current=1 it is refused. The discriminator
  // vs the OLD two-statement form: fencedWrite now takes the write as a CLOSURE it
  // runs inside the tx, so there is no statement gap for a bump to slip into. We
  // assert the shipped verb refuses a gen that is stale RELATIVE TO the tx-entry
  // generation, and that a non-stale write inside the same tx commits atomically.
  const r = rig(t);
  const db = r.ctx('x').db;
  seedFencedRun(db, { fencingOn: true, gen: 1 }); // current = 1
  // A gen-1 (live) send commits — proving the closure runs inside the fence's tx.
  verbSend(r.ctx('ops', { generation: 1, fencingOn: true }), { kind: 'dispatch', to: 'peer', thread: null, body: 'atomic-ok' });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=? AND body=?').get(RUN, 'atomic-ok') as { n: number }).n, 1);
  // A further bump to gen 2 makes the gen-1 caller stale — the SAME presented value
  // that passed a moment ago is now refused, because the decision reads current at
  // tx entry, not a value cached outside the tx.
  bus.bumpCoordinatorGeneration(db, RUN); // current = 2
  assert.throws(
    () => verbSend(r.ctx('ops', { generation: 1, fencingOn: true }), { kind: 'dispatch', to: 'peer', thread: null, body: 'now-stale' }),
    /FAIL: bus: stale coordinator generation/,
  );
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=? AND body=?').get(RUN, 'now-stale') as { n: number }).n, 0, 'the now-stale write never landed');
});

// ─── #129 capability tokens (CLI seam) ───────────────────────────────────────

/** Mint a dispatch and return the CLEAR token the verb printed on line 2. */
function dispatchAndCap(r: Rig, to: string, body = 'go'): string {
  const before = r.out.length;
  verbSend(r.ctx('ops'), { kind: 'dispatch', to, thread: null, body });
  const printed = r.out.slice(before).join('');
  const token = printed.split('\n')[1];
  assert.match(token, /^dcap_[0-9a-f]{64}$/, 'dispatch must print a dcap token on line 2');
  return token;
}

test('#129 T129.1: a dispatch mints an ACTIVE capability and a fresh token verifies', (t) => {
  // COVERS: verbSend's dispatch mint branch + bus.verifyCapability. The token
  // the dispatcher prints is accepted while the dispatch is live.
  const r = rig(t);
  const token = dispatchAndCap(r, 'w1');
  assert.equal(bus.verifyCapability(r.db, RUN, token), true);
  // The stored form is a HASH — the clear token is nowhere in the table.
  const rows = r.db.prepare('SELECT * FROM dispatch_capabilities').all() as Array<{
    token_hash: string;
    state: string;
  }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'active');
  assert.notEqual(rows[0].token_hash, token, 'the clear token must NOT be stored');
  assert.match(rows[0].token_hash, /^[0-9a-f]{64}$/);
});

test('#129 T129.1 must-FAIL arm: a stale (superseded) token is REJECTED when capability=ON', (t) => {
  // COVERS: the reject clause in verbSend. A respawn to the same recipient mints
  // a new capability and SUPERSEDES the first; the first worker's late
  // worker_done, carrying the now-stale token, must be refused — it cannot mask
  // the retry. THE MUTANT (C3): delete the `if (fired) ctx.fail(...)` block and
  // this test goes green-when-it-should-be-red because the completion lands.
  const r = rig(t);
  r.setCapabilityEnabled(true); // capability=ON -> the mechanism FIRES
  const stale = dispatchAndCap(r, 'w1'); // dispatch 1
  const fresh = dispatchAndCap(r, 'w1'); // dispatch 2 (respawn) supersedes #1
  assert.notEqual(stale, fresh);
  assert.equal(bus.verifyCapability(r.db, RUN, stale), false, 'stale token must not verify');
  assert.equal(bus.verifyCapability(r.db, RUN, fresh), true, 'fresh token still active');

  // The late completion from the SUPERSEDED dispatch is refused, and NOTHING is
  // written for it.
  const seqBefore = (r.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n;
  assert.throws(
    () => verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: stale, body: 'late done' }),
    /worker_done rejected — the token is not an active capability/,
  );
  const seqAfter = (r.db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n;
  assert.equal(seqAfter, seqBefore, 'a rejected completion must not land a message row');

  // The FRESH token's completion is accepted through the same path — the reject
  // is specific to the stale token, not a blanket refusal (positive control).
  verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: fresh, body: 'real done' });
  const bodies = (r.db.prepare("SELECT body FROM messages WHERE kind='worker_done'").all() as Array<{ body: string }>)
    .map((m) => m.body);
  assert.deepEqual(bodies, ['real done']);
});

test('#129 T129.3 COUNTED-not-FIRED: with capability=OFF a stale token is COUNTED but the completion LANDS', (t) => {
  // COVERS: the C5 seam. capability=OFF (the rig default) => the shadow counter
  // increments but the completion is NOT rejected — the old channel stays
  // authoritative. THE MUTANT: drop the `if (fired)` guard (always reject) and
  // this test goes RED because the completion no longer lands; drop the
  // countCapabilityReject call and the counter assertion goes RED.
  const r = rig(t);
  // default: capability OFF
  const stale = dispatchAndCap(r, 'w1');
  dispatchAndCap(r, 'w1'); // supersede the first
  assert.equal(bus.verifyCapability(r.db, RUN, stale), false);
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 0, 'counter starts at 0');

  // The stale completion LANDS (not fired) …
  verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: stale, body: 'late but landed' });
  const landed = (r.db.prepare("SELECT body FROM messages WHERE kind='worker_done'").all() as Array<{ body: string }>)
    .map((m) => m.body);
  assert.deepEqual(landed, ['late but landed'], 'OFF: the completion is authoritative on the old channel');
  // … AND it was COUNTED.
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 1, 'OFF still COUNTS the divergence');
});

test('#129 T129.2: a minted token never appears in a message body, and nothing carries it in clear', (t) => {
  // COVERS: --cap is extracted before the body join (index.ts) and the mint
  // prints to stdout only. The token must not be findable in any messages.body
  // nor in the capabilities table.
  const r = rig(t);
  r.setCapabilityEnabled(true);
  const token = dispatchAndCap(r, 'w1');
  verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: token, body: 'done' });
  const allBodies = (r.db.prepare('SELECT body FROM messages').all() as Array<{ body: string }>).map((m) => m.body);
  for (const b of allBodies) {
    assert.ok(!b.includes(token), `token leaked into a message body: ${b}`);
  }
  // And no durable table column holds it in clear.
  const capRows = r.db.prepare('SELECT * FROM dispatch_capabilities').all() as Array<Record<string, unknown>>;
  for (const row of capRows) {
    for (const v of Object.values(row)) {
      if (typeof v === 'string') assert.ok(!v.includes(token), `token leaked into a capability column: ${v}`);
    }
  }
});

// (REMOVED at review F1) The old "a no-cap completion is unaffected under ON"
// test asserted the exact BYPASS F1 fixes — a hung worker omitting --cap slipped
// through. Replaced by the two F1 fail-closed arms below (no-cap → rejected+counted
// under ON; lands+counted under OFF). A non-completion kind carrying --cap being
// ignored is still covered: dispatch mints (it is not a completion kind), and
// `ask`/`gate`/`status` (#165) never pass through the CAPABILITY_COMPLETION_KINDS
// branch.

test('#129 F1 fail-closed: a completion with NO --cap is REJECTED+COUNTED under capability=ON', (t) => {
  // COVERS: the fail-closed gate — the guard is on the KIND, not on `cap`
  // presence. A hung worker must not bypass the capability check by omitting the
  // flag (the exact threat #129 exists to stop). THE MUTANT: restore the old
  // `if (cap && ...)` guard and this test goes RED (the no-cap completion lands
  // and is not counted).
  const r = rig(t);
  r.setCapabilityEnabled(true); // capability=ON -> FIRES
  const before = (r.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='worker_done'").get() as { n: number }).n;
  assert.throws(
    () => verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, body: 'sneaky no-cap done' }),
    /worker_done rejected — no --cap token was presented/,
  );
  const after = (r.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='worker_done'").get() as { n: number }).n;
  assert.equal(after, before, 'a no-cap completion must NOT land under capability=ON');
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 1, 'the missing-token completion is COUNTED, same as a stale one');
});

test('#129 F1 coexistence: a completion with NO --cap LANDS+COUNTED under capability=OFF', (t) => {
  // COVERS: the OFF half of fail-closed. While the switch is OFF the old channel
  // stays authoritative, so a no-cap completion still lands — but it is COUNTED,
  // so the shadow signal shows the bypass that WOULD have been rejected once ON.
  // THE MUTANT: make the OFF path skip the count and the counter assertion reddens;
  // make it reject (drop `if (fired)`) and the landed assertion reddens.
  // NB (#165): the completion kind here is `worker_done` — `status` is NO LONGER
  // a completion, so it never enters the capability branch and is never counted
  // (asserted by the #165 arms below).
  const r = rig(t); // default: capability OFF
  verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, body: 'no-cap done' });
  const landed = (r.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='worker_done'").get() as { n: number }).n;
  assert.equal(landed, 1, 'OFF: a no-cap completion lands (old channel authoritative)');
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 1, 'OFF still COUNTS the missing-token completion');
});

// ─── #165 `status` is NOT a completion — it passes untokened ─────────────────
// The live-repro matrix: under capability=ON a plain `--type status` with no
// token was REFUSED because 'status' sat in CAPABILITY_COMPLETION_KINDS. A
// status resolves no dispatch, so it must never enter the capability branch.
// THE SHARED MUTANT for arms 1 & 4: put 'status' back into
// CAPABILITY_COMPLETION_KINDS (the pre-fix state) — arm 1 throws (was RED as the
// live refusal) and arm 4's counter reads 1 instead of 0. Only `worker_done`
// arms (2 & 3) discriminate the OTHER mutant: removing `worker_done` too, which
// would let a stale/absent token through (C1 core softened).

test('#165 arm 1: untokened `--type status` is ACCEPTED under capability=ON (the live repro)', (t) => {
  // COVERS: the CAPABILITY_COMPLETION_KINDS change. PRE-FIX (status in the list)
  // this THREW the verbatim live refusal; POST-FIX the status lands and NOTHING
  // is counted (a status is not a capability divergence).
  const r = rig(t);
  r.setCapabilityEnabled(true); // capability=ON — the switch that broke status
  verbSend(r.ctx('lead'), { kind: 'status', to: null, thread: null, body: 'phase 2, no token' });
  assert.equal(r.fails.length, 0, 'a plain status must NOT be refused under capability=ON');
  const landed = (r.db.prepare("SELECT body FROM messages WHERE kind='status'").all() as Array<{ body: string }>)
    .map((m) => m.body);
  assert.deepEqual(landed, ['phase 2, no token'], 'the status row lands untokened');
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 0, 'a status is not a completion — nothing is counted');
});

test('#165 arm 1b: a status FROM a token-holder MAY carry --cap and is still ACCEPTED (attribution, never required)', (t) => {
  // COVERS: the ticket's "if a status optionally carries --cap, accept it — never
  // require it" clause. A valid token on a status must not change the outcome:
  // it lands, uncounted, and the capability stays active (a status does not
  // resolve/consume the dispatch).
  const r = rig(t);
  r.setCapabilityEnabled(true);
  const token = dispatchAndCap(r, 'w1'); // w1 holds a live capability
  verbSend(r.ctx('w1'), { kind: 'status', to: 'ops', thread: null, cap: token, body: 'still working' });
  assert.equal(r.fails.length, 0, 'a status with a valid --cap is accepted');
  const landed = (r.db.prepare("SELECT body FROM messages WHERE kind='status'").all() as Array<{ body: string }>)
    .map((m) => m.body);
  assert.deepEqual(landed, ['still working']);
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 0, 'no divergence counted for a status');
  assert.equal(bus.verifyCapability(r.db, RUN, token), true, 'a status does not consume the capability — still active');
});

test('#165 arm 2: `worker_done` with a WRONG/absent token is STILL REJECTED+COUNTED under ON (C1 core intact)', (t) => {
  // COVERS: the guarantee that #165 does NOT soften C1. worker_done remains the
  // sole completion kind; a stale token and an absent token both fire.
  // THE MUTANT: remove `worker_done` from CAPABILITY_COMPLETION_KINDS (over-fix)
  // → both sub-arms go RED (the completion lands, nothing counted).
  const r = rig(t);
  r.setCapabilityEnabled(true);
  const stale = dispatchAndCap(r, 'w1');
  dispatchAndCap(r, 'w1'); // supersede the first → `stale` no longer active
  assert.equal(bus.verifyCapability(r.db, RUN, stale), false);

  const before = (r.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='worker_done'").get() as { n: number }).n;
  // wrong (stale) token → rejected
  assert.throws(
    () => verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: stale, body: 'stale done' }),
    /worker_done rejected — the token is not an active capability/,
  );
  // absent token → rejected (fail-closed, F1)
  assert.throws(
    () => verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, body: 'no-cap done' }),
    /worker_done rejected — no --cap token was presented/,
  );
  const after = (r.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='worker_done'").get() as { n: number }).n;
  assert.equal(after, before, 'no worker_done landed — C1 core did not soften');
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 2, 'both the stale and the absent completion are COUNTED');
});

test('#165 arm 3: `worker_done` with the VALID minted token is accepted (happy path, uncounted)', (t) => {
  // COVERS: the positive path — a real completion with its live token lands and
  // is NOT counted as a divergence. (verbSend does not itself mutate the cap row
  // on acceptance — the token stays active; resolution/fail is a separate step.)
  // THE MUTANT: remove `worker_done` from the list and the arm still passes
  // (it lands either way), so this arm alone does NOT discriminate the over-fix;
  // arm 2 is the discriminator. This arm proves the fix did not break the happy
  // path — its token was active at send time.
  const r = rig(t);
  r.setCapabilityEnabled(true);
  const token = dispatchAndCap(r, 'w1');
  assert.equal(bus.verifyCapability(r.db, RUN, token), true, 'the minted token is active before the completion');
  verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: token, body: 'real done' });
  assert.equal(r.fails.length, 0, 'a valid-token worker_done is accepted');
  const landed = (r.db.prepare("SELECT body FROM messages WHERE kind='worker_done'").all() as Array<{ body: string }>)
    .map((m) => m.body);
  assert.deepEqual(landed, ['real done']);
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 0, 'a valid completion is not a divergence');
});

test('#165 arm 4: OFF-run coexistence — a status passes untokened and is NOT counted, shadow counter intact', (t) => {
  // COVERS: the OFF half. With capability OFF a status was already landing (the
  // switch gates only the REFUSAL), but PRE-FIX it was still COUNTED as a
  // divergence (status in the list) — polluting the shadow counter that the
  // canary reads. POST-FIX a status is never a divergence in either switch state.
  // THE SHARED MUTANT (status back in the list): the counter reads 1 → RED.
  const r = rig(t); // default: capability OFF
  verbSend(r.ctx('lead'), { kind: 'status', to: null, thread: null, body: 'off-run status' });
  assert.equal(r.fails.length, 0, 'a status always lands');
  const landed = (r.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='status'").get() as { n: number }).n;
  assert.equal(landed, 1, 'the status landed');
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 0, 'OFF: a status is NOT a completion, so the shadow counter stays 0');

  // A worker_done divergence under OFF still moves the counter (control: the
  // counter is not simply dead) — proving the fix scoped the change to `status`,
  // not the whole OFF path.
  verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, body: 'no-cap done' });
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 1, 'a real completion divergence STILL counts under OFF');
});

// ─── #167 `orchestra token` — recipient-side token retrieval ─────────────────
// The canary-6 F-C6-2 failure: a member could not obtain a usable token (the clear
// token prints to the DISPATCHER only, the DB holds only a hash), so a legitimate
// completion after a re-dispatch was refused. `verbToken` rotates-on-retrieve: it
// re-mints the caller's ACTIVE cap's clear token IN PLACE and prints it.
//
// Read the resolved module path once so the arms provably drive the CHANGED bus.ts
// (a test over an unchanged module would pass on master — #132).
test('#167 arms drive the SHIPPED bus.ts (module path)', () => {
  const resolved = import.meta.resolve('../main/bus.ts');
  assert.match(resolved, /src\/main\/bus\.ts$/, `bus.ts resolved to ${resolved}`);
  assert.equal(typeof bus.rotateCapabilityForRecipient, 'function', 'the #167 helper is present');
});

test('#167 acceptance 2: a recipient retrieves its ACTIVE token via `orchestra token`', (t) => {
  // COVERS: verbToken + bus.rotateCapabilityForRecipient. PRE-FIX there is no
  // surface at all (no verb); POST-FIX the recipient gets a dcap token that
  // VERIFIES as its active capability. THE MUTANT: make
  // rotateCapabilityForRecipient return null unconditionally → verbToken fails and
  // this arm reddens (no token printed).
  const r = rig(t);
  const dispatched = dispatchAndCap(r, 'w1'); // OPS dispatched w1; token went to OPS' stdout
  const before = r.out.length;
  verbToken(r.ctx('w1')); // w1 retrieves ITS token
  const printed = r.out.slice(before).join('').trim();
  assert.match(printed, /^dcap_[0-9a-f]{64}$/, 'token verb prints a dcap token');
  assert.equal(bus.verifyCapability(r.db, RUN, printed), true, 'the retrieved token verifies as active');
  // Rotate-on-retrieve: the token the DISPATCHER held is now rotated OUT, so it no
  // longer verifies. This is the whole point — the recipient uses the fresh one.
  assert.notEqual(printed, dispatched, 'retrieve rotates the secret');
  assert.equal(bus.verifyCapability(r.db, RUN, dispatched), false, 'the pre-rotate (dispatcher) token no longer verifies');
});

test('#167 acceptance 1: re-dispatch → complete with CURRENT token = ACCEPTED, OLD = rejected+counted (cap=ON)', (t) => {
  // COVERS the LIVE case (a): a re-dispatch superseded the member's first token; a
  // completion with the CURRENT (retrieved) token must be ACCEPTED, and a
  // completion with the OLD (pre-re-dispatch or pre-rotate) token must stay
  // REJECTED + COUNTED. THE MUTANT: verbToken/rotate that returns the STALE cap's
  // token (e.g. drop the state='active' filter) → the accepted-arm reddens because
  // the retrieved token would not verify.
  const r = rig(t);
  r.setCapabilityEnabled(true); // capability=ON — the mechanism FIRES
  const first = dispatchAndCap(r, 'w1'); // dispatch 1 — the member's original token
  dispatchAndCap(r, 'w1'); // RE-DISPATCH (dispatch 2) supersedes dispatch 1
  assert.equal(bus.verifyCapability(r.db, RUN, first), false, 'the original token is superseded');

  // The member retrieves its CURRENT active token via the shipped surface.
  const beforeOut = r.out.length;
  verbToken(r.ctx('w1'));
  const current = r.out.slice(beforeOut).join('').trim();
  assert.match(current, /^dcap_[0-9a-f]{64}$/);
  assert.notEqual(current, first, 'the current token is not the superseded original');

  // Completing with the OLD (superseded original) token → REJECTED + COUNTED.
  const msgsBefore = (r.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='worker_done'").get() as { n: number }).n;
  assert.throws(
    () => verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: first, body: 'old-token done' }),
    /worker_done rejected — the token is not an active capability/,
  );
  assert.equal(
    (r.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind='worker_done'").get() as { n: number }).n,
    msgsBefore,
    'the old-token completion did not land',
  );
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 1, 'the old-token completion is COUNTED (C1 core intact)');

  // Completing with the CURRENT (retrieved) token → ACCEPTED, and NOT counted.
  verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: current, body: 'current done' });
  const landed = (r.db.prepare("SELECT body FROM messages WHERE kind='worker_done'").all() as Array<{ body: string }>)
    .map((m) => m.body);
  assert.deepEqual(landed, ['current done'], 'the current-token completion is authoritative');
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 1, 'the accepted completion adds no divergence');
});

test('#167: `orchestra token` with NO active capability is a NON-SILENT refusal', (t) => {
  // COVERS: the null branch of verbToken. A member with nothing dispatched to it
  // must get a clear refusal, not an empty print it would `--cap ` blindly. THE
  // MUTANT: make verbToken print '' instead of fail() on null → this reddens
  // (fails.length 0, and an empty string printed).
  const r = rig(t);
  assert.throws(
    () => verbToken(r.ctx('nobody')),
    /orchestra bus token: no active dispatch capability for nobody/,
  );
  assert.equal(r.fails.length, 1, 'the absence is reported, not swallowed');
  // A superseded (no-longer-active) recipient is the same case: nothing active.
  const only = dispatchAndCap(r, 'w2');
  dispatchAndCap(r, 'w2'); // supersede w2's first cap; still ONE active for w2
  // w2 DOES have an active cap (the 2nd), so token succeeds — control that the
  // refusal is specifically "no active cap", not "any supersession happened".
  const beforeOut = r.out.length;
  verbToken(r.ctx('w2'));
  const tok = r.out.slice(beforeOut).join('').trim();
  assert.match(tok, /^dcap_[0-9a-f]{64}$/, 'w2 still has an active cap and can retrieve it');
  assert.notEqual(tok, only);
});

test('#167 acceptance 3: token retrieval does NOT touch the rejection counter (aggregate table)', (t) => {
  // COVERS: rotate-on-retrieve is a READ-adjacent op — it must not increment the
  // capability_rejections shadow counter. Assert via capabilityRejectCount (SELECT
  // count) NOT COUNT(*) on the table — capability_rejections is a (run_id, count)
  // AGGREGATE, so COUNT(*) would count KEYS not events (#memory trap). THE MUTANT:
  // if verbToken erroneously called countCapabilityReject, this reddens.
  const r = rig(t);
  r.setCapabilityEnabled(true);
  dispatchAndCap(r, 'w1');
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 0, 'counter starts at 0');
  verbToken(r.ctx('w1'));
  verbToken(r.ctx('w1')); // rotate twice — still no divergence
  assert.equal(bus.capabilityRejectCount(r.db, RUN), 0, 'a successful retrieval is not a divergence');
  // And the table has AT MOST one row per run even after activity — the aggregate
  // shape acceptance 3 pins.
  const rowCount = (r.db.prepare('SELECT COUNT(*) AS n FROM capability_rejections').get() as { n: number }).n;
  assert.ok(rowCount <= 1, 'capability_rejections is (run_id, count) aggregate — at most one row per run');
});

// ── OPS hazard 1: single-use / re-retrieve invalidation, PROVEN at worker_done ──
test('#167 OPS-h1 single-use: the RELAYED token rejects after retrieve, the RETRIEVED one is accepted, a re-retrieve kills the prior', (t) => {
  // COVERS the rotate-on-retrieve hazard OPS named: a member MUST complete with its
  // LAST retrieved token. Proven THROUGH worker_done (verifyCapability), not just
  // verifyCapability directly, so the arm exercises the real completion path.
  // THE MUTANT: rotate that does NOT change the hash (a no-op UPDATE) → the relayed
  // token would still verify and the "relayed rejects" assertion reddens.
  const r = rig(t);
  r.setCapabilityEnabled(true); // capability=ON so worker_done actually gates
  const relayed = dispatchAndCap(r, 'w1'); // the token OPS would have relayed at dispatch

  // First retrieve rotates the relayed token OUT.
  const o1 = r.out.length;
  verbToken(r.ctx('w1'));
  const retrieved1 = r.out.slice(o1).join('').trim();
  assert.notEqual(retrieved1, relayed);

  // The RELAYED (pre-retrieve) token now REJECTS at worker_done + counts.
  const beforeCount = bus.capabilityRejectCount(r.db, RUN);
  assert.throws(
    () => verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: relayed, body: 'relayed done' }),
    /worker_done rejected — the token is not an active capability/,
    'the relayed token is dead once retrieve rotated it',
  );
  assert.equal(bus.capabilityRejectCount(r.db, RUN), beforeCount + 1, 'the relayed-token completion is COUNTED');

  // A SECOND retrieve invalidates retrieved1 — the member must use the LAST one.
  const o2 = r.out.length;
  verbToken(r.ctx('w1'));
  const retrieved2 = r.out.slice(o2).join('').trim();
  assert.notEqual(retrieved2, retrieved1, 're-retrieve rotates again');
  assert.throws(
    () => verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: retrieved1, body: 'stale retrieved' }),
    /worker_done rejected — the token is not an active capability/,
    'a superseded retrieved token is dead',
  );
  // Only the LAST retrieved token completes.
  verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: retrieved2, body: 'last retrieved done' });
  const landed = (r.db.prepare("SELECT body FROM messages WHERE kind='worker_done'").all() as Array<{ body: string }>)
    .map((m) => m.body);
  assert.deepEqual(landed, ['last retrieved done'], 'only the LAST retrieved token completes');
});

// ── OPS hazard 3: recipient-SCOPING — another reader never gets this token ──────
test('#167 OPS-h3 recipient-scoping: `orchestra token` NEVER returns another recipient\'s cap', (t) => {
  // COVERS: rotateCapabilityForRecipient is scoped to (run, caller). A DIFFERENT
  // reader must not obtain w1's token — not by retrieval, and the token never
  // appears in another reader's output. THE MUTANT: drop `recipient IS ?` from the
  // rotate scope → w2's retrieve would return/rotate w1's cap and this reddens.
  const r = rig(t);
  const w1tok = dispatchAndCap(r, 'w1'); // only w1 has a dispatch
  // w2 has NO dispatch → its token verb REFUSES (it cannot see w1's cap). Capture
  // ONLY w2's output slice — r.out also holds w1's dispatch-mint line (the
  // dispatcher's own stdout, which legitimately contains w1's token).
  const w2SliceStart = r.out.length;
  assert.throws(
    () => verbToken(r.ctx('w2')),
    /no active dispatch capability for w2/,
    'a reader with no cap of its own gets nothing — never w1\'s',
  );
  // w1's active cap is untouched by w2's attempt (no cross-rotation).
  assert.equal(bus.verifyCapability(r.db, RUN, w1tok), true, 'w1\'s cap survived w2\'s token attempt');
  // And w1's token never appeared in W2's retrieval output (scoped to w2's slice).
  for (const chunk of r.out.slice(w2SliceStart)) {
    assert.ok(!chunk.includes(w1tok), 'w1\'s token must never surface in w2\'s token output');
  }
  // Positive control: give w2 its OWN dispatch → it retrieves ITS token, a
  // DIFFERENT value from w1's, and w1's stays valid.
  dispatchAndCap(r, 'w2');
  const o = r.out.length;
  verbToken(r.ctx('w2'));
  const w2tok = r.out.slice(o).join('').trim();
  assert.match(w2tok, /^dcap_[0-9a-f]{64}$/);
  assert.notEqual(w2tok, w1tok, 'each recipient gets its OWN token');
  assert.equal(bus.verifyCapability(r.db, RUN, w1tok), true, 'w1 unaffected by w2\'s retrieve');
});

// ── OPS hazard 4: a STALE-COORDINATOR re-dispatch STILL invalidates (fencing) ──
test('#167 OPS-h4: a re-dispatch invalidates the old token regardless of coordinator — fencing gates the WRITE, rotate never resurrects', (t) => {
  // COVERS: the #128/#129 invariant OPS pinned — supersession is driven by the
  // DISPATCH write (which fencing #128 gates), NOT by token retrieval. Rotate only
  // ever touches the CURRENT active cap: after a re-dispatch, `orchestra token`
  // returns the NEW cap, and NOTHING rotate does can revive the superseded one.
  // THE MUTANT: a rotate that targets the most-recently-MINTED-then-superseded row
  // (drop state='active') would resurrect the old cap → the "old stays dead" arm
  // reddens.
  const r = rig(t);
  r.setCapabilityEnabled(true);
  const s1tok = dispatchAndCap(r, 'w1'); // dispatch 1
  dispatchAndCap(r, 'w1'); // RE-DISPATCH supersedes s1 (the dispatch WRITE is what supersedes)
  assert.equal(bus.verifyCapability(r.db, RUN, s1tok), false, 's1 superseded by the re-dispatch');

  // A retrieve AFTER the re-dispatch returns the NEW active cap, never s1.
  const o = r.out.length;
  verbToken(r.ctx('w1'));
  const current = r.out.slice(o).join('').trim();
  assert.equal(bus.verifyCapability(r.db, RUN, current), true, 'retrieve returns the current (post-re-dispatch) cap');
  assert.equal(bus.verifyCapability(r.db, RUN, s1tok), false, 'the superseded s1 token stays dead — rotate never resurrects it');
  // Completing with s1 (the pre-re-dispatch token) still rejects+counts.
  const before = bus.capabilityRejectCount(r.db, RUN);
  assert.throws(
    () => verbSend(r.ctx('w1'), { kind: 'worker_done', to: 'ops', thread: null, cap: s1tok, body: 'stale coord done' }),
    /worker_done rejected — the token is not an active capability/,
  );
  assert.equal(bus.capabilityRejectCount(r.db, RUN), before + 1, 'the superseded-dispatch completion is COUNTED');
});

// ─── #130 mutation receipts through the CLI verbs ────────────────────────────

const msgCount = (r: Rig): number =>
  Number((r.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE run_id=?').get(RUN) as { n: number }).n);

// NB: these use kind `handoff` — NOT `dispatch` (which mints a #129 capability
// and prints a second token line) and NOT the completion kind `worker_done`
// (which the #129 seam gates). `handoff` exercises the #130 receipt in
// isolation; the dispatch+receipt seam has its own arm below.
test('T130.1/T130.2 send: --request-id replay is a NO-OP returning the original seq (switch ON)', (t) => {
  // COVERS: verbSend → runMutation → withReceipt short-circuit, the full CLI
  // path a retried `orchestra send --request-id r1` takes.
  // MUTANT: make runMutation ignore requestId (always `return exec()`) → the
  //   second send lands a SECOND row and prints a NEW seq → RED.
  const r = rig(t);
  r.switchOn = true;
  verbSend(r.ctx('ops'), { kind: 'handoff', body: 'hi', requestId: 'r1' });
  const firstSeq = r.out[r.out.length - 1].trim();
  verbSend(r.ctx('ops'), { kind: 'handoff', body: 'hi', requestId: 'r1' });
  const secondSeq = r.out[r.out.length - 1].trim();
  assert.equal(secondSeq, firstSeq, 'replay prints the ORIGINAL sequence');
  assert.equal(msgCount(r), 1, 'exactly ONE message landed — the retry was a no-op');
});

test('T130.1b send: a DIFFERENT --request-id sends a second message (switch ON)', (t) => {
  const r = rig(t);
  r.switchOn = true;
  verbSend(r.ctx('ops'), { kind: 'handoff', body: 'a', requestId: 'r1' });
  verbSend(r.ctx('ops'), { kind: 'handoff', body: 'b', requestId: 'r2' });
  assert.equal(msgCount(r), 2, 'two distinct request ids → two messages');
});

test('T130.3 send: switch OFF → the retry re-sends (v1); the old channel stays authoritative', (t) => {
  // COVERS: runMutation reading busSwitch=false → withReceipt COUNTED-not-FIRED.
  // MUTANT: fire regardless of switch → only one message → RED (expects two).
  const r = rig(t);
  r.switchOn = false;
  verbSend(r.ctx('ops'), { kind: 'handoff', body: 'x', requestId: 'r1' });
  verbSend(r.ctx('ops'), { kind: 'handoff', body: 'x', requestId: 'r1' });
  assert.equal(msgCount(r), 2, 'switch OFF: two sends executed (v1 behaviour)');
});

test('T130 seam: a dispatch replay does NOT re-mint its capability (switch ON)', (t) => {
  // COVERS: verbSend's `a.kind === 'dispatch' && !sent.replayed` guard. Without
  // it, a receipt replay re-runs mintCapability on the already-minted dispatch
  // and hits the (run_id, dispatch_seq) PK.
  // MUTANT: drop `&& !sent.replayed` → the second call throws SQLITE_CONSTRAINT.
  const r = rig(t);
  r.switchOn = true;
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', body: 'go', requestId: 'd1' });
  const firstLines = r.out.join('').trim().split('\n');
  assert.match(firstLines[1], /^dcap_[0-9a-f]{64}$/, 'first dispatch mints a token');
  const before = r.out.length;
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w1', body: 'go', requestId: 'd1' });
  assert.equal(r.fails.length, 0, 'the dispatch replay did not throw (no re-mint)');
  // The replay printed exactly ONE line (the original seq), no new token.
  const replayOut = r.out.slice(before).join('');
  assert.equal(replayOut.trim(), firstLines[0], 'replay prints the original seq only');
  assert.equal(msgCount(r), 1, 'one dispatch row — the retry was a no-op');
});

test('send with NO --request-id behaves exactly as v1 (two sends → two rows)', (t) => {
  // COVERS: runMutation's `if (!requestId?.trim()) return exec()` bypass — the
  // default path every pre-#130 caller takes.
  // MUTANT: engage the receipt with an empty key → withReceipt throws
  //   "requestId is required" → the verb fails → RED.
  const r = rig(t);
  r.switchOn = true; // even ON, no key means no receipt.
  verbSend(r.ctx('ops'), { kind: 'dispatch', body: 'x' });
  verbSend(r.ctx('ops'), { kind: 'dispatch', body: 'x' });
  assert.equal(r.fails.length, 0, 'no refusal — an absent key is not an error');
  assert.equal(msgCount(r), 2, 'no key → no idempotency, v1 behaviour');
});

test('T130.2 ack: --request-id replay returns success without re-acking (switch ON)', (t) => {
  const r = rig(t);
  r.switchOn = true;
  verbSend(r.ctx('ops'), { kind: 'dispatch', body: 'm1' });
  verbCheck(r.ctx('reader'), { ackPrevious: false, markdown: false, limit: 100 });
  const lot = lastJson(r);
  assert.ok(lot.lot, 'a lot was taken');
  verbAck(r.ctx('reader'), String(lot.lot), 'ack-r1');
  const firstOut = r.out[r.out.length - 1];
  assert.match(firstOut, /acked/);
  // Replay: without the receipt this would FAIL (lot already acked). With it,
  // the stored `true` is returned and the verb prints "acked" again, no refusal.
  verbAck(r.ctx('reader'), String(lot.lot), 'ack-r1');
  assert.equal(r.fails.length, 0, 'the ack replay did not refuse — the receipt short-circuited');
});

test('T130.2 gate resolve: --request-id replay returns success without re-resolving (switch ON)', (t) => {
  const r = rig(t);
  r.switchOn = true;
  verbGate(r.ctx('ops'), 'open', ['--to', 'lead', 'ship?']);
  const gateId = r.out[r.out.length - 1].trim();
  verbGate(r.ctx('lead'), 'resolve', [gateId, '--resolution', 'yes', '--request-id', 'gr1']);
  assert.match(r.out[r.out.length - 1], /resolved/);
  // Replay: without the receipt this FAILS (already resolved). With it, success.
  verbGate(r.ctx('lead'), 'resolve', [gateId, '--resolution', 'yes', '--request-id', 'gr1']);
  assert.equal(r.fails.length, 0, 'the resolve replay did not refuse — the receipt short-circuited');
});

test('T130.3 gate resolve: switch OFF → replay re-resolves and REFUSES (v1 idempotent-by-refusal)', (t) => {
  // The v1 behaviour resolveGate() already had: a second resolve returns false
  // and the verb refuses. The receipt must NOT paper over that while OFF.
  const r = rig(t);
  r.switchOn = false;
  verbGate(r.ctx('ops'), 'open', ['--to', 'lead', 'ship?']);
  const gateId = r.out[r.out.length - 1].trim();
  verbGate(r.ctx('lead'), 'resolve', [gateId, '--resolution', 'yes', '--request-id', 'gr1']);
  assert.throws(
    () => verbGate(r.ctx('lead'), 'resolve', [gateId, '--resolution', 'yes', '--request-id', 'gr1']),
    /not open/,
    'switch OFF: v1 refusal is preserved, the receipt did not short-circuit',
  );
});

// ─── #175: cross-run reachability guard (send/ask/gate open) ────────────────

test('#436 (was #175) — a send to an UNRELATED root run: status is filed in the RECIPIENT\'s run; an escalation is refused with the reason, nothing written', (t) => {
  // The live incident's shape (#175): two root missions with no parent link. Pre-#436 the status was refused; now it is filed in
  // the recipient's run (its reader wakes there) and only the kinds that carry no right to act cross.
  // MUTANT: delete the routeMail call in verbSend → the status lands in the SENDER's run (check below reads 0 in the recipient's).
  const r = rig(t);
  startRun(r.ctx('x').db, { id: 'ws-other-lead', kind: 'mission', coordinator: 'ws-other-lead' }, DEFAULT_BUS_SWITCHES);
  assert.throws(() => verbSend(r.ctx('ops'), { kind: 'escalation', to: 'ws-other-lead', thread: null, body: 'bug report' }));
  assert.match(r.fails[0], /outside your related runs/);
  assert.match(r.fails[0], /only a status or an ask reaches/i);
  assert.match(r.fails[0], /orchestra bus send --type status --to ws-other-lead/, 'the refusal must NAME the working path');
  assert.equal(bus.check(r.db, RUN, 'ws-other-lead').messages.length, 0);
  assert.equal(bus.check(r.db, 'ws-other-lead', 'ws-other-lead').messages.length, 0, 'nothing written where the recipient reads');
  verbSend(r.ctx('ops'), { kind: 'status', to: 'ws-other-lead', thread: null, body: 'fyi' });
  assert.deepEqual(bus.check(r.db, 'ws-other-lead', 'ws-other-lead').messages.map((m) => [m.run_id, m.sender, m.body]), [['ws-other-lead', 'ops', 'fyi']]);
  assert.equal(bus.check(r.db, RUN, 'ws-other-lead').messages.length, 0, 'not filed in the sender\'s run');
});

test('#175 must-PASS — related-run anchors, plain members and the explicit --run workaround still deliver', (t) => {
  const r = rig(t);
  // Topology: lead175 anchors a root run; ops175 anchors a child run of it.
  startRun(r.ctx('x').db, { id: 'lead175', kind: 'mission', coordinator: 'lead175' }, DEFAULT_BUS_SWITCHES);
  startRun(
    r.ctx('x').db,
    { id: 'ops175', kind: 'vague', coordinator: 'ops175', parentRunId: 'lead175' },
    DEFAULT_BUS_SWITCHES,
  );
  // Child-run sender → ancestor-anchoring recipient (OPS→LEAD digest): allowed.
  verbSend(r.ctx('ops175', undefined, 'ops175'), { kind: 'status', to: 'lead175', thread: null, body: 'digest' });
  // Parent-run sender → descendant-anchoring recipient (LEAD→OPS ruling): allowed.
  verbSend(r.ctx('lead175', undefined, 'lead175'), { kind: 'status', to: 'ops175', thread: null, body: 'ruling' });
  // Plain member (no runs row, e.g. freshly spawned, no cursor yet): NOT judged.
  verbSend(r.ctx('ops'), { kind: 'dispatch', to: 'w-fresh', thread: null, body: 'brief' });
  // The refusal's own named workaround: an OUTSIDER addressing the recipient's
  // anchored run explicitly (send run == anchor run, trivially related).
  verbSend(r.ctx('outsider', undefined, 'lead175'), { kind: 'escalation', to: 'lead175', thread: null, body: 'cross-fleet bug report' });
  // Delivery proof per arm, read where each message actually lives: the OPS→LEAD
  // digest sits in the CHILD run (the wake order names `check --run <mailRun>`,
  // and the plain check reaches it via the #158 related-run widening); the
  // outsider's explicit-run send sits in the recipient's own anchored run.
  assert.deepEqual(
    bus.check(r.db, 'ops175', 'lead175').messages.map((m) => m.body),
    ['digest'],
    'the ancestor-anchoring recipient reads the child-run send',
  );
  assert.deepEqual(
    bus.check(r.db, 'lead175', 'lead175').messages.map((m) => m.body),
    ['cross-fleet bug report'],
    'the explicit --run workaround lands in the recipient own run',
  );
  assert.equal(r.fails.length, 0, 'no arm was refused');
});

// ─── #221 F1(b): a recipient that resolves to its OWN unstarted anchor ────────
test('#436 (was #221) — a recipient whose own run has NO ROW is refused loudly; with its row the status is filed there', (t) => {
  // The recipient's run is unknown to the bus: nothing would wake it (#155). MUTANT: drop the no-row refusal in routeMail → a row lands in a run nobody reads.
  const r = rig(t);
  startRun(r.ctx('x').db, { id: 'lead221', kind: 'mission', coordinator: 'lead221' }, DEFAULT_BUS_SWITCHES);
  assert.throws(() =>
    verbSend(r.ctx('lead221', undefined, 'lead221'), { kind: 'status', to: 'w-plain', toRunId: 'w-plain', thread: null, body: 'lost?' }),
  );
  assert.match(r.fails[0], /w-plain/);
  assert.match(r.fails[0], /has no row on the bus/);
  assert.equal(r.db.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 0, 'nothing written anywhere');
  startRun(r.ctx('x').db, { id: 'w-plain', kind: 'mission', coordinator: 'w-plain' }, DEFAULT_BUS_SWITCHES);
  verbSend(r.ctx('lead221', undefined, 'lead221'), { kind: 'status', to: 'w-plain', toRunId: 'w-plain', thread: null, body: 'now found' });
  assert.deepEqual(bus.check(r.db, 'w-plain', 'w-plain').messages.map((m) => m.body), ['now found']);
});

test('#221 must-PASS — a member (toRunId ≠ to), a legacy orchestrator with a child pointer, and an unknown toRunId still deliver', (t) => {
  const r = rig(t);
  startRun(r.ctx('x').db, { id: 'lead221', kind: 'mission', coordinator: 'lead221' }, DEFAULT_BUS_SWITCHES);
  startRun(r.ctx('x').db, { id: 'ops221', kind: 'vague', coordinator: 'ops221', parentRunId: 'lead221' }, DEFAULT_BUS_SWITCHES);
  // A MEMBER of the OPS run (row-less, resolves to ops221): not judged, as before.
  verbSend(r.ctx('lead221', undefined, 'lead221'), { kind: 'status', to: 'm1', toRunId: 'ops221', thread: null, body: 'to member' });
  // A LEGACY orchestrator with NO row that a child run points at (dangling parent_run_id): related via the pointer.
  startRun(r.ctx('x').db, { id: 'kid221', kind: 'vague', coordinator: 'kid221', parentRunId: 'legacy221' }, DEFAULT_BUS_SWITCHES);
  verbSend(r.ctx('kid221', undefined, 'kid221'), { kind: 'status', to: 'legacy221', toRunId: 'legacy221', thread: null, body: 'to legacy lead' });
  // Older app without `runId` in /resolveHandle → undefined → not judged (backward compatible).
  verbSend(r.ctx('lead221', undefined, 'lead221'), { kind: 'status', to: 'w-plain', thread: null, body: 'old app' });
  assert.equal(r.fails.length, 0, 'no arm was refused');
});

test('#436 — ask crosses to an unrelated run (filed in ITS run); a gate does not; gate --to human is exempt', (t) => {
  const r = rig(t);
  startRun(r.ctx('x').db, { id: 'ws-other-lead', kind: 'mission', coordinator: 'ws-other-lead' }, DEFAULT_BUS_SWITCHES);
  verbAsk(r.ctx('ops'), 'ws-other-lead', 'may I?');
  assert.deepEqual(
    bus.check(r.db, 'ws-other-lead', 'ws-other-lead').messages.map((m) => [m.kind, m.sender, m.body]),
    [['question', 'ops', 'may I?']],
  );
  assert.throws(() => verbGate(r.ctx('ops'), 'open', ['--to', 'ws-other-lead', 'ruling needed']));
  assert.match(r.fails[0], /orchestra gate open: a decision gate to ws-other-lead is outside your related runs/);
  assert.match(r.fails[0], /only a coordinator gives or withdraws the right to act/i);
  assert.equal(r.db.prepare('SELECT COUNT(*) AS c FROM decision_gates').get().c, 0, 'no gate row');
  // #161 human-directed gates read through the app's all-runs surface, not the
  // run topology — never judged by this guard.
  verbGate(r.ctx('ops'), 'open', ['--to', 'human', 'human ruling needed']);
  assert.ok(Number(r.out[r.out.length - 1]) > 0, 'a human-directed gate still opens');
});
