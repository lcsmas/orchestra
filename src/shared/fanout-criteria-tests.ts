// #749 (switch `criteriaTests`, default off) — an executable test per acceptance criterion, run by the reviewer. Pure.
// Rules: R1 the implementer's brief asks one test per numbered criterion (brief section + loop role text) · R2 the reviewer's brief asks it to run them on the head it reads and to record the mapping ·
// R3 `fanout record`: a criterion with no test, or a red test, is a BLOCKING finding code makes (so an approve is refused), a named test must exist on the reviewed head · R4 the journal types the mapping and the run ·
// R5 `fanout audit` counts them · #773 R7 CI is the FIRST source: a local run (`ran`) names why CI could not prove the test (`why`: path-filter | ci-pending | outside-ci), a record without it is refused, the audit counts the reasons · #753 R6 a test is proven by `ran` (the reviewer ran it on the head) or `ci` (a named test passed in a CI job of that same head, cited; the loop checks the job through the forge), else `not-runnable` = a BLOCKING finding. Off = nothing here is read, printed or written: every brief, verb and output is as before. The wording asks for tests; it names nothing else (pinned: BRIEF_WORDS_FORBIDDEN).
import { RAN_WHY, type CriterionTest, type RanWhy } from './fanout-state.ts';

/** #773 — how long the reviewer waits for the head's CI before it may run a test itself (`why:"ci-pending"`). */
export const CI_FIRST_WAIT_MIN = 15;

/** `<path>::<test name>` — the only form a test is named in (the path is where the reviewer runs it from, the name is what it looks for in that file). */
export function parseTestRef(ref: string): { path: string; name: string } | null {
  const i = ref.indexOf('::');
  if (i < 1) return null;
  const path = ref.slice(0, i).trim(), name = ref.slice(i + 2).trim();
  if (!path || !name || /\s/.test(path) || path.startsWith('/') || path.split('/').includes('..')) return null;
  return { path, name };
}

