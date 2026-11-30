// #744 — essai 12B (v0.5.404) stopped at 3/7: an EMPTY follow-up (no commit beyond the target) was adopted as merged without a PR, the point it carried held NMC-6304 for ever, and the hold hid the SYNC order of an upstream merged at another head.
// The replay (`empty-carrier-hold`: U / P / X / D → C1–C3, D raises point 1 about the merged P and point 2 about its dependent C1) must end 7/7; the rules below each have a mutant (scripts/fanout-empty-carrier-mutants.mjs).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDummy, parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { DEFAULT_OPTIONS, newCtx, renderConnectAsk, renderSyncOrder, stepDeliver, type LoopDeps } from './fanout-loop.ts';
import { stepOpenPoints } from './fanout-loop-points.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { readLoopState, updateLoopState, withLoop } from './fanout-loop-side.ts';
import { applyPlan } from './fanout-plan.ts';
import { applyTicketPatch, newState, reconcile, type Reality } from './fanout-state.ts';
import { answerRecheck, emptyClaimPoints, recordOpenPoint, renderPointsForReviewer } from './fanout-open-point.ts';
import { renderSummary, summarize } from './fanout-audit.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-empty-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const OPTS = { stallMs: 4 * 3_600_000, maxPasses: 400 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const ALL7 = ['C1', 'C2', 'C3', 'D', 'P', 'U', 'X'];

// ── the replay ────────────────────────────────────────────────────────────────────────────────────────────────────
test('12B replay: an empty carrier is never adopted nor given a PR; its REVIEWER verifies « nothing to change », the point settles, the carrier leaves the run; the SYNC order of the upstream merged at another head goes out WHILE D is held — 7/7', async () => {
  const home = tmp();
  const sc = load('empty-carrier-hold');
  const r = await runDummyLoop({ home, scenario: sc, options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].filter((t) => ALL7.includes(t)).sort(), ALL7, '7/7');
  assert.deepEqual(r.result.report.parked, []);
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'empty-carrier-hold');
  // rule 1 — never adopted, never a PR on nothing
  assert.equal(ev.filter((e) => e.kind === 'adopt' && e.ticket === 'P-op1').length, 0, 'the empty carrier is not adopted as merged');
  assert.equal(r.world.events.filter((e) => e.ev === 'pr-refused' || (e.ev === 'pr-open' && e.ticket === 'P-op1')).length, 0, 'no `gh pr create` on a branch with nothing beyond the target');
  assert.ok(ev.some((e) => e.kind === 'skip' && e.reason === 'empty-head-claim' && e.ticket === 'P-op1'), 'the empty head is said, not nominated');
  assert.equal(ev.filter((e) => e.kind === 'nominate' && e.ticket === 'P-op1').length, 0);
  assert.equal(ev.filter((e) => e.kind === 'order' && e.order === 'push').length, 0, 'a follow-up that claims « nothing to change » is read by a reviewer, not ordered to push');
  assert.ok(ev.some((e) => e.kind === 'review-brief' && e.ticket === 'P-op1'), 'a reviewer is started on the claim');
  const rec = ev.find((e) => e.kind === 'record' && e.ticket === 'P-op1');
  assert.ok(rec && rec.verdict === 'approve' && JSON.stringify(rec.addressed) === '[1]', JSON.stringify(rec));
  const settled = ev.find((e) => e.kind === 'point-settle' && e.point === 1);
  assert.ok(settled, 'settled by the reviewer who verified the claim');
  assert.ok(!ev.some((e) => e.kind === 'point-decide' && e.point === 1), 'not by the fixed rule');
  const drop = ev.find((e) => e.kind === 'drop' && e.ticket === 'P-op1');
  assert.ok(drop && drop.reason === 'nothing-to-change-verified', JSON.stringify(drop));
  assert.equal(readLoopState(home, 'empty-carrier-hold')!.tickets['P-op1'].status, 'dropped', 'the empty carrier leaves the run — never merged');
  // rule 2 — the hold does not hide the SYNC order
  const held = ev.filter((e) => e.kind === 'approval-held' && e.ticket === 'D' && e.reason === 'open-point');
  const sync = ev.find((e) => e.kind === 'order' && e.order === 'rebase' && e.ticket === 'D');
  assert.ok(held.length > 0 && sync, 'D is held and gets its rebase order');
  assert.ok(sync!.ts < settled!.ts, `the order (${sync!.ts}) goes out before the hold is lifted (${settled!.ts})`);
  assert.equal(ev.filter((e) => e.kind === 'order' && e.order === 'rebase' && e.ticket === 'D').length, 1, 'ONE order, the new head came');
  assert.ok(ev.some((e) => e.kind === 'deliver-refused' && e.ticket === 'D' && e.reason === 'upstream-changed' && e.by === 'upstreams'));
  // rule 3 — the prose names the holds the typed journal names (point 2 is raised BY D about its dependent: it releases D)
  const heldPoints = new Set(held.map((e) => e.point));
  assert.deepEqual([...heldPoints], [1]);
  const stateLines = r.log.filter((l) => /state D: .*held by open point/.test(l));
  assert.ok(stateLines.length > 0);
  for (const l of stateLines) assert.match(l, /held by open point 1\b(?!, )/, l);
  assert.ok(!r.log.some((l) => /held by open points 1, 2/.test(l)));
  // …and the audit counts events and points apart
  const brk = ev.filter((e) => e.kind === 'deadlock-break');
  assert.ok(brk.length >= 1);
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'empty-carrier-hold' } as never);
  assert.equal(sum.deadlockBreaks, brk.length);
  assert.deepEqual(sum.deadlockPoints, ['2']);
});

