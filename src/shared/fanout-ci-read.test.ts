// #794 — series 15 v413 ON-1 / ON-2 (mobile-club/workspace): the ON-arm reviewers recorded criterion tests as `ran` + `outside-ci` / `path-filter`; the CI of the exact head had run the file and it PASSED for 55 of 80 criteria (config excludes 0, 51 of 60 maps written after the API job ended).
// R1 the LOOP reads the CI log of the exact head for each criterion test file (`PASS <file>` / `FAIL <file>`, per job), and the proof it keeps is its own (job id + line) · R2 a local run stands only where that read agrees; a claim the log contradicts is refused (the reviewer is told once, with the line)
// R3 a head with NO Actions run waits for the #775 ci-missing re-delivery before any local run · R4 journal + audit: proofs by source (loop-ci / reviewer-ran), the disagreements `claim>read` · R5 the live forge reads it through `gh`.
// Controls: switch OFF, a forge that cannot read a log (every older scenario). Mutants: scripts/fanout-ci-read-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { BRIEF_WORDS_FORBIDDEN, LOOP_REVIEWER_TESTS_RULE, parseCriterionTests, renderReviewerTestsSection } from './fanout-criteria-tests.ts';
import { ciProvenOf, criteriaTestsOfBody, judgeRead, readClaimsOf, readTestFile, renderProvenSection, renderReadRefusal, NO_REPORT_WORDING, type CiReadItem, type CiTestLog } from './fanout-loop-ci-read.ts';
import { ciPreHeld } from './fanout-loop-ci-preread.ts';
import { readState, stateFile, updateState } from './fanout-state.ts';
import { dispatchReview } from './fanout-review-host.ts';
import { renderBriefOf } from './fanout-review.ts';
import { provenLinesOf } from './fanout-loop-ci-read.ts';
import { readLoopSide } from './fanout-loop-side.ts';
import { createLiveForge } from './fanout-loop-live-forge.ts';
import { NO_REPORT_LINE } from './junit.ts';
import { renderReport } from './fanout-report.ts';
import type { CiJobLog, CiReport } from './fanout-loop-ports.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-794-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const OPTS = { stallMs: 4 * 3_600_000, maxPasses: 3000 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const FILE = 'packages/api-v2/src/modules/parcel/a.spec.ts';
const REF = `${FILE}::shows the state of the parcel`;
const job = (o: Partial<CiJobLog> = {}): CiJobLog => ({ name: 'Tests API V2', jobId: '9001', status: 'green', doneAt: '2026-12-04T10:10:00.000Z', ...o });
/** a JUnit report published by the run (#929): holds FILE with `verdict`, 40 testcases in all */
const report = (verdict: 'PASS' | 'FAIL' | null = 'PASS', o: Partial<CiReport> = {}): CiReport => ({ name: 'junit-tests-shard-1', id: '7001', run: '77', at: '2026-12-04T10:10:00.000Z', cases: 40, files: verdict ? { [FILE]: { verdict, line: `${FILE} — ${verdict === 'PASS' ? '3 testcases passed, 0 failed' : '1 of 3 testcases FAILED: shows it'}` } } : {}, ...o });

// ── R1 — the loop reads the JUnit report (#929) ───────────────────────────────────────────────────────────────────────
test('R1 (#929) the console log is no source of a proof: Jest lines in a job\'s log prove nothing — the read is built from the JUnit reports of the run alone', async () => {
  const mod = await import('./fanout-loop-ci-read.ts');
  assert.equal((mod as Record<string, unknown>).scanTestLog, undefined, 'the console-log parser is gone');
  const jestLog = 'Tests API V2\tRun tests\t2026-12-04T10:00:00.1Z PASS src/modules/parcel/a.spec.ts (8.29 s)';
  const forge = createLiveForge({ gh: async (args: string[]) => (args.includes('--log') ? { code: 0, stdout: jestLog, stderr: '' } : args[0] === 'pr' ? { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: 'b'.repeat(40) }), stderr: '' } : args[1] === 'list' ? { code: 0, stdout: JSON.stringify([{ databaseId: 77 }]), stderr: '' } : args[0] === 'api' ? { code: 0, stdout: JSON.stringify({ artifacts: [] }), stderr: '' } : { code: 0, stdout: JSON.stringify({ jobs: [{ databaseId: 501, name: 'Tests API V2', status: 'completed', conclusion: 'success', steps: [{ name: 'Run tests', conclusion: 'success' }] }] }), stderr: '' }) });
  const log = (await forge.ciTestLog!(5, 'b'.repeat(40), [FILE]))!;
  assert.deepEqual(log.reports, [], 'no artifact: no report');
  assert.equal(readTestFile(FILE, log).read, 'no-report', 'a Jest line in the log is not read');
});

test('R1 read (#929): a report that holds the file wins (FAIL over PASS, the artifact is named); else no run / pending / a report was published without the file / every job skipped / NO report at all', () => {
  const read = (jobs: CiJobLog[], reports: CiReport[], runs = 1): CiReadItem => readTestFile(FILE, { runs, jobs, reports });
  assert.deepEqual(read([job()], [report()]), { read: 'ci', job: 'junit-tests-shard-1', jobId: '7001', line: `${FILE} — 3 testcases passed, 0 failed`, doneAt: '2026-12-04T10:10:00.000Z' }, 'the artifact is named in the read');
  assert.equal(read([job({ status: 'red' })], [report('FAIL')]).read, 'ci-red');
  assert.equal(read([job()], [report('PASS'), report('FAIL', { id: '7002', name: 'junit-rigs-group-2' })]).read, 'ci-red', 'a FAIL in any report wins');
  assert.equal(read([job({ status: 'pending' })], []).read, 'pending');
  assert.equal(read([job({ status: 'pending' })], [report('PASS')]).read, 'ci', 'a report that holds the file is a fact even while another job still runs');
  assert.equal(read([], [], 0).read, 'no-run');
  assert.equal(read([job()], [report(null)]).read, 'absent', 'a report was published (40 testcases) and the file is not in it');
  assert.equal(read([job()], []).read, 'no-report', 'the CI ran green and published no report: « ' + NO_REPORT_WORDING + ' », NEVER job-skipped');
  assert.equal(read([job({ name: 'Lint' }), job({ jobId: '2', status: 'green' })], []).read, 'no-report', 'a skipped STEP is no skipped job');
  assert.equal(read([job({ status: 'skipped' }), job({ jobId: '3', status: 'skipped' })], []).read, 'job-skipped', 'every job of the run was actually skipped');
  assert.equal(read([job({ status: 'skipped' }), job({ jobId: '3', status: 'green' })], []).read, 'no-report', 'one job ran: not a skipped run');
  assert.equal(read([job({ status: 'red' })], [report('PASS')]).read, 'ci', 'a PASS testcase is a fact even when another step of the job went red later');
});

