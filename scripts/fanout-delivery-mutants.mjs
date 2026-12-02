#!/usr/bin/env node
// #747 — mutation sweep of "a loop order reaches its member": each mutant edits a COPY of src/shared + src/cli + src/main (nothing in the repo) and must turn src/shared/fanout-loop-delivery.test.ts (+ the wiring pins of
// src/main/fanout-acceptance-wiring.test.ts) red. One rule per case: 1 the order goes in the member's prompt, 2 the turn clock is the session's own, 3 a member with a live job / container is working, 4 no "no turn" inside the host's wake window.
// Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE. ONE rig at a time (each mutant is one node test process).
// Run: node scripts/fanout-delivery-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-delivery-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-delivery.test.ts', 'src/main/fanout-acceptance-wiring.test.ts'];
const LF = 'src/shared/fanout-loop-live-fleet.ts', HO = 'src/shared/fanout-acceptance-host.ts', DE = 'src/shared/fanout-loop-deliver.ts', TC = 'src/shared/turn-clock.ts', ID = 'src/shared/fanout-loop-idle.ts', LP = 'src/shared/fanout-loop.ts', AU = 'src/shared/fanout-audit.ts', SD = 'src/main/agent-sdk.ts', WI = 'src/main/fanout-acceptance-wiring.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // case 1 — the order goes IN THE MEMBER'S PROMPT through the host; the bus is only the fallback
  ['M01-order-never-in-the-prompt', LF, [["if (d === 'sent' || d === 'held') return { path: 'prompt'", "if (false as boolean) return { path: 'prompt'"]]],
  ['M02-no-bus-fallback', LF, [["      const seq = await say(ws, text);\n      if (seq !== undefined) lastSeq.set(ws, seq);\n      return { path: 'bus', ok: true, why, ...(seq !== undefined ? { seq } : {}) };", "      return { path: 'bus', ok: true, why };"]]],
  ['M03-dead-member-started', HO, [["!ofRun.has(id) ? 'refused' : !live(id) ? 'dead' :", "!ofRun.has(id) ? 'refused' :"]]],
  ['M04-stranger-gets-an-order', HO, [["delivered[id] = !ofRun.has(id) ? 'refused' : !live(id)", "delivered[id] = !live(id)"]]],
  ['M05-order-without-the-not-mail-header', HO, [["deps.deliverOrder(id, `${ORDER_PROMPT_HEADER}\\n${text}`)", "deps.deliverOrder(id, text)"]]],
  ['M06-order-text-unbounded', HO, [[" || text.length > ORDER_TEXT_MAX", ""]]],
  ['M07-delivery-not-journaled', DE, [["try { appendEvent(eventsFile(i.home, i.run), { kind: 'deliver',", "try { void (eventsFile(i.home, i.run), { kind: 'deliver',"]]],
  ['M08-host-op-order-unrouted', HO, [["|| input.op === 'last-answer' || input.op === 'order') {", "|| input.op === 'last-answer') {"]]],
  // case 2 — the turn the host really took: the session's own clock beside the spool's
  ['M09-turn-start-ignores-the-session-clock', TC, [["const all = [spoolMs, sdk?.startedAt].filter(fin);", "const all = [spoolMs].filter(fin);"]]],
  ['M10-idle-since-ignores-the-turn-end', TC, [["return fin(sdk?.endedAt) ? Math.max(idleClockMs, sdk.endedAt) : idleClockMs;", "return idleClockMs;"]]],
  ['M11-session-never-stamps-a-turn-start', SD, [["session.turnStartedAt = Date.now(); // #747", "void 0; // #747"]]],
  ['M12-session-never-stamps-a-turn-end', SD, [["if (session.turnGate !== null) session.turnEndedAt = Date.now(); // #747", "// #747"]]],
  ['M13-host-reads-the-spool-stamp-only', WI, [["mergedTurnStart(store.getWorkspace(id)?.lastTurnStartAt, sdkTurnClock(id))", "(store.getWorkspace(id)?.lastTurnStartAt ?? null)"]]],
  ['M14-host-idle-since-the-last-spooled-event', WI, [["idleSince: idleSinceOf(idleClockOf(w), clock)", "idleSince: idleClockOf(w)"]]],
  // case 3 — a member with a live child process counts as working
  ['M15-idle-ignores-working', ID, [["return workingOf(ctx, ws, idle) ? null : idle;", "return idle;"]]],
  ['M16-live-fleet-drops-the-hosts-working', LF, [["workingBy: (ws) => (liveSet.has(ws) ? workingOf.get(ws) ?? null : null),", "workingBy: () => null,"]]],
  ['M17-host-live-omits-working', HO, [["if (w) working[id] = w;", "void w;"]]],
  ['M18-a-failed-probe-reads-working', HO, [["catch { /* unknown is never \"working\" */ }", "catch { working[id] = 'process'; }"]]],
  // M19 (the host's container probe) retired by #756 rule 2: a container is not work — its own mutants are scripts/fanout-reprise-mutants.mjs M18-M20
  ['M20-no-background-task-probe', WI, [["if (sdkHasBackgroundTasks(id)) return 'process';", ""]]],
  ['M21-working-not-journaled', DE, [["ctx.event({ kind: 'working',", "void ({ kind: 'working',"]]],
  // case 4 — no "no turn" (and no second copy) inside the host's wake window
  ['M22-no-grace-after-a-bus-order', DE, [["return Date.parse(ctx.deps.now()) - d.ms < (d.held ? ctx.deps.options.holdMs ?? 12 * 3_600_000 : BUS_WAKE_GRACE_MS);", "return false;"]]],
  ['M23-grace-never-runs-out', DE, [["return Date.parse(ctx.deps.now()) - d.ms < (d.held ? ctx.deps.options.holdMs ?? 12 * 3_600_000 : BUS_WAKE_GRACE_MS);", "return true;"]]],
  ['M24-a-read-turn-still-waits', DE, [["if (ctx.deps.fleet.turnStartedAfter?.(ws, d.ms) === true) return false;", ""]]],
  ['M25-first-wake-ignores-the-window', ID, [["if (!i.woken) return i.idle === null || i.deliveryPending ? 'none' : 'wake';", "if (!i.woken) return i.idle === null ? 'none' : 'wake';"]]],
  ['M26-replace-ignores-the-window', ID, [["if (o === 'no-turn') return i.deliveryPending ? 'none' : 'replace';", "if (o === 'no-turn') return 'replace';"]]],
  ['M27-sync-order-ignores-the-window', LP, [["if (outcome === 'no-turn' && busWakePending(ctx, ws, o.sentAt ?? o.at)) { noteDeliveryWait(ctx, ws, what); ctx.busy = true; return; }", ""]]],
  ['M28-wait-not-journaled', DE, [["ctx.event({ kind: 'delivery-wait',", "void ({ kind: 'delivery-wait',"]]],
  ['M29-grace-is-not-the-hosts-bound', DE, [["export const BUS_WAKE_GRACE_MS = REWAKE_BOUND_MS + 30_000;", "export const BUS_WAKE_GRACE_MS = 60 * 60_000;"]]],
  ['M31-held-order-reads-no-turn', DE, [["(d.path !== 'bus' && !d.held)", "(d.path !== 'bus')"]]],
  ['M30-audit-counts-no-delivery', AU, [["case 'deliver': s.deliveries.total++;", "case 'deliver': /* not counted */ ({} as { total: number }).total++;"]]],
  // equivalent: the dedupe key of the once-per-send wait line (the separator is not read anywhere)
  ['E01-wait-dedupe-key-separator', DE, [["const key = `${ws}|${sent?.ms ?? 0}`;", "const key = `${ws}#${sent?.ms ?? 0}`;"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'delivery-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  copyTree(path.join(REPO, 'src', 'shared'), path.join(dir, 'src', 'shared'));
  copyTree(path.join(REPO, 'src', 'cli'), path.join(dir, 'src', 'cli'));
  copyTree(path.join(REPO, 'src', 'main'), path.join(dir, 'src', 'main'));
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
