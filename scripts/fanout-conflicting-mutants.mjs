#!/usr/bin/env node
// #856 — mutation sweep of "a PR the forge reads CONFLICTING gets the SYNC order, whatever made it conflict and whatever its approval": each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn
// src/shared/fanout-loop-conflicting.test.ts (the ticket-456 replay on the dummy fleet, one arm per rule, the ladder state, the audit count) red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-conflicting-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-conflicting-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-conflicting.test.ts'];
const LP = 'src/shared/fanout-loop.ts', AU = 'src/shared/fanout-audit.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // R1 — an open PR read CONFLICTING (two readings) gets ONE SYNC order, journal reason `conflicting`, once per conflicting head
  ['M01-no-order-on-a-sibling-conflict', LP, [["await orderConflicting(ctx, s0, id); // #856", "void orderConflicting; // #856"]]],
  ['M02-one-reading-is-enough', LP, [["  if (n < 2) return;\n  const o = ctx.st().loop.orders[id];", "  const o = ctx.st().loop.orders[id];"]]],
  ['M03-count-carried-to-the-next-head', LP, [["(rec && loopSameSha(rec.head, head) ? Math.min(rec.n + 1, 2) : 1);", "(rec ? Math.min(rec.n + 1, 2) : 1);"]]],
  ['M04-reason-is-the-deliverys', LP, [["await orderImplementer(ctx, id, 'conflicting', `the PR conflicts with ${s0.target}`);", "await orderImplementer(ctx, id, 'merge-conflict', `the PR conflicts with ${s0.target}`);"]]],
  ['M05-conflicting-order-is-not-a-sync', LP, [["export const isSyncReason = (r: string): boolean => r === 'merge-conflict' || r === 'conflicting';", "export const isSyncReason = (r: string): boolean => r === 'merge-conflict';"]]],
  // R2 — UNKNOWN is not a reading; a MERGEABLE read clears the count
  ['M06-unknown-read-as-conflicting', LP, [["  if (pr.mergeable !== 'CONFLICTING') return; // UNKNOWN", "  // UNKNOWN"]]],
  ['M07-mergeable-does-not-clear', LP, [["if (pr.state !== 'open' || pr.mergeable === 'MERGEABLE') { if (rec) put(null); return; }", "if (pr.state !== 'open' || pr.mergeable === 'MERGEABLE') { return; }"]]],
  // R4 — the ladder reads a conflicting PR as the implementer's state, of THIS head
  ['M08-ladder-state-stays-ci', LP, [["if (cf && cf.n >= 2 && loopSameSha(cf.head, t.head)) return at('order'", "if (false as boolean && cf && cf.n >= 2 && loopSameSha(cf.head, t.head)) return at('order'"]]],
  ['M09-ladder-reads-another-heads-count', LP, [["if (cf && cf.n >= 2 && loopSameSha(cf.head, t.head)) return at('order'", "if (cf && cf.n >= 2) return at('order'"]]],
  // R5 — `fanout audit` counts it, and only the loop's own
  ['M10-audit-misses-the-orders', AU, [["s.orders.conflicting = (s.orders.conflicting ?? 0) + 1; break;", "break;"]]],
  ['M11-audit-counts-the-deliverys-too', AU, [["if (e.order === 'sync' && e.reason === 'conflicting')", "if (e.order === 'sync' && (e.reason === 'conflicting' || e.reason === 'merge-conflict'))"]]],
  ['M12-audit-prints-no-line', AU, [["if (s.orders.conflicting) L.push(", "if (false as boolean && s.orders.conflicting) L.push("]]],
  // equivalent: the detail the order quotes (the typed event carries the reason that is read)
  ['E01-order-detail-wording', LP, [["`the PR conflicts with ${s0.target}`", "`this PR conflicts with ${s0.target}`"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'conflicting-mutants-'));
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
