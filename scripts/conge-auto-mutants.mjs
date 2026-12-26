#!/usr/bin/env node
// #351 — mutation sweep of the reminder + the automatic Congé: each mutant edits a COPY of src/ and must turn the tests below red (one per rule). Control: the unmutated copy passes with 0 skipped.
// The sweep tests write the bus with the built CLI (dist-electron, linked, never mutated): build it first. Run: pnpm run test:conge-auto-mutants [--only M01,M07] [--check-anchors]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureReport, linkRuntime } from './mutant-rig-copy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/worker-release-auto.test.ts', 'src/main/worker-release-auto.test.ts', 'src/main/worker-release-auto-wiring.test.ts'];
// The host-process tests live with #350's: only its `#351` ones run here.
const HOST_TESTS = 'src/main/worker-release.test.ts';
const SH = 'src/shared/worker-release-auto.ts', SW = 'src/main/worker-release-auto.ts', LV = 'src/main/bus-liveness.ts', BV = 'src/cli/bus-verbs.ts', HO = 'src/main/worker-release-auto-host.ts', CO = 'src/main/worker-release.ts';

/** [id, [[file, from, to], …]] — `from` must occur exactly once in `file`. */
export const MUTANTS = [
  // the reminder
  ['M01-reminder-any-kind', [[SH, "if (i.kind !== 'worker_done') return null;", '']]],
  ['M02-reminder-any-reader', [[SH, 'ws.parentId !== i.reader || ', '']]],
  ['M03-reminder-uncovered', [[SH, 'if (workerReleaseRefusal(ws, i.lookup) !== null) return null;', '']]],
  ['M04-reminder-after-release', [[SH, " || ws.conge?.outcome === 'pending') return null;", ') return null;']]],
  ['M05-reminder-on-replay', [[BV, 'm.sequence > lot.freshAbove ? reminderOf(m) : null', 'reminderOf(m)']]],
  // 24 h
  ['M06-one-ms-late', [[SH, '< delayHours * 3_600_000', '<= delayHours * 3_600_000']]],
  ['M07-too-early', [[SH, '< delayHours * 3_600_000', '< (delayHours - 1) * 3_600_000']]],
  // dispatch / turn / question / descendant / Pause
  ['M08-dispatch-ignored', [[LV, 'AND d.sequence > wd.sequence', 'AND d.sequence > wd.sequence AND 0'], [SW, 'AND recipient = ? AND sequence > ? LIMIT 1', 'AND recipient = ? AND sequence > ? AND 0 LIMIT 1']]],
  ['M09-later-turn-ignored', [[SH, 'Math.max(f.doneAt, f.lastTurnAt ?? 0)', 'f.doneAt']]],
  ['M10-running-ignored', [[SH, "if (f.active) return 'turn';", '']]],
  ['M11-question-ignored', [[SW, 'return !!db.prepare(ASKED).get(ws.id);', 'return false;']]],
  ['M12-opened-gate-ignored', [[SW, 'if (db.prepare(OPENED).get(ws.id)) return true;', '']]],
  ['M29-addressed-gate-ignored', [[SW, 'if (openGatesForRecipientAllRuns(db, ws.id).length > 0) return true;', '']]],
  ['M30-app-waiting-ignored', [[SW, "if (ws.status === 'waiting') return true;", '']]],
  ['M31-queued-prompt-ignored', [[SW, "ws.status === 'running' || (ws.sdkPendingPrompts?.length ?? 0) > 0", "ws.status === 'running'"]]],
  ['M32-ask-keyed-on-own-run', [[SW, "q.sender = ? AND q.${OPEN_RUN}", "q.sender = ? AND q.run_id = q.sender AND q.${OPEN_RUN}"]]],
  ['M33-gate-keyed-on-own-run', [[SW, 'asked_by = ? AND resolved_at IS NULL', 'asked_by = ? AND run_id = asked_by AND resolved_at IS NULL']]],
  ['M34-reply-only-in-the-ask-run', [[SW, 'r.sequence > q.sequence AND r.thread_id', 'r.run_id = q.run_id AND r.thread_id']]],
  ['M13-descendant-ignored', [[SH, "if (f.unfinishedDescendant) return 'descendant';", '']]],
  ['M14-direct-children-only', [[SW, 'return liveDescendants(ws.id, d.workspaces()).some(', 'return d.workspaces().filter((w) => w.parentId === ws.id && !w.archived).some(']]],
  ['M26-archived-intermediate-hides', [[SW, 'return liveDescendants(ws.id, d.workspaces()).some(', 'return liveDescendants(ws.id, d.workspaces().filter((w) => !w.archived)).some(']]],
  ['M35-descendant-turn-ignored', [[SW, '(c) => activeTurn(c) || (', '(c) => (']]],
  ['M36-descendant-question-ignored', [[SW, 'waiting(db, c) || doneOf(d, db, c) === null', 'doneOf(d, db, c) === null']]],
  ['M37-descendant-command-ignored', [[SW, 'c.noAgent ? d.commandAlive(c) :', 'c.noAgent ? false :']]],
  // a pending host Congé is taken back
  ['M38-never-taken-back', [[CO, "if (lapsed(ws)) return setOutcome(id, 'cancelled', { congeWithdrawnAt: conge.at });", '']]],
  ['M39-taken-back-never-re-given', [[SH, 'conge.at !== withdrawnAt && ', '']]],
  ['M40-launcher-release-stays-the-hosts', [[CO, '!takeover && ', '']]],
  ['M41-lapse-ignores-off', [[SW, 'if (d.delayHours() <= 0) return true;', '']]],
  ['M42-lapse-ignores-a-turn', [[SW, 'if ((d.turnStartAt(ws) ?? 0) > (ws.conge?.at ?? 0)) return true;', '']]],
  ['M43-lapse-ignores-a-queued-prompt', [[SW, 'if (activeTurn(ws)) return true;', '']]],
  ['M44-lapse-ignores-a-question', [[SW, 'if (waiting(db, ws)) return true;\n  return', 'return']]],
  ['M45-lapse-ignores-descendants', [[SW, 'return unfinishedDescendant(d, db, ws);\n}\n\nfunction factsOf', 'return false;\n}\n\nfunction factsOf']]],
  ['M15-pause-ignored', [[SH, "if (f.paused) return 'pause';", '']]],
  // never finished, off, coverage, once per report
  ['M16-unfinished-released', [[SH, "if (f.doneAt === null) return 'not-finished';", '']]],
  ['M17-zero-is-not-off', [[SH, "if (delayHours <= 0) return 'off';", ''], [SW, 'if (delay <= 0 || !db) return [];', 'if (!db) return [];']]],
  ['M18-zero-normalized-to-default', [[SH, 'v >= 0 &&', 'v > 0 &&']]],
  ['M25-other-run-dispatch-ignored', [[SW, "AND recipient = ? AND sequence > ? LIMIT 1", "AND recipient = ? AND sequence > ? AND 0 LIMIT 1"]]],
  ['M27-sub-coordinator-not-in-run', [[SW, 'if (ws.parentId === runId) inRun++;', 'if (d.runIdOf(ws) === runId) inRun++;']]],
  ['M19-uncovered-archived', [[SH, "if (f.refusal !== null) return 'not-covered';", ''], [SW, 'if (!ws || ws.archived || workerReleaseRefusal(ws, d.getWorkspace) !== null) continue;', 'if (!ws || ws.archived) continue;']]],
  ['M20-re-given-after-unarchive', [[SH, ' || conge.at >= doneAt', '']]],
  ['M21-giver-not-host', [[SW, "d.giveWorkerRelease(id, 'host')", "d.giveWorkerRelease(id, id as 'host')"]]],
  ['M22-status-counts-released', [[SW, 'if (doneAt === null || workerReleaseAnswers(ws.conge, doneAt, ws.congeWithdrawnAt)) continue;', 'if (doneAt === null) continue;']]],
  // wiring
  ['M23-host-not-pause-gated', [[HO, "paused: (ws) => pauseRefusal(ws, 'auto') !== null,", 'paused: () => false,']]],
  ['M24-negative-delay-accepted', [[SH, ' && v >= 0', '']]],
  // killed only by the real-host tests
  ['M28-host-reads-the-wrong-run', [[HO, 'runIdOf: (ws) => resolveWaveRunId(ws),', 'runIdOf: (ws) => ws.id,']]],
];

