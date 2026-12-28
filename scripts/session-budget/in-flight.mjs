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
  // #1228: a message opening with a file path is no command: read in the same turn.
  'path': ['path', (r) => r.folded && r.turns === 1],
  // 4: cancel — never received; too late, the human is told (false).
  'cancel': ['cancel', (r) => r.removed === true && JSON.stringify(r.trayAfter) === '["Y-KEEP me"]' && r.never && r.keptOther && r.lateRemove === false],
  // 5: edit — only the new text, order kept; too late, false and nothing sent twice.
  'edit': ['edit', (r) => r.edited === true && JSON.stringify(r.trayAfter) === '["E-A first","E-B-NEW second","E-C third"]' && r.noOld && r.orderKept && r.once && r.lateEdit === false && r.nothingTwice && r.afterEdit && r.idsKept && r.escaped],
  // #1216 — 1: mail of every kind and the wake announcing it reach a busy agent in its current turn.
  'auto-mail': ['mail', (r) => ['dispatch', 'ask', 'status'].every((k) => r[k]?.sameTurn && r[k].turns === 1)],
  // #1216 — 2: at most one outstanding wake; 3: delivered live = read, late = taken back; 7: the agent row stays compact.
  'one-wake': ['wake', (r) => r.outstanding === 1 && r.merged && r.reachedOnce && r.turns === 1],
  'receipt': ['peer', (r) => r.outcome === 'started' && r.readWhenReported && r.late === 'timeout' && r.lateNever && r.lateTray === 0],
  'agent-row': ['peer', (r) => r.compact && r.reopened],
  // #1216 — 6: a loop order read mid-turn is delivered once and counts as taken.
  'loop-order': ['order', (r) => r.once && r.taken],
  // #1216 — 4 + 5: a Pause takes back what is unread before the interrupt, starts no turn, the Resume delivers once; a person's passes.
  'pause-hard': ['pause-hard', (r) => r.interrupted && r.paused.autoSeen === 0 && r.paused.running === null && r.paused.ends === 1 && r.paused.held && r.once],
  'pause-soft': ['pause-soft', (r) => r.paused.autoSeen === 0 && r.paused.running === null && r.paused.ends === 1 && r.paused.held && r.once],
  'pause-human': ['pause-hard', (r) => r.humanWhilePaused],
  // #1216 — 3: a tool longer than the standard bound does not send the message to the inbox; 7: a restart keeps the sender.
  'long-tool': ['peer', (r) => r.longTool.outcome === 'started' && r.longTool.sameTurn && r.longTool.turns === 1],
  'restart-peer': ['peer', (r) => r.restartPeer.kept === 1 && r.restartPeer.from === 'ws-if-coord'],
  // #1216 — 4: the same after an app relaunch, the kept CLI holding the message and no session attached.
  'pause-relaunch-hard': ['pause-relaunch-hard', (r) => r.paused.autoSeen === 0 && r.paused.held && r.paused.ends === 1 && r.once],
  'pause-relaunch-soft': ['pause-relaunch-soft', (r) => r.paused.autoSeen === 0 && r.paused.held && r.paused.ends === 1 && r.once],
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
  // A message that opens a turn keeps its Rewind, also when a turn the CLI started by itself came first.
  'cli-turn-opener': ['cliturn', (r) => r.rewindable === true && r.midTurn === false && r.once],
  // An app relaunch keeps what the CLI holds in the tray: cancellable, or shown once when read.
  'relaunch': ['relaunch', (r) => JSON.stringify(r.inTray) === '["K1-HELD note"]' && r.shownOnce === 1 && r.sentOnce && r.cancelled === true && r.never],
  // The phone shows a waiting row as the desktop does: an attachment named, an agent's sender.
  'phone-rows': ['phone', (r) => JSON.stringify(r.rows) === '[["(image)",null],["build is green","impl-7"]]'],
  // What the CLI read while the app was away is not listed as waiting.
  'relaunch-read-away': ['away', (r) => r.running && r.tray.length === 0 && r.history === 1 && r.pending === 0],
  // A restored row keeps its attachments through an edit.
  'relaunch-edit-attachments': ['restored', (r) => r.edited === true && r.image && r.old === 0],
  // 10: a restart with an unread message delivers it exactly once, with its picture.
  'restart': ['restart', (r) => r.before.tray.length === 1 && r.before.sent === 0 && r.once && r.image && r.pendingLeft === 0 && r.keptOnFailure],
};

