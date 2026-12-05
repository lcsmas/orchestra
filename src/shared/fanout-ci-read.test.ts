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
import { judgeRead, readClaimsOf, readTestFile, renderReadRefusal, scanTestLog, type CiReadItem, type CiTestLog } from './fanout-loop-ci-read.ts';
import { createLiveForge } from './fanout-loop-live-forge.ts';
import type { CiJobLog } from './fanout-loop-ports.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-794-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const OPTS = { stallMs: 4 * 3_600_000, maxPasses: 3000 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const FILE = 'packages/api-v2/src/modules/parcel/a.spec.ts';
const REF = `${FILE}::shows the state of the parcel`;
const job = (o: Partial<CiJobLog> = {}): CiJobLog => ({ name: 'Tests API V2', jobId: '9001', status: 'green', steps: 6, skippedSteps: 0, results: 40, doneAt: '2026-12-04T10:10:00.000Z', files: {}, ...o });
const hit = (verdict: 'PASS' | 'FAIL' = 'PASS') => ({ [FILE]: { verdict, line: `${verdict} src/modules/parcel/a.spec.ts (8.29 s)` } });

// ── R1 — the loop reads the log ──────────────────────────────────────────────────────────────────────────────────────
test('R1 scan: a jest result line names a file by a whole-segment suffix (the log is relative to the package root); gh prefixes and colours are ignored; FAIL wins; a lookalike file is not it', () => {
  const log = [
    'Tests API V2\tRun tests\t2026-12-04T10:00:00.1Z \x1b[0m\x1b[7m\x1b[1m\x1b[32m PASS \x1b[39m\x1b[22m\x1b[27m\x1b[0m src/modules/parcel/a.spec.ts (8.29 s)',
    'Tests API V2\tRun tests\t2026-12-04T10:00:01.0Z PASS src/modules/parcel/aa.spec.ts',
    'Tests API V2\tRun tests\t2026-12-04T10:00:02.0Z PASS src/other/b.spec.ts',
    'Tests API V2\tRun tests\t2026-12-04T10:00:03.0Z FAIL src/other/b.spec.ts',
    'Tests API V2\tRun tests\t2026-12-04T10:00:04.0Z Tests: 12 passed',
  ].join('\n');
  const r = scanTestLog(log, [FILE, 'packages/api-v2/src/other/b.spec.ts', 'packages/api-v2/src/modules/parcel/zz.spec.ts']);
  assert.equal(r.results, 4, 'four result lines in the log');
  assert.deepEqual(Object.keys(r.files).sort(), [FILE, 'packages/api-v2/src/other/b.spec.ts']);
  assert.equal(r.files[FILE].verdict, 'PASS');
  assert.match(r.files[FILE].line, /^PASS src\/modules\/parcel\/a\.spec\.ts \(8\.29 s\)/);
  assert.equal(r.files['packages/api-v2/src/other/b.spec.ts'].verdict, 'FAIL', 'a FAIL of the file is never hidden by a PASS line');
  assert.equal(scanTestLog('PASS src/modules/parcel/a.spec.ts', ['x/modules/parcel/a.spec.ts']).files['x/modules/parcel/a.spec.ts'], undefined, 'another directory is another file');
  assert.equal(scanTestLog('PASS a.spec.ts', ['packages/x/aa.spec.ts']).files['packages/x/aa.spec.ts'], undefined, 'a file whose name merely ENDS like the log\'s is not it');
});

test('R1 read: a result line wins; else no run / pending / the suite ran without the file / a filter kept the suite off / no job runs a suite at all', () => {
  const read = (jobs: CiJobLog[], runs = 1): CiReadItem => readTestFile(FILE, { runs, jobs });
  assert.deepEqual(read([job({ files: hit() })]), { read: 'ci', job: 'Tests API V2', jobId: '9001', line: 'PASS src/modules/parcel/a.spec.ts (8.29 s)', doneAt: '2026-12-04T10:10:00.000Z' });
  assert.equal(read([job({ files: hit('FAIL'), status: 'red' })]).read, 'ci-red');
  assert.equal(read([job({ files: hit() }), job({ jobId: '2', files: hit('FAIL') })]).read, 'ci-red', 'a FAIL in any job wins');
  assert.equal(read([job({ status: 'pending', results: 0 })]).read, 'pending');
  assert.equal(read([], 0).read, 'no-run');
  assert.equal(read([job()]).read, 'absent', 'a job ran the suite (40 results) and the file is not in it');
  assert.equal(read([job({ results: 0, steps: 1, skippedSteps: 8 })]).read, 'job-skipped', 'the v413 case: « Check paths changes », then 8 skipped steps, green with 0 test');
  assert.equal(read([job({ status: 'skipped', results: 0, steps: 0 })]).read, 'job-skipped');
  assert.equal(read([job({ results: 0, skippedSteps: 0, steps: 3, name: 'Lint' })]).read, 'absent', 'no job runs a suite: the file is outside the CI');
  assert.equal(read([job(), job({ jobId: '3', status: 'skipped', results: 0, steps: 0 })]).read, 'absent', 'one job ran the suite, another was skipped: the suite ran');
  assert.equal(read([job({ status: 'red', files: hit() })]).read, 'ci', 'a PASS line is a fact even when another step of the job went red later');
});

