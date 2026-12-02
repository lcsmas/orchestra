// #751 — ON-1 (v0.5.407): NMC-6490's reviewer asked for changes outside the code (the PR body), the implementer edited the PR body and said `fixed … no code change`, the head stayed, and the loop waited 90+ min with no
// clock. Rule 1 (RE-READ): « fixed » on an unchanged head = a new review round of the SAME head. Rule 2 (WATCH): no state change for N min while an implementer owes the move = ONE `escalate` + ONE re-dispatch.
// One arm per rule on the dummy fleet (scenarios reread-fixed-no-commit, watch-silent-turn), the state rules they rest on, the audit counts; mutants: scripts/fanout-reread-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { applyTicketPatch, newState, setPlan, type FanoutState } from './fanout-state.ts';
import { parseRecordJson, recordReview, rereadOpen } from './fanout-record.ts';
import { recordReread } from './fanout-review.ts';
import { isFixedStatus, REREAD_MAX } from './fanout-loop-reread.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-reread-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const OPTS = { stallMs: 30 * 60_000, maxPasses: 1500 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;

// ── the state rules a re-read rests on ──────────────────────────────────────────────────────────────────────────────
const T0 = '2026-12-01T10:00:00.000Z', T1 = '2026-12-01T10:05:00.000Z', T2 = '2026-12-01T10:10:00.000Z';
const A = 'a'.repeat(40);
function seed(): FanoutState {
  let s = newState('r1', { now: T0, switches: { seatRecords: 'on' } as never });
  s = setPlan(s, ['T1'], 'declare', T0);
  s = applyTicketPatch(s, 'T1', { dependsOn: [], status: 'nominated', branch: 't1', head: A, implementer: 'impl1' }, T0);
  return { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, spec: 'spec.md', specText: 'Do the thing.', review: { reviewer: { id: 'rev1', name: 'review-T1', at: T0 }, head: A, base: null, briefs: [{ n: 1, kind: 'spawn', head: A, base: null, hash: '0'.repeat(64), text: 'brief', reviewer: 'rev1', at: T0 }] } } } };
}
const FINDING = { F1: { severity: 'BLOCKING', evidence: 'argued', action: 'fix', text: 'src/x.ts:1 the PR body has no criteria-tests section', report: { input: 'the PR body', happens: 'no section', where: 'src/x.ts:1', proof: 'scripted' } } };
const rec = (s: FanoutState, who: string, verdict: 'approve' | 'changes-requested', json: Record<string, unknown>, now: string): FanoutState =>
  recordReview(s, 'T1', { head: A, verdict, input: parseRecordJson(JSON.stringify(json)), callerId: who, callerVouched: true, tree: null, now });
const refusedWith = (fn: () => unknown, name: string): void => { try { fn(); } catch (e) { assert.ok((e as Error).message.trimStart().startsWith(`[${name}]`), `[${name}] expected, got: ${(e as Error).message}`); return; } assert.fail(`no refusal [${name}]`); };

test('S1 a verdict on a head is FINAL — unless its reviewer was told to re-read that head (a `reread` brief newer than its last review); then ONE more record is allowed, and the next is final again', () => {
  const first = rec(seed(), 'rev1', 'changes-requested', { findings: FINDING }, T0);
  refusedWith(() => rec(first, 'rev1', 'approve', { fixed: ['F1'] }, T1), 'record-final');
  assert.equal(rereadOpen(first.tickets.T1, A), false);
  const re = recordReread(first, 'T1', { head: A, text: 'RE-READ T1', now: T1 });
  assert.equal(re.tickets.T1.review!.briefs.at(-1)!.kind, 'reread');
  assert.equal(rereadOpen(re.tickets.T1, A), true);
  const second = rec(re, 'rev1', 'approve', { fixed: ['F1'] }, T2);
  assert.deepEqual(second.tickets.T1.reviews!.map((r) => [r.n, r.verdict, r.head]), [[1, 'changes-requested', A], [2, 'approve', A]], 'two reviews of the SAME head');
  assert.deepEqual(second.tickets.T1.reviews![1].closed, ['F1'], 'the finding raised on this head is closed by the re-read');
  assert.equal(rereadOpen(second.tickets.T1, A), false, 'one re-read = one more record');
  refusedWith(() => rec(second, 'rev1', 'approve', {}, '2026-12-01T10:15:00.000Z'), 'record-final');
});