// ── #1215: Ctrl/Cmd+Enter and Escape. Their scenarios run in their own arm, so each arm stays inside its time limit. ──
const all = (xs, v) => Array.isArray(xs) && xs.length > 0 && xs.every((x) => x === v);
const quiet = (r) => r.errors.length === 0;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NOW_CLAUSES = {
  // read before the command ends, which moves to the background and finishes
  'ctrl-enter-background': ['now-background', (r) => quiet(r) && r.duringCommand && r.movedToBackground],
  // a reply with no command is cut: read at once, no error row
  'ctrl-enter-cut': ['now-cut', (r) => quiet(r) && r.readAfterMs < 3000 && r.replies === 0 && r.once === 1 && r.running === false],
  'ctrl-enter-cut-turn': ['now-cut-turn', (r) => quiet(r) && r.gated && r.running],
  // waiting messages + draft = one message for the model, one bubble each live and after reopening
  'ctrl-enter-joined': ['now-joined', (r) => quiet(r) && r.waitingBefore === 2 && r.duringCommand && r.oneMessage && r.order && all(r.once, 1) && r.waitingAfter === 0
    && same(r.live, ['WAIT1-join', 'WAIT2-join', 'DRAFT-join']) && r.rewindable === 0],
  'ctrl-enter-reopened': ['now-joined', (r) => same(r.reopened, ['WAIT1-join', 'WAIT2-join', 'DRAFT-join'])],
  'ctrl-enter-twice': ['now-twice', (r) => quiet(r) && r.order && all(r.once, 1)
    && same(r.live, ['WAIT1-twice', 'DRAFT1-twice', 'DRAFT2-twice']) && same(r.reopened, r.live)],
  'ctrl-enter-theirs': ['now-theirs', (r) => quiet(r) && r.waited && !r.tookAgent && !r.tookSlash],
  'ctrl-enter-slash': ['now-slash', (r) => quiet(r) && r.shell === 0 && r.alone && r.commandFinished && !r.movedToBackground],
  'ctrl-enter-then-escape': ['now-then-escape', (r) => quiet(r) && r.idle && r.running === false],
  'ctrl-enter-retry': ['now-retry', (r) => r.resent.length === 1 && r.resent[0] === 'FAIL-ONCE instead'],
  'ctrl-enter-gone': ['now-gone', (r) => quiet(r) && r.removed === true && r.first === 0 && r.second === 1 && r.draft === 1],
  'ctrl-enter-read': ['now-read', (r) => quiet(r) && r.times === 1 && r.draft === 1],
  'ctrl-enter-empty': ['now-empty', (r) => quiet(r) && r.duringCommand && r.order && all(r.once, 1) && !r.emptyBubble && r.waitingAfter === 0],
  'ctrl-enter-human-only': ['now-human-only', (r) => r.agent.code !== 0 && /only the human/.test(r.agent.stderr) && r.agentTextSeen === 0 && same(r.movedToBackground, [])
    && r.shell.code === 0 && r.shellDuringCommand],
  'escape-reads-waiting': ['esc', (r) => quiet(r) && r.interrupted && r.commandKilled && r.order && all(r.once, 1) && r.waitingAfter === 0],
  'escape-alone-stays': ['esc-alone', (r) => quiet(r) && r.requestsAfter === 0 && r.commandKilled && r.running === false],
};
const scenariosOf = (clauses) => [...new Set(clauses.map((c) => (CLAUSES[c] ?? NOW_CLAUSES[c])[0]))];
/** #1216's scenarios (messages nobody typed), in their own arms: every scenario in one arm would not fit its time limit. */
const AUTO_MAIL_SCENARIOS = ['mail', 'wake', 'peer', 'order'];
const AUTO_PAUSE_SCENARIOS = ['pause-hard', 'pause-soft', 'pause-relaunch-hard', 'pause-relaunch-soft'];
const AUTO_MUTANTS = ['if-auto-waits', 'if-wake-stacks', 'if-receipt-no-take-back', 'if-receipt-gives-up', 'if-restart-drops-peer', 'if-read-unstamped', 'if-pause-keeps-unread', 'if-pause-no-reattach'];
const BEFORE_SCENARIOS = scenariosOf(Object.keys(CLAUSES)).filter((s) => !AUTO_MAIL_SCENARIOS.includes(s) && !AUTO_PAUSE_SCENARIOS.includes(s));
const NOW_SCENARIOS = scenariosOf(Object.keys(NOW_CLAUSES));
Object.assign(CLAUSES, NOW_CLAUSES);

