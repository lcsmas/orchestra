#!/usr/bin/env node
// #1014 — mutation sweep of the Avis de fin de boucle (the mail the agent that launched a Boucle gets when it stops for good): each mutant edits a COPY of src/shared + src/cli + src/main (nothing in the repo) and must turn
// src/shared/fanout-end-notice.test.ts, src/main/fanout-end-notice-wiring.test.ts or src/shared/fanout-run-skill.test.ts red (one scenario per rule: who is told and by whom, which ends tell, a pause tells nothing, nobody to tell, once per end,
// the journal and the audit, the skill text). Controls: the unmutated copy passes with 0 skipped; every anchor resolves exactly once. ONE rig at a time (each mutant is one node test process).
// Run: node scripts/fanout-end-notice-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-end-notice-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureReport, linkRuntime } from './mutant-rig-copy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-end-notice.test.ts', 'src/main/fanout-end-notice-wiring.test.ts', 'src/shared/fanout-run-skill.test.ts'];
const EN = 'src/shared/fanout-loop-end-notice.ts', RE = 'src/shared/fanout-loop-reaper.ts', HO = 'src/shared/fanout-acceptance-host.ts', LP = 'src/shared/fanout-loop.ts', LF = 'src/shared/fanout-loop-live-fleet.ts', AU = 'src/shared/fanout-audit.ts';
const CL = 'src/cli/fanout-run.ts', MH = 'src/main/fanout-end-notice-host.ts', NA = 'src/main/noagent.ts', WS = 'src/main/workspaces.ts', MW = 'src/main/fanout-acceptance-wiring.ts', SK = 'src/shared/fanout-run-skill.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // N1 — who is told, by whom, at which ends
  ['M01-fallback-recipient', EN, [['const to = deps.parentOf(run);', "const to = deps.parentOf(run) ?? 'fallback-ws';"]]],
  ['M02-sender-is-the-recipient', EN, [['deps.post({ to, sender: run,', 'deps.post({ to, sender: to,']]],
  ['M03-not-a-status-mail', MH, [["recipient: to, kind: 'status', body }", "recipient: to, kind: 'dispatch', body }"]]],
  ['M04-the-end-op-never-tells', HO, [['closeRun: deps.closeRun, notice: noticeOf(deps) }, how);', 'closeRun: deps.closeRun }, how);']]],
  ['M05-endRunMembers-never-tells', RE, [['if (how && deps.notice) {', 'if (false as boolean && how && deps.notice) {']]],
  ['M06-exit-code-not-sent', LF, [['{ exit: how.exit, reason: how.reason.slice(0, 300) }', '{ reason: how.reason.slice(0, 300) }']]],
  ['M07-loop-gives-the-host-no-how', LP, [['deps.fleet.endRun({ exit: toldExit ?? exit, reason })', 'deps.fleet.endRun()']]],
  ['M08-reaper-gives-no-how', RE, [["const r = await endRunMembers(run, deps, { kind: 'loop-dead', reason: `no beat for ${Math.round(silentMs / 60_000)} min` });", 'const r = await endRunMembers(run, deps);']]],
  ['M09-deferred-never-told', RE, [['if (!d || d.released || readEndNotice(deps.home, run)) continue;', 'continue;']]],
  ['M10-released-deferral-reaped', RE, [['if (!d || d.released || readEndNotice(deps.home, run)) continue;', 'if (!d || readEndNotice(deps.home, run)) continue;']]],
  ['M11-deferred-told-again-and-again', RE, [['if (!d || d.released || readEndNotice(deps.home, run)) continue;', 'if (!d || d.released) continue;']]],
  ['M12-a-live-deferral-is-reaped', RE, [['const d = silent < (deps.deadMs ?? LOOP_DEAD_MS) ? null : readDeferred(deps.home, run);', 'const d = readDeferred(deps.home, run);']]],
  ['M13-the-reaper-no-longer-ends-the-state-less', RE, [["      if (!st) { // #1014:", "      if (false as boolean) { // #1014:"]]],
  ['M13b-state-less-reap-closes-the-bus-run', RE, [['endRunMembers(run, { ...deps, closeRun: undefined },', 'endRunMembers(run, deps,']]],
  ['M14-cli-never-tells', CL, [["try { await host({ op: 'notice',", "try { await Promise.resolve({ op: 'notice',"]]],
  ['M15-cli-tells-an-unvouched-caller', CL, [["if (!host || !caller || args.includes('--scenario')) return;", "if (!host || args.includes('--scenario')) return;"]]],
  ['M16-cli-tells-for-the-dummy', CL, [["if (!host || !caller || args.includes('--scenario')) return;", 'if (!host || !caller) return;']]],
  ['M17-lost-notice-changes-the-refusal', CL, [['catch { /* the refusal itself is the exit; a lost notice never changes it */ }', 'catch (err) { throw err; }']]],
  ['M18-host-notice-op-unvouched', HO, [["if (!caller || caller !== run || !deps.vouches || !deps.vouches(caller, str(input.key))) return { ok: false, error: `[notice-caller]", "if (false as boolean) return { ok: false, error: `[notice-caller]"]]],
  ['M19-host-notice-op-refusal-text-lost', HO, [["kind: 'refused', reason: typeof input.reason === 'string' ? input.reason : 'refused' }", "kind: 'refused', reason: 'refused' }"]]],
  // N1 — the human's archive / delete of a running Boucle
  ['M20-stop-told-when-not-running', EN, [['if (!i.wasRunning || ', 'if (']]],
  ['M21-ended-boucle-told-again-at-the-stop', EN, [['if (st?.loop.ended) return null;', 'void 0;']]],
  ['M22-waiting-boucle-said-as-plain-stop', EN, [['waiting = !!d && !d.released;', 'waiting = false;']]],
  ['M23-running-read-after-the-stop', NA, [['const wasRunning = noAgentRunner().running(id);\n      await noAgentRunner().stop(id);', 'await noAgentRunner().stop(id);\n      const wasRunning = noAgentRunner().running(id);']]],
  ['M24-delete-says-archived', WS, [["await stopNoAgentCommand(id, 'deleted');", 'await stopNoAgentCommand(id);']]],
  ['M25-stop-never-tells', NA, [['noticeFanoutLoopStopped(id, by, wasRunning);', 'void 0;']]],
  ['M26-archived-parent-is-told', MH, [['return parent && !parent.archived ? parent.id : null;', 'return parent ? parent.id : null;']]],
  ['M26b-an-agent-workspace-has-a-launcher', MH, [['ws?.noAgent === true ? coordinatorOf(', 'ws ? coordinatorOf(']]],
  ['M27-reaper-not-wired-to-the-notice', MW, [['notice: noticeOf(endNoticeDeps()),', '']]],
  ['M28-host-route-without-a-launcher', MW, [['parentOf: launcherOf, // #1014', '// #1014']]],
  // N2 — a pause is no end
  ['M30-a-pause-tells', LP, [['    if (exit === 4) { // a pause is made to be resumed', '    if (exit === 44) { // a pause is made to be resumed']]],
  // N3 — nobody to tell, a bus that refuses
  ['M40-no-recipient-told-again', EN, [["writeEndNotice(deps.home, run, { at, outcome: 'no-recipient', to: null });", 'void 0;']]],
  ['M41-failed-post-counts-as-told', EN, [["return 'failed'; // no mark: the next look at this end (the reaper) tries again", "writeEndNotice(deps.home, run, { at, outcome: 'sent', to }); return 'failed';"]]],
  ['M42-failed-post-never-journaled', EN, [["journal('failed', { error:", "void ({ error:"]]],
  // N4 — once per end, a new end after a relaunch
  ['M50-mark-never-written', EN, [["writeEndNotice(deps.home, run, { at, outcome: 'sent', to });", 'void 0;']]],
  ['M51-mark-never-read', EN, [["if (readEndNotice(deps.home, run)) return 'already';", 'void 0;']]],
  ['M52-clear-does-nothing', EN, [['try { fs.rmSync(endNoticeFile(home, run), { force: true }); }', 'try { void 0; }']]],
  ['M53-loop-start-keeps-the-mark', LP, [['clearEndNotice(deps.home, deps.run); // #1014', 'void 0; // #1014']]],
  ['M54-cli-start-keeps-the-mark', CL, [['clearEndNotice(homeOf(deps.env), deps.vouchedCaller.trim());', 'void 0;']]],
  // N5 — the journal says it, the audit shows it
  ['M60-journal-never-written', EN, [["kind: 'end-notice', reason: outcome,", "kind: 'skip', reason: outcome,"]]],
  ['M61-audit-misses-the-sent', AU, [['n.sent++; n.to = str(e.to) || n.to;', 'void 0;']]],
  ['M62-audit-misses-no-recipient', AU, [["else if (e.outcome === 'no-recipient') n.noRecipient++;", 'else if (false as boolean) n.noRecipient++;']]],
  ['M63-audit-prints-no-line', AU, [['if (!ticketScope && s.endNotice) L.push(', 'if (false as boolean && s.endNotice) L.push(']]],
  // the three lines
  ['M70-body-without-the-audit-command', EN, [['Detail: orchestra fanout audit ${run}', 'Detail: see the journal']]],
  ['M71-body-without-the-merged-tickets', EN, [["(${state.merged.join(', ')})", '']]],
  ['M72-body-without-the-parked-reason', EN, [['${p.ticket}: ${clip(p.reason, 80)}', '${p.ticket}']]],
  ['M73-a-parked-exit-reads-as-merged', EN, [["if (how.exit === 3) return 'ended with at least one parked ticket';", "if (how.exit === 3) return 'every ticket merged';"]]],
  ['M74-refusal-reason-lost', EN, [["case 'refused': return `refused before it started (${clip(how.reason, 300)})`;", "case 'refused': return 'refused before it started';"]]],
  ['M75-body-keeps-newlines', EN, [["const clip = (s: string, n: number): string => { const x = s.replace(/\\s+/g, ' ').trim();", 'const clip = (s: string, n: number): string => { const x = s;']]],
  // the skill
  ['M80-skill-without-the-section', SK, [['## 5. The Avis de fin de boucle', '## 5. Later']]],
  ['M81-skill-lets-the-launcher-act', SK, [['relaunch nothing, touch no parked ticket and message no member unless the human asks', 'relaunch what is parked']]],
  ['M82-skill-says-no-notice-comes', SK, [['When the Boucle stops, the host tells you (§ 5).', 'Nothing more will come.']]],
  // equivalent: what the log says
  ['E01-sent-log-line', EN, [['end notice sent to ${to}`);', 'end notice delivered to ${to}`);']], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'end-notice-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  copyTree(path.join(REPO, 'src', 'shared'), path.join(dir, 'src', 'shared'));
  copyTree(path.join(REPO, 'src', 'cli'), path.join(dir, 'src', 'cli'));
  copyTree(path.join(REPO, "src", "main"), path.join(dir, "src", "main"));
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
