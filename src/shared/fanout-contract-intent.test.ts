// #733 — a contract the consumer meets in INTENT: (1) `met-equivalent` is accepted only with evidence the code can check, journaled and counted; (2) the same contract finding held on the same tree twice opens a CONTRACT point (the plan step amends
// the text or confirms it) instead of parking; (3) the run-3 replay on the dummy fleet ends 7/7 by `met-equivalent` and by an amended contract; (4) the stored shape (version, amendments, the point) reads back and refuses what it does not know.
// Every rule has its must-pass and its must-FAIL arm; scripts/fanout-contract-intent-mutants.mjs removes ONE rule at a time and these must go red.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDummy, parseScenario, runDummyLoop } from './fanout-loop-dummy.ts';
import { applyPlan } from './fanout-plan.ts';
import { PlanContractSchema } from './fanout-plan.ts';
import { recordReview, type RecordInput } from './fanout-record.ts';
import { FanoutStateError, SeatRefusal, newState, parseState, readState, stateFile, writeStateAtomic, type FanoutState } from './fanout-state.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { eventsFile, readEvents } from './fanout-loop-events.ts';
import { recordEvent } from './fanout-journal.ts';
import { summarize, renderSummary } from './fanout-audit.ts';
import { contractFindingId, contractVersion, equivalentEvidenceGap, notMetFragmentGap } from './fanout-contracts.ts';
import { amendmentParties, answeredCurrent, applyContractAnswer, contractPlanRequest, contractPointRefusal, heldContracts, openContractPoint, parseContractAnswer, recordContractAnswer, renderContractPlanBrief } from './fanout-contract-point.ts';
import { dispatchContractPlan, submitContractAnswer } from './fanout-contract-plan-host.ts';
import { openPointBlocked, openPointRefusal, openPointsOf, pointReleases } from './fanout-open-point.ts';
import { MET_EQUIVALENT_GUIDE } from './fanout-review-brief.ts';
import { renderBriefOf } from './fanout-review.ts';
import { renderContractAmendedOrder } from './fanout-loop-contract-point.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'contract-intent-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const here = path.dirname(new URL(import.meta.url).pathname);
const load = (name: string) => parseScenario(JSON.parse(fs.readFileSync(path.join(here, 'fanout-loop-scenarios', `${name}.json`), 'utf8')));
const NOW = '2026-11-30T10:00:00.000Z';
const MUST = 'before the draft re-shipment opens, the device of a returned parcel is in the rma state at the supplier stock and the order line no longer holds it';
const FRAG = 'before the draft re-shipment opens';
const HEAD = 'a'.repeat(40);