/** The `tests` of a verdict's --json: `{"<n>":{"test":"<path>::<name>","result":"green|red"}}` or `{"<n>":{"test":null}}` (the ticket brought none). Shape only; `refuse` throws the record's refusal. */
export function parseCriterionTests(raw: unknown, refuse: (msg: string) => never): Record<string, CriterionTest> {
  const shape = '"tests" must be {"<n>":{"test":"<path>::<name>","result":"green|red"}} — or {"<n>":{"test":null}} for a criterion with no test — one entry per numbered acceptance criterion of the brief';
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return refuse(shape);
  const out: Record<string, CriterionTest> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[1-9][0-9]{0,3}$/.test(k) || typeof v !== 'object' || v === null || Array.isArray(v)) return refuse(`"tests" entry ${JSON.stringify(k)}: ${shape}`);
    const e = v as Record<string, unknown>;
    for (const f of Object.keys(e)) if (f !== 'test' && f !== 'result' && f !== 'source' && f !== 'job' && f !== 'line' && f !== 'why') return refuse(`"tests" entry ${k}: unknown field "${f}" (test, result, source, job, line, why)`);
    if (e.test === null) {
      if (e.result !== undefined) return refuse(`"tests" entry ${k}: a criterion with no test has no result — drop "result"`);
      if (e.source !== undefined) return refuse(`"tests" entry ${k}: a criterion with no test has no source — drop "source"`);
      if (e.why !== undefined) return refuse(`"tests" entry ${k}: a criterion with no test has no "why" — drop it`);
      out[k] = { test: null };
      continue;
    }
    if (typeof e.test !== 'string' || e.test.length > 300 || /[\x00-\x1f\x7f]/.test(e.test) || !parseTestRef(e.test)) return refuse(`"tests" entry ${k}: "test" is "<path of the test file>::<test name>" (a repo-relative path, no spaces) or null — got ${JSON.stringify(e.test)}`);
    if (e.source === 'not-runnable') { // #753: neither run by the reviewer nor by a CI job of the head — a finding, never a silent approval
      if (e.result !== undefined || e.job !== undefined || e.line !== undefined || e.why !== undefined) return refuse(`"tests" entry ${k}: a test that could not be run has no "result", "job", "line" or "why" — {"test":"<path>::<name>","source":"not-runnable"}`);
      out[k] = { test: e.test, source: 'not-runnable' };
      continue;
    }
    if (e.result !== 'green' && e.result !== 'red') return refuse(`"tests" entry ${k}: "result" is what YOUR run of that test on this head said — "green" or "red" (got ${JSON.stringify(e.result)}) — or a CI job of this head ran it ("source":"ci"), or it could not be run ("source":"not-runnable")`);
    if (e.source !== undefined && e.source !== 'ran' && e.source !== 'ci') return refuse(`"tests" entry ${k}: "source" is ran | ci | not-runnable (got ${JSON.stringify(e.source)})`);
    if (e.source === 'ci') { // #753: the CI job of THIS head that ran it, and the test's line in that job — the loop checks the job on the head through the forge
      const { path: file, name } = parseTestRef(e.test)!;
      if (typeof e.job !== 'string' || !e.job.trim() || e.job.length > 120 || /[\x00-\x1f\x7f]/.test(e.job)) return refuse(`"tests" entry ${k}: a test proven by CI names the job of the head's CI that ran it: "job":"<check name>"`);
      if (typeof e.line !== 'string' || !e.line.trim() || e.line.length > 300 || /[\x00-\x1f\x7f]/.test(e.line) || !(e.line.includes(name) || e.line.includes(file.split('/').pop()!))) return refuse(`"tests" entry ${k}: a test proven by CI cites its line in that job's log, and the line names the test (« ${name} ») or its file (« ${file.split('/').pop()} », a non-verbose jest log says only « PASS <file> »): "line":"<the line>"`);
      if (e.why !== undefined) return refuse(`"tests" entry ${k}: "why" belongs to a test YOU ran (source "ran") — a test proven by CI has none`);
      out[k] = { test: e.test, result: e.result, source: 'ci', job: e.job.trim(), line: e.line.trim() };
      continue;
    }
    if (e.job !== undefined || e.line !== undefined) return refuse(`"tests" entry ${k}: "job" and "line" belong to "source":"ci"`);
    if (!(RAN_WHY as readonly unknown[]).includes(e.why)) return refuse(`"tests" entry ${k}: CI is the first proof — a test you ran yourself says why the CI of this head did not prove it: "why":"${RAN_WHY.join('|')}" (path-filter = a path filter kept its job off this head · ci-pending = CI not finished after ${CI_FIRST_WAIT_MIN} min · outside-ci = the test is outside the CI suites); otherwise cite the CI job ("source":"ci")`);
    out[k] = { test: e.test, result: e.result, source: 'ran', why: e.why as RanWhy };
  }
  return out;
}

/** The finding id code makes for a criterion with no test / a red test (never typed by the reviewer: a clash is refused, like `criterion-<n>`). */
export const noTestFindingId = (k: string): string => `criterion-${k}-no-test`;
export const redTestFindingId = (k: string): string => `criterion-${k}-test-red`;
export const notRunnableFindingId = (k: string): string => `criterion-${k}-test-not-runnable`; // #753

/** The BLOCKING findings the tests of a verdict make, keyed by id (record adds them to the reviewer's own). */
export function testFindings(tests: Record<string, CriterionTest>, criteria: string[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, t] of Object.entries(tests)) {
    const c = criteria[Number(k) - 1] ?? '';
    if (t.test === null) out[noTestFindingId(k)] = { severity: 'BLOCKING', evidence: 'argued', action: 'fix', text: `acceptance criterion ${k} has no test: ${c} — the ticket brings one executable test per criterion, driving the real flow through the entry points the ticket names` };
    else if (t.source === 'not-runnable') out[notRunnableFindingId(k)] = { severity: 'BLOCKING', evidence: 'argued', action: 'fix', text: `the test of acceptance criterion ${k} (${t.test}) was NOT RUN on this head — not by the reviewer, not by a CI job of this head: ${c} — make it runnable where it is reviewed, or have the head's CI run it` };
    else if (t.result === 'red') out[redTestFindingId(k)] = { severity: 'BLOCKING', evidence: 'measured', action: 'fix', text: `the test of acceptance criterion ${k} (${t.test}) is RED on this head${t.source === 'ci' ? ` (in CI job ${t.job})` : ''}: ${c}` };
  }
  return out;
}

