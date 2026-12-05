#!/usr/bin/env node
// #753 — mutation sweep of the three rules (R1 a criterion test proven by `ran` / `ci` / `not-runnable`, R2 a waiting member frees its containers, R3 a repeated disagreement parks): each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn
// src/shared/fanout-preuve-ci.test.ts (one arm per rule + the dummy-fleet scenarios + the controls) red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-preuve-ci-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-preuve-ci-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-preuve-ci.test.ts'];
const CT = 'src/shared/fanout-criteria-tests.ts', CC = 'src/shared/fanout-loop-ci-claims.ts', CN = 'src/shared/fanout-loop-containers.ts', DG = 'src/shared/fanout-loop-disagree.ts', CR = 'src/shared/fanout-loop-corrections.ts';
const AU = 'src/shared/fanout-audit.ts', LP = 'src/shared/fanout-loop.ts', HO = 'src/shared/fanout-acceptance-host.ts', LF = 'src/shared/fanout-loop-live-fleet.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // R1 — a criterion test is proven by `ran` or by `ci` (the head's own CI, cited and checked by the loop); `not-runnable` stays a finding
  ['M01-ci-proof-without-a-job', CT, [["if (typeof e.job !== 'string' || !e.job.trim() || e.job.length > 120 ||", "if (false as boolean ||"]]],
  ['M02-ci-line-need-not-name-the-test', CT, [["|| !(e.line.includes(name) || e.line.includes(file.split('/').pop()!))) return refuse(", "|| false as boolean) return refuse("]]],
  ['M03-not-runnable-makes-no-finding', CT, [["else if (t.source === 'not-runnable') out[notRunnableFindingId(k)]", "else if (false as boolean) out[notRunnableFindingId(k)]"]]],
  ['M04-not-runnable-finding-is-only-major', CT, [["out[notRunnableFindingId(k)] = { severity: 'BLOCKING'", "out[notRunnableFindingId(k)] = { severity: 'MAJOR'"]]],
  ['M05-loop-never-checks-the-claim', LP, [["if ((await gateCiClaims(ctx, id)) === 'hold') continue;", ""]]],
  ['M06-job-not-looked-up-by-name', CC, [["const c = checks.find((x) => x.name === job);", "const c = checks[0];"]]],
  ['M07-a-red-job-bears-the-claim-out', CC, [["else if (c.status === 'red') out.refused.push({ job, why: 'job-red' });", ""]]],
  ['M08-a-green-that-ran-nothing-bears-it-out', CC, [["else if (!(c.steps && c.steps > 0)) out.refused.push({ job, why: 'job-ran-nothing' });", "else if (false as boolean) out.refused.push({ job, why: 'job-ran-nothing' });"]]],
  ['M09-a-refused-claim-does-not-hold-the-approval', CC, [["    return 'hold';\n  }\n  const noRun = ", "    return 'ok';\n  }\n  const noRun = "]]],
  ['M10-reviewer-given-no-room-to-record-again', CC, [["ctx.update((x) => recordReread(x, id, { head: rv.head, text, now: deps.now() }));", ""]]],
  ['M11-verified-claim-journaled-as-refused', CC, [["{ kind: 'criteria-ci', ...ev, reason: 'verified', jobs: j.verified }", "{ kind: 'criteria-ci', ...ev, reason: 'refused', jobs: j.verified }"]]],
  ['M12-audit-ci-proofs-not-counted', AU, [["x.ci += Number(e.ci) || 0; ", ""]]],
  ['M13-audit-loop-check-not-counted', AU, [["if (e.reason === 'verified') c.ciVerified++;", "if (false as boolean) c.ciVerified++;"]]],
  // R2 — a member that waits holds no container: asked after a grace, once more at most, counted
  ['M14-upstream-wait-not-read-as-a-wait', CN, [["if (/^the upstream ticket/.test(turn)) return 'upstream';", "if (false as boolean) return 'upstream';"]]],
  ['M15-asked-with-no-grace', CN, [["} else if (waited < graceMs) return;", "} else if (false as boolean) return;"]]],
  ['M16-still-held-never-said', CN, [["actor: ws, reason: 'still-held'", "actor: ws, reason: 'asked'"]]],
  ['M17-asked-without-end', CN, [["if (cur.asks >= CONTAINER_ASKS_MAX) return;", ""]]],
  ['M18-freed-never-seen', CN, [["if (rec.askedAt && !rec.freedAt) {", "if (false as boolean) {"]]],
  ['M19-audit-counts-no-container', AU, [["s.containers.asked++; s.containers.held += Number(e.held) || 0;", "s.containers.asked++;"]]],
  ['M20-host-never-reports-containers', HO, [["...(deps.workingBy ? { working } : {}), ...(containers ? { containers } : {}) };", "...(deps.workingBy ? { working } : {}) };"]]],
  ['M21-unknown-count-read-as-none', LF, [["containersOf: (ws) => (liveSet.has(ws) && containersOf ? containersOf.get(ws) ?? 0 : null),", "containersOf: (ws) => (liveSet.has(ws) ? containersOf?.get(ws) ?? 0 : null),"]]],
  ['M22-the-wait-episode-never-ends', CN, [["if (!wait) { if (rec) set(id, null); return; }", "if (!wait) { return; }"]]],
  // R3 — the same finding open through 3 reviews of one head parks `disagreement` at once, with the last two statements
  ['M23-disagreement-never-parks', CR, [["if (standing.ids.length) {", "if (false as boolean && standing.ids.length) {"]]],
  ['M24-two-rounds-are-enough', DG, [["export const DISAGREEMENT_ROUNDS = 3;", "export const DISAGREEMENT_ROUNDS = 2;"]]],
  ['M25-four-rounds-are-needed', DG, [["export const DISAGREEMENT_ROUNDS = 3;", "export const DISAGREEMENT_ROUNDS = 4;"]]],
  ['M26-a-new-head-does-not-restart-the-count', DG, [["r.verdict !== 'changes-requested' || !sameContent(r.head, r.tree, latest.head, latest.tree)", "r.verdict !== 'changes-requested'"]]],
  ['M27-a-fixed-finding-still-stands', DG, [["last.every((r) => countsThrough(t, r.n).open.includes(id))", "last.some((r) => countsThrough(t, r.n).open.includes(id))"]]],
  ['M28-implementer-statement-not-quoted', DG, [["implementer: ${i.implementerSaid ? `« ${clip(i.implementerSaid)} »` : '(said nothing)'}", "implementer: (said nothing)"]]],
  ['M29-park-journaled-under-another-reason', CR, [["{ kind: 'park', ticket: id, reason: 'disagreement', cause", "{ kind: 'park', ticket: id, reason: 'same-situation', cause"]]],
  ['M30-audit-disagreements-not-counted', AU, [["if (e.reason === 'disagreement') { s.disagreements.parked++;", "if (false as boolean) { s.disagreements.parked++;"]]],
  ['M31-implementer-statement-never-kept', LP, [["said: { ...x.loop.said, [ticket]: { at: deps.now(), head: x.tickets[ticket]?.head ?? '', body: loopClip(m.body, 240) } }, ", ""]]],
  ['M32-corrections-do-not-read-the-statement', CR, [["const said = readLoopState(deps.home, deps.run)?.loop.said?.[id] ?? null,", "const said = null as { body: string } | null,"]]],
  // equivalent: the wording of the line told to the reviewer when its CI claim is refused (pinned by its shape, not its sentence)
  ['E01-claim-refusal-wording', CC, [["'no check of that name on this head'", "'that job is not among the checks of this head'"]], 'equivalent'],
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
