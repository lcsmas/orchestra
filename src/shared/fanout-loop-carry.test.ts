// #930 — run of #890: every upstream merge made the dependents re-sync with master and each NEW head was reviewed again from scratch (57 reviews for 9 that asked for a change). Rules, each with a mutant (scripts/fanout-approval-carry-mutants.mjs):
//  C1 an approved head that moves with the SAME own patch (git: only the base moved) keeps its approval — journal `approval-carried` (both heads), no review order, one review round for the whole ticket; delivery still waits for the head's green CI;
//  C2 a head whose own patch CHANGED gets a review order whose brief holds the interdiff (not the full candidate) and the reviewer's record names the head it read;
//  C3 a carried head with a RED CI is not delivered — the CI ladder takes over (the implementer fixes, the fix is read on its interdiff);
//  C4 a port that cannot compare, an unreadable compare, or an approval that was held: the review of today; C5 `fanout audit` counts carried approvals and delta reviews.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { renderReviewerBrief } from './fanout-review-brief.ts';
import { briefInputOf } from './fanout-review.ts';
import { interdiffOf } from './fanout-loop-carry.ts';
import { readState, stateFile, updateState } from './fanout-state.ts';
import { dispatchReview } from './fanout-review-host.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const load = (name: string, edit?: (raw: any) => void): Scenario => { const raw = JSON.parse(fs.readFileSync(path.join(here, 'fanout-loop-scenarios', `${name}.json`), 'utf8')); edit?.(raw); return parseScenario(raw); };
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-carry-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const MIN = 60_000;
const OPTS = { stallMs: 60 * MIN, maxPasses: 1500, criteriaTests: true };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const go = async (sc: Scenario, options: Record<string, unknown> = {}) => { const home = tmp(); const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, ...options } }); return { r, home, ev: journal(home, sc.run!), world: r.world.events }; };
const audit = (run: string, events: LoopEvent[]) => summarize({ run, file: 'events.jsonl', events, bad: 0, tickets: [] });
const carried = (ev: LoopEvent[], t = 'T2'): LoopEvent[] => ev.filter((e) => e.kind === 'approval-carried' && e.ticket === t);
const briefs = (ev: LoopEvent[], t = 'T2'): LoopEvent[] => ev.filter((e) => e.kind === 'review-brief' && e.ticket === t);
const records = (ev: LoopEvent[], t = 'T2'): LoopEvent[] => ev.filter((e) => e.kind === 'record' && e.ticket === t);

test('C1 replay: an upstream merges, the dependent re-syncs CLEANLY — the approval is carried to the new head: 0 extra review rounds, delivery on the head\'s green CI', async () => {
  const { r, home, ev, world } = await go(load('approval-carried'));
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  assert.deepEqual(r.violations, []);
  const syncDone = world.find((e) => e.ev === 'sync-done' && e.ticket === 'T2')!;
  const c = carried(ev);
  assert.equal(c.length, 1, 'ONE carry for the one moved head');
  assert.equal(c[0].head, String(syncDone.head).slice(0, 12), 'journal names the new head…');
  assert.ok(c[0].from && c[0].from !== c[0].head, '…and the approved head it was carried from');
  assert.equal(records(ev).length, 1, 'T2 was reviewed ONCE for the whole run — the re-sync cost 0 review rounds');
  assert.equal(briefs(ev).length, 1, 'no review order for the moved head');
  assert.equal(world.filter((e) => e.ev === 'review-wake' && e.ticket === 'T2').length, 0);
  const mergeT2 = ev.find((e) => e.kind === 'merge' && e.ticket === 'T2')!;
  assert.equal(mergeT2.head, c[0].head, 'merged at the carried head');
  assert.ok(Date.parse(mergeT2.ts) > Date.parse(c[0].ts), 'delivery came AFTER the carry');
  const st = readLoopState(home, 'approval-carried')!;
  assert.equal(st.tickets.T2.reviews!.at(-1)!.carriedFrom, st.tickets.T2.reviews![0].head);
  const a = audit('approval-carried', ev);
  assert.deepEqual(a.approvalCarry, { carried: 1, deltaReviews: 0 }, 'C5 the audit counts the carried approval');
  assert.match(renderSummary(a, 't').join('\n'), /approvals\s+1 carried .* 0 delta review/);
});