test('S2 « fixed » on the head the finding was raised on stays refused — except during an open re-read (a replacement reviewer included)', () => {
  let s = rec(seed(), 'rev1', 'changes-requested', { findings: FINDING }, T0);
  // rev1 is gone, rev2 is its replacement on the same head (a `replace` brief)
  s = { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, review: { ...s.tickets.T1.review!, reviewer: { id: 'rev2', name: 'review-T1-r2', at: T1 }, briefs: [...s.tickets.T1.review!.briefs, { n: 2, kind: 'replace' as const, head: A, base: null, hash: '1'.repeat(64), text: 'replace', reviewer: 'rev2', at: T1 }] } } } };
  refusedWith(() => rec(s, 'rev2', 'approve', { fixed: ['F1'] }, T2), 'fixed-same-head');
  const re = recordReread(s, 'T1', { head: A, text: 'RE-READ T1', now: T2 });
  const ok = rec(re, 'rev2', 'approve', { fixed: ['F1'] }, '2026-12-01T10:15:00.000Z');
  assert.deepEqual(ok.tickets.T1.reviews!.at(-1)!.closed, ['F1']);
});

test('S3 an old state parses and a `reread` brief round-trips through the state file', () => {
  const home = tmp();
  const s = recordReread(seed(), 'T1', { head: A, text: 'RE-READ T1', now: T1 });
  const f = path.join(home, 'fanout', 'r1', 'state.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(s));
  const back = readLoopState(home, 'r1')!;
  assert.deepEqual(back.tickets.T1.review!.briefs.map((b) => b.kind), ['spawn', 'reread']);
});

test('S4 which status mails count as « fixed »: the verb\'s `<ticket>: fixed — …`, a bare `fixed — …`; never `pushed` / `progress`', () => {
  for (const ok of ['NMC-6490: fixed — no code change', 'T1: fixed', 'fixed — head abc', 'T1: FIXED — x']) assert.equal(isFixedStatus(ok), true, ok);
  for (const no of ['NMC-6490: pushed — fixed the thing', 'T1: progress — fixed 2 of 3', 'T1: nominated main', 'unfixed']) assert.equal(isFixedStatus(no), false, no);
});

// ── Rule 1 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test('R1 ON-1 replay: a `fixed` on an UNCHANGED head starts a new review round of the same head — the reviewer reads it again, records again, the ticket merges (and its dependent behind it)', async () => {
  const home = tmp();
  const run = 'reread-fixed-no-commit';
  const r = await runDummyLoop({ home, scenario: load(run), options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  assert.deepEqual(r.violations, []);
  const ev = journal(home, run);
  const re = ev.filter((e) => e.kind === 'reread');
  assert.equal(re.length, 1, 'one re-read');
  assert.deepEqual([re[0].ticket, re[0].reason, re[0].review, re[0].round], ['T1', 'fixed-no-new-head', 1, 1]);
  const recs = ev.filter((e) => e.kind === 'record' && e.ticket === 'T1');
  assert.deepEqual(recs.map((e) => e.verdict), ['changes-requested', 'approve']);
  assert.equal(recs[0].head, recs[1].head, 'two verdicts on the SAME head');
  assert.equal(re[0].head, recs[0].head);
  const heads = r.world.events.filter((e) => e.ticket === 'T1' && (e.ev === 'code' || e.ev === 'fix'));
  assert.equal(heads.length, 1, 'the implementer pushed ONE commit — the fix was outside the code');
  assert.equal(r.world.events.filter((e) => e.ev === 'fix-no-code' && e.ticket === 'T1').length, 1);
  assert.equal(ev.filter((e) => e.kind === 'order' && e.order === 'corrections').length, 1, 'ONE batch: the re-read did not need a second one');
  assert.equal(r.world.events.filter((e) => e.ev === 'review-reminder' && e.ticket === 'T1').length, 1, 'the world saw ONE message to the reviewer: the re-read');
  assert.equal(ev.filter((e) => e.kind === 'escalate').length, 0, 'the watch had nothing to do: rule 1 answered first');
  const t = readLoopState(home, run)!.tickets.T1;
  assert.deepEqual(t.reviews!.map((x) => x.n), [1, 2]);
  assert.deepEqual(t.reviews![1].closed, ['F1']);
  assert.deepEqual(t.review!.briefs.map((b) => b.kind), ['spawn', 'reread']);
  // the audit counts it
  const tickets = Object.entries(readLoopState(home, run)!.tickets).map(([id, x]) => ({ id, title: null, status: x.status as string }));
  const s = summarize({ run, file: eventsFile(home, run), events: ev, bad: 0, tickets });
  assert.equal(s.stalls.rereads, 1);
  assert.match(renderSummary(s).join('\n'), /re-reads +1 of an unchanged head/);
});

test('R1 a re-read is a ROUND: the verdict goes through the ordinary corrections (a new finding on the same head earns a new batch), the third re-read of ONE head is the last', async () => {
  const sc: Scenario = { ...load('reread-fixed-no-commit'), run: 'reread-rounds' };
  sc.agents!.T1 = { implementer: [{ do: 'code' }, { do: 'nominate' }, ...Array.from({ length: 4 }, () => ({ do: 'fixnc' as const, onOrder: true }))], reviewer: [{ do: 'changes', findings: ['F1'], severity: 'MINOR' }, { do: 'changes', findings: ['F2'], severity: 'MINOR', closes: true }, { do: 'changes', findings: ['F3'], severity: 'MINOR', closes: true }, { do: 'changes', findings: ['F4'], severity: 'MINOR', closes: true }, { do: 'approve' }] }; // #753: each round closes the finding of the one before (a finding that STANDS through 3 rounds is a disagreement: parked, see fanout-preuve-ci.test.ts)
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, stallMs: 45 * 60_000, watchMs: 0 } }); // #771: the clock is OFF here — this arm is about the re-read round limit, not about a silent author (the ladder would replace it: fanout-loop-ladder.test.ts)
  const ev = journal(home, 'reread-rounds');
  assert.equal(ev.filter((e) => e.kind === 'reread').length, REREAD_MAX, `${REREAD_MAX} re-reads of the one head, then no more`);
  assert.deepEqual(ev.filter((e) => e.kind === 'reread').map((e) => e.round), [1, 2, 3]);
  assert.equal(ev.filter((e) => e.kind === 'order' && e.order === 'corrections' && e.reason === 'changes-requested').length, 4, 'each changes-requested verdict earned its batch (the round limit is the corrections\' own)');
  assert.ok(ev.some((e) => e.kind === 'skip' && e.reason === 'reread-limit'), 'the fourth « fixed » is said, not read');
  assert.equal(r.result.exit, 3, 'the run ends parked for a person');
});