/** Why a test the reviewer names is not on the head it read (null = it is, or the head's files cannot be read here): the file must exist there and mention the test's name. */
export function testAbsentGap(ref: string, textOnHead: ((path: string) => string | null) | undefined): string | null {
  const r = parseTestRef(ref);
  if (!r || !textOnHead) return null;
  const text = textOnHead(r.path);
  if (text === null) return `${r.path} does not exist on the head you read`;
  return text.includes(r.name) ? null : `${r.path} on the head you read has no test named « ${r.name} »`;
}

/** #773 — the reasons of the local runs of one verdict: `why` → count; a run recorded without one (a state of before #773) is `unstated`. Only the reasons that occur. */
function ranWhyCounts(e: CriterionTest[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of e) if (t.test !== null && t.source !== 'ci' && t.source !== 'not-runnable') out[t.why ?? 'unstated'] = (out[t.why ?? 'unstated'] ?? 0) + 1;
  return out;
}

/** What the journal and the audit count of one verdict's `tests`: criteria asked, with a test, green, red, none. */
export function testsCounts(tests: Record<string, CriterionTest> | undefined, criteriaCount: number): { criteria: number; withTest: number; green: number; red: number; none: number; ran: number; ci: number; notRunnable: number; ranWhy: Record<string, number> } {
  const e = Object.values(tests ?? {});
  const withTest = e.filter((t) => t.test !== null).length;
  const notRunnable = e.filter((t) => t.source === 'not-runnable').length, ci = e.filter((t) => t.source === 'ci').length;
  return { criteria: criteriaCount, withTest, green: e.filter((t) => t.result === 'green').length, red: e.filter((t) => t.result === 'red').length, none: Math.max(0, criteriaCount - withTest), ran: withTest - ci - notRunnable, ci, notRunnable, ranWhy: ranWhyCounts(e) }; // #753: ran + ci + notRunnable = withTest
}

// ── the wording (R1, R2) ───────────────────────────────────────────────────────────────────────────────────────────
/** R1 — the implementer's brief section; `criteria` = the numbered criteria of the ticket text (`criteriaLines`). Empty = the ticket has none: nothing is printed. */
export function renderImplementerTestsSection(criteria: string[]): string[] {
  if (!criteria.length) return [];
  return [
    '## One test per acceptance criterion (this run asks for them)',
    'For EACH numbered criterion below, write ONE executable test that drives the real flow the criterion describes: start from the entry point the ticket names (the route, the job, the command, the screen), run the product\'s own modules wired as the product wires them, and assert what the criterion promises at the END of the flow. No hand-built stand-in for the code under test, no fixture that skips a step of the flow. A criterion about a state AFTER an event (a device after its delivery, a digest after a send) starts the flow at the event.',
    ...criteria.map((c, k) => `${k + 1}. ${c}`),
    'Report: a section `## Criteria tests` in the PR body, one line per criterion — `<n>. <path of the test file>::<test name> — <the criterion>`. A criterion you could not cover is listed with the reason; it is never left out. Run the tests on your candidate head before you nominate: they must be green.',
  ];
}

