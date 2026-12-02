#!/usr/bin/env node
// #773 — mutation sweep of the rules of the CI-first proof (R1 the reviewer is told CI of the head first, R2 a local run names why and the record refuses one that does not, R3 the reasons are journaled and audited, R4 a CI red blocks): each mutant edits a COPY of src/shared + src/cli (nothing
// in the repo) and must turn src/shared/fanout-ci-first.test.ts red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-ci-first-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-ci-first-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-ci-first.test.ts'];
const CT = 'src/shared/fanout-criteria-tests.ts', ST = 'src/shared/fanout-state.ts', JO = 'src/shared/fanout-journal.ts', AU = 'src/shared/fanout-audit.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // R1 — the brief and the role text make the head's CI the first proof
  ['M01-brief-does-not-say-ci-first', CT, [["`CI is the FIRST proof. Read the checks", "`CI is a proof. Read the checks"]]],
  ['M02-brief-does-not-wait-for-ci', CT, [["CI still running: wait for it, up to ${CI_FIRST_WAIT_MIN} min, before you run anything.", "CI still running: go on."]]],
  ['M03-brief-allows-a-local-run-without-a-reason', CT, [["Only where the CI of this head did not prove the test, run it yourself and say why:", "Run it yourself:"]]],
  ['M04-role-text-not-ci-first', CT, [["CI of THIS head FIRST:", "the head's CI:"]]],
  // R2 — a local run names why; the record refuses one that does not
  ['M05-ran-without-why-accepted', CT, [["if (!(RAN_WHY as readonly unknown[]).includes(e.why)) return refuse(", "if (false as boolean) return refuse("]]],
  ['M06-any-why-accepted', CT, [["if (!(RAN_WHY as readonly unknown[]).includes(e.why)) return refuse(", "if (!e.why) return refuse("]]],
  ['M07-ci-proof-may-carry-a-why', CT, [["if (e.why !== undefined) return refuse(`\"tests\" entry ${k}: \"why\" belongs", "if (false as boolean) return refuse(`\"tests\" entry ${k}: \"why\" belongs"]]],
  ['M08-not-runnable-may-carry-a-why', CT, [["|| e.line !== undefined || e.why !== undefined) return refuse(`\"tests\" entry ${k}: a test that could not be run", "|| e.line !== undefined) return refuse(`\"tests\" entry ${k}: a test that could not be run"]]],
  ['M09-why-dropped-from-the-parsed-test', CT, [["source: 'ran', why: e.why as RanWhy };", "source: 'ran' };"]]],
  ['M10-stored-review-forgets-the-why', ST, [["...(x.why !== undefined ? { why: x.why as RanWhy } : {}) };", "};"]]],
  // R3 — the reasons are counted, journaled, audited
  ['M11-counts-ignore-the-reason', CT, [["out[t.why ?? 'unstated'] = (out[t.why ?? 'unstated'] ?? 0) + 1;", "out.unstated = (out.unstated ?? 0) + 1;"]]],
  ['M12-journal-omits-the-reasons', JO, [["...(x.c.ran > 0 ? { ranWhy: Object.entries(x.c.ranWhy).map(([why, n]) => `${why}=${n}`) } : {})", "...{}"]]],
  ['M13-audit-reasons-not-added-up', AU, [["x.ranWhy[why] = (x.ranWhy[why] ?? 0) + (Number(n) || 0);", "x.ranWhy[why] = Number(n) || 0;"]]],
  ['M14-audit-old-journal-not-unstated', AU, [["Number(e.ran) > 0 ? [`unstated=${Number(e.ran)}`] : []", "[]"]]],
  ['M15-audit-line-omits-the-reasons', AU, [["Object.keys(s.criteriaSources.ranWhy).length ? ` (why:", "false ? ` (why:"]]],
  // R4 — a CI red on the test is BLOCKING
  ['M16-ci-red-is-not-blocking', CT, [["else if (t.result === 'red') out[redTestFindingId(k)]", "else if (t.result === 'red' && t.source !== 'ci') out[redTestFindingId(k)]"]]],
  // equivalent: the sentence that explains the path filter (not pinned)
  ['E01-path-filter-wording', CT, [["(a path filter kept its job off this head)", "(a path filter kept the job off this head)"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ci-first-mutants-'));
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
