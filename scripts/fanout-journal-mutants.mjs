#!/usr/bin/env node
// The Boucle's event journal (src/shared/fanout-loop-events.ts): each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn the journal's tests red.
//   - "forgot the event": a decision's typed event replaced by `DUP` (the enumeration test B2 and the world-ledger counts C see it), or its kind changed;
//   - "broke the journal": the writer, the identity gate, the sanitiser (forbidden fields, secrets, head), the record / state-set builders.
// Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once (a drifted anchor throws, it does not "survive"); one provably equivalent edit must SURVIVE.
// Split (#758): `--part i/PARTS` runs a contiguous slice of the mutants (the control and the anchor check always run) so the Mutants workflow runs the parts on different runners; PARTS is declared below.
// Run: node scripts/fanout-journal-mutants.mjs [--part i/12] [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-journal-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parsePart, partProblem, sliceMutants } from './lib/mutant-part.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-events.test.ts', 'src/shared/fanout-loop-wake-outcome.test.ts', 'src/shared/fanout-relaunch.test.ts', 'src/cli/fanout-journal-cli.test.ts'];
const L = 'src/shared/fanout-loop.ts', EV = 'src/shared/fanout-loop-events.ts', ID = 'src/shared/fanout-loop-idle.ts', PA = 'src/shared/fanout-loop-pause.ts', PT = 'src/shared/fanout-loop-points.ts';
const CO = 'src/shared/fanout-loop-corrections.ts', CI = 'src/shared/fanout-loop-ci.ts', JO = 'src/shared/fanout-journal.ts', DU = 'src/shared/fanout-loop-dummy.ts', RL = 'src/shared/fanout-relaunch.ts';
const CC = 'src/cli/fanout-choice.ts', CP = 'src/cli/fanout-open-point.ts', CS = 'src/cli/fanout-state.ts', CR = 'src/cli/fanout-record.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  ['M01-merge-event-forgotten', L, [["{ kind: 'merge', ticket: r.id, reason: 'approved-green-upstreams-merged', pr: r.pr, head: head12(r.head), dependents: r.dependents }", 'DUP']]],
  ['M02-pr-open-event-forgotten', L, [["{ kind: 'pr-open', ticket: id, reason: 'nominated', pr: n, head: head12(t.head) }", 'DUP']]],
  ['M03-sync-order-event-forgotten', L, [["{ kind: preface ? 'reorder' : 'order', role: 'implementer', ...(preface ? { what: `the ${isSyncReason(reason) || reason === 'upstream-changed' ? 'SYNC' : 'FIX'} order's new head` } : {}), order: isSyncReason(reason) ? 'sync' : reason === 'upstream-changed' ? 'rebase' : 'fix', ticket: id, actor: t.implementer!, reason, n, pr: t.pr!, head: head12(t.head), ...(heads.list.length ? { upstreamHeads: heads.list } : {}) }", 'DUP']]],
  ['M04-connect-order-event-forgotten', L, [["{ kind: 'order', order: 'connect', ticket: id, upstream: up, actor: t.implementer, head: head12(a.head), reason: moved ? 'upstream-moved' : 'upstream-approved', n: 1, ...(heads.list.length ? { upstreamHeads: heads.list } : {}) }", 'DUP']]],
  ['M05-sync-order-counted-as-fix', L, [["order: isSyncReason(reason) ? 'sync' : reason === 'upstream-changed' ? 'rebase' : 'fix', ticket: id, actor: t.implementer!", "order: 'fix', ticket: id, actor: t.implementer!"]]],
  ['M06-idle-wake-kind-changed', ID, [["{ kind: 'wake', role: o.role,", "{ kind: 'skip', role: o.role,"]]],
  ['M07-idle-replace-kind-changed', ID, [["{ kind: 'replace', role: o.role,", "{ kind: 'skip', role: o.role,"]]],
  ['M07b-reorder-kind-changed', ID, [["{ kind: 'reorder', role: o.role,", "{ kind: 'skip', role: o.role,"]]], // #731: the one explicit re-order is a typed event
  ['M07c-escalate-event-forgotten', ID, [["ctx.event({ kind: 'escalate', role: o.role, ticket: o.ticket, actor: o.ws, reason: 'ended-twice', what: o.what, to: 'replace', ...ids });", "void 0;"]]], // #731: the escalation is a typed event
  ['M07d-wake-outcome-event-forgotten', ID, [["    ctx.event(outcomeEvent({ role: o.role, ticket: o.ticket, ws: o.ws, outcome, after, what: o.what }));", "    void 0;"]]], // #731: what each wake produced is a typed event
  ['M07e-ladder-reorder-counted-as-order', L, [["{ kind: preface ? 'reorder' : 'order', role: 'implementer',", "{ kind: 'order', role: 'implementer',"]]], // #731: a re-order sent by the order ladder is journaled as a re-order
  ['M08-journal-never-written', L, [['    if (ev === DUP) return;\n    try { appendEvent(eventsFile(deps.home, deps.run), { ...ev, ts: deps.now(), pass, step: ctx.step }); }', '    if (ev === DUP || true) return;\n    try { appendEvent(eventsFile(deps.home, deps.run), { ...ev, ts: deps.now(), pass, step: ctx.step }); }']]],
  ['M09-note-gated-by-text-not-identity', L, [["if (!seen.has(key)) { seen.set(key, pass); emit(ev); } else if (print)", "if (print && !seen.has(key)) { seen.set(key, pass); emit(ev); } else if (print)"]]],
  ['M10-repeat-not-marked', L, [["emit({ ...ev, repeat: k }); }", "emit(ev); void k; }"]]],
  ['M11-wait-start-forgotten', L, [["{ kind: 'stall-wait-start', reason: waitKindOf(key), wait: key, ...waitSubject(key), since, boundMin: Math.round(boundMs / 60_000) }", 'DUP']]],
  ['M12-wait-end-forgotten', L, [["{ kind: 'stall-wait-end', reason: waitKindOf(key), wait: key, ...waitSubject(key), since, waitedMin: Math.max(0, Math.round((loopMs(deps.now()) - loopMs(since)) / 60_000)) }", 'DUP']]],
  ['M13-hold-event-forgotten', L, [["ctx.event({ kind: 'hold', ticket: x.ticket, reason: 'admission', why: x.why });", '']]],
  ['M14-release-hold-forgotten', L, [["for (const id of over) ctx.event({ kind: 'release-hold', ticket: id, reason: 'hold-episode-over', ...(s.tickets[id]?.head ? { head: head12(s.tickets[id].head) } : {}) });", '']]],
  ['M15-deadlock-break-forgotten', L, [["{ kind: 'deadlock-break', point: r.id, reason: r.kind }", 'DUP']]],
  ['M16-deliver-refused-forge-forgotten', L, [["{ kind: 'deliver-refused', ticket: r.id, reason: res.reason ?? 'unknown', by: 'forge', pr: r.pr, head: head12(r.head), ...(res.detail ? { detail: res.detail } : {}) }", 'DUP']]],
  ['M17-host-pause-forgotten', PA, [["{ kind: 'pause', by: 'host', reason: 'host-pause', ...(p.by ? { actor: p.by } : {}), resuming: !!p.resuming }", 'DUP']]],
  ['M18-host-lift-forgotten', PA, [["{ kind: 'lift', by: 'host', reason: 'host-resume', waitedMs: Date.parse(now) - Date.parse(since), since }", 'DUP']]],
  ['M19-point-order-forgotten', PT, [["{ kind: 'order', order: 'point', point: p.id, ticket: p.about, actor: impl, reason: 'open-point', n, total, ...(head ? { head: head12(head) } : {}) }", 'DUP']]],
  ['M20-point-decide-forgotten', PT, [["{ kind: 'point-decide', point: p.id, ticket: p.about, rule: 'fixed-rule', actor: 'loop', reason: why.slice(0, 200), from: p.from }", 'DUP']]],
  ['M21-first-start-forgotten', L, [["{ kind: 'start', ticket: x.ticket, actor: x.ws, reason: 'first-start' }", 'DUP']]],
  ['M22-implementer-death-replacement-forgotten', L, [["{ kind: 'replace', role: 'implementer', ticket: x.ticket, actor: x.ws, reason: 'died', n: (s.loop.replaced[key] ?? 0) + 1, ...(s.tickets[x.ticket]?.head ? { head: head12(s.tickets[x.ticket].head) } : {}) }", 'DUP']]],
  ['M23-corrections-fresh-author-forgotten', CO, [["{ kind: 'replace', role: 'implementer', ticket: id, actor: again, reason: 'died', via: 'corrections', ...(author ? { was: author } : {}) }", "{ kind: 'skip', ticket: id, reason: 'fresh-author' }"]]],
  ['M24-ci-author-told-forgotten', CI, [["{ kind: 'order', order: 'ci', ticket: id, reason: 'ci-red', pr: r.pr, actor: t.implementer, head: r.head.slice(0, 12), checks: tellNames }", "{ kind: 'skip', ticket: id, reason: 'ci-red' }"]]],
  ['M25-corrections-order-forgotten', CO, [["{ kind: 'order', order: 'corrections', ticket: id, reason: 'changes-requested', actor: author, round, findings: x.fix, noted: x.noted, head: x.r.head.slice(0, 12), fresh: replaced }", "{ kind: 'skip', ticket: id, reason: 'batch' }"]]],
  ['M26-record-not-journaled-by-the-dummy', DU, [["      journalRecord(this.home, this.run, prevS!, nextS, r.ticket, recInput, this.iso(), 'dummy:record');", '']]],
  ['M27-downgrade-not-journaled', JO, [["...(down.length ? { downgraded: down.map((id) => `${id}:${String(input.findings[id]?.severity ?? '?')}>MINOR`) } : {}),", '']]],
  ['M28-owner-answers-not-journaled', JO, [["...(own ? { ownerCriteria: own } : {}),", '']]],
  ['M29-settled-points-not-journaled', JO, [["  for (const e of settledPointEvents(prev, next, rv.reviewer)) journalFromVerb(home, run, step, e, now);\n", '']]],
  ['M30-forbidden-fields-kept', EV, [["if (v === undefined || FORBIDDEN_FIELDS.includes(k)) continue;", 'if (v === undefined) continue;']]],
  ['M31-secrets-not-redacted', EV, [[".replace(SECRET, '[redacted]')", '']]],
  ['M32-head-not-cut', EV, [["k === 'head' ? clean(v, 99).slice(0, 12) : clean(v)", 'clean(v)']]],
  ['M33-strings-not-cut', EV, [["return x.length > max ? `${x.slice(0, max - 1)}…` : x; };", 'return x; };']]],
  ['M34-journal-overwritten-not-appended', EV, [["const fd = fs.openSync(file, 'a', 0o600);", "const fd = fs.openSync(file, 'w', 0o600);"]]],
  ['M35-torn-line-fatal', EV, [["try { const o = JSON.parse(line) as LoopEvent; if (o && typeof o === 'object' && typeof o.kind === 'string' && typeof o.ts === 'string') events.push(o); else bad++; } catch { bad++; }", 'const o = JSON.parse(line) as LoopEvent; events.push(o);']]],
  ['M36-exit-event-forgotten', L, [["try { appendEvent(eventsFile(deps.home, deps.run), { kind: 'end', phase: 'exit',", "try { void ({ kind: 'end', phase: 'exit',"]]],
  ['M37-choice-verb-not-journaled', CC, [["  journalFromVerb(homeOf(deps.env), r.run, 'cli:choice',", "  void (homeOf(deps.env), r.run, 'cli:choice',"]]],
  ['M38-open-point-raise-not-journaled', CP, [["  if (fresh) journalFromVerb(homeOf(deps.env), r.run, 'cli:open-point',", "  if (false as boolean) journalFromVerb(homeOf(deps.env), r.run, 'cli:open-point',"]]],
  ['M39-open-point-decide-not-journaled', CP, [["    journalFromVerb(homeOf(deps.env), r.run, 'cli:open-point', { kind: 'point-decide',", "    void ({ kind: 'point-decide',"]]],
  ['M40-state-set-not-journaled', CS, [["    journalStateSet(homeOf(deps.env), r.run, ticket, patch, deps.env.ORCHESTRA_WS_ID?.trim() || null, deps.now(), { before: stateBefore, after: next });", '']]],
  ['M41-human-pause-not-journaled', CS, [["      if (which[0] === '--pause') journalRunPause(", "      if (false as boolean) journalRunPause("]]],
  ['M42-record-verb-not-journaled', CR, [["  journalRecord(homeOf(deps.env), r.run, prevState!, next, ticket, input, deps.now());", '']]],
  ['M43-empty-resume-journaled', JO, [["  if (what === 'resume' && detail?.wasPaused === false) return; // nothing was lifted\n", '']]],
  ['M44-park-reason-adopted-silently', RL, [["{ kind: 'adopt', ticket: id, reason: 'merged-outside-the-loop' }", "{ kind: 'skip', ticket: id, reason: 'merged-outside-the-loop' }"]]],
  // the completeness test itself: a decision added to the loop WITHOUT its event must turn it red
  ['M45-new-wake-site-without-an-event', L, [["    try { ({ n } = await deps.forge.openPr({ branch: t.branch,", "    await deps.fleet.wake('x', 'y');\n    try { ({ n } = await deps.forge.openPr({ branch: t.branch,"]]],
  ['M46-event-of-an-unknown-kind', L, [["{ kind: 'adopt', ticket: id, reason: 'merged-on-forge', pr: t.pr }", "{ kind: 'adoptt', ticket: id, reason: 'merged-on-forge', pr: t.pr } as never"]]],
  ['M47-log-line-without-a-typed-event', L, [["{ kind: 'skip', ticket: id, reason: 'no-head', status: t.status }", 'undefined as never']]],
  ['M48-skip-journaled-elsewhere-without-saying-so', L, [["{ kind: 'skip', ticket: id, reason: 'no-pr', status: t.status, head: head12(t.head) }", 'DUP']]],
  // a journal that cannot be written: never silent (prose line, counter in loop.json, a journal event once writable), never fatal
  ['M49-failed-write-not-counted', L, [["updateLoopState(deps.home, deps.run, (cur) => withLoop(cur!, { ...cur!.loop, journalFailed: { ...cur!.loop.journalFailed, count: (cur!.loop.journalFailed?.count ?? 0) + msgs.length,", "void ((cur: LoopState) => withLoop(cur!, { ...cur!.loop, journalFailed: { ...cur!.loop.journalFailed, count: (cur!.loop.journalFailed?.count ?? 0) + msgs.length,"], ["last: msgs[msgs.length - 1].slice(0, 200), at: deps.now() } }));", "last: msgs[msgs.length - 1].slice(0, 200), at: deps.now() } }));"]]],
  ['M50-failed-write-not-said-in-prose', L, [["if (!journalFailed) { journalFailed = true; deps.log(", "if (false as boolean) { journalFailed = true; deps.log("]]],
  ['M51-failed-write-ends-the-run', L, [["{ ...ev, ts: deps.now(), pass, step: ctx.step }); } catch (e) { journalFailure(e); }", "{ ...ev, ts: deps.now(), pass, step: ctx.step }); } catch (e) { journalFailure(e); throw e; }"]]],
  ['M52-gap-never-said-in-the-journal', L, [["    if (!jf || jf.count <= (jf.reported ?? 0)) return;\n    appendEvent(", "    if (true as boolean) return;\n    appendEvent("]]],
  ['M53-gap-said-every-pass', L, [["journalFailed: { ...cur!.loop.journalFailed!, reported: jf.count } }));", "journalFailed: { ...cur!.loop.journalFailed! } }));"]]],
  ['M54-gap-lost-count-is-the-total', L, [["lost: jf.count - (jf.reported ?? 0), total: jf.count,", "lost: jf.count, total: jf.count,"]]],
  // equivalent: the `ts` of an event is read after the same clock tick — moving `pass` before `ts` in the object changes no value a reader sees
  ['E01-field-order-in-the-line', L, [["{ ...ev, ts: deps.now(), pass, step: ctx.step }); } catch (e) { journalFailure(e); }", "{ ...ev, pass, ts: deps.now(), step: ctx.step }); } catch (e) { journalFailure(e); }"]], 'equivalent'],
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
const PARTS = 12; // package.json: test:fanout-journal-mutants (part 1/12), -2 … -12; .github/ci-rigs.json has one entry per part (src/shared/mutant-part.test.ts pins all 12)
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'journal-mutants-'));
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