test('R1 parse: a non-verbose jest log says only `PASS <file>` — a `ci` line may name the file instead of the test; a line naming neither is refused', () => {
  const refuse = (m: string): never => { throw new Error(m); };
  const ok = parseCriterionTests({ 1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: 'PASS src/modules/parcel/a.spec.ts (8.29 s)' } }, refuse);
  assert.equal(ok['1'].line, 'PASS src/modules/parcel/a.spec.ts (8.29 s)');
  assert.throws(() => parseCriterionTests({ 1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: 'PASS src/modules/parcel/other.spec.ts' } }, refuse), /names the test .* or its file/);
});

test('R2 the brief and the role text tell the reviewer the loop reads the JUnit report itself and what a local run stands on; they name nothing the writer cannot see', () => {
  const t = renderReviewerTestsSection(['a criterion'], 'a'.repeat(40)).join('\n');
  assert.match(t, /The LOOP reads the JUnit test report the CI of this head published itself/);
  assert.match(t, /outside-ci` = a report was published and the file is not in it, or this CI publishes no readable test results, `path-filter` = a filter kept the jobs off/);
  assert.match(t, /a head with no CI run at all is re-delivered by the loop before any local run/);
  assert.match(LOOP_REVIEWER_TESTS_RULE, /the loop reads the head's JUnit test report itself and refuses an ¤outside-ci¤ \/ ¤path-filter¤ that report contradicts/);
  for (const x of [t, LOOP_REVIEWER_TESTS_RULE]) assert.ok(!BRIEF_WORDS_FORBIDDEN.test(x));
});

// ── R2 — a local run stands only where the loop's read agrees ───────────────────────────────────────────────────────
const claim = (c: string, extra: Record<string, unknown> = {}) => readClaimsOf({ 1: c === 'ci' ? { test: REF, result: 'green', source: 'ci', job: 'j', line: 'l', ...extra } : { test: REF, result: 'green', source: 'ran', why: c.slice(4) as never, ...extra } })[0];
const item = (read: CiReadItem['read'], doneAt?: string): CiReadItem => ({ read, ...(read === 'ci' || read === 'ci-red' ? { job: 'Tests API V2', jobId: '9001', line: `${read === 'ci' ? 'PASS' : 'FAIL'} a.spec.ts` } : {}), ...(doneAt ? { doneAt } : {}) });
const judge = (c: string, read: CiReadItem['read'], o: { doneAt?: string; settled?: boolean; extra?: Record<string, unknown> } = {}) => judgeRead(claim(c, o.extra), item(read, o.doneAt), { reviewAt: '2026-12-04T10:05:00.000Z', noRunSettled: !!o.settled });

test('R2 judge: `outside-ci` / `path-filter` are accepted only where the CI did not run the file; a log that holds it refuses them (PASS or FAIL)', () => {
  assert.equal(judge('ran:outside-ci', 'ci').verdict, 'disagree', 'the v413 case: the log holds the file');
  assert.equal(judge('ran:path-filter', 'ci').verdict, 'disagree');
  assert.equal(judge('ran:outside-ci', 'ci-red').verdict, 'disagree', 'a FAIL in CI is no « outside-ci » either');
  assert.equal(judge('ran:outside-ci', 'absent').verdict, 'agree');
  assert.equal(judge('ran:path-filter', 'job-skipped').verdict, 'agree');
  assert.equal(judge('ran:outside-ci', 'no-report').verdict, 'agree', 'the CI publishes no report: a local run is what is left (#929)');
  assert.equal(judge('ran:outside-ci', 'job-skipped').verdict, 'agree', 'a mislabelled reason is no disagreement: the CI did not prove it either way');
  assert.equal(judge('ran:path-filter', 'absent').verdict, 'agree');
  assert.equal(judge('ran:outside-ci', 'pending').verdict, 'hold-pending', 'CI not finished: the claim cannot be judged yet');
  assert.equal(judge('ran:path-filter', 'ci').claim, 'ran:path-filter');
});

test('R2 judge: `ci-pending` is true when the CI had not finished the file when the reviewer wrote, false after', () => {
  assert.equal(judge('ran:ci-pending', 'pending').verdict, 'agree');
  assert.equal(judge('ran:ci-pending', 'ci', { doneAt: '2026-12-04T10:09:00.000Z' }).verdict, 'agree', 'the job finished after the record: the reviewer could not have read it');
  assert.equal(judge('ran:ci-pending', 'ci', { doneAt: '2026-12-04T10:04:00.000Z' }).verdict, 'disagree', 'the job had finished before the record: the reviewer did not look');
  assert.equal(judge('ran:ci-pending', 'absent').verdict, 'agree');
});

test('R2 judge: a `ci` claim stands only on the file\'s own result line — same result; a file the log does not hold refuses it; the loop\'s proof (job id + line) is its own', () => {
  const ok = judge('ci', 'ci');
  assert.equal(ok.verdict, 'agree');
  assert.deepEqual(ok.proof, { job: 'Tests API V2', jobId: '9001', line: 'PASS a.spec.ts' });
  assert.equal(judge('ci', 'ci-red').verdict, 'disagree', 'green claimed, FAIL in the log');
  assert.equal(judge('ci', 'ci-red', { extra: { result: 'red' } }).verdict, 'agree');
  assert.equal(judge('ci', 'ci', { extra: { result: 'red' } }).verdict, 'disagree', 'red claimed, PASS in the log');
  for (const r of ['absent', 'job-skipped', 'no-report'] as const) assert.equal(judge('ci', r).verdict, 'disagree', r);
  assert.equal(judge('ci', 'pending').verdict, 'hold-pending');
});

test('R2 the re-read names the loop\'s own proof and the exact record to write', () => {
  const claims = [claim('ran:outside-ci')];
  const verdicts = [judge('ran:outside-ci', 'ci')];
  const text = renderReadRefusal({ ticket: 'T1', head: 'a'.repeat(40), verdicts, reads: { [FILE]: item('ci') }, claims }).join('\n');
  assert.match(text, /criterion 1 .* you recorded "source":"ran","why":"outside-ci" — the loop read the JUnit reports itself: the CI of this head HOLDS it: JUnit report « Tests API V2 » \(artifact 9001\) says it PASSED — « PASS a\.spec\.ts »/);
  assert.match(text, /"source":"ci","job":"Tests API V2","line":"PASS a\.spec\.ts"/);
});

// ── R3 — no Actions run: the re-delivery first ──────────────────────────────────────────────────────────────────────
test('R3 judge: a head with no CI run holds the local run for the ci-missing re-delivery, and lets it through only when that gave up (or is not in force)', () => {
  assert.equal(judge('ran:outside-ci', 'no-run').verdict, 'hold-no-run');
  assert.equal(judge('ci', 'no-run').verdict, 'hold-no-run');
  assert.equal(judge('ran:outside-ci', 'no-run', { settled: true }).verdict, 'agree');
});

// ── R4 — the dummy fleet: journal + audit ───────────────────────────────────────────────────────────────────────────
test('R1-R4 dummy fleet: CI holds the file → ci by the loop (a claimed outside-ci is refused once) · suite ran without it → a local run agreed · filter → agreed · no run → re-delivery first · ci-pending agreed · a cited ci the log does not hold → refused', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci-read'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6']);
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'criteria-tests-ci-read');
  const ci = (t: string) => ev.filter((e) => e.kind === 'criteria-ci' && e.ticket === t && ['read', 'refused', 'reread-asked', 'verified', 'no-run'].includes(String(e.reason))).map((e) => e.reason);
  const reads = (t: string) => ev.filter((e) => e.kind === 'criteria-ci' && e.reason === 'read' && e.ticket === t);
  assert.deepEqual(ci('T1'), ['read', 'refused', 'reread-asked', 'read'], 'T1: « outside-ci » refused with the report\'s line, the reviewer records ci naming the JUnit artifact (not a check name), the loop\'s own read agrees — no check-name judgement for it');
  assert.deepEqual(reads('T1')[0].disagree, ['1=ran:outside-ci>ci']);
  assert.deepEqual([reads('T1')[1].loopCi, reads('T1')[1].reviewerRan, reads('T1')[1].reads], [1, 0, ['1=ci:art-1-0']], 'the proof is the loop\'s: the artifact id');
  assert.deepEqual(ci('T2'), ['read'], 'T2: the suite ran and does not hold the file: the local run stands, nothing asked');
  assert.deepEqual([reads('T2')[0].reviewerRan, reads('T2')[0].reads], [1, ['1=absent']]);
  assert.deepEqual(reads('T3')[0].reads, ['1=job-skipped'], 'T3: the filter kept the suite off');
  const noRun = ev.find((e) => e.kind === 'criteria-ci' && e.ticket === 'T4' && e.reason === 'ci-wait')!, redeliver = ev.find((e) => e.kind === 'ci-missing' && e.ticket === 'T4' && e.reason === 'redeliver')!, refused4 = ev.find((e) => e.kind === 'criteria-ci' && e.ticket === 'T4' && e.reason === 'refused')!;
  assert.ok(noRun.ts < redeliver.ts && redeliver.ts < refused4.ts, 'T4: no Actions run — the review order waits, the head is re-delivered BEFORE any reviewer is briefed; the run it brings holds the file, so « outside-ci » is then refused');
  assert.equal(ev.filter((e) => e.kind === 'criteria-ci' && e.ticket === 'T4' && e.reason === 'no-run').length, 0, 'the gate never sees a head with no run: no order went out for it');
  assert.deepEqual(reads('T5').map((e) => e.reads), [['1=absent']], 'T5: ci-pending agreed while CI ran; counted once, when the read was final');
  assert.deepEqual(ci('T6'), ['read', 'refused', 'reread-asked', 'read'], 'T6: a cited ci the log does not hold is refused; the reviewer\'s local run then stands');
  const ci1 = ev.filter((e) => e.kind === 'criteria-map' && e.ticket === 'T1');
  assert.deepEqual(ci1.map((e) => [e.ci, e.ran]), [[0, 1], [1, 0]], 'the second record of T1 is a ci proof, no local run');
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.criteriaSources!.loopRead, { reviews: 9, loopCi: 2, reviewerRan: 4, disagreements: 3, disagreementsBy: { 'ran:outside-ci>ci': 2, 'ci>absent': 1 }, noRun: 0, noReport: 0, noReportAtStart: 0, preReads: 6, preProven: 2, preLeft: 4, waits: 7, waitExpired: 0 });
  assert.match(renderSummary(sum, 'S').join('\n'), /loop CI read  9 review\(s\) read in the JUnit reports of the CI by the loop: proved by the loop 2, local runs it agreed with 4, reviewer claims it refused 3 \(ran:outside-ci>ci 2, ci>absent 1\); approvals held for a head with no CI run 0; BEFORE the review: 6 head\(s\) read \(proved by CI 2, left to the reviewer 4\), review orders that waited for CI 7, waits that ran out 0/);
  const st = readLoopState(home, 'criteria-tests-ci-read')!;
  assert.equal(st.loop.ciReads!.T1.reads['src/T1.test.ts'].read, 'ci', 'the loop kept its own read of the file (conclusive reads only)');
  assert.equal(st.loop.ciReads!.T1.reads['src/T1.test.ts'].jobId, 'art-1-0');
});

test('R2 a refusal the reviewer never mends parks the ticket (never approved on the claim): told as often as a « fixed » is re-read, then parked', async () => {
  const home = tmp();
  const sc = load('criteria-tests-ci-read');
  sc.run = 'criteria-tests-ci-read-stubborn';
  sc.agents!.T1.reviewer = Array.from({ length: 6 }, () => ({ do: 'approve' as const, tests: { 1: 'green' as const } }));
  const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 3);
  assert.ok(!r.result.report.merged.includes('T1'), 'T1 never merged on a claim the log contradicts');
  assert.match(r.result.report.parked.find((p) => p.ticket === 'T1')!.reason, /^the CI claim of review 4 \(criterion 1: ran:outside-ci > ci\) is refused by the forge and the reviewer was already told to record again 3 times/);
  const ev = journal(home, 'criteria-tests-ci-read-stubborn');
  assert.equal(ev.filter((e) => e.kind === 'criteria-ci' && e.ticket === 'T1' && e.reason === 'reread-asked').length, 3);
  assert.equal(ev.filter((e) => e.kind === 'merge' && e.ticket === 'T1').length, 0);
});

test('R3 a re-delivery that brings no run: once ci-missing gave up on the head, the loop\'s read of « no run » agrees with the local run', async () => {
  const home = tmp();
  const sc = load('criteria-tests-ci-read');
  sc.run = 'criteria-tests-ci-read-unrecovered';
  sc.agents = { T4: { ...sc.agents!.T4, reviewer: [{ do: 'approve' as const, tests: { 1: 'green' as const } }] } };
  sc.repo = { ...sc.repo, tickets: sc.repo.tickets.filter((x: { id: string }) => x.id === 'T4') } as never;
  sc.faults = { ciLog: { T4: 'pass' }, ciNeverDispatched: ['T4'], redeliverUseless: ['T4'] };
  await runDummyLoop({ home, scenario: sc, options: { ...OPTS, criteriaTests: true } });
  const ev = journal(home, 'criteria-tests-ci-read-unrecovered');
  const kinds = ev.filter((e) => (e.kind === 'criteria-ci' || e.kind === 'ci-missing') && e.ticket === 'T4').map((e) => `${e.kind}:${e.reason}`);
  assert.ok(kinds.indexOf('ci-missing:unrecovered') > kinds.indexOf('criteria-ci:no-run') && kinds.indexOf('criteria-ci:no-run') >= 0, kinds.join(' '));
  const read = ev.find((e) => e.kind === 'criteria-ci' && e.reason === 'read' && e.ticket === 'T4')!;
  assert.deepEqual([read.reads, read.reviewerRan, read.disagree], [['1=no-run'], 1, undefined], 'the head has no run and the loop gave up re-delivering it: the local run stands');
  assert.ok(kinds.indexOf('criteria-ci:read') > kinds.indexOf('ci-missing:unrecovered'), 'never before the re-deliveries were spent');
});

test('controls: switch OFF → no read, no ciReads; a forge that cannot read a log (scenario without ciLog) → the pre-#794 judgement, no `read` event', async () => {
  const off = tmp();
  const r1 = await runDummyLoop({ home: off, scenario: load('criteria-tests-ci-read'), options: OPTS });
  assert.equal(r1.result.exit, 0, `${r1.result.reason ?? ''}`);
  const ev1 = journal(off, 'criteria-tests-ci-read');
  assert.equal(ev1.filter((e) => e.kind === 'criteria-ci' || e.kind === 'criteria-map').length, 0);
  assert.equal(readLoopState(off, 'criteria-tests-ci-read')!.loop.ciReads, undefined);
  const nolog = tmp();
  const r2 = await runDummyLoop({ home: nolog, scenario: load('criteria-tests-ci-first'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(r2.result.exit, 0, `${r2.result.reason ?? ''}`);
  const ev2 = journal(nolog, 'criteria-tests-ci-first');
  assert.equal(ev2.filter((e) => e.kind === 'criteria-ci' && (e.reason === 'read' || e.reason === 'no-run')).length, 0);
  const sum = summarize({ events: ev2, tickets: [], bad: 0, run: 'x' } as never);
  assert.equal(sum.criteriaSources!.loopRead, undefined);
  assert.doesNotMatch(renderSummary(sum, 'S').join('\n'), /loop CI read/);
});

// ── R5 — the live forge ──────────────────────────────────────────────────────────────────────────────────────────────
const JUNIT = (file: string, fail = false): string => `<?xml version="1.0"?><testsuites><testsuite name="${file}"><testcase name="shows the state" classname="${file}" file="/work/repo/${file}">${fail ? '<failure message="boom"/>' : ''}</testcase><testcase name="other" classname="${file}" file="/work/repo/${file}"/></testsuite></testsuites>`;
function fakeGh(HEAD: string, calls: string[], o: { artifacts?: unknown[]; xml?: Record<string, string[]>; downloadFails?: boolean } = {}) {
  return async (args: string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'pr' && args[1] === 'view') return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: HEAD }), stderr: '' };
    if (args[0] === 'run' && args[1] === 'list') return { code: 0, stdout: JSON.stringify([{ databaseId: 77 }]), stderr: '' };
    if (args[0] === 'run' && args[1] === 'view') return { code: 0, stdout: JSON.stringify({ jobs: [
      { databaseId: 501, name: 'tests (shard 1/2)', status: 'completed', conclusion: 'success', completedAt: '2026-12-04T10:10:00Z' },
      { databaseId: 503, name: 'Admin', status: 'completed', conclusion: 'skipped' },
      { databaseId: 504, name: 'E2E', status: 'in_progress' },
    ] }), stderr: '' };
    if (args[0] === 'api') return { code: 0, stdout: JSON.stringify({ artifacts: o.artifacts ?? [] }), stderr: '' };
    if (args[0] === 'run' && args[1] === 'download') {
      if (o.downloadFails) return { code: 1, stdout: '', stderr: 'artifact download failed' };
      const dir = args[args.indexOf('-D') + 1], name = args[args.indexOf('-n') + 1];
      (o.xml?.[name] ?? []).forEach((x, i) => { fs.mkdirSync(path.join(dir, 'sub'), { recursive: true }); fs.writeFileSync(path.join(dir, 'sub', `junit-${i}.xml`), x); });
      fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a report');
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
  };
}
test('R5 live forge (#929): the head\'s runs, their jobs\' states, and the JUnit artifacts they published (named, downloaded once, read per testcase); a head the PR moved off is unknown; a report that cannot be fetched is an error, never « no report »', async () => {
  const HEAD = 'b'.repeat(40);
  const calls: string[] = [];
  const artifacts = [{ id: 7001, name: 'junit-tests-shard-1', created_at: '2026-12-04T10:11:00Z' }, { id: 7002, name: 'coverage', created_at: '2026-12-04T10:11:00Z' }, { id: 7003, name: 'junit-old', expired: true }];
  const gh = fakeGh(HEAD, calls, { artifacts, xml: { 'junit-tests-shard-1': [JUNIT(FILE)] } });
  const forge = createLiveForge({ gh });
  const got = (await forge.ciTestLog!(5, HEAD, [FILE, 'packages/api-v2/src/other.spec.ts']))!;
  assert.equal(got.runs, 1);
  assert.deepEqual(got.jobs.map((j) => [j.name, j.status]), [['tests (shard 1/2)', 'green'], ['Admin', 'skipped'], ['E2E', 'pending']]);
  assert.deepEqual(got.reports.map((r) => [r.name, r.id, r.run, r.at, r.cases, Object.keys(r.files)]), [['junit-tests-shard-1', '7001', '77', '2026-12-04T10:11:00Z', 2, [FILE]]], 'only the JUnit artifact is read; an expired one and a non-report artifact are not');
  assert.equal(got.reports[0].files[FILE].verdict, 'PASS');
  assert.match(got.reports[0].files[FILE].line, /a\.spec\.ts — 2 testcases passed/);
  assert.deepEqual(calls.filter((c) => c.startsWith('run download')).map((c) => c.split(' ').slice(0, 5).join(' ')), ['run download 77 -n junit-tests-shard-1'], 'one download');
  assert.ok(!calls.some((c) => c.includes('--log')), 'the console log is never fetched');
  assert.equal(readTestFile(FILE, got).read, 'ci');
  assert.equal(readTestFile('packages/api-v2/src/other.spec.ts', got).read, 'pending', 'a job still runs and the report does not hold it');
  const again = (await forge.ciTestLog!(5, HEAD, [FILE]))!;
  assert.equal(again.reports[0].id, '7001');
  assert.equal(calls.filter((c) => c.startsWith('run download')).length, 1, 'an artifact is immutable: downloaded once for the life of the forge');
  assert.equal(await forge.ciTestLog!(5, 'c'.repeat(40), [FILE]), null, 'the PR moved: these runs are another head\'s');
  const red = createLiveForge({ gh: fakeGh(HEAD, [], { artifacts, xml: { 'junit-tests-shard-1': [JUNIT(FILE, true)] } }) });
  assert.equal(readTestFile(FILE, (await red.ciTestLog!(5, HEAD, [FILE]))!).read, 'ci-red', 'one failing testcase');
  const broken = createLiveForge({ gh: fakeGh(HEAD, [], { artifacts, downloadFails: true }) });
  await assert.rejects(() => broken.ciTestLog!(5, HEAD, [FILE]), /artifact download failed/);
  const none = createLiveForge({ gh: fakeGh(HEAD, []) });
  assert.equal(readTestFile(FILE, (await none.ciTestLog!(5, HEAD, [FILE]))!).read, 'pending', 'no artifact yet and a job runs: pending, not no-report');
});

test('R5 live forge (#929): a run with no JUnit artifact reads `no-report`; an artifact that holds no JUnit report (a coverage zip named test-results) is no report either', async () => {
  const HEAD = 'b'.repeat(40);
  const done = async (args: string[]) => { const r = await fakeGh(HEAD, [], { artifacts: [{ id: 1, name: 'test-results', created_at: '2026-12-04T10:11:00Z' }], xml: { 'test-results': ['<html>not junit</html>'] } })(args); if (args[0] === 'run' && args[1] === 'view') return { ...r, stdout: JSON.stringify({ jobs: [{ databaseId: 501, name: 'tests', status: 'completed', conclusion: 'success' }] }) }; return r; };
  const got = (await createLiveForge({ gh: done }).ciTestLog!(5, HEAD, [FILE]))!;
  assert.deepEqual(got.reports, []);
  assert.equal(readTestFile(FILE, got).read, 'no-report');
});

/** a fake `gh` for the probe: `prs` = head sha → its finished runs, `branch` = the target's own runs, `arts` = run → artifacts */
const probeGh = (o: { prs?: Record<string, number[]>; branch?: number[]; arts?: Record<string, unknown[]>; fail?: boolean }) => async (args: string[]) => {
  const runs = (ids: number[]) => ({ code: 0, stdout: JSON.stringify([{ databaseId: 99, status: 'in_progress' }, ...ids.map((databaseId) => ({ databaseId, status: 'completed' }))]), stderr: '' });
  if (o.fail) return { code: 1, stdout: '', stderr: 'boom' };
  if (args[0] === 'pr' && args[1] === 'list') return { code: 0, stdout: JSON.stringify(Object.keys(o.prs ?? {}).map((headRefOid) => ({ headRefOid }))), stderr: '' };
  if (args[0] === 'run' && args[1] === 'list') return runs(args.includes('--commit') ? o.prs?.[args[args.indexOf('--commit') + 1]] ?? [] : o.branch ?? []);
  if (args[0] === 'api') return { code: 0, stdout: JSON.stringify({ artifacts: o.arts?.[args[1].split('/')[5]] ?? [] }), stderr: '' };
  return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
};
test('R6 (#929) live forge probe: a repo whose CI is PULL-REQUEST-ONLY (reports on the PR runs, none on the target) finds its report; a repo with a report on the target\'s own runs too; none anywhere = 0; an unreadable listing is an error', async () => {
  const art = [{ id: 9, name: 'junit-tests', created_at: 't' }];
  const mk = (o: Parameters<typeof probeGh>[0]) => createLiveForge({ gh: probeGh(o), fetchReport: async () => [JUNIT(FILE)] });
  assert.deepEqual(await mk({ prs: { aaa: [], bbb: [11, 10] }, branch: [3, 2], arts: { 10: art } }).targetCiReport!('master'), { runs: 2, reports: 1 }, 'PR-only CI: the PR run 10 holds one (the running run 99 is not asked), master\'s own runs are never needed');
  assert.deepEqual(await mk({ prs: {}, branch: [3, 2], arts: { 2: art } }).targetCiReport!('master'), { runs: 2, reports: 1 }, 'no PR: the target\'s own runs');
  assert.deepEqual(await mk({ prs: { aaa: [5] }, branch: [3], arts: { 5: [{ id: 8, name: 'coverage' }] } }).targetCiReport!('master'), { runs: 2, reports: 0 }, 'runs seen, none publishes a report');
  assert.deepEqual(await mk({}).targetCiReport!('master'), { runs: 0, reports: 0 });
  await assert.rejects(() => mk({ fail: true }).targetCiReport!('master'), /boom/);
});

test('R6 (#929) the probe step on a PULL-REQUEST-ONLY repo: reports on PR runs, none on master → NO warning, one record; no report anywhere → the warning', async () => {
  const { stepCiReportProbe } = await import('./fanout-loop-ci-report-probe.ts');
  const art = [{ id: 9, name: 'junit-tests', created_at: 't' }];
  const probe = async (o: Parameters<typeof probeGh>[0]) => {
    const notes: string[] = []; let st: Record<string, unknown> = { switches: { criteriaTests: 'on' }, loop: {} };
    const forge = createLiveForge({ gh: probeGh(o), fetchReport: async () => [JUNIT(FILE)] });
    const ctx = { deps: { forge, options: { target: 'master' }, now: () => 'T' }, st: () => st, update: (f: (x: never) => unknown) => { st = f(st as never) as Record<string, unknown>; }, note: (l: string) => notes.push(l) };
    await stepCiReportProbe(ctx as never); await stepCiReportProbe(ctx as never);
    return { notes, probe: (st.loop as { ciProbe?: unknown }).ciProbe };
  };
  const pr = await probe({ prs: { bbb: [10] }, branch: [3], arts: { 10: art } });
  assert.deepEqual(pr.notes, [], 'no false warning');
  assert.deepEqual(pr.probe, { at: 'T', reports: 1 });
  const none = await probe({ prs: { bbb: [10] }, branch: [3] });
  assert.equal(none.notes.length, 1, 'once, though the step ran twice');
  assert.match(none.notes[0], /WARNING: this CI publishes no readable test results: criteria will be proven by local runs only/);
});

// ── BEFORE the review order (2nd round): the point is to AVOID the local run ─────────────────────────────────────────────
test('P1 the PR body\'s `## Criteria tests` names the test files before any review (bullets, backticks, any dash; the next heading ends it)', () => {
  const body = ['Implements it.', '', '## Criteria tests', '1. packages/api-v2/src/a.spec.ts::shows the state — the list shows it', '- 2. `packages/api-v2/src/b.spec.ts::sends once` - sent once a day', '3) src/c.test.tsx::renders', '4. not a test line', '', '## Notes', '5. src/d.spec.ts::after the section — never read'].join('\n');
  assert.deepEqual(criteriaTestsOfBody(body), { 1: 'packages/api-v2/src/a.spec.ts::shows the state', 2: 'packages/api-v2/src/b.spec.ts::sends once', 3: 'src/c.test.tsx::renders' });
  assert.deepEqual(criteriaTestsOfBody('no section here'), {});
  assert.deepEqual(criteriaTestsOfBody(null), {});
});

test('P1 the brief hands the reviewer what the loop proved — the exact record to write — and what is left to run, with the reason; all proven = no test stack', () => {
  const side = { ciPre: { T1: { head: 'a'.repeat(40), criteria: { 1: `${FILE}::one`, 2: 'packages/api-v2/src/b.spec.ts::two', 3: 'packages/api-v2/src/c.spec.ts::three', 4: 'packages/api-v2/src/d.spec.ts::four' } } }, ciReads: { T1: { head: 'a'.repeat(40), reads: { [FILE]: { read: 'ci', job: 'Tests API V2', jobId: '9001', line: 'PASS src/modules/parcel/a.spec.ts (8.29 s)' }, 'packages/api-v2/src/b.spec.ts': { read: 'absent' }, 'packages/api-v2/src/c.spec.ts': { read: 'job-skipped' }, 'packages/api-v2/src/d.spec.ts': { read: 'ci-red', job: 'Tests API V2', jobId: '9001', line: 'FAIL src/d.spec.ts' } } } } };
  const p = ciProvenOf({ loop: side } as never, 'T1', 'a'.repeat(40));
  assert.deepEqual(p.proven.map((x) => [x.k, x.read, x.jobId]), [['1', 'ci', '9001'], ['4', 'ci-red', '9001']], 'a FAIL line is a proof too (red)');
  assert.deepEqual(p.left.map((x) => [x.k, x.read]), [['2', 'absent'], ['3', 'job-skipped']]);
  const t = renderProvenSection(p).join('\n');
  assert.match(t, /Already proven by the LOOP from the JUnit reports of the CI of THIS head .* do NOT run these locally/);
  assert.match(t, /criterion 1 \(.*a\.spec\.ts::one\): PASSED in JUnit report « Tests API V2 » \(artifact 9001\) — « PASS src\/modules\/parcel\/a\.spec\.ts \(8\.29 s\) » → `\{"test":"packages\/api-v2\/src\/modules\/parcel\/a\.spec\.ts::one","result":"green","source":"ci","job":"Tests API V2","line":"PASS src\/modules\/parcel\/a\.spec\.ts \(8\.29 s\)"\}`/);
  assert.match(t, /criterion 4 .*FAILED \(red = BLOCKING\) in JUnit report « Tests API V2 » \(artifact 9001\) — « FAIL src\/d\.spec\.ts » → `\{"test":"packages\/api-v2\/src\/d\.spec\.ts::four","result":"red"/);
  assert.match(t, /Run locally ONLY the criteria the JUnit reports do not prove: 2 \(a JUnit report was published and the file is not in it → why outside-ci\); 3 \(every job was skipped, a filter kept the suite off → why path-filter\)/);
  assert.deepEqual(ciProvenOf({ loop: side } as never, 'T1', 'b'.repeat(40)), { proven: [], left: [] }, 'another head: nothing is proven, nothing is said');
  const all = renderProvenSection({ proven: p.proven, left: [] }).join('\n');
  assert.match(all, /Every test is proven by CI: no local run, no test stack/);
  assert.deepEqual(renderProvenSection({ proven: [], left: [] }), []);
  assert.ok(renderReviewerTestsSection(['c'], 'a'.repeat(40), renderProvenSection(p)).join('\n').includes('Already proven by the LOOP'));
  assert.ok(!BRIEF_WORDS_FORBIDDEN.test(t));
});

test('P2 the hold: a review order for a head waits only while the loop\'s read of its CI says `wait` — for THAT head', () => {
  const s = { loop: { ciPre: { T1: { head: 'a'.repeat(40), since: 'x', state: 'wait', criteria: {} }, T2: { head: 'a'.repeat(40), since: 'x', state: 'ready', criteria: {} } } } } as never;
  assert.equal(ciPreHeld(s, 'T1', 'a'.repeat(40)), true);
  assert.equal(ciPreHeld(s, 'T1', 'b'.repeat(40)), false, 'a new head is another read');
  assert.equal(ciPreHeld(s, 'T2', 'a'.repeat(40)), false);
  assert.equal(ciPreHeld(s, 'T3', 'a'.repeat(40)), false);
});

test('P1-P2 dummy fleet: CI of the head read BEFORE the review — a green CI = every criterion proven in the brief, ONE record `ci`, 0 local run · a suite that lacks the file = the brief lists what is left · a CI still running = no review order until it is read (the fix head too)', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci-preread'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2', 'T3']);
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'criteria-tests-ci-preread');
  const at = (t: string, kind: string, reason: string | null, n = 0) => ev.filter((e) => e.ticket === t && e.kind === kind && (reason === null || e.reason === reason))[n];
  for (const t of ['T1', 'T2', 'T3']) assert.ok(at(t, 'criteria-ci', 'ci-wait').ts < at(t, 'criteria-ci', 'pre-read').ts && at(t, 'criteria-ci', 'pre-read').ts <= at(t, 'review-brief', null).ts, `${t}: the CI is read BEFORE the reviewer is briefed, and the order waited for it`);
  assert.deepEqual([at('T1', 'criteria-ci', 'pre-read').proven, at('T1', 'criteria-ci', 'pre-read').left], [2, 0]);
  const map1 = at('T1', 'criteria-map', null);
  assert.deepEqual([map1.ci, map1.ran, map1.ranWhy], [2, 0, undefined], 'T1: both criteria proven by CI, NO local run');
  assert.equal(ev.filter((e) => e.kind === 'criteria-ci' && e.ticket === 'T1' && e.reason === 'refused').length, 0, 'the reviewer followed the brief: nothing to refuse');
  const st = readState(stateFile(home, 'criteria-tests-ci-preread'))!;
  const brief = (t: string): string => renderBriefOf(st, t, { kind: 'spawn', head: st.tickets[t].head!, base: null, ciProven: provenLinesOf(readLoopSide(home, 'criteria-tests-ci-preread'), t, st.tickets[t].head!) }).text; // the REAL brief renderer, fed as `fanout review` feeds it
  assert.match(brief('T1'), /Already proven by the LOOP from the JUnit reports of the CI of THIS head/);
  assert.match(brief('T1'), /"source":"ci","job":"junit-test","line":"src\/T1\.test\.ts — 2 testcases passed, 0 failed"/);
  assert.equal(readLoopSide(home, 'criteria-tests-ci-preread').ciPre!.T1.state, 'ready');
  assert.match(brief('T1'), /Every test is proven by CI: no local run, no test stack/);
  assert.match(brief('T2'), /Run locally ONLY the criteria the JUnit reports do not prove: 1 \(a JUnit report was published and the file is not in it → why outside-ci\)/);
  assert.doesNotMatch(brief('T2'), /Already proven by the LOOP/);
  const map2 = at('T2', 'criteria-map', null);
  assert.deepEqual([map2.ci, map2.ran, map2.ranWhy], [0, 1, ['outside-ci=1']], 'T2: the one test CI does not hold is run, with its reason');
  const heads3 = ev.filter((e) => e.ticket === 'T3' && e.kind === 'review-brief');
  const pre3 = ev.filter((e) => e.ticket === 'T3' && e.kind === 'criteria-ci' && e.reason === 'pre-read');
  assert.equal(heads3.length, 2, 'T3: a brief on the first head and one on the fix head');
  assert.ok(pre3[1].ts <= heads3[1].ts && ev.filter((e) => e.ticket === 'T3' && e.reason === 'ci-wait')[1].ts < heads3[1].ts, 'T3: the reviewer is woken on the fix head only once ITS CI is read');
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual([sum.criteriaSources!.loopRead!.preReads, sum.criteriaSources!.loopRead!.preProven, sum.criteriaSources!.loopRead!.preLeft, sum.criteriaSources!.loopRead!.waits, sum.criteriaSources!.loopRead!.waitExpired], [4, 4, 1, 4, 0]);
});

test('R1 (#929) dummy fleet: a CI that publishes NO JUnit report reads `no-report` — the brief says « this CI publishes no readable test results » (never « a filter kept the suite off »), the reviewer runs the test (outside-ci), the audit counts it; a CI that publishes one still proves its criteria', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci-noreport'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  const ev = journal(home, 'criteria-tests-ci-noreport');
  const pre = (t: string) => ev.find((e) => e.kind === 'criteria-ci' && e.ticket === t && e.reason === 'pre-read')!;
  assert.deepEqual(pre('T1').reads, ['1=ci', '2=ci'], 'T1: its CI publishes a report that holds the file');
  assert.deepEqual(pre('T2').reads, ['1=no-report'], 'T2: no report on the run');
  const st = readState(stateFile(home, 'criteria-tests-ci-noreport'))!;
  const brief = (t: string): string => renderBriefOf(st, t, { kind: 'spawn', head: st.tickets[t].head!, base: null, ciProven: provenLinesOf(readLoopSide(home, 'criteria-tests-ci-noreport'), t, st.tickets[t].head!) }).text;
  assert.match(brief('T2'), new RegExp(`1 \\(${NO_REPORT_WORDING} → why outside-ci\\)`));
  assert.doesNotMatch(brief('T2'), /filter kept the suite off/);
  const map2 = ev.find((e) => e.kind === 'criteria-map' && e.ticket === 'T2')!;
  assert.deepEqual([map2.ci, map2.ran, map2.ranWhy], [0, 1, ['outside-ci=1']]);
  assert.ok(!ev.some((e) => e.kind === 'criteria-ci' && String(e.reads).includes('job-skipped')), 'a CI without a report is never said to be skipped');
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.equal(sum.criteriaSources!.loopRead!.noReport, 2, 'T2\'s criterion was read twice: before the review (pre-read) and at the gate');
  assert.match(renderSummary(sum, 'S').join('\n'), new RegExp(`2 criterion read\\(s\\) found no report — ${NO_REPORT_WORDING}`));
});

test('R1 (#929) a CARRIED approval (#930) keeps its `ci` claim that cites the old head\'s artifact: on the new head, whose CI is not read yet, the loop waits for the read — it never judges the artifact name as a missing check (no refusal, no re-read)', async () => {
  const home = tmp();
  const sc = load('approval-carried');
  const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  const ev = journal(home, sc.run!);
  assert.ok(ev.some((e) => e.kind === 'approval-carried' && e.ticket === 'T2'), 'the approval was carried');
  assert.equal(ev.filter((e) => e.kind === 'criteria-ci' && ['refused', 'reread-asked'].includes(String(e.reason))).length, 0);
  assert.equal(ev.filter((e) => e.kind === 'record' && e.ticket === 'T2').length, 1, 'T2 reviewed once');
});

test('R6 (#929) run start: a target branch whose latest CI runs hold NO JUnit artifact → ONE journal event + ONE warning line « this CI publishes no readable test results: criteria will be proven by local runs only », the run still starts and ends; the same line heads the closing report', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci-noreport'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2'], 'the run started and merged');
  const ev = journal(home, 'criteria-tests-ci-noreport');
  const start = ev.filter((e) => e.kind === 'criteria-ci' && e.reason === 'no-report-at-start');
  assert.equal(start.length, 1, 'one event, however many passes');
  assert.ok(start[0].ts <= ev.find((e) => e.kind === 'start')!.ts, 'before the first member starts');
  const warn = r.log.filter((l) => l.includes(NO_REPORT_LINE));
  assert.equal(warn.length, 1, 'one warning line in the run log');
  assert.match(warn[0], /WARNING: this CI publishes no readable test results: criteria will be proven by local runs only/);
  assert.equal(r.result.report.ciNoReport, true, 'T2 read no-report');
  assert.equal(renderReport(r.result.report).split('\n')[0], `WARNING: ${NO_REPORT_LINE}`, 'the line heads the closing report');
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.equal(sum.criteriaSources!.loopRead!.noReportAtStart, 1);
  assert.match(renderSummary(sum, 'S').join('\n'), /at the start the target's CI published no report/);
});

test('R6 (#929) the flag of the closing report is set by the gate\'s read too (no pre-read: `ciWaitMs` 0)', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci-noreport'), options: { ...OPTS, criteriaTests: true, ciWaitMs: 0 } });
  assert.equal(r.result.report.ciNoReport, true);
});

test('R6 (#929) controls: a target CI that publishes a report, an unreadable one, the switch OFF, and a run whose criteria all read a report → no warning, no flag, nothing at the head of the report', async () => {
  for (const [name, fault, on] of [['present', 'present', true], ['unreadable', 'unreadable', true], ['off', 'none', false]] as const) {
    const home = tmp();
    const sc = load('criteria-tests-ci-noreport');
    sc.run = `criteria-tests-ci-noreport-${name}`;
    sc.faults = { ciLog: { T1: 'pass', T2: 'pass' }, targetCiReport: fault };
    const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, ...(on ? { criteriaTests: true } : {}) } });
    assert.equal(r.result.exit, 0, `${name}: ${r.result.reason ?? ''}`);
    assert.equal(journal(home, sc.run!).filter((e) => e.reason === 'no-report-at-start').length, 0, name);
    assert.equal(r.log.filter((l) => l.includes(NO_REPORT_LINE)).length, 0, name);
    assert.equal(r.result.report.ciNoReport, undefined, name);
    assert.doesNotMatch(renderReport(r.result.report), /publishes no readable test results/, name);
  }
});

test('P2 the wait is bounded (`ciWaitMs`, --ci-wait-min): a CI that does not finish does not hold the review for ever — the reviewer is briefed, it runs what the CI does not prove, and the gate waits for the CI before it judges the run', async () => {
  const home = tmp();
  const sc = load('criteria-tests-ci-preread');
  sc.run = 'criteria-tests-ci-preread-slow';
  sc.timing = { ciMs: 30 * 60_000 };
  const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, criteriaTests: true, ciWaitMs: 5 * 60_000 } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  const ev = journal(home, 'criteria-tests-ci-preread-slow');
  const exp = ev.find((e) => e.kind === 'criteria-ci' && e.ticket === 'T1' && e.reason === 'wait-expired')!;
  assert.ok(exp, 'the wait ran out');
  assert.ok(Number(exp.waitedMin) >= 5 && Number(exp.waitedMin) < 8, `after the bound (${exp.waitedMin})`);
  assert.ok(ev.find((e) => e.kind === 'criteria-ci' && e.ticket === 'T1' && e.reason === 'ci-wait')!.ts < exp.ts && exp.ts <= ev.find((e) => e.kind === 'review-brief' && e.ticket === 'T1')!.ts, 'wait, then the bound, then the brief');
  assert.equal(ev.filter((e) => e.kind === 'criteria-ci' && e.ticket === 'T1' && e.reason === 'pre-read').length, 0, 'nothing was read before the bound');
  assert.equal(summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never).criteriaSources!.loopRead!.waitExpired, 4);
});

test('P2 control: `ciWaitMs` 0 (--ci-wait-min 0) and a port that cannot read a PR body leave the review order as it was — no wait, no pre-read', async () => {
  const off = tmp();
  const r = await runDummyLoop({ home: off, scenario: load('criteria-tests-ci-preread'), options: { ...OPTS, criteriaTests: true, ciWaitMs: 0 } });
  const ev = journal(off, 'criteria-tests-ci-preread'); // (the scripted reviewer reads no brief: without the pre-read its `ran` claims meet the gate's refusal — the run need not end green)
  assert.ok(ev.some((e) => e.kind === 'criteria-ci' && e.reason === 'read'), 'the gate still reads');
  assert.equal(ev.filter((e) => e.kind === 'criteria-ci' && ['ci-wait', 'pre-read', 'wait-expired'].includes(String(e.reason))).length, 0);
  assert.doesNotMatch(readState(stateFile(off, 'criteria-tests-ci-preread'))!.tickets.T1.review!.briefs[0].text, /Already proven by the LOOP/);
  const nolog = tmp();
  await runDummyLoop({ home: nolog, scenario: load('criteria-tests-ci-first'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(journal(nolog, 'criteria-tests-ci-first').filter((e) => e.kind === 'criteria-ci' && ['ci-wait', 'pre-read'].includes(String(e.reason))).length, 0);
});

test('P2 `orchestra fanout run --ci-wait-min`: a whole number of minutes (0 = no wait), refused otherwise; the usage says what it does', async () => {
  const { runFanoutRun, RUN_USAGE } = await import('../cli/fanout-run.ts');
  const deps = { env: { ORCHESTRA_HOME: tmp() }, cwd: '/', runner: () => ({ code: 1, stdout: '', stderr: '' }), now: () => '2026-12-02T10:00:00.000Z', readStdin: () => '' };
  const scen = path.join(dir, 'criteria-tests-ci-preread.json');
  const bad = await runFanoutRun(['--ci-wait-min', 'soon', '--scenario', scen], deps);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /--ci-wait-min must be a whole number of minutes/);
  for (const w of ['--ci-wait-min <n>', 'BEFORE its reviewer is briefed', 'already proven']) assert.ok(RUN_USAGE.includes(w), w);
  const home = tmp();
  const ok = await runFanoutRun(['--criteria-tests', '--ci-wait-min', '0', '--scenario', scen], { ...deps, env: { ORCHESTRA_HOME: home, ORCHESTRA_FANOUT_DUMMY: '1' } });
  assert.equal(journal(home, 'criteria-tests-ci-preread').filter((e) => e.kind === 'criteria-ci' && e.reason === 'ci-wait').length, 0, 'the flag\'s 0 is no wait');
  const home2 = tmp();
  const on = await runFanoutRun(['--criteria-tests', '--ci-wait-min', '7', '--scenario', scen], { ...deps, env: { ORCHESTRA_HOME: home2, ORCHESTRA_FANOUT_DUMMY: '1' } });
  assert.equal(on.code, 0, on.stderr);
  assert.ok(journal(home2, 'criteria-tests-ci-preread').some((e) => e.kind === 'criteria-ci' && e.reason === 'ci-wait'), 'with a wait the order waits for the CI');
});

test('P1 the HOST path: `fanout review` gives the spawned reviewer\'s brief what the loop proved (read from the loop\'s sidecar), and the same host call with the switch off or nothing read adds nothing', async () => {
  const home = tmp();
  await runDummyLoop({ home, scenario: load('criteria-tests-ci-preread'), options: { ...OPTS, criteriaTests: true } });
  const run = 'criteria-tests-ci-preread', file = stateFile(home, run);
  const head = readState(file)!.tickets.T1.head!;
  updateState(file, (cur) => ({ ...cur!, tickets: { ...cur!.tickets, T1: { ...cur!.tickets.T1, review: undefined, reviews: [] } } })); // a ticket whose reviewer is yet to be spawned, its head read by the loop
  let task = '';
  const deps = { home, now: () => '2026-12-05T10:00:00.000Z', isWorkspace: () => true, repoPath: () => undefined, spawn: async (i: { task: string }) => { task = i.task; return { ok: true, id: 'rev-1' }; }, post: () => {}, isLoopRun: () => true };
  const r = await dispatchReview({ run, ticket: 'T1', head, callerId: run }, deps as never);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(task, /Already proven by the LOOP from the JUnit reports of the CI of THIS head/);
  assert.match(task, /"source":"ci","job":"junit-test","line":"src\/T1\.test\.ts — 2 testcases passed, 0 failed"/);
  const home2 = tmp();
  await runDummyLoop({ home: home2, scenario: load('criteria-tests-ci-preread'), options: { ...OPTS, criteriaTests: true, ciWaitMs: 0 } });
  const file2 = stateFile(home2, run);
  updateState(file2, (cur) => ({ ...cur!, tickets: { ...cur!.tickets, T1: { ...cur!.tickets.T1, review: undefined, reviews: [] } } }));
  await dispatchReview({ run, ticket: 'T1', head: readState(file2)!.tickets.T1.head!, callerId: run }, { ...deps, home: home2 } as never);
  assert.doesNotMatch(task, /Already proven by the LOOP/, 'nothing read by the loop: nothing proven in the brief');
});

test('R2 (no wait): a reviewer that wrote while the CI still ran and says ci-pending is agreed at once, and the loop counts its read ONCE — when the CI has finished and the read is final', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests-ci-read'), options: { ...OPTS, criteriaTests: true, ciWaitMs: 0 } });
  const ev = journal(home, 'criteria-tests-ci-read');
  assert.ok(r.result.report.merged.includes('T5'));
  const t5 = ev.filter((e) => e.kind === 'criteria-ci' && e.ticket === 'T5').map((e) => `${e.reason}:${String(e.reads)}`);
  assert.deepEqual(t5, ['read:1=absent'], 'one read, final (a pending read is never journaled as a read)');
});
