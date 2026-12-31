// #605 (ledger #613, FROZEN NAMES v1) — the three ports of the Boucle: the fleet (agents + the run's mail), the forge (pull requests + CI) and git. Types only: `runLoop` (fanout-loop.ts) never touches the world except through them,
// so the same loop runs on the dummy fleet (fanout-loop-dummy.ts) and, later, on the real one.
import type { StartResult } from './fanout-start.ts';

/** One message of the run's mail. `ticket` = the ticket the host could attribute it to (null = unknown: the loop then maps the sender through the state). */
export interface LoopMail { seq: number; kind: string; sender: string; ticket: string | null; body: string }

/** #747 — how an order reached its member: `prompt` = the host started a turn of the member with the order text itself (no lot, no ack, no wake throttle); `bus` = a bus message (the host wakes the member with "lot pending", once per 5 min, and the order is only
 *  read when the member checks and acks the lot before it). `ok: false` = not delivered (`why` says); `held` = the host accepted it and holds it behind Admission (low memory), delivered on release. */
export interface Delivery { path: 'prompt' | 'bus'; ok: boolean; why?: string; held?: boolean; /** #774 rule 4 — the bus sequence of the order message (path `bus`): what `FleetPort.acked` is asked about */ seq?: number }

/** #788 — one member of an ended run: its role, ticket, transcript directory (what `fanout audit` reads the after-end tokens from), whether the host archived it now, and whether it is STILL live after the release (the loop journals it; the rule makes it none). */
export interface EndedMember { ws: string; role: 'implementer' | 'reviewer'; ticket: string | null; dir: string | null; archived: boolean; live: boolean }

export interface FleetPort {
  /** The shipped `startRun` WITH `loop: true` (the briefs carry the loop section whether or not the plan came from #604): one implementer per ticket that has none live. A start held by Admission comes back in `waiting` — a wait, never a fault. */
  start(): Promise<StartResult>;
  live(ws: string): boolean;
  /** idle-rule — ms since the agent's session went idle / last wrote (the host's idle clock); null = running, or unknown. Absent = unknown for every agent: the idle rule (`fanout-loop-idle.ts`) never fires. */
  idleFor?(ws: string): number | null;
  /** #731 — did a turn of `ws` START at or after `sinceMs` (epoch ms)? The host's own session state, read with `idleFor` to say what a wake produced: false + idle = no turn (replace now), true + running = wait, true + idle = the turn ended. null / absent = unknown (read as no turn: the pre-#731 rule). */
  turnStartedAfter?(ws: string, sinceMs: number): boolean | null;
  /** #731 — the text of the agent's last answer (its last assistant message), quoted in the one explicit re-order; null = none / unreadable. */
  lastAnswer?(ws: string): Promise<string | null>;
  /** #747 — why the host counts `ws` as WORKING though its session is idle: `process` (a background shell job / a tool process tree of its CLI). #756 rule 2: `container` is NOT work (a live container of an idle member is a resource, never a turn) — a port that still answers it is read as nothing running. null / absent = nothing running: the idle reading stands. */
  workingBy?(ws: string): 'process' | 'container' | null;
  /** #756 rule 3 — how the host reached `idleFor(ws)`: `ended-running` = the row still says running but the session's own turn ended and nothing is in flight or running (a turn that ended « waiting for a background job » no job backs). null / absent = the plain idle status. */
  idleVia?(ws: string): 'ended-running' | null;
  /** #753 rule 2 — how many attributed containers (the Docker relay's `orchestra.ws` label) the host counts for `ws` right now; null / absent = unknown (never read as « holds none »: the rule is not in force for a port that cannot count). */
  containersOf?(ws: string): number | null;
  /** #774 rule 4 — the RECEIPT of an order sent by the bus: did `ws` ack the lot that holds message `seq`? false = not yet (the order is still unread, whatever turns ran), true = read, null / absent = the port cannot tell (the pre-#774 time window applies). */
  acked?(ws: string, seq: number): boolean | null;
  /** Start a turn of an agent with `text` (the loop's ask to connect to an upstream). #747: a port that can says HOW it got there (`Delivery`); void = unsaid (read as delivered, no grace). */
  wake(ws: string, text: string): Promise<Delivery | void>;
  /** Mail to an agent (`answer` = the fixed answer to a question). */
  send(to: string, text: string, kind: 'status' | 'answer'): Promise<void>;
  /** The run's unread mail. The loop is the ONLY reader (one call per pass, in `stepMail`). */
  mail(): Promise<LoopMail[]>;
  /** MAJOR-1 (review 605 r1): `mail()` leaves a message unread until it is acked — the loop acks `upToSeq` (inclusive) only AFTER the batch is processed, so a kill mid-batch loses nothing. */
  ack(upToSeq: number): Promise<void>;
  /** The shipped `review` verb's host op: spawn the ticket's reviewer on `head`, or wake the live one on a new head, or replace a dead one; a no-op when it is already briefed on this head. */
  spawnReviewer(ticket: string, head: string): Promise<{ id: string }>;
  costOf(ticket: string): Promise<{ tokens: number } | null>;
  /** The HOST's pause of this run (hard or douce, an ancestor's included), or null = not paused. Absent = never paused. While it lasts every member is frozen (turns interrupted, tool trees killed, messages parked), so the loop acts on nothing: no stall clock, no order counted, no decision, no replacement, no spawn. A failed read THROWS (unknown is never "not paused"). */
  runPause?(): Promise<{ by: string | null; since: number; resuming: boolean } | null>;
  /** #628 — end the ticket's implementer ON PURPOSE (its branch stays): the next `start()` puts a fresh one on the same branch. */
  replace(ticket: string): Promise<void>;
  /** #788 rule 1 — the run is over (any exit): the host stops EVERY member of it (sessions stopped, workspaces archived — transcripts and branches kept) and marks the run ended on the bus, so no wake can reach one. Answers every recorded member with its transcript directory and whether it is STILL live (must be none). Absent = a port that cannot (the dummy of an older scenario). */
  endRun?(how?: { exit: number; reason: string }): Promise<EndedMember[]>; // #1014: `how` = the exit and its reason — the host's Avis de fin de boucle says them
  /** #788 — the run is led again (a rerun after a pause / park / crash): the host reopens the run `endRun` marked ended, and takes back (#1179: unarchives, same worktree) the recorded members in `back`. Absent = a port with nothing to reopen. */
  beginRun?(back?: string[]): Promise<void>;
  /** idle-rule — end the ticket's recorded REVIEWER on purpose (a silent one that is alive): the next `spawnReviewer` finds it gone and replaces it, as for a dead one. Absent = a port that cannot. */
  replaceReviewer?(ticket: string): Promise<void>;
}