/** The run-3 replay's state: T1 owns c-rma, T2 consumes it; T2 has a recorded reviewer briefed on HEAD. */
function seed(extra: { read?: string[] } = {}): FanoutState {
  const sc = load('contract-met-equivalent');
  const d = buildDummy({ home: tmp(), run: 'r', scenario: sc });
  const plan = { ...d.plan, contracts: [{ ...d.plan.contracts![0], ...(extra.read ? { trigger: { kind: 'state' as const, name: 'stock item state = rma', read: extra.read } } : {}) }] };
  let s = applyPlan(newState('r', { target: 'main', switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' }, now: NOW }), plan, NOW);
  s = { ...s, tickets: { ...s.tickets, T2: { ...s.tickets.T2, status: 'nominated', head: HEAD, branch: 'impl-T2', review: { reviewer: { id: 'rev-T2', name: 'review-T2', at: NOW }, head: HEAD, base: null, briefs: [{ n: 1, kind: 'spawn', head: HEAD, base: null, hash: 'f'.repeat(64), text: 't', reviewer: 'rev-T2', at: NOW }] } } } };
  s = { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, status: 'merged', head: 'b'.repeat(40), mergedAccepted: 'b'.repeat(40) } } as never }; // T2's upstream is merged: a consumer of it can be nominated
  return s;
}
const FILE = Array.from({ length: 12 }, (_, k) => `line ${k + 1} of the consumer`).join('\n');
const rec = (s: FanoutState, input: Partial<RecordInput>, verdict: 'approve' | 'changes-requested' = 'approve', files: Record<string, string> = { 'src/c.ts': FILE }): FanoutState =>
  recordReview(s, 'T2', { head: HEAD, verdict, input: { findings: {}, fixed: [], ...input } as RecordInput, callerId: 'rev-T2', callerVouched: true, tree: 'c'.repeat(40), now: NOW, textOnHead: (p) => files[p] ?? null });
const refused = (fn: () => unknown, code: string): void => { let err: unknown = null; try { fn(); } catch (e) { err = e; } assert.ok(err instanceof SeatRefusal && err.refusal === code && err.message.startsWith(`[${code}]`), `expected [${code}], got ${err instanceof Error ? err.message.slice(0, 240) : 'nothing thrown'}`); };
const OK = { contracts: { 'c-rma': 'met-equivalent' as const }, contractEvidence: { 'c-rma': 'src/c.ts:7 the line hides the order line as soon as the parcel is returned' }, contractNotMet: { 'c-rma': FRAG } };

// ── rule 1: `met-equivalent` ────────────────────────────────────────────────────────────────────────────────────────
test('R1 met-equivalent with evidence that exists on the head and a verbatim part of the sentence is recorded: an approve, no finding, the version it judged, the answer journaled', () => {
  const s = rec(seed(), OK);
  const r = s.tickets.T2.reviews![0];
  assert.equal(r.verdict, 'approve');
  assert.deepEqual([r.contracts, r.contractEvidence, r.contractNotMet, r.contractVersions], [OK.contracts, OK.contractEvidence, OK.contractNotMet, { 'c-rma': 1 }]);
  assert.deepEqual(Object.keys(s.tickets.T2.findings), [], '`met-equivalent` makes no finding (an `unmet` makes contract-c-rma)');
  const ev = recordEvent(s, 'T2', { findings: {}, fixed: [], ...OK } as RecordInput);
  assert.deepEqual(ev.contracts, ['c-rma=met-equivalent'], 'the journal line carries the answer');
  const un = rec(seed(), { contracts: { 'c-rma': 'unmet' } }, 'changes-requested');
  assert.equal(un.tickets.T2.findings['contract-c-rma'].severity, 'BLOCKING', 'the same sentence answered `unmet` is the BLOCKING finding it always was');
  assert.equal(parseState(JSON.parse(JSON.stringify(s))).tickets.T2.reviews![0].contracts!['c-rma'], 'met-equivalent', 'it reads back from the file');
});
test('R1 must-FAIL: no evidence line, an evidence line that is not on the head (file unreadable / line past the end / blank / not a file:line), none of the sentence quoted — each refused with its own name', () => {
  const noEv = { contracts: OK.contracts, contractNotMet: OK.contractNotMet };
  refused(() => rec(seed(), noEv), 'contracts-equivalent-evidence');
  refused(() => rec(seed(), { ...OK, contractEvidence: { 'c-rma': 'src/gone.ts:3 it is there' } }), 'contracts-equivalent-evidence');
  refused(() => rec(seed(), { ...OK, contractEvidence: { 'c-rma': 'src/c.ts:99 past the end' } }), 'contracts-equivalent-evidence');
  refused(() => rec(seed(), { ...OK, contractEvidence: { 'c-rma': 'src/c.ts:2' } }, 'approve', { 'src/c.ts': 'a\n\n\nb' }), 'contracts-equivalent-evidence');
  refused(() => rec(seed(), { ...OK, contractEvidence: { 'c-rma': 'the handler hides it' } }), 'contracts-equivalent-evidence');
  refused(() => rec(seed(), { contracts: OK.contracts, contractEvidence: OK.contractEvidence }), 'contracts-equivalent-not-met');
  assert.match(equivalentEvidenceGap('src/c.ts:99', () => FILE) ?? '', /has 12 line\(s\)/);
  assert.equal(equivalentEvidenceGap('src/c.ts:12', () => FILE), null);
});
test('R1 must-FAIL: the part of the sentence not met must be QUOTED from it, two words or more, and not the whole sentence; `contractNotMet` goes with `met-equivalent` only', () => {
  refused(() => rec(seed(), { ...OK, contractNotMet: { 'c-rma': 'the handler order does not matter' } }), 'contracts-equivalent-not-met');
  refused(() => rec(seed(), { ...OK, contractNotMet: { 'c-rma': 'before' } }), 'contracts-equivalent-not-met');
  refused(() => rec(seed(), { ...OK, contractNotMet: { 'c-rma': MUST } }), 'contracts-equivalent-not-met');
  refused(() => rec(seed(), { contracts: { 'c-rma': 'met' }, contractEvidence: OK.contractEvidence, contractNotMet: OK.contractNotMet }, 'approve', { 'src/c.ts': FILE.replace('line 7 of the consumer', 'line 7 reads T1.c-rma') }), 'contracts-not-met-unused');
  assert.equal(notMetFragmentGap(MUST, '“Before the   draft re-shipment opens”'), null, 'case, spacing and quotes aside');
  assert.match(notMetFragmentGap(MUST, MUST) ?? '', /WHOLE sentence/);
});
test('R1 `met-equivalent` is the way out of a literal sentence the code does not read: a plain `met` is still refused on a line that does not read trigger.read, `met-equivalent` is not asked to', () => {
  const ev = { 'c-rma': 'src/c.ts:7 the line hides the order line' };
  refused(() => rec(seed({ read: ['StockItemStateName.Rma'] }), { contracts: { 'c-rma': 'met' }, contractEvidence: ev }), 'contracts-evidence-read');
  assert.equal(rec(seed({ read: ['StockItemStateName.Rma'] }), { ...OK, contractEvidence: ev }).tickets.T2.reviews![0].verdict, 'approve');
});
test('R1 the reviewer\'s brief says when to use it and when not; the audit counts it', () => {
  assert.match(MET_EQUIVALENT_GUIDE, /"met-equivalent"/);
  assert.match(MET_EQUIVALENT_GUIDE, /actually missing/);
  assert.match(MET_EQUIVALENT_GUIDE, /contractNotMet/);
  const brief = renderBriefOf(seed(), 'T2', { kind: 'spawn', head: HEAD, base: null }).text;
  assert.match(brief, /"c-rma":"met\|unmet\|met-equivalent"/);
  assert.match(brief, /Answer `"met-equivalent"` when the INTENT/);
  const events = [{ kind: 'record', ticket: 'T2', verdict: 'approve', contracts: ['c-rma=met-equivalent'], findings: [], ts: NOW, pass: 1, step: 's', reason: 'recorded' }, { kind: 'record', ticket: 'T3', verdict: 'approve', contracts: ['c-x=met', 'c-y=unmet'], findings: [], ts: NOW, pass: 1, step: 's', reason: 'recorded' }];
  const a = summarize({ events: events as never, bad: 0, tickets: [] } as never);
  assert.deepEqual([a.contracts.answers, a.contracts.met, a.contracts.metEquivalent, a.contracts.unmet], [3, 1, 1, 1]);
  assert.match(renderSummary(a, 'run r').join('\n'), /contracts +3 answers: met 1, met-equivalent 1, unmet 1/);
});

// ── rule 2: the contract point ──────────────────────────────────────────────────────────────────────────────────────
async function go(name: string, edit: (sc: ReturnType<typeof load>) => void = () => {}) {
  const home = tmp();
  const sc = load(name);
  edit(sc);
  const r = await runDummyLoop({ home, scenario: sc, options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  const run = sc.run!;
  return { r, home, run, st: readLoopState(home, run)!, journal: readEvents(eventsFile(home, run)).events };
}
test('R2 the same contract finding held on the same tree twice does NOT park: a contract point opens, the plan step amends the text, the consumer pushes a new head, its reviewer answers version 2, the point settles — 7/7 merged', async () => {
  const { r, st, journal } = await go('contract-amended');
  assert.equal(r.result.exit, 0, r.world.events.filter((e) => e.ev === 'review-error').map((e) => String(e.error)).join('; '));
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T1-op2', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'], 'T1, the OWNER, was already merged: its point became a follow-up ticket (T1-op2) — 7 tickets + the one the amendment asked for');
  assert.deepEqual(r.result.report.parked ?? [], []);
  const c = st.contracts![0];
  assert.deepEqual([contractVersion(c), c.must.startsWith('once the parcel is returned_to_sender'), c.amendments!.length, c.amendments![0].was, c.amendments![0].version, c.amendments![0].point], [2, true, 1, MUST, 2, 1], 'version 2, the text it replaced is kept');
  const p = openPointsOf(st)[0];
  assert.deepEqual([p.status, p.settled?.how, p.contract!.phase, p.contract!.contract, p.contract!.version, p.from, p.about, p.contract!.answer!.decision], ['settled', 'addressed', 'amended', 'c-rma', 1, 'T2', 'T1', 'amend']);
  assert.deepEqual(p.contract!.merged, ['T1'], 'the merged party is listed on the point');
  const mp = openPointsOf(st)[1];
  assert.deepEqual([mp.from, mp.about, mp.followUp, mp.status, mp.settled?.how, mp.contract], ['T2', 'T1', 'T1-op2', 'settled', 'addressed', undefined], 'a merged party is never left silent: a point of its own, carried by a follow-up ticket its reviewer addressed');
  assert.match(mp.text, /contract c-rma is now version 2: .* T1 is merged and answered the earlier text/);
  assert.equal(st.tickets.T2.findings['contract-c-rma'].decision?.by, 'loop', 'the finding of the old sentence is decided, with the point as its reason');
  assert.match(st.tickets.T2.findings['contract-c-rma'].decision!.text, /amended to version 2 by the plan step \(open point 1\)/);
  const last = st.tickets.T2.reviews!.at(-1)!;
  assert.deepEqual([last.verdict, last.contracts, last.contractVersions], ['approve', { 'c-rma': 'met' }, { 'c-rma': 2 }], 'the consumer answered the NEW version, on a new head');
  assert.notEqual(last.head, st.tickets.T2.reviews![1].head, 'a new sha');
  assert.equal(last.tree, st.tickets.T2.reviews![1].tree, 'an empty commit: the same tree — it still had to be read');
  assert.deepEqual(journal.filter((e) => e.kind === 'contract-point').map((e) => e.reason), ['opened', 'asked', 'merged-party-point', 'amended']);
  const am = journal.find((e) => e.kind === 'contract-point' && e.reason === 'amended')!;
  assert.deepEqual([am.touched, am.reanswer, am.merged], [['T2', 'T1'], [], ['T1']], 'the journal lists the tickets the amendment touched');
  assert.ok(journal.some((e) => e.kind === 'order' && e.order === 'contract' && e.reason === 'contract-amended'));
  assert.ok(journal.some((e) => e.kind === 'review-brief' && e.reason === 'contract-amended' && e.ticket === 'T2'));
  assert.ok(journal.some((e) => e.kind === 'point-settle' && e.reason === 'contract-amended-reviewed'));
  assert.ok(!journal.some((e) => e.kind === 'park'), 'nothing was parked');
  const a = summarize({ events: journal, bad: 0, tickets: Object.values(st.tickets).map((t) => ({ status: t.status })) } as never);
  assert.deepEqual(a.contracts.points, { opened: 1, asked: 1, amended: 1, confirmed: 0, escalated: 0, mergedParties: 1 });
});
test('R2 the plan step may CONFIRM: the text stands, the consumer is ordered to change its code (the batch + the reason), the point settles and the ticket goes on through the ordinary steps', async () => {
  const { r, st, journal } = await go('contract-confirmed');
  assert.equal(r.result.exit, 0);
  assert.deepEqual(r.result.report.merged, ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']);
  assert.equal(contractVersion(st.contracts![0]), 1, 'the text did not move');
  const p = openPointsOf(st)[0];
  assert.deepEqual([p.status, p.settled?.how, p.contract!.phase, p.contract!.answer!.decision], ['settled', 'decided', 'confirmed', 'confirm']);
  const order = String(r.world.events.find((e) => e.ev === 'contract-order')?.text ?? '');
  assert.match(order, /^CONTRACT c-rma CONFIRMED/);
  assert.ok(journal.some((e) => e.kind === 'order' && e.order === 'contract' && e.reason === 'contract-confirmed'));
});
test('R2 while the point waits the consumer is HELD (approval, gate, deliver) and the OWNER is not; a contract point is in no deadlock cycle and no reviewer can mark it addressed', () => {
  let s = seed();
  const c = s.contracts![0];
  s = openContractPoint(s, { ticket: 'T2', contract: c, findings: ['contract-c-rma'], head: HEAD, tree: null, now: NOW }).state;
  assert.equal(openPointBlocked(s, 'T2'), true);
  const live = { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, status: 'started' } } } as FanoutState; // a merged ticket is judged by nothing: the owner must be in flight for the arm to mean anything
  assert.equal(openPointRefusal(live, 'T1'), null, 'the owner is not held by a question about its sentence');
  assert.equal(openPointBlocked(live, 'T1'), false);
  assert.match(openPointRefusal(s, 'T2')!.detail, /contract c-rma \(plan\) of T2/);
  assert.equal(pointReleases(s).size, 0);
  refused(() => rec(s, { ...OK, addressed: [1] } as never), 'addressed-unknown');
});
test('R2 the point is bounded: no plan step wired, or an answer the check never accepts, escalates — the consumer is parked (the existing escalation), the point decided by the fixed rule', async () => {
  const none = await go('contract-amended', (sc) => { delete sc.contractPlan; });
  assert.equal(none.r.result.exit, 3, 'a parked ticket ends the run with exit 3');
  assert.equal(none.st.tickets.T2.status, 'parked');
  assert.match(none.st.tickets.T2.parked!.reason, /contract c-rma \(open point 1\): no plan step is wired/);
  assert.equal(none.st.tickets.T3.parked?.cause, 'upstream', 'its dependents are blocked as before');
  assert.equal(openPointsOf(none.st)[0].settled?.how, 'decided');
  assert.ok(none.journal.some((e) => e.kind === 'park' && e.reason === 'contract-point-escalated'));
  const bad = await go('contract-amended', (sc) => { sc.contractPlan = [{ decision: 'amend', must: MUST }, { decision: 'amend', must: MUST }, { decision: 'amend', must: MUST }]; }); // "amends" to the very same sentence: refused every time
  assert.equal(bad.r.result.exit, 3);
  assert.equal(openPointsOf(bad.st)[0].contract!.asks, 3, 'three asks, then the escalation');
  assert.match(bad.st.tickets.T2.parked!.reason, /3 asks of the plan step gave no answer the check accepts/);
  assert.equal(contractVersion(bad.st.contracts![0]), 1);
});
test('R2 a contract the plan step CONFIRMED is not asked about again: the same situation after it parks as before (one point per consumer and contract, the second only after an amendment)', async () => {
  const { r, st, journal } = await go('contract-confirmed', (sc) => { sc.agents!.T2.implementer = [{ do: 'code' }, { do: 'nominate' }, { do: 'connect' }, { do: 'retree', afterMs: 900000 }, { do: 'retree', afterMs: 900000 }]; sc.agents!.T2.reviewer = [{ do: 'changes', unmet: ['c-rma'] }, { do: 'changes', findings: [] }, { do: 'changes', findings: [] }]; });
  assert.equal(r.result.exit, 3);
  assert.equal(st.tickets.T2.status, 'parked');
  assert.equal(openPointsOf(st).length, 1, 'no second point');
  assert.ok(journal.some((e) => e.kind === 'park' && e.ticket === 'T2' && (e.reason === 'same-situation' || e.reason === 'same-tree')));
  assert.equal(contractPointRefusal(st, 'T2', st.contracts![0]), 'the plan step confirmed c-rma for T2: it must change its code');
});
test('R2 a repeated finding that is NOT a contract finding parks as before (no contract point)', async () => {
  const { r, st } = await go('contract-amended', (sc) => { sc.agents!.T2.reviewer = [{ do: 'changes', findings: ['F1'] }, { do: 'changes', findings: [] }, { do: 'changes', findings: [] }]; sc.contracts = undefined; delete (sc.repo as { contracts?: unknown }).contracts; });
  assert.equal(r.result.exit, 3);
  assert.equal(openPointsOf(st).length, 0);
  assert.equal(st.tickets.T2.status, 'parked');
});

