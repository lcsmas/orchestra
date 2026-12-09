#!/usr/bin/env node
// #823 — mutation sweep of "the Boucle wakes on mail and a pass costs seconds": each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn src/shared/fanout-loop-wake.test.ts red.
// Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; provably equivalent edits must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-wake-mutants.mjs [--only M01,N02] [--check-anchors]   (pnpm run test:fanout-wake-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-wake.test.ts'];
const LP = 'src/shared/fanout-loop.ts', PS = 'src/shared/fanout-loop-pass.ts', SG = 'src/shared/fanout-loop-signal.ts', GT = 'src/shared/fanout-loop-live-git.ts', FG = 'src/shared/fanout-loop-live-forge.ts', DM = 'src/shared/fanout-loop-dummy.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // the nap
  ['N01-the-signal-is-never-used', LP, [["...(deps.signal && signalOk ? { signal: deps.signal } : {}),", "...({} as { signal?: never }),"]]],
  ['N02-nothing-new-reads-as-new', PS, [["    if (t === null) continue;\n", "    if (t === null) t = 'nothing';\n"]]],
  ['N03-a-burst-is-not-settled', PS, [["      if (t2 === t) break; // nothing more since the last look: the burst is over", "      break;"]]],
  ['N04-a-burst-is-never-capped', PS, [["for (let waited = 0; waited < burst && slept < i.pollMs; ) {", "for (let waited = 0; slept < i.pollMs; ) {"], ["const s2 = Math.min(check, burst - waited, i.pollMs - slept);", "const s2 = Math.min(check, i.pollMs - slept);"]]],
  ['N05-a-broken-signal-ends-the-sleep-early', PS, [["if (slept < i.pollMs) await i.sleep(i.pollMs - slept); return { by: 'broken'", "return { by: 'broken'"]]],
  ['N06-a-short-poll-is-stretched', PS, [["const slice = Math.min(check, i.pollMs - slept);", "const slice = check;"]]],
  ['N07-no-signal-still-slices', PS, [["if (!i.signal) { await i.sleep(i.pollMs); return { by: 'poll' }; }", "if (!i.signal) i = { ...i, signal: { async mark() {}, async changed() { return null; } } };"]]],
  ['N08-the-mark-is-never-taken', LP, [["try { await deps.signal.mark(); } catch (e) {", "try { await Promise.resolve(); } catch (e) {"]]],
  // the live signal
  ['S01-mail-at-the-mark-wakes', SG, [["if (m > mail) parts.push(", "if (m >= mail) parts.push("]]],
  ['S02-the-loops-own-lines-wake', SG, [["for (const l of lines) { if (!l.includes('\"pass\":null')) continue; try { if ((JSON.parse(l) as { pass?: unknown }).pass === null) n++; }", "for (const l of lines) { try { if (JSON.parse(l)) n++; }"]]],
  ['S03-the-journal-is-not-read', SG, [["const records = now > size ? memberRecordsIn(tail(size)) : 0;", "const records = 0;"]]],
  ['S04-the-token-does-not-move-with-more-mail', SG, [["parts.push(`new mail (#${m})`)", "parts.push('new mail')"]]],
  ['S05-the-journal-baseline-is-never-taken', SG, [["async mark() { mail = await d.mailSeq(); size = sizeNow(); },", "async mark() { mail = await d.mailSeq(); },"]]],
  // the pass line
  ['P01-no-pass-line', LP, [["    deps.log(timer.line(pass, end));\n", "    void timer;\n"]]],
  ['P02-slowest-is-the-fastest', PS, [["(!a || s.ms > a.ms ? s : a)", "(!a || s.ms < a.ms ? s : a)"]]],
  ['P03-a-step-is-not-timed', LP, [["try { await LOOP_STEP_FNS[step](ctx); } finally { timer.step(step, loopMs(deps.now()) - t0); }", "await LOOP_STEP_FNS[step](ctx);"]]],
  ['P04-the-pass-is-not-reported-to-the-observer', LP, [["try { deps.onPass?.({ pass, ms: end - timer.startMs, steps: timer.steps }); }", "try { void 0; }"]]],
  // the git port: ONE ls-remote per pass, a fetch only for a branch that moved, once
  ['G01-no-pass-no-cache', GT, [["beginPass() { scoped = true; forget(); },", "beginPass() { forget(); },"]]],
  ['G02-the-tracking-ref-is-not-compared', GT, [["if (await verify(`refs/remotes/${remote}/${branch}`) === sha) return; // the tracking ref is already there: nothing moved", ""]]],
  ['G03-a-branch-is-fetched-per-read', GT, [["      fetched.set(branch, p);\n", ""]]],
  ['G04-the-remote-is-remembered-across-passes', GT, [["beginPass() { scoped = true; forget(); },", "beginPass() { scoped = true; },"]]],
  ['G05-a-missing-remote-branch-is-fetched', GT, [["if (!sha) return; // the remote has no such branch: nothing to fetch", ""]]],
  ['G06-ls-remote-asked-per-branch', GT, [["const remoteHeads = (): Promise<Map<string, string> | null> => (heads ??= deps.git(", "const remoteHeads = (): Promise<Map<string, string> | null> => (heads = deps.git("]]],
  // the forge: one read of a PR per pass, forgotten by a write
  ['F01-a-pr-is-read-per-question', FG, [["const have = scoped && !fresh ? snaps.get(n) : undefined;", "const have = undefined as Promise<Snap> | undefined;"]]],
  ['F02-a-write-keeps-the-read', FG, [["const wrote = (n: number): void => { snaps.delete(n); memos = new Map(); ciLogs.clear(); };", "const wrote = (_n: number): void => { /* kept */ };"]]],
  ['F03-prefetch-reads-nothing', FG, [["for (const n of ns) void view(n).catch(", "for (const n of ns.slice(0, 0)) void view(n).catch("]]],
  ['F04-a-new-pass-keeps-the-last-reads', FG, [["beginPass() { scoped = true; snaps = new Map(); memos = new Map(); },", "beginPass() { scoped = true; },"]]],
  ['F05-the-loop-never-announces-a-pass-to-the-forge', LP, [["deps.git.beginPass?.(); deps.forge.beginPass?.();", "deps.git.beginPass?.();"]]],
  ['F06-the-loop-never-announces-a-pass-to-git', LP, [["deps.git.beginPass?.(); deps.forge.beginPass?.();", "deps.forge.beginPass?.();"]]],
  ['F07-the-loop-never-prefetches', LP, [["if (deps.forge.prefetch) { try {", "if (false as boolean) { try {"]]],
  ['F08-prefetch-names-finished-tickets', LP, [["deps.forge.prefetch(activeTickets(cur).flatMap(", "deps.forge.prefetch(Object.keys(cur.tickets).flatMap("]]],
  ['F09-a-finished-jobs-log-is-read-every-pass', FG, [["          if (hit) scanned = hit;", "          if (false as boolean) scanned = hit!;"]]],
  ['F10-a-finished-head-is-read-every-pass', FG, [["      if (done && kept && kept.sig === sig) return kept.value;", ""]]],
  ['F11-a-red-log-is-read-every-pass', FG, [["    if (kept !== undefined) return kept;\n    if (key && noLog.get(key) === unfinished) return undefined;", "    void kept;"]]],
  ['F12-a-log-that-is-not-there-yet-is-asked-every-pass', FG, [["    if (key && noLog.get(key) === unfinished) return undefined;", ""]]],
  ['F13-a-log-asked-again-never-when-a-job-finishes', FG, [["    if (key && noLog.get(key) === unfinished) return undefined;", "    if (key && noLog.has(key)) return undefined;"]]],
  // equivalent: the wording of the wake log line
  ['E01-wake-line-tail-wording', LP, [[" (poll sleep is ${Math.round(deps.options.pollMs / 1000)}s)`);\n    else if (r.by === 'broken')", " (the poll is ${Math.round(deps.options.pollMs / 1000)}s)`);\n    else if (r.by === 'broken')"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'wake-mutants-'));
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
    if (kind === 'equivalent') { if (killed) bad++; console.log(`${killed ? 'UNEXPECTED-KILL' : 'SURVIVED (equivalent, expected)'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`); fs.rmSync(dir, { recursive: true, force: true }); continue; }
    if (!killed) bad++;
    console.log(`${killed ? 'KILLED  ' : 'SURVIVED'} ${id.padEnd(46)} fail=${r.fail}/${r.tests}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
const real = MUTANTS.filter((m) => m[3] !== 'equivalent').length;
console.log(bad === 0 ? `MUTANTS: ${real}/${real} killed (+${MUTANTS.length - real} equivalent survived as predicted)` : `MUTANTS: ${bad} BAD of ${MUTANTS.length}`);
process.exit(bad === 0 ? 0 : 1);