test('C2 a conflict resolved by hand changes the own patch: the review order carries the INTERDIFF, the reviewer records on the head it read, and it is a counted delta review', async () => {
  const { r, home, ev } = await go(load('approval-delta'));
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  assert.equal(carried(ev).length, 0, 'a changed own patch carries nothing');
  const bs = briefs(ev);
  assert.equal(bs.length, 2, 'the moved head IS reviewed');
  assert.equal(bs[0].delta, undefined, 'the first review is the full one');
  assert.equal(bs[1].delta, true, 'the second brief is a delta review');
  const st = readLoopState(home, 'approval-delta')!;
  const t = st.tickets.T2;
  const last = t.review!.briefs.at(-1)!;
  assert.match(last.text, /## Interdiff/);
  assert.match(last.text, /^> \+T2:resolve\d+$/m, 'the lines that moved are in the brief');
  assert.equal(t.reviews!.length, 2);
  assert.equal(t.reviews![1].head, last.head, 'the reviewer\'s record names the head it read');
  assert.equal(t.reviews![1].carriedFrom, undefined);
  assert.deepEqual(audit('approval-delta', ev).approvalCarry, { carried: 0, deltaReviews: 1 });
});

test('C3 a carried head whose CI is RED is not delivered: the CI ladder orders the implementer, the fix is read on its interdiff, then it merges', async () => {
  const { r, ev } = await go(load('approval-carried-red'), { criteriaTests: false });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  const c = carried(ev)[0];
  assert.ok(c, 'the clean re-sync was carried');
  const mergeT2 = ev.find((e) => e.kind === 'merge' && e.ticket === 'T2')!;
  assert.notEqual(mergeT2.head, c.head, 'the carried head was NOT delivered: its CI was red');
  assert.ok(ev.some((e) => e.kind === 'order' && e.order === 'ci' && e.ticket === 'T2' && Date.parse(e.ts) > Date.parse(c.ts)), 'the CI ladder told the implementer');
  const bs = briefs(ev);
  assert.equal(bs.at(-1)!.delta, true, 'the fix on top of the carried head is a delta review');
});

test('C4 a port that cannot compare (every older scenario): the moved head is reviewed in full, nothing is carried', async () => {
  const { r, ev } = await go(load('approval-carried', (raw) => { delete raw.patchCompare; }));
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.equal(carried(ev).length, 0);
  assert.equal(records(ev).length, 2, 'the re-sync is reviewed again, as today');
  assert.deepEqual(ev.filter((e) => e.kind === 'error' || (e.kind === 'skip' && e.reason === 'patch-unreadable')).map((e) => e.reason), [], 'a port without the comparison is a no-op: no error, no « unreadable » said every pass');
  assert.equal(briefs(ev).at(-1)!.delta, undefined);
});

test('C4 git cannot read the patch (null): never « same » — the moved head is reviewed in full, and the loop says so', async () => {
  const sc = load('approval-carried');
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: sc, options: OPTS, wrap: (d) => ({ ...d, git: { ...d.git, patchCompare: async () => null } }) });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  const ev = journal(home, sc.run!);
  assert.equal(carried(ev).length, 0);
  assert.equal(records(ev).length, 2);
  assert.ok(ev.some((e) => e.kind === 'skip' && e.reason === 'patch-unreadable' && e.ticket === 'T2'));
});

test('C4 a changes-requested head that is fixed is read in full: only an APPROVED head is carried', async () => {
  const sc = load('approval-carried', (raw) => { raw.agents.T2.reviewer = [{ do: 'changes' }, { do: 'approve', tests: { '1': 'ci' } }]; raw.agents.T2.implementer = [{ do: 'code', afterMs: 1200000 }, { do: 'nominate' }, { do: 'fix', onOrder: true }]; raw.faults = { ciLog: raw.faults.ciLog }; });
  const { r, ev } = await go(sc);
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.equal(carried(ev).length, 0);
  assert.equal(records(ev).length, 2);
});

