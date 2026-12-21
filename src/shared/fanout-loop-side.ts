// #605 — the loop's own sidecar `<run>/loop.json`: the fields ONLY the loop reads (asked / askedTo / signalled / handled / checksSeen / held / busySince / replaced). `parkTicket`, `choices`, `pause`, `rounds`, `applyPlan` are the REAL
// #603 / #604 names in fanout-state.ts / fanout-plan.ts since the stack-B swap (the compat stubs are gone). `parseState` refuses unknown fields, hence the sidecar (reversible default, ledger #613: the loop-only fields stay out of state.json).
import fs from 'node:fs';
import path from 'node:path';
import { readState, SeatRefusal, stateFile, updateState, type FanoutState } from './fanout-state.ts';

export interface LoopSide {
  /** #605-only (not in the freeze): upstream → the head the author was asked to connect to, per dependent. Asked once per (dependent, upstream, head). */
  asked: Record<string, Record<string, string>>;
  /** #605-only: dependent → upstream → the IMPLEMENTER workspace id the ask went to (a replaced author is asked again). */
  askedTo: Record<string, Record<string, string>>;
  /** #605-only: tickets whose implementer said it nominated, read from the mail but not yet turned into a head in the state (mail is consumed on read: this makes the hand-off from `mail` to `nominations` survive a kill). */
  signalled: Record<string, true>;
  /** #605-only: mail seq → `listed` (a question's choice is written, its answer not yet sent) | `done`. Pruned past each ack. */
  handled: Record<string, 'listed' | 'done'>;
  /** #605-only: head → the check names the last poll saw (the "identical on two polls" guard of decideDelivery). */
  checksSeen: Record<string, string>;
  /** #605-only: tickets whose start Admission held (reported by `fleet.start()`) → the head the ticket had when it was held ('' = none); the hold is over once the ticket shows another head. One entry = one hold EPISODE. */
  held: Record<string, string>;
  /** #605-only: wait key (`held:T`, `review:T:head`, `ci:T:head`) → when the loop first waited on it; a wait counts as progress only for a bounded time. */
  busySince: Record<string, string>;
  /** #605-only: `rev:T:head` / `impl:T:head` → how many times a dead reviewer / implementer was replaced for that head (the cap of `LoopOptions.maxReplacements`). */
  replaced: Record<string, number>;
  /** #628 — ticket → the delivery refusal orders sent to its implementer: `head` it had, `n` orders sent for it (2 with no new head ⇒ the implementer is replaced), `at` the last order, `replacing` = released on purpose (a respawn that is no death). */
  /** #649 — dependent → how many times a CONNECT was sent again because its upstream moved (the report counts them). */
  reconnects: Record<string, number>;
  orders: Record<string, { head: string; n: number; at: string; reason: string; replacing?: true; /** #731: the time a turn must have started after to count as read (default `at`; a pause's reset moves `at`, not this) */ sentAt?: string; /** #731: the last outcome of this order journaled (`wake-outcome`) */ outcomeSeen?: string }>;
  /** idle-rule — idle rule state per owed thing (`rev:<ws>:<head>` / `connect:<ticket>:<up>:<head>:<ws>`): when the agent was last woken for it / when it was released. The agent id is in the key: a replacement starts clean. */
  idle: Record<string, { wokenAt?: string; replacedAt?: string; /** #731: when the ONE explicit re-order went out; `outcomeSeen` = the last wake outcome journaled for the current send */ reorderedAt?: string; outcomeSeen?: string }>;
  /** The host's pause of the run, when the loop last saw one (ISO of the first pass that saw it; absent = not paused): what makes the resume reset run exactly once, even over a loop restart. */
  hostPause?: { since: string; by: string | null };
  /** #717 — events the journal could not write (disk full, a directory in the way…): the run went on. `reported` = how many of them a later pass said in the journal itself; `audit` reads `count` (the journal cannot count its own gaps). */
  journalFailed?: { count: number; reported?: number; last: string; at: string };
  /** #676 — open point id → the orders sent for it: `head` the `about` ticket had, `n` orders for that head, `at` the last, `total` over every head (the fixed rule decides at the cap). */
  pointOrders: Record<string, { head: string; n: number; at: string; total: number }>;
  /** #724 — ticket → its implementer's `fanout nominate` (the head it nominated, the interface versions that head builds on, when, by whom). A signal the loop reads at `nominations`, whether or not the ping reached it; absent = never nominated. */
  nominated?: Record<string, { head: string; follows: Record<string, number>; at: string; by: string }>;
  /** #744 — ticket → the head its implementer signalled that is ALREADY in the target (no commit of its own): never nominated, never a PR (the forge refuses `No commits between`). `n` orders sent to push work, `at` the last. Absent = none. */
  /** #751 — ticket → the « fixed » its implementer reported (mail read, the head it stood on, the note): consumed by a new head (the ordinary re-review) or by a re-read of the SAME head (`fanout-loop-reread.ts`). Absent = none. */
  fixed?: Record<string, { at: string; head: string; note: string }>;
  /** #771 — ticket → its clock (`fanout-loop-ladder.ts`): the fingerprint of its state, the turn state, since when nothing changed, the rungs of the ladder climbed in this state (`rung`) and when the last went out, the last sign of life of its actor. Absent = not watched yet. (Replaces #751's `watch`.) */
  ladder?: Record<string, { fp: string; state: string; since: string; rung: number; rungAt?: string; lifeAt?: string }>;
  /** #771 — ticket → the last sign of life that is not a running turn (a bus message, a CI check that moved): what it was (`key`, so it counts once) and when. */
  life?: Record<string, { key: string; at: string }>;
  /** #753 rule 3 — ticket → its implementer's LAST statement (status / worker_done mail, clipped): quoted with the reviewer's in a `disagreement` park. Absent = it said nothing. */
  said?: Record<string, { at: string; head: string; body: string }>;
  /** #753 rule 2 — ticket → the wait its implementer is in while it may hold containers: the wait class, since when, the containers counted at the last ask, the asks sent (≤ 2), when the first / last went out, when the journal said « still held », when they were seen gone. Absent = no wait episode. */
  freed?: Record<string, { wait: string; since: string; held: number; asks: number; askedAt?: string; lastAskAt?: string; stillAt?: string; freedAt?: string }>;
  /** #775 — ticket → the head with ZERO Actions runs: since when the loop has seen it so (the clock restarts at an external pause's lift), the re-deliveries tried (`lastAt` = the last, BEFORE the call), whether `detected` / `unrecovered` was journaled. Absent = every head has runs. */
  ciMissing?: Record<string, { head: string; since: string; attempts: number; lastAt?: string; detected?: true; unrecovered?: true }>;
  /** #856 — ticket → the head its open PR was read CONFLICTING on and the readings in a row (2 = the SYNC order is owed; a MERGEABLE / closed read clears it, UNKNOWN leaves it). */
  conflicting?: Record<string, { head: string; n: number }>;
  /** #823 — ticket → what the ladder last read of the CI of its head: the checks' signature (name = status:job), the checks RED now, when. A new signature is the CI's sign of life; a red makes the turn the implementer's (`ci-red`). */
  ciRead?: Record<string, { head: string; sig: string; red: string[]; at: string }>;
  /** #823 — ticket → a CI that FROZE on `head` (no job started or finished for the deadline): the re-deliveries made (#775's close + reopen, ≤ `CI_REDELIVER_MAX`), and whether the ONE human escalation went out. A frozen CI never parks the ticket. */
  ciFrozen?: Record<string, { head: string; n: number; escalated?: true; lastAt?: string }>;
  /** #794 — ticket → what the LOOP read in the JUnit reports of the head's CI for each criterion test file (conclusive reads only: a pending / no-run read is made again): `head`, when, and per file the read (`ci` = a JUnit report holds `PASS <file>` (job + id + line), `ci-red` = `FAIL`, `absent` = a report was published and the file is not in it, `job-skipped` = every job was skipped, `no-report` = the CI published no report). Absent = never read. */
  ciReads?: Record<string, { head: string; at: string; reads: Record<string, { read: 'ci' | 'ci-red' | 'absent' | 'job-skipped' | 'no-report'; job?: string; jobId?: string; line?: string; doneAt?: string }> }>;
  /** #929 — the run-start probe of the target branch's CI reports (once per run): when, and how many JUnit reports its latest runs hold (null = unreadable). `ciNoReport` = a criterion of the run read `no-report` (heads the closing report). */
  ciProbe?: { at: string; reports: number | null };
  ciNoReport?: true;
  /** #794 — ticket → the loop's read of the head's CI BEFORE its reviewer is briefed: `wait` (CI of the head not finished / no run yet: no review order goes out, bounded by `ciWaitMs`), `ready` (read; the proofs are in `ciReads`), `expired` (waited the bound: the reviewer runs what is left); `criteria` = criterion → `<path>::<name>` from the PR body's `## Criteria tests`. Absent = never read. */
  ciPre?: Record<string, { head: string; since: string; state: 'wait' | 'ready' | 'expired'; criteria: Record<string, string> }>;
  /** #930 — ticket → the interdiff of its OWN patch since the approved head `from`, for `head` (the loop wrote it before the review order; the host's `fanout review` renders it into the brief). Absent = none: the reviewer reads the whole candidate. */
  interdiff?: Record<string, { head: string; from: string; text: string; at: string }>;
  /** #775 — the forge's own outage (githubstatus) the loop has journaled as an EXTERNAL pause, since when. Absent = none open. */
  external?: { since: string; what: string };
  /** #788 — the run is over: when the loop released its members (ISO), the exit code, and each member with its transcript directory. `fanout audit` counts what a member did AFTER `at` (must be 0). Cleared when the loop runs again. */
  ended?: { at: string; exit: number; members: Array<{ ws: string; role: string; ticket: string | null; dir: string | null; live: boolean }> };
  /** #1004 — ticket → the head whose `gh pr create` GitHub refused for a reason waiting does not cure (« Head ref must be a branch », « No commits between »): the error, since when. The implementer is ordered to push; the ladder reads the turn as its own. Absent = none. */
  openRefused?: Record<string, { head: string; error: string; at: string }>;
  emptyHeads?: Record<string, { head: string; n: number; at: string; /** a follow-up carrying an open point: its head is RECORDED (no PR) and its reviewer verifies « nothing to change » */ claim?: true }>;
}
/** `FanoutState` + the sidecar.  */
export type LoopState = FanoutState & { loop: LoopSide };

