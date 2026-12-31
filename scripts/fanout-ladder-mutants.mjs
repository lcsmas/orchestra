#!/usr/bin/env node
// #771 — mutation sweep of "every non-terminal ticket state has a named actor and a deadline, one ladder": each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn src/shared/fanout-loop-ladder.test.ts
// (the machine's enumeration, the pure rules, the clock on a seeded state, the dummy fleet end to end) or the audit's golden red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; provably equivalent edits must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Split (#820): `--part i/8` runs a contiguous slice (the control and the anchor check always run). Run: node scripts/fanout-ladder-mutants.mjs [--part i/8] [--only L01,L05] [--check-anchors]   (pnpm run test:fanout-ladder-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parsePart, partProblem, sliceMutants } from './lib/mutant-part.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-ladder.test.ts', 'src/shared/fanout-audit.test.ts'];
const LP = 'src/shared/fanout-loop.ts', LD = 'src/shared/fanout-loop-ladder.ts', AU = 'src/shared/fanout-audit.ts', DL = 'src/shared/fanout-loop-deliver.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // rule 1 — every state of the machine declares an actor and a deadline (a state without one cannot merge)
  ['L01-a-state-without-a-deadline', LD, [["  ci: { actor: 'ci', weight: 3,", "  ci: { actor: 'ci', weight: 0,"]]],
  ['L02-a-state-without-an-actor', LD, [["'open-pr': { actor: 'loop', weight: 1, rungs: 'loop',", "'open-pr': { actor: '' as never, weight: 1, rungs: 'loop',"]]],
  ['L03-a-state-the-classifier-answers-but-the-table-lacks', LP, [["return at('ci', 'CI / the forge (the loop merges when green)');", "return at('ci2' as TurnState, 'CI / the forge (the loop merges when green)');"]]],
  ['L04-the-clock-never-runs', LP, [["await stepLadder(c, {", "await Promise.resolve({"]]],
  // rule 2 — a deadline per state, from the config; silence past it fires, not before
  ['L05-no-deadline-fires-at-once', LD, [["if (i.rungs === 'delegate' || i.quietMs < i.deadlineMs) return null;", "if (i.rungs === 'delegate') return null;"]]],
  ['L06-weights-ignored', LD, [["Math.round(STATE_RULES[state].weight * (o.watchMs ?? DEFAULT_WATCH_MS))", "Math.round(1 * (o.watchMs ?? DEFAULT_WATCH_MS))"]]],
  ['L07-per-state-override-ignored', LD, [["return over !== undefined ? over * 60_000 :", "return false ? over! * 60_000 :"]]],
  ['L08-off-switch-ignored', LD, [["if (watchMs <= 0) return;", ""]]],
  // rule 3 — any sign of life extends the deadline
  ['L09-a-running-agent-is-asked', LD, [["const alive = id in s.loop.held || (!!ws && live && (idleNow(ctx, ws) === null || (busWakePending(ctx, ws) && receiptOf(ctx, ws) !== 'unread')));", "const alive = false as boolean;"]]],
  ['L10-an-admission-hold-is-silence', LD, [["const alive = id in s.loop.held || (", "const alive = ("]]],
  ['L11-a-bus-message-is-no-sign-of-life', LD, [["ctx.st().loop.life?.[id]?.at].filter(", "undefined].filter("]]],
  ['L12-the-mail-step-notes-no-life', LP, [["if (ticket && s.tickets[ticket]) noteLife(ctx, ticket, `mail:${m.seq}`);", "if (ticket && s.tickets[ticket]) void ticket;"]]],
  ['L13-a-moving-ci-is-silence', LD, [["  if (checks.length > 0) noteLife(ctx, id, `ci:${head}:${sig}`);", "  void checks;"]]],
  // #823 — the CI's own moves reach the clock, a red is the implementer's, a frozen CI never parks
  ['W01-the-ci-is-never-read-by-the-ladder', LD, [["await readCiLife(ctx, id, t0.pr, t0.head); } // #823", "void readCiLife; } // #823"]]],
  ['W02-a-job-that-finished-is-no-move', LD, [["checks.map((c) => `${c.name}=${c.status}:${c.jobId ?? ''}`).sort().join(',')", "checks.map((c) => c.name).sort().join(',')"]]],
  ['W03-the-red-checks-are-not-recorded', LD, [["const red = checks.filter((c) => c.status === 'red' && !aside.has(c)).map((c) => c.name).sort();", "const red: string[] = [];"]]],
  ['W04-a-red-is-never-the-implementers', LP, [["if (cr && cr.head === t.head && cr.red.length) return at('ci-red',", "if (false as boolean && cr) return at('ci-red',"]]],
  ['W05-a-ci-parks-like-the-loop', LD, [["ci: { actor: 'ci', weight: 3, rungs: 'ci',", "ci: { actor: 'ci', weight: 3, rungs: 'loop',"]]],
  ['W06-a-red-is-the-loops-to-park', LD, [["'ci-red': { actor: 'implementer', weight: 1.5, rungs: 'agent',", "'ci-red': { actor: 'implementer', weight: 1.5, rungs: 'loop',"]]],
  ['W07-a-frozen-ci-is-re-delivered-for-ever', LD, [["c.canRedeliver && c.tries < CI_REDELIVER_MAX ? 'redeliver'", "c.canRedeliver ? 'redeliver'"]]],
  ['W08-the-person-is-told-every-deadline', LD, [["return c.canRedeliver && c.tries < CI_REDELIVER_MAX ? 'redeliver' : c.escalated ? null : 'escalate';", "return c.canRedeliver && c.tries < CI_REDELIVER_MAX ? 'redeliver' : 'escalate';"]]],
  ['W09-the-escalation-is-not-recorded', LD, [["    put({ ...again, escalated: true });\n", ""]]],
  ['W10-a-re-delivery-is-not-counted-before-the-call', LD, [["      put({ ...cur, n: cur.n + 1, lastAt: deps.now() }); // recorded BEFORE", "      void cur; // recorded BEFORE"]]],
  ['W11-the-missing-ci-tries-are-ignored', LD, [["tries: Math.max(mine?.n ?? 0, m && m.head === head ? m.attempts : 0)", "tries: mine?.n ?? 0"]]],
  ['W12-a-new-head-keeps-the-old-counters', LD, [["const mine = f && f.head === head ? f : null;", "const mine = f ?? null;"]]],
  ['W13-a-prless-ticket-is-re-delivered', LD, [["canRedeliver: !!s.tickets[id]?.pr,", "canRedeliver: true,"]]],
  ['W14-an-unreadable-forge-is-a-sign-of-life', LD, [["catch { return; } // an unreadable forge", "catch { noteLife(ctx, id, `x:${ctx.deps.now()}`); return; } // an unreadable forge"]]],
  ['W15-a-no-redeliver-forge-is-not-said', LD, [["if (!forge.redeliver || !t.pr) failed = 'this forge cannot re-deliver';", "if (!forge.redeliver || !t.pr) failed = null;"]]],
  ['L14-the-pause-does-not-stop-the-clocks', LP, [["        holdClocks(ctx); // #771:", "        void ctx; // #771:"]]],
  // rule 4 — one ladder: ask → replace → park, one rung per deadline, each a typed event
  ['L15-the-ask-repeats-every-pass', LD, [["to: b || reminder ? 'redispatch' : 'ask', waitedMin: mins(waited), state: cls.state });\n      climbed();", "to: b || reminder ? 'redispatch' : 'ask', waitedMin: mins(waited), state: cls.state });"]]],
  ['L16-rungs-not-spaced-by-a-deadline', LD, [["rung: w.rung + 1, rungAt: now } } })); };", "rung: w.rung + 1 } } })); };"]]],
  ['L17-the-ask-carries-no-batch', LD, [["const b = rule.actor === 'implementer' && cls.state === 'corrections' ? batchTextOf(s, id) : null;", "const b = null as ReturnType<typeof batchTextOf>;"]]],
  ['L18-no-replacement', LD, [["if (rule.actor === 'implementer') await h.release(ctx, id); else await deps.fleet.replaceReviewer?.(id);", "void h;"]]],
  ['L19-replacement-cap-ignored', LD, [["replacementsLeft: replaced < (deps.options.maxReplacements ?? 2)", "replacementsLeft: true"]]],
  ['L20-park-without-the-state', LD, [["const why = `silent ${mins(quiet)} min in state « ${cls.state} »: ", "const why = `silent ${mins(quiet)} min: "]]],
  ['L21-park-not-typed', LD, [["ctx.event({ kind: 'park', ticket: id, reason: 'deadline'", "ctx.event({ kind: 'skip', ticket: id, reason: 'deadline'"]]],
  ['L22-a-state-change-keeps-the-rung', LD, [["if (!w || w.fp !== fp) {", "if (!w) {"]]],
  ['L23-a-dead-actor-is-asked', LD, [["if (ws && !live) return;", ""]]],
  // rule 5 — a wait on another ticket is that ticket's clock; the loop's own states park straight away
  ['L24-a-delegated-wait-is-parked', LD, [["if (i.rungs === 'delegate' || i.quietMs", "if (i.quietMs"]]],
  ['L25-the-escalation-of-the-first-rung-not-typed', LD, [["ctx.event({ kind: 'escalate', role: rule.actor,", "ctx.event({ kind: 'skip', role: rule.actor,"]]],
  // the audit counts every rung
  ['L26-the-audit-does-not-count-the-ladder', AU, [["case 'ladder': s.ladder.total++; inc(", "case 'ladder': inc("]]],
  // composition with #775 — a declared forge outage freezes every clock
  ['L27-a-forge-outage-does-not-freeze-the-clocks', LD, [["if (ctx.st().loop.external) { holdClocks(ctx); return; }", ""]]],
  // #782 — a member's ack of an order is a sign of life; an order it has not acked is not
  ['L28-an-ack-is-no-sign-of-life', DL, [["if (who) noteLife(ctx, who.ticket, `ack:${ws}:${d.seq}`);", "if (who) void who;"]]],
  ['L29-an-unacked-order-is-life', LD, [["(busWakePending(ctx, ws) && receiptOf(ctx, ws) !== 'unread')", "busWakePending(ctx, ws)"]]],
  // equivalent: the wording of the ask's own log line (the typed `ladder` event is what is read)
  ['E01-ask-line-wording', LD, [["asked where it is${b ?", "asked WHERE it is${b ?"]], 'equivalent'],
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
const PARTS = 8; // package.json: test:fanout-ladder-mutants (part 1/8), -2 … -8; .github/ci-rigs.json has one entry per part (src/shared/mutant-part.test.ts pins all 8)
const budgetBad = partProblem(MUTANTS.length, PARTS);
if (args.includes('--check-anchors')) { if (budgetBad) console.log(`BAD part budget: ${budgetBad}`); process.exit(anchorsOk() && !budgetBad ? 0 : 1); }
if (!anchorsOk()) process.exit(2);
if (budgetBad && !only) { console.log(`BAD part budget: ${budgetBad}`); process.exit(2); }
const { part } = parsePart(args, PARTS);
const MINE = only ? MUTANTS : sliceMutants(MUTANTS, part, PARTS); // --only wins over --part
console.log(`PART ${only ? 'only' : `${part}/${PARTS}`}: ${MINE.length} of ${MUTANTS.length} mutants`);

function runTests(dir) {
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...TESTS], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const nn = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout)?.[1] ?? NaN);
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300) };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'ladder-mutants-'));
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
  for (const [id, file, edits, kind] of MINE) {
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
const real = MINE.filter((m) => m[3] !== 'equivalent').length;
console.log(bad === 0 ? `MUTANTS: ${real}/${real} killed (+${MINE.length - real} equivalent survived as predicted)` : `MUTANTS: ${bad} BAD of ${MINE.length}`);
process.exit(bad === 0 ? 0 : 1);