// ── the plan step's answer: a strict object ─────────────────────────────────────────────────────────────────────────
test('R2 the answer is a strict object checked like the plan: an extra key, an unchanged sentence, a state trigger that names nothing to read, a reason too short — each refused with its JSON path; a confirm needs only its reason', () => {
  const s = seed();
  const c = s.contracts![0];
  const good = { decision: 'amend', reason: 'the consumer hides the line on the state, whatever the handler order', contract: { must: 'whatever the handler order, a returned parcel ends with its device in rma and no order line holding it', trigger: { kind: 'state', name: 'parcels.state = returned_to_sender', read: ['returned_to_sender'] } } };
  assert.equal(parseContractAnswer(good, s, c).ok, true);
  assert.equal(parseContractAnswer(JSON.stringify(good), s, c).ok, true, 'a JSON text as well');
  const why = (v: unknown): string => { const r = parseContractAnswer(v, s, c); return r.ok ? 'OK' : r.reasons.map((x) => `${x.path} ${x.rule}`).join(' | '); };
  assert.match(why({ ...good, extra: 1 }), /unknown key "extra"/);
  assert.match(why({ ...good, contract: { ...good.contract, id: 'c-other' } }), /contract\.id.*unknown key/);
  assert.match(why({ ...good, contract: { ...good.contract, must: c.must, trigger: c.trigger } }), /nothing is amended/);
  assert.match(why({ ...good, contract: { ...good.contract, trigger: { kind: 'state', name: 'x' } } }), /plan-contract-no-read/);
  assert.match(why({ ...good, reason: 'short' }), /reason/);
  assert.match(why({ decision: 'maybe', reason: 'because of the thing' }), /decision/);
  assert.equal(parseContractAnswer({ decision: 'confirm', reason: 'the consumer lacks the order' }, s, c).ok, true);
  assert.match(why({ decision: 'confirm', reason: 'the consumer lacks the order', contract: good.contract }), /unknown key "contract"/);
  assert.match(why('not json'), /not JSON/);
});
test('R4 the plan\'s own contract schema stays strict and has no version: a plan that writes one is refused; the stored version / amendments / point read back, an unknown key in them is refused', () => {
  assert.equal(PlanContractSchema.safeParse({ id: 'c', owner: 'A', must: 'x y', consumers: ['B'], trigger: { kind: 'state', name: 'n', read: ['r'] }, version: 2 }).success, false);
  const s = seed();
  const amended: FanoutState = { ...s, contracts: [{ ...s.contracts![0], version: 2, amendments: [{ version: 2, was: MUST, at: NOW, point: 1, reason: 'the intent is met another way' }] }] };
  const back = parseState(JSON.parse(JSON.stringify(amended)));
  assert.deepEqual([contractVersion(back.contracts![0]), back.contracts![0].amendments![0].was], [2, MUST]);
  assert.equal(contractVersion(parseState(JSON.parse(JSON.stringify(s))).contracts![0]), 1, 'a contract the plan wrote has no version: 1, nothing to migrate');
  assert.equal(contractFindingId(s.contracts![0]), 'contract-c-rma');
  assert.equal(contractFindingId(amended.contracts![0]), 'contract-c-rma.v2', 'the finding id of the new sentence is a new id');
  const raw = JSON.parse(JSON.stringify(amended));
  raw.contracts[0].amendments[0].extra = 1;
  assert.throws(() => parseState(raw), FanoutStateError);
  const raw2 = JSON.parse(JSON.stringify(amended));
  raw2.contracts[0].version = 0;
  assert.throws(() => parseState(raw2), FanoutStateError);
});
test('R4 a contract point round-trips through state.json, each field checked; the answer, the phase and an unknown key are', () => {
  const home = tmp();
  let s = seed();
  s = { ...s, openPoints: [{ id: 1, from: 'T2', about: 'T1', text: 'contract c-rma …', at: NOW, status: 'open', aboutHead: null, aboutTree: null, contract: { contract: 'c-rma', version: 1, findings: ['contract-c-rma'], head: HEAD, tree: null, phase: 'plan', asks: 1, at: NOW, answer: { decision: 'confirm', reason: 'the consumer lacks it', at: NOW }, agent: { id: 'ws-1', name: 'explo-cplan-r1', at: NOW } } }] };
  writeStateAtomic(stateFile(home, 'r'), s);
  assert.deepEqual(readState(stateFile(home, 'r'))!.openPoints, s.openPoints);
  const raw = JSON.parse(JSON.stringify(s));
  for (const edit of [(r: typeof raw) => { r.openPoints[0].contract.phase = 'done'; }, (r: typeof raw) => { r.openPoints[0].contract.extra = 1; }, (r: typeof raw) => { r.openPoints[0].contract.findings = []; }, (r: typeof raw) => { r.openPoints[0].contract.answer.decision = 'maybe'; }, (r: typeof raw) => { r.openPoints[0].from = r.openPoints[0].about; delete r.openPoints[0].contract; }]) {
    const x = JSON.parse(JSON.stringify(raw)); edit(x);
    assert.throws(() => parseState(x), FanoutStateError);
  }
});