const count = (src, s) => src.split(s).length - 1;
function anchorsOk() {
  let bad = 0, total = 0;
  for (const m of MUTANTS) for (const [file, from] of m[1]) {
    total++;
    const n = count(fs.readFileSync(path.join(REPO, file), 'utf8'), from);
    if (n !== 1) { bad++; console.log(`ANCHOR-BAD ${m[0]}: ${file} matches ${n}× (need exactly 1): ${JSON.stringify(from.slice(0, 80))}`); }
  }
  console.log(`ANCHORS: ${total - bad}/${total} resolve exactly once`);
  return bad === 0;
}
if (args.includes('--check-anchors')) process.exit(anchorsOk() ? 0 : 1);
if (!anchorsOk()) process.exit(2);
if (!fs.existsSync(path.join(REPO, 'dist-electron', 'cli.js'))) { console.log('dist-electron/cli.js not built — run `pnpm run build:cli`'); process.exit(2); }

function nodeTest(dir, argv) {
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...argv], {
    cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 300_000, env: { ...process.env, CONGE_UNTIL_MS: '8000' },
  });
  const nn = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout)?.[1] ?? NaN);
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300), report: () => failureReport(r.stdout || '', r.stderr || '') };
}
/** `quick`: stop at the fast tests when they already fail; a mutant they miss (and the control) also runs the real-host ones. */
function runTests(dir, quick = false) {
  const a = nodeTest(dir, TESTS);
  if (quick && a.fail > 0) return a;
  const b = nodeTest(dir, ['--test-name-pattern=^#351', HOST_TESTS]);
  const sum = (k) => a[k] + b[k];
  return { rc: a.rc || b.rc, pass: sum('pass'), fail: sum('fail'), skipped: sum('skipped'), tests: sum('tests'), tail: a.tail + b.tail, report: () => `${a.report()}\n${b.report()}` };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'conge-auto-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  for (const d of ['src', 'scripts/testkit']) fs.cpSync(path.join(REPO, d), path.join(dir, d), { recursive: true });
  for (const f of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(REPO, f), path.join(dir, f));
  fs.symlinkSync(path.join(REPO, 'dist-electron'), path.join(dir, 'dist-electron'));
  linkRuntime(REPO, dir);
  return dir;
};
let bad = 0;
try {
  const base = runTests(fresh('control'));
  const baseOk = base.fail === 0 && base.skipped === 0 && base.pass > 0 && base.pass === base.tests;
  console.log(`CONTROL unmutated: pass=${base.pass} fail=${base.fail} skipped=${base.skipped} -> ${baseOk ? 'CLEAN' : 'DIRTY'}`);
  if (!baseOk) { console.log(`CONTROL failures (rc=${base.rc}, tests=${base.tests}):\n${base.report()}\n${base.tail}`); process.exit(2); }
  for (const m of MUTANTS) {
    const [id] = m;
    if (only && !only.has(id.split('-')[0])) continue;
    const dir = fresh(id);
    for (const [file, from, to] of m[1]) {
      const target = path.join(dir, file);
      const src = fs.readFileSync(target, 'utf8');
      if (count(src, from) !== 1) throw new Error(`PATTERN-GONE ${id}: ${file}: ${JSON.stringify(from.slice(0, 70))}`);
      fs.writeFileSync(target, src.replace(from, () => to));
    }
    const r = runTests(dir, true);
    const killed = r.fail > 0;
    if (!killed) bad++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${id.padEnd(36)} fail=${r.fail}/${r.tests}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
console.log(bad === 0 ? `MUTANTS: all killed (${only ? only.size : MUTANTS.length})` : `MUTANTS: ${bad} BAD of ${MUTANTS.length}`);
process.exit(bad === 0 ? 0 : 1);