// ── Rule 2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test('R2 ON-1 without a « fixed »: an implementer that read its batch and did nothing is escalated after N minutes — one typed `escalate`, the batch sent ONCE more — and the ticket merges', async () => {
  const home = tmp();
  const run = 'watch-silent-turn';
  const r = await runDummyLoop({ home, scenario: load(run), options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual(r.result.report.merged, ['T1']);
  const ev = journal(home, run);
  const esc = ev.filter((e) => e.kind === 'escalate');
  assert.equal(esc.length, 1, 'ONE escalation');
  assert.deepEqual([esc[0].reason, esc[0].role, esc[0].to, esc[0].ticket], ['no-state-change', 'implementer', 'redispatch', 'T1']);
  assert.ok(Number(esc[0].waitedMin) >= 20, `after ${esc[0].waitedMin} min`);
  assert.match(String(esc[0].what), /corrections/, 'it names the turn');
  const batches = ev.filter((e) => e.kind === 'order' && e.order === 'corrections');
  assert.deepEqual(batches.map((e) => [e.reason, e.resend ?? false]), [['changes-requested', false], ['no-state-change', true]], 'the batch, then the batch again — never a third');
  assert.equal(r.world.events.filter((e) => e.ev === 'message-ignored').length, 1, 'the first batch was read and did nothing');
  const s = summarize({ run, file: eventsFile(home, run), events: ev, bad: 0, tickets: [{ id: 'T1', title: null, status: 'merged' }] });
  assert.deepEqual(s.stalls, { rereads: 0, escalations: 1, redispatched: 1 });
});