test('12B replay, variant: the reviewer does NOT accept « nothing to change » — the implementer is sent back, pushes a real commit, the follow-up is nominated, reviewed and MERGED through its PR; the point is settled by that review', async () => {
  const home = tmp();
  const base = load('empty-carrier-hold');
  const sc: Scenario = { ...base, run: 'empty-carrier-denied', agents: { ...base.agents, 'P-op1': { implementer: [{ do: 'nominate' }, { do: 'fix', afterMs: 900_000 }], reviewer: [{ do: 'changes' }, { do: 'approve' }] } } };
  const r = await runDummyLoop({ home, scenario: sc, options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].filter((t) => ALL7.includes(t)).sort(), ALL7);
  assert.ok(r.result.report.merged.includes('P-op1'), 'the carrier merged through its PR, with a commit of its own');
  const ev = journal(home, 'empty-carrier-denied');
  const recs = ev.filter((e) => e.kind === 'record' && e.ticket === 'P-op1');
  assert.deepEqual(recs.map((e) => e.verdict), ['changes-requested', 'approve'], 'the claim was refused, then the real change approved');
  assert.ok(r.world.events.some((e) => e.ev === 'corrections-batch' && e.ticket === 'P-op1'), 'the implementer was sent back');
  assert.ok(ev.some((e) => e.kind === 'point-settle' && e.point === 1));
  assert.ok(!ev.some((e) => e.kind === 'drop' && e.ticket === 'P-op1'));
  assert.deepEqual(r.violations, []);
});