export function judge(res, scenarios) {
  return Object.fromEntries(
    Object.entries(CLAUSES)
      .filter(([, [scenario]]) => scenarios.includes(scenario))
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
  'if-hold-until-turn-end': ['same-turn', 'path', 'read-on-name', 'edit', 'attachments', 'question', 'clock-same-turn', 'relaunch', 'relaunch-read-away', 'relaunch-edit-attachments'],
  'if-no-parts': ['joined-parts'],
  'if-no-opener-reset': ['cli-turn-opener'],
  'if-no-restore': ['relaunch', 'relaunch-read-away', 'relaunch-edit-attachments'],
  'if-bare-queue-list': ['phone-rows'],
  'if-no-read-filter': ['relaunch-read-away'],
  'if-restore-bare': ['relaunch-edit-attachments'],
  'if-read-at-send': ['read-on-name', 'next-turn', 'cancel', 'edit', 'attachments', 'question', 'joined-parts', 'restart'],
  'if-no-take-back': ['cancel', 'edit', 'relaunch-edit-attachments'],
  'if-resend-same-uuid': ['edit', 'relaunch-edit-attachments'],
  'if-slash-as-text': ['slash'],
  'if-no-prearm': ['next-turn', 'clock-next-turn'],
  'if-read-restarts-clock': ['read-on-name', 'clock-same-turn'],
  'if-no-carry': ['restart'],
  'if-auto-waits': ['auto-mail', 'one-wake', 'agent-row', 'long-tool'],
  'if-wake-stacks': ['one-wake'],
  'if-receipt-no-take-back': ['receipt'],
  'if-read-unstamped': ['loop-order'],
  'if-pause-keeps-unread': ['pause-hard', 'pause-soft', 'pause-human', 'pause-relaunch-hard', 'pause-relaunch-soft'],
  'if-receipt-gives-up': ['long-tool'],
  'if-restart-drops-peer': ['restart-peer'],
  'if-pause-no-reattach': ['pause-relaunch-soft'],
};

/** #1215's mutants (mutants.mjs) and #1228's, each run on the scenarios of the clauses it must fail. */
const NOW_PROOF = {
  'if-path-as-command': ['path'],
  'if-now-is-next': ['ctrl-enter-background'],
  'if-cut-is-error': ['ctrl-enter-cut'],
  'if-cut-drops-turn': ['ctrl-enter-cut-turn'],
  'if-no-join': ['ctrl-enter-joined', 'ctrl-enter-reopened'],
  'if-rejoin-flattens': ['ctrl-enter-twice'],
  'if-joined-one-block': ['ctrl-enter-reopened'],
  'if-takes-slash': ['ctrl-enter-theirs'],
  'if-slash-at-once': ['ctrl-enter-slash'],
  'if-escape-after-now-hangs': ['ctrl-enter-then-escape'],
  'if-retry-old-prompt': ['ctrl-enter-retry'],
  'if-resend-gone': ['ctrl-enter-gone'],
  'if-empty-noop': ['ctrl-enter-empty'],
  'if-agent-read-now': ['ctrl-enter-human-only'],
  'if-every-send-now': ['ctrl-enter-human-only'],
  'if-escape-drops': ['escape-reads-waiting'],
  'if-escape-goes-on': ['escape-alone-stays'],
};

ensureBuilt(repo);
let bad = 0;
async function arm(label, mutant, wantFail, set) {
  const scenarios = only ? set.filter((s) => only.includes(s)) : set;
  if (!scenarios.length) return;
  const res = await runInFlightArm({ repo, arm: label, mutant, only: scenarios, timeoutMs: 280_000 });
  const r = res.inFlight;
  if (res.void || res.error || !r) { bad++; console.log(`${label}: BROKEN ${res.error ?? 'no result'}${res.root ? ` (root ${res.root})` : ''}`); return; }
  const failed = Object.entries(judge(r, scenarios)).filter(([, ok]) => !ok).map(([k]) => k);
  const want = wantFail.filter((c) => scenarios.includes(CLAUSES[c][0]));
  const ok = JSON.stringify([...failed].sort()) === JSON.stringify([...want].sort());
  if (!ok) bad++;
  console.log(`${label}: ${failed.length ? `FAIL [${failed.join(', ')}]` : 'PASS'} (${ok ? 'expected' : `UNEXPECTED — wanted ${want.length ? `FAIL [${want.join(', ')}]` : 'PASS'}`})`);
  if (!ok || process.argv.includes('--verbose')) console.log(`  ${JSON.stringify(r)}`);
}
// Each arm is its own contained process (own network + pid namespace, own scratch home), so a few run side by side.
const PARALLEL = 3;
const pick = arg('--mutant');
const jobs = [
  ...(process.argv.includes('--mutants-only') ? [] : [['in-flight', null, [], BEFORE_SCENARIOS], ['in-flight-keys', null, [], NOW_SCENARIOS], ['in-flight-auto', null, [], AUTO_MAIL_SCENARIOS], ['in-flight-auto-pause', null, [], AUTO_PAUSE_SCENARIOS]]),
  ...(proof ? Object.entries(PROOF).filter(([m]) => !pick || pick === m).map(([m, want]) => [`mutant-${m}`, m, want, AUTO_MUTANTS.includes(m) ? scenariosOf(want) : BEFORE_SCENARIOS]) : []),
  ...(proof ? Object.entries(NOW_PROOF).filter(([m]) => !pick || pick === m).map(([m, want]) => [`mutant-${m}`, m, want, scenariosOf(want)]) : []),
];
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) await arm(...job);
}));
console.log(bad ? `in-flight: DIRTY (${bad})` : 'in-flight: CLEAN');
process.exit(bad ? 1 : 0);