test('R2 ONE ask per rung (#771): an implementer that ignores the batch twice is asked ONCE (the batch again), never a second time — the next rung replaces it, and the replacement merges the ticket', async () => {
  const sc: Scenario = { ...load('watch-silent-turn'), run: 'watch-twice' };
  sc.agents!.T1.ignores = 2;
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: sc, options: { stallMs: 90 * 60_000, maxPasses: 3000 } });
  assert.equal(r.result.exit, 0, 'before #771 the third silence had no exit and the run ended parked at the stall bound');
  const ev = journal(home, 'watch-twice');
  assert.equal(ev.filter((e) => e.kind === 'escalate').length, 1, 'one escalation, not one per pass');
  assert.deepEqual(ev.filter((e) => e.kind === 'ladder').map((e) => e.act), ['ask', 'replace'], 'one rung per deadline of silence: ask, then replace — never a second ask');
  assert.equal(ev.filter((e) => e.kind === 'order' && e.order === 'corrections').length, 3, 'the batch, its one re-dispatch, and the replacement\'s copy');
});

test('R2 a clock that is OFF (`watchMs: 0`) leaves the silent turn to the run\'s stall bound: the ticket is parked, nothing escalated', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('watch-silent-turn'), options: { ...OPTS, watchMs: 0 } });
  assert.equal(r.result.exit, 3);
  assert.equal(journal(home, 'watch-silent-turn').filter((e) => e.kind === 'escalate').length, 0);
});

test('R2 the watch never touches what has its own clock or is not the implementer\'s: a dependent waiting behind its upstream, a ticket in CI, a reviewer that owes a record', async () => {
  const home = tmp();
  const sc = load('reread-fixed-no-commit'); // T2 waits behind T1 for 20+ minutes in the run below (T1's implementer is slow)
  sc.agents!.T1.implementer = [{ do: 'code', afterMs: 40 * 60_000 }, { do: 'nominate' }, { do: 'fixnc', onOrder: true }];
  const r = await runDummyLoop({ home, scenario: { ...sc, run: 'watch-quiet' }, options: { stallMs: 2 * 3_600_000, maxPasses: 3000 } });
  assert.equal(r.result.exit, 0);
  const ev = journal(home, 'watch-quiet');
  assert.equal(ev.filter((e) => e.kind === 'escalate' && e.ticket === 'T2').length, 0, 'T2 waits for T1: nothing is owed to its agent');
  assert.equal(ev.filter((e) => e.kind === 'escalate' && e.role === 'reviewer').length, 0);
  assert.equal(ev.filter((e) => e.kind === 'escalate' && e.ticket === 'T1').length, 0, 'T1\'s implementer is RUNNING (coding for 40 min): a running member is never touched (#747)');
});

test('R1 a « fixed » on a head the reviewer APPROVED is nothing to re-read: no re-read, no second verdict', async () => {
  const sc: Scenario = { ...load('reread-fixed-no-commit'), run: 'reread-approved', timing: { ciMs: 40 * 60_000 } };
  sc.agents!.T1 = { implementer: [{ do: 'code' }, { do: 'nominate' }, { do: 'fixnc', afterMs: 15 * 60_000 }], reviewer: [{ do: 'approve' }] };
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: sc, options: { stallMs: 2 * 3_600_000, maxPasses: 3000 } });
  assert.equal(r.result.exit, 0);
  const ev = journal(home, 'reread-approved');
  assert.equal(r.world.events.filter((e) => e.ev === 'fix-no-code').length, 1, 'the « fixed » was said (after the approve, while CI ran)');
  assert.equal(ev.filter((e) => e.kind === 'reread').length, 0);
  assert.equal(ev.filter((e) => e.kind === 'record' && e.ticket === 'T1').length, 1);
  assert.deepEqual(readLoopState(home, 'reread-approved')!.loop.fixed ?? {}, {}, 'the signal was consumed, not left to wait');
});
