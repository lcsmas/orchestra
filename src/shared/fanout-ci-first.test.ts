// #773 — series 15 v410 ON-1: 56 of 56 criterion tests proven by `ran`, 0 by `ci`, each local run starting the project's databases on a shared host.
// R1 the reviewer's brief (and the loop's role text) make the head's CI the FIRST proof, wait N min for it, and allow a local run only where CI did not prove the test
// R2 a local run (`source:"ran"`) names why — path-filter | ci-pending | outside-ci — and `fanout record` refuses one that does not; no other proof carries a `why`
// R3 the journal's `criteria-map` and `fanout audit` count the reason of each `ran` (a journal from before #773: `unstated`)
// R4 dummy fleet: a head whose CI ran the tests → approval by `ci`, no local run · a test CI skipped → a local run with its reason · a CI red on a test → BLOCKING, then approved on a green head.
// Mutants: scripts/fanout-ci-first-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { readState, stateFile, RAN_WHY } from './fanout-state.ts';
import { BRIEF_WORDS_FORBIDDEN, CI_FIRST_WAIT_MIN, LOOP_REVIEWER_TESTS_RULE, parseCriterionTests, renderReviewerTestsSection, testFindings, testsCounts } from './fanout-criteria-tests.ts';
import { renderLoopReviewerRole } from './fanout-loop-roles.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-773-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const OPTS = { stallMs: 4 * 3_600_000, maxPasses: 3000 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const refusal = (raw: unknown): string => { try { parseCriterionTests(raw, (m) => { throw new Error(m); }); } catch (e) { return (e as Error).message; } return ''; };
const REF = 'src/a.test.ts::shows the state of the parcel';
const HEAD = 'a'.repeat(40);

