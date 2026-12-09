#!/usr/bin/env node
// `orchestra fanout audit` (src/shared/fanout-audit.ts, src/cli/fanout-audit.ts): each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn the audit tests red —
// a count that reads the wrong event, a timeline that loses or invents one, a filter that changes the run's numbers, a refusal that goes, a title that is not read.
// Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once (a drifted anchor throws, it does not "survive"); one provably equivalent edit must SURVIVE.
// Split (#758): `--part i/PARTS` runs a contiguous slice of the mutants (the control and the anchor check always run) so the Mutants workflow runs the parts on different runners; PARTS is declared below.
// Run: node scripts/fanout-audit-mutants.mjs [--part i/10] [--only X01,X07] [--check-anchors]   (pnpm run test:fanout-audit-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parsePart, partProblem, sliceMutants } from './lib/mutant-part.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-audit.test.ts', 'src/cli/fanout-audit.test.ts'];
const A = 'src/shared/fanout-audit.ts', C = 'src/cli/fanout-audit.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  ['X01-repeats-counted-as-events', A, [["const evs = i.events.filter((e) => e.repeat === undefined);", "const evs = i.events;"]]],
  ['X02-order-total-not-counted', A, [["case 'order': s.orders.total++; inc(", "case 'order': inc("]]],
  ['X03-order-type-read-from-reason', A, [["inc(s.orders.byType, str(e.order) || '?')", "inc(s.orders.byType, str(e.reason) || '?')"]]],
  ['X04-wake-role-lost', A, [["inc(s.wakes.byRole, str(e.role) || '?')", "inc(s.wakes.byRole, 'any')"]]],
  ['X05-idle-action-lost', A, [["inc(s.idle.byAction, str(e.action) || '?')", "inc(s.idle.byAction, 'any')"]]],
  ['X06-replacement-reason-read-from-role', A, [["inc(s.replacements.byReason, str(e.reason) || '?'); inc(s.replacements.byRoleReason,", "inc(s.replacements.byReason, str(e.role) || '?'); inc(s.replacements.byRoleReason,"]]],
  ['X07-replacement-role-reason-lost', A, [["inc(s.replacements.byRoleReason, `${str(e.role) || '?'}:${str(e.reason) || '?'}`);", ""]]],
  ['X08-respawn-counted-as-first-start', A, [["if (e.reason === 'first-start') s.starts.first++; else s.starts.respawn++;", "s.starts.first++;"]]],
  ['X09-hold-release-not-counted', A, [["case 'release-hold': s.holds.released++; break;", "case 'release-hold': break;"]]],
  ['X10-deadlock-not-counted', A, [["s.deadlockBreaks = breaks.length;", "s.deadlockBreaks = 0;"]]],
  ['X11-refusal-counted-by-ticket', A, [["inc(s.refusals.byReason, str(e.reason) || '?')", "inc(s.refusals.byReason, str(e.ticket) || '?')"]]],
  ['X12-approve-counted-as-changes', A, [["if (e.verdict === 'approve') s.records.approve++; else s.records.changesRequested++;", "s.records.changesRequested++;"]]],
  ['X13-finding-severity-and-action-swapped', A, [["const [, sev, act] = f.split(':'); inc(s.records.findings, sev ?? '?'); inc(s.records.actions, act ?? '?');", "const [, sev, act] = f.split(':'); inc(s.records.findings, act ?? '?'); inc(s.records.actions, sev ?? '?');"]]],
  ['X14-downgrades-not-collected', A, [["for (const d of list(e.downgraded)) { s.downgrades.total++; s.downgrades.items.push(`${str(e.ticket)}:${d}`); }", ""]]],
  ['X15-unmet-counted-as-met', A, [["if (a.endsWith('=met')) s.asToday.met++; else if (a.endsWith('=unmet')) s.asToday.unmet++;", "if (a.endsWith('=met') || a.endsWith('=unmet')) s.asToday.met++;"]]],
  ['X16-choices-by-the-loop-not-told', A, [["if (e.reason === 'listed-from-ask') s.choices.answeredByLoop++;", ""]]],
  ['X17-points-settled-not-counted', A, [["case 'point-settle': s.points.settled++; break;", "case 'point-settle': break;"]]],
  ['X18-pause-paired-with-any-lift', A, [["const start = open.get(by);", "const start = [...open.values()][0];"]]],
  ['X19-pause-duration-negative', A, [["const ms = Date.parse(e.ts) - Date.parse(start.ts);", "const ms = Date.parse(start.ts) - Date.parse(e.ts);"]]],
  ['X20-unlifted-pause-not-said', A, [["for (const [by, start] of open) s.pauses.spans.push(", "for (const [by, start] of []) s.pauses.spans.push("]]],
  ['X21-park-without-who-acts', A, [["actor: e.actor === undefined ? null : str(e.actor) }); break;", "actor: null }); break;"]]],
  ['X22-human-commands-not-listed', A, [["if (e.kind === 'command' || ((e.kind === 'pause' || e.kind === 'lift') && e.by === 'human')", "if (false as boolean && (e.kind === 'command' || ((e.kind === 'pause' || e.kind === 'lift') && e.by === 'human'))"]]],
  ['X23-refused-reopen-counted', A, [["case 'reopen': if (e.reason === 'reopened') s.reopens++; break;", "case 'reopen': s.reopens++; break;"]]],
  ['X24-exit-not-read', A, [["s.exit = typeof e.exit === 'number' ? e.exit : null;", "s.exit = null;"]]],
  ['X25-passes-is-the-last-not-the-max', A, [["s.passes = Math.max(s.passes, e.pass);", "s.passes = e.pass;"]]],
  ['X26-merged-count-from-events-of-others', A, [["if (t.status === 'merged') s.tickets.merged++; else if (t.status === 'parked') s.tickets.parked++; else s.tickets.other++;", "if (t.status === 'merged') s.tickets.merged++; else s.tickets.other++;"]]],
  ['X27-timeline-loses-records', A, [["const QUIET = new Set(['skip', 'state', 'mail', 'pass', 'stall-wait-start', 'stall-wait-end']);", "const QUIET = new Set(['skip', 'state', 'mail', 'pass', 'stall-wait-start', 'stall-wait-end', 'record']);"]]],
  ['X28-timeline-takes-every-ticket', A, [["const mine = events.filter((e) => e.ticket === ticket && (all", "const mine = events.filter((e) => (all"]]],
  ['X29-waiting-lines-always-kept', A, [["(all || !QUIET.has(e.kind) || (e.kind === 'skip' && e.reason === 'wait-expired'))", "(true || all)"]]],
  ['X30-title-not-printed', A, [["L.push(`TICKET ${id}${t?.title ? ` — ${t.title}` : ''}${t?.status ? ` [${t.status}]` : ''}`);", "L.push(`TICKET ${id}${t?.status ? ` [${t.status}]` : ''}`);"]]],
  ['X31-ticket-summary-over-the-whole-run', A, [["events: i.events.filter((e) => e.ticket === o.ticket), tickets: i.tickets.filter((t) => t.id === o.ticket) }), `TICKET SUMMARY", "events: i.events, tickets: i.tickets }), `TICKET SUMMARY"]]],
  ['X32-run-summary-follows-the-filter', A, [["  const s = summarize(i);\n  const known", "  const s = summarize(o.ticket ? { ...i, events: i.events.filter((e) => e.ticket === o.ticket) } : i);\n  const known"]]],
  ['X33-downgrade-not-shown-in-the-timeline', A, [["${e.downgraded ? ` | DOWNGRADED ${list(e.downgraded).join(' ')}` : ''}", ""]]],
  ['X34-replacement-line-without-its-orders', A, [["${e.orders ? ` (${str(e.orders)} orders)` : ''}", ""]]],
  ['X35-unknown-ticket-silently-empty', A, [["if (o.ticket && !shown.length) return", "if (false as boolean) return"]]],
  ['X36-json-timeline-of-the-wrong-ticket', A, [["timeline: Object.fromEntries(ids.map((id) => [id, i.events.filter((e) => e.ticket === id)])),", "timeline: Object.fromEntries(ids.map((id) => [id, i.events])),"]]],
  ['X37-said-again-not-marked-in-the-timeline', A, [["${e.repeat ? ` (said again ×${str(e.repeat)})` : ''}", ""]]],
  ['C01-no-journal-not-refused', C, [["if (!fs.existsSync(file)) throw new FanoutStateError(", "if (false as boolean) throw new FanoutStateError("]]],
  ['C02-ticket-filter-ignored', C, [["const ticket = p.vals['--ticket'];", "const ticket = undefined as string | undefined;"]]],
  ['C03-torn-lines-not-said', C, [["const warn = bad ? `warning:", "const warn = false as boolean ? `warning:"]]],
  ['C04-titles-not-read-from-the-state', C, [["title: titleOf(t.spec), status: t.status", "title: null, status: t.status"]]],
  ['C05-tickets-not-in-plan-order', C, [["tickets: st?.plan?.tickets?.length ? orderBy(tickets, st.plan.tickets) : tickets", "tickets: tickets.reverse()"]]],
  ['C06-two-runs-accepted', C, [["if (p.pos.length !== 1) throw new FanoutStateError(AUDIT_USAGE);", "if (p.pos.length < 1) throw new FanoutStateError(AUDIT_USAGE);"]]],
  ['C07-all-flag-ignored', C, [["all: p.bools.has('--all')", "all: false"]]],
  ['X38-journal-failures-not-counted', A, [["count: i.journalFailed?.count ?? 0, saidInJournal: 0,", "count: 0, saidInJournal: 0,"]]],
  ['X39-journal-gap-events-not-summed', A, [["s.journalWriteFailed.saidInJournal += typeof e.lost === 'number' ? e.lost : 0;", ""]]],
  ['X40-journal-failures-not-in-the-text', A, [["if (!ticketScope) L.push(`  journal-write-failed  ${s.journalWriteFailed.count}", "if (false as boolean) L.push(`  journal-write-failed  ${s.journalWriteFailed.count}"]]],
  ['C08-unreadable-journal-is-a-stack-trace', C, [["try { read = readEvents(file); } catch (e) { throw new FanoutStateError(", "try { read = readEvents(file); } catch (e) { throw (e as Error); void new FanoutStateError("]]],
  ['C09-loop-json-counter-not-read', C, [["try { journalFailed = readLoopState(home, run)?.loop.journalFailed ?? null; }", "try { journalFailed = null; }"]]],
  // equivalent: the title of a ticket is cut at 100 characters in the CLI — a longer cut changes nothing the tests (or a 60-char title) can see
  ['E01-title-cut-at-120', C, [["trim().split('\\n')[0].slice(0, 100)", "trim().split('\\n')[0].slice(0, 120)"]], 'equivalent'],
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
const PARTS = 10; // package.json: test:fanout-audit-mutants (part 1/10), -2 … -10; .github/ci-rigs.json has one entry per part (src/shared/mutant-part.test.ts pins all 10)
const budgetBad = partProblem(MUTANTS.length, PARTS);
if (args.includes('--check-anchors')) { if (budgetBad) console.log(`BAD part budget: ${budgetBad}`); process.exit(anchorsOk() && !budgetBad ? 0 : 1); }
if (!anchorsOk()) process.exit(2);
if (budgetBad && !only) { console.log(`BAD part budget: ${budgetBad}`); process.exit(2); }
const { part } = parsePart(args, PARTS);
const MINE = only ? MUTANTS : sliceMutants(MUTANTS, part, PARTS); // --only X01,X07 wins over --part
console.log(`PART ${only ? 'only' : `${part}/${PARTS}`}: ${MINE.length} of ${MUTANTS.length} mutants`);

function runTests(dir) {
  const r = spawnSync(process.execPath, ['--test', '--experimental-strip-types', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ...TESTS], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const nn = (k) => Number(new RegExp(`^# ${k} (\\d+)`, 'm').exec(r.stdout)?.[1] ?? NaN);
  return { rc: r.status, pass: nn('pass'), fail: nn('fail'), skipped: nn('skipped'), tests: nn('tests'), tail: (r.stderr || '').slice(-300) };
}
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'audit-mutants-'));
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
