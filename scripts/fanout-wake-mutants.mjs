#!/usr/bin/env node
// #823 — mutation sweep of "the Boucle wakes on mail and a pass costs seconds": each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn one of the TESTS red (wake, the richer pass log, the CI step).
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
const TESTS = ['src/shared/fanout-loop-wake.test.ts', 'src/shared/fanout-loop-pass-log.test.ts', 'src/shared/fanout-loop-ci.test.ts'];
const LP = 'src/shared/fanout-loop.ts', PS = 'src/shared/fanout-loop-pass.ts', SG = 'src/shared/fanout-loop-signal.ts', GT = 'src/shared/fanout-loop-live-git.ts', FG = 'src/shared/fanout-loop-live-forge.ts', DM = 'src/shared/fanout-loop-dummy.ts', MT = 'src/shared/fanout-loop-meter.ts', AU = 'src/shared/fanout-audit.ts', CI = 'src/shared/fanout-loop-ci.ts';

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
  ['S01-mail-at-the-mark-wakes', SG, [["if (m > mail) { parts.push(", "if (m >= mail) { parts.push("]]],
  ['S02-the-loops-own-lines-wake', SG, [["    if (!l.includes('\"pass\":null')) continue;\n", ""], ["if (e.pass === null) { n++;", "if (e) { n++;"]]],
  ['S03-the-journal-is-not-read', SG, [["const rec = now > size ? memberRecordsOf(tail(size)) : { n: 0, firstAt: null };", "const rec = { n: 0, firstAt: null as number | null };"]]],
  ['S04-the-token-does-not-move-with-more-mail', SG, [["parts.push(`mail #${m}`);", "parts.push('mail');"]]],
  ['S05-the-journal-baseline-is-never-taken', SG, [["async mark() { mail = await d.mailSeq(); size = sizeNow(); firstAt = null; },", "async mark() { mail = await d.mailSeq(); firstAt = null; },"]]],
  // the pass line
  ['P01-no-pass-line', LP, [["    deps.log(timer.line(pass, end, calls));", "    void timer;"]]],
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
  // the richer log (#823 scope 2): start line, state line, end line with the bill, sleeping line, the typed `pass` event, the audit
  ['R01-no-start-line', LP, [["const passStart = (pass: number): void => { deps.log(`pass ${pass} start — ${wake.why === 'start' ? 'first pass' : wake.trigger}`); };", "const passStart = (_pass: number): void => { /* silent */ };"]]],
  ['R02-the-start-reason-is-always-poll', LP, [["${wake.why === 'start' ? 'first pass' : wake.trigger}`); };", "poll`); };"]]],
  ['R03-the-first-pass-has-no-name', LP, [["${wake.why === 'start' ? 'first pass' : wake.trigger}`); };", "${wake.trigger}`); };"]]],
  ['R04-no-sleeping-line', LP, [["    deps.log(`sleeping until ${until}Z (poll)${deps.signal && signalOk ? ' or next mail' : ''}`);\n", ""]]],
  ['R05-the-sleep-deadline-is-now', LP, [["const until = new Date(loopMs(deps.now()) + deps.options.pollMs).toISOString()", "const until = new Date(loopMs(deps.now())).toISOString()"]]],
  ['R06-sleeping-always-offers-mail', LP, [["${deps.signal && signalOk ? ' or next mail' : ''}`);", " or next mail`);"]]],
  ['R07-no-state-line', LP, [["    if (sum) deps.log(`pass ${pass} state — ${sum.line}`);\n", ""]]],
  ['R08-the-state-line-has-no-head', LP, [["`${id} ${t.status}@${t.head ? t.head.slice(0, 8) : 'none'} waits", "`${id} ${t.status}@none waits"]]],
  ['R09-the-state-line-names-nobody', LP, [["waits ${c.state}${who ? ` ${who}` : ''}`;", "waits ${c.state}`;"]]],
  ['R10-a-held-ticket-names-no-upstream', LP, [["['upstream', 'connect-wait', 'connect', 'nomination'].includes(c.state) && open.length ?", "false ?"]]],
  ['R11-the-settled-tickets-are-not-counted', LP, [["${done > 0 ? ` · ${done} merged or parked` : ''}`", "`"]]],
  ['R12-the-end-line-has-no-bill', LP, [["    deps.log(timer.line(pass, end, calls));", "    deps.log(timer.line(pass, end));"]]],
  ['R13-the-meter-is-never-reset', LP, [["    deps.calls?.reset();\n", ""]]],
  ['R14-git-line-shows-gh-count', PS, [["git ${calls.git.n} call${calls.git.n === 1 ? '' : 's'}", "git ${calls.gh.n} call${calls.git.n === 1 ? '' : 's'}"]]],
  ['R15-one-call-is-plural', PS, [["call${calls.gh.n === 1 ? '' : 's'} ${secs(calls.gh.ms)}", "calls ${secs(calls.gh.ms)}"]]],
  ['R16-the-gh-time-is-the-git-time', PS, [["${secs(calls.gh.ms)}, git", "${secs(calls.git.ms)}, git"]]],
  ['M01-the-meter-counts-nothing', MT, [["if (k) { k.n++; k.ms += Date.now() - t0; }", "if (k) { k.ms += Date.now() - t0; }"]]],
  ['M02-the-meter-counts-every-process', MT, [["const k = cmd === 'gh' ? stats.gh : cmd === 'git' ? stats.git : null;", "const k = cmd === 'gh' ? stats.gh : stats.git;"]]],
  ['M04-the-meter-time-is-not-summed', MT, [["k.ms += Date.now() - t0;", "k.ms = Math.max(k.ms, Date.now() - t0);"]]],
  ['M05-reset-keeps-the-counts', MT, [["reset() { stats = { gh: { n: 0, ms: 0 }, git: { n: 0, ms: 0 } }; }", "reset() { /* kept */ }"]]],
  ['E01-no-pass-event', LP, [["      ctx.event({ kind: 'pass', reason: wake.why,", "      void ({ kind: 'pass', reason: wake.why,"]]],
  ['E02-the-event-reason-is-always-poll', LP, [["ctx.event({ kind: 'pass', reason: wake.why,", "ctx.event({ kind: 'pass', reason: 'poll',"]]],
  ['E03-the-event-has-no-bill', LP, [["...(calls ? { gh: calls.gh.n, ghMs: calls.gh.ms, git: calls.git.n, gitMs: calls.git.ms } : {}),", ""]]],
  ['E04-the-event-has-no-slowest-step', LP, [["...(slow ? { slowest: slow.step, slowestMs: slow.ms } : {}),", ""]]],
  ['E05-the-event-has-no-mail', LP, [["...(wake.why === 'signal' ? { trigger: wake.trigger,", "...(false as boolean ? { trigger: wake.trigger,"]]],
  ['E06-the-delay-is-zero', LP, [["delayMs: Math.max(0, timer.startMs - wake.since)", "delayMs: 0"]]],
  ['E07-the-event-has-no-tickets', LP, [["...(sum ? { tickets: sum.tickets } : {}) });", "});"]]],
  ['E08-a-poll-has-a-delay', LP, [["...(wake.why === 'signal' ? { trigger: wake.trigger,", "...(wake.why !== 'start' ? { trigger: wake.trigger,"]]],
  ['E09-the-signal-never-says-when-it-landed', SG, [["firstAt = times.length ? Math.min(...times) : null;", "firstAt = null;"]]],
  ['E10-the-delay-runs-from-the-newest', SG, [["firstAt = times.length ? Math.min(...times) : null;", "firstAt = times.length ? Math.max(...times) : null;"]]],
  ['A01-the-audit-has-no-pass-times', AU, [["  if (passMs.length) s.passTimes = {", "  if (false as boolean) s.passTimes = {"]]],
  ['A02-the-max-is-the-min', AU, [["maxMs: Math.max(...passMs)", "maxMs: Math.min(...passMs)"]]],
  ['A03-the-median-is-the-first', AU, [["const m = a.length >> 1; return a.length === 0 ? 0 : a.length % 2 ? a[m]! : Math.round((a[m - 1]! + a[m]!) / 2);", "return a[0] ?? 0;"]]],
  ['A04-an-even-median-takes-the-upper', AU, [["Math.round((a[m - 1]! + a[m]!) / 2)", "a[m]!"]]],
  ['A05-the-delay-counts-every-pass', AU, [["if (typeof e.delayMs === 'number') delayMs.push(e.delayMs);", "delayMs.push(typeof e.delayMs === 'number' ? e.delayMs : 0);"]]],
  ['A06-the-max-delay-is-the-median', AU, [["maxDelayMs: delayMs.length ? Math.max(...delayMs) : null", "maxDelayMs: delayMs.length ? medianOf(delayMs) : null"]]],
  ['A07-the-line-is-not-printed', AU, [["  if (!ticketScope && s.passTimes) {", "  if (false as boolean) {"]]],
  ['A08-a-pass-is-a-timeline-row', AU, [["const QUIET = new Set(['skip', 'state', 'mail', 'pass',", "const QUIET = new Set(['skip', 'state', 'mail',"]]],
  ['A09-the-reasons-are-not-counted', AU, [["inc(passWhy, str(e.reason) || '?'); ", ""]]],
  // an early red (#823 scope 2): a COMPLETED red on the current head reaches its author while other checks are pending — the rules of the settled path hold
  ['C01-a-red-never-tells-early', CI, [["if (early.length === 0 || rc.told || carried(id)) continue;", "continue;"]]],
  ['C02-a-flaky-check-is-told-early', CI, [["!rc.env.some((e) => e.name === c.name) && !rc.flaky.includes(c.name) && (redOn.get(c.name) ?? 0) < 2);", "!rc.env.some((e) => e.name === c.name) && (redOn.get(c.name) ?? 0) < 2);"]]],
  ['C03-an-environment-red-is-told-early', CI, [["!stale(c) && !rc.env.some((e) => e.name === c.name) && !rc.flaky", "!stale(c) && !rc.flaky"]]],
  ['C04-a-red-on-two-prs-is-told-early', CI, [["(redOn.get(c.name) ?? 0) < 2);", "(redOn.get(c.name) ?? 0) < 3);"]]],
  ['C05-an-old-runs-red-is-told-early', CI, [["c.status === 'red' && !stale(c) && !rc.env.some((e) => e.name === c.name) && !rc.flaky", "c.status === 'red' && !rc.env.some((e) => e.name === c.name) && !rc.flaky"]]],
  ['C06-a-carried-red-is-told-early', CI, [["if (early.length === 0 || rc.told || carried(id)) continue;", "if (early.length === 0 || rc.told) continue;"]]],
  ['C07-the-early-message-is-repeated', CI, [["if (early.length === 0 || rc.told || carried(id)) continue;", "if (early.length === 0 || carried(id)) continue;"]]],
  ['C08-the-same-failure-is-told-early-again', CI, [["if (rc.seen.includes(fp) || (rc.tells[names.join(',')] ?? 0) >= CI_TELLS_MAX) continue; // the same failure again", "if (false as boolean) continue; // the same failure again"]]],
  ['C09-nobody-to-tell-is-told', CI, [["      if (!t.implementer) continue;\n      try { await deps.fleet.wake(t.implementer, renderCiMessage(r.pr, r.head, early, 'running')); }", "      try { await deps.fleet.wake(t.implementer as string, renderCiMessage(r.pr, r.head, early, 'running')); }"]]],
  ['C10-the-early-message-claims-a-rerun', CI, [["renderCiMessage(r.pr, r.head, early, 'running')", "renderCiMessage(r.pr, r.head, early, false)"]]],
  ['C11-the-early-tell-is-not-recorded', CI, [["told: { at: deps.now(), names }, seen: uniq([...x.seen, fp]), tells: { ...x.tells, [names.join(',')]: (x.tells[names.join(',')] ?? 0) + 1 } }), deps.now()));\n      res.told.push(id);", "}), deps.now()));\n      res.told.push(id);"]]],
  ['C12-an-unreachable-author-is-recorded-as-told', CI, [["actor: t.implementer, error: (e as Error).message }); continue; }\n      state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, told: { at: deps.now(), names },", "actor: t.implementer, error: (e as Error).message }); }\n      state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, told: { at: deps.now(), names },"]]],
  ['C13-an-early-tell-spends-a-rerun', CI, [["      res.told.push(id);\n      deps.log(`ci: ${id} #${r.pr}: author told early", "      res.told.push(id); await deps.forge.rerun(r.pr, names);\n      deps.log(`ci: ${id} #${r.pr}: author told early"]]],
  // equivalent: the wording of the wake log line
  ['W01-wake-line-tail-wording', LP, [[" (poll sleep is ${Math.round(deps.options.pollMs / 1000)}s)`);", " (the poll is ${Math.round(deps.options.pollMs / 1000)}s)`);"]], 'equivalent'],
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
