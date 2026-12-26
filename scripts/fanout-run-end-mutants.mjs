#!/usr/bin/env node
// #788 — mutation sweep of "when a run ends its members stop, the host never wakes a member of an ended run": each mutant edits a COPY of src/shared + src/cli + src/main (nothing in the repo) and must turn
// src/shared/fanout-run-end.test.ts + src/cli/fanout-audit-after-end.test.ts (one scenario per rule on the dummy fleet, the host op, the wake decision, the audit counts) red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-run-end-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-run-end-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { failureReport, linkRuntime } from './mutant-rig-copy.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-run-end.test.ts', 'src/cli/fanout-audit-after-end.test.ts', 'src/main/run-end-wake.test.ts'];
const LP = 'src/shared/fanout-loop.ts', HO = 'src/shared/fanout-acceptance-host.ts', BW = 'src/shared/bus-wake.ts', AE = 'src/shared/fanout-after-end.ts', AU = 'src/shared/fanout-audit.ts', BR = 'src/shared/fanout-implementer-brief.ts', RO = 'src/shared/fanout-loop-roles.ts', DU = 'src/shared/fanout-loop-dummy.ts', RE = 'src/shared/fanout-loop-reaper.ts', SD = 'src/shared/fanout-loop-side.ts', RC = 'src/main/bus-run-close.ts', IX = 'src/main/host-services.ts', WS = 'src/main/workspaces.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // R1 — whatever the exit, every member is stopped and the run is marked ended
  ['M01-exit-releases-nobody', LP, [["await endMembers(exit, reason ?? (exit === 0 ? 'all-settled' : 'exit'));", "void endMembers;"]]],
  ['M02-a-crash-releases-nobody', LP, [["if (!(e instanceof LoopKilled)) await endMembers(1, `crashed:", "if (false as boolean) await endMembers(1, `crashed:"]]],
  ['M03-a-rerun-never-reopens-the-run', LP, [["try { await deps.fleet.beginRun?.(back); }", "try { void back; }"]]],
  ['M04-ended-mark-never-kept', LP, [["withLoop(cur!, { ...cur!.loop, ended: { at, exit, members:", "withLoop(cur!, { ...cur!.loop, endedX: { at, exit, members:"]]],
  ['M05-ended-mark-kept-on-the-next-run', LP, [["updateLoopState(deps.home, deps.run, (cur) => { const { ended: _e, ...rest } = cur!.loop; return withLoop(cur!, rest); });", "void 0;"]]],
  ['M06-journal-says-nothing-left', LP, [["released: members.filter((m) => m.archived).map((m) => m.ws), left, ts: at", "released: members.map((m) => m.ws), left: [], ts: at"]]],
  ['M07-host-never-archives', RE, [["if (deps.isLive(ws)) { try { await deps.archive(ws); archived = true; }", "if (false as boolean) { try { await deps.archive(ws); archived = true; }"]]],
  ['M08-host-never-marks-the-run-ended', RE, [["if (deps.closeRun) { try { deps.closeRun(run); closed = true; }", "if (false as boolean) { try { deps.closeRun!(run); closed = true; }"]]],
  ['M09-host-releases-implementers-only', RE, [["for (const r of [t.review?.reviewer?.id, ...(t.review?.briefs ?? []).map((b) => b.reviewer)]) if (r && !who.has(r)) who.set(r, { role: 'reviewer', ticket });", "void 0;"]]],
  ['M10-host-says-a-stuck-member-is-stopped', RE, [["dir: deps.transcriptDirOf?.(ws) ?? null, archived, live: deps.isLive(ws) });", "dir: deps.transcriptDirOf?.(ws) ?? null, archived, live: false });"]]],
  ['M11-host-reopens-nothing', HO, [["if (deps.reopenRun) deps.reopenRun(run);", "void 0;"]]],
  ['M12-end-op-needs-no-voucher', HO, [["if (input.op === 'end' || input.op === 'begin' || input.op === 'live' ||", "if (input.op === 'live' ||"]]],
  // R1 (continued) — a pause keeps the members; a killed loop is ended by the host's reaper; the reconcile never reopens an ended run
  ['M13-a-pause-releases-the-members', LP, [["if (exit === 4) { // a pause is made to be resumed", "if (false as boolean) { // a pause is made to be resumed"]]],
  ['M14-pause-beat-not-marked', LP, [["writeBeat(deps.home, deps.run, deps.now(), true);", "writeBeat(deps.home, deps.run, deps.now(), false);"]]],
  ['M15-loop-never-beats', LP, [["const beat = (): void => { try { writeBeat(deps.home, deps.run, deps.now()); }", "const beat = (): void => { try { void 0; }"]]],
  ['M16-reaper-ignores-the-dead-delay', RE, [["if (!(silentMs >= (deps.deadMs ?? LOOP_DEAD_MS))) continue;", "if (false as boolean) continue;"]]],
  ['M17-reaper-ends-a-paused-loop', RE, [["if (!beat || beat.paused) continue;", "if (!beat) continue;"]]],
  ['M18-reaper-ends-an-ended-run-again', RE, [["if (!st || st.loop.ended || pausedOf(st)) continue;", "if (!st || pausedOf(st)) continue;"]]],
  ['M19-reaper-ends-a-paused-state', RE, [["if (!st || st.loop.ended || pausedOf(st)) continue;", "if (!st || st.loop.ended) continue;"]]],
  ['M20-reaper-never-journals', RE, [["kind: 'end', phase: 'release', reason: `loop-dead:", "kind: 'end', phase: 'release-x', reason: `loop-dead:"]]],
  ['M21-reaper-never-marks-ended', RE, [["{ ...cur!.loop, ended: { at, exit: -1,", "{ ...cur!.loop, endedX: { at, exit: -1,"]]],
  ['M22-audit-misses-the-reaped', AU, [["if (str(e.reason).startsWith('loop-dead')) r.reaped++;", "void 0;"]]],
  ['M23-audit-misses-the-kept', AU, [["else if (e.phase === 'kept') {", "else if (false as boolean) {"]]],
  ['M24-reconcile-reopens-an-ended-run', RC, [["if (keepClosed?.(r.id)) continue;", "void 0;"]]],
  ['M25-reconcile-not-told-which-runs-ended', WS, [["(run) => { try { return readLoopState(orchestraHome(), run)?.loop.ended != null; } catch { return false; } });", "() => false);"]]],
  ['M26-reaper-never-started', IX, [["try { startFanoutLoopReaper(); } catch", "try { void 0; } catch"]]],
  // R2 — never a wake for a lot every message of which a `check` showed (0 new); the #183 bound stays for the rest
  ['M20-bound-wakes-a-shown-lot', BW, [["const batchBoundEligible = batchPending && hasUnacked && !shownNotAcked;", "const batchBoundEligible = batchPending && hasUnacked;"]]],
  ['M21-bound-never-wakes-an-unshown-lot', BW, [["const shownNotAcked = pending.wakeSummary !== undefined && pending.wakeSummary.newCount === 0;", "const shownNotAcked = pending.wakeSummary !== undefined;"]]],
  ['M22-bound-read-without-a-summary', BW, [["const shownNotAcked = pending.wakeSummary !== undefined && pending.wakeSummary.newCount === 0;", "const shownNotAcked = pending.wakeSummary === undefined || pending.wakeSummary.newCount === 0;"]]],
  ['M23-shown-lot-said-as-the-plain-latch', BW, [["unackedThroughSeq ?? 0) > 0 ? 'lot-shown' : 'already-woken' };", "unackedThroughSeq ?? 0) > 0 ? 'already-woken' : 'already-woken' };"]]],
  // R3 — the wake text shows the ack command; the briefs say to ack
  ['M30-wake-drops-the-ack-line', BW, [["return [...order, WAKE_ACK_LINE].join('\\n');", "return order.join('\\n');"]]],
  ['M31-ack-line-breaks-the-wake-order', BW, [["if (rest.length > 0 && isWakeAckLine(rest[rest.length - 1])) rest.pop();", "void 0;"]]],
  ['M32-ack-line-read-as-a-run', BW, [[".filter((l) => !WAKE_SUMMARY_RE.test(l.trim()) && !isWakeAckLine(l))", ".filter((l) => !WAKE_SUMMARY_RE.test(l.trim()))"]]],
  ['M33-brief-does-not-say-to-ack', BR, [["'- A wake that says `lot pending`: run the `orchestra bus check --run <run>` it names, act on the NEW messages, then `orchestra bus ack <lot-id>` (the id `check` prints) — also when nothing in the lot was new. A lot you do not ack is a lot the host orders again.', // #788 rule 3", "// #788 rule 3 dropped"]]],
  ['M34-implementer-role-does-not-say-to-ack', RO, [["- A wake that says ¤lot pending¤: run the ¤orchestra bus check --run <run>¤ it names, act on the NEW messages, then ¤orchestra bus ack <lot-id>¤ (the id ¤check¤ prints) — also when nothing in the lot was new. A lot you do not ack is a lot the host orders again.\n<!--sw", "<!--sw"]]],
  ['M35-reviewer-role-does-not-say-to-ack', RO, [["## The wake\nA wake that says ¤lot pending¤: run the ¤orchestra bus check --run <run>¤ it names, act on the NEW messages, then ¤orchestra bus ack <lot-id>¤", "## The wake\nA wake that says ¤lot pending¤: run the ¤orchestra bus check --run <run>¤ it names, act on the NEW messages, then ¤orchestra bus check¤"]]],
  // R4 — the audit reports what each member did after the end
  ['M40-counts-rows-before-the-end', AE, [["if (!Number.isFinite(at) || at <= afterMs) continue;", "if (!Number.isFinite(at)) continue;"]]],
  ['M41-counts-a-streamed-message-twice', AE, [["if (n > prev) { tokens += n - prev; seen.set(key, n); }", "{ tokens += n; seen.set(key, n); }"]]],
  ['M42-counts-a-tool-result-as-a-turn', AE, [["Array.isArray(c) && c.some((b) => (b as { type?: unknown })?.type === 'text')", "Array.isArray(c)"]]],
  ['M43-unmeasured-read-as-zero', AE, [["if (!files.length) { out.unmeasured.push(m.ws); continue; }", "if (!files.length) { continue; }"]]],
  ['M44-still-live-not-named', AE, [["stillLive: ended.members.filter((m) => m.live).map((m) => m.ws),", "stillLive: [],"]]],
  ['M45-audit-misses-members-left-live', AU, [["r.left += list(e.left).length;", "void 0;"]]],
  ['M46-audit-drops-the-after-end', AU, [["if (i.afterEnd) s.afterEnd = i.afterEnd;", "void 0;"]]],
  ['M47-audit-prints-no-after-end-line', AU, [["if (!ticketScope && s.afterEnd) L.push(", "if (false as boolean && s.afterEnd) L.push("]]],
  ['M48-verb-never-reads-the-ended-mark', 'src/cli/fanout-audit.ts', [["if (ended) afterEnd = afterEndOf(ended);", "void 0;"]]],
  // equivalent: the wording of the release line the loop prints
  ['E01-release-log-wording', LP, [["run over (exit ${exit}):", "run is over (exit ${exit}):"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ci-missing-mutants-'));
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
