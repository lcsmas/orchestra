#!/usr/bin/env node
// #774 — mutation sweep of "loop orders go through the bus only; check never hides a newer message": each mutant edits a COPY of src/shared + src/cli + src/main (nothing in the repo) and must turn the named tests red.
// One rule per group: 1 `check` shows the newer messages (+ the route cap), 2 `ack` closes exactly what was shown, 3 the wake names what waits, 4 the loop reads the receipt, 5 the prompt path is a switch (default OFF).
// Controls: the unmutated copy passes with 0 skipped; every anchor matches EXACTLY once; one provably equivalent edit must SURVIVE. ONE rig at a time (each mutant is one node test process set).
// Run: node scripts/fanout-bus-orders-mutants.mjs [--only M01,M07] [--check-anchors]   (pnpm run test:fanout-bus-orders-mutants; exit 0 = every mutant killed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const only = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',')) : null;
const TESTS = ['src/main/bus.test.ts', 'src/cli/bus-verbs.test.ts', 'src/main/bus-wake-summary.test.ts', 'src/shared/fanout-loop-bus-orders.test.ts', 'src/shared/hook-body-cap.test.ts'];
const BU = 'src/main/bus.ts', BV = 'src/cli/bus-verbs.ts', BW = 'src/main/bus-wake.ts', SW = 'src/shared/bus-wake.ts', HC = 'src/shared/hook-body-cap.ts', DE = 'src/shared/fanout-loop-deliver.ts', ID = 'src/shared/fanout-loop-idle.ts', LP = 'src/shared/fanout-loop.ts', LF = 'src/shared/fanout-loop-live-fleet.ts', HO = 'src/shared/fanout-acceptance-host.ts', AU = 'src/shared/fanout-audit.ts', FR = 'src/cli/fanout-run.ts', RL = 'src/cli/fanout-run-live.ts';

