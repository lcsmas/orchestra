// In-flight rig (#1214): Orchestra's real send path, keeper and `claude` CLI against the fake API (zero tokens), inside the
// session-budget containment. A message sent to a working agent is read in the same turn — judged on what the MODEL received
// and on what the HUMAN sees (the tray, the conversation). One clause per acceptance criterion of #1214; `--proof` adds the
// must-FAIL mutant arms (each must fail exactly its clauses). Later in-flight tickets add their clauses here.
//   node scripts/session-budget/in-flight.mjs [--proof] [--only steer,edit] [--verbose]
import path from 'node:path';
import { runInFlightArm, ensureBuilt } from './harness.mjs';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
const proof = process.argv.includes('--proof');
const only = arg('--only')?.split(',') ?? null;

/** clause → [scenario, judge]. A scenario that timed out or threw fails its clauses. */
export const CLAUSES = {
  // 1: a message sent during a command changes what the agent does next, in the same turn; several are read together, in order.
  'same-turn': ['steer', (r) => r.sameTurn && r.changedPlan],
  // 3: read = named by the stream, not sent: at send it is in the tray and not in the conversation; it moves there later, mid-turn.
  'read-on-name': ['steer', (r) => r.atSend.tray.length === 2 && !r.atSend.inConversation && r.readLater && r.order && r.trayEmpty],
  // 2: during a reply with no tool call it opens the next turn; a slash command runs when the turn ends.
  'next-turn': ['text', (r) => r.notInFirst && r.opensNext && r.rewindable],
  'slash': ['slash', (r) => r.notFolded && r.ranAsCommand && r.turns === 2],
  // 4: cancel — never received; too late, the human is told (false).
  'cancel': ['cancel', (r) => r.removed === true && JSON.stringify(r.trayAfter) === '["Y-KEEP me"]' && r.never && r.keptOther && r.lateRemove === false],
  // 5: edit — only the new text, order kept; too late, false and nothing sent twice.
  'edit': ['edit', (r) => r.edited === true && JSON.stringify(r.trayAfter) === '["E-A first","E-B-NEW second","E-C third"]' && r.noOld && r.orderKept && r.once && r.lateEdit === false && r.nothingTwice && r.afterEdit && r.idsKept && r.escaped],
  // 7: image + PDF follow the same rule.
  'attachments': ['image', (r) => r.waiting && r.sameTurn && r.kinds.includes('image') && r.pdfGiven && r.shown === 2],
  // 8: with a question pending the message stays waiting, and is read after the answer.
  'question': ['question', (r) => r.whilePending.tray.includes('Q-STEER meanwhile') && !r.whilePending.inConversation && r.whilePending.turns === 0 && r.answered && r.readAfter],
  // 9: one turn answering several messages keeps its elapsed clock and ends once (the session's own stamp moves to the read,
  // #1212, for the fanout loop); a message that opens the next turn keeps it « working ».
  'clock-same-turn': ['steer', (r) => r.elapsedFrom && r.clock.after.startedAt >= r.clock.started && r.clock.after.endedAt >= r.clock.after.startedAt && r.clock.running === null && r.clock.foldRunning === false],
  'clock-next-turn': ['text', (r) => typeof r.between.running === 'string' && r.between.clock.startedAt >= r.between.clock.endedAt && r.runningWhileSecond && r.after === null],
  // #1215: joined messages are one message for the model, one bubble each for the human, none with Rewind.
  'joined-parts': ['parts', (r) => r.set === true && JSON.stringify(r.shown) === '["J-ONE","J-TWO"]' && r.rewindable === 0 && r.midTurn && r.sent === 1 && r.gone === false],
  // 10: a restart with an unread message delivers it exactly once, with its picture.
  'restart': ['restart', (r) => r.before.tray.length === 1 && r.before.sent === 0 && r.once && r.image && r.pendingLeft === 0 && r.keptOnFailure],
};

export function judge(res) {
  return Object.fromEntries(
    Object.entries(CLAUSES)
      .filter(([, [scenario]]) => !only || only.includes(scenario))
      .map(([clause, [scenario, ok]]) => {
        const r = res.results[scenario];
        let pass = false;
        try { pass = !!r && !!ok(r); } catch { pass = false; }
        return [clause, pass];
      }),
  );
}

/** Each mutant removes one behaviour (mutants.mjs `if-*`) and must fail exactly these clauses. */
export const PROOF = {
  'if-hold-until-turn-end': ['same-turn', 'read-on-name', 'edit', 'attachments', 'question', 'clock-same-turn'],
  'if-no-parts': ['joined-parts'],
  'if-read-at-send': ['read-on-name', 'next-turn', 'cancel', 'edit', 'attachments', 'question', 'joined-parts', 'restart'],
  'if-no-take-back': ['cancel', 'edit'],
  'if-resend-same-uuid': ['edit'],
  'if-slash-as-text': ['slash'],
  'if-no-prearm': ['next-turn', 'clock-next-turn'],
  'if-read-restarts-clock': ['read-on-name', 'clock-same-turn'],
  'if-no-carry': ['restart'],
};

ensureBuilt(repo);
let bad = 0;
async function arm(label, mutant, wantFail) {
  const res = await runInFlightArm({ repo, arm: label, mutant, only, timeoutMs: 280_000 });
  const r = res.inFlight;
  if (res.void || res.error || !r) { bad++; console.log(`${label}: BROKEN ${res.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`); return; }
  const failed = Object.entries(judge(r)).filter(([, ok]) => !ok).map(([k]) => k);
  const want = wantFail.filter((c) => !only || only.includes(CLAUSES[c][0]));
  const ok = JSON.stringify([...failed].sort()) === JSON.stringify([...want].sort());
  if (!ok) bad++;
  console.log(`${label}: ${failed.length ? `FAIL [${failed.join(', ')}]` : 'PASS'} (${ok ? 'expected' : `UNEXPECTED — wanted ${want.length ? `FAIL [${want.join(', ')}]` : 'PASS'}`})`);
  if (!ok || process.argv.includes('--verbose')) console.log(`  ${JSON.stringify(r)}`);
}
// Each arm is its own contained process (own network + pid namespace, own scratch home), so a few run side by side.
const PARALLEL = 3;
const pick = arg('--mutant');
const jobs = [
  ...(process.argv.includes('--mutants-only') ? [] : [['in-flight', null, []]]),
  ...(proof ? Object.entries(PROOF).filter(([m]) => !pick || pick === m).map(([m, want]) => [`mutant-${m}`, m, want]) : []),
];
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) await arm(...job);
}));
console.log(bad ? `in-flight: DIRTY (${bad})` : 'in-flight: CLEAN');
process.exit(bad ? 1 : 0);