/** R2 + #773 R1 — the reviewer's brief section: CI of the head first, a local run only where CI did not prove the test, and why. */
export function renderReviewerTestsSection(criteria: string[], head: string, proven: string[] = []): string[] {
  if (!criteria.length) return [];
  const h = head.slice(0, 12);
  return [
    '## Tests of the acceptance criteria (this run asks for them)',
    `The implementer lists one test per numbered criterion above (PR body, \`## Criteria tests\`). On THIS head (${h}): check the mapping criterion → test, check that each test drives the real flow through the entry points the ticket names (a test that builds the module by hand, or never reaches the end of the flow, is no test), then prove each test — CI of this head first (below), RUN each test yourself only where CI did not.`,
    `Your verdict MUST carry \`"tests":{${criteria.map((_, k) => `"${k + 1}":{"test":"<path>::<name>","result":"green|red"}`).join(',')}}\` — \`{"test":null}\` for a criterion with no test. A criterion with no test, or a red test, becomes a BLOCKING finding made by the record: you cannot approve while one is open.`,
    `CI is the FIRST proof. Read the checks of the pull request at THIS head (${h}) before you start any test stack. A test that a CI job of THIS head ran and that passed there: \`{"test":"<path>::<name>","result":"green","source":"ci","job":"<check name of that job>","line":"<the test's line in that job's log or JUnit report>"}\` — the line names the test, the job is a check of this head (or the JUnit report the loop names), and the loop checks that job on the forge before your approval stands (a CI run of another head proves nothing). A test that is red in that job: the same entry with \`"result":"red"\` — BLOCKING. CI still running: wait for it, up to ${CI_FIRST_WAIT_MIN} min, before you run anything. The LOOP reads the JUnit test report the CI of this head published itself (the testcases of each test file, never a console line): a test file that report holds is proven by \`ci\` whatever you say, and a local run stands only where the loop's own read agrees — \`outside-ci\` = a report was published and the file is not in it, or this CI publishes no readable test results, \`path-filter\` = a filter kept the jobs off; a head with no CI run at all is re-delivered by the loop before any local run.`,
    `Only where the CI of this head did not prove the test, run it yourself and say why: \`{"test":"<path>::<name>","result":"green|red","source":"ran","why":"${RAN_WHY.join('|')}"}\` — path-filter (a path filter kept its job off this head), ci-pending (CI not finished after ${CI_FIRST_WAIT_MIN} min), outside-ci (the test is outside the CI suites). A local run with no \`why\` is refused by the record, and the audit counts each reason. A test nobody ran on this head — not CI, not you (the stack it needs is not available to you): \`{"test":"<path>::<name>","source":"not-runnable"}\` — a BLOCKING finding, never an approval.`,
    ...proven, // #794: what the loop already proved from the JUnit report of this head's CI (fanout-loop-ci-read.ts), empty when it read nothing
  ];
}

/** The role-text lines of the loop's implementer / reviewer (inside a `<!--sw criteriaTests=on-->` block of fanout-loop-roles.ts). */
export const LOOP_IMPLEMENTER_TESTS_RULE = '- Your brief lists the numbered acceptance criteria of your ticket and asks ONE executable test per criterion, driving the real flow through the entry points the ticket names (no hand-built module). Name each one in the PR body (¤## Criteria tests¤: ¤<n>. <file>::<test name> — <criterion>¤) and run them green on the head you nominate.';
export const LOOP_REVIEWER_TESTS_RULE = `- Tests of the criteria: check the criterion → test mapping on the head you review, and prove the test of EACH numbered criterion — CI of THIS head FIRST: a test a CI job of this head ran green is ¤"source":"ci","job":"<check name>","line":"<its line in the job log>"¤ (the loop checks the job on the head; red there = ¤"result":"red"¤); run it yourself ONLY where that CI did not (CI waited ${CI_FIRST_WAIT_MIN} min, a path filter, a test outside the CI suites) — the loop reads the head's JUnit test report itself and refuses an ¤outside-ci¤ / ¤path-filter¤ that report contradicts: ¤"source":"ran","why":"${RAN_WHY.join('|')}"¤ — no ¤why¤, no record. Record ¤"tests":{"<n>":{"test":"<file>::<name>","result":"green|red",…}}¤ (¤{"test":null}¤ for a criterion with no test). No test, or a red test, is BLOCKING and you cannot approve. Run by nobody on this head: ¤{"test":"<file>::<name>","source":"not-runnable"}¤ — BLOCKING.`;

/** The words no brief or role text of this feature may carry: nothing in them names or hints at a test the writer cannot see. Pinned by fanout-criteria-tests.test.ts. */
export const BRIEF_WORDS_FORBIDDEN = /\b(hidden|private|secret|grader|grading|held[- ]?out|unseen|undisclosed|confidential|another suite|other suite|second suite|blind(?:ly)? (?:test|suite))\b/i;