export interface ForgeCheck { name: string; status: 'pending' | 'green' | 'red'; /** Interface log v1.1: MUST change on a re-run (#607's one-re-run-per-ticket rule reads it) */ jobId?: string; /** MAJOR-2: job step count when the forge knows it; 0 = a green that ran nothing (refused), absent = unknown (refused too: nothing proves it ran) */ steps?: number; logExtract?: string; /** additive: ISO time the check reached its status (the loop's readiness order reads it) */ at?: string; /** a red the forge PROVES was cut by its job time limit (fanout-ci-cut.ts) */ timedOut?: true; /** the Actions run of the job, and when it started (absent = unknown): what ties a cut job to the red aggregate that `needs:` it */ run?: string; startedAt?: string }

/** #794 — one Actions job of a head as the LOOP reads it (never what a reviewer says of it): its state only; what ran is in the head's JUnit reports (#929). */
export interface CiJobLog { name: string; jobId: string; status: 'pending' | 'green' | 'red' | 'skipped'; /** ISO time the job finished */ doneAt?: string }
/** #929 — one JUnit report published as an artifact of a run of the head: `name` / `id` = the artifact, `run` = its Actions run, `at` = when it was uploaded, `cases` = its testcases, `files` = per asked test file the verdict its testcases give (FAIL wins over PASS; a file with no passing testcase is absent). */
export interface CiReport { name: string; id: string; run: string; at?: string; cases: number; files: Record<string, { verdict: 'PASS' | 'FAIL'; line: string }> }
/** #929 — what the CI of a head says of the asked test files: the runs, their jobs' states, and the JUnit reports they published (none = « this CI publishes no readable test results »). */
export interface CiTestLog { runs: number; jobs: CiJobLog[]; reports: CiReport[] }

