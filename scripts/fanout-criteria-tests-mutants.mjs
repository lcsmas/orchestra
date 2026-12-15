#!/usr/bin/env node
// #749 — mutation sweep of the `criteriaTests` switch (an executable test per acceptance criterion, run by the reviewer): each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn
// src/shared/fanout-criteria-tests.test.ts (one arm per rule + the dummy-fleet scenario + the OFF controls) red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-criteria-tests-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-criteria-tests-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-criteria-tests.test.ts'];
const CT = 'src/shared/fanout-criteria-tests.ts', RC = 'src/shared/fanout-record.ts', RB = 'src/shared/fanout-review-brief.ts', IB = 'src/shared/fanout-implementer-brief.ts', LR = 'src/shared/fanout-loop-roles.ts';
const JN = 'src/shared/fanout-journal.ts', AU = 'src/shared/fanout-audit.ts', ST = 'src/shared/fanout-state.ts', LP = 'src/shared/fanout-loop.ts', RN = 'src/cli/fanout-run.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // R1 — the implementer's brief asks one test per numbered criterion, through the real flow, and the report names each
  ['M01-implementer-brief-has-no-section', IB, [["...(criteriaTestsOn(state) ? (() => {", "...(false as boolean ? (() => {"]]],
  ['M02-criteria-not-listed', CT, [["    ...criteria.map((c, k) => `${k + 1}. ${c}`),\n    'Report:", "    'Report:"]]],
  ['M03-report-not-asked', CT, [["'Report: a section `## Criteria tests` in the PR body, one line per criterion", "'Report: say what you did in the PR body, one line per criterion"]]],
  ['M04-real-flow-not-asked', CT, [["ONE executable test that drives the real flow the criterion describes", "ONE test the criterion describes"]]],
  ['M05-loop-implementer-role-without-the-rule', LR, [["<!--sw criteriaTests=on-->\n${LOOP_IMPLEMENTER_TESTS_RULE}\n<!--/sw-->", "<!--sw criteriaTests=on-->\n<!--/sw-->"]]],
  // R2 — the reviewer's brief: run each test on the head it reads, record the mapping
  ['M06-reviewer-brief-has-no-section', RB, [["if (i.switches.criteriaTests === 'on') out.push(...renderReviewerTestsSection(", "if (false as boolean) out.push(...renderReviewerTestsSection("]]],
  ['M07-reviewer-not-told-which-head', CT, [["On THIS head (${h})", "On THIS head (the candidate)"]]],
  ['M08-record-shape-without-tests', RB, [["${criteria.length && i.switches.criteriaTests === 'on' ?", "${false ?"]]],
  ['M09-loop-reviewer-role-without-the-rule', LR, [["<!--sw criteriaTests=on-->\n${LOOP_REVIEWER_TESTS_RULE}\n<!--/sw-->", "<!--sw criteriaTests=on-->\n<!--/sw-->"]]],
  ['M10-reviewer-not-told-to-run', CT, [["RUN each test yourself only where CI did not", "record what you saw only where CI did not"]]],
  // R3 — the record: no test / red test = BLOCKING, an approve answers every criterion, a named test is on the head
  ['M11-no-test-makes-no-finding', CT, [["if (t.test === null) out[noTestFindingId(k)]", "if (false as boolean) out[noTestFindingId(k)]"]]],
  ['M12-red-test-makes-no-finding', CT, [["else if (t.result === 'red') out[redTestFindingId(k)]", "else if (false as boolean) out[redTestFindingId(k)]"]]],
  ['M13-no-test-finding-is-only-major', CT, [["out[noTestFindingId(k)] = { severity: 'BLOCKING'", "out[noTestFindingId(k)] = { severity: 'MAJOR'"]]],
  ['M14-red-test-finding-is-only-minor', CT, [["out[redTestFindingId(k)] = { severity: 'BLOCKING'", "out[redTestFindingId(k)] = { severity: 'MINOR'"]]],
  ['M15-approve-without-the-mapping', RC, [["if (missing.length) recordRefuse('criteria-tests-missing'", "if (false as boolean) recordRefuse('criteria-tests-missing'"]]],
  ['M16-test-not-checked-on-the-head', RC, [["if (gap) recordRefuse('criteria-tests-absent'", "if (false as boolean) recordRefuse('criteria-tests-absent'"]]],
  ['M17-test-name-not-looked-for', CT, [["return text.includes(r.name) ? null :", "return (text.includes(r.name) || true) ? null :"]]],
  ['M18-test-file-not-required', CT, [["if (text === null) return `${r.path} does not exist on the head you read`;", ""]]],
  ['M19-tests-accepted-when-off', RC, [["if (tests !== undefined && !criteriaTestsOn(state)) recordRefuse(", "if (false as boolean) recordRefuse("]]],
  ['M20-unknown-criterion-accepted', RC, [["if (Number(k) > criteria.length) recordRefuse('criteria-tests-unknown'", "if (false as boolean) recordRefuse('criteria-tests-unknown'"]]],
  ['M21-mapping-not-stored-per-head', RC, [[", ...(a.input.tests ? { tests: a.input.tests } : {}) };", " };"]]],
  ['M22-reviewer-may-take-the-code-finding-id', RC, [["if (fin[id]) recordRefuse('criteria-finding-clash', `finding ${id} is the finding code makes for a criterion with no test", "if (false as boolean) recordRefuse('criteria-finding-clash', `finding ${id} is the finding code makes for a criterion with no test"]]],
  ['M23-no-test-with-a-result', CT, [["if (e.result !== undefined) return refuse(", "if (false as boolean) return refuse("]]],
  ['M24-switch-on-by-default', ST, [["{ criteriaTests: 'off', earlyGate: 'on', acceptance: 'off', minorPolicy: 'legacy'", "{ criteriaTests: 'on', earlyGate: 'on', acceptance: 'off', minorPolicy: 'legacy'"]]],
  ['M25-state-forgets-the-mapping', ST, [["'choices', 'ownerCriteria', 'tests', 'carriedFrom']), at);", "'choices', 'ownerCriteria', 'carriedFrom']), at);"]]],
  // R4 — the journal types the mapping and the run, per head
  ['M26-map-never-journaled', JN, [["for (const e of criteriaMapEvent(next, ticket))", "for (const e of [] as EventInput[])"]]],
  ['M27-run-never-journaled', JN, [["for (const e of criteriaRunEvent(next, ticket))", "for (const e of [] as EventInput[])"]]],
  ['M28-journaled-when-off', JN, [["if (!rv || !criteriaTestsOn(next)) return null;", "if (!rv) return null;"]]],
  ['M29-map-without-the-test-names', JN, [["tests: x.ks.map((k) => `${k}=${x.rv.tests?.[k]?.test ?? 'none'}`)", "tests: x.ks.map((k) => `${k}=none`)"]]],
  ['M30-run-says-green-for-a-red', JN, [["`${k}=${x.rv.tests![k].result}`", "`${k}=green`"]]],
  ['M31-event-without-the-head', JN, [["base: { ticket, head: head12(rv.head), verdict", "base: { ticket, verdict"]]],
  // R5 — the audit counts criteria with a test, red runs, approvals with a missing test
  ['M32-audit-never-counts-a-missing-test', AU, [["if (e.verdict === 'approve' && (Number(e.none) || 0) > 0) c.approvalsMissingTest++;", ""]]],
  ['M33-audit-red-runs-not-counted', AU, [["c.green += Number(e.green) || 0; c.red += Number(e.red) || 0;", "c.green += Number(e.green) || 0;"]]],
  ['M34-audit-criteria-with-a-test-not-counted', AU, [["c.withTest += Number(e.withTest) || 0;", ""]]],
  ['M35-audit-line-not-printed', AU, [["if (s.criteriaTests) L.push(`  criteria tests", "if (false as boolean) L.push(`  criteria tests"]]],
  ['M36-audit-every-review-is-an-approval', AU, [["if (e.verdict === 'approve' && (Number(e.none) || 0) > 0)", "if ((Number(e.none) || 0) > 0)"]]],
  // the briefs name nothing that is not in them
  ['M37-implementer-brief-hints-at-a-grader', CT, [["'For EACH numbered criterion below, write ONE", "'A hidden grader checks each numbered criterion below; write ONE"]]],
  ['M38-reviewer-brief-hints-at-another-suite', CT, [["`The implementer lists one test per numbered criterion above", "`The implementer lists one test per numbered criterion above (a private suite exists too)"]]],
  // the loop and its flag
  ['M39-loop-never-starts-the-switch-on', LP, [["...(o.criteriaTests ? { criteriaTests: 'on' as const } : {}) }", "}"]]],
  ['M40-flag-ignored', RN, [["...(p.bools.has('--criteria-tests') ? { criteriaTests: true } : {}), ", ""]]],
  // equivalent: the wording of the unknown-criterion refusal (the rule is its name, pinned; the sentence is not)
  ['E01-unknown-criterion-wording', RC, [["`\"tests\" names ${k}, but the ticket text has ${criteria.length}", "`\"tests\" names ${k}, but this ticket's text has ${criteria.length}"]], 'equivalent'],
];

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, e.name), d = path.join(to, e.name);
    if (e.isDirectory()) copyTree(s, d); else fs.copyFileSync(s, d);
  }
}
const count = (src, s) => src.split(s).length - 1;
function anchorsOk() {
  let bad = 0, total = 0;
  for (const [id, file, edits] of MUTANTS) for (const [from] of edits) {
    total++;
    const n = count(fs.readFileSync(path.join(REPO, file), 'utf8'), from);
    if (n !== 1) { bad++; console.log(`ANCHOR-BAD ${id}: ${file} matches ${n}× (need exactly 1): ${JSON.stringify(from.slice(0, 80))}`); }
  }
  console.log(`ANCHORS: ${total - bad}/${total} resolve exactly once`);
  return bad === 0;
}
if (args.includes('--check-anchors')) process.exit(anchorsOk() ? 0 : 1);
if (!anchorsOk()) process.exit(2);

