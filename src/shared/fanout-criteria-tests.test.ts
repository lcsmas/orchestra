// #749 — switch `criteriaTests` (default OFF): an executable test per acceptance criterion, run by the reviewer. One arm per rule (R1 implementer brief, R2 reviewer brief, R3 the record refuses / blocks, R4 the journal, R5 the audit),
// the dummy-fleet scenario `criteria-tests` (no test → blocked, red test → blocked, full green mapping → approved), and the controls: the switch OFF changes no brief, no verb, no audit line (the audit golden is fanout-audit.test.ts E).
// Mutants of every rule: scripts/fanout-criteria-tests-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDummy, parseScenario, runDummyLoop, dummyTestName, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { applyTicketPatch, criteriaTestsOn, newState, setPlan, switchesLine, switchesOf, DEFAULT_SWITCHES, V378_DEFAULT_SWITCHES, SWITCH_VALUES, type FanoutState } from './fanout-state.ts';
import { parseRecordJson, recordReview } from './fanout-record.ts';
import { BRIEF_WORDS_FORBIDDEN, LOOP_IMPLEMENTER_TESTS_RULE, LOOP_REVIEWER_TESTS_RULE, parseCriterionTests, parseTestRef, renderImplementerTestsSection, renderReviewerTestsSection } from './fanout-criteria-tests.ts';
import { IMPLEMENTER_RULES, renderImplementerBrief } from './fanout-implementer-brief.ts';
import { renderReviewerBrief } from './fanout-review-brief.ts';
import { briefInputOf } from './fanout-review.ts';
import { renderSwitchesLine } from './fanout-brief-common.ts';
import { runFanoutRun, RUN_USAGE } from '../cli/fanout-run.ts';
import { renderLoopImplementerRole, renderLoopReviewerRole } from './fanout-loop-roles.ts';
import { FANOUT_IMPLEMENTER_SKILL_PATH } from './fanout-implementer-skill.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-ctests-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const OPTS = { stallMs: 30 * 60_000, maxPasses: 1500 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;

const NOW = '2026-12-01T10:00:00.000Z';
const A = 'a'.repeat(40);
const SPEC = 'List the carriers.\n\n## Acceptance criteria\n- [ ] The list shows every carrier of the account.\n- [ ] A carrier removed after delivery is not listed.\n';
/** A run `r1`, T1 nominated at A with a reviewer `rev1` and a ticket text of two numbered criteria; `on` = criteriaTests=on. */
function seed(on: boolean, spec: string | null = SPEC): FanoutState {
  let s = newState('r1', { now: NOW, switches: { seatRecords: 'on', ...(on ? { criteriaTests: 'on' } : {}) } as never });
  s = setPlan(s, ['T1'], 'declare', NOW);
  s = applyTicketPatch(s, 'T1', { dependsOn: [], status: 'nominated', branch: 't1', head: A, implementer: 'impl1' }, NOW);
  return { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, spec: 'spec.md', specText: spec, review: { reviewer: { id: 'rev1', name: 'review-T1', at: NOW }, head: A, base: null, briefs: [{ n: 1, kind: 'spawn', head: A, base: null, hash: '0'.repeat(64), text: 'brief', reviewer: 'rev1', at: NOW }] } } } };
}
const GREEN = { '1': { test: 'src/carriers.test.ts::lists every carrier', result: 'green', source: 'ran', why: 'outside-ci' }, '2': { test: 'src/carriers.test.ts::a removed carrier is not listed', result: 'green', source: 'ran', why: 'outside-ci' } } as const; // #773: a local run says why CI did not prove it
const FILE = 'it(\'lists every carrier\')\nit(\'a removed carrier is not listed\')\n';
const rec = (s: FanoutState, verdict: 'approve' | 'changes-requested', json: Record<string, unknown>, textOnHead?: (p: string) => string | null): FanoutState =>
  recordReview(s, 'T1', { head: A, verdict, input: parseRecordJson(JSON.stringify({ criteria: { '1': 'met', '2': 'met' }, ...json })), callerId: 'rev1', callerVouched: true, tree: null, now: NOW, ...(textOnHead ? { textOnHead } : {}) });
