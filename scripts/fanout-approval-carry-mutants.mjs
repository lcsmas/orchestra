#!/usr/bin/env node
// #930 — mutation sweep of "an approved head that moves keeps its approval when its OWN patch is the same (git compares), and is reviewed on the interdiff only when it changed": each mutant edits a COPY of src/shared + src/cli (nothing in the repo)
// and must turn src/shared/fanout-loop-carry.test.ts (the dummy-fleet replays: carried / delta / red CI / unreadable) or src/shared/fanout-own-patch.test.ts (the patch comparison + the live port on real repositories) red. Controls: the unmutated copy passes with 0 skipped;
// every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-approval-carry-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-approval-carry-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-carry.test.ts', 'src/shared/fanout-own-patch.test.ts'];
const CA = 'src/shared/fanout-loop-carry.ts', AU = 'src/shared/fanout-audit.ts', OP = 'src/shared/fanout-own-patch.ts', LG = 'src/shared/fanout-loop-live-git.ts', BR = 'src/shared/fanout-review-brief.ts', LP = 'src/shared/fanout-loop.ts', DU = 'src/shared/fanout-loop-dummy.ts', RH = 'src/shared/fanout-review-host.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // C1 — the same own patch keeps the approval (journal `approval-carried`, both heads), no review order
  ['M01-patch-always-different', CA, [["    if (cmp.same) {", "    if (false as boolean && cmp.same) {"]]],
  ['M02-patch-always-same', CA, [["    if (cmp.same) {", "    if (true as boolean || cmp.same) {"]]],
  ['M03-carry-journals-no-origin', CA, [["head: head12(t.head), from: head12(prev.head), round: prev.n });", "head: head12(t.head), round: prev.n });"]]],
  ['M04-carried-entry-not-marked', 'src/shared/fanout-record.ts', [["at: o.now, carriedFrom: o.from.head };", "at: o.now };"]]],
  ['M05-carry-not-recorded', CA, [["      ctx.update((x) => withLoop(carryApproval(x, id, { from: prev, head: t.head!, tree: t.tree ?? null, now: deps.now() }), x.loop));\n", "      void carryApproval;\n"]]],
  // C2 — a changed own patch is reviewed on the interdiff only, and is a counted delta review
  ['M06-interdiff-not-written', CA, [["    ctx.update((x) => ({ ...x, loop: { ...x.loop, interdiff:", "    void ((x: any) => ({ ...x, loop: { ...x.loop, interdiff:"]]],
  ['M07-brief-event-not-delta', LP, [["...(interdiffOf(ctx.st().loop, id, t.head) ? { delta: true } : {}) });", "});"]]],
  ['M08-host-does-not-render-the-interdiff', RH, [["const interdiff = interdiffOf(readLoopSide(deps.home, run), ticket, t0.head ?? head);", "const interdiff = null as ReturnType<typeof interdiffOf>;"]]],
  ['M09-brief-keeps-the-whole-candidate', BR, [["  if (i.interdiff) out.push('## Interdiff", "  if (false as boolean && i.interdiff) out.push('## Interdiff"]]],
  ['M10-interdiff-of-another-head', CA, [["return d && sameSha(d.head, head) ? { from: d.from, text: d.text } : null;", "return d ? { from: d.from, text: d.text } : null;"]]],
  // C4 — git cannot read it: never « same »; only an approved head is carried
  ['M11-unreadable-read-as-same', CA, [["    if (!cmp) { ctx.note(", "    if (!cmp) cmp = { same: true, interdiff: '' };\n    if (!cmp) { ctx.note("]]],
  // equivalent: a recorded `changes-requested` always holds a BLOCKING / MAJOR / blocking-MINOR finding (`recordReview` refuses `changes-no-finding`), so the counts guard right after says what the verdict test says — defence in depth
  ['E02-a-changes-requested-head-is-carried', CA, [["prev.verdict !== 'approve' || sameSha(prev.head, t.head)", "sameSha(prev.head, t.head)"]], 'equivalent'],
  ['M13-a-port-that-cannot-compare-carries', CA, [["  if (!compare) return;", "  if (!compare) { void 0; }"]]],
  // C5 — `fanout audit` counts them
  ['M14-audit-misses-the-carried', AU, [["case 'approval-carried': (s.approvalCarry ??= { carried: 0, deltaReviews: 0 }).carried++; break;", "case 'approval-carried': break;"]]],
  ['M15-audit-misses-the-delta-reviews', AU, [["if (e.delta === true) (s.approvalCarry ??= { carried: 0, deltaReviews: 0 }).deltaReviews++; break;", "break;"]]],
  ['M16-audit-prints-no-line', AU, [["if (s.approvalCarry) L.push(", "if (false as boolean && s.approvalCarry) L.push("]]],
  // the comparison itself, on real git
  ['M17-patch-includes-blob-ids', OP, [["if (/^(?:index |similarity index |dissimilarity index |--- |\\+\\+\\+ )/.test(line)) continue;", "if (/^(?:similarity index |dissimilarity index |--- |\\+\\+\\+ )/.test(line)) continue;"]]],
  ['M18-interdiff-never-cut', OP, [["export const INTERDIFF_MAX = 12_000;", "export const INTERDIFF_MAX = 12_000_000;"]]],
  ['M19-live-diff-against-the-target-tip', LG, [["const r = await deps.git(['diff', '-U0', '--binary', '--no-color', '--no-ext-diff', '--no-renames', mb, head]);", "const r = await deps.git(['diff', '-U0', '--binary', '--no-color', '--no-ext-diff', '--no-renames', ct, head]);"]]],
  ['M20-live-no-common-ancestor-read-as-same', LG, [["return pa === null || pb === null ? null : comparePatches(pa, pb);", "return pa === null || pb === null ? { same: true, interdiff: '' } : comparePatches(pa, pb);"]]],
  ['M21-live-patch-ignores-the-file', OP, [["h.update(`file ${f.file}\\n`);", "h.update('file\\n');"]]],
  // the dummy fleet's own instrument: a git that always says « same » must not pass the replays
  ['M22-dummy-git-always-same', DU, [["const same = pa.length === pb.length && pa.every((x, k) => x === pb[k]);", "const same = true as boolean;"]]],
  // equivalent: the wording of the line that says what the loop did (the typed event carries the reason that is read)
  ['E01-carry-line-wording', CA, [["delivery waits for the head's green CI`", "delivery still waits for the head's green CI`"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'approval-carry-mutants-'));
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
