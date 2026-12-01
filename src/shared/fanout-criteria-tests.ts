// #749 (switch `criteriaTests`, default off) — an executable test per acceptance criterion, run by the reviewer. Pure.
// Rules: R1 the implementer's brief asks one test per numbered criterion (brief section + loop role text) · R2 the reviewer's brief asks it to run them on the head it reads and to record the mapping ·
// R3 `fanout record`: a criterion with no test, or a red test, is a BLOCKING finding code makes (so an approve is refused), a named test must exist on the reviewed head · R4 the journal types the mapping and the run ·
// R5 `fanout audit` counts them. Off = nothing here is read, printed or written: every brief, verb and output is as before. The wording asks for tests; it names nothing else (pinned: BRIEF_WORDS_FORBIDDEN).
import type { CriterionTest } from './fanout-state.ts';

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
    for (const f of Object.keys(e)) if (f !== 'test' && f !== 'result') return refuse(`"tests" entry ${k}: unknown field "${f}" (test, result)`);
    if (e.test === null) {
      if (e.result !== undefined) return refuse(`"tests" entry ${k}: a criterion with no test has no result — drop "result"`);
      out[k] = { test: null };
      continue;
    }
    if (typeof e.test !== 'string' || e.test.length > 300 || /[\x00-\x1f\x7f]/.test(e.test) || !parseTestRef(e.test)) return refuse(`"tests" entry ${k}: "test" is "<path of the test file>::<test name>" (a repo-relative path, no spaces) or null — got ${JSON.stringify(e.test)}`);
    if (e.result !== 'green' && e.result !== 'red') return refuse(`"tests" entry ${k}: "result" is what YOUR run of that test on this head said — "green" or "red" (got ${JSON.stringify(e.result)})`);
    out[k] = { test: e.test, result: e.result };
  }
  return out;
}

/** The finding id code makes for a criterion with no test / a red test (never typed by the reviewer: a clash is refused, like `criterion-<n>`). */
export const noTestFindingId = (k: string): string => `criterion-${k}-no-test`;
export const redTestFindingId = (k: string): string => `criterion-${k}-test-red`;

/** The BLOCKING findings the tests of a verdict make, keyed by id (record adds them to the reviewer's own). */
export function testFindings(tests: Record<string, CriterionTest>, criteria: string[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, t] of Object.entries(tests)) {
    const c = criteria[Number(k) - 1] ?? '';
    if (t.test === null) out[noTestFindingId(k)] = { severity: 'BLOCKING', evidence: 'argued', action: 'fix', text: `acceptance criterion ${k} has no test: ${c} — the ticket brings one executable test per criterion, driving the real flow through the entry points the ticket names` };
    else if (t.result === 'red') out[redTestFindingId(k)] = { severity: 'BLOCKING', evidence: 'measured', action: 'fix', text: `the test of acceptance criterion ${k} (${t.test}) is RED on this head: ${c}` };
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

/** What the journal and the audit count of one verdict's `tests`: criteria asked, with a test, green, red, none. */
export function testsCounts(tests: Record<string, CriterionTest> | undefined, criteriaCount: number): { criteria: number; withTest: number; green: number; red: number; none: number } {
  const e = Object.values(tests ?? {});
  const withTest = e.filter((t) => t.test !== null).length;
  return { criteria: criteriaCount, withTest, green: e.filter((t) => t.result === 'green').length, red: e.filter((t) => t.result === 'red').length, none: Math.max(0, criteriaCount - withTest) };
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

/** R2 — the reviewer's brief section. */
export function renderReviewerTestsSection(criteria: string[], head: string): string[] {
  if (!criteria.length) return [];
  return [
    '## Tests of the acceptance criteria (this run asks for them)',
    `The implementer lists one test per numbered criterion above (PR body, \`## Criteria tests\`). On THIS head (${head.slice(0, 12)}): check the mapping criterion → test, check that each test drives the real flow through the entry points the ticket names (a test that builds the module by hand, or never reaches the end of the flow, is no test), then RUN each test and record what you saw.`,
    `Your verdict MUST carry \`"tests":{${criteria.map((_, k) => `"${k + 1}":{"test":"<path>::<name>","result":"green|red"}`).join(',')}}\` — \`{"test":null}\` for a criterion with no test. A criterion with no test, or a red test, becomes a BLOCKING finding made by the record: you cannot approve while one is open.`,
  ];
}

/** The role-text lines of the loop's implementer / reviewer (inside a `<!--sw criteriaTests=on-->` block of fanout-loop-roles.ts). */
export const LOOP_IMPLEMENTER_TESTS_RULE = '- Your brief lists the numbered acceptance criteria of your ticket and asks ONE executable test per criterion, driving the real flow through the entry points the ticket names (no hand-built module). Name each one in the PR body (¤## Criteria tests¤: ¤<n>. <file>::<test name> — <criterion>¤) and run them green on the head you nominate.';
export const LOOP_REVIEWER_TESTS_RULE = '- Tests of the criteria: run the test of EACH numbered criterion on the head you review and check the criterion → test mapping. Record ¤"tests":{"<n>":{"test":"<file>::<name>","result":"green|red"}}¤ (¤{"test":null}¤ for a criterion with no test). No test, or a red test, is BLOCKING and you cannot approve.';

/** The words no brief or role text of this feature may carry: nothing in them names or hints at a test the writer cannot see. Pinned by fanout-criteria-tests.test.ts. */
export const BRIEF_WORDS_FORBIDDEN = /\b(hidden|private|secret|grader|grading|held[- ]?out|unseen|undisclosed|confidential|another suite|other suite|second suite|blind(?:ly)? (?:test|suite))\b/i;