const throwsName = (fn: () => unknown, name: string): Error => { try { fn(); } catch (e) { assert.ok((e as Error).message.trimStart().startsWith(`[${name}]`), `[${name}] expected, got: ${(e as Error).message}`); return e as Error; } return assert.fail(`no refusal [${name}]`); };
const onHead = (p: string): string | null => (p === 'src/carriers.test.ts' ? FILE : null);

// ── R3 — the record ────────────────────────────────────────────────────────────────────────────────────────────────
test('R3 full mapping, every test green on the head → the approve is recorded with the mapping and the run result per head', () => {
  const next = rec(seed(true), 'approve', { tests: GREEN }, onHead);
  const rv = next.tickets.T1.reviews!.at(-1)!;
  assert.equal(rv.verdict, 'approve');
  assert.deepEqual(rv.tests, GREEN);
  assert.equal(rv.head, A);
  assert.deepEqual(Object.keys(next.tickets.T1.findings), []);
});

test('R3 a criterion with NO test → a BLOCKING finding made by code, and the approve is refused', () => {
  const s = seed(true);
  const tests = { ...GREEN, '2': { test: null } };
  const e = throwsName(() => rec(s, 'approve', { tests }, onHead), 'approve-open-finding');
  assert.match(e.message, /criterion-2-no-test BLOCKING/);
  const next = rec(s, 'changes-requested', { tests }, onHead);
  const f = next.tickets.T1.findings['criterion-2-no-test'];
  assert.equal(f.severity, 'BLOCKING');
  assert.equal(f.action, 'fix');
  assert.deepEqual(next.tickets.T1.reviews!.at(-1)!.tests!['2'], { test: null });
});

test('R3 a RED test → a BLOCKING finding made by code, and the approve is refused', () => {
  const s = seed(true);
  const tests = { ...GREEN, '1': { ...GREEN['1'], result: 'red' } };
  const e = throwsName(() => rec(s, 'approve', { tests }, onHead), 'approve-open-finding');
  assert.match(e.message, /criterion-1-test-red BLOCKING/);
  const next = rec(s, 'changes-requested', { tests }, onHead);
  assert.equal(next.tickets.T1.findings['criterion-1-test-red'].severity, 'BLOCKING');
  assert.equal(next.tickets.T1.findings['criterion-2-no-test'], undefined, 'only the red one');
});

test('R3 an approve with no answer for a criterion\'s test is refused; a changes-requested may be partial', () => {
  const s = seed(true);
  throwsName(() => rec(s, 'approve', { tests: { '1': GREEN['1'] } }, onHead), 'criteria-tests-missing');
  throwsName(() => rec(s, 'approve', {}, onHead), 'criteria-tests-missing');
  const next = rec(s, 'changes-requested', { tests: { '1': { test: null } }, findings: { F1: { severity: 'MAJOR', evidence: 'argued', action: 'fix', text: 'x' } } }, onHead);
  assert.equal(next.tickets.T1.reviews!.at(-1)!.verdict, 'changes-requested');
});

test('R3 a named test must be ON the head the reviewer ran it on: the file, and a test of that name in it', () => {
  const s = seed(true);
  throwsName(() => rec(s, 'approve', { tests: GREEN }, () => null), 'criteria-tests-absent');
  throwsName(() => rec(s, 'approve', { tests: GREEN }, () => 'it(\'something else\')'), 'criteria-tests-absent');
  assert.equal(rec(s, 'approve', { tests: GREEN }, undefined).tickets.T1.reviews!.at(-1)!.verdict, 'approve', 'no way to read the head here (no reader): the shape is all that is checked');
});

