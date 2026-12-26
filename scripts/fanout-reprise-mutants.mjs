#!/usr/bin/env node
// #756 — mutation sweep of "after a host Pause": each mutant edits a COPY of src/shared + src/cli + src/main (nothing in the repo) and must turn src/shared/fanout-loop-resume.test.ts, src/main/pause-resume-turn.test.ts or the wiring pins of
// src/main/fanout-acceptance-wiring.test.ts red. One rule per group: 1 the Reprise starts ONE turn for each interrupted member, 2 a live container is not work, 3 a turn ended « waiting for a job » with no job reads idle, 4 the audit counts the
// Pauses the host lifted. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE. ONE rig at a time (each mutant is one node test process).
// Run: node scripts/fanout-reprise-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-reprise-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureReport, linkRuntime } from './mutant-rig-copy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-resume.test.ts', 'src/main/pause-resume-turn.test.ts', 'src/main/fanout-acceptance-wiring.test.ts'];
const RT = 'src/shared/pause-resume-turn.ts', PR = 'src/main/pause-resume.ts', PT = 'src/main/pause-trap.ts', PH = 'src/main/pause-trap-host.ts', PJ = 'src/main/pause-journal.ts', WI = 'src/main/fanout-acceptance-wiring.ts', HO = 'src/shared/fanout-acceptance-host.ts', DE = 'src/shared/fanout-loop-deliver.ts', ID = 'src/shared/fanout-loop-idle.ts', LF = 'src/shared/fanout-loop-live-fleet.ts', AU = 'src/shared/fanout-audit.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // rule 1 — the Reprise starts ONE turn for each member the Pause interrupted
  ['M01-no-turn-counts-as-interrupted', RT, [["interrupts.some((i) => interruptKind(i) === 'aborted')", "interrupts.some((i) => false && interruptKind(i) === 'aborted')"]]],
  ['M02-the-sweep-starts-no-turn', PR, [["            if (!deps.resumeTurn) break;\n", "            break;\n"]]],
  ['M03-idle-members-restarted-too', PR, [["if (host && wasInterrupted(db, carrierRunId, pausedAt, row.wsId, pauseRecords.get(row.wsId) ?? null))", "if (host)"]]],
  ['M04-a-coordinator-release-restarts-too', PR, [["if (host && wasInterrupted(db, carrierRunId, pausedAt, row.wsId, pauseRecords.get(row.wsId) ?? null))", "if (wasInterrupted(db, carrierRunId, pausedAt, row.wsId, pauseRecords.get(row.wsId) ?? null))"]]],
  ['M05-the-turn-lacks-the-consigne', RT, [["    resumeBrief,\n  ].join('\\n');", "  ].join('\\n');"]]],
  ['M06-a-failed-start-is-thrown', PR, [["void deps.resumeTurn({ run: c.id, wsId: t.wsId, text: t.text }).catch((e) => deps.warn?.(`reprise sweep: resume turn of ${t.wsId} failed`, e));", "void deps.resumeTurn({ run: c.id, wsId: t.wsId, text: t.text });"]]],
  ['M07-the-turn-skips-admission', PH, [["(await wakeHeldForMemory(ws, deliver, { site: 'pause-resume', reenters: false })) ? 'held' : await deliver()", "(await deliver())"]]],
  ['M08-the-trap-drops-the-resume-dep', PT, [["...(deps.resumeTurn ? { resumeTurn: (i) => deps.resumeTurn!(i) } : {}), info:", "info:"]]],
  ['M09-the-turn-is-not-journaled', PH, [["journalResumeTurn(orchestraHome(), run, wsId, out);", "void out;"]]],
  // rule 4 — the Pauses the host lifted are recorded, and the audit counts them
  ['M10-the-lift-records-nothing', PR, [["try { resumeEndedSink(ended); }", "try { void ended; }"]]],
  ['M11-interrupted-not-counted', PR, [["const interrupted = roster.filter((r) => wasInterrupted(db, carrierRunId, pausedAt, r.wsId, pauseRecords.get(r.wsId) ?? null)).length;", "const interrupted = 0;"]]],
  ['M12-journal-written-for-any-run', PJ, [["if (isLoopRun(home, p.runId)) journalFromVerb(home, p.runId,", "journalFromVerb(home, p.runId,"]]],
  ['M13-sink-not-registered', PH, [["setResumeEndedSink((p) => journalPauseEnded(orchestraHome(), p)); // #756 rule 4", "void 0; // #756 rule 4"]]],
  ['M14-motive-always-host', RT, [["return by.startsWith('host:') ? by.slice('host:'.length) || 'host' : 'coordinator';", "return 'host';"]]],
  ['M15-audit-ignores-the-host-pause', AU, [["      case 'pause-record': {", "      case 'pause-record': break; {"]]],
  ['M16-audit-length-not-summed', AU, [["h.ms += ms;", "h.ms += 0;"]]],
  ['M17-audit-ignores-resume-turns', AU, [["      case 'resume-turn': {", "      case 'resume-turn': break; {"]]],
  // rule 2 — a live container is not work
  ['M18-container-counts-as-work', DE, [["const proc = why === 'process' ? why : null;", "const proc = why;"]]],
  ['M19-container-reading-not-journaled', DE, [["held > 0 ? 'container-not-work' : null", "null"]]],
  ['M20-host-reports-containers-as-work', WI, [["  if (sdkHasBackgroundTasks(id)) return 'process';\n", "  if (sdkHasBackgroundTasks(id)) return 'process';\n  if ((getContainerAccounting().countByWorkspace.get(id) ?? 0) > 0) return 'container' as never;\n"]]],
  // rule 3 — a turn ended « waiting for a job » with no job behind it reads idle
  ['M21-ended-running-never', ID, [["return i.now - since >= STALE_RUNNING_MS ? i.now - since : null;", "return null;"]]],
  ['M22-recent-stream-ignored', ID, [["const since = Math.max(i.turnEndedAt, i.lastStreamMessageAt ?? 0);", "const since = i.turnEndedAt;"]]],
  ['M23-turn-in-flight-ignored', ID, [["i.gateHeld !== false || ", ""]]],
  ['M24-idle-reading-ignores-stale', ID, [["const stale = i.status === 'running' && typeof i.endedRunningMs === 'number';", "const stale = false;"]]],
  ['M25-ended-running-not-journaled', DE, [["ctx.deps.fleet.idleVia?.(ws) === 'ended-running' ? 'ended-running' :", "false ? 'ended-running' :"]]],
  ['M26-host-op-drops-via', HO, [["...(via && Object.keys(via).length ? { via } : {}), ", ""]]],
  ['M27-live-fleet-ignores-via', LF, [["idleVia: (ws) => (liveSet.has(ws) ? viaOf.get(ws) ?? null : null),", "idleVia: () => null,"]]],
  ['M28-wiring-ignores-the-session-clock', WI, [["const endedRunningMs = endedRunning({", "const endedRunningMs = null as number | null; void ({"]]],
  // equivalent: the journal's `step` label — nothing reads it
  ['E01-journal-step-label', PJ, [["'host:reprise', pauseRecordEvent(p), now);", "'host:pause', pauseRecordEvent(p), now);"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'reprise-mutants-'));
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
