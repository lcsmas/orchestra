#!/usr/bin/env node
// #794 — mutation sweep of the rules of « the loop reads the head's CI log itself » (R1 the log is scanned and read per test file, R2 a local run stands only where that read agrees and a refused claim is told once / parks, R3 a head with no run waits for the ci-missing re-delivery,
// R4 the journal and the audit count the loop's proofs and the disagreements, R5 the live forge reads the exact head's jobs and logs): each mutant edits a COPY of src/shared + src/cli (never the repo) and must turn src/shared/fanout-ci-read.test.ts red.
// Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Split (#966, #758 PARTS): `--part i/6` runs a contiguous slice (the control and the anchor check always run). Run: node scripts/fanout-ci-read-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-ci-read-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parsePart, partProblem, sliceMutants } from './lib/mutant-part.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-ci-read.test.ts', 'src/shared/junit.test.ts'];
const CR = 'src/shared/fanout-loop-ci-read.ts', JU = 'src/shared/junit.ts', CL = 'src/shared/fanout-loop-ci-claims.ts', CT = 'src/shared/fanout-criteria-tests.ts', AU = 'src/shared/fanout-audit.ts', LF = 'src/shared/fanout-loop-live-forge.ts', PR = 'src/shared/fanout-loop-ci-preread.ts', PB = 'src/shared/fanout-loop-ci-report-probe.ts', RP = 'src/shared/fanout-report.ts', LL = 'src/shared/fanout-loop.ts', LP = 'src/shared/fanout-loop.ts', CO = 'src/shared/fanout-loop-corrections.ts', RH = 'src/shared/fanout-review-host.ts', RV = 'src/shared/fanout-review.ts', CLI = 'src/cli/fanout-run.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // R1 — the JUnit report is parsed and read per file (#929: the console log is never read)
  ['M01-match-is-a-suffix-not-a-segment', JU, [["a === p || a.endsWith(`/${p}`) || p.endsWith(`/${a}`)", "a === p || a.endsWith(p) || p.endsWith(a)"]]],
  ['M02-a-pass-hides-a-fail', JU, [["if (failed.length) out[f]", "if (failed.length && !passed.length) out[f]"]]],
  ['M03-read-prefers-a-pass-to-a-fail', CR, [["const fail = hit('FAIL'), pass = fail ? undefined : hit('PASS');", "const pass = hit('PASS'), fail = pass ? undefined : hit('FAIL');"]]],
  ['M04-read-never-says-job-skipped', CR, [["  if (log.jobs.length > 0 && log.jobs.every((x) => x.status === 'skipped')) return { read: 'job-skipped' }; // the run's jobs were actually skipped (a filter kept them off)\n", ""]]],
  ['M05-read-never-says-absent', CR, [["  if (log.reports.some((x) => x.cases > 0)) return { read: 'absent' }; // a report was published and this file is not in it\n", ""]]],
  ['M06-read-no-run-is-absent', CR, [["if (log.runs === 0) return { read: 'no-run' };", ""]]],
  ['M07-read-pending-is-absent', CR, [["if (log.jobs.some((x) => x.status === 'pending')) return { read: 'pending' };", ""]]],
  ['M08-ci-line-needs-neither-test-nor-file', CT, [["|| !(e.line.includes(name) || e.line.includes(file.split('/').pop()!))) return refuse(", "|| false) return refuse("]]],
  // R2 — a local run stands only where the read agrees
  ['M09-local-run-stands-though-the-log-holds-the-file', CR, [["return c.why === 'ci-pending' && item.doneAt && Date.parse(item.doneAt) > Date.parse(o.reviewAt) ? v('agree') : v('disagree');", "return v('agree');"]]],
  ['M10-ci-pending-ignores-the-time', CR, [["Date.parse(item.doneAt) > Date.parse(o.reviewAt)", "true"]]],
  ['M11-ci-claim-ignores-the-result', CR, [["return c.result === 'red' ? v('disagree') : v('agree', true);", "return v('agree', true);"]]],
  ['M12-ci-claim-on-a-file-the-log-lacks-stands', CR, [["item.read === 'no-run' ? v('hold-no-run') : v('disagree');", "item.read === 'no-run' ? v('hold-no-run') : v('agree');"]]],
  ['M13-loop-proof-dropped', CR, [["...(proof && item.job && item.jobId && item.line ? { proof: { job: item.job, jobId: item.jobId, line: item.line } } : {})", "...{}"]]],
  ['M14-local-run-judged-before-the-ci-ended', CR, [["return c.why === 'ci-pending' ? v('agree') : v('hold-pending');", "return v('agree');"]]],
  ['M15-gate-refuses-only-the-job-level-claims', CL, [["if (refusedTxt.length) {", "if (j.refused.length) {"]]],
  ['M16-gate-forgets-the-local-runs', CL, [["if (!allClaims.length && !rclaims.length) return 'ok';", "if (!allClaims.length) return 'ok';"]]],
  ['M17-gate-reads-without-a-port-that-can', CL, [["const rclaims = deps.forge.ciTestLog ? readClaimsOf(rv.tests) : [];", "const rclaims = readClaimsOf(rv.tests);"]]],
  ['M18-the-loop-keeps-no-read', CL, [["if (want.length && Object.keys(sure).length > Object.keys(have).length) ctx.update(", "if (false as boolean) ctx.update("]]],
  ['M19-a-pending-read-is-kept-for-good', CL, [["r.read !== 'pending' && r.read !== 'no-run'))", "true))"]]],
  // R3 — a head with no run: the re-delivery first
  ['M20-no-run-is-always-settled', CL, [["const noRunSettled = !deps.forge.actionsRuns || !!(rec && rec.head === rv.head && rec.unrecovered);", "const noRunSettled = true;"]]],
  ['M21-no-run-does-not-hold', CL, [["if (noRun.length) {", "if (false as boolean) {"]]],
  // R4 — the journal and the audit
  ['M22-journal-omits-the-disagreements', CL, [["...(disagree.length ? { disagree: disagree.map((x) => `${x.k}=${x.claim}>${x.read}`) } : {})", "...{}"]]],
  ['M23-journal-counts-no-loop-proof', CL, [["loopCi: proofs.length,", "loopCi: 0,"]]],
  ['M24-journal-reads-while-ci-runs', CL, [["x.verdict.startsWith('hold') || x.read === 'pending')", "x.verdict.startsWith('hold'))"]]],
  ['M25-audit-disagreements-not-counted', AU, [["l.disagreements++; inc(l.disagreementsBy, d.slice(d.indexOf('=') + 1));", "inc(l.disagreementsBy, d.slice(d.indexOf('=') + 1));"]]],
  ['M26-audit-loop-proofs-not-added-up', AU, [["l.loopCi += Number(e.loopCi) || 0;", "l.loopCi = Number(e.loopCi) || 0;"]]],
  ['M27-audit-line-omitted', AU, [["if (s.criteriaSources?.loopRead) {", "if (false as boolean) {"]]],
  // R5 — the live forge
  ['M28-live-downloads-every-artifact', LF, [["if (art.expired || !JUNIT_NAME.test(art.name)) continue;", "if (art.expired) continue;"]]],
  ['M29-live-swallows-an-unreadable-report', LF, [["for (const text of await fetchReport(runId, art.name)) {", "for (const text of await fetchReport(runId, art.name).catch(() => [] as string[])) {"]]],
  ['M30-live-reads-the-runs-of-another-head', LF, [["{ return null; }\n      // #823: what the Actions logs say", "{}\n      // #823: what the Actions logs say"]]],
  // the wording the reviewer is given
  ['M31-brief-does-not-say-the-loop-reads-the-log', CT, [["The LOOP reads the JUnit test report the CI of this head published itself", "A CI report exists"]]],
  ['M32-role-text-does-not-say-it', CT, [["the loop reads the head's JUnit test report itself and refuses", "the head's JUnit test report may refuse"]]],
  // R6 — BEFORE the review order: the PR body names the files, the loop reads the CI, the brief says what is proven, the order waits (bounded)
  ['M33-body-section-never-ends', CR, [["    if (/^#{1,6}\\s/.test(line)) break;\n", ""]]],
  ['M34-proven-for-another-head', CR, [["if (!pre || pre.head !== head) return { proven, left };", "if (!pre) return { proven, left };"]]],
  ['M35-a-fail-line-is-not-a-proof', CR, [["if (r && (r.read === 'ci' || r.read === 'ci-red') && r.job", "if (r && r.read === 'ci' && r.job"]]],
  ['M36-brief-says-proven-with-nothing-proven', CR, [["...(p.proven.length ? ['Already proven by the LOOP", "...(true ? ['Already proven by the LOOP"]]],
  ['M37-brief-lists-nothing-left', CR, [["...(p.left.length ? [`Run locally ONLY the criteria", "...(false as boolean ? [`Run locally ONLY the criteria"]]],
  ['M38-review-order-does-not-wait-for-ci', PR, [["    if (open.length) {", "    if (false as boolean) {"]]],
  ['M39-the-wait-has-no-bound', PR, [["if (waitedMs >= waitMs) {", "if (false as boolean) {"]]],
  ['M40-no-pre-read-when-the-wait-is-0', PR, [["|| waitMs <= 0) return;", ") return;"]]],
  ['M41-review-step-ignores-the-hold', LP, [["    if (t.head && ciPreHeld(ctx.st(), id, t.head)) return; // #794: no review order while the CI of the head is not read\n", ""]]],
  ['M42-corrections-wake-ignores-the-hold', CO, [[" && !ciPreHeld({ loop: readLoopSide(deps.home, deps.run) }, id, head)) {", ") {"]]],
  ['M43-loop-never-pre-reads', LP, [["  await stepCiPreRead(ctx, activeTickets(ctx.st()));", "  void stepCiPreRead;"]]],
  ['M44-host-gives-the-brief-no-proofs', RH, [["{ kind: a.kind, head: t.head!, base, reviewerSkillPath: skillPath, loop, ciProven, interdiff }", "{ kind: a.kind, head: t.head!, base, reviewerSkillPath: skillPath, loop, interdiff }"]]],
  ['M45-brief-input-drops-the-proofs', RV, [["ciProven: criteriaTestsOn(state) ? o.ciProven ?? [] : [],", "ciProven: [],"]]],
  ['M46-flag-ignored', CLI, [["...(ciWaitMin !== undefined ? { ciWaitMs: Number(ciWaitMin) * 60_000 } : {}), ", ""]]],
  ['M47-flag-not-a-number-accepted', CLI, [["if (ciWaitMin !== undefined && !/^\\d+$/.test(ciWaitMin))", "if (false as boolean)"]]],
  ['M48-audit-counts-no-pre-read', AU, [["else if (e.reason === 'pre-read') { l.noReport += list(e.reads).filter((x) => x.endsWith('=no-report')).length; l.preReads++; l.preProven += Number(e.proven) || 0; l.preLeft += Number(e.left) || 0; }", "else if (e.reason === 'pre-read') { l.preReads++; }"]]],
  ['M49-audit-counts-no-expired-wait', AU, [["else if (e.reason === 'wait-expired') l.waitExpired++;", ""]]],
  // R7 (#929) — the JUnit report is THE source: no report = `no-report` (never `job-skipped`), named artifact, counted
  ['M50-report-ignored', CR, [["if (r) return { read: fail ? 'ci-red' : 'ci'", "if (false as boolean) return { read: fail ? 'ci-red' : 'ci'"]]],
  ['M51-no-report-reads-job-skipped', CR, [["return { read: 'no-report' };", "return { read: 'job-skipped' };"]]],
  ['M52-one-skipped-job-is-a-skipped-run', CR, [["log.jobs.every((x) => x.status === 'skipped')", "log.jobs.some((x) => x.status === 'skipped')"]]],
  ['M53-brief-says-a-filter-for-no-report', CR, [["x.read === 'no-report' ? `${NO_REPORT_WORDING} → why outside-ci`", "x.read === 'no-report' ? 'a filter kept the suite off → why path-filter'"]]],
  ['M69-claim-on-an-unread-head-judged-as-a-check-name', CL, [[" || r.read === 'pending' || r.read === 'no-run')); });", ")); });"]]],
  ['M54-claim-naming-the-artifact-judged-as-a-check', CL, [["return !(r && (((r.read === 'ci' || r.read === 'ci-red') && r.job === c.job) || r.read === 'pending' || r.read === 'no-run')); });", "return true; });"]]],
  ['M55-audit-does-not-count-no-report', AU, [["else { l.noReport += list(e.reads).filter((x) => x.endsWith('=no-report')).length; l.reviews++;", "else { l.reviews++;"]]],
  ['M56-skipped-testcase-is-a-pass', JU, [["else if (cur && !close && name === 'skipped' && cur.status === 'pass') cur.status = 'skip';", ""]]],
  ['M57-cdata-read-as-markup', JU, [[".replace(/<!\\[CDATA\\[[\\s\\S]*?\\]\\]>/g, '')", ""]]],
  // R8 (#929) — the run-start probe and the closing report's head line
  ['M59-probe-says-itself-every-pass', PB, [["|| ctx.st().loop.ciProbe) return;", ") return;"]]],
  ['M60-probe-never-warns', PB, [["if (reports === 0) ctx.note(", "if (false as boolean) ctx.note("]]],
  ['M61-probe-runs-with-the-switch-off', PB, [["if (!criteriaTestsOn(ctx.st()) || ", "if ("]]],
  ['M62-probe-never-called-at-start', LL, [["  await stepCiReportProbe(ctx); // #929", "  void stepCiReportProbe; // #929"]]],
  ['M63-report-never-flagged', LL, [["const report = s.loop.ciNoReport ? {", "const report = false as boolean ? {"]]],
  ['M64-report-line-not-at-the-head', RP, [["const L: string[] = r.ciNoReport ? [`WARNING: ${NO_REPORT_LINE}`] : [];", "const L: string[] = [];"]]],
  ['M65-gate-never-flags-no-report', CL, [["...(Object.values(sure).some((r) => r.read === 'no-report') ? { ciNoReport: true as const } : {}) }));", "}));"]]],
  ['M66-live-probe-counts-the-first-run-only', LF, [["for (const run of await finished(['--branch', branch, '--limit', '10'])) { seen++; const reps = await reportsOf(String(run), []); if (reps.some((r) => r.cases > 0)) return { runs: seen, reports: reps.length }; }", "for (const run of await finished(['--branch', branch, '--limit', '10']).then((x) => x.slice(0, 1))) { seen++; const reps = await reportsOf(String(run), []); if (reps.some((r) => r.cases > 0)) return { runs: seen, reports: reps.length }; }"]]],
  ['M68-live-probe-never-reads-the-pull-request-runs', LF, [["for (const pr of prs) for (const run of await finished(['--commit', pr.headRefOid, '--limit', '3']))", "for (const pr of [] as typeof prs) for (const run of await finished(['--commit', pr.headRefOid, '--limit', '3']))"]]],
  ['M67-audit-start-probe-not-counted', AU, [["else if (e.reason === 'no-report-at-start') l.noReportAtStart++;", ""]]],
  // equivalent: the closing sentence of the re-read (not pinned)
  ['E01-reread-closing-sentence', CL, [["'Record again on the SAME head.'", "'Record again on this same head.'"]], 'equivalent'],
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
const PARTS = 6; // package.json: test:fanout-ci-read-mutants (part 1/6), -2 … -6; .github/ci-rigs.json has one entry per part (src/shared/mutant-part.test.ts pins all 6)
const budgetBad = partProblem(MUTANTS.length, PARTS);
if (args.includes('--check-anchors')) { if (budgetBad) console.log(`BAD part budget: ${budgetBad}`); process.exit(anchorsOk() && !budgetBad ? 0 : 1); }
if (!anchorsOk()) process.exit(2);
if (budgetBad && !only) { console.log(`BAD part budget: ${budgetBad}`); process.exit(2); }
const { part } = parsePart(args, PARTS);
const MINE = only ? MUTANTS : sliceMutants(MUTANTS, part, PARTS); // --only wins over --part
console.log(`PART ${only ? 'only' : `${part}/${PARTS}`}: ${MINE.length} of ${MUTANTS.length} mutants`);

function runTests(dir) {
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...TESTS], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const nn = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout)?.[1] ?? NaN);
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300) };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ci-read-mutants-'));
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
  for (const [id, file, edits, kind] of MINE) {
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
const real = MINE.filter((m) => m[3] !== 'equivalent').length;
console.log(bad === 0 ? `MUTANTS: ${real}/${real} killed (+${MINE.length - real} equivalent survived as predicted)` : `MUTANTS: ${bad} BAD of ${MINE.length}`);
process.exit(bad === 0 ? 0 : 1);