test('R3 shape: tests name only the numbered criteria of the ticket; a finding of the reviewer may not take the id code makes', () => {
  const s = seed(true);
  throwsName(() => rec(s, 'approve', { tests: { ...GREEN, '3': GREEN['1'] } }, onHead), 'criteria-tests-unknown');
  throwsName(() => rec(s, 'changes-requested', { tests: { ...GREEN, '2': { test: null } }, findings: { 'criterion-2-no-test': { severity: 'MINOR', evidence: 'argued', action: 'later', text: 'mine' } } }, onHead), 'criteria-finding-clash');
  throwsName(() => rec(seed(true, 'No criteria here.'), 'approve', { tests: { '1': GREEN['1'] }, criteria: undefined }, onHead), 'criteria-tests-unknown');
});

test('R3 --json shape: a test is `<path>::<name>`; a criterion with no test carries no result; a result is green|red', () => {
  assert.deepEqual(parseTestRef('src/a.test.ts::does the flow'), { path: 'src/a.test.ts', name: 'does the flow' });
  for (const bad of ['no-separator', '::name', 'a b.ts::n', '/abs.ts::n', '../up.ts::n', 'a.ts::']) assert.equal(parseTestRef(bad), null, bad);
  const refuse = (m: string): never => { throw new Error(m); };
  assert.deepEqual(parseCriterionTests({ '1': { test: null }, '2': { test: 'a.ts::t', result: 'red', source: 'ran', why: 'path-filter' } }, refuse), { '1': { test: null }, '2': { test: 'a.ts::t', result: 'red', source: 'ran', why: 'path-filter' } });
  for (const bad of [[], 'x', { x: { test: null } }, { '1': { test: null, result: 'green' } }, { '1': { test: 'a.ts::t' } }, { '1': { test: 'a.ts::t', result: 'maybe' } }, { '1': { test: 'nope', result: 'green' } }, { '1': { test: 'a.ts::t', result: 'green', why: 1 } }]) {
    assert.throws(() => parseCriterionTests(bad, refuse), /./, JSON.stringify(bad));
  }
});

test('OFF control: `tests` is refused when the run has the switch off, and a verdict without it is exactly what it was', () => {
  const s = seed(false);
  assert.equal(criteriaTestsOn(s), false);
  throwsName(() => rec(s, 'approve', { tests: GREEN }, onHead), 'criteria-tests-off');
  const ok = rec(s, 'approve', {}, onHead);
  assert.equal(ok.tickets.T1.reviews!.at(-1)!.verdict, 'approve');
  assert.equal('tests' in ok.tickets.T1.reviews!.at(-1)!, false, 'no `tests` key on an OFF review');
  assert.deepEqual(Object.keys(ok.tickets.T1.findings), []);
});

test('the switch is OFF by default in both profiles and takes only on|off', () => {
  assert.equal(DEFAULT_SWITCHES.criteriaTests, 'off');
  assert.equal(V378_DEFAULT_SWITCHES.criteriaTests, 'off');
  assert.equal(switchesOf(newState('x', { now: NOW })).criteriaTests, 'off');
  assert.deepEqual([...SWITCH_VALUES.criteriaTests], ['on', 'off']);
});

// ── R1 / R2 — the briefs ──────────────────────────────────────────────────────────────────────────────────────────
const specState = (on: boolean): FanoutState => seed(on);
const implBrief = (s: FanoutState): string => renderImplementerBrief({ state: s, ticket: 'T1', loop: true });
const revBrief = (s: FanoutState): string => renderReviewerBrief(briefInputOf(s, 'T1', { kind: 'spawn', head: A, base: null, loop: true }));

