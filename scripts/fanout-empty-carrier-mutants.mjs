#!/usr/bin/env node
// #744 — mutation sweep of "an empty follow-up is never adopted, a hold never hides the SYNC order, the display matches the journal": each mutant edits a COPY of src/shared + src/cli (nothing in the repo) and must turn
// src/shared/fanout-loop-empty-carrier.test.ts (the 12B replay on the dummy fleet + the unit arms) red. Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE.
// ONE rig at a time (each mutant is one node test process). Run: node scripts/fanout-empty-carrier-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-empty-carrier-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/shared/fanout-loop-empty-carrier.test.ts'];
const ST = 'src/shared/fanout-state.ts', LP = 'src/shared/fanout-loop.ts', PT = 'src/shared/fanout-loop-points.ts', EM = 'src/shared/fanout-loop-empty.ts', OP = 'src/shared/fanout-open-point.ts', AU = 'src/shared/fanout-audit.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // rule 1 — an empty follow-up is never adopted as merged; it gets an order to push work, then the point settles as "nothing to change"
  ['M01-follow-up-adopted-by-ancestry', ST, [["status !== 'started' && status !== 'parked' && !followUp) return true;", "status !== 'started' && status !== 'parked') return true;"]]],
  ['M02-empty-head-nominated', LP, [["if (headChanged && (await headHoldsNothing(deps, head, s.target))) {", "if (false as boolean) {"]]],
  ['M03-no-order-to-push-work', EM, [["await deps.fleet.wake(impl, renderEmptyHeadOrder(", "void (impl, renderEmptyHeadOrder("]]],
  ['M04-orders-never-bounded', EM, [["export const EMPTY_HEAD_ORDERS = 2;", "export const EMPTY_HEAD_ORDERS = 99;"]]],
  ['M05-claim-never-reaches-a-reviewer', LP, [["if (!t.head || (!t.pr && !emptyClaimPoints(ctx.st(), id).length)) return;", "if (!t.head || !t.pr) return;"]]],
  ['M06-empty-carrier-stays-in-the-run', EM, [["ctx.update((x) => forget(withLoop(applyTicketPatch(x, id, { status: 'dropped' }, deps.now()), x.loop)));", "ctx.update((x) => forget(x));"]]],
  ['M07-merged-carrier-still-holds-the-point', PT, [["if (p.followUp && tt.status === 'merged') {", "if (false as boolean) {"]]],
  ['M15-claim-treated-as-a-plain-empty-head', LP, [["const carries = !!t.followUpOf && t.status === 'started'", "const carries = false as boolean && !!t.followUpOf && t.status === 'started'"]]],
  ['M16-reviewer-not-told-what-to-verify', OP, [["return [...(claim.length ? [`## Claim to verify", "return [...(false as boolean ? [`## Claim to verify"]]],
  ['M17-claim-head-nominated-by-the-loop', LP, [["if (!headChanged && s.loop.emptyHeads?.[id]?.claim) { spend(); return; }", ""]]],
  ['M18-a-follow-up-with-a-pr-is-still-a-claim', OP, [["if (!t || !t.followUpOf || t.pr !== null || !t.head || t.status !== 'started') return [];", "if (!t || !t.followUpOf || !t.head || t.status !== 'started') return [];"]]],
  // rule 4 — before a follow-up opens for a point about a head already behind, the raiser re-runs on the merged head
  ['M19-stale-head-not-detected', OP, [["return sameContent(tested, testedTree, current, currentTree) ? null : { tested, current };", "return null;"]]],
  ['M20-the-raiser-is-never-asked', PT, [["if (!stale || p.recheck?.answer || !raiser", "if (true as boolean || !stale || p.recheck?.answer || !raiser"]]],
  ['M24-asked-before-the-follow-up-only', PT, [["if (!o && (await recheckGate(ctx, p, now)) === 'wait') return;", ""]]],
  ['M25-asked-before-the-order-only', PT, [["if ((await recheckGate(ctx, p, now)) === 'wait') return; // #744: the raiser tested an OLDER head", "// #744 (gate removed): the raiser tested an OLDER head"]]],
  ['M26-a-stale-point-is-opened', OP, [["if (stale) return openPointRefuse('open-point-stale'", "if (false as boolean) return openPointRefuse('open-point-stale'"]]],
  ['M27-at-is-ignored', OP, [["const tested = p.testedHead ?? from.builtOn?.[p.about] ?? null;", "const tested = from.builtOn?.[p.about] ?? null;"]]],
  // rule 5 — every CONNECT / SYNC / rebase order carries the upstream heads now
  ['M28-connect-without-the-heads', LP, [["choices: renderRunChoices(ctx.st()), heads: heads.text }))), replace:", "choices: renderRunChoices(ctx.st()), heads: '' }))), replace:"], ["choices: renderRunChoices(ctx.st()), heads: heads.text }));", "choices: renderRunChoices(ctx.st()), heads: '' }));"]]],
  ['M29-sync-without-the-heads', LP, [["reason, detail, heads: heads.text })));", "reason, detail })));"]]],
  ['M30-sync-journal-without-the-heads', LP, [["head: head12(t.head), ...(heads.list.length ? { upstreamHeads: heads.list } : {}) });\n  };", "head: head12(t.head) });\n  };"]]],
  ['M31-connect-journal-without-the-heads', LP, [["n: 1, ...(heads.list.length ? { upstreamHeads: heads.list } : {}) });", "n: 1 });"]]],
  ['M21-recheck-asks-never-bounded', PT, [["if (p.recheck.n < 2) return ask(p.recheck.n + 1);", "if (p.recheck.n < 99) return ask(p.recheck.n + 1);"]]],
  ['M22-gone-does-not-withdraw-the-point', OP, [["if (a.answer === 'still') return {", "if (true as boolean) return {"]]],
  ['M23-anyone-answers-the-recheck', OP, [["if (!a.callerId || t?.implementer !== a.callerId) return openPointRefuse('recheck-caller'", "if (false as boolean) return openPointRefuse('recheck-caller'"]]],
  // rule 2 — no approval (a hold voids it) never hides the SYNC order of an upstream merged at another head
  ['M08-hold-hides-the-sync-order', LP, [["await orderUpstreamChanged(ctx, s0, id);", "void 0;"]]],
  ['M09-order-while-a-connect-is-in-flight', LP, [["  if (t.dependsOn.some((u) => s0.loop.asked[id]?.[u] && !t.builtOn[u])) return; // a CONNECT is in flight", "  // a CONNECT is in flight (guard removed)"]]],
  ['M10-order-for-an-unmerged-upstream', LP, [["if (!t.head || !t.pr || !t.dependsOn.length || t.dependsOn.some((u) => !ticketMerged(s0, u))) return;", "if (!t.head || !t.pr || !t.dependsOn.length) return;"]]],
  // rule 3 — the display says what the typed journal says
  ['M11-state-line-lists-a-released-point', LP, [["const held = openPointHolds(s, id).map((h) => h.point);", "const held = openPointsOpen(s).filter((p) => holdsTicket(p, id) && openPointBlocked(s, id)).map((p) => p.id);"], ["import { emptyClaimPoints, openPointBlocked, openPointHolds, openPointsOpen, pointReleases } from './fanout-open-point.ts';", "import { emptyClaimPoints, holdsTicket, openPointBlocked, openPointHolds, openPointsOpen, pointReleases } from './fanout-open-point.ts';"]]],
  ['M12-audit-counts-only-the-first-said-event', AU, [["const breaks = i.events.filter((e) => e.kind === 'deadlock-break');", "const breaks = i.events.filter((e) => e.kind === 'deadlock-break' && e.repeat === undefined);"]]],
  ['M13-audit-points-are-the-events', AU, [["s.deadlockPoints = [...new Set(breaks.map((e) => str(e.point)))].sort((a, b) => Number(a) - Number(b));", "s.deadlockPoints = breaks.map((e) => str(e.point));"]]],
  ['M14-audit-prints-events-as-points', AU, [["${s.deadlockPoints.length} point(s) broken", "${s.deadlockBreaks} point(s) broken"]]],
  // equivalent: the wording of the unanswered-orders note (said in the log and the journal as `skip`, whose reason is what is read)
  ['E01-unanswered-note-wording', EM, [["still holds nothing beyond ${s.target} — waiting for a person", "still holds nothing beyond ${s.target} — a person must act"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'empty-carrier-mutants-'));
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