export interface ForgePort {
  /** Idempotent per branch: a second call for the same branch answers the same number. */
  openPr(i: { branch: string; base: string; title: string }): Promise<{ n: number }>;
  /** `mergeable` = GitHub's word (UNKNOWN while it computes). Absent = a port that cannot tell (read as MERGEABLE); a CONFLICTING PR gets no merge ref, so NO Actions run starts on its head (#689). */
  prState(n: number): Promise<{ state: 'open' | 'merged' | 'closed'; head: string; mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' }>;
  checks(n: number, head: string): Promise<ForgeCheck[]>;
  rerun(n: number, names: string[]): Promise<void>;
  /** The status checks the forge requires on `branch`; [] = none declared, null = unreadable. Absent = a port that cannot say: a check cut by time is an ordinary red. */
  requiredChecks?(branch: string): Promise<string[] | null>;
  /** A MERGE COMMIT bound to `matchHead` (refused with `reason: 'head-moved'` when the PR head is another). */
  merge(n: number, matchHead: string, method: 'merge' | 'squash' | 'rebase'): Promise<{ ok: boolean; reason?: string; detail?: string }>;
  /** `comment` (#788 follow-up) = the line the forge posts with the close (the run's end: names the run and why); absent = a bare close. */
  close(n: number, comment?: string): Promise<void>;
  /** #715 — reopen a PR closed without merging (its branch still exists); absent = a port that cannot, the closed PR parks its ticket. Refuses (throws) when the forge does. */
  reopen?(n: number): Promise<void>;
  /** #775 — how many Actions runs the forge holds for `head` (any workflow, any state); null = unknown (never read as « none »). Absent = a port that cannot count: the missing-CI rule is not in force. */
  actionsRuns?(n: number, head: string): Promise<number | null>;
  /** #775 — make the forge dispatch the workflows of `head` again WITHOUT a new sha (never an empty commit): close + reopen the PR (the workflow listens to `reopened`), or `workflow_dispatch`. Answers how it did it; throws when it could not. */
  redeliver?(n: number, head: string): Promise<{ via: 'reopen' | 'dispatch' }>;
  /** #794 — the Actions of EXACTLY `head` (`runs` = how many; 0 = none) and, per job, what its log says of each test file in `files` (repo-relative paths). null = unknown (the head moved, the log cannot be read): the loop then trusts nothing new and keeps its pre-#794 judgement. Absent = a port that cannot read a log. */
  /** #794 — the pull request's body (the implementer's `## Criteria tests` section names the test files before any review). null = unreadable; absent = a port that cannot. */
  prBody?(n: number): Promise<string | null>;
  /** #929 — the JUNIT reports the latest CI runs of the target branch hold (`reports` = the usable ones; 0 = the CI publishes none). null = unreadable. Absent = a port that cannot. */
  targetCiReport?(branch: string): Promise<{ runs: number; reports: number } | null>;
  ciTestLog?(n: number, head: string, files: string[]): Promise<CiTestLog | null>;
  /** #977 — is issue `n` of the run's repository closed? null = unreadable (never read as closed). Absent = a port that cannot: `--after-closed` is refused. */
  issueState?(n: number): Promise<'open' | 'closed' | null>;
  /** #823 — a new pass starts: the pull-request reads of the last one are forgotten. Within a pass one PR is read ONCE (state + head + mergeable + checks), a write to it (rerun / merge / close / reopen / redeliver) forgets its read. A port that never hears of a pass keeps no cache. */
  beginPass?(): void;
  /** #823 — read these pull requests NOW, concurrently (the pass's steps then find them): one `gh pr view` each, in parallel. Never throws; a read that fails is asked again by the step that needs it. */
  prefetch?(ns: number[]): void;
}

/** #775 — what the forge's host says of its own CI service (githubstatus), read by the HOST, never by an agent. `down` = a declared outage of Actions; `detail` = the incident / component status, short. */
export interface ForgeStatus { down: boolean; detail: string }

export interface GitPort {
  head(branch: string): Promise<string | null>;
  tree(sha: string): Promise<string | null>;
  /** Is `branch` (a ref or a sha) an ancestor of `base` — i.e. contained in it. */
  isMerged(branch: string, base: string): Promise<boolean>;
  /** Interface log v1.1 (#607's start check): a branch holding nothing over `base`. */
  emptyBranch(branch: string, base: string): Promise<{ head: string }>;
  deleteBranch(branch: string): Promise<void>;
  /** #683 — the remote branch that is `branch` under other separators (`impl/X` for `impl-X`), null = none. Absent = no adoption (a port that cannot list the remote). */
  twin?(branch: string): Promise<string | null>;
  /** #930 — the ticket's OWN patch (`merge-base(target, head)..head`) of head `a` against head `b`, both read against the CURRENT target: `same` = the lines changed are the same (only the base moved: a clean merge of the target), otherwise `interdiff` names the lines that moved. null = git could not read one of them (never read as « same »). Absent = a port that cannot: no approval is carried. */
  patchCompare?(a: string, b: string, target: string): Promise<{ same: boolean; interdiff: string } | null>;
  /** #1004 — the head `branch` has ON THE REMOTE (the pass's one `ls-remote`, the object fetched), null = the branch is not pushed there. THROWS when the remote cannot be read (unknown is never « not pushed »). Absent = a port that cannot say: the local head is read as before. */
  remoteHead?(branch: string): Promise<string | null>;
  /** #1004 — does `head` hold NO change of its own over `target` (its tree is its merge-base's: only the target merged in)? null = git could not read it (never read as empty). Absent = a port that cannot: only a head contained in the target is empty. */
  ownPatchEmpty?(head: string, target: string): Promise<boolean | null>;
  /** #823 — a new pass starts: what the port read of the remote in the last one is forgotten. Within a pass a branch is fetched at most once, and only when the remote's sha differs from the tracking ref (ONE `ls-remote` per pass). A port that never hears of a pass keeps no cache (today's behaviour). */
  beginPass?(): void;
}