test('R1 the implementer\'s brief asks ONE executable test per numbered criterion, through the real flow, and the report names each test with its criterion', () => {
  const b = implBrief(specState(true));
  assert.match(b, /## One test per acceptance criterion/);
  assert.match(b, /ONE executable test that drives the real flow/);
  assert.match(b, /entry point the ticket names/);
  assert.match(b, /no hand-built stand-in/i);
  assert.match(b, /\n1\. The list shows every carrier of the account\.\n2\. A carrier removed after delivery is not listed\.\n/);
  assert.match(b, /`## Criteria tests`/);
  assert.match(b, /`<n>\. <path of the test file>::<test name> — <the criterion>`/);
  assert.match(b, /criteriaTests=on/, 'the switches line says it');
});

test('R1 a ticket with no numbered criterion gets no section (nothing to map)', () => {
  assert.ok(!implBrief(seed(true, 'Just do it.')).includes('One test per acceptance criterion'));
  assert.deepEqual(renderImplementerTestsSection([]), []);
  assert.deepEqual(renderReviewerTestsSection([], A), []);
});

test('R2 the reviewer\'s brief asks it to run each test on THE head it reads, check the mapping, and record `tests`; no test / red = BLOCKING, no approve', () => {
  const b = revBrief(specState(true));
  assert.match(b, /## Tests of the acceptance criteria/);
  assert.ok(b.includes(`On THIS head (${A.slice(0, 12)})`));
  assert.match(b, /RUN each test/);
  assert.match(b, /\{"test":null\}/);
  assert.match(b, /BLOCKING finding made by the record: you cannot approve/);
  assert.match(b, /"tests":\{"1":\{"test":"<path>::<name>","result":"green\|red"\},"2":/);
  assert.match(b, /"tests":\{"1":\{"test":"<path>::<name>","result":"green\|red"\},…\}/, 'the record\'s JSON shape names it');
  assert.match(b, /criteriaTests=on: every numbered acceptance criterion has an executable test/);
});

test('R1+R2 the loop\'s role texts carry the rule under the switch only', () => {
  const impl = renderLoopImplementerRole({ criteriaTests: 'on' }), rev = renderLoopReviewerRole({ criteriaTests: 'on' });
  assert.ok(impl.includes(LOOP_IMPLEMENTER_TESTS_RULE.replaceAll('¤', '`')));
  assert.ok(rev.includes(LOOP_REVIEWER_TESTS_RULE.replaceAll('¤', '`')));
  assert.ok(!renderLoopImplementerRole({}).includes('executable test'));
  assert.ok(!renderLoopReviewerRole({ criteriaTests: 'off' }).includes('Tests of the criteria'));
});

test('OFF control: with the switch off every brief and role text is byte-identical to the one the run had before the switch existed', () => {
  const off = specState(false);
  // the brief of an OFF run = the brief of the same run with the feature's lines removed (there are none): no section, no switch word, the same switches line as before
  assert.equal(renderSwitchesLine(off), 'Switches of this run: earlyGate=on · acceptance=off · minorPolicy=legacy · verifier=on · preNominationChecks=off · seatRecords=on.');
  assert.ok(!switchesLine(off).includes('criteriaTests'));
  for (const b of [implBrief(off), revBrief(off)]) assert.ok(!/criteriaTests|One test per acceptance|Tests of the acceptance|"tests"|Criteria tests/.test(b), 'no trace of the feature in an OFF brief');
  const on = specState(true);
  // …and the ON brief differs from the OFF one by the feature\'s lines ONLY
  const strip = (b: string): string => b.replace(/\n\n## One test per acceptance criterion[\s\S]*?\nReport: [^\n]*/, '');
  assert.equal(strip(implBrief(on)).replace('criteriaTests=on · ', ''), implBrief(off));
  const renderDefault = (f: (sw: object) => string): string => f({});
  assert.equal(renderDefault(renderLoopImplementerRole), renderLoopImplementerRole({ criteriaTests: 'off' }));
  assert.equal(renderDefault(renderLoopReviewerRole), renderLoopReviewerRole({ criteriaTests: 'off' }));
  assert.ok(renderLoopImplementerRole({ criteriaTests: 'on' }) !== renderLoopImplementerRole({}), 'ON differs');
  assert.ok(IMPLEMENTER_RULES.includes(FANOUT_IMPLEMENTER_SKILL_PATH));
});

test('R1/R2 nothing in a brief or a role text names or hints at a test suite the writer cannot see', () => {
  const on = specState(true), off = specState(false);
  const added = (a: string, b: string): string => { const base = new Set(b.split('\n')); return a.split('\n').filter((l) => !base.has(l)).join('\n'); };
  const texts = [
    added(implBrief(on), implBrief(off)), added(revBrief(on), revBrief(off)),
    added(renderLoopImplementerRole({ criteriaTests: 'on' }), renderLoopImplementerRole({})), added(renderLoopReviewerRole({ criteriaTests: 'on' }), renderLoopReviewerRole({})),
    LOOP_IMPLEMENTER_TESTS_RULE, LOOP_REVIEWER_TESTS_RULE, ...renderImplementerTestsSection(['x']), ...renderReviewerTestsSection(['x'], A),
  ];
  for (const t of texts) { assert.ok(t.trim().length > 0, 'a text to scan'); assert.ok(!BRIEF_WORDS_FORBIDDEN.test(t), `forbidden wording in: ${t.slice(0, 200)}`); }
  for (const w of ['hidden test', 'private suite', 'secret tests', 'the grader', 'held-out set', 'unseen tests']) assert.ok(BRIEF_WORDS_FORBIDDEN.test(w), `the scan itself catches « ${w} »`);
});

// ── R4 / R5 + the dummy-fleet scenario ─────────────────────────────────────────────────────────────────────────────
test('dummy scenario: no test → blocked, red test → blocked, a full green mapping → approved; the journal types the mapping and the run, the audit counts them', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('criteria-tests'), options: { ...OPTS, criteriaTests: true } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2', 'T3']);
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'criteria-tests');
  const recs = (t: string) => ev.filter((e) => e.kind === 'record' && e.ticket === t).map((e) => e.verdict);
  assert.deepEqual(recs('T1'), ['changes-requested', 'approve'], 'the criterion with no test blocked once');
  assert.deepEqual(recs('T2'), ['changes-requested', 'approve'], 'the red test blocked once');
  assert.deepEqual(recs('T3'), ['approve'], 'a full green mapping is approved at once');
  assert.ok(ev.find((e) => e.kind === 'record' && e.ticket === 'T1')!.findings!.toString().includes('criterion-2-no-test:BLOCKING:fix'));
  assert.ok(ev.find((e) => e.kind === 'record' && e.ticket === 'T2')!.findings!.toString().includes('criterion-1-test-red:BLOCKING:fix'));
  // R4 — typed events: one map + one run per review
  const maps = ev.filter((e) => e.kind === 'criteria-map'), runs = ev.filter((e) => e.kind === 'criteria-run');
  assert.equal(maps.length, 5);
  assert.equal(runs.length, 5);
  const m1 = maps.find((e) => e.ticket === 'T1' && e.review === 1)!;
  assert.deepEqual([m1.verdict, m1.criteriaCount, m1.withTest, m1.none], ['changes-requested', 2, 1, 1]);
  assert.deepEqual(m1.tests, [`1=src/T1.test.ts::${dummyTestName('T1', 1)}`, '2=none']);
  assert.deepEqual(runs.find((e) => e.ticket === 'T1' && e.review === 1)!.runs, ['1=green']);
  assert.deepEqual(runs.find((e) => e.ticket === 'T2' && e.review === 1)!.runs, ['1=red', '2=green']);
  const m3 = maps.find((e) => e.ticket === 'T3')!;
  assert.deepEqual([m3.verdict, m3.criteriaCount, m3.withTest, m3.none, m3.head === ev.find((e) => e.kind === 'record' && e.ticket === 'T3')!.head], ['approve', 1, 1, 0, true], 'per head');
  // the state keeps it too
  // R5 — the audit
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'criteria-tests' } as never);
  assert.deepEqual(sum.criteriaTests, { reviews: 5, criteria: 9, withTest: 8, green: 7, red: 1, approvalsMissingTest: 0 });
  const text = renderSummary(sum, 'RUN SUMMARY').join('\n');
  assert.match(text, /criteria tests 8\/9 criteria with a test over 5 review\(s\); runs green 7, red 1; approvals with a missing test 0 \(must be 0\)/);
});