// ── any other ticket that signals an empty head: an order to push work, never an adoption, never a PR ─────────────
const solo = (run: string, steps: Scenario['agents'] extends infer A ? NonNullable<A>[string]['implementer'] : never): Scenario => ({ version: 1, run, repo: { tickets: [{ id: 'T1', dependsOn: [], spec: 'spec/T1.md' }] }, agents: { T1: { implementer: steps } } });
test('an empty head of a plain ticket: ONE order to push work (the push step), the head it pushes is nominated and merged — nothing was adopted on the empty one', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: solo('empty-ticket', [{ do: 'nominate' }, { do: 'push' }, { do: 'nominate' }]), options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  assert.deepEqual(r.result.report.merged, ['T1']);
  const ev = journal(home, 'empty-ticket');
  assert.deepEqual(ev.filter((e) => e.kind === 'order' && e.order === 'push').map((e) => e.n), [1]);
  assert.equal(ev.filter((e) => e.kind === 'adopt').length, 0);
  assert.ok(ev.some((e) => e.kind === 'skip' && e.reason === 'empty-head' && e.ticket === 'T1'));
});
test('an empty head of a plain ticket that never pushes: exactly 2 orders, then a bounded wait for a person — never adopted, never a PR, the run ends not-merged', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: solo('empty-ticket-silent', [{ do: 'nominate' }]), options: { stallMs: 60 * 60_000, maxPasses: 400 } });
  assert.notEqual(r.result.exit, 0);
  assert.deepEqual(r.result.report.merged, []);
  const ev = journal(home, 'empty-ticket-silent');
  assert.deepEqual(ev.filter((e) => e.kind === 'order' && e.order === 'push').map((e) => e.n), [1, 2], 'two orders, no more');
  assert.ok(ev.some((e) => e.kind === 'skip' && e.reason === 'empty-head-unanswered'));
  assert.equal(ev.filter((e) => e.kind === 'adopt').length, 0);
  assert.equal(r.world.events.filter((e) => e.ev === 'pr-open' || e.ev === 'pr-refused').length, 0, 'no PR on nothing, no retry every pass');
});

// ── the point is about a head that is already behind: the raiser is answered FIRST ───────────────────────────────
test('a point about a head the other ticket has already moved past is REFUSED at once ([open-point-stale]: the head tested, the current one) — nothing opened, no follow-up, no order; 2/2', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('stale-point-refused'), options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  const refused = r.world.events.find((e) => e.ev === 'point-refused');
  assert.ok(refused && /\[open-point-stale\] T1 has moved since the head you tested/.test(String(refused.error)), JSON.stringify(refused));
  const ev = journal(home, 'stale-point-refused');
  assert.equal(ev.filter((e) => e.kind === 'point-open' || e.kind === 'follow-up' || (e.kind === 'order' && e.order === 'point')).length, 0, 'the point was never opened');
  assert.equal(readLoopState(home, 'stale-point-refused')!.openPoints, undefined);
});
test('recordOpenPoint: the tested head is `--at`, else what the raiser was built on; the same head as now = accepted; an older one = refused naming both; a malformed --at is refused', () => {
  const now = '2026-11-30T10:00:00.000Z';
  const NEW = 'b'.repeat(40);
  const base = recWorld();
  const st = { ...base, tickets: { ...base.tickets, N: { ...base.tickets.N, head: NEW, implementer: 'impl-N' }, F: { ...base.tickets.F, followUpOf: null, fixes: [], status: 'started' as const, builtOn: { N: H }, implementer: 'impl-F' } } } as typeof base;
  const raise = (extra: { at?: string }, s = st) => recordOpenPoint(s, 'F', { about: 'N', text: 'N must read the supplier stock in src/N.ts', callerId: 'impl-F', callerVouched: true, now, ...extra });
  assert.throws(() => raise({}), /\[open-point-stale\][^]*you tested aaaaaaaaaaaa, it is now bbbbbbbbbbbb/, 'built on an older head');
  assert.throws(() => raise({ at: H }), /open-point-stale/, '--at an older head');
  assert.equal(raise({ at: NEW }).point.testedHead, NEW, '--at the current head: accepted even though it was built on an older one');
  assert.equal(raise({ at: NEW.slice(0, 12) }).point.status, 'open', 'a prefix is the same head');
  assert.throws(() => raise({ at: 'zz' }), /--at must be the head/);
  const fresh = { ...st, tickets: { ...st.tickets, F: { ...st.tickets.F, builtOn: { N: NEW } } } } as typeof base;
  assert.equal(raise({}, fresh).point.status, 'open', 'built on the current head: accepted');
  const unknown = { ...st, tickets: { ...st.tickets, F: { ...st.tickets.F, builtOn: {} } } } as typeof base;
  assert.equal(raise({}, unknown).point.status, 'open', 'nothing says what it tested: accepted (as before)');
});