function runTests(dir) {
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...TESTS], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const nn = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout)?.[1] ?? NaN);
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300) };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'criteria-tests-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  copyTree(path.join(REPO, 'src', 'shared'), path.join(dir, 'src', 'shared'));
  copyTree(path.join(REPO, 'src', 'cli'), path.join(dir, 'src', 'cli'));
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
};
let bad = 0;
try {
  const base = runTests(fresh('control'));
  const baseOk = base.fail === 0 && base.skipped === 0 && base.pass > 0 && base.pass === base.tests;
  console.log(`CONTROL unmutated: pass=${base.pass} fail=${base.fail} skipped=${base.skipped} -> ${baseOk ? 'CLEAN' : 'DIRTY'}`);
  if (!baseOk) { console.log(base.tail); process.exit(2); }
  for (const [id, file, edits, kind] of MUTANTS) {
    if (only && !only.has(id.split('-')[0])) continue;
    const dir = fresh(id);
    const target = path.join(dir, file);
    let src = fs.readFileSync(target, 'utf8');
    for (const [from, to] of edits) {
      if (count(src, from) !== 1) throw new Error(`PATTERN-GONE ${id}: ${file}: ${JSON.stringify(from.slice(0, 70))}`);
      src = src.replace(from, () => to);
    }
    fs.writeFileSync(target, src);
    const r = runTests(dir);
    const killed = r.fail > 0 || r.rc !== 0;
    if (kind === 'equivalent') { if (killed) bad++; console.log(`${killed ? 'UNEXPECTED-KILL' : 'SURVIVED (equivalent, expected)'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`); continue; }
    if (!killed) bad++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
const real = MUTANTS.filter((m) => m[3] !== 'equivalent').length;
console.log(bad === 0 ? `MUTANTS: ${real}/${real} killed (+${MUTANTS.length - real} equivalent survived as predicted)` : `MUTANTS: ${bad} BAD of ${MUTANTS.length}`);
process.exit(bad === 0 ? 0 : 1);
