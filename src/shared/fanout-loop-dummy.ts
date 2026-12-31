// #605 (ledger #613) — the DUMMY FLEET the loop is measured on: scripted agents, an in-memory git, a PR host and a CI, all on a VIRTUAL clock (`sleep` advances it and runs what is due), driven by `scenario.json` v1.
// The agents' effects go through the REAL modules wherever they exist (`startRun` for the launch, `decideReview`/`claimReviewer`/`recordWake` for the reviewer, `recordReview` for a verdict, `updateState` for the file):
// the only thing faked is the world around them. Every act is appended to an event log the judge (fanout-loop-judge.ts) reads. Refused unless ORCHESTRA_FANOUT_DUMMY=1 at the CLI.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CiJobLog, CiTestLog, Delivery, EndedMember, FleetPort, ForgeCheck, ForgePort, ForgeStatus, GitPort, LoopMail } from './fanout-loop-ports.ts';
import { readLoopState, updateLoopState, withLoop, type LoopState } from './fanout-loop-side.ts';
import type { Plan } from './fanout-plan.ts';
import { decideReview, claimReviewer, recordWake, reviewerName, nthReviewer, settleReviewer } from './fanout-review.ts';
import { recordImplementerChoice, recordReview, reviewHeadOf, type RecordInput } from './fanout-record.ts';
import { journalFromVerb } from './fanout-loop-events.ts';
import { pauseRecordEvent, resumeTurnEvent } from './pause-resume-turn.ts';
import { journalRecord } from './fanout-journal.ts';
import { criteriaLines } from './fanout-criteria.ts';
import { ciProvenOf } from './fanout-loop-ci-read.ts';
import { ciAwaited } from './fanout-loop-ci-preread.ts';
import { contractsOf, ownerCriteriaOf } from './fanout-contracts.ts';
import { LOOP_BRIEF } from './fanout-implementer-brief.ts';
import { implementerName, startRun, type StartResult } from './fanout-start.ts';
import { applyPlan, type PlanContract } from './fanout-plan.ts';
import { addressablePoints, answerRecheck, recordOpenPoint } from './fanout-open-point.ts';
import { applyTicketPatch, criteriaTestsOn, effectiveSpec, FanoutStateError, newState, SeatRefusal, stateFile } from './fanout-state.ts';
import { judgeRun, type Ev, type Violation } from './fanout-loop-judge.ts';
import { recordNomination } from './fanout-nominate.ts';
import type { ContractPlanRequest } from './fanout-contract-point.ts';
import { interdiffOf } from './fanout-loop-carry.ts';
import { DEFAULT_OPTIONS, runLoop, type LoopDeps, type LoopOptions, type LoopResult } from './fanout-loop.ts';
import type { LoopSignal } from './fanout-loop-pass.ts';

export const STEP_KINDS_IMPLEMENTER = ['code', 'nominate', 'fix', 'connect', 'sync', 'retree', 'wait', 'die', 'choice', 'point', 'address', 'repush', 'push', 'recheck', 'fixnc', 'status', 'localmerge', 'localcode', 'pushmerge'] as const; // #1004: status = a `status` mail with `text` (a memory warning is one); localmerge = the target merged into the branch LOCALLY, never pushed (the remote has no such branch); localcode = a commit of its own made locally and never pushed; pushmerge = the same merge, pushed — a head with no change of its own // fixnc (#751) = reports « fixed » with NO new commit (the PR body was edited); fix with `onOrder` waits for the loop's corrections batch; push (#744) = waits for the loop's EMPTY HEAD order, then pushes a commit of its own; die = the implementer's workspace ends (its branch stays); choice = `fanout choice` (#675: with `narrows` when the option cuts a ticket sentence)
export const STEP_KINDS_REVIEWER = ['approve', 'changes', 'die', 'silent'] as const; // die = the reviewer's workspace ends with no record; silent = alive, never records
export interface Step { do: (typeof STEP_KINDS_IMPLEMENTER)[number] | (typeof STEP_KINDS_REVIEWER)[number]; afterMs?: number;
  /** #731: a step started by a MESSAGE (an ask / an order) takes this long to run: the agent is in a running turn meanwhile (default 1 s) */
  turnMs?: number; findings?: string[]; head?: string;
  /** `sync` step (#930): the merge of the target had a CONFLICT the author resolved by hand — the merge commit carries a change of the ticket's own (its patch is not the one that was approved) */
  conflict?: boolean;
  /** `nominate` step (#724): the agent believes nomination waits for its upstream's CONNECT — it nominates only when the loop's NOMINATE order reaches it (the run-1 behaviour) */
  onOrder?: boolean; // #751: also on a `fix` / `fixnc` step — it waits for the loop's corrections batch (an author that read nothing yet does nothing)
  /** `nominate` step (#724): nominate through `fanout nominate` (writes the loop's nomination record, a signal of its own) — absent = the legacy ping only (a `status` mail), which every older scenario pins */
  viaVerb?: boolean;
  /** `choice` step (#675): the recorded question / option / narrowed ticket sentence */
  question?: string; taken?: string; narrows?: string;
  /** `changes` step (#675): the findings' severity (default BLOCKING), the ticket sentence they quote (`specSentence`) and the choice number the record cites with `--on-choice` */
  severity?: string; sentence?: string; onChoice?: number;
  /** `changes` step (Rule 3): what the findings ask for (default `fix`); `approve` step (Rule 1): the verdict per narrowing choice (default `met` for every one) */
  action?: 'fix' | 'later'; choices?: Record<string, string>;
  /** `changes` step (#680): the contracts of the plan this reviewer finds UNMET (the others it answers met) */
  unmet?: string[];
  /** `approve` / `changes` step (#733): the contracts this reviewer answers `met-equivalent` (the intent met another way: it cites a line and quotes part of the sentence) */
  equivalent?: string[];
  /** `point` step (#691): the ticket the open point is about and its text; `approve` step: the open point numbers this approval lists as addressed */
  about?: string; text?: string; addressed?: number[];
  /** `approve` / `changes` step (#749, criteriaTests=on): what this reviewer finds for a numbered criterion — `none` (the ticket brought no test), `red` (its run on the head is red); every other criterion has a test that runs green */
  /** #753: `ci` = it could not run the test and cites the CI job `test` of the head; `ci-false` = it cites a job (`e2e`) the head's CI does not have; `not-runnable` = neither it nor CI ran it; #773: `ci-red` = the head's CI job `test` ran it and it is RED, `path-filter` / `ci-pending` = it ran the test itself and says why (`green` = a local run, why `outside-ci`), #1153: `pending` = it records the criterion as not proven by CI yet, at once */
  tests?: Record<string, 'none' | 'red' | 'green' | 'ci' | 'ci-false' | 'ci-red' | 'path-filter' | 'ci-pending' | 'not-runnable' | 'pending'>;
  /** `changes` step (#753): the reviewer reads every finding it raised before as FIXED (closes them) and raises its new one — no finding stands, so it is no disagreement */
  closes?: boolean;
  /** `changes` step (#1152): the author pushes a commit of its own while the reviewer reads, so the record lands on a REPLACED head */
  authorPushesFirst?: boolean;
  /** `changes` step (#1152): findings the coordinator settles (`state set --decide`) right after this record, before the loop reads it */
  decides?: string[];
  /** `recheck` step (#744): waits for the loop's RECHECK POINT order, re-runs on the merged head and answers `gone` (the point is withdrawn) or `still` (default) */
  answer?: 'still' | 'gone';
  /** `point` step (#744): `current` = it states the head of the other ticket it tested as that ticket's CURRENT head (`open-point --at`), as an agent that re-verified does */
  at?: 'current' }
export interface Scenario {
  version: 1;
  run?: string;
  repo: { tickets: Array<{ id: string; dependsOn: string[]; spec: string; /** #675: the ticket's description the plan carries (default: one line, no criteria) */ specText?: string }>; plan?: Plan; /** #680: the contracts the plan carries (owner / consumers are scenario tickets) */ contracts?: Array<{ id: string; owner: string; must: string; consumers: string[]; /** Rule 2: default = a state trigger named after the contract */ trigger?: PlanContract['trigger'] }> };
  agents?: Record<string, { /** #731: the FIRST implementer's session takes NO turn on a message (not delivered / broken session): case `no-turn` */ deaf?: boolean; /** #731: the first N messages to the FIRST implementer start a turn that ends having read them and done nothing: case `ended-without-action` */ ignores?: number; /** #747 case 3: the FIRST implementer's turn ended waiting on a background job (a test run, a container) that runs this long from its spawn — its session reads idle, the host sees it working, and it acts on an order only once the job ends */ workingMs?: number; /** #753 rule 2: the FIRST implementer holds this many containers from its spawn (the host counts them: `FleetPort.containersOf`) */ containers?: number; /** #753 rule 2: it never stops them when asked (a member that ignores the order) */ keepsContainers?: boolean; /** #756 rule 2: the host COUNTS the containers as work (the pre-#756 `workingBy` = `container`) — the loop must read the member idle anyway */ hostCountsContainers?: boolean; /** #756 rule 3: the host reads the FIRST implementer idle through a stale `running` row (`idleVia` = `ended-running`) */ endedRunning?: boolean; implementer?: Step[]; /** the script of the 2nd+ implementer of the ticket (a respawn); default = `implementer` */ respawn?: Step[]; reviewer?: Step[] }>;
  /** ticket → the result of each CI run of its PR, in order: `green` | `red:<check>` | `cut:<check>` (cancelled by its time limit) | `cancelled:<check>` (cancelled by concurrency / a human) */
  ci?: Record<string, string[]>;
  /** a check of the CI run that `needs:` all the others of its run: red when one of them is not green, started once they ended. `ci` entries may then join several with `+` */
  aggregate?: string;
  /** check names that belong to a SECOND workflow run of the head, outside the aggregate */
  otherRun?: string[];
  /** check name → how long it stays running after the rest of its CI run has ended */
  slowChecks?: Record<string, number>;
  /** what GitHub requires on the target ([] = none declared, null = unreadable); absent = a forge that cannot say */
  requiredChecks?: string[] | null;
  /** #607's start check: what the checks of the EMPTY probe PR say — `green` (default) | `red:<check>` | `missing` (no check at all) */
  startCheck?: string;
  /** #930 — the git port reads the ticket's OWN patch (`patchCompare`): an approved head that moves with the same patch keeps its approval, a changed one is reviewed on the interdiff. Off = a port that cannot (every older scenario: a moved head is reviewed in full) */
  patchCompare?: boolean;
  admissionHold?: Record<string, number>;
  /** #733 — what the plan step answers, in order, each time a contract point asks it (`amend` carries the new sentence; absent = `confirm`); no list = no plan step is wired (the point escalates) */
  contractPlan?: Array<{ decision: 'amend' | 'confirm'; must?: string; reason?: string }>;
  events?: Record<string, Array<{ at: string; kind: 'question' | 'no-safe-option'; /** the ask's exact body (default: a well-formed one) */ body?: string }>>;
  /** the state already holds a COMPLETE plan written by hand (no `loopPlan` marker) when the loop starts: `stepPlan` adopts it and starts */
  prePlanned?: boolean;
  faults?: { /** a re-run GitHub takes this long to start: the old jobs keep showing meanwhile */ rerunStartsAfterMs?: number; /** #1004: tickets whose `gh pr create` GitHub refuses (« Head ref must be a branch ») while the branch head is the one first refused — a new push cures it */ prCreateRefused?: string[]; /** #1004: ticket → how many `gh pr create` attempts fail with a transient error (HTTP 502) before one works */ prCreateTransient?: Record<string, number>; /** #977: issue number → ms after the world's epoch at which the (fake) forge reports it closed; the forge reads issues ONLY when this is present (a scenario without it has a forge that cannot) */ issueClosedAt?: Record<string, number>; /** #929: what the latest CI runs of the target branch hold at run start — `none` = no JUnit artifact, `present` = one, `unreadable` = the forge cannot say (absent = the forge has no such probe) */ targetCiReport?: 'none' | 'present' | 'unreadable'; /** #794: ticket → what the JUnit report of its head's CI says of the ticket's criterion test file once the run is done (#929) — `pass` = every testcase of the file passed, `fail` = one failed, `absent` = a report was published and does not hold it, `skipped` = a path filter kept every job off, `no-report` = the CI publishes no report (no ticket listed = the forge cannot read a log) */ ciLog?: Record<string, 'pass' | 'fail' | 'absent' | 'skipped' | 'no-report'>; /** #788: the v413 host — a member still LIVE when the loop exits is woken every 5 min (the #183 bound, a lot it checked and never acked): the world journals each `wake-after-end` for the hour after the exit */ hostRewake?: boolean; stealMail?: boolean; /** tickets whose agent never records `--follows` before it nominates */ noFollows?: string[]; /** ticket → ms after its CI starts before the `build`/`test` checks register (only `lint` exists before) */ noChecks?: string[]; lateCheck?: Record<string, number>; /** tickets whose green checks report 0 steps */ zeroStepCi?: string[]; /** #628: tickets whose merge the forge refuses with `merge-conflict` while their branch lacks the target's tip (until their `sync` step merges it in) */ conflictOnStale?: string[]; /** #689: tickets whose PR READS `mergeable: CONFLICTING` while their branch lacks the target's tip — and, as on GitHub, no Actions run starts on it (only an external check shows) */ conflictVisible?: string[]; /** #715: someone closes a ticket's PR (without merging) `afterMs` into the run (retried every 30 s until the PR exists and is open) */ closePr?: Array<{ ticket: string; afterMs: number }>; /** #715: tickets whose PR the forge refuses to reopen */ reopenRefused?: string[]; /** #775: tickets whose FIRST head never gets an Actions run (a lost webhook) — only the external Vercel status shows — until the loop re-delivers it (close + reopen); a later push dispatches normally */ ciNeverDispatched?: string[]; /** #775: GitHub Actions is down from `afterMs` for `forMs`: githubstatus says so, and no head first seen in the window (nor a re-delivery made in it) gets a run — nothing replays when it comes back */ githubOutage?: { afterMs: number; forMs: number; /** the status read THROWS for this long after the outage ends (githubstatus unreachable) */ unreadableMs?: number }; /** #775: tickets whose PR READS `mergeable: UNKNOWN` (GitHub still computing) */ mergeableUnknown?: string[]; /** #775: tickets whose forge cannot count the runs of their head (the port answers unknown, never none) */ ciRunsUnknown?: string[]; /** #775: tickets whose re-delivery (close + reopen) does NOT start a run (the workflow's filters do not match / the trigger lacks `reopened`) */ redeliverUseless?: string[]; /** #625: the plan is NOT handed to the loop — the planner port (the plan agent) writes it */ viaPlanner?: boolean; /** the HOST's hard pause of the run (a 429 on the pool, a human): from `afterMs` every agent is frozen (steps and reviews wait, a message to it is parked) until `afterMs + forMs` (the auto-resume); `forMs` null = never lifted */ pause?: Array<{ afterMs: number; forMs: number | null; by?: string; /** #756: the host's trap INTERRUPTS the turn of every member that is mid-step (its pending work dies) */ interrupts?: boolean; /** #756 rule 1: what the Reprise does for the interrupted members — `turn` (default; the fix) starts ONE resume turn each, `gate` only opens the gate (the pre-#756 host: they stay idle, no turn) */ reprise?: 'turn' | 'gate' }> };
  /** #747 — how the loop's orders reach a member. `prompt` (default, the fix) = a turn starts at once with the order text; `bus` = mail behind the host's wake: the member reads it `lagMs` after it was sent (the host wakes once per 5 min: `already-woken`), and while a stale unacked lot hides it (`lotHides[ticket]` = how many such reads of the FIRST implementer replay an old lot and act on nothing) */
  orders?: { path?: 'prompt' | 'bus'; lagMs?: number; /** prompt path: Admission holds every order this long (the host takes it, delivers on release) */ heldMs?: number; lotHides?: Record<string, number>; /** #774 — the host reports RECEIPTS: a bus order is acked when the member reads it, a hidden read leaves it unacked and the host re-wakes the member every `rewakeMs` (default 300 000, the host's REWAKE_BOUND_MS); absent / false = a port that cannot tell (the pre-#774 time window) */ receipt?: boolean; rewakeMs?: number };
  timing?: { codeMs?: number; nominateMs?: number; connectMs?: number; reviewMs?: number; ciMs?: number };
}

const dummyIsObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
export function parseScenario(raw: unknown): Scenario {
  const bad = (m: string): never => { throw new FanoutStateError(`scenario: ${m}`); };
  if (!dummyIsObj(raw) || raw.version !== 1) return bad('version must be 1');
  if (!dummyIsObj(raw.repo) || !Array.isArray(raw.repo.tickets) || raw.repo.tickets.length === 0) return bad('repo.tickets must be a non-empty list');
  const ids = new Set<string>();
  for (const t of raw.repo.tickets as unknown[]) {
    if (!dummyIsObj(t) || typeof t.id !== 'string' || !Array.isArray(t.dependsOn) || typeof t.spec !== 'string') return bad('a repo ticket is {id, dependsOn[], spec}');
    ids.add(t.id);
  }
  for (const t of raw.repo.tickets as Array<{ id: string; dependsOn: string[] }>) for (const d of t.dependsOn) if (!ids.has(d)) return bad(`${t.id} depends on unknown ${d}`);
  const steps = (v: unknown, kinds: readonly string[], where: string): void => {
    if (v === undefined) return;
    if (!Array.isArray(v)) return bad(`${where} must be a list of steps`);
    for (const s of v) if (!dummyIsObj(s) || typeof s.do !== 'string' || !kinds.includes(s.do)) bad(`${where}: a step is {do: ${kinds.join('|')}, afterMs?, findings?, head?}`);
  };
  for (const [tk, a] of Object.entries(dummyIsObj(raw.agents) ? raw.agents : {})) {
    if (!ids.has(tk) && !/^.+-op[1-9][0-9]*$/.test(tk)) return bad(`agents.${tk} is not a ticket (nor a follow-up \`<ticket>-op<n>\`)`); // #744: the follow-up ticket an open point opens is scripted by its id
    if (!dummyIsObj(a)) return bad(`agents.${tk} must be an object`);
    if (a.deaf !== undefined && typeof a.deaf !== 'boolean') return bad(`agents.${tk}.deaf must be a boolean`);
    if (a.ignores !== undefined && !(Number.isInteger(a.ignores) && (a.ignores as number) >= 0)) return bad(`agents.${tk}.ignores must be a count`);
    if (a.workingMs !== undefined && !(typeof a.workingMs === 'number' && a.workingMs >= 0)) return bad(`agents.${tk}.workingMs must be a duration in ms`);
    if (a.hostCountsContainers !== undefined && typeof a.hostCountsContainers !== 'boolean') return bad(`agents.${tk}.hostCountsContainers must be a boolean`);
    if (a.endedRunning !== undefined && typeof a.endedRunning !== 'boolean') return bad(`agents.${tk}.endedRunning must be a boolean`);
    if (a.containers !== undefined && !(Number.isInteger(a.containers) && (a.containers as number) >= 0)) return bad(`agents.${tk}.containers must be a count`);
    steps(a.implementer, STEP_KINDS_IMPLEMENTER, `agents.${tk}.implementer`);
    steps(a.respawn, STEP_KINDS_IMPLEMENTER, `agents.${tk}.respawn`);
    steps(a.reviewer, STEP_KINDS_REVIEWER, `agents.${tk}.reviewer`);
  }
  if (raw.startCheck !== undefined && !(typeof raw.startCheck === 'string' && /^(green|missing|red:\S+)$/.test(raw.startCheck))) return bad('startCheck is "green" | "missing" | "red:<check>"');
  for (const [tk, list] of Object.entries(dummyIsObj(raw.ci) ? raw.ci : {})) {
    if (tk !== '*' && !ids.has(tk)) return bad(`ci.${tk} is not a ticket`);
    if (!Array.isArray(list) || list.some((x) => x !== 'green' && !(typeof x === 'string' && /^(red|cut|cancelled):\S+$/.test(x)))) return bad(`ci.${tk} is a list of "green" | "red:<check>" | "cut:<check>" | "cancelled:<check>"`);
  }
  if (raw.requiredChecks !== undefined && raw.requiredChecks !== null && !(Array.isArray(raw.requiredChecks) && raw.requiredChecks.every((x) => typeof x === 'string'))) return bad('requiredChecks is a list of check names, or null');
  for (const [tk, list] of Object.entries(dummyIsObj(raw.events) ? raw.events : {})) {
    if (!ids.has(tk)) return bad(`events.${tk} is not a ticket`);
    if (!Array.isArray(list) || list.some((e) => !dummyIsObj(e) || typeof e.at !== 'string' || (e.kind !== 'question' && e.kind !== 'no-safe-option'))) return bad(`events.${tk} is a list of {at, kind: question|no-safe-option}`);
  }
  if (raw.orders !== undefined) {
    const o = raw.orders;
    if (!dummyIsObj(o) || (o.path !== undefined && o.path !== 'prompt' && o.path !== 'bus') || (o.lagMs !== undefined && !(typeof o.lagMs === 'number' && o.lagMs >= 0)) || (o.heldMs !== undefined && !(typeof o.heldMs === 'number' && o.heldMs >= 0)) || (o.receipt !== undefined && typeof o.receipt !== 'boolean') || (o.rewakeMs !== undefined && !(typeof o.rewakeMs === 'number' && o.rewakeMs > 0))) return bad('orders is {path?: prompt|bus, lagMs?, heldMs?, lotHides?, receipt?, rewakeMs?}');
  }
  return raw as unknown as Scenario;
}

/** The plan #604's agent would write: one interface per depended-on ticket, holding an exact name. */
export function planOf(sc: Scenario): Plan {
  if (sc.repo.plan) return sc.repo.plan;
  const depended = new Set(sc.repo.tickets.flatMap((t) => t.dependsOn));
  const contracts = sc.repo.contracts ?? [];
  const shared = (a: string, b: string): boolean => contracts.some((c) => [c.owner, ...c.consumers].includes(a) && [c.owner, ...c.consumers].includes(b));
  const none = sc.repo.tickets.flatMap((t) => t.dependsOn.filter((d) => !shared(d, t.id)).map((d) => `${d}-${t.id}`)); // #682: a dummy edge with no contract is stated to share none
  return { version: 1, tickets: sc.repo.tickets.map((t) => ({ id: t.id, title: t.id, spec: t.spec, specText: t.specText ?? `Dummy ticket ${t.id} (${t.spec}).`, dependsOn: t.dependsOn })), interfaces: Object.fromEntries([...depended].map((d) => [d, [{ name: `${d}.api`, kind: 'function' as const, shape: '() => void', where: { path: `src/${d}.ts`, new: false } }]])), ...(contracts.length ? { contracts: contracts.map((c) => ({ ...c, trigger: c.trigger ?? { kind: 'state' as const, name: `${c.owner}.${c.id}`, read: [`${c.owner}.${c.id}`] } })) } : {}), ...(none.length ? { noSharedBehaviour: [...new Set(none)] } : {}) };
}

const DUMMY_TIMING = { codeMs: 180_000, nominateMs: 30_000, connectMs: 120_000, reviewMs: 300_000, ciMs: 240_000 };
const DUMMY_EPOCH = Date.parse('2026-01-01T00:00:00Z');
const DUMMY_CHECK_NAMES = ['build', 'test', 'lint'];
const dummySha = (label: string): string => crypto.createHash('sha1').update(label).digest('hex');
const dummySameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

interface Commit { parents: string[]; tree: string; at: number; /** #930: what this commit adds to the ticket's OWN patch (a code commit, a conflict resolved by hand); absent = nothing (a clean merge of the target, an empty re-push) */ own?: string }
interface Pr { n: number; ticket: string; branch: string; state: 'open' | 'merged' | 'closed'; mergedHead?: string; openedAt: number; runs: Array<{ head: string; startedAt: number; doneAt: number; result: string }>; created: number; /** when an asked re-run starts (`faults.rerunStartsAfterMs`) */ rerunAt?: number; /** #775: heads that never got a run (a lost webhook) and the re-deliveries made */ lost?: Set<string>; seen?: Set<string>; redelivered?: number }
interface Impl { ws: string; /** #756: bumped when a Pause interrupts the member — every step timer armed before it dies */ gen: number; /** #756: its turn was interrupted by the host's trap and no turn has started since */ interrupted?: boolean; hostCountsContainers?: boolean; endedRunning?: boolean; ticket: string; branch: string; steps: Step[]; idx: number; mode: 'held' | 'running' | 'asking' | 'connect' | 'stuck' | 'done'; asks: Array<{ up: string; head: string }>; syncs: number; points: number; /** #724: NOMINATE orders received, not yet acted on */ nominateOrders: number; /** #733: CONTRACT orders received, not yet acted on */ contractOrders?: number; /** #744: EMPTY HEAD orders received, not yet acted on */ pushOrders?: number; /** #751: corrections batches received, not yet acted on (a `fix` step with `onOrder`) */ fixOrders?: number; /** #744: RECHECK POINT orders received, not yet acted on */ rechecks?: number; fired: Set<string>; heldTicks: number; /** #731: this session takes no turn on a message */ deaf: boolean; /** #731: messages still to read and not act on */ ignore: number; /** idle-rule: the last time the agent did anything (a step, a wake it read) — its idle clock when no step is pending */ lastActive: number; /** #747: a background job runs until this virtual time (the host sees the member working) */ workUntil: number; /** #747: bus reads of a replayed lot still to go (they act on nothing) */ lotHides: number; /** #747: a kick is scheduled for when the job ends */ kicked?: boolean; /** #753 rule 2: attributed containers this member holds; `keeps` = it never stops them when asked */ containers: number; keeps: boolean }
interface Rev { ws: string; ticket: string; steps: Step[]; idx: number; armed: boolean; lastActive: number }

