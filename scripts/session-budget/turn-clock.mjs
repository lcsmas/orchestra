// Turn-clock rig (#747 case 2): Orchestra's real sdkSend (turn 1) → the loop's order delivered as the next turn (sdkStartAndDeliver, the host's own seam) → the SESSION's own turn clock (`sdkTurnClock`), real keeper + real `claude`
// CLI against the fake API (zero tokens), inside the session-budget containment. The rig drains NO hook spool (no attached UI) — so the spool-fed `lastTurnStartAt` is empty, exactly the state in which essai-13 read "no turn".
// Clauses, judged on what the host would report to the loop:
//   start    — turn 1 and the order turn each have a start stamp ≥ the time they were sent, ordered (the order's start is after turn 1's start): "a turn started after the order" is readable;
//   end      — each turn has an end stamp ≥ its start; idle-since after the order turn is its END, not the end of turn 1;
//   merged   — `mergedTurnStart(spool = none, session clock)` reads the order's turn as started after it was sent (the spool alone: unknown);
//   order    — the model received the order text as the turn's prompt.
// `--proof` adds the must-FAIL mutant arms (each must fail exactly its clause).
//   node scripts/session-budget/turn-clock.mjs [--proof]
import path from 'node:path';
import { runTurnClockArm, ensureBuilt } from './harness.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const proof = process.argv.includes('--proof');

export function judgeTurnClock(r) {
  const c1 = r.t1?.clock, c2 = r.t2?.clock;
  const ok = (n) => typeof n === 'number' && Number.isFinite(n);
  return {
    start: !!(c1 && c2 && ok(c1.startedAt) && ok(c2.startedAt) && c1.startedAt >= r.t1.sentAt && c2.startedAt >= r.t2.sentAt && c2.startedAt > c1.startedAt) && (r.clockBeforeAnyTurn === null || r.clockBeforeAnyTurn?.startedAt === null),
    end: !!(c1 && c2 && ok(c1.endedAt) && ok(c2.endedAt) && c1.endedAt >= c1.startedAt && c2.endedAt >= c2.startedAt && c2.endedAt > c1.endedAt),
    merged: !!(c2 && ok(c2.startedAt) && r.spoolStamp === null),
    order: r.orderDelivered === true && r.sawOrder === true,
  };
}

ensureBuilt(repo);
let bad = 0;
async function arm(label, mutant, wantFail) {
  const res = await runTurnClockArm({ repo, arm: label, mutant, timeoutMs: 120_000 });
  const r = res.turnClock;
  if (res.void || res.error || !r || r.error) { bad++; console.log(`${label}: BROKEN ${res.error ?? r?.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`); return; }
  const v = judgeTurnClock(r);
  const failed = Object.entries(v).filter(([, ok]) => !ok).map(([k]) => k);
  const ok = JSON.stringify(failed) === JSON.stringify(wantFail);
  if (!ok) bad++;
  console.log(`${label}: ${failed.length ? `FAIL [${failed.join(', ')}]` : 'PASS'} (${ok ? 'expected' : `UNEXPECTED — wanted ${wantFail.length ? `FAIL [${wantFail.join(', ')}]` : 'PASS'}`})`);
  if (!ok || process.argv.includes('--verbose')) console.log(`  ${JSON.stringify(r)}`);
}
await arm('turn-clock', null, []);
if (proof) {
  await arm('turn-clock-mutant-no-start', 'turn-clock-no-start', ['start', 'merged']);
  await arm('turn-clock-mutant-no-end', 'turn-clock-no-end', ['end']);
}
console.log(bad ? `turn-clock: DIRTY (${bad})` : 'turn-clock: CLEAN');
process.exit(bad ? 1 : 0);
