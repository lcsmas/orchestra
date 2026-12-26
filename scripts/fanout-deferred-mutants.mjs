#!/usr/bin/env node
// #977 — mutation sweep of the Boucle DIFFÉRÉE: each mutant edits a COPY of src/ (nothing in the repo) and must turn a clause red — the HOLD clauses (src/shared/fanout-loop-deferred.test.ts: nothing starts before every condition holds, the wait is journaled / persisted / audited)
// or the SIDEBAR clauses (the phase read from the journal + the live process: fanout-loop-phase.test.ts, main/noagent-pane.test.ts, main/fanout-loop-phase-wiring.test.ts). Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-deferred-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-deferred-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-deferred.test.ts', 'src/shared/fanout-loop-phase.test.ts', 'src/main/noagent-pane.test.ts', 'src/main/fanout-loop-phase-wiring.test.ts'];
const DF = 'src/shared/fanout-loop-deferred.ts', LP = 'src/shared/fanout-loop.ts', AU = 'src/shared/fanout-audit.ts', LF = 'src/shared/fanout-loop-live-forge.ts';
const NP = 'src/shared/noagent-pane.ts', BW = 'src/shared/fanout-loop-wait.ts', MP = 'src/main/noagent-pane.ts', BP = 'src/renderer/components/FanoutLoopPhase.tsx';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // HOLD — a condition ignored: the hold clause fails
  ['M01-date-ignored', DF, [['const dateHeld = d.notBefore === null || nowMs >= Date.parse(d.notBefore);', 'const dateHeld = true;']]],
  ['M02-issues-ignored', DF, [['if (dateHeld && open.length === 0) {', 'if (dateHeld) {']]],
  ['M03-only-the-first-issue-read', DF, [['for (const n of d.afterClosed) {', 'for (const n of d.afterClosed.slice(0, 1)) {']]],
  ['M04-unreadable-issue-read-as-closed', DF, [["if (st !== 'closed') open.push(n);", "if (st === 'open') open.push(n);"]]],
  ['M05-date-waits-a-whole-check', DF, [['Math.min(i.checkMs ?? DEFER_CHECK_MS, untilDate)', 'i.checkMs ?? DEFER_CHECK_MS']]],
  ['M06-the-hold-is-not-entered', LP, [['if (held && !held.d.released) {', 'if (false as boolean && held && !held.d.released) {']]],
  // HOLD — the wait survives a kill
  ['M07-conditions-not-persisted', DF, [['  writeDeferred(i.home, i.run, d);\n  return { d, resumed: false };', '  return { d, resumed: false };']]],
  ['M08-restart-forgets-the-conditions', DF, [['    return { d: saved, resumed: true };', '    return null;']]],
  ['M09-other-flags-replace-the-held-ones', DF, [['if (hasAsk && (saved.notBefore !== asked.notBefore ||', 'if (false as boolean && hasAsk && (saved.notBefore !== asked.notBefore ||']]],
  ['M10-release-not-recorded', DF, [['writeDeferred(i.home, i.run, { ...d, released: i.now() });', 'void 0;']]],
  // HOLD — journal + audit
  ['M11-checks-not-journaled', DF, [["phase: 'check', reason: 'waiting'", "phase: 'x-check', reason: 'waiting'"]]],
  ['M12-audit-misses-the-release', AU, [["else if (ph === 'release') { d.released = true;", "else if (ph === 'release') { d.released = false;"]]],
  ['M13-audit-wait-is-not-measured', AU, [['d.waitedMs = Number(e.waitedMs) || (d.since ? Date.parse(e.ts) - Date.parse(d.since) : 0); }', 'd.waitedMs = 0; }']]],
  ['M14-audit-prints-no-line', AU, [['if (!ticketScope && s.deferred) L.push(', 'if (false as boolean && !ticketScope && s.deferred) L.push(']]],
  ['M15-live-forge-unreadable-is-closed', LF, [["catch { return null; } },\n", "catch { return 'closed'; } },\n"]]],
  // SIDEBAR — the phase read from the wrong source
  ['S01-liveness-from-nowhere', MP, [['phase: fanoutLoopPhase(c.board, running)', 'phase: fanoutLoopPhase(c.board, true)']]],
  ['S02-phase-of-a-board-with-no-journal', MP, [['phase: fanoutLoopPhase(c.board, running)', 'phase: fanoutLoopPhase(emptyBoard(), running)']]],
  ['S03-end-event-ignored', NP, [["if (b.end) return { kind: 'done',", "if (false as boolean && b.end) return { kind: 'done',"]]],
  ['S04-gone-process-not-stopped', NP, [["if (!running) return { kind: 'stopped', ...merged, text: 'arrêtée' };", ''] ]],
  ['S05-release-ignored', NP, [['if (d && !d.released) return', 'if (d) return']]],
  ['S06-merged-count-is-the-plan-size', NP, [["const ids = b.order.filter((id) => b.rows[id].state === 'merged');", 'const ids = [...b.order];']]],
  ['S07-met-date-still-shown', BW, [['if (c.notBefore && !unmet.dateHeld) parts.push', 'if (c.notBefore) parts.push']]],
  ['S08-check-not-folded', NP, [["else if (b.deferred && ph === 'check') {", "else if (b.deferred && ph === 'x-check') {"]]],
  ['S09-sidebar-poll-reads-the-log-too', MP, [['const t = opts?.phaseOnly ? null : await readTail(', 'const t = await readTail(']]],
  ['S10-row-asks-for-the-full-pane', BP, [['window.orchestra.noAgentPane(wsId, true)', 'window.orchestra.noAgentPane(wsId)']]],
  ['S11-every-workspace-asks', BP, [['useFanoutLoopPhase(w.noAgent === true ? w.id : null)', 'useFanoutLoopPhase(w.id)']]],
  // equivalent: the tone class of the note (the text is what is pinned)
  ['E01-note-tooltip-wording', BP, [['title={`Boucle — ${phase.text}`}', 'title={`Boucle: ${phase.text}`}']], 'equivalent'],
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
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...TESTS], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60_000 });
  const nn = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout)?.[1] ?? NaN);
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300) };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'deferred-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  copyTree(path.join(REPO, 'src'), path.join(dir, 'src'));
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
    if (kind === 'equivalent') { if (killed) bad++; console.log(`${killed ? 'UNEXPECTED-KILL' : 'SURVIVED (equivalent, expected)'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`); fs.rmSync(dir, { recursive: true, force: true }); continue; }
    if (!killed) bad++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
const real = MUTANTS.filter((m) => m[3] !== 'equivalent').length;
console.log(bad === 0 ? `MUTANTS: ${real}/${real} killed (+${MUTANTS.length - real} equivalent survived as predicted)` : `MUTANTS: ${bad} BAD of ${MUTANTS.length}`);
process.exit(bad === 0 ? 0 : 1);