test('the brief: an interdiff replaces « read the whole candidate » and names what moved; with none the brief is the one of today', () => {
  assert.equal(interdiffOf({}, 'T2', 'a'.repeat(40)), null);
  assert.deepEqual(interdiffOf({ interdiff: { T2: { head: 'abcdef0123456789', from: 'f'.repeat(40), text: '=== x\n> +y', at: 'now' } } }, 'T2', 'abcdef0123456789aaaa'), { from: 'f'.repeat(40), text: '=== x\n> +y' });
  assert.equal(interdiffOf({ interdiff: { T2: { head: 'abcdef0123456789', from: 'f'.repeat(40), text: 't', at: 'now' } } }, 'T2', '1'.repeat(40)), null, 'an interdiff of ANOTHER head is not this head\'s');
});

test('C2 the HOST path: `fanout review` renders the loop\'s interdiff into the brief of the reviewer (spawn / wake alike) — and nothing for a head the loop wrote none for', async () => {
  const run = 'approval-delta';
  const home = tmp();
  await runDummyLoop({ home, scenario: load(run), options: OPTS });
  const file = stateFile(home, run);
  const head = readState(file)!.tickets.T2.head!;
  updateState(file, (cur) => ({ ...cur!, tickets: { ...cur!.tickets, T2: { ...cur!.tickets.T2, review: undefined, reviews: [] } } })); // a reviewer yet to be spawned for the moved head
  const tasks: string[] = [];
  const deps = { home, now: () => '2026-12-05T10:00:00.000Z', isWorkspace: () => true, repoPath: () => undefined, spawn: async (i: { task: string }) => { tasks.push(i.task); return { ok: true, id: 'rev-1' }; }, post: () => {}, isLoopRun: () => true };
  const r = await dispatchReview({ run, ticket: 'T2', head, callerId: run }, deps as never);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(tasks[0], /## Interdiff — read THIS, not the whole candidate/);
  assert.match(tasks[0], /^> \+T2:resolve\d+$/m);
  assert.match(tasks[0], /your record names the head you read/);
  const home2 = tmp();
  await runDummyLoop({ home: home2, scenario: load('approval-carried'), options: OPTS }); // nothing was written for this one: it was carried
  const file2 = stateFile(home2, 'approval-carried');
  const head2 = readState(file2)!.tickets.T2.head!;
  updateState(file2, (cur) => ({ ...cur!, tickets: { ...cur!.tickets, T2: { ...cur!.tickets.T2, review: undefined, reviews: [] } } }));
  await dispatchReview({ run: 'approval-carried', ticket: 'T2', head: head2, callerId: 'approval-carried' }, { ...deps, home: home2 } as never);
  assert.doesNotMatch(tasks[1], /Interdiff/);
});

test('the renderer: the interdiff section names the approved head and the lines, and gives way the wake line « read the delta prev..head »', async () => {
  const home = tmp();
  await runDummyLoop({ home, scenario: load('approval-delta'), options: OPTS });
  const state = readLoopState(home, 'approval-delta')!;
  const base = { kind: 'wake' as const, head: state.tickets.T2.head!, base: null, loop: true };
  const plain = renderReviewerBrief(briefInputOf(state, 'T2', base));
  const delta = renderReviewerBrief(briefInputOf(state, 'T2', { ...base, interdiff: { from: 'a'.repeat(40), text: '=== src/a.ts\n< +old line\n> +new line' } }));
  assert.doesNotMatch(plain, /Interdiff/);
  assert.match(plain, /read the delta/);
  assert.match(delta, /## Interdiff — read THIS, not the whole candidate/);
  assert.match(delta, /APPROVED this ticket's own patch at aaaaaaaaaaaa/);
  assert.match(delta, /^< \+old line$/m);
  assert.doesNotMatch(delta, /read the delta/);
});