// ── R1 — CI first, in the brief and in the role text ─────────────────────────────────────────────────────────────────
test('R1 the reviewer brief makes the head\'s CI the first proof, waits N min for it, and allows a local run only where CI did not — with a reason', () => {
  const t = renderReviewerTestsSection(['a criterion'], HEAD).join('\n');
  assert.match(t, /CI is the FIRST proof/);
  assert.ok(t.indexOf('CI is the FIRST proof') < t.indexOf('"source":"ran"'), 'CI is read before the local run is allowed');
  assert.match(t, /Read the checks of the pull request at THIS head \(aaaaaaaaaaaa\) before you start any test stack/);
  assert.match(t, new RegExp(`wait for it, up to ${CI_FIRST_WAIT_MIN} min`));
  assert.match(t, /Only where the CI of this head did not prove the test, run it yourself and say why/);
  for (const w of RAN_WHY) assert.ok(t.includes(w), `the reason ${w} is named`);
  assert.match(t, /"source":"ran","why":"path-filter\|ci-pending\|outside-ci"/);
  assert.match(t, /A local run with no `why` is refused by the record/);
  assert.match(t, /"result":"red"` — BLOCKING/, 'a CI red on the test is named BLOCKING');
});

test('R1 the loop\'s reviewer role text says the same: CI of the head first, a local run with its why, none without', () => {
  assert.match(LOOP_REVIEWER_TESTS_RULE, /CI of THIS head FIRST/);
  assert.match(LOOP_REVIEWER_TESTS_RULE, new RegExp(`CI waited ${CI_FIRST_WAIT_MIN} min`));
  assert.match(LOOP_REVIEWER_TESTS_RULE, /¤"source":"ran","why":"path-filter\|ci-pending\|outside-ci"¤ — no ¤why¤, no record/);
  assert.ok(renderLoopReviewerRole({ criteriaTests: 'on' }).includes('CI of THIS head FIRST'));
  assert.ok(!renderLoopReviewerRole({}).includes('CI of THIS head FIRST'), 'OFF: nothing of it');
});

test('R1 the wording names no test the writer cannot see', () => {
  for (const t of [renderReviewerTestsSection(['x'], HEAD).join('\n'), LOOP_REVIEWER_TESTS_RULE]) assert.ok(!BRIEF_WORDS_FORBIDDEN.test(t), t.slice(0, 120));
});

// ── R2 — a local run names why ───────────────────────────────────────────────────────────────────────────────────────
test('R2 parse: a local run carries one of the three reasons — absent, unknown, or on a proof that is not a local run is refused', () => {
  for (const why of RAN_WHY) assert.deepEqual(parseCriterionTests({ 1: { test: REF, result: 'green', source: 'ran', why } }, () => { throw new Error('x'); })['1'], { test: REF, result: 'green', source: 'ran', why });
  assert.match(refusal({ 1: { test: REF, result: 'green', source: 'ran' } }), /CI is the first proof .* "why":"path-filter\|ci-pending\|outside-ci"/, 'a ran with no why');
  assert.match(refusal({ 1: { test: REF, result: 'green' } }), /CI is the first proof/, 'no source = a local run: no why, no record');
  assert.match(refusal({ 1: { test: REF, result: 'green', source: 'ran', why: 'too slow' } }), /CI is the first proof/, 'a reason of its own is not one');
  assert.match(refusal({ 1: { test: REF, result: 'green', source: 'ci', job: 'Tests', line: `✓ ${REF.split('::')[1]}`, why: 'outside-ci' } }), /"why" belongs to a test YOU ran/, 'a CI proof has no why');
  assert.match(refusal({ 1: { test: REF, source: 'not-runnable', why: 'outside-ci' } }), /no "result", "job", "line" or "why"/, 'not-runnable has no why');
  assert.match(refusal({ 1: { test: null, why: 'outside-ci' } }), /no "why"/, 'a criterion with no test has none');
});

test('R2 the reason names the wait N min, and the record verb carries it (parseRecordJson refuses a local run without one)', async () => {
  const { parseRecordJson } = await import('./fanout-record.ts');
  const json = (t: unknown): string => JSON.stringify({ criteria: { 1: 'met' }, tests: { 1: t } });
  assert.throws(() => parseRecordJson(json({ test: REF, result: 'green', source: 'ran' })), (e: Error) => /why/.test(e.message) && new RegExp(`${CI_FIRST_WAIT_MIN} min`).test(e.message));
  assert.equal(parseRecordJson(json({ test: REF, result: 'green', source: 'ran', why: 'ci-pending' })).tests!['1'].why, 'ci-pending');
});

test('R2 findings (kept): a CI proof that is RED is BLOCKING and says the job; a local run needs nothing more to be green', () => {
  const f = testFindings({ 1: { test: REF, result: 'red', source: 'ci', job: 'Tests API V2', line: `✗ ${REF.split('::')[1]}` }, 2: { test: REF, result: 'green', source: 'ran', why: 'path-filter' } }, ['one', 'two']);
  assert.deepEqual(Object.keys(f), ['criterion-1-test-red']);
  assert.match(String(f['criterion-1-test-red'].text), /RED on this head \(in CI job Tests API V2\)/);
});

// ── R3 — the reasons are counted ─────────────────────────────────────────────────────────────────────────────────────
test('R3 counts: each local run is counted under its reason; CI proofs and not-runnable are not local runs; a run with no reason (before #773) is `unstated`', () => {
  const c = testsCounts({
    1: { test: REF, result: 'green', source: 'ran', why: 'path-filter' }, 2: { test: REF, result: 'green', source: 'ran', why: 'path-filter' }, 3: { test: REF, result: 'red', source: 'ran', why: 'outside-ci' },
    4: { test: REF, result: 'green', source: 'ci', job: 'j', line: 'l' }, 5: { test: REF, source: 'not-runnable' }, 6: { test: REF, result: 'green' }, 7: { test: null },
  }, 7);
  assert.deepEqual(c.ranWhy, { 'path-filter': 2, 'outside-ci': 1, unstated: 1 });
  assert.equal(c.ran, 4);
  assert.equal(Object.values(c.ranWhy).reduce((a, b) => a + b, 0), c.ran, 'the reasons sum to the local runs');
});

test('R3 audit: the reasons add up across reviews; a journal from before #773 (v410-on-1 shape: ran 5, no ranWhy) reads as `unstated`; the line says them', () => {
  const ev = (o: Record<string, unknown>) => ({ ts: '2026-12-02T10:00:00.000Z', pass: null, kind: 'criteria-map', ticket: 'T', head: 'h', criteriaCount: 5, withTest: 5, ci: 0, notRunnable: 0, ...o }) as LoopEvent;
  const sum = summarize({ events: [ev({ ran: 5 }), ev({ ran: 2, ranWhy: ['path-filter=1', 'ci-pending=1'] }), ev({ ran: 1, ranWhy: ['path-filter=1'] }), ev({ ran: 0, ci: 5 })], tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.criteriaSources!.ranWhy, { unstated: 5, 'path-filter': 2, 'ci-pending': 1 });
  assert.equal(sum.criteriaSources!.ran, 8);
  assert.match(renderSummary(sum, 'S').join('\n'), /proofs: ran 8 \(why: unstated 5, path-filter 2, ci-pending 1\), ci 5,/);
});

// ── R4 — the dummy fleet ─────────────────────────────────────────────────────────────────────────────────────────────
test('R4 dummy fleet: CI ran the tests → approved by `ci` with no local run · CI skipped one → a local run with its reason · CI red on a test → BLOCKING, then approved on a green head', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci-first'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2', 'T3']);
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'criteria-tests-ci-first');
  const map = (t: string, n = 1) => ev.find((e) => e.kind === 'criteria-map' && e.ticket === t && e.review === n)!;
  assert.deepEqual([map('T1').ci, map('T1').ran, map('T1').ranWhy], [2, 0, undefined], 'T1: both tests proven by the head\'s CI, no local run, no reason to give');
  assert.deepEqual([map('T2').ci, map('T2').ran, map('T2').ranWhy], [1, 1, ['path-filter=1']], 'T2: the test CI skipped was run locally, and says why');
  assert.deepEqual(ev.filter((e) => e.kind === 'record' && e.ticket === 'T1').map((e) => e.verdict), ['approve'], 'approved on the CI proof, at once');
  assert.deepEqual(ev.filter((e) => e.kind === 'record' && e.ticket === 'T3').map((e) => e.verdict), ['changes-requested', 'approve'], 'a CI red on the test blocks; the green head is approved');
  assert.ok(String(ev.find((e) => e.kind === 'record' && e.ticket === 'T3')!.findings).includes('criterion-1-test-red:BLOCKING:fix'));
  assert.deepEqual(ev.filter((e) => e.kind === 'criteria-ci' && e.reason === 'verified').map((e) => e.ticket).sort(), ['T1', 'T2', 'T3'], 'the loop checked each CI claim through the forge');
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.criteriaSources, { ran: 1, ci: 5, notRunnable: 0, ciVerified: 3, ciRefused: 0, ranWhy: { 'path-filter': 1 } });
  assert.match(renderSummary(sum, 'S').join('\n'), /proofs: ran 1 \(why: path-filter 1\), ci 5, not runnable 0/);
  const st = readState(stateFile(home, 'criteria-tests-ci-first'))!;
  assert.equal(st.tickets.T2.reviews!.at(-1)!.tests!['2'].why, 'path-filter', 'the reason is in the stored review');
});

test('R4 OFF control: the same scenario with the switch off writes no reason and no proof count', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci-first'), options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  const ev = journal(home, 'criteria-tests-ci-first');
  assert.equal(ev.filter((e) => e.kind === 'criteria-map' || e.kind === 'criteria-ci').length, 0);
  assert.equal('criteriaSources' in summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never), false);
});