const recheckOf = async (answer: 'gone' | 'still' | null, run: string, extra: Record<string, number> = {}) => {
  const home = tmp();
  const base = load('stale-point-recheck');
  const steps = answer ? base.agents!.T2.implementer!.map((x) => (x.do === 'recheck' ? { ...x, answer } : x)) : base.agents!.T2.implementer!.filter((x) => x.do !== 'recheck');
  const r = await runDummyLoop({ home, scenario: { ...base, run, agents: { ...base.agents, T2: { implementer: steps } } }, options: { ...OPTS, ...extra } });
  return { r, ev: journal(home, run), home };
};
test('the ticket moved BEFORE the first order (raised at H1, loop reads H2): the RAISER is asked first; `gone` withdraws the point — T1\'s implementer is never ordered; 2/2', async () => {
  const { r, ev, home } = await recheckOf('gone', 'recheck-gone');
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  assert.ok(ev.some((e) => e.kind === 'recheck' && e.reason === 'asked' && e.point === 1 && e.tested !== e.head));
  assert.ok(ev.some((e) => e.kind === 'recheck' && e.reason === 'gone'));
  assert.equal(ev.filter((e) => e.kind === 'order' && e.order === 'point').length, 0, 'the other ticket was never ordered about a point its raiser withdrew');
  const p = readLoopState(home, 'recheck-gone')!.openPoints![0];
  assert.equal(p.status, 'settled');
  assert.match(p.settled?.text ?? '', /withdrawn by T2/);
  assert.deepEqual(r.violations, []);
});
test('…`still`: THEN T1\'s implementer is ordered (after the answer, never before)', async () => {
  const { r, ev } = await recheckOf('still', 'recheck-still');
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  const asked = ev.findIndex((e) => e.kind === 'recheck' && e.reason === 'asked');
  const ordered = ev.findIndex((e) => e.kind === 'order' && e.order === 'point');
  assert.ok(asked >= 0 && ordered > asked, 'the re-check came BEFORE the order');
  assert.ok(ev.some((e) => e.kind === 'recheck' && e.reason === 'still'));
});
test('…the raiser never answers: 2 asks, then the order goes out anyway (the loop never waits for a person)', async () => {
  const { r, ev } = await recheckOf(null, 'recheck-silent', { orderWaitMs: 60_000 });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  assert.deepEqual(ev.filter((e) => e.kind === 'recheck' && e.reason === 'asked').map((e) => e.n), [1, 2]);
  const un = ev.findIndex((e) => e.kind === 'recheck' && e.reason === 'unanswered');
  assert.ok(un >= 0 && ev.findIndex((e) => e.kind === 'order' && e.order === 'point') > un);
});
/** the gate before a FOLLOW-UP opens (about already merged, point raised before the raiser could be told): the same ask, hand-made world */
async function mergedStaleWorld() {
  const home = tmp();
  const run = 'merged-stale';
  const d = buildDummy({ home, run, scenario: load('empty-carrier-hold') });
  const now = d.now();
  const NEW = 'c'.repeat(40);
  updateLoopState(home, run, () => {
    let s = applyPlan(newState(run, { target: 'main', switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' } as never, now }), d.plan, now);
    s = applyTicketPatch(s, 'P', { status: 'merged', head: NEW }, now);
    s = applyTicketPatch(s, 'D', { status: 'started', branch: 'impl-D', implementer: 'impl-D' }, now);
    s = { ...s, tickets: { ...s.tickets, D: { ...s.tickets.D, builtOn: { P: H } } }, openPoints: [{ id: 1, from: 'D', about: 'P', text: 'a point about the merged P in src/P.ts', at: now, status: 'open', aboutHead: NEW, aboutTree: null }] } as typeof s;
    return withLoop(s);
  });
  const woken: Array<{ ws: string; text: string }> = [];
  const deps = { home, run, caller: run, fleet: { ...d.fleet, live: () => true, idleFor: () => null, wake: async (ws: string, text: string) => { woken.push({ ws, text }); } }, forge: d.forge, git: d.git, now: d.now, sleep: d.sleep, log: () => {}, options: { ...DEFAULT_OPTIONS, orderWaitMs: 60_000 } } as unknown as LoopDeps;
  return { ctx: newCtx(deps, 1, new Map()), woken, st: () => readLoopState(home, run)!, clock: d };
}
test('about MERGED, raiser built on an older head: the follow-up does NOT open before the raiser is asked; `still` opens it; two unanswered asks open it too', async () => {
  const w = await mergedStaleWorld();
  await stepOpenPoints(w.ctx);
  assert.equal(w.woken.length, 1);
  assert.match(w.woken[0].text, /^RECHECK POINT 1 — P has moved since the head you tested: it is now at c{12} \(merged\)/);
  assert.equal(w.st().openPoints![0].followUp, undefined, 'no follow-up yet');
  updateLoopState(w.ctx.deps.home, w.ctx.deps.run, (c) => withLoop(answerRecheck(c!, 1, { answer: 'still', callerId: 'impl-D', callerVouched: true, now: w.ctx.deps.now() }), c!.loop));
  await stepOpenPoints(w.ctx);
  assert.equal(w.st().openPoints![0].followUp, 'P-op1', 'answered `still`: the follow-up opens');
  const u = await mergedStaleWorld();
  await stepOpenPoints(u.ctx); // ask 1
  const wait = (ms: number) => new Promise<void>((res) => { u.clock.world.advance(ms); res(); });
  await wait(2 * 60_000); await stepOpenPoints(u.ctx); // ask 2
  assert.equal(u.woken.length, 2);
  await wait(2 * 60_000); await stepOpenPoints(u.ctx);
  assert.equal(u.st().openPoints![0].recheck?.answer, 'unanswered');
  assert.equal(u.st().openPoints![0].followUp, 'P-op1', 'unanswered: the loop goes on');
});

// ── every CONNECT / SYNC / rebase order carries the heads of the upstreams NOW ───────────────────────────────────
test('(b) the CONNECT and the SYNC / rebase orders carry the upstream heads as they are now (state + git), and the journal lists them; byte-identical when there is none', async () => {
  const home = tmp();
  const texts: Array<{ ws: string; text: string }> = [];
  const r = await runDummyLoop({ home, scenario: load('empty-carrier-hold'), options: OPTS, wrap: (d) => ({ ...d, fleet: { ...d.fleet, async wake(ws, text) { texts.push({ ws, text }); return d.fleet.wake(ws, text); } } }) });
  assert.equal(r.result.exit, 0);
  const ev = journal(home, 'empty-carrier-hold');
  const merge = r.world.events.find((e) => e.ev === 'merge' && e.ticket === 'U')!;
  const sync = texts.find((x) => x.ws === 'ws-impl-D' && /^SYNC /.test(x.text))!;
  assert.match(sync.text, /Upstream heads NOW[^]*\n {2}U: MERGED at [0-9a-f]{12} — you built on [0-9a-f]{12} \(it moved\)/);
  assert.ok(sync.text.includes(`U: MERGED at ${String(merge.head).slice(0, 12)}`), 'the head U MERGED at');
  const rebase = ev.find((e) => e.kind === 'order' && e.order === 'rebase' && e.ticket === 'D')!;
  assert.deepEqual(rebase.upstreamHeads, [`U@${String(merge.head).slice(0, 12)}`]);
  const connect = texts.find((x) => x.ws === 'ws-impl-D' && /^CONNECT /.test(x.text))!;
  assert.match(connect.text, /Upstream heads NOW[^]*\n {2}U: (nominated|gated|started) at [0-9a-f]{12} \(branch impl-U\) — you are not connected to it yet/);
  assert.ok(ev.some((e) => e.kind === 'order' && e.order === 'connect' && e.ticket === 'D' && Array.isArray(e.upstreamHeads)));
  const bare = { ticket: 'D', upstream: 'U', branch: 'impl-U', head: 'a'.repeat(40) };
  assert.equal(renderConnectAsk({ ...bare, heads: '' }), renderConnectAsk(bare), 'no heads: the CONNECT is what it was');
  const so = { ticket: 'D', target: 'main', pr: 4, reason: 'merge-conflict', detail: 'x' };
  assert.equal(renderSyncOrder({ ...so, heads: '' }), renderSyncOrder(so));
  assert.ok(renderSyncOrder({ ...so, heads: 'HEADS' }).endsWith('\nHEADS'));
});

test('the re-check answer is the raiser\'s own: another ticket\'s implementer, an unvouched caller, a point nobody asked about — refused', () => {
  const now = '2026-11-30T10:00:00.000Z';
  const base = recWorld();
  const st = { ...base, tickets: { ...base.tickets, N: { ...base.tickets.N, implementer: 'impl-N', status: 'merged' as const }, F: { ...base.tickets.F, implementer: 'impl-F', followUpOf: null, fixes: [] } }, openPoints: [{ id: 1, from: 'F', about: 'N', text: 'a point about the merged N in src/N.ts', at: now, status: 'open' as const, aboutHead: H, aboutTree: null, recheck: { head: H, at: now, n: 1 } }] } as typeof base;
  assert.throws(() => answerRecheck(st, 1, { answer: 'gone', callerId: 'impl-N', callerVouched: true, now }), /only F's implementer/);
  assert.throws(() => answerRecheck(st, 1, { answer: 'gone', callerId: 'impl-F', callerVouched: false, now }), /could not vouch/);
  assert.throws(() => answerRecheck({ ...st, openPoints: [{ ...st.openPoints![0], recheck: undefined }] }, 1, { answer: 'gone', callerId: 'impl-F', callerVouched: true, now }), /did not ask/);
  const done = answerRecheck(st, 1, { answer: 'gone', callerId: 'impl-F', callerVouched: true, now });
  assert.equal(done.openPoints![0].status, 'settled');
  assert.equal(answerRecheck(st, 1, { answer: 'still', callerId: 'impl-F', callerVouched: true, now }).openPoints![0].recheck?.answer, 'still');
});
test('the reviewer\'s brief carries the claim « nothing to change » only for a follow-up with a head, no PR and an open point', () => {
  const now = '2026-11-30T10:00:00.000Z';
  const s0 = recWorld();
  const mk = (patch: object, pr: number | null = null) => ({ ...s0, tickets: { ...s0.tickets, N: { ...s0.tickets.N, status: 'merged' as const }, F: { ...s0.tickets.F, status: 'started' as const, pr, ...patch } }, openPoints: [{ id: 1, from: 'N', about: 'N', text: 'x', at: now, status: 'open' as const, aboutHead: H, aboutTree: null, followUp: 'F' }] }) as typeof s0;
  const withClaim = mk({});
  assert.deepEqual(emptyClaimPoints(withClaim, 'F').map((p) => p.id), [1]);
  assert.match(renderPointsForReviewer({ ...withClaim, openPoints: [{ ...withClaim.openPoints![0], from: 'F2' }] } as typeof s0, 'F'), /Claim to verify — NOTHING TO CHANGE[\s\S]*"addressed":\[1\]/);
  assert.deepEqual(emptyClaimPoints(mk({}, 7), 'F'), [], 'with a PR there is a diff to review');
  assert.deepEqual(emptyClaimPoints(mk({ head: null }), 'F'), [], 'no head recorded: nothing to read');
  assert.deepEqual(emptyClaimPoints(mk({ followUpOf: null }), 'F'), [], 'not a follow-up');
  assert.deepEqual(emptyClaimPoints(mk({ status: 'nominated' }), 'F'), [], 'nominated: a real candidate');
});

// ── rule 1: reconcile never adopts a follow-up by ancestry ────────────────────────────────────────────────────────
const H = 'a'.repeat(40);
function recWorld(): ReturnType<typeof newState> {
  const now = '2026-11-30T10:00:00.000Z';
  let s = newState('r1', { target: 'main', now, switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' } as never });
  s = applyPlan(s, { version: 1, tickets: ['F', 'N'].map((id) => ({ id, title: id, spec: `spec/${id}.md`, specText: `Ticket ${id}.`, dependsOn: [] })), interfaces: {} } as never, now);
  for (const id of ['F', 'N']) s = { ...s, tickets: { ...s.tickets, [id]: { ...s.tickets[id], status: 'nominated' as const, branch: `impl-${id}`, head: H } } };
  s = { ...s, tickets: { ...s.tickets, F: { ...s.tickets.F, followUpOf: 'N', fixes: ['op-1'] } } };
  return s;
}
test('rule 1: a follow-up whose branch tip is in the target is NOT merged (it holds nothing of its own) — only its MERGED PR adopts it; a plain nominated ticket is still adopted by ancestry', () => {
  const s = recWorld();
  const contained: Reality = { F: { branchHead: H, mergedIntoTarget: true, pr: null }, N: { branchHead: H, mergedIntoTarget: true, pr: null } };
  const plan = reconcile(s, contained);
  assert.equal(plan.writeBack.some((w) => w.ticket === 'F' && w.patch.status === 'merged'), false, 'the empty follow-up is not adopted');
  assert.equal(plan.writeBack.some((w) => w.ticket === 'N' && w.patch.status === 'merged'), true, 'control: the instrument can say merged');
  const viaPr: Reality = { F: { branchHead: H, mergedIntoTarget: true, pr: { state: 'MERGED', headRefOid: H, baseRefName: 'main' } } };
  assert.equal(reconcile(s, viaPr).writeBack.some((w) => w.ticket === 'F' && w.patch.status === 'merged'), true, 'a follow-up whose PR merged on the target is adopted');
});

// ── rule 1b: a carrier merged without its reviewer never holds the point ──────────────────────────────────────────
test('rule 1b: a point whose carrier is MERGED (adopted, merged by hand) is decided by the fixed rule at once — the raiser is never held by a carrier that is done', async () => {
  const home = tmp();
  const run = 'carrier-merged';
  const d = buildDummy({ home, run, scenario: load('empty-carrier-hold') });
  const now = d.now();
  updateLoopState(home, run, () => {
    let s = applyPlan(newState(run, { target: 'main', switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' } as never, now }), d.plan, now);
    s = applyTicketPatch(s, 'P', { status: 'merged', head: H }, now);
    s = applyTicketPatch(s, 'D', { status: 'started', branch: 'impl-D', implementer: 'impl-D', dependsOn: ['U'] }, now);
    s = { ...s, tickets: { ...s.tickets, 'P-op1': { ...s.tickets.P, status: 'merged' as const, followUpOf: 'P', fixes: ['op-1'], branch: 'impl-P-op1', pr: null } }, openPoints: [{ id: 1, from: 'D', about: 'P', text: 'a point about the merged P in src/P.ts', at: now, status: 'open', aboutHead: H, aboutTree: null, followUp: 'P-op1' }] } as typeof s;
    return withLoop(s);
  });
  const deps = { home, run, caller: run, fleet: { ...d.fleet, live: () => true }, forge: d.forge, git: d.git, now: d.now, sleep: d.sleep, log: () => {}, options: { ...DEFAULT_OPTIONS } } as unknown as LoopDeps;
  const ctx = newCtx(deps, 1, new Map());
  await stepOpenPoints(ctx);
  const p = readLoopState(home, run)!.openPoints![0];
  assert.equal(p.status, 'settled');
  assert.equal(p.settled?.how, 'decided');
  assert.match(p.settled?.text ?? '', /merged and its reviewer never addressed the point/);
});

// ── rule 2: no approval (a hold voids it) never hides the SYNC order ─────────────────────────────────────────────
const OLD = 'a'.repeat(40), MERGED = 'b'.repeat(40), OLD_HEAD = 'd'.repeat(40), TREE = 'f'.repeat(40);
function noApprovalWorld(o: { asked?: boolean; upMerged?: boolean }) {
  const home = tmp();
  const run = 'up744';
  const sc = load('upstream-merged-moved');
  const d = buildDummy({ home, run, scenario: sc });
  const now = d.now();
  updateLoopState(home, run, () => {
    let s = applyPlan(newState(run, { target: 'main', switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' } as never, now }), d.plan, now);
    s = applyTicketPatch(s, 'T1', { branch: 'impl-T1', pr: 1, head: MERGED, status: o.upMerged === false ? 'nominated' : 'merged' }, now);
    s = applyTicketPatch(s, 'T2', { branch: 'impl-T2', implementer: 'impl-T2', pr: 2, head: OLD_HEAD, status: 'started' }, now);
    if (!o.asked) s = applyTicketPatch(s, 'T2', { builtOn: { T1: OLD } }, now);
    const w = withLoop(s);
    return o.asked ? withLoop(s, { ...w.loop, asked: { T2: { T1: OLD } }, askedTo: { T2: { T1: 'impl-T2' } } }) : w; // T2 has NO recorded approval: nothing is in `ctx.approved`
  });
  const woken: Array<{ ws: string; text: string }> = [];
  const lines: string[] = [];
  const prState = async (n: number) => (n === 1 ? { state: 'merged' as const, head: MERGED, mergeable: 'MERGEABLE' } : { state: 'open' as const, head: OLD_HEAD, mergeable: 'MERGEABLE' });
  const deps = { home, run, caller: run, fleet: { ...d.fleet, live: () => true, wake: async (ws: string, text: string) => { woken.push({ ws, text }); } }, forge: { ...d.forge, prState }, git: { ...d.git, isMerged: async () => false, tree: async () => TREE }, now: d.now, sleep: d.sleep, log: (l: string) => lines.push(l), options: { ...DEFAULT_OPTIONS } } as unknown as LoopDeps;
  return { ctx: newCtx(deps, 1, new Map()), woken, lines, st: () => readLoopState(home, run)! };
}
test('rule 2: a ticket with NO approval whose upstream merged at another head gets the SYNC order (journaled refusal + order), once; the same head is not ordered twice', async () => {
  const w = noApprovalWorld({});
  await stepDeliver(w.ctx);
  assert.equal(w.woken.length, 1);
  assert.match(w.woken[0].text, /^SYNC main/);
  assert.equal(w.st().loop.orders.T2?.reason, 'upstream-changed');
  assert.ok(w.lines.some((l) => /T2: not deliverable — upstream-changed/.test(l)));
  assert.ok(w.lines.some((l) => /T2: not delivered — no recorded approval/.test(l)), 'the no-approval skip is still said');
  await stepDeliver(w.ctx); // same head, order spaced by orderWaitMs: no second send
  assert.equal(w.woken.length, 1);
});
test('rule 2: no order while a CONNECT is in flight (asked, not yet recorded) — the head it pushes holds the upstream — nor while the upstream is not merged', async () => {
  const inFlight = noApprovalWorld({ asked: true });
  await stepDeliver(inFlight.ctx);
  assert.equal(inFlight.woken.length, 0, 'asked to connect, builtOn not recorded: the move is already ordered');
  const unmerged = noApprovalWorld({ upMerged: false });
  await stepDeliver(unmerged.ctx);
  assert.equal(unmerged.woken.length, 0, 'an upstream that is not merged is the connect step\'s business');
});

// ── rule 3: the audit says events and points apart ───────────────────────────────────────────────────────────────
test('rule 3: the audit prints the break EVENTS and the distinct POINTS — 6 events of one point read "1 point(s) broken (7), 6 break event(s)", never "1 broken"', () => {
  const ev = (rest: Partial<LoopEvent>, i: number): LoopEvent => ({ kind: 'deadlock-break', reason: 'dependent', ts: `2026-11-30T19:0${i}:00.000Z`, pass: i, step: 'approvals', ...rest } as LoopEvent);
  const events = [ev({ point: 7 }, 0), ...[1, 2, 3, 4, 5].map((i) => ev({ point: 7, repeat: i }, i))];
  const s = summarize({ events, tickets: [], bad: 0, run: 'r' } as never);
  assert.equal(s.deadlockBreaks, 6);
  assert.deepEqual(s.deadlockPoints, ['7']);
  const text = renderSummary(s, 'T').join('\n');
  assert.match(text, /deadlocks     1 point\(s\) broken \(7\), 6 break event\(s\) in the journal/);
  const two = summarize({ events: [...events, ev({ point: 9 }, 6)], tickets: [], bad: 0, run: 'r' } as never);
  assert.deepEqual([two.deadlockBreaks, two.deadlockPoints], [7, ['7', '9']]);
});