// ── the live path: the host op and the submit ───────────────────────────────────────────────────────────────────────
function liveSeed(): { home: string; deps: Parameters<typeof dispatchContractPlan>[1]; spawned: string[]; live: Set<string> } {
  const home = tmp();
  let s = seed();
  s = openContractPoint(s, { ticket: 'T2', contract: s.contracts![0], findings: ['contract-c-rma'], head: HEAD, tree: null, now: NOW }).state;
  writeStateAtomic(stateFile(home, 'r'), s);
  const spawned: string[] = [];
  const live = new Set<string>();
  const deps = { home, now: () => NOW, isWorkspace: (id: string) => live.has(id) || id === 'r', isLive: (id: string) => live.has(id), repoPath: () => undefined, vouches: (id: string) => id === 'r', archive: async (id: string) => { live.delete(id); },
    spawn: async (i: { name: string; task: string }) => { const id = `ws-${spawned.length + 1}`; spawned.push(i.task); live.add(id); return { ok: true, id }; } } as never;
  return { home, deps, spawned, live };
}
test('R2 live: the host op spawns ONE agent for a contract point (a second call adopts it), its brief carries the contract, the reviewer\'s evidence and the schema; only that agent submits, once, and a wrong answer is a result with its reasons', async () => {
  const { home, deps, spawned } = liveSeed();
  const ask = (): Promise<Record<string, unknown>> => dispatchContractPlan({ run: 'r', point: 1, from: 'r', key: 'k' }, deps) as never;
  const a = await ask();
  assert.deepEqual([a.ok, a.action, a.id, a.name], [true, 'spawn', 'ws-1', 'explo-cplan-r1']);
  assert.equal(((await ask()) as { action: string }).action, 'adopt');
  assert.equal(spawned.length, 1, 'never two agents for one point');
  assert.match(spawned[0], /contract c-rma \(version 1\)/);
  assert.match(spawned[0], /"decision"/);
  assert.match(spawned[0], new RegExp(MUST.slice(0, 40)));
  assert.match(spawned[0], /orchestra fanout contract-plan submit <file\|-> --run r --point 1/);
  assert.equal(((await dispatchContractPlan({ run: 'r', point: 1, from: 'someone', key: 'k' }, deps)) as { ok: boolean }).ok, false);
  const good = JSON.stringify({ decision: 'confirm', reason: 'the consumer lacks the order the supplier stock needs' });
  assert.throws(() => submitContractAnswer({ home, run: 'r', point: 1, text: good, caller: 'ws-9', now: NOW }), (e: unknown) => e instanceof SeatRefusal && e.refusal === 'contract-plan-caller');
  assert.throws(() => submitContractAnswer({ home, run: 'r', point: 1, text: good, caller: null, now: NOW }), (e: unknown) => e instanceof SeatRefusal && e.refusal === 'contract-plan-caller');
  const bad = submitContractAnswer({ home, run: 'r', point: 1, text: '{"decision":"confirm"}', caller: 'ws-1', now: NOW });
  assert.equal(bad.kind, 'refused');
  assert.deepEqual(submitContractAnswer({ home, run: 'r', point: 1, text: good, caller: 'ws-1', now: NOW }), { kind: 'accepted', decision: 'confirm' });
  assert.equal(readState(stateFile(home, 'r'))!.openPoints![0].contract!.answer!.decision, 'confirm');
  assert.throws(() => submitContractAnswer({ home, run: 'r', point: 1, text: good, caller: 'ws-1', now: NOW }), (e: unknown) => e instanceof SeatRefusal && e.refusal === 'contract-plan-closed', 'an answer is final');
  assert.equal(((await dispatchContractPlan({ run: 'r', point: 1, from: 'r', key: 'k' }, deps)) as { action: string }).action, 'accepted');
});
test('R2 the brief and the order are rendered by code: the amended order tells the author an empty commit is enough, and repeats the batch still open', () => {
  const s = seed();
  let x = openContractPoint(s, { ticket: 'T2', contract: s.contracts![0], findings: ['contract-c-rma'], head: HEAD, tree: null, now: NOW }).state;
  x = recordContractAnswer(x, 1, { decision: 'amend', reason: 'the consumer hides the line on the state', contract: { must: 'whatever the handler order, a returned parcel ends in rma with no order line holding it', trigger: { kind: 'state', name: 'parcels.state', read: ['returned_to_sender'] } } }, NOW);
  x = applyContractAnswer(x, 1, NOW);
  assert.equal(contractVersion(x.contracts![0]), 2);
  const order = renderContractAmendedOrder(x, openPointsOf(x)[0]);
  assert.match(order, /^CONTRACT c-rma AMENDED/);
  assert.match(order, /git commit --allow-empty/);
  assert.equal(heldContracts(x, 'T2', ['contract-c-rma']).length, 0, 'the finding of the old sentence is no longer the contract\'s');
  const brief = renderContractPlanBrief(contractPlanRequest(openContractPoint(s, { ticket: 'T2', contract: s.contracts![0], findings: ['contract-c-rma'], head: HEAD, tree: null, now: NOW }).state, 1));
  assert.match(brief, /^You answer ONE question of run r: contract c-rma \(version 1\)/);
  assert.match(brief, /Decide ONE of two:/);
});
test('R2 the points are bounded per (consumer, contract): a second one only after an amendment, never a third', () => {
  const s = seed();
  const c = s.contracts![0];
  let x = openContractPoint(s, { ticket: 'T2', contract: c, findings: ['contract-c-rma'], head: HEAD, tree: null, now: NOW }).state;
  assert.match(contractPointRefusal(x, 'T2', c) ?? '', /already open/);
  x = recordContractAnswer(x, 1, { decision: 'amend', reason: 'the consumer hides the line on the state', contract: { must: 'whatever the handler order, a returned parcel ends in rma with no order line holding it', trigger: { kind: 'state', name: 'parcels.state', read: ['returned_to_sender'] } } }, NOW);
  x = applyContractAnswer(x, 1, NOW);
  x = { ...x, openPoints: x.openPoints!.map((p) => ({ ...p, status: 'settled' as const, settled: { how: 'addressed' as const, at: NOW, by: 'loop' } })) };
  const c2 = x.contracts![0];
  assert.equal(contractPointRefusal(x, 'T2', c2), null, 'one point after an amendment: allowed');
  const y = openContractPoint(x, { ticket: 'T2', contract: c2, findings: ['contract-c-rma.v2'], head: HEAD, tree: null, now: NOW }).state;
  const z = { ...y, openPoints: y.openPoints!.map((p) => ({ ...p, status: 'settled' as const, settled: { how: 'addressed' as const, at: NOW, by: 'loop' } })) };
  assert.match(contractPointRefusal(z, 'T2', c2) ?? '', /2 contract points already asked about c-rma/);
});
test('R2 an amendment reaches EVERY party: the unmerged owner and consumer that answered the old text are held, ordered to push a new head and re-reviewed, and the point settles only when each answered version 2 (merged parties: the test above)', async () => {
  const { r, st, journal } = await go('contract-amended-parties');
  assert.equal(r.result.exit, 0, r.violations.map((v) => v.detail).join('; '));
  assert.deepEqual(r.violations, []);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']);
  const p = openPointsOf(st)[0];
  assert.deepEqual([p.contract!.reanswer, p.contract!.merged, p.status], [['T1', 'T3'], undefined, 'settled'], 'T1 (unmerged owner) and T3 (consumer approved at version 1) re-answer');
  for (const id of ['T1', 'T3']) {
    const rs = st.tickets[id].reviews!.filter((x) => x.contracts?.['c-rma']);
    assert.deepEqual(rs.map((x) => x.contractVersions!['c-rma']).slice(0, 2), [1, 2], `${id} answered version 1, then version 2 on a new head`);
    assert.notEqual(rs[0].head, rs[1].head);
  }
  const am = journal.find((e) => e.kind === 'contract-point' && e.reason === 'amended')!;
  assert.deepEqual([am.touched, am.reanswer, am.merged], [['T2', 'T1', 'T3'], ['T1', 'T3'], []]);
  assert.deepEqual(journal.filter((e) => e.kind === 'order' && e.order === 'contract' && e.reason === 'contract-amended').map((e) => e.ticket).sort(), ['T1', 'T2', 'T3'], 'one order per party');
  assert.ok(journal.some((e) => e.kind === 'point-settle' && e.reason === 'contract-amended-reviewed' && String(e.answered) === 'T2,T1,T3'));
  const v2At = ['T1', 'T3'].map((id) => st.tickets[id].reviews!.find((x) => x.contractVersions?.['c-rma'] === 2)!.at);
  assert.ok(v2At.every((at) => Date.parse(at) <= Date.parse(p.settled!.at)), 'the point settled AFTER each party answered version 2, not when its head moved');
  assert.ok(Date.parse(st.tickets.T1.reviews!.find((x) => x.contractVersions?.['c-rma'] === 2)!.at) > Date.parse(p.at), 'and those answers came after the point opened');
});
test('R2 must-hold: while a party has not answered version 2 it is held (approval, gate, deliver) — and only until then', () => {
  const s = seed();
  const c = s.contracts![0];
  let x = openContractPoint(s, { ticket: 'T2', contract: c, findings: ['contract-c-rma'], head: HEAD, tree: null, now: NOW }).state;
  x = recordContractAnswer(x, 1, { decision: 'amend', reason: 'the consumer hides the line on the state', contract: { must: 'whatever the handler order, a returned parcel ends in rma with no order line holding it', trigger: { kind: 'state', name: 'parcels.state', read: ['returned_to_sender'] } } }, NOW);
  // T1 (the owner, in flight) answered version 1 on its last review; T3 does not exist in this seed: only T1 is a party
  x = { ...x, tickets: { ...x.tickets, T1: { ...x.tickets.T1, status: 'nominated', mergedAccepted: null, reviews: [{ n: 1, reviewer: 'r', head: 'b'.repeat(40), tree: null, verdict: 'approve', findings: [], closed: [], at: NOW, contracts: { 'c-rma': 'met' } }] } as never } };
  const amended = applyContractAnswer(x, 1, NOW);
  assert.deepEqual(amendmentParties(amended, amended.contracts![0], 'T2'), { reanswer: ['T1'], merged: [] });
  assert.deepEqual(openPointsOf(amended)[0].contract!.reanswer, ['T1']);
  assert.equal(openPointBlocked(amended, 'T1'), true, 'the owner that answered the old text is held');
  const answered = { ...amended, tickets: { ...amended.tickets, T1: { ...amended.tickets.T1, reviews: [...amended.tickets.T1.reviews!, { n: 2, reviewer: 'r', head: 'c'.repeat(40), tree: null, verdict: 'approve' as const, findings: [], closed: [], at: NOW, contracts: { 'c-rma': 'met' as const }, contractVersions: { 'c-rma': 2 } }] } } };
  assert.equal(answeredCurrent(answered.tickets.T1, answered.contracts![0]), true);
  assert.equal(answeredCurrent(amended.tickets.T1, amended.contracts![0]), false);
  const merged = { ...x, tickets: { ...x.tickets, T1: { ...x.tickets.T1, status: 'merged' as const, mergedAccepted: 'b'.repeat(40) } } };
  const am2 = applyContractAnswer(merged, 1, NOW);
  assert.deepEqual(amendmentParties(am2, am2.contracts![0], 'T2'), { reanswer: [], merged: ['T1'] });
  assert.deepEqual(amendmentParties(answered, answered.contracts![0], 'T2'), { reanswer: [], merged: [] }, 'a party whose last answer is already at the new version is not asked again');
  assert.deepEqual([openPointsOf(am2).length, openPointsOf(am2)[1].from, openPointsOf(am2)[1].about], [2, 'T2', 'T1'], 'a merged party: a point, not silence');
});