test('R5 the audit counts an approval recorded with a criterion lacking its test (a break of the rule: 0 expected)', () => {
  const mk = (kind: string, extra: object): LoopEvent => ({ kind, ts: '2026-12-01T10:00:00.000Z', pass: 1, step: 's', ticket: 'T1', head: 'a'.repeat(12), reason: 'x', ...extra }) as unknown as LoopEvent;
  const sum = summarize({ events: [mk('criteria-map', { verdict: 'approve', criteriaCount: 2, withTest: 1, none: 1, review: 1 }), mk('criteria-run', { green: 1, red: 0, review: 1 })], tickets: [], bad: 0, run: 'x' } as never);
  assert.equal(sum.criteriaTests!.approvalsMissingTest, 1);
  assert.equal(sum.criteriaTests!.withTest, 1);
});

test('OFF control: the same run with the switch off journals no criteria event, records no `tests`, and its audit has no criteria line and no criteriaTests key', async () => {
  const home = tmp();
  const base = load('criteria-tests');
  const strip = (steps?: Array<Record<string, unknown>>) => steps?.map(({ tests: _t, ...s }) => s);
  const sc = { ...base, run: 'criteria-tests-off', agents: Object.fromEntries(Object.entries(base.agents ?? {}).map(([k, a]) => [k, { ...a, reviewer: strip(a.reviewer as never) }])) } as Scenario;
  const r = await runDummyLoop({ home, scenario: sc, options: OPTS });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''}`);
  const ev = journal(home, 'criteria-tests-off');
  assert.equal(ev.filter((e) => e.kind === 'criteria-map' || e.kind === 'criteria-run').length, 0);
  assert.ok(ev.filter((e) => e.kind === 'record').length >= 3);
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.equal('criteriaTests' in sum, false);
  assert.ok(!renderSummary(sum, 'RUN SUMMARY').join('\n').includes('criteria tests'));
  const st = JSON.parse(fs.readFileSync(path.join(home, 'fanout', 'criteria-tests-off', 'state.json'), 'utf8')) as { switches?: Record<string, string>; tickets: Record<string, { reviews?: Array<Record<string, unknown>> }> };
  assert.equal(st.switches?.criteriaTests, undefined, 'the run\'s stored switches are what they were');
  for (const t of Object.values(st.tickets)) for (const rv of t.reviews ?? []) assert.equal('tests' in rv, false);
});

test('the loop starts the run with the switch ON only when asked (`--criteria-tests`); the stored switches of a default run are unchanged', async () => {
  const on = tmp(), off = tmp();
  await runDummyLoop({ home: on, scenario: load('criteria-tests'), options: { ...OPTS, criteriaTests: true } });
  await runDummyLoop({ home: off, scenario: load('criteria-tests'), options: OPTS });
  const sw = (h: string): Record<string, string> => (JSON.parse(fs.readFileSync(path.join(h, 'fanout', 'criteria-tests', 'state.json'), 'utf8')) as { switches: Record<string, string> }).switches;
  assert.deepEqual(sw(on), { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off', criteriaTests: 'on' });
  assert.deepEqual(sw(off), { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' });
  void buildDummy;
});

test('`orchestra fanout run --criteria-tests` starts the run with the switch ON; without it the run is as it was; the usage names it', async () => {
  const sc = path.join(dir, 'criteria-tests.json');
  const go = async (flag: string[], run: string): Promise<{ code: number; sw: Record<string, string> | undefined }> => {
    const home = tmp();
    const r = await runFanoutRun(['--scenario', sc, '--run', run, ...flag], { env: { ORCHESTRA_HOME: home, ORCHESTRA_FANOUT_DUMMY: '1' }, cwd: '/', runner: () => ({ code: 1, stdout: '', stderr: '' }), now: () => '2026-12-01T10:00:00.000Z', readStdin: () => '' });
    return { code: r.code, sw: (JSON.parse(fs.readFileSync(path.join(home, 'fanout', run, 'state.json'), 'utf8')) as { switches?: Record<string, string> }).switches };
  };
  const on = await go(['--criteria-tests'], 'ct-flag-on'), off = await go([], 'ct-flag-off');
  assert.equal(on.code, 0);
  assert.equal(on.sw?.criteriaTests, 'on');
  assert.equal(off.sw?.criteriaTests, undefined);
  assert.ok(RUN_USAGE.includes('--criteria-tests'));
});
