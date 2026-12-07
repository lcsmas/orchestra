#!/usr/bin/env node
// #788 follow-up — mutation sweep of "a run that ends unmerged (parked / stopped / crashed / reaped) closes its open PRs with a comment naming the run and the reason, keeps the branches, journals + audits it": each mutant edits a COPY of
// src/shared + src/cli + src/main (nothing in the repo) and must turn src/shared/fanout-close-prs.test.ts red (one scenario per rule on the dummy fleet, the reaper, the live forge's argv, the audit counts). Controls: the unmutated copy
// passes with 0 skipped; every anchor resolves exactly once. ONE rig at a time (each mutant is one node test process).
// Run: node scripts/fanout-close-prs-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-close-prs-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureReport, linkRuntime } from './mutant-rig-copy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-close-prs.test.ts'];
const CP = 'src/shared/fanout-loop-close-prs.ts', LP = 'src/shared/fanout-loop.ts', RE = 'src/shared/fanout-loop-reaper.ts', AU = 'src/shared/fanout-audit.ts', LF = 'src/shared/fanout-loop-live-forge.ts';
const RULE = 'exit !== 0 && exit !== 4;';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // C1 — a run that ends parked / stopped / crashed closes the open PRs of its unmerged tickets
  ['M01-exit-closes-nothing', CP, [[RULE, 'false;']]],
  ['M02-loop-never-calls-the-close', LP, [['    await closePrs();\n  };', '    void closePrs;\n  };']]],
  ['M03-a-crash-closes-nothing', CP, [[RULE, 'exit !== 0 && exit !== 4 && exit !== 1;']]],
  ['M04-a-parked-exit-closes-nothing', CP, [[RULE, 'exit !== 0 && exit !== 4 && exit !== 3;']]],
  ['M05-failure-to-close-throws', CP, [['} catch (e) { out.failed.push(', '} catch (e) { throw e; out.failed.push(']]],
  ['M06-failure-not-journaled', CP, [['failed: out.failed.map((c) => c.n),', 'failed: [],']]],
  // C2 — the host's reaper closes the PRs of a loop that died
  ['M10-reaper-closes-nothing', RE, [['      if (forge) {', '      if (false as boolean && forge) {']]],
  ['M11-reaper-exit-not-closing', CP, [[RULE, 'exit !== 0 && exit !== 4 && exit !== -1;']]],
  ['M12-reaper-reason-lost', RE, [["step: 'reaper' }, -1, `loop-dead: no beat for ${Math.round(silentMs / 60_000)} min`)", "step: 'reaper' }, -1, 'dead')"]]],
  ['M13-reaper-journals-as-the-loop', RE, [["step: 'reaper' }, -1,", "step: 'finish' }, -1,"]]],
  // C3 — nothing to close: a merged run, a pause, a merged ticket, a PR already closed by a person
  ['M20-a-merged-run-closes', CP, [[RULE, 'exit !== 4;']]],
  ['M21-a-pause-closes', CP, [[RULE, 'exit !== 0;']]],
  ['M22-a-merged-ticket-is-closed', CP, [["|| t.status === 'merged' ||", '||']]],
  ['M23-a-closed-pr-is-closed-again', CP, [["if (p.state !== 'open') continue;", "if (false as boolean) continue;"]]],
  // C4 — the comment names the run and the reason, the branch is kept
  ['M30-comment-without-the-run', CP, [['run ${run} ended without', 'the run ended without']]],
  ['M31-comment-without-the-reason', CP, [["(${reason.replace(/\\s+/g, ' ').trim().slice(0, 160) || 'no reason given'})", '(no reason given)']]],
  ['M32-parked-ticket-loses-its-own-reason', CP, [["t.status === 'parked' && t.parked?.reason ? t.parked.reason : reason", 'reason']]],
  ['M33-close-posts-no-comment', CP, [['c.branch)); // a parked ticket says its OWN park reason', "c.branch).slice(0, 0)); // a parked ticket says its OWN park reason"]]],
  ['M34-live-close-drops-the-comment', LF, [["...(comment ? ['--comment', comment] : []), ...repoArgs]); // never", '...repoArgs]); // never']]],
  ['M35-live-close-deletes-the-branch', LF, [["...(comment ? ['--comment', comment] : []), ...repoArgs]); // never", "...(comment ? ['--comment', comment] : []), '--delete-branch', ...repoArgs]); // never"]]],
  // C5 — the journal says it, the audit counts it
  ['M40-journal-never-written', CP, [["phase: 'close-prs', reason:", "phase: 'close-prs-x', reason:"]]],
  ['M41-audit-misses-the-closed', AU, [['c.closed += list(e.closed).length;', 'void 0;']]],
  ['M42-audit-misses-the-failed', AU, [['c.failed += list(e.failed).length;', 'void 0;']]],
  ['M43-audit-misses-the-reaped', AU, [["if (str(e.step) === 'reaper') c.reaped++;", 'void 0;']]],
  ['M44-audit-prints-no-line', AU, [['if (!ticketScope && s.closedPrs) L.push(', 'if (false as boolean && s.closedPrs) L.push(']]],
  // C6 — a rerun reopens what the loop closed
  ['M50-reopen-counter-kept', CP, [['for (const c of out.closed) delete replaced[`reopen:${c.n}`];', 'void 0;']]],
  ['M51-reopen-counters-all-cleared', CP, [['for (const c of out.closed) delete replaced[`reopen:${c.n}`];', 'for (const k of Object.keys(replaced)) delete replaced[k];']]],
  // equivalent: the closing sentence of the comment
  ['E01-close-comment-closing-sentence', CP, [['; reopen this PR to continue.', '; reopen it to continue.']], 'equivalent'],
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
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300), report: () => failureReport(r.stdout || '', r.stderr || '') };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'close-prs-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  copyTree(path.join(REPO, 'src', 'shared'), path.join(dir, 'src', 'shared'));
  copyTree(path.join(REPO, 'src', 'cli'), path.join(dir, 'src', 'cli'));
  copyTree(path.join(REPO, 'src', 'main'), path.join(dir, 'src', 'main'));
  linkRuntime(REPO, dir);
  return dir;
};
let bad = 0;
try {
  const base = runTests(fresh('control'));
  const baseOk = base.fail === 0 && base.skipped === 0 && base.pass > 0 && base.pass === base.tests;
  console.log(`CONTROL unmutated: pass=${base.pass} fail=${base.fail} skipped=${base.skipped} -> ${baseOk ? 'CLEAN' : 'DIRTY'}`);
  if (!baseOk) { console.log(`CONTROL failures (rc=${base.rc}, tests=${base.tests}):\n${base.report()}\n${base.tail}`); process.exit(2); }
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
