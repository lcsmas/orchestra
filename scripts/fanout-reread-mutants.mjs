#!/usr/bin/env node
// #751 — mutation sweep of "a correction with no new commit restarts the review; no turn waits without a clock": each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn
// src/shared/fanout-loop-reread.test.ts (the ON-1 replay on the dummy fleet + the state arms) red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; provably equivalent edits must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-reread-mutants.mjs [--only M01,W02] [--check-anchors]   (pnpm run test:fanout-reread-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-reread.test.ts'];
const LP = 'src/shared/fanout-loop.ts', RR = 'src/shared/fanout-loop-reread.ts', RC = 'src/shared/fanout-record.ts', AU = 'src/shared/fanout-audit.ts', LD = 'src/shared/fanout-loop-ladder.ts'; // #771: the watch (rule 2) is the first rung of the deadline ladder — its mutants edit LD

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // rule 1 — « fixed » on an unchanged head = a new review round of the SAME head
  ['M01-fixed-mail-never-read', LP, [["const fixed = m.kind === 'status' && isFixedStatus(m.body);", "const fixed = false as boolean;"]]],
  ['M02-reread-step-not-run', LP, [["await stepRereads(ctx); // #751", "void ctx; // #751"]]],
  ['M03-a-verdict-on-a-head-stays-final', RC, [["if (prior && !rereadOpen(t, head)) return recordRefuse('record-final',", "if (prior) return recordRefuse('record-final',"]]],
  ['M04-fixed-on-the-raising-head-stays-refused', RC, [["if (f.raisedOn && sameSha(f.raisedOn, head) && !rereadOpen(t, head)) recordRefuse('fixed-same-head',", "if (f.raisedOn && sameSha(f.raisedOn, head)) recordRefuse('fixed-same-head',"]]],
  ['M05-an-open-reread-never-closes', RC, [["return !last || Date.parse(re.at) >= Date.parse(last.at);", "return true;"]]],
  ['M06-reread-never-sent-to-the-reviewer', RR, [["      await deps.fleet.wake(rv, text);\n      ctx.update((x) => withLoop(x, { ...x.loop, idle:", "      void (rv, text);\n      ctx.update((x) => withLoop(x, { ...x.loop, idle:"]]],
  ['M07-reread-without-a-brief', RR, [["return withLoop(recordReread(x, id, { head: t.head!, text, now }), { ...x.loop, fixed: rest });", "return withLoop(x, { ...x.loop, fixed: rest });"]]],
  ['M08-reread-not-bounded', RR, [["if (done >= REREAD_MAX) {", "if (false as boolean) {"]]],
  ['M09-reread-not-journaled', RR, [["{ kind: 'reread', ticket: id, actor: rv, reason: 'fixed-no-new-head'", "{ kind: 'skip', ticket: id, actor: rv, reason: 'fixed-no-new-head'"]]],
  ['M10-reread-not-counted-by-the-audit', AU, [["      case 'reread': s.stalls.rereads++; break;", "      case 'reread': break;"]]],
  ['M11-reread-of-an-approved-head', RR, [["if (cur.verdict !== 'changes-requested') { drop(); return; }", ""]]],
  // rule 2 — no state change for N minutes while the implementer owes the move: one escalation, one re-dispatch (now the ladder's first rung, #771)
  ['W01-watch-never-runs', LP, [["await stepLadder(c, {", "await Promise.resolve({"]]],
  ['W02-no-clock', LD, [["if (i.rungs === 'delegate' || i.quietMs < i.deadlineMs) return null;", "if (i.rungs === 'delegate') return null;"]]],
  ['W03-escalation-repeats', LD, [["to: b || reminder ? 'redispatch' : 'ask', waitedMin: mins(waited), state: cls.state });\n      climbed();", "to: b || reminder ? 'redispatch' : 'ask', waitedMin: mins(waited), state: cls.state });"]]],
  ['W04-a-running-agent-is-touched', LD, [["const alive = id in s.loop.held || (!!ws && live && (idleNow(ctx, ws) === null || (busWakePending(ctx, ws) && receiptOf(ctx, ws) !== 'unread')));", "const alive = false as boolean;"]]],
  ['W05-escalation-not-typed', LD, [["ctx.event({ kind: 'escalate', role: rule.actor,", "ctx.event({ kind: 'skip', role: rule.actor,"]]],
  ['W06-no-re-dispatch', LD, [["const b = rule.actor === 'implementer' && cls.state === 'corrections' ? batchTextOf(s, id) : null;", "const b = null as ReturnType<typeof batchTextOf>;"]]],
  ['W08-watch-off-switch-ignored', LD, [["if (watchMs <= 0) return;", ""]]],
  ['W09-escalation-not-counted-by-the-audit', AU, [["if (e.reason === 'no-state-change') { s.stalls.escalations++;", "if (false as boolean) { s.stalls.escalations++;"]]],
  // equivalent: the wording of the ladder's ask log line (the journal's `escalate` is what is read)
  ['E01-watch-line-wording', LD, [["asked where it is${b ?", "asked WHERE it is${b ?"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'reread-mutants-'));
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