test('R1 parse: a non-verbose jest log says only `PASS <file>` — a `ci` line may name the file instead of the test; a line naming neither is refused', () => {
  const refuse = (m: string): never => { throw new Error(m); };
  const ok = parseCriterionTests({ 1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: 'PASS src/modules/parcel/a.spec.ts (8.29 s)' } }, refuse);
  assert.equal(ok['1'].line, 'PASS src/modules/parcel/a.spec.ts (8.29 s)');
  assert.throws(() => parseCriterionTests({ 1: { test: REF, result: 'green', source: 'ci', job: 'Tests API V2', line: 'PASS src/modules/parcel/other.spec.ts' } }, refuse), /names the test .* or its file/);
});

test('R2 the brief and the role text tell the reviewer the loop reads the log itself and what a local run stands on; they name nothing the writer cannot see', () => {
  const t = renderReviewerTestsSection(['a criterion'], 'a'.repeat(40)).join('\n');
  assert.match(t, /The LOOP reads the CI log of this head itself/);
  assert.match(t, /outside-ci` = a job ran the suite and the file is not in its log, `path-filter` = a filter kept the suite off/);
  assert.match(t, /a head with no CI run at all is re-delivered by the loop before any local run/);
  assert.match(LOOP_REVIEWER_TESTS_RULE, /the loop reads the head's CI log itself and refuses an ¤outside-ci¤ \/ ¤path-filter¤ that log contradicts/);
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
  for (const r of ['absent', 'job-skipped'] as const) assert.equal(judge('ci', r).verdict, 'disagree', r);
  assert.equal(judge('ci', 'pending').verdict, 'hold-pending');
});

test('R2 the re-read names the loop\'s own proof and the exact record to write', () => {
  const claims = [claim('ran:outside-ci')];
  const verdicts = [judge('ran:outside-ci', 'ci')];
  const text = renderReadRefusal({ ticket: 'T1', head: 'a'.repeat(40), verdicts, reads: { [FILE]: item('ci') }, claims }).join('\n');
  assert.match(text, /criterion 1 .* you recorded "source":"ran","why":"outside-ci" — the loop read the log itself: the CI of this head HOLDS it: job « Tests API V2 » \(id 9001\) PASSED it — « PASS a\.spec\.ts »/);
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
  const ci = (t: string) => ev.filter((e) => e.kind === 'criteria-ci' && e.ticket === t).map((e) => e.reason);
  const reads = (t: string) => ev.filter((e) => e.kind === 'criteria-ci' && e.reason === 'read' && e.ticket === t);
  assert.deepEqual(ci('T1'), ['read', 'refused', 'reread-asked', 'read', 'verified'], 'T1: « outside-ci » refused with the log\'s line, the reviewer records ci, the loop\'s read agrees');
  assert.deepEqual(reads('T1')[0].disagree, ['1=ran:outside-ci>ci']);
  assert.deepEqual([reads('T1')[1].loopCi, reads('T1')[1].reviewerRan, reads('T1')[1].reads], [1, 0, ['1=ci:job-1-0-test']], 'the proof is the loop\'s: the job id');
  assert.deepEqual(ci('T2'), ['read'], 'T2: the suite ran and does not hold the file: the local run stands, nothing asked');
  assert.deepEqual([reads('T2')[0].reviewerRan, reads('T2')[0].reads], [1, ['1=absent']]);
  assert.deepEqual(reads('T3')[0].reads, ['1=job-skipped'], 'T3: the filter kept the suite off');
  assert.deepEqual(ci('T4').slice(0, 1), ['no-run'], 'T4: no Actions run for the head: the approval waits');
  const noRun = ev.find((e) => e.kind === 'criteria-ci' && e.ticket === 'T4' && e.reason === 'no-run')!, redeliver = ev.find((e) => e.kind === 'ci-missing' && e.ticket === 'T4' && e.reason === 'redeliver')!, refused4 = ev.find((e) => e.kind === 'criteria-ci' && e.ticket === 'T4' && e.reason === 'refused')!;
  assert.ok(noRun.ts < redeliver.ts && redeliver.ts < refused4.ts, 'the head is re-delivered BEFORE any local run counts; the run it brings holds the file, so « outside-ci » is then refused');
  assert.deepEqual(reads('T5').map((e) => e.reads), [['1=absent']], 'T5: ci-pending agreed while CI ran; counted once, when the read was final');
  assert.deepEqual(ci('T6'), ['read', 'refused', 'reread-asked', 'read'], 'T6: a cited ci the log does not hold is refused; the reviewer\'s local run then stands');
  const ci1 = ev.filter((e) => e.kind === 'criteria-map' && e.ticket === 'T1');
  assert.deepEqual(ci1.map((e) => [e.ci, e.ran]), [[0, 1], [1, 0]], 'the second record of T1 is a ci proof, no local run');
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.criteriaSources!.loopRead, { reviews: 9, loopCi: 2, reviewerRan: 4, disagreements: 3, disagreementsBy: { 'ran:outside-ci>ci': 2, 'ci>absent': 1 }, noRun: 1 });
  assert.match(renderSummary(sum, 'S').join('\n'), /loop CI read  9 review\(s\) read in the CI log by the loop: proved by the loop 2, local runs it agreed with 4, reviewer claims it refused 3 \(ran:outside-ci>ci 2, ci>absent 1\); approvals held for a head with no CI run 1/);
  const st = readLoopState(home, 'criteria-tests-ci-read')!;
  assert.equal(st.loop.ciReads!.T1.reads['src/T1.test.ts'].read, 'ci', 'the loop kept its own read of the file (conclusive reads only)');
  assert.equal(st.loop.ciReads!.T1.reads['src/T1.test.ts'].jobId, 'job-1-0-test');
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
test('R5 live forge: runs of the exact head, jobs with their state, the log read only for a finished job that ran; a head the PR moved off is unknown; a log that cannot be read is an error, never « absent »', async () => {
  const HEAD = 'b'.repeat(40);
  const calls: string[] = [];
  const logs: Record<string, string> = { '501': `Tests API V2\tRun tests\t2026 PASS src/modules/parcel/a.spec.ts (8.29 s)\nTests API V2\tRun tests\t2026 PASS src/x.spec.ts`, '502': 'Lint\tRun\t2026 ok' };
  const gh = async (args: string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'pr' && args[1] === 'view') return { code: 0, stdout: JSON.stringify({ state: 'OPEN', headRefOid: args.includes('--json') && calls.length > 0 ? HEAD : HEAD }), stderr: '' };
    if (args[0] === 'run' && args[1] === 'list') return { code: 0, stdout: JSON.stringify([{ databaseId: 77 }]), stderr: '' };
    if (args[0] === 'run' && args[1] === 'view' && args.includes('--json')) return { code: 0, stdout: JSON.stringify({ jobs: [
      { databaseId: 501, name: 'Tests API V2', status: 'completed', conclusion: 'success', completedAt: '2026-12-04T10:10:00Z', steps: [{ name: 'Set up job', conclusion: 'success' }, { name: 'Run tests', conclusion: 'success' }] },
      { databaseId: 502, name: 'Lint', status: 'completed', conclusion: 'success', completedAt: '2026-12-04T10:02:00Z', steps: [{ name: 'Run lint', conclusion: 'success' }, { name: 'Run b', conclusion: 'skipped' }] },
      { databaseId: 503, name: 'Admin', status: 'completed', conclusion: 'skipped', steps: [] },
      { databaseId: 504, name: 'E2E', status: 'in_progress', steps: [{ name: 'Run e2e', conclusion: 'success' }] },
    ] }), stderr: '' };
    if (args[0] === 'run' && args[1] === 'view' && args.includes('--log')) return { code: 0, stdout: logs[args[args.indexOf('--job') + 1]] ?? '', stderr: '' };
    return { code: 1, stdout: '', stderr: `unexpected ${args.join(' ')}` };
  };
  const forge = createLiveForge({ gh });
  const got = (await forge.ciTestLog!(5, HEAD, [FILE]))!;
  assert.equal(got.runs, 1);
  assert.deepEqual(got.jobs.map((j) => [j.name, j.status, j.steps, j.skippedSteps, j.results, Object.keys(j.files).length]), [['Tests API V2', 'green', 1, 0, 2, 1], ['Lint', 'green', 1, 1, 0, 0], ['Admin', 'skipped', 0, 0, 0, 0], ['E2E', 'pending', 1, 0, 0, 0]]);
  assert.equal(got.jobs[0].jobId, '501');
  assert.match(got.jobs[0].files[FILE].line, /^PASS src\/modules\/parcel\/a\.spec\.ts/);
  assert.deepEqual(calls.filter((c) => c.includes('--log')).map((c) => c.split(' ')[4]), ['501', '502'], 'the log of a skipped job and of a running job is never fetched');
  assert.equal(readTestFile(FILE, got as CiTestLog).read, 'ci');
  assert.equal(await forge.ciTestLog!(5, 'c'.repeat(40), [FILE]), null, 'the PR moved: these runs are another head\'s');
  const broken = createLiveForge({ gh: async (a) => (a.includes('--log') ? { code: 1, stdout: '', stderr: 'log expired' } : gh(a)) });
  await assert.rejects(() => broken.ciTestLog!(5, HEAD, [FILE]), /log expired/);
});