/** [id, file, [[from, to], …], note?] — `from` must occur exactly once in `file`; note 'equivalent' = must SURVIVE. */
export const MUTANTS = [
  // rule 1 — `check` never hides a newer message behind an unacked lot; /fanoutAcceptance carries a whole order
  ['M01-replay-shows-the-old-lot-only', BU, [["const newer = rowsAfter.all(runId, out.to_seq, reader, reader, limit) as BusMessage[];", "const newer: BusMessage[] = [];"]]],
  ['M02-newer-messages-all-flagged-replay', BU, [["return { delivery: { ...out, to_seq: to }, replay: true, messages: [...shown, ...newer], freshAbove: out.to_seq };", "return { delivery: { ...out, to_seq: to }, replay: true, messages: [...shown, ...newer], freshAbove: to };"]]],
  ['M03-fanout-acceptance-route-keeps-the-small-cap', HC, [["new Set(['/spawn', '/message', '/handoff', '/fanoutAcceptance'])", "new Set(['/spawn', '/message', '/handoff'])"]]],
  ['M04-hooks-server-ignores-the-cap-table', 'src/main/hooks-server.ts', [["const maxBytes = hookBodyCap(route);", "const maxBytes = route === '/spawn' || route === '/message' || route === '/handoff' ? 1_048_576 : 4096;"]]],
  // rule 2 — `ack` closes exactly what `check` showed
  ['M05-lot-not-extended-to-what-was-shown', BU, [["extendDelivery.run(to, out.id);", "void extendDelivery;"]]],
  ['M06-ack-previous-goes-through-check', BV, [[".prepare('SELECT id FROM deliveries WHERE run_id=? AND reader=? AND acked_at IS NULL')\n      .get(ctx.id.runId, ctx.id.handle) as { id: number } | undefined;", ".prepare('SELECT id FROM deliveries WHERE run_id=? AND reader=? AND acked_at IS NULL')\n      .get(ctx.id.runId, ctx.id.handle) as { id: number } | undefined;\n    if (out) ctx.bus.check(ctx.db, ctx.id.runId, ctx.id.handle, a.limit);"]]],
  ['M07-check-output-has-no-new-flag', BV, [["      new: m.sequence > lot.freshAbove,\n", ""]]],
  // rule 3 — the wake names what waits
  ['M08-new-count-is-the-unacked-count', BW, [["wakeSummary.newCount += Number(row.fresh);", "wakeSummary.newCount += Number(row.n);"]]],
  ['M09-wake-order-drops-the-summary', SW, [["...(line ? [line] : []), ...lines]", "...lines]"]]],
  ['M10-summary-line-is-not-a-wake-order', SW, [["  if (rest.length > 0 && WAKE_SUMMARY_RE.test(rest[0].trim())) rest.shift(); // #774: the optional « N new, M not acked, oldest at » line\n", ""]]],
  ['M11-sweep-sends-no-summary', BW, [["buildWakeOrder(orderRuns, p.wakeSummary && p.wakeSummary.unackedCount > 0 ? p.wakeSummary : null)", "buildWakeOrder(orderRuns, null)"]]],
  ['M12-oldest-is-the-newest', BW, [["MIN(created_at) AS oldest", "MAX(created_at) AS oldest"]]],
  // rule 4 — the loop reads the receipt
  ['M13-implementer-order-judged-before-the-ack', ID, [["  if (orderUnread(ctx, o.ws, since)) { noteDeliveryWait(ctx, o.ws, o.what); ctx.busy = true; return 'active'; }", "  if (false as boolean) { noteDeliveryWait(ctx, o.ws, o.what); ctx.busy = true; return 'active'; }"]]],
  ['M14-sync-order-judged-before-the-ack', LP, [["  if (orderUnread(ctx, ws, o.sentAt ?? o.at)) { noteDeliveryWait(ctx, ws, what); ctx.busy = true; return; }", "  if (false as boolean) { noteDeliveryWait(ctx, ws, what); ctx.busy = true; return; }"]]],
  ['M15-receipt-never-read', DE, [["  return a === false ? 'unread' : null;", "  return null;"]]],
  ['M16-receipt-not-journaled', DE, [["ctx.event({ kind: 'receipt',", "void ({ kind: 'receipt',"]]],
  ['M17-escalation-never-raised', DE, [["if (unread && sent && !m.escalated.has(key) && Date.parse(ctx.deps.now()) - sent.ms >= UNACKED_ESCALATE_MS) {", "if (false as boolean) {"]]],
  ['M18-escalation-raised-every-pass', DE, [["    m.escalated.add(key);\n", ""]]],
  ['M19-wrapfleet-drops-the-sequence', DE, [["...(d.seq !== undefined ? { seq: d.seq } : {}) });\n    const who", "});\n    const who"]]],
  ['M20-live-fleet-reports-everything-acked', LF, [["askedAt.get(ws) !== seq ? false : ackedOf.get(ws) ?? false)", "true)"]]],
  ['M21-live-fleet-forgets-the-sequence', LF, [["        if (seq !== undefined) lastSeq.set(ws, seq);\n        return { path: 'bus', ok: true, ...(seq !== undefined ? { seq } : {}) };", "        return { path: 'bus', ok: true, ...(seq !== undefined ? { seq } : {}) };"]]],
  ['M22-host-live-omits-acked', HO, [["...(acked && Object.keys(acked).length ? { acked } : {}), ", ""]]],
  ['M23-ackedthrough-counts-a-shown-lot', BU, [["return (c?.acked_seq ?? 0) >= seq;", "return (c?.acked_seq ?? 0) >= seq - 1;"]]],
  ['M24-audit-counts-no-receipt', AU, [["      case 'receipt': s.receipts.total++; break;\n", ""]]],
  ['M25-live-fleet-sends-no-host-seqs', LF, [["...(lastSeq.size ? { seqs: Object.fromEntries(lastSeq) } : {})", ""]]],
  // rule 5 — the prompt path is a switch, default OFF
  ['M26-prompt-path-on-by-default', LF, [["if (deps.promptOrders !== true) {", "if (false as boolean) {"]]],
  ['M27-flag-not-wired-to-the-options', FR, [["...(p.bools.has('--prompt-orders') ? { promptOrders: true } : {}),", ""]]],
  ['M28-runner-ignores-the-option', RL, [["promptOrders: i.options.promptOrders === true,", ""]]],
  // equivalent: the receipt's once-per-send key separator is not read anywhere
  ['E01-receipt-dedupe-key-separator', DE, [["const key = `${ws}|${d.seq}`;", "const key = `${ws}#${d.seq}`;"]], 'equivalent'],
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
const work = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'bus-orders-mutants-'));
const fresh = (id) => {
  const dir = path.join(work, id);
  copyTree(path.join(REPO, 'src', 'shared'), path.join(dir, 'src', 'shared'));
  copyTree(path.join(REPO, 'src', 'cli'), path.join(dir, 'src', 'cli'));
  copyTree(path.join(REPO, 'src', 'main'), path.join(dir, 'src', 'main'));
  fs.symlinkSync(path.join(REPO, 'build'), path.join(dir, 'build')); // bus-binding.ts loads the ABI-127 native build from build/bus-abi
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
