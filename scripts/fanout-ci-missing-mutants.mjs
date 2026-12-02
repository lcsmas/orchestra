#!/usr/bin/env node
// #775 — mutation sweep of "a head whose CI never dispatched is re-triggered by the loop, an outage of Actions is an external pause": each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn
// src/shared/fanout-loop-ci-missing.test.ts (the OFF-2 replay + one scenario per rule on the dummy fleet, the live-forge and githubstatus arms, the audit counts) red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-ci-missing-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-ci-missing-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-ci-missing.test.ts'];
const CM = 'src/shared/fanout-loop-ci-missing.ts', LF = 'src/shared/fanout-loop-live-forge.ts', GS = 'src/shared/fanout-loop-live-status.ts', AU = 'src/shared/fanout-audit.ts', LP = 'src/shared/fanout-loop.ts', RN = 'src/cli/fanout-run.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // R1 — a head with zero Actions runs for the window (MERGEABLE) is re-delivered without a new sha, once per head per window, at most twice, then `unrecovered` once
  ['M01-never-redelivers', CM, [["const r = await forge.redeliver(z.pr, z.head);", "const r = { via: 'reopen' as const };"]]],
  ['M02-no-window-before-the-first', CM, [["if (waitedMs < thresholdMs || sinceAttempt < thresholdMs) return;", "if (sinceAttempt < thresholdMs) return;"]]],
  ['M03-no-window-between-attempts', CM, [["if (waitedMs < thresholdMs || sinceAttempt < thresholdMs) return;", "if (waitedMs < thresholdMs) return;"]]],
  ['M04-attempts-unbounded', CM, [["export const CI_REDELIVER_MAX = 2;", "export const CI_REDELIVER_MAX = 99;"]]],
  ['M05-outcome-not-journaled', CM, [["reason: 'recovered', pr: t.pr", "reason: 'recovered-x', pr: t.pr"]]],
  ['M06-unrecovered-said-every-pass', CM, [["if (!cur.unrecovered) {", "if (true as boolean) {"]]],
  ['M07-unknown-runs-read-as-none', CM, [["if (runs === null) return; // unknown is never « none »", "if (runs === null) { zero.push({ id, pr: t.pr, head: pr.head }); return; }"]]],
  ['M08-window-setting-ignored', CM, [["const thresholdMs = deps.options.ciMissingMs ?? DEFAULT_CI_MISSING_MS;", "const thresholdMs = DEFAULT_CI_MISSING_MS;"]]],
  ['M09-unknown-mergeability-read-as-mergeable', CM, [["if (pr.mergeable === 'UNKNOWN') return; // GitHub is still computing it: not a reading", ""]]],
  ['M10-rule-never-called', LP, [["if (!r.paused) await stepCiMissing(ctx);", "if (!r.paused) void stepCiMissing;"]]],
  // R2 — a CONFLICTING head has no merge ref: SYNC, never a re-delivery
  ['M11-conflicting-head-redelivered', CM, [["if (pr.state !== 'open' || pr.mergeable === 'CONFLICTING') {", "if (pr.state !== 'open') {"]]],
  // R3 — a declared Actions outage is an external pause: marked, lifted, no clock inside it, the window restarts at the lift, the run is not stalled, unknown is neither
  ['M12-outage-not-marked', CM, [["if (down === true) {", "if (false as boolean) {"]]],
  ['M13-outage-not-lifted', CM, [["if (down === false && ext) {", "if (false as boolean && ext) {"]]],
  ['M14-clock-not-restarted-at-the-lift', CM, [["external: undefined, ciMissing: Object.fromEntries(Object.entries(x.loop.ciMissing ?? {}).map(([k, r]) => [k, { ...r, since: now }])) }", "external: undefined }"]]],
  ['M15-outage-feeds-no-progress', CM, [["if (zero.length) ctx.busy = true;", "void 0;"]]],
  ['M16-unreadable-status-lifts-the-pause', CM, [["if (down === null && ext) return;", ""]]],
  ['M17-partial-outage-is-not-down', GS, [["actions.status === 'major_outage' || actions.status === 'partial_outage'", "actions.status === 'major_outage'"]]],
  ['M18-degraded-is-down', GS, [["actions.status === 'major_outage' || actions.status === 'partial_outage'", "actions.status === 'major_outage' || actions.status === 'partial_outage' || actions.status === 'degraded_performance'"]]],
  ['M19-missing-component-is-fine', GS, [["if (!actions || typeof actions.status !== 'string') throw new Error('githubstatus has no « Actions » component');", "if (!actions || typeof actions.status !== 'string') return { down: false, detail: 'unknown' };"]]],
  ['M20-http-error-is-fine', GS, [["if (!r.ok) throw new Error(`githubstatus answered ${r.status}`);", ""]]],
  // the live forge: close + reopen of the SAME PR, no new sha
  ['M21-live-redeliver-never-closes', LF, [["await gh(['pr', 'close', String(n), ...repoArgs]);\n      try { await gh(['pr', 'reopen', String(n), ...repoArgs]); } catch {", "try { await gh(['pr', 'reopen', String(n), ...repoArgs]); } catch {"]]],
  ['M22-live-reopen-never-retried', LF, [["} catch { await gh(['pr', 'reopen', String(n), ...repoArgs]); }", "} catch { /* no retry */ }"]]],
  ['M23-live-redelivers-a-moved-head', LF, [["throw new ForgeGhError(`#${n} moved off ${head.slice(0, 12)}: nothing to re-deliver`);", "void 0;"]]],
  ['M24-live-redelivers-a-closed-pr', LF, [["if (v.state !== 'OPEN') throw new ForgeGhError(`#${n} is ${v.state.toLowerCase()}: nothing to re-deliver`);", ""]]],
  ['M25-live-moved-head-reads-as-no-run', LF, [["head.startsWith(v.headRefOid))) return null;", "head.startsWith(v.headRefOid))) return 0;"]]],
  // R4 — `fanout audit` counts it
  ['M26-audit-misses-the-redeliveries', AU, [["c.redeliveries++; inc(c.byVia, str(e.via) || '?');", "inc(c.byVia, str(e.via) || '?');"]]],
  ['M27-audit-misses-the-unrecovered', AU, [["else if (r === 'unrecovered') c.unrecovered++; break; }", "else if (r === 'unrecovered') { /* not counted */ } break; }"]]],
  ['M28-audit-misses-how-it-recovered', AU, [["else if (r === 'recovered') { c.recovered++; inc(c.recoveredBy, str(e.by) || '?'); }", "else if (r === 'recovered') { c.recovered++; }"]]],
  ['M29-audit-prints-no-line', AU, [["if (s.ciMissing) L.push(", "if (false as boolean && s.ciMissing) L.push("]]],
  // the flag
  ['M30-flag-ignored', RN, [["...(ciMissingMin !== undefined ? { ciMissingMs: Number(ciMissingMin) * 60_000 } : {}),", ""]]],
  ['M31-flag-not-validated', RN, [["if (ciMissingMin !== undefined && !/^\\d+$/.test(ciMissingMin)) throw", "if (false as boolean) throw"]]],
  // equivalent: the wording of the outage line (the typed `pause` event carries the reason that is read)
  ['E01-outage-line-wording', CM, [["external pause: GitHub Actions is down (", "external pause: GitHub Actions is DOWN ("]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ci-missing-mutants-'));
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