export class DummyWorld {
  t = DUMMY_EPOCH;
  events: Ev[] = [];
  readonly commits = new Map<string, Commit>();
  readonly branches = new Map<string, string>();
  /** #1004: heads a member made LOCALLY and never pushed (branch → sha); a branch in `localOnly` has no remote ref at all */
  readonly localHeads = new Map<string, string>();
  readonly localOnly = new Set<string>();
  private refusedHead = new Map<string, string>();
  private transientLeft = new Map<string, number>();
  readonly prs = new Map<number, Pr>();
  readonly impls = new Map<string, Impl>();
  readonly revs = new Map<string, Rev>();
  private revCursor = new Map<string, number>();
  /** the highest sequence ever posted (#823: what the wake signal reads) */
  mailTop(): number { return this.mailbox.length; }
  /** virtual ms at which mail `seq` was posted (#823: the mail → pass delay) */
  mailAt(seq: number): number | null { return this.mailTimes.get(seq) ?? null; }
  private mailTimes = new Map<number, number>();
  private mailbox: Array<LoopMail & { read: boolean }> = [];
  private timers: Array<{ at: number; n: number; fn: () => void }> = [];
  private n = 0;
  private counter = 0;
  readonly home: string;
  readonly run: string;
  readonly sc: Scenario;
  readonly target: string;
  constructor(home: string, run: string, sc: Scenario, target = 'main') {
    this.home = home; this.run = run; this.sc = sc; this.target = target;
    const root = this.commit([], 'root', 'root');
    this.branches.set(target, root);
    for (const c of sc.faults?.closePr ?? []) {
      const fire = (): void => { const p = [...this.prs.values()].find((x) => x.ticket === c.ticket && x.state === 'open'); if (p) { this.closePr(p.n); this.ev('pr-closed-by-hand', c.ticket, { n: p.n }); } else this.after(30_000, fire); };
      this.after(c.afterMs, fire);
    }
    for (const p of sc.faults?.pause ?? []) {
      this.after(p.afterMs, () => { this.paused = true; this.pauseBy = p.by ?? 'host:usage_limit'; this.pauseSince = this.t; this.ev('host-pause', undefined, { by: this.pauseBy }); if (p.interrupts) this.interruptRunning(); });
      if (p.forMs !== null) this.after(p.afterMs + p.forMs, () => { this.paused = false; this.ev('host-resume', undefined, {}); this.reprise(p.by ?? 'host:usage_limit', p.reprise ?? 'turn'); const parked = this.parked.splice(0); for (const f of parked) f(); });
    }
  }
  /** the host pause of the run: agents are frozen, messages to them parked until the lift */
  paused = false;
  pauseBy = 'host:usage_limit';
  pauseSince = 0;
  private parked: Array<() => void> = [];
  private interrupted = 0;
  /** #756: the trap interrupts the turn of every member that is mid-step: what it was about to do is gone, the session reads idle */
  private interruptRunning(): void { for (const a of this.impls.values()) if (a.mode === 'running' && !a.interrupted) { a.interrupted = true; a.gen++; this.interrupted++; this.ev('turn-interrupted', a.ticket, { ws: a.ws }); } }
  /** #756 rules 1 + 4: the host's Reprise — it records the lifted Pause in the journal (the SAME builders the app uses) and, for `turn`, starts ONE turn of each interrupted member */
  private reprise(by: string, how: 'turn' | 'gate'): void {
    const members = [...this.impls.values()].filter((a) => a.mode !== 'done');
    const hit = members.filter((a) => a.interrupted);
    journalFromVerb(this.home, this.run, 'host:reprise', pauseRecordEvent({ runId: this.run, pausedAt: this.pauseSince, endedAt: this.t, by, mode: 'hard', members: members.length, interrupted: hit.length }), this.iso());
    if (how !== 'turn') return;
    for (const a of hit) {
      a.interrupted = false; a.gen++;
      this.startTurn(a.ws, 'The Pause is over; I resume my task.');
      this.ev('resume-turn', a.ticket, { ws: a.ws });
      journalFromVerb(this.home, this.run, 'host:reprise', resumeTurnEvent(a.ws, 'sent'), this.iso());
      this.runStep(a);
    }
  }
  /** the loop acted on the fleet while the run was paused (spawn / wake / replace / release): the rule says it never does */
  private actedWhilePaused(what: string, ticket: string | undefined): void { if (this.paused) this.ev('act-while-paused', ticket, { what }); }
  get timing(): typeof DUMMY_TIMING { return { ...DUMMY_TIMING, ...(this.sc.timing ?? {}) }; }
  iso(t = this.t): string { return new Date(t).toISOString(); }
  ev(ev: string, ticket: string | undefined, extra: Record<string, unknown> = {}): void { this.events.push({ t: this.t, ev, ...(ticket ? { ticket } : {}), ...extra }); }
  commit(parents: string[], label: string, tree: string): string {
    const id = dummySha(`${this.counter++}:${label}`);
    this.commits.set(id, { parents, tree: dummySha(`tree:${parents.map((p) => this.commits.get(p)?.tree ?? '').join(',')}:${tree}`), at: this.t });
    return id;
  }
  resolve(ref: string): string | null { return this.branches.get(ref) ?? (this.commits.has(ref) ? ref : null); }
  contains(x: string, base: string): boolean {
    const want = this.resolve(x), from = this.resolve(base);
    if (!want || !from) return false;
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) { const c = stack.pop()!; if (c === want) return true; if (seen.has(c)) continue; seen.add(c); stack.push(...(this.commits.get(c)?.parents ?? [])); }
    return false;
  }
  /** #930 — the ticket's OWN patch at `head` against `target` as the live port reads it (git diff merge-base..head): what the commits reachable from the head and NOT from the target add. */
  ownPatch(head: string, target: string): string[] {
    const reach = (from: string): Set<string> => { const seen = new Set<string>(); const stack = [from]; while (stack.length) { const c = stack.pop()!; if (seen.has(c)) continue; seen.add(c); stack.push(...(this.commits.get(c)?.parents ?? [])); } return seen; };
    const h = this.resolve(head), t = this.resolve(target);
    if (!h || !t) return [];
    const base = reach(t);
    return [...reach(h)].filter((c) => !base.has(c)).map((c) => this.commits.get(c)?.own).filter((x): x is string => !!x).sort();
  }
  after(ms: number, fn: () => void): void { this.timers.push({ at: this.t + ms, n: this.n++, fn }); }
  /** Run everything due up to `t + ms`, in time order; the clock ends at the target. */
  advance(ms: number): void {
    const target = this.t + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.n - b.n);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = target;
  }
  /** One loop sleep = one Admission tick for every held start. */
  tickHolds(): void { for (const a of this.impls.values()) if (a.mode === 'held' && --a.heldTicks <= 0) this.begin(a); }

  // ── mail ──
  post(kind: string, sender: string, ticket: string | null, body: string): void {
    const seq = this.mailbox.length + 1;
    if (this.sc.faults?.stealMail) { this.ev('mail-read', ticket ?? undefined, { reader: 'thief', seq, kind }); this.mailbox.push({ seq, kind, sender, ticket, body, read: true }); return; }
    this.mailbox.push({ seq, kind, sender, ticket, body, read: false });
    this.mailTimes.set(seq, this.t);
    this.ev('mail-posted', ticket ?? undefined, { seq, kind, sender, body: body.split('\n')[0] });
  }
  /** Unread = not ACKED: a message the loop was handed stays here until `ackMail` (a kill mid-batch loses nothing). */
  drainMail(): LoopMail[] {
    const out = this.mailbox.filter((m) => !m.read);
    for (const m of out) this.ev('mail-read', m.ticket ?? undefined, { reader: 'loop', seq: m.seq, kind: m.kind });
    return out.map(({ read: _r, ...m }) => m);
  }
  ackMail(upTo: number): void { for (const m of this.mailbox) if (m.seq <= upTo) m.read = true; }

  // ── implementers ──
  private spawns = new Map<string, number>();
  scriptOf(ticket: string): Step[] {
    const nth = (this.spawns.get(ticket) ?? 0) + 1;
    this.spawns.set(ticket, nth);
    const given = (nth > 1 ? this.sc.agents?.[ticket]?.respawn : undefined) ?? this.sc.agents?.[ticket]?.implementer;
    if (given) return given;
    const deps = this.sc.repo.tickets.find((t) => t.id === ticket)?.dependsOn ?? [];
    return [{ do: 'code' }, { do: 'nominate' }, ...deps.map((): Step => ({ do: 'connect' }))];
  }
  spawnImpl(ticket: string, branch: string, briefHasLoop = false): { ws: string; held: boolean } {
    this.actedWhilePaused('spawn', ticket);
    const ws = `ws-${branch}`;
    if (!this.branches.has(branch)) this.branches.set(branch, this.branches.get(this.target)!);
    const hold = this.sc.admissionHold?.[ticket] ?? 0;
    const first = (this.spawns.get(ticket) ?? 0) === 0; // read BEFORE scriptOf counts this spawn
    const a: Impl = { ws, gen: 0, hostCountsContainers: first && !!this.sc.agents?.[ticket]?.hostCountsContainers, endedRunning: first && !!this.sc.agents?.[ticket]?.endedRunning, ticket, branch, steps: this.scriptOf(ticket), idx: 0, mode: hold > 0 ? 'held' : 'running', asks: [], syncs: 0, points: 0, nominateOrders: 0, fired: new Set(), heldTicks: hold, deaf: first && !!this.sc.agents?.[ticket]?.deaf, ignore: first ? this.sc.agents?.[ticket]?.ignores ?? 0 : 0, lastActive: this.t, workUntil: first ? this.t + (this.sc.agents?.[ticket]?.workingMs ?? 0) : 0, lotHides: first ? this.sc.orders?.lotHides?.[ticket] ?? 0 : 0, containers: first ? this.sc.agents?.[ticket]?.containers ?? 0 : 0, keeps: first && !!this.sc.agents?.[ticket]?.keepsContainers };
    this.impls.set(ws, a);
    this.ev('spawn', ticket, { ws, branch, held: hold > 0, briefHasLoop });
    if (!hold) this.begin(a);
    return { ws, held: hold > 0 };
  }
  begin(a: Impl): void { a.lastActive = this.t; a.mode = 'running'; this.ev('begin', a.ticket, { ws: a.ws }); this.arm(a); }
  private arm(a: Impl): void {
    const step = a.steps[a.idx];
    if (!step) { a.mode = 'done'; return; }
    const dflt = step.do === 'code' || step.do === 'fix' || step.do === 'fixnc' || step.do === 'address' || step.do === 'push' ? this.timing.codeMs : step.do === 'connect' || step.do === 'sync' ? this.timing.connectMs : this.timing.nominateMs;
    this.after(step.afterMs ?? dflt, this.stepper(a));
  }
  private commitOn(a: Impl, label: string): string {
    const head = this.branches.get(a.branch)!;
    const c = this.commit([head], `${a.branch}:${label}`, `${a.ticket}:${label}`);
    this.commits.get(c)!.own = `${a.ticket}:${label}`;
    this.branches.set(a.branch, c);
    this.localHeads.delete(a.branch); this.localOnly.delete(a.branch); // a commit of its own is pushed with the step
    return c;
  }
  /** a step timer that dies when the member's turn is interrupted (#756) */
  private stepper(a: Impl): () => void { const g = a.gen; return () => { if (a.gen === g) this.runStep(a); }; }
  runStep(a: Impl): void {
    if (a.mode !== 'running') return;
    if (this.paused) { this.after(10_000, this.stepper(a)); return; } // frozen by the host pause
    const step = a.steps[a.idx];
    if (!step) { a.mode = 'done'; return; }
    const evt = this.sc.events?.[a.ticket]?.find((e) => e.at === step.do && !a.fired.has(`${e.at}:${e.kind}`));
    if (evt) {
      a.fired.add(`${evt.at}:${evt.kind}`);
      if (evt.kind === 'no-safe-option') { this.post('ask', a.ws, a.ticket, evt.body ?? `${'NO SAFE OPTION: '}the spec of ${a.ticket} contradicts itself`); this.ev('ask', a.ticket, { kind: 'no-safe-option', ws: a.ws }); a.mode = 'asking'; return; } // #645: the loop no longer reads the marker — the agent gets the fixed answer and goes on
      this.post('ask', a.ws, a.ticket, evt.body ?? `Which of the two names should ${a.ticket} use?`); this.ev('ask', a.ticket, { kind: 'question', ws: a.ws }); a.mode = 'asking'; return;
    }
    switch (step.do) {
      case 'wait': {
        const deps = this.sc.repo.tickets.find((t) => t.id === a.ticket)?.dependsOn ?? [];
        const merged = (u: string): boolean => this.events.some((e) => e.ev === 'merge' && e.ticket === u);
        if (!deps.every(merged)) { this.after(30_000, this.stepper(a)); return; }
        break;
      }
      case 'die': { this.impls.delete(a.ws); this.ev('impl-died', a.ticket, { ws: a.ws }); return; }
      case 'choice': {
        updateLoopState(this.home, this.run, (cur) => withLoop(recordImplementerChoice(cur!, a.ticket, { question: step.question ?? 'which option?', taken: step.taken ?? 'the reversible one', ...(step.narrows !== undefined ? { narrows: step.narrows } : {}), callerId: a.ws, callerVouched: true, now: this.iso() }), cur!.loop));
        journalFromVerb(this.home, this.run, 'dummy:choice', { kind: 'choice', ticket: a.ticket, rule: 'reversible-default', reason: 'implementer-choice', actor: a.ws, narrows: step.narrows !== undefined }, this.iso());
        this.ev('choice', a.ticket, { ws: a.ws, narrows: step.narrows ?? null });
        break;
      }
      case 'code': { const c = this.commitOn(a, `code${a.idx}`); this.ev('code', a.ticket, { head: c }); break; }
      case 'fixnc': { if (step.onOrder) { if ((a.fixOrders ?? 0) <= 0) { a.mode = 'connect'; return; } a.fixOrders = (a.fixOrders ?? 0) - 1; } this.ev('fix-no-code', a.ticket, { head: this.branches.get(a.branch) }); this.post('status', a.ws, a.ticket, `${a.ticket}: fixed — no code change (PR body edited)`); break; } // #751: what a real implementer says after editing only the PR body: the head stays
      case 'fix': { if (step.onOrder) { if ((a.fixOrders ?? 0) <= 0) { a.mode = 'connect'; return; } a.fixOrders = (a.fixOrders ?? 0) - 1; } const c = this.commitOn(a, `fix${a.idx}`); this.ev('fix', a.ticket, { head: c }); this.post('status', a.ws, a.ticket, `fixed — head ${c}`); break; }
      case 'nominate': {
        if (step.onOrder) { if (a.nominateOrders <= 0) { a.mode = 'connect'; return; } a.nominateOrders--; } // #724: it waits for the loop's order, as the run-1 agents did
        if (step.onOrder || step.viaVerb) try { updateLoopState(this.home, this.run, (cur) => recordNomination(cur!, a.ticket, { head: this.branches.get(a.branch)!, callerId: a.ws, callerVouched: true, now: this.iso() })); } catch (e) { if (!(e instanceof SeatRefusal)) throw e; this.ev('nominate-refused', a.ticket, { error: e.message.slice(0, 80) }); } // what `fanout nominate` writes (the loop reads it as a signal); a ticket the loop already set aside refuses it, as the real verb does
        const deps = this.sc.repo.tickets.find((t) => t.id === a.ticket)?.dependsOn ?? [];
        if (deps.length && !this.sc.faults?.noFollows?.includes(a.ticket)) updateLoopState(this.home, this.run, (cur) => withLoop(applyTicketPatch(cur!, a.ticket, { follows: Object.fromEntries(deps.map((d) => [d, cur!.tickets[d].iface?.version ?? 1])) }, this.iso()), cur!.loop)); // what a real implementer records before it nominates (`state set --follows`)
        this.ev('nominate', a.ticket, { head: this.branches.get(a.branch) }); this.post('status', a.ws, a.ticket, `nominated ${a.branch}`); break; }
      case 'connect': {
        const ask = a.asks.shift();
        if (!ask) { a.mode = 'connect'; return; }
        const head = this.branches.get(a.branch)!;
        const c = this.commit([head, ask.head], `${a.branch}:connect:${ask.up}`, `${a.ticket}+${ask.up}`);
        this.branches.set(a.branch, c);
        this.ev('connect-done', a.ticket, { up: ask.up, asked: ask.head, head: c });
        this.post('status', a.ws, a.ticket, `connected to ${ask.up} — head ${c}`);
        break;
      }
      case 'point': { // #691: `fanout open-point <this ticket> --about <about> --text <t>`, raised by the ticket's own implementer
        try { updateLoopState(this.home, this.run, (cur) => withLoop(recordOpenPoint(cur!, a.ticket, { about: step.about ?? '', text: step.text ?? `${a.ticket} needs ${step.about} to do the thing in src/${step.about}.ts`, callerId: a.ws, callerVouched: true, ...(step.at === 'current' ? { at: ((s2) => { const ab = s2.tickets[step.about ?? '']; return (ab?.status === 'merged' ? ab.mergedHead ?? ab.head : ab?.head) ?? undefined; })(cur!) } : {}), now: this.iso() }).state, cur!.loop)); } catch (e) { if (!(e instanceof SeatRefusal)) throw e; this.ev('point-refused', a.ticket, { about: step.about, error: e.message.slice(0, 120) }); break; } // #744: the verb's refusal ([open-point-stale]) is the agent's to read: it raised nothing
        journalFromVerb(this.home, this.run, 'dummy:open-point', { kind: 'point-open', ticket: step.about ?? '', from: a.ticket, actor: a.ws, reason: 'raised', point: (readLoopState(this.home, this.run)?.openPoints ?? []).slice(-1)[0]?.id ?? 0 }, this.iso());
        this.ev('point', a.ticket, { ws: a.ws, about: step.about });
        break;
      }
      case 'address': { // #691: waits for the loop's OPEN POINT order, then pushes the head that addresses it
        if (a.points <= 0) { a.mode = 'connect'; return; }
        a.points--;
        const c = this.commitOn(a, `address${a.idx}`);
        this.ev('point-fix', a.ticket, { head: c });
        this.post('status', a.ws, a.ticket, `addressed the open point — head ${c}`);
        break;
      }
      case 'status': { this.post('status', a.ws, a.ticket, step.text ?? 'progress'); this.ev('status', a.ticket, { text: (step.text ?? '').slice(0, 60) }); break; }
      case 'localmerge': { const head = this.localHeads.get(a.branch) ?? this.branches.get(a.branch)!; const c = this.commit([head, this.branches.get(this.target)!], `${a.branch}:localmerge`, `${a.ticket}:localmerge`); this.localHeads.set(a.branch, c); this.localOnly.add(a.branch); this.ev('local-merge', a.ticket, { head: c }); break; }
      case 'localcode': { const head = this.localHeads.get(a.branch) ?? this.branches.get(a.branch)!; const c = this.commit([head], `${a.branch}:localcode`, `${a.ticket}:localcode`); this.commits.get(c)!.own = `${a.ticket}:localcode`; this.localHeads.set(a.branch, c); this.localOnly.add(a.branch); this.ev('local-code', a.ticket, { head: c }); break; }
      case 'pushmerge': { const head = this.branches.get(a.branch)!; const c = this.commit([head, this.branches.get(this.target)!], `${a.branch}:pushmerge`, `${a.ticket}:pushmerge`); this.branches.set(a.branch, c); this.ev('push-merge', a.ticket, { head: c }); break; }
      case 'push': { // #744: waits for the loop's EMPTY HEAD order, then pushes a commit of its own (the next `nominate` then has a head)
        if ((a.pushOrders ?? 0) <= 0) { a.mode = 'connect'; return; }
        a.pushOrders = (a.pushOrders ?? 0) - 1;
        const c = this.commitOn(a, `push${a.idx}`);
        this.ev('push', a.ticket, { head: c });
        this.post('status', a.ws, a.ticket, `pushed — head ${c}`);
        break;
      }
      case 'recheck': { // #744: waits for the loop's RECHECK POINT order, then answers it (`orchestra fanout open-point --recheck <n>=still|gone`)
        if ((a.rechecks ?? 0) <= 0) { a.mode = 'connect'; return; }
        a.rechecks = (a.rechecks ?? 0) - 1;
        const cur = readLoopState(this.home, this.run)!;
        for (const pt of (cur.openPoints ?? []).filter((x) => x.status === 'open' && x.from === a.ticket && x.recheck && !x.recheck.answer)) {
          updateLoopState(this.home, this.run, (c) => withLoop(answerRecheck(c!, pt.id, { answer: step.answer ?? 'still', callerId: a.ws, callerVouched: true, now: this.iso() }), c!.loop));
          journalFromVerb(this.home, this.run, 'dummy:open-point', { kind: 'recheck', point: pt.id, actor: a.ws, reason: step.answer ?? 'still' }, this.iso());
          this.ev('recheck', a.ticket, { point: pt.id, answer: step.answer ?? 'still' });
        }
        break;
      }
      case 'repush': { // #733: waits for the loop's CONTRACT order, then pushes a new head with the same content (an empty commit): its reviewer answers the amended sentence
        if ((a.contractOrders ?? 0) <= 0) { a.mode = 'connect'; return; }
        a.contractOrders = (a.contractOrders ?? 0) - 1;
        const head = this.branches.get(a.branch)!;
        const c = this.commit([head], `${a.branch}:repush${a.idx}`, 'repush');
        this.commits.get(c)!.tree = this.commits.get(head)!.tree;
        this.branches.set(a.branch, c);
        this.ev('repush', a.ticket, { head: c, from: head });
        this.post('status', a.ws, a.ticket, `pushed an empty commit for the amended contract — head ${c}`);
        break;
      }
      case 'retree': { // #637: a new commit that adds NOTHING (a merge of what the branch already holds): another sha, the SAME git tree — the recorded verdict still covers it (#512)
        const head = this.branches.get(a.branch)!;
        const c = this.commit([head], `${a.branch}:retree${a.idx}`, 'retree');
        this.commits.get(c)!.tree = this.commits.get(head)!.tree;
        this.branches.set(a.branch, c);
        this.ev('retree', a.ticket, { head: c, from: head });
        this.post('status', a.ws, a.ticket, `re-connected, same content — head ${c}`);
        break;
      }
      case 'sync': { // #628: the SYNC order — the target merged into the branch with a MERGE COMMIT, pushed, the new head reported
        if (a.syncs <= 0) { a.mode = 'connect'; return; }
        a.syncs--;
        const head = this.branches.get(a.branch)!;
        const c = this.commit([head, this.branches.get(this.target)!], `${a.branch}:sync`, `${a.ticket}+${this.target}`);
        if (step.conflict) this.commits.get(c)!.own = `${a.ticket}:resolve${a.idx}`; // #930: a conflict resolved by hand changes the ticket's own patch
        this.branches.set(a.branch, c);
        this.ev('sync-done', a.ticket, { head: c, ...(step.conflict ? { conflict: true } : {}) });
        this.post('status', a.ws, a.ticket, `synced with ${this.target} — head ${c}`);
        break;
      }
      default: break; // reviewer steps in an implementer script are refused by parseScenario
    }
    a.idx++;
    a.mode = 'running';
    a.lastActive = this.t;
    this.arm(a);
  }
  /** #731 — the host's reading of a session: when a turn of `ws` last STARTED (a message it read, a step it ran) and what it last said. */
  private turnStarts = new Map<string, number>();
  private busSeq = 0; /** #774: the bus sequence of each bus order, and the highest one each member acked */
  private ackedSeqs = new Map<string, number>();
  nextBusSeq(): number { return ++this.busSeq; }
  ackedSeq(ws: string, seq: number): boolean { return (this.ackedSeqs.get(ws) ?? 0) >= seq; }
  private answers = new Map<string, string>();
  private startTurn(ws: string, said: string): void { this.turnStarts.set(ws, this.t); this.answers.set(ws, said); }
  turnStartMs(ws: string): number | null { return this.turnStarts.get(ws) ?? null; }
  turnStartedAfter(ws: string, sinceMs: number): boolean { return (this.turnStarts.get(ws) ?? -1) >= sinceMs; }
  lastAnswer(ws: string): string | null { return this.answers.get(ws) ?? null; }
  /** idle-rule: ms the agent has been idle (alive, no step pending, nothing running) — null while it is running a step; the loop's `idleFor`. */
  idleFor(ws: string): number | null {
    const a = this.impls.get(ws);
    if (a) {
      if (a.interrupted) return this.t - a.lastActive; // #756: its turn was interrupted by the Pause and none has started since: idle
      if (this.workingBy(ws)) return this.t - a.lastActive; // #747: the turn ended waiting on a background job: the session reads idle (an order queued for it does not make it busy until the job ends)
      if ((a.mode === 'running' && !this.paused) || a.mode === 'held') return null; // a paused member's turn was interrupted: it reads idle (the bug this rig pins is the loop acting on that)
      const rest = a.steps.slice(a.idx).map((x) => x.do);
      if ((a.nominateOrders > 0 && rest.includes('nominate')) || (a.syncs > 0 && rest.includes('sync')) || (a.points > 0 && rest.includes('address')) || ((a.contractOrders ?? 0) > 0 && rest.includes('repush')) || ((a.pushOrders ?? 0) > 0 && rest.includes('push')) || ((a.fixOrders ?? 0) > 0 && (a.steps[a.idx]?.do === 'fix' || a.steps[a.idx]?.do === 'fixnc')) || ((a.rechecks ?? 0) > 0 && rest.includes('recheck')) || (a.asks.length > 0 && rest.includes('connect'))) return null; // an order its script will act on is QUEUED for it, as a real host reads it (idleReading)
      return this.t - a.lastActive;
    }
    const r = this.revs.get(ws);
    return r ? (r.armed && !this.paused ? null : this.t - r.lastActive) : null;
  }
  /** idle-rule: the loop ends a silent reviewer on purpose (the host archives it). */
  /** #788: the run is over and its members released (the host marked it ended) */
  ended = false;
  /** #1179: the released members (archived: the workspace and its worktree stay) — `begin` takes them back; a turn in flight is gone */
  private readonly shelvedImpls = new Map<string, Impl>();
  private readonly shelvedRevs = new Map<string, Rev>();
  shelve(ws: string): void {
    const a = this.impls.get(ws), r = this.revs.get(ws);
    if (a) { a.gen++; if (a.mode === 'running') a.mode = 'connect'; this.shelvedImpls.set(ws, a); this.impls.delete(ws); }
    if (r) { this.shelvedRevs.set(ws, r); this.revs.delete(ws); }
  }
  takeBack(ws: string): boolean {
    const a = this.shelvedImpls.get(ws), r = this.shelvedRevs.get(ws);
    if (a) { a.lastActive = this.t; this.shelvedImpls.delete(ws); this.impls.set(ws, a); }
    if (r) { r.lastActive = this.t; this.shelvedRevs.delete(ws); this.revs.set(ws, r); }
    return !!(a || r);
  }
  releaseReviewer(ticket: string): void { this.actedWhilePaused('release-reviewer', ticket); for (const [ws, r] of this.revs) if (r.ticket === ticket) { this.revs.delete(ws); this.ev('review-released', ticket, { ws }); } }
  /** #747 case 3: why the host counts the member as working though its session reads idle. */
  workingBy(ws: string): 'process' | 'container' | null { const a = this.impls.get(ws); return a && this.t < a.workUntil ? 'process' : a?.hostCountsContainers && a.containers > 0 ? 'container' : null; }
  /** #756 rule 3: how the host reached the idle reading */
  idleVia(ws: string): 'ended-running' | null { return this.impls.get(ws)?.endedRunning ? 'ended-running' : null; }
  /** An order was read: the agent acts on it now — or, while its background job runs, when that ends (its next turn is the job's notification). */
  private kick(a: Impl, turnMs: number): void {
    if (a.mode !== 'connect') return;
    if (this.t < a.workUntil) {
      if (a.kicked) return;
      a.kicked = true;
      this.after(a.workUntil - this.t + 1_000, () => { a.kicked = false; this.startTurn(a.ws, 'The background job ended; I act on the order.'); this.kick(a, turnMs); });
      return;
    }
    a.mode = 'running';
    this.after(turnMs, this.stepper(a));
  }
  /** #747: the host's wake of a BUS order — read `lagMs` after it was sent; a stale unacked lot may hide it (a turn that replays an old lot and acts on nothing). */
  busOrder(ws: string, text: string, seq?: number): void {
    const lag = this.sc.orders?.lagMs ?? 240_000;
    const attempt = (wait: number): void => this.after(wait, () => {
      const a = this.impls.get(ws);
      if (!a && !this.revs.has(ws)) return;
      if (a && a.lotHides > 0) {
        a.lotHides--; this.startTurn(ws, 'Lot replay: nothing new for me.'); a.lastActive = this.t; this.ev('message-hidden', a.ticket, { ws, text: text.split('\n')[0] });
        if (seq !== undefined) attempt(this.sc.orders?.rewakeMs ?? 300_000); // #774: with receipts the order is still pending behind the unacked lot — the host re-wakes the member
        return;
      }
      this.ev('bus-read', (a ?? this.revs.get(ws))?.ticket, { ws, text: text.split('\n')[0] });
      if (seq !== undefined) this.ackedSeqs.set(ws, Math.max(this.ackedSeqs.get(ws) ?? 0, seq)); // #774: the member read the lot holding the order and acked it
      this.wakeImpl(ws, text);
    });
    attempt(lag);
  }
  /** The loop's ask to connect (a wake) reaches the agent. */
  wakeImpl(ws: string, text: string): void {
    if (this.paused) { this.actedWhilePaused('wake', this.impls.get(ws)?.ticket ?? this.revs.get(ws)?.ticket); this.parked.push(() => this.wakeImpl(ws, text)); return; } // a message to a paused member is parked until the lift
    const rv = this.revs.get(ws);
    if (this.impls.get(ws)?.deaf) { this.ev('message-lost', this.impls.get(ws)!.ticket, { ws, text: text.split('\n')[0] }); return; } // #731: no turn starts — nothing is read, the idle clock is not touched
    if (rv || this.impls.has(ws)) this.startTurn(ws, 'I read the message. Nothing new for me: I am waiting for the loop.');
    if (/^RE-ORDER /.test(text)) { // #731: the one explicit re-order — the preface says what is missing and quotes the last answer; the order itself follows the `---` line
      this.ev('reorder-read', (rv ?? this.impls.get(ws))?.ticket, { ws, quoted: /Your last answer was: "/.test(text), missing: /still waiting for (.+)\. Reading/.exec(text)?.[1] ?? '' });
      text = text.split('\n---\n').slice(1).join('\n---\n');
    }
    if (/^WHERE ARE YOU /.test(text)) { this.ev('ask-read', (rv ?? this.impls.get(ws))?.ticket, { ws }); text = text.split('\n---\n').slice(1).join('\n---\n'); } // #771: the ladder's ask — « where are you? » — precedes the order it re-dispatches (if any)
    if (rv && /^CI READING /.test(text)) { // #1153: the loop's reading of the CI the reviewer was waiting for: it goes on with its next scripted step
      rv.lastActive = this.t;
      this.ev('ci-reading-read', rv.ticket, { ws, text });
      this.armReview(rv);
      return;
    }
    if (rv) { // idle-rule: the loop's REMINDER to a silent reviewer: it reads it (its idle clock restarts) and goes on with its next scripted step
      rv.lastActive = this.t;
      this.ev('review-reminder', rv.ticket, { ws, text: text.split('\n')[0] });
      this.armReview(rv);
      return;
    }
    const a = this.impls.get(ws);
    if (!a) return;
    a.lastActive = this.t;
    if (/^RESUME /.test(text)) { this.ev('resume-order', a.ticket, { ws }); a.gen++; a.mode = 'running'; this.arm(a); return; } // #1179: a member taken back goes on where its turn was cut
    if (a.ignore > 0) { a.ignore--; this.ev('message-ignored', a.ticket, { ws, text: text.split('\n')[0] }); return; } // #731: the turn read it and ended having done nothing
    if (/^STOP YOUR CONTAINERS /.test(text)) { // #753 rule 2: the loop asks a WAITING member to stop what it started
      this.ev('containers-order', a.ticket, { ws, held: a.containers, again: /still up/.test(text) });
      if (!a.keeps && a.containers > 0) { this.ev('containers-stopped', a.ticket, { ws, was: a.containers }); a.containers = 0; }
      return;
    }
    if (/^Corrections for /.test(text)) { this.ev('corrections-batch', a.ticket, { ws, text }); if ((a.steps[a.idx]?.do === 'fix' || a.steps[a.idx]?.do === 'fixnc') && a.steps[a.idx].onOrder) { a.fixOrders = (a.fixOrders ?? 0) + 1; this.kick(a, a.steps[a.idx].turnMs ?? 1_000); } return; } // #606: ONE batch to the author (the dummy author's script says what it does next)
    if (/^CI re-run on your pull request/.test(text)) { this.ev('ci-cleared', a.ticket, { ws, text }); return; } // #1151: the red sent with its re-run ended green
    if (/^CI information on your pull request/.test(text)) { this.ev('ci-info', a.ticket, { ws, text }); return; } // a red that is not required: nothing to do
    if (/^CI is red on your pull request/.test(text)) { this.ev('ci-told', a.ticket, { ws, text }); return; } // #607: the author is told which check is red (the dummy author does not react: its script says what it does next)
    if (/^NOMINATE /.test(text)) { // #724: the loop's order to nominate now — the agent acts on it only when its script has a `nominate` step left
      this.ev('nominate-order', a.ticket, { ws, text: text.split('\n')[0] });
      a.nominateOrders++;
      this.kick(a, a.steps[a.idx]?.turnMs ?? 1_000);
      return;
    }
    if (/^(SYNC|FIX) /.test(text)) { // #628: a delivery refusal order — the author acts on it only when its script has a `sync` step left
      this.ev('sync-order', a.ticket, { ws, text: text.split('\n')[0] });
      a.syncs++;
      this.kick(a, a.steps[a.idx]?.turnMs ?? 1_000);
      return;
    }
    if (/^RECHECK POINT /.test(text)) { // #744: the loop asks the raiser to re-run on the merged head — acted on only when the script has a `recheck` step left
      this.ev('recheck-order', a.ticket, { ws, text: text.split('\n')[0] });
      a.rechecks = (a.rechecks ?? 0) + 1;
      this.kick(a, a.steps[a.idx]?.turnMs ?? 1_000);
      return;
    }
    if (/^(?:EMPTY HEAD|PUSH) /.test(text)) { // #744: the order to push work when the branch holds nothing beyond the target — acted on only when the script has a `push` step left
      this.ev('empty-order', a.ticket, { ws, text: text.split('\n')[0] });
      a.pushOrders = (a.pushOrders ?? 0) + 1;
      this.kick(a, a.steps[a.idx]?.turnMs ?? 1_000);
      return;
    }
    if (/^CONTRACT /.test(text)) { // #733: the order after a contract point's answer — acted on only when the script has a `repush` step left (an amendment); a confirmation leaves the script's own `fix`
      this.ev('contract-order', a.ticket, { ws, text: text.split('\n')[0], amended: /^CONTRACT \S+ AMENDED/.test(text) });
      a.contractOrders = (a.contractOrders ?? 0) + 1;
      this.kick(a, 1_000);
      return;
    }
    if (/^OPEN POINT /.test(text)) { // #676: the order to the `about` ticket's implementer — it acts on it only when its script has an `address` step left
      this.ev('point-order', a.ticket, { ws, text: text.split('\n')[0], strict: /^STRICT READING/m.test(text.split('\n').slice(2).join('\n')) });
      a.points++;
      this.kick(a, a.steps[a.idx]?.turnMs ?? 1_000);
      return;
    }
    const m = /^CONNECT (\S+) ([0-9a-f]{40})/.exec(text);
    if (!m) return;
    this.ev('connect-ask', a.ticket, { up: m[1], head: m[2], to: ws });
    a.asks.push({ up: m[1], head: m[2] });
    this.kick(a, a.steps[a.idx]?.turnMs ?? 1_000);
  }
  answerImpl(ws: string, text: string): void {
    const a = this.impls.get(ws);
    this.ev('send', a?.ticket, { to: ws, kind: 'answer', text });
    if (a && a.mode === 'asking') { a.mode = 'running'; this.ev('answered', a.ticket, {}); this.after(10_000, this.stepper(a)); }
  }

  // ── reviewers ──
  spawnReviewer(ticket: string, head: string): { id: string } {
    this.actedWhilePaused('review-spawn', ticket);
    const now = this.iso();
    const res: { id: string; act: 'spawn' | 'replace' | 'wake' | 'noop' } = { id: '', act: 'noop' };
    updateLoopState(this.home, this.run, (cur) => {
      const s = cur!;
      const t = s.tickets[ticket];
      const dd = (x: LoopState): string => { const i = interdiffOf(x.loop, ticket, head); return i ? `\n## Interdiff (own patch since ${i.from.slice(0, 12)})\n${i.text}` : ''; }; // #930: what the real host renders from the loop's sidecar
      const d = decideReview(t, head, now, (x) => this.revs.has(x));
      res.act = d.action;
      if (d.action === 'noop') { res.id = d.id ?? ''; return s; }
      if (d.action === 'wake') { res.id = t.review!.reviewer!.id!; return withLoop(recordWake(s, ticket, { head, base: null, text: `dummy delta brief${dd(s)}`, now }), s.loop); }
      const name = reviewerName(ticket, nthReviewer(t));
      res.id = `ws-${name}`;
      return withLoop(settleReviewer(claimReviewer(s, ticket, { kind: d.action, name, head, base: null, text: `dummy brief${dd(s)}`, now }), ticket, { id: res.id }, now), s.loop);
    });
    const { id, act } = res;
    if (act === 'spawn' || act === 'replace') {
      const steps = this.sc.agents?.[ticket]?.reviewer ?? [];
      this.revs.set(id, { ws: id, ticket, steps, idx: this.revCursor.get(ticket) ?? 0, armed: false, lastActive: this.t }); // a replacement reviewer carries on the ticket's script
      this.ev('review-spawn', ticket, { ws: id, head, action: act });
    } else if (act === 'wake') this.ev('review-wake', ticket, { ws: id, head });
    const r = this.revs.get(id);
    if (r && act !== 'noop') this.armReview(r);
    return { id };
  }
  private armReview(r: Rev): void {
    if (r.armed) return;
    r.armed = true;
    const fire = (): void => { if (this.paused) { this.after(10_000, fire); return; } r.armed = false; r.lastActive = this.t; this.reviewStep(r); }; // frozen by the host pause: the review waits
    this.after(r.steps[r.idx]?.afterMs ?? this.timing.reviewMs, fire);
  }
  private reviewStep(r: Rev): void {
    const s = readLoopState(this.home, this.run)!;
    const t = s.tickets[r.ticket];
    const head = reviewHeadOf(t);
    if (!head) return;
    const step = r.steps[r.idx] ?? { do: 'approve' as const };
    // #1153: told that the CI is still running, a reviewer with no defect to record (an approve, or a verdict that rests on a CI result) records nothing and ends its turn: the loop's reading wakes it. `pending` (or a `path-filter` local run of its own) in the script = it records at once
    const scripted = Object.values(step.tests ?? {});
    const awaited = criteriaTestsOn(s) && ciAwaited(s, r.ticket, head);
    if (awaited && !scripted.includes('pending') && !scripted.includes('path-filter') && (step.do === 'approve' || (step.do === 'changes' && scripted.some((w) => w === 'ci' || w === 'ci-red' || w === 'ci-false')))) { this.ev('review-waits-ci', r.ticket, { ws: r.ws, head }); return; }
    r.idx++;
    this.revCursor.set(r.ticket, r.idx);
    if (step.do === 'die') { this.revs.delete(r.ws); this.ev('review-died', r.ticket, { ws: r.ws }); return; }
    if (step.do === 'silent') { this.ev('review-silent', r.ticket, { ws: r.ws }); return; }
    const open = Object.entries(t.findings).filter(([, f]) => !f.settled && !f.decision && f.onChoice === undefined).map(([id]) => id);
    const findings = step.do === 'changes' || (step.do === 'approve' && step.findings?.length) ? Object.fromEntries((step.findings ?? (step.unmet || step.tests ? [] : ['F1'])).map((id) => [id, { severity: step.severity ?? (step.do === 'approve' ? 'MINOR' : 'BLOCKING'), evidence: 'argued', action: step.action ?? 'fix', ...(step.sentence !== undefined ? { text: 'src/x.ts:1 the scripted challenge of a choice', specSentence: step.sentence } : { text: 'src/x.ts:1 the scripted finding' }) /* #708 rank 5: a `fix` cites a file:line */, ...(step.severity === undefined || step.severity === 'BLOCKING' || step.severity === 'MAJOR' ? { report: { input: 'the scripted input', happens: 'the scripted failure', where: 'src/x.ts:1', proof: 'scripted' } } : {}) }])) : {};
    const nCriteria = criteriaLines(effectiveSpec(s, t).specText).length;
    const criteria = nCriteria ? Object.fromEntries(Array.from({ length: nCriteria }, (_, k) => [String(k + 1), 'met' as const])) : undefined; // the dummy reviewer finds every numbered criterion met (a scenario that needs `unmet` scripts findings instead)
    const tests = criteriaTestsOn(s) && nCriteria ? Object.fromEntries(Array.from({ length: nCriteria }, (_, k) => { const w = step.tests?.[String(k + 1)] ?? (this.provenByLoop(s, r.ticket, head, k + 1) ? 'ci' as const : awaited ? 'pending' as const : undefined); const ref = `src/${r.ticket}.test.ts::${dummyTestName(r.ticket, k + 1)}`; return [String(k + 1), w === 'none' ? { test: null } : w === 'pending' ? { test: ref, source: 'pending' as const } : w === 'not-runnable' ? { test: ref, source: 'not-runnable' as const } : w === 'ci' || w === 'ci-false' || w === 'ci-red' ? { test: ref, result: w === 'ci-red' ? 'red' as const : 'green' as const, source: 'ci' as const, ...(w === 'ci' && this.provenByLoop(s, r.ticket, head, k + 1) ? ((x) => ({ job: x.job, line: x.line }))(ciProvenOf(s, r.ticket, head).proven.find((y) => y.k === String(k + 1))!) : { job: w === 'ci-false' ? 'e2e' : 'test', line: `${w === 'ci-red' ? '✗' : '✓'} ${dummyTestName(r.ticket, k + 1)} (12 ms)` }) } : { test: ref, result: w === 'red' ? 'red' as const : 'green' as const, source: 'ran' as const, why: w === 'path-filter' || w === 'ci-pending' ? w : 'outside-ci' as const }]; })) : undefined; // #749: a dummy reviewer runs the test of every criterion (green unless its script says none / red)
    const mine = contractsOf(s, r.ticket); // #680: a dummy reviewer answers every contract of its ticket (met, unless its script says unmet; a consumer's met carries an evidence line)
    const contracts = mine.length ? Object.fromEntries(mine.map((x) => [x.c.id, step.do === 'changes' && step.unmet?.includes(x.c.id) ? 'unmet' as const : step.equivalent?.includes(x.c.id) ? 'met-equivalent' as const : 'met' as const])) : undefined;
    const contractEvidence = mine.length ? Object.fromEntries(mine.filter((x) => (x.role === 'consumer' && contracts![x.c.id] === 'met') || contracts![x.c.id] === 'met-equivalent').map((x) => [x.c.id, `src/${r.ticket}.ts:1`])) : undefined;
    const contractNotMet = mine.length ? Object.fromEntries(mine.filter((x) => contracts![x.c.id] === 'met-equivalent').map((x) => { const w = x.c.must.split(/\s+/); return [x.c.id, w.slice(0, Math.max(2, Math.floor(w.length / 3))).join(' ')]; })) : undefined; // #733: a verbatim, not whole, part of the sentence
    const kept = ownerCriteriaOf(s, r.ticket); // #708 (R-A): a consumer's approve answers every owner criterion (met unless the script lists it in `unmet`)
    const ownerCriteria = kept.length ? Object.fromEntries(kept.map((x) => [x.key, step.do === 'changes' && step.unmet?.includes(x.key) ? 'unmet' as const : 'met' as const])) : undefined;
    const narrowing = (s.choices ?? []).filter((c) => c.ticket === r.ticket && c.narrows !== undefined); // Rule 1: an approve answers every choice that narrows the ticket (met unless the script says otherwise)
    const choices = narrowing.length && step.do === 'approve' ? Object.fromEntries(narrowing.map((c) => [String(c.n), step.choices?.[String(c.n)] ?? 'met'])) : undefined;
    const onChoice = step.do === 'changes' && step.onChoice !== undefined ? Object.fromEntries((step.findings ?? ['F1']).map((id) => [id, step.onChoice!])) : undefined;
    const tree = this.commits.get(head)?.tree ?? null;
    if (step.authorPushesFirst) { const a = [...this.impls.values()].find((x) => x.ticket === r.ticket); if (a) this.ev('early-push', r.ticket, { head: this.commitOn(a, `early${r.idx}`), read: head }); }
    const autoAddressed = t.followUpOf ? addressablePoints(s, r.ticket).map((x) => x.id) : []; // a follow-up's reviewer lists the points its brief gave it (the brief says to) — #733: the point of a merged party
    try {
      const recInput = { findings: findings as never, fixed: step.do === 'approve' || step.closes ? open : [], ...(step.do === 'approve' && (step.addressed?.length || autoAddressed.length) ? { addressed: step.addressed?.length ? step.addressed : autoAddressed } : {}), ...(criteria ? { criteria } : {}), ...(tests ? { tests } : {}), ...(contracts ? { contracts } : {}), ...(contractEvidence && Object.keys(contractEvidence).length ? { contractEvidence } : {}), ...(contractNotMet && Object.keys(contractNotMet).length ? { contractNotMet } : {}), ...(choices ? { choices } : {}), ...(ownerCriteria ? { ownerCriteria } : {}) } as never as RecordInput;
      let prevS: LoopState | null = null;
      const nextS = updateLoopState(this.home, this.run, (cur) => { prevS = cur; return withLoop(recordReview(cur!, r.ticket, { head, verdict: step.do === 'changes' ? 'changes-requested' : 'approve', input: recInput, callerId: r.ws, callerVouched: true, tree, now: this.iso(), textOnHead: () => [...mine.flatMap((x) => x.c.trigger?.read ?? []), '// the consumer\'s code', ...Array.from({ length: nCriteria }, (_, k) => dummyTestName(r.ticket, k + 1))].join('\n'), ...(onChoice ? { onChoice } : {}) }), cur!.loop); });
      journalRecord(this.home, this.run, prevS!, nextS, r.ticket, recInput, this.iso(), 'dummy:record'); // what `fanout record` journals on the live path
      if (step.decides?.length) updateLoopState(this.home, this.run, (cur) => withLoop(applyTicketPatch(cur!, r.ticket, { decide: Object.fromEntries(step.decides!.map((f) => [f, { text: 'kept as it is', by: this.run }])) }, this.iso()), cur!.loop));
      this.ev('review-record', r.ticket, { ws: r.ws, head, tree, verdict: step.do === 'changes' ? 'changes-requested' : 'approve' });
      this.post('worker_done', r.ws, r.ticket, `recorded ${step.do} on ${head}`);
    } catch (e) { this.ev('review-error', r.ticket, { error: e instanceof Error ? e.message : String(e) }); }
  }

  // ── forge ──
  openPr(branch: string, ticket: string): number {
    for (const p of this.prs.values()) if (p.branch === branch) return p.n;
    if (this.contains(branch, this.target)) { this.ev('pr-refused', ticket, { branch }); throw new Error(`pull request create failed: GraphQL: No commits between ${this.target} and ${branch} (createPullRequest)`); } // #744: as GitHub does — a branch with nothing beyond the base has no PR
    const tail = this.sc.faults?.prCreateTransient?.[ticket];
    if (tail !== undefined) { const left = this.transientLeft.get(ticket) ?? tail; if (left > 0) { this.transientLeft.set(ticket, left - 1); this.ev('pr-refused', ticket, { branch, why: 'transient' }); throw new Error('gh pr create failed (exit 1): HTTP 502: Bad Gateway (https://api.github.com/graphql)'); } }
    if (this.sc.faults?.prCreateRefused?.includes(ticket)) { const tip = this.branches.get(branch)!; const first = this.refusedHead.get(ticket) ?? tip; this.refusedHead.set(ticket, first); if (first === tip) { this.ev('pr-refused', ticket, { branch, why: 'head-ref' }); throw new Error('gh pr create failed (exit 1): GraphQL: Head ref must be a branch (createPullRequest)'); } }
    const n = this.prs.size + 1;
    this.prs.set(n, { n, ticket, branch, state: 'open', openedAt: this.t, runs: [], created: 0 });
    this.ev('pr-open', ticket, { n, branch });
    return n;
  }
  private ciResult(p: Pr): string {
    if (p.branch.startsWith('orchestra-start-check-')) return this.sc.startCheck ?? 'green';
    const list = this.sc.ci?.[p.ticket] ?? this.sc.ci?.['*'] ?? [];
    return list[p.created++] ?? 'green';
  }
  private runFor(p: Pr, head: string, fresh = false): Pr['runs'][number] {
    if (p.rerunAt !== undefined && this.t >= p.rerunAt) { p.rerunAt = undefined; fresh = true; }
    const existing = [...p.runs].reverse().find((r) => r.head === head);
    if (existing && !fresh) return existing;
    const startedAt = fresh ? this.t : Math.max(this.commits.get(head)?.at ?? this.t, p.openedAt);
    const run = { head, startedAt, doneAt: startedAt + this.timing.ciMs, result: this.ciResult(p) };
    p.runs.push(run);
    this.ev('ci-start', p.ticket, { n: p.n, head, doneAt: run.doneAt, result: run.result });
    return run;
  }
  /** #689: what the forge says of the PR's mergeability — CONFLICTING for a `conflictVisible` ticket whose branch lacks the target's tip */
  mergeableOf(p: Pr): 'MERGEABLE' | 'CONFLICTING' {
    return p.state === 'open' && !!this.sc.faults?.conflictVisible?.includes(p.ticket) && !this.contains(this.branches.get(this.target)!, this.branches.get(p.branch)!) ? 'CONFLICTING' : 'MERGEABLE';
  }
  /** #775: is GitHub Actions down right now (the scenario's outage window)? */
  outageNow(): boolean { const o = this.sc.faults?.githubOutage; return !!o && this.t >= DUMMY_EPOCH + o.afterMs && this.t < DUMMY_EPOCH + o.afterMs + o.forMs; }
  /** #775: the first time a head is read it is dispatched — or LOST (a `ciNeverDispatched` ticket's first head, any head first seen during the outage): no run, only the external status, until a re-delivery */
  private dispatchOf(p: Pr, head: string): boolean {
    p.seen ??= new Set(); p.lost ??= new Set();
    if (!p.seen.has(head)) {
      p.seen.add(head);
      if (this.outageNow() || (this.sc.faults?.ciNeverDispatched?.includes(p.ticket) && p.seen.size === 1)) { p.lost.add(head); this.ev('ci-lost', p.ticket, { n: p.n, head, why: this.outageNow() ? 'outage' : 'webhook' }); }
    }
    return !p.lost.has(head);
  }
  /** #775: how many Actions runs the forge holds for this head */
  actionsRuns(n: number, head: string): number | null {
    const p = this.prs.get(n)!;
    if (this.sc.faults?.ciRunsUnknown?.includes(p.ticket)) return null;
    if (this.mergeableOf(p) === 'CONFLICTING') return 0;
    if (!this.dispatchOf(p, head)) return p.runs.filter((r) => r.head === head).length;
    return Math.max(1, p.runs.filter((r) => r.head === head).length);
  }
  /** #775: close + reopen (the PR stays the same open one — the world's ledger says `ci-redeliver`, not a `pr-reopen` of a PR someone closed): the `reopened` event dispatches the workflows of the head again — unless Actions is down or the scenario says the re-delivery is useless */
  redeliver(n: number, head: string): { via: 'reopen' } {
    const p = this.prs.get(n)!;
    if (p.state !== 'open') throw new Error(`#${n} is ${p.state}`);
    p.redelivered = (p.redelivered ?? 0) + 1;
    this.ev('ci-redeliver', p.ticket, { n, head, outage: this.outageNow() });
    if (!this.outageNow() && !this.sc.faults?.redeliverUseless?.includes(p.ticket)) { p.lost?.delete(head); this.runFor(p, head, true); }
    return { via: 'reopen' };
  }
  /** #794: did the loop prove this criterion's test from the head's CI log (what the brief tells the reviewer: record it as `ci`, run nothing)? */
  provenByLoop(s: LoopState, ticket: string, head: string, k: number): boolean {
    return ciProvenOf(s, ticket, head).proven.some((x) => x.k === String(k));
  }
  /** #794: the PR body the implementer wrote — a `## Criteria tests` section, one line per criterion, for a ticket whose scenario gives a CI log (none otherwise: every older scenario is as it was) */
  prBody(n: number): string {
    const p = this.prs.get(n)!;
    if (!this.sc.faults?.ciLog?.[p.ticket]) return '';
    const s = readLoopState(this.home, this.run)!;
    return ['Implements the ticket.', '', '## Criteria tests', ...criteriaLines(effectiveSpec(s, s.tickets[p.ticket]).specText).map((c, k) => `${k + 1}. src/${p.ticket}.test.ts::${dummyTestName(p.ticket, k + 1)} — ${c}`)].join('\n');
  }
  /** #794: the log of the head's CI as the loop reads it — null (unknown) for a ticket the scenario gives no `ciLog` (every older scenario is as it was) */
  ciTestLog(n: number, head: string, files: string[]): CiTestLog | null {
    const p = this.prs.get(n)!;
    const cfg = this.sc.faults?.ciLog?.[p.ticket];
    if (!cfg) return null;
    if (this.mergeableOf(p) === 'CONFLICTING' || !this.dispatchOf(p, head)) return { runs: 0, jobs: [], reports: [] };
    const run = this.runFor(p, head);
    const base = { name: 'test', jobId: `job-${p.n}-${p.runs.indexOf(run)}-test` };
    if (this.t < run.doneAt) return { runs: 1, jobs: [{ ...base, status: 'pending' }], reports: [] };
    if (cfg === 'skipped') return { runs: 1, jobs: [{ ...base, status: 'skipped', doneAt: this.iso(run.doneAt) }], reports: [] }; // a path filter kept every job off
    const job: CiJobLog = { ...base, status: cfg === 'fail' ? 'red' : 'green', doneAt: this.iso(run.doneAt) };
    if (cfg === 'no-report') return { runs: 1, jobs: [job], reports: [] }; // the CI ran and publishes no JUnit report
    const verdict = cfg === 'fail' ? 'FAIL' as const : 'PASS' as const;
    return { runs: 1, jobs: [job], reports: [{ name: 'junit-test', id: `art-${p.n}-${p.runs.indexOf(run)}`, run: String(p.runs.indexOf(run)), at: this.iso(run.doneAt), cases: 5, files: cfg === 'absent' ? {} : Object.fromEntries(files.map((f) => [f, { verdict, line: `${f} — ${verdict === 'PASS' ? '2 testcases passed, 0 failed' : '1 of 2 testcases FAILED: t'}` }])) }] };
  }
  checks(n: number, head: string): ForgeCheck[] {
    const p = this.prs.get(n)!;
    if (this.mergeableOf(p) === 'CONFLICTING') return [{ name: 'vercel', status: 'green' }]; // no merge ref → no Actions run, only an external status (steps unknown)
    if (!this.dispatchOf(p, head)) return [{ name: 'vercel', status: 'green' }]; // #775: the webhook was lost — only the external app check exists (steps unknown)
    const run = this.runFor(p, head);
    const steps = this.sc.faults?.zeroStepCi?.includes(p.ticket) ? 0 : 3;
    if (this.sc.faults?.noChecks?.includes(p.ticket) || (p.branch.startsWith('orchestra-start-check-') && this.sc.startCheck === 'missing')) return []; // the forge shows no check at all
    const late = this.sc.faults?.lateCheck?.[p.ticket];
    const lint: ForgeCheck = { name: 'lint', jobId: `job-${p.n}-${p.runs.indexOf(run)}-lint`, status: 'green', steps, at: this.iso(run.startedAt) };
    if (late !== undefined && this.t < run.startedAt + late) return [lint]; // the workflow has not registered its other checks yet
    if (this.t < run.doneAt) return DUMMY_CHECK_NAMES.map((name) => (name === 'lint' ? lint : { name, jobId: `job-${p.n}-${p.runs.indexOf(run)}-${name}`, status: 'pending' as const }));
    const reds = new Map(run.result === 'green' ? [] : run.result.split('+').map((x) => { const [, how, name] = /^(red|cut|cancelled):(.+)$/.exec(x)!; return [name, how] as const; }));
    const other = this.sc.otherRun ?? [];
    const known = [...DUMMY_CHECK_NAMES, ...other];
    const grouped = !!this.sc.aggregate || other.length > 0;
    const runId = `run-${p.n}-${p.runs.indexOf(run)}`;
    const jobs: ForgeCheck[] = known.map((name) => {
      const how = reds.get(name) ?? (name === 'test' ? [...reds].find(([n]) => !known.includes(n))?.[1] : undefined);
      return { name, jobId: `job-${p.n}-${p.runs.indexOf(run)}-${name}`, steps, status: how ? ('red' as const) : ('green' as const), at: this.iso(run.doneAt), ...(reds.has(name) ? { logExtract: `FAIL ${name}` } : {}), ...(how === 'cut' && reds.has(name) ? { timedOut: true as const } : {}), ...(grouped ? { run: other.includes(name) ? `${runId}-other` : runId, startedAt: this.iso(run.startedAt) } : {}) };
    });
    for (const [k, j] of jobs.entries()) { const slow = this.sc.slowChecks?.[j.name]; if (slow && this.t < run.doneAt + slow) jobs[k] = { name: j.name, jobId: j.jobId, status: 'pending', ...(j.run ? { run: j.run, startedAt: j.startedAt } : {}) }; }
    if (!this.sc.aggregate) return jobs;
    const red = jobs.some((j) => j.run === runId && j.status === 'red');
    return [...jobs, { name: this.sc.aggregate, jobId: `job-${p.n}-${p.runs.indexOf(run)}-${this.sc.aggregate}`, steps, status: red ? 'red' : 'green', at: this.iso(run.doneAt), startedAt: this.iso(run.doneAt), run: runId }];
  }
  /** #715: reopen a PR closed without merging — refused when its branch is gone or the scenario says the forge refuses (`reopenRefused`) */
  reopenPr(n: number): void {
    const p = this.prs.get(n);
    if (!p || p.state !== 'closed') return;
    if (!this.branches.has(p.branch) || this.sc.faults?.reopenRefused?.includes(p.ticket)) { this.ev('pr-reopen-refused', p.ticket, { n }); throw new Error(`gh pr reopen ${n}: refused`); }
    p.state = 'open';
    this.ev('pr-reopen', p.ticket, { n });
  }
  closePr(n: number, comment?: string): void { const p = this.prs.get(n); if (p && p.state === 'open') { p.state = 'closed'; this.ev('pr-close', p.ticket, { n, ...(comment ? { comment } : {}) }); } }
  rerun(n: number): void { const p = this.prs.get(n)!; const late = this.sc.faults?.rerunStartsAfterMs; if (late) p.rerunAt = this.t + late; else this.runFor(p, this.branches.get(p.branch)!, true); }
  merge(n: number, matchHead: string, method: string): { ok: boolean; reason?: string; detail?: string } {
    const p = this.prs.get(n)!;
    if (method !== 'merge') { this.ev('merge-refused', p.ticket, { n, method }); return { ok: false, reason: `method ${method}: only a merge commit keeps the dependents' history (squash/rebase rewrite it)` }; }
    const head = this.branches.get(p.branch)!;
    if (p.state !== 'open') return { ok: false, reason: `the PR is ${p.state}` };
    if ((this.sc.faults?.conflictOnStale?.includes(p.ticket) || this.mergeableOf(p) === 'CONFLICTING') && !this.contains(this.branches.get(this.target)!, head)) { this.ev('merge-refused', p.ticket, { n, reason: 'merge-conflict' }); return { ok: false, reason: 'merge-conflict', detail: 'the branch lacks the target tip' }; }
    if (!dummySameSha(head, matchHead)) return { ok: false, reason: 'head-moved' };
    const run = [...p.runs].reverse().find((r) => r.head === head);
    const ci = !run ? 'none' : this.t < run.doneAt ? 'pending' : run.result;
    const c = this.commit([this.branches.get(this.target)!, head], `merge:${p.ticket}`, `merge:${p.ticket}`);
    this.branches.set(this.target, c);
    p.state = 'merged';
    p.mergedHead = head;
    // what the scenario's GitHub requires decides: with every required check green, the judge reads the rest as not proven
    const req = this.sc.requiredChecks;
    const seen = run && req?.length ? this.checks(n, head) : [];
    const unproven = seen.length && req!.every((x) => seen.some((c) => c.name === x && c.status === 'green')) ? seen.filter((c) => c.status !== 'green').map((c) => c.name).join(',') || undefined : undefined;
    this.ev('merge', p.ticket, { n, head, tree: this.commits.get(head)?.tree, ci: unproven ? 'green' : ci, ...(unproven ? { unproven } : {}), commit: c });
    return { ok: true };
  }
  dump(): void {
    const file = path.join(this.home, 'fanout-dummy', `${this.run}.events.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ run: this.run, endedAt: this.t, events: this.events }, null, 1)}\n`);
  }
}

export interface Dummy { world: DummyWorld; fleet: FleetPort; forge: ForgePort; git: GitPort; /** #775: present only for a scenario with an outage */ githubStatus?: () => Promise<ForgeStatus>; now(): string; sleep(ms: number): Promise<void>; plan: Plan }

/** Wire the world to the three ports. `caller` = the run id (the shipped `startRun` accepts only the run's own coordinator). */
export function buildDummy(i: { home: string; run: string; scenario: Scenario; target?: string }): Dummy {
  const w = new DummyWorld(i.home, i.run, i.scenario, i.target ?? 'main');
  const plan = planOf(i.scenario);
  const ticketOfBranch = (b: string): string | null => readLoopState(i.home, i.run) ? (Object.entries(readLoopState(i.home, i.run)!.tickets).find(([, t]) => t.branch === b)?.[0] ?? null) : null;
  const fleet: FleetPort = {
    async start(): Promise<StartResult> {
      return startRun(i.run, i.run, {
        home: i.home, now: () => w.iso(), loop: true,
        implementerLive: (id) => w.impls.has(id),
        repoPath: () => undefined,
        spawn: async ({ name, task, reuseBranch }) => {
          if (w.ended) return { ok: false, error: `run ${i.run} is closed` }; // the real host refuses a spawn into a closed run
          const ticket = i.scenario.repo.tickets.find((t) => implementerName(t.id) === name)?.id ?? Object.keys(readLoopState(i.home, i.run)?.tickets ?? {}).find((id) => implementerName(id) === name) /* #733: a follow-up ticket the loop opened */ ?? ticketOfBranch(name) ?? null;
          if (!ticket) return { ok: false, error: `the dummy fleet knows no ticket for ${name}` };
          const r = w.spawnImpl(ticket, reuseBranch ? name : name, task.includes(LOOP_BRIEF));
          return { ok: true, id: r.ws, branch: name, ...(r.held ? { held: { since: w.t } } : {}) };
        },
      });
    },
    live: (ws) => w.impls.has(ws) || w.revs.has(ws),
    idleFor: (ws) => w.idleFor(ws),
    async replaceReviewer(ticket) { w.releaseReviewer(ticket); },
    turnStartedAfter: (ws, sinceMs) => w.turnStartedAfter(ws, sinceMs),
    async lastAnswer(ws) { return w.lastAnswer(ws); },
    workingBy: (ws) => w.workingBy(ws),
    idleVia: (ws) => w.idleVia(ws),
    ...(Object.values(i.scenario.agents ?? {}).some((a) => a.containers !== undefined) ? { containersOf: (ws: string) => w.impls.get(ws)?.containers ?? 0 } : {}), // #753: only a scenario that declares containers has a host that counts them (every other scenario is as it was)
    ...(i.scenario.orders?.receipt ? { acked: (ws: string, seq: number) => w.ackedSeq(ws, seq) } : {}), // #774 rule 4: only a scenario whose host reports receipts
    async wake(ws, text): Promise<Delivery> { // #747: the order's PATH — in the member's prompt (a turn at once), or by the bus (read when the host wakes it)
      if ((i.scenario.orders?.path ?? 'prompt') === 'bus') {
        const seq = i.scenario.orders?.receipt ? w.nextBusSeq() : undefined; // #774: only a world whose host reports receipts numbers its bus orders
        w.busOrder(ws, text, seq);
        return { path: 'bus', ok: true, ...(seq !== undefined ? { seq } : {}) };
      }
      const held = i.scenario.orders?.heldMs;
      if (held) { w.after(held, () => w.wakeImpl(ws, text)); return { path: 'prompt', ok: true, held: true }; } // Admission holds it: the host took it, the turn starts on release
      w.wakeImpl(ws, text);
      return { path: 'prompt', ok: true };
    },
    async send(to, text, kind) { if (kind === 'answer') w.answerImpl(to, text); else w.ev('send', undefined, { to, kind, text }); },
    async mail() { return w.drainMail(); },
    async ack(upTo) { w.ackMail(upTo); },
    async spawnReviewer(ticket, head) { return w.spawnReviewer(ticket, head); },
    async costOf(ticket) { return { tokens: 1000 * w.events.filter((e) => e.ticket === ticket).length }; },
    async endRun(how?: { exit: number; reason: string }): Promise<EndedMember[]> { // #788 rule 1: the host stops every member of the ended run (archived; the branch stays) and marks the run ended
      const out: EndedMember[] = [];
      for (const [ws, a] of [...w.impls]) { w.shelve(ws); out.push({ ws, role: 'implementer', ticket: a.ticket, dir: null, archived: true, live: false }); }
      for (const [ws, r] of [...w.revs]) { w.shelve(ws); out.push({ ws, role: 'reviewer', ticket: r.ticket, dir: null, archived: true, live: false }); }
      w.ended = true;
      w.ev('run-ended', undefined, { released: out.length, ...(how ? { exit: how.exit, reason: how.reason } : {}) }); // #1014: what the loop told the host
      return out;
    },
    async beginRun(back: string[] = []) { w.ended = false; const restored = back.filter((ws) => w.takeBack(ws)); w.ev('run-begun', undefined, restored.length ? { restored } : {}); },
    async replace(ticket) { for (const [ws, a] of w.impls) if (a.ticket === ticket) { w.impls.delete(ws); w.ev('impl-replaced', ticket, { ws }); w.paused && w.ev('act-while-paused', ticket, { what: 'replace' }); } },
    async runPause() { return w.paused ? { by: w.pauseBy, since: w.pauseSince, resuming: false } : null; },
  };
  const forge: ForgePort = {
    async openPr({ branch, title }) { const t = ticketOfBranch(branch) ?? title.split(':')[0]; return { n: w.openPr(branch, t) }; },
    async prState(n) { const p = w.prs.get(n)!; return { state: p.state, head: p.mergedHead ?? w.branches.get(p.branch)!, mergeable: w.sc.faults?.mergeableUnknown?.includes(p.ticket) && p.state === 'open' ? 'UNKNOWN' : w.mergeableOf(p) }; },
    async checks(n, head) { return w.checks(n, head); },
    ...(w.sc.requiredChecks !== undefined ? { requiredChecks: async () => w.sc.requiredChecks! } : {}),
    async rerun(n) { w.rerun(n); },
    async merge(n, matchHead, method) { return w.merge(n, matchHead, method); },
    async close(n, comment) { w.closePr(n, comment); },
    async reopen(n) { w.reopenPr(n); },
    ...(w.sc.faults?.issueClosedAt ? { async issueState(n: number) { const at = w.sc.faults!.issueClosedAt![String(n)]; w.ev('issue-read', undefined, { issue: n }); return at !== undefined && w.t >= DUMMY_EPOCH + at ? 'closed' as const : 'open' as const; } } : {}), // #977: only a scenario that gives issues has a forge that reads one
    ...(w.sc.faults?.targetCiReport ? { async targetCiReport() { if (w.sc.faults!.targetCiReport === 'unreadable') throw new Error('gh run list failed (exit 1)'); return { runs: 3, reports: w.sc.faults!.targetCiReport === 'none' ? 0 : 1 }; } } : {}), // #929: the run-start probe
    ...(w.sc.faults?.ciLog ? { async prBody(n: number) { return w.prBody(n); }, async ciTestLog(n: number, head: string, files: string[]) { return w.ciTestLog(n, head, files); } } : {}), // #794: only a scenario that gives a CI log has a forge that reads one
    ...(w.sc.faults?.ciNeverDispatched || w.sc.faults?.githubOutage ? { // #775: only a scenario that declares a lost CI has a forge that counts runs and re-delivers (every other scenario is as it was)
      async actionsRuns(n: number, head: string) { return w.actionsRuns(n, head); },
      async redeliver(n: number, head: string) { return w.redeliver(n, head); },
    } : {}),
  };
  const git: GitPort = {
    async head(branch) { return w.localHeads.get(branch) ?? w.branches.get(branch) ?? null; },
    async remoteHead(branch) { return w.localOnly.has(branch) ? null : w.branches.get(branch) ?? null; }, // #1004: what the remote holds (the real port's ls-remote)
    async ownPatchEmpty(head: string, target: string) { return w.resolve(head) ? w.ownPatch(head, target).length === 0 : null; }, // an unknown commit is unreadable, never empty
    async tree(s) { return w.commits.get(w.resolve(s) ?? '')?.tree ?? null; },
    async isMerged(branch, base) { return w.contains(branch, base); },
    async emptyBranch(branch, base) { const h = w.resolve(base)!; const had = w.branches.get(branch); if (had && w.commits.get(had)?.tree === w.commits.get(h)?.tree && w.contains(h, had)) return { head: had }; const c = w.commit([h], `${branch}:empty`, 'start-check'); w.commits.get(c)!.tree = w.commits.get(h)!.tree; w.branches.set(branch, c); return { head: c }; }, // as the live port: ONE empty commit over the base (same tree) — a PR can open on it, unlike on the base itself (#744)
    async deleteBranch(branch) { w.branches.delete(branch); w.ev('branch-delete', undefined, { branch }); },
    ...(w.sc.patchCompare ? { async patchCompare(a: string, b: string, target: string) { // #930: the own patch of each head against the CURRENT target (the live port's `git diff merge-base..head`)
      const [pa, pb] = [w.ownPatch(a, target), w.ownPatch(b, target)];
      const same = pa.length === pb.length && pa.every((x, k) => x === pb[k]);
      w.ev('patch-compare', undefined, { a, b, same });
      return { same, interdiff: same ? '' : ['=== dummy', ...pa.filter((x) => !pb.includes(x)).map((x) => `< +${x}`), ...pb.filter((x) => !pa.includes(x)).map((x) => `> +${x}`)].join('\n') };
    } } : {}),
  };
  return { world: w, fleet, forge, git, ...(w.sc.faults?.githubOutage ? { githubStatus: async () => { const o = w.sc.faults!.githubOutage!; if (o.unreadableMs && w.t >= DUMMY_EPOCH + o.afterMs + o.forMs && w.t < DUMMY_EPOCH + o.afterMs + o.forMs + o.unreadableMs) throw new Error('githubstatus unreachable'); return { down: w.outageNow(), detail: w.outageNow() ? 'Actions: major_outage' : 'Actions: operational' }; } } : {}), now: () => w.iso(), plan, async sleep(ms) { w.tickHolds(); w.advance(ms); } };
}

/** #749 — the name of the test a dummy implementer wrote for a criterion (the dummy reviewer finds it in the file on the head). */
export const dummyTestName = (ticket: string, n: number): string => `${ticket} criterion ${n} drives the real flow`;

/** #823 — the fake bus's wake signal: new mail in the world's mailbox since the pass began (the same shape the live signal answers). */
export function dummySignal(w: DummyWorld): LoopSignal {
  let mark = 0, since: number | null = null;
  const top = (): number => w.mailTop();
  return { async mark() { mark = top(); since = null; }, async changed() { const t = top(); if (t <= mark) return null; since = w.mailAt(mark + 1); return `mail #${t}`; }, since() { return since; } };
}
export interface DummyRun { result: LoopResult; violations: Violation[]; world: DummyWorld; log: string[] }
/** The whole seam in one call: seed, run the loop on the dummy fleet, judge the event log, dump it. The CLI (`fanout run --scenario`) and the tests both go through here. */
export async function runDummyLoop(i: { home: string; run?: string; scenario: Scenario; options?: Partial<LoopOptions>; wrap?: (d: Dummy) => Dummy; /** #823: the loop's poll sleep ends when new mail reaches the (fake) bus — off by default, so every scenario keeps its cadence; `onPass` reads each pass's clock */ wake?: boolean; onPass?: LoopDeps['onPass']; /** #823: a call meter (the live loop wires `meterExec`) */ calls?: LoopDeps['calls']; /** the same scenario as a run over several repositories: each ticket's repository; the run's own ports then THROW (`missed` lists each call that used them) */ repos?: { of: (ticket: string) => string; missed: string[] } }): Promise<DummyRun> {
  const run = i.run ?? i.scenario.run ?? 'dummy-run';
  let d = buildDummy({ home: i.home, run, scenario: i.scenario });
  if (i.wrap) d = i.wrap(d);
  let repoTable: Record<string, { target: string; path: string }> | null = null;
  let ports: Pick<LoopDeps, 'forge' | 'git' | 'repoPorts'> = { forge: d.forge, git: d.git };
  if (i.repos) {
    const of = i.repos.of, missed = i.repos.missed;
    repoTable = Object.fromEntries([...new Set(i.scenario.repo.tickets.map((t) => of(t.id)))].map((r) => [r, { target: 'main', path: `/dummy/${r}` }]));
    d.plan = { ...d.plan, tickets: d.plan.tickets.map((t) => ({ ...t, repo: of(t.id) })) };
    const trap = <T extends object>(kind: string, port: T): T => Object.fromEntries(Object.keys(port).map((k) => [k, async () => { missed.push(`${kind}.${k}`); throw new Error(`${kind}.${k}: the run's own port in a run over several repositories`); }])) as T;
    ports = { forge: trap('forge', d.forge), git: trap('git', d.git), repoPorts: () => ({ forge: d.forge, git: d.git }) };
  }
  if (i.scenario.prePlanned) { // a plan written by hand (#587 `state set`), not by #604: complete, with NO `loopPlan` marker
    updateLoopState(i.home, run, () => { const { loopPlan: _m, ...hand } = applyPlan(newState(run, { target: 'main', ...(repoTable ? { repos: repoTable } : {}), switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' }, now: d.now() }), d.plan, d.now()); return withLoop(hand); });
  }
  const log: string[] = [];
  const viaPlanner = !!i.scenario.faults?.viaPlanner;
  const options: LoopOptions = { ...DEFAULT_OPTIONS, maxPasses: 2500, ...(repoTable ? { repos: repoTable } : {}), plan: viaPlanner ? null : d.plan, tickets: i.scenario.repo.tickets.map((t) => t.id), ...(i.options ?? {}) };
  // #625: what `orchestra fanout plan` does for the loop — the plan agent writes the plan (virtual time passes), the state records it, the agent is released (#629)
  const planner = viaPlanner ? async (tickets: string[]): Promise<void> => {
    d.world.ev('plan-agent-spawn', undefined, { tickets });
    await d.sleep(60_000);
    updateLoopState(i.home, run, (cur) => withLoop(applyPlan(cur!, d.plan, d.now(), 1), cur!.loop));
    d.world.ev('plan-accepted', undefined, {});
    d.world.ev('plan-agent-released', undefined, {});
  } : undefined;
  // #733: what the plan step answers when a contract point asks it (virtual time passes; the scripted answers go out in order)
  const script = i.scenario.contractPlan;
  let asked = 0;
  const contractPlanner = script ? async (req: ContractPlanRequest): Promise<unknown> => {
    d.world.ev('contract-plan-ask', req.consumer, { point: req.point, contract: req.contract.id });
    await d.sleep(60_000);
    const a = script[asked++] ?? { decision: 'confirm' as const };
    return a.decision === 'amend'
      ? { decision: 'amend', reason: a.reason ?? 'the consumer meets the intent another way; the sentence fixed an order the intent does not need', contract: { must: a.must ?? `${req.contract.must}, in whatever order`, trigger: req.contract.trigger ?? { kind: 'state', name: `${req.owner}.${req.contract.id}`, read: [`${req.owner}.${req.contract.id}`] } } }
      : { decision: 'confirm', reason: a.reason ?? 'the sentence states behaviour the consumer lacks' };
  } : undefined;
  const result = await runLoop({ home: i.home, run, caller: run, fleet: d.fleet, ...ports, now: d.now, sleep: d.sleep, log: (l) => log.push(l), options, ...(i.wake ? { signal: dummySignal(d.world) } : {}), ...(i.onPass ? { onPass: i.onPass } : {}), ...(i.calls ? { calls: i.calls } : {}), ...(d.githubStatus ? { githubStatus: d.githubStatus } : {}), ...(planner ? { planner } : {}), ...(contractPlanner ? { contractPlanner } : {}) });
  { // #788: what is still alive when the loop is gone, and what the host (v413) then does to it
    const alive = [...d.world.impls.entries()].map(([ws, a]) => ({ ws, ticket: a.ticket })).concat([...d.world.revs.entries()].map(([ws, r]) => ({ ws, ticket: r.ticket })));
    d.world.ev('loop-exit', undefined, { live: alive.length, ended: d.world.ended });
    if (i.scenario.faults?.hostRewake) for (let k = 1; k <= 12; k++) for (const m of alive) d.world.ev('wake-after-end', m.ticket, { ws: m.ws, minute: k * 5 });
  }
  d.world.dump();
  const s = readLoopState(i.home, run);
  const startAt: Record<string, number | null> = {};
  // the FIRST launch of each ticket (a respawn overwrites the state's `start.at`, which would read as a start AFTER the first merge)
  for (const t of i.scenario.repo.tickets) { const first = d.world.events.find((e) => e.ev === 'spawn' && e.ticket === t.id); startAt[t.id] = first ? Date.parse(d.world.iso(first.t)) : s?.tickets[t.id]?.start?.at ? Date.parse(s.tickets[t.id].start!.at) : null; }
  const violations = judgeRun({ events: d.world.events, deps: Object.fromEntries(i.scenario.repo.tickets.map((t) => [t.id, t.dependsOn])), tickets: i.scenario.repo.tickets.map((t) => t.id), startAt });
  return { result, violations, world: d.world, log };
}
export { stateFile };