const sideEmpty = (): LoopSide => ({ asked: {}, askedTo: {}, signalled: {}, handled: {}, checksSeen: {}, held: {}, busySince: {}, replaced: {}, orders: {}, pointOrders: {}, reconnects: {}, idle: {} });
const sideFilePath = (home: string, run: string): string => path.join(path.dirname(stateFile(home, run)), 'loop.json');

function sideRead(file: string): LoopSide {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LoopSide>;
    return { ...sideEmpty(), ...raw };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return sideEmpty();
    throw new SeatRefusal('loop-side-unreadable', `${file} is not readable JSON: refusing to run on a half-known state`);
  }
}
function sideWrite(file: string, side: LoopSide): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(side, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const sideStrip = (s: LoopState): FanoutState => { const { loop: _l, ...rest } = s; return rest; };

/** #794 — the loop's sidecar alone (never throws on a missing file: an empty side). */
export function readLoopSide(home: string, run: string): LoopSide { return sideRead(sideFilePath(home, run)); }
export function readLoopState(home: string, run: string): LoopState | null {
  const st = readState(stateFile(home, run));
  return st ? { ...st, loop: sideRead(sideFilePath(home, run)) } : null;
}
/** Read-modify-write of the state AND its sidecar under the state's lock. `mutate(null)` = no state yet. */
export function updateLoopState(home: string, run: string, mutate: (cur: LoopState | null) => FanoutState | LoopState): LoopState {
  let out!: LoopState;
  updateState(stateFile(home, run), (cur) => {
    const side = sideRead(sideFilePath(home, run));
    const next = mutate(cur ? { ...cur, loop: side } : null);
    out = { ...next, loop: (next as Partial<LoopState>).loop ?? side }; // a pure state helper (parkTicket, recordChoice…) spreads `loop` along; a bare FanoutState keeps the side it was read with
    sideWrite(sideFilePath(home, run), out.loop);
    return sideStrip(out);
  });
  return out;
}
export const withLoop = (s: FanoutState, loop: LoopSide = sideEmpty()): LoopState => ({ ...s, loop });

/** #788 — the loop process's heartbeat, `<run>/loop.alive` (a single JSON line, atomic write): `at` = the last time it said it lived (the loop's clock), `paused` = it exited 4 on purpose and keeps its members (a pause is made to resume). The host's reaper (`fanout-loop-reaper.ts`) closes a run whose loop stopped beating without an exit. Absent = a run no loop led (never reaped). */
export interface LoopBeat { at: string; paused?: true }
const beatFilePath = (home: string, run: string): string => path.join(path.dirname(stateFile(home, run)), 'loop.alive');
export function writeBeat(home: string, run: string, at: string, paused = false): void {
  const file = beatFilePath(home, run);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ at, ...(paused ? { paused: true } : {}) })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function readBeat(home: string, run: string): LoopBeat | null {
  try {
    const b = JSON.parse(fs.readFileSync(beatFilePath(home, run), 'utf8')) as Partial<LoopBeat>;
    return typeof b.at === 'string' && Number.isFinite(Date.parse(b.at)) ? { at: b.at, ...(b.paused ? { paused: true as const } : {}) } : null;
  } catch { return null; }
}
