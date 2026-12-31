// #605 (spec #601, ledger #613) — the Boucle: `runLoop` leads a vague from its plan to its closing report through the shipped modules (start / review / record / deliver rules), under seatRecords=on, verifier=off.
// Disposable by design (decision 12): every pass re-reads the state, git and the forge; the only thing carried between passes is the stall clock. The #606 / #607 / #608 steps are stubs here (see `stepCorrections`, `stepCi`,
// `stepReconcile`): they fill their step, never reorder `LOOP_STEPS`.
import { closeRunPrs } from './fanout-loop-close-prs.ts';
import { clearEndNotice } from './fanout-loop-end-notice.ts';
import type { FleetPort, ForgePort, ForgeStatus, GitPort } from './fanout-loop-ports.ts';
import { readLoopState, updateLoopState, withLoop, writeBeat, type LoopState } from './fanout-loop-side.ts';
import { applyPlan, type Plan } from './fanout-plan.ts';
import { buildReport, collectCosts, reportExit, type Report } from './fanout-report.ts';
import { LoopKilled } from './fanout-loop-kill.ts';
import { stepCiReportProbe } from './fanout-loop-ci-report-probe.ts';
import { flakyAtMerge, requiredFor, withUnproven, stepCi as runCi, stepPauseWatch as runPauseWatch, stepStartCheck as runStartCheck } from './fanout-loop-ci.ts';
import { runCorrections } from './fanout-loop-corrections.ts';
import { renderRunChoices } from './fanout-brief-common.ts';
import { PassTimer, nap, type CallMeter, type LoopSignal } from './fanout-loop-pass.ts';
import { DUP, appendEvent, eventsFile, head12, syncEvents, type EventInput, type EventOrDup } from './fanout-loop-events.ts';
import { stepOpenPoints as runOpenPoints } from './fanout-loop-points.ts';
import { isFixedStatus, stepRereads } from './fanout-loop-reread.ts';
import { holdClocks, noteLife, stepLadder, type TurnState } from './fanout-loop-ladder.ts';
import { stepContainers } from './fanout-loop-containers.ts';
import { stepCiMissing } from './fanout-loop-ci-missing.ts';
import { gateCiClaims } from './fanout-loop-ci-claims.ts';
import { provenLinesOf } from './fanout-loop-ci-read.ts';
import { ciAwaited, stepCiPreRead } from './fanout-loop-ci-preread.ts';
import { headHoldsNothing, stepEmptyHeads } from './fanout-loop-empty.ts';
import { isHeadSignal, isTransientOpenFailure, renderOpenRefusedOrder } from './fanout-loop-nomination.ts';
import { awaitDeferral, resolveDeferral } from './fanout-loop-deferred.ts';
import { busWakePending, noteDeliveryWait, orderUnread, wrapFleet } from './fanout-loop-deliver.ts';
import { idleEvent, idleNote, idleNow, lastAnswerOf, outcomeEvent, owedAgent, renderReorder, startedAfter, wakeOutcome, withPreface } from './fanout-loop-idle.ts';
import type { ContractPlanRequest } from './fanout-contract-point.ts';
import { renderNominateOrder } from './fanout-nominate.ts';
import { hostPauseGate, resetAfterPause } from './fanout-loop-pause.ts';
import { ownerCriteriaOf } from './fanout-contracts.ts';
import { emptyClaimPoints, openPointBlocked, openPointHolds, openPointsOpen, pointReleases } from './fanout-open-point.ts';
import { portsOf, prLabel, reopenKey, runReposOf, targetOfTicket, type RunRepos } from './fanout-repos.ts';
import { fileStatePort, stepEnd as runEnd, stepReconcile as runReconcile, type StatePort } from './fanout-relaunch.ts';
import { cascadeEvents } from './fanout-cascade-events.ts';
import { decideDelivery, decideUpstreams, type DeliverCheck, type UpstreamFacts } from './fanout-deliver.ts';
import { cutKinds } from './fanout-ci-cut.ts';
import { STATE_VERSION, blockingMinors, applyTicketPatch, type FanoutState, FanoutStateError, newState, parkTicket, parkedTickets, pausedOf, planMissing, recordChoice, CHOICES_MAX, SeatRefusal, unmergedUpstreams, upstreamBlocker, type CiRecord } from './fanout-state.ts';
import { countsThrough, recordedVerdictOf, rereadOpen, reviewOn } from './fanout-record.ts';
import { interdiffOf, stepCarry } from './fanout-loop-carry.ts';

export const LOOP_STEPS = ['reconcile', 'plan', 'start', 'mail', 'nominations', 'open', 'review', 'approvals', 'connect', 'ci', 'corrections', 'deliver', 'end'] as const;
export type LoopStep = (typeof LOOP_STEPS)[number];

/** Decision 5 (#645): the constant answer to EVERY question — no ask parks a ticket. An irreversible need is a script in the PR that is never run, recorded as a choice whose `--taken` starts `irreversible:`. */
export const FIXED_ANSWER = 'Take the reversible option unless the spec imposes the action; an irreversible need is code or a script in your PR that you never run. Record it with `orchestra fanout choice <your ticket> --question "<the question>" --taken "<the option>"` (for an irreversible need: `--taken "irreversible: <what, run by hand>"`), continue. Do not wait for anyone.';
/** An agent's ask is cut to this many chars before it is listed under `choices` (the state refuses longer). */
export const ASK_MAX = 2000;

export interface LoopOptions {
  /** The plan to apply when the state holds none (#604's file, or the dummy scenario's). null = the state must already hold a complete plan. */
  plan: Plan | null;
  tickets: string[] | null;
  target: string;
  repo: string | null;
  /** A run over several repositories: the run's table (target and checkout of each). `repo` / `target` are then unused. */
  repos?: RunRepos;
  startCheck: boolean;
  /** #723 — `--no-tree-check`: the plan is checked WITHOUT a base tree, on purpose (said in the log and the journal). A plan file (`--plan`) has no tree: it needs this flag. */
  noTreeCheck?: boolean;
  minorPolicy: 'legacy' | 'refuse' | 'spec' | 'demonstrated';
  /** #749 — `--criteria-tests`: the run starts with the `criteriaTests` switch ON (a test per acceptance criterion, run by the reviewer). Absent / false = the run's switches are exactly what they were. Read only when the loop creates the run's state. */
  criteriaTests?: boolean;
  /** #774 rule 5 — `--prompt-orders` (default OFF): the live fleet tries the host's prompt path (#747's op `order`) before the bus. OFF = every order is a bus message the member acks, and the loop reads the receipt. */
  promptOrders?: boolean;
  pollMs: number;
  /** #823 — the nap between passes looks for new mail every this many ms (default 1000) and lets a burst land for at most `napBurstMs` (default 3000) before the ONE pass that reads it */
  napCheckMs?: number;
  napBurstMs?: number;
  /** No progress for this long ⇒ every unfinished ticket is parked (cause `situation`) and the run ends: the loop never waits for a person (decision 11). */
  stallMs: number;
  maxPasses: number;
  /** check names that must exist on a head before it can merge (decideDelivery's `requiredChecks`); absent = none declared */
  requiredChecks?: string[];
  /** how long an Admission hold may stay unreleased before it stops counting as a wait (default 12 h) */
  holdMs?: number;
  /** how many times a dead reviewer / implementer is replaced per (ticket, head) before the ticket is parked (default 2): a replacement is progress, so an agent that dies every time must not feed the stall clock for ever */
  maxReplacements?: number;
  /** #607 — the start check (`--start-check`): checks still pending after this long refuse the start (default 30 min) / no check at all after this long = a missing check (default 2 min) */
  startCheckTimeoutMs?: number;
  startCheckMissingMs?: number;
  /** #607 — a re-run's red whose job id did not change and carries no id: wait this long before trusting it (default 0) / a re-run still showing the old run after this long is given up (default 10 min) */
  rerunSettleMs?: number;
  rerunExpireMs?: number;
  /** #628 — a delivery refusal order (SYNC …) to an implementer: how long its head may stay unchanged before the next order (default 15 min); 2 orders with no new head replace the implementer */
  orderWaitMs?: number;
  /** idle-rule — the idle rule (default on; `false` = off, for the tests that pin the stall bound): an agent whose session is idle, that owes an action and has nothing queued for it is woken again with the same brief at the next pass, then replaced at the one after */
  idleRule?: boolean;
  /** #701 — every this many passes the log carries one state line per active ticket (default 10; 0 = none) */
  stateEvery?: number;
  /** #751 / #771 — the base deadline of the ladder (default 20 min; 0 = off): a ticket whose actor has shown no sign of life for a state's deadline (this × the state's weight) climbs the ladder: ask → replace → park (`fanout-loop-ladder.ts`) */
  watchMs?: number;
  /** #771 — one state's deadline in minutes, over the default (`watchMs` × the state's weight): `{ ci: 90 }` (`fanout run --deadline ci=90`) */
  deadlinesMin?: Partial<Record<TurnState, number>>;
  /** #753 rule 2 — a member that waits (upstream / CONNECT / nomination) for this long while holding containers is asked to stop them (default 5 min); once asked it has `containerSettleMs` (default 10 min) before the journal says « still held » */
  containerGraceMs?: number;
  containerSettleMs?: number;
  /** #775 — a head with ZERO Actions runs while its PR is MERGEABLE for this long is `ci-missing` and re-delivered without a new sha (default 10 min; 0 = off; `--ci-missing-min`) */
  ciMissingMs?: number;
  /** #977 — a Boucle DIFFÉRÉE (`--not-before` / `--after-closed`): the vague does not exist until the date has come (UTC ISO) AND every listed issue is closed; the wait is journaled (`deferred`) and kept in `<run>/deferred.json`. Checked every `deferCheckMs` (default 5 min), the date the moment it is reached. */
  notBefore?: string;
  afterClosed?: number[];
  deferCheckMs?: number;
  /** #794 — how long the reviewer waits for the loop's reading of the head's CI (and for a head with no run to be re-delivered) before it runs the tests itself; the review order never waits (#1153) (default 20 min; 0 = no read; `--ci-wait-min`) */
  ciWaitMs?: number;
}
export const DEFAULT_OPTIONS: LoopOptions = { plan: null, tickets: null, target: 'main', repo: null, startCheck: false, minorPolicy: 'demonstrated', pollMs: 60_000, stallMs: 4 * 3_600_000, maxPasses: 100_000 };

export interface LoopDeps {
  home: string;
  run: string;
  caller: string;
  fleet: FleetPort;
  forge: ForgePort;
  git: GitPort;
  /** A run over several repositories: the ports of ONE of them. `forge` / `git` above are then never used by a ticket's step (`portsOf`). */
  repoPorts?: (repo: string) => { forge: ForgePort; git: GitPort };
  now(): string;
  sleep(loopMs: number): Promise<void>;
  log(line: string): void;
  options: LoopOptions;
  /** #625 — asks for the plan of `options.tickets` when no plan is given: resolves once a plan is ACCEPTED (live: the shipped `fanout plan --tickets … --run <id>`), throws a SeatRefusal when the plan step ended without one. Absent = `--plan` is required. */
  planner?: (tickets: string[]) => Promise<void>;
  /** #733 — the plan step re-run for ONE contract (a contract point): resolves once the plan step has answered (live: the shipped `fanout contract-plan --point <n>`, which leaves the checked answer on the point; a dummy hands the raw answer back). Absent = a contract point is escalated (the consumer parks). */
  contractPlanner?: (req: ContractPlanRequest) => Promise<unknown>;
  /** #775 — the forge's own status (githubstatus), read by the HOST: `down` = a declared Actions outage, journaled as an EXTERNAL pause (no clock runs, no agent counted). Absent / a throw = unknown, never an outage. */
  githubStatus?: () => Promise<ForgeStatus>;
  /** #823 — new mail for the run / a member's journal record ends the `pollMs` sleep at once (`fanout-loop-pass.ts`). Absent = the sleep is exactly `pollMs`. */
  signal?: LoopSignal;
  /** #823 — counts + times the `gh` / `git` processes of a pass (the exec seam, `fanout-loop-meter.ts`): the pass's end line and its `pass` event carry them. Absent = `gh/git not metered`. */
  calls?: CallMeter;
  /** #823 — each pass's clock, after it ran (the log line `pass N took …` is built from the same numbers; a test or a rig reads them here) */
  onPass?: (p: { pass: number; ms: number; steps: Array<{ step: string; ms: number }> }) => void;
}
export interface LoopResult { exit: 0 | 1 | 2 | 3 | 4; report: Report; passes: number; reason?: string }

export class LoopRefusal extends SeatRefusal {}
/** A process death (a test's seam): never swallowed by `ctx.guard`. */
export { LoopKilled };

export interface Approval { head: string; at: string; round: number }
export interface LoopCtx {
  deps: LoopDeps;
  run: string;
  pass: number;
  /** tickets whose implementer said it nominated (status / worker_done mail read THIS pass) */
  signals: Set<string>;
  /** ticket → the recorded approval on its CURRENT head (0 BLOCKING, 0 MAJOR open) */
  approved: Map<string, Approval>;
  progress: string[];
  finished: boolean;
  /** Every prose line goes with its TYPED EVENT in the same call (fanout-loop-events.ts): `DUP` only where another call of the same pass journals the same decision (listed by the enumeration test). */
  /** log a line once per distinct text, again when it repeats on a later pass — at most once per `NOTE_REPEAT_PASSES` (a log filter, not state: a restart merely logs it again); its event goes out with the line, never more often */
  note(line: string, ev: EventOrDup): void;
  /** log a line ONCE per distinct text (#712: one line per review; a restart merely logs it again) */
  once(line: string, ev: EventOrDup): void;
  /** a line logged exactly as given (no pass prefix, no dedupe) with its event */
  say(line: string, ev: EventOrDup): void;
  /** an event that has no prose line of its own */
  event(ev: EventInput): void;
  /** the step being run (journal field) */
  step: string;
  /** work is under way that the loop cannot see as a state change (a held start, a CI running, a reviewer reading): it counts as progress for the stall clock */
  busy: boolean;
  /** a BOUNDED wait: true (and the stall clock is fed) while `key` has been waited on for less than `boundMs`; false once it ran out — then the ticket is stalled for real. */
  waitOn(key: string, boundMs: number): boolean;
  /** run one ticket's (or one message's) share of a step: a thrown PORT error is logged and retried next pass — it never ends the run (a refusal or a kill does) */
  guard(label: string, fn: () => Promise<void>): Promise<boolean>;
  st(): LoopState;
  update(fn: (s: LoopState) => FanoutState | LoopState): LoopState;
  did(msg: string, ev: EventOrDup): void;
  /** #701 — end of a pass whose steps all ran: say (log only) the waits that were not waited on this pass */
  closeWaits(): void;
}

/** A note that repeats is printed again after this many passes (a stuck ticket must stay visible). */
export const NOTE_REPEAT_PASSES = 10;
const loopSameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
const loopMs = (iso: string): number => Date.parse(iso);
/** #701 — a body in the log: one line, cut. */
export const MAIL_LOG_MAX = 240;
const loopClip = (t: string, n: number): string => { const x = t.replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
export const DEFAULT_STATE_EVERY = 10;

export const ticketMerged = (s: LoopState, id: string): boolean => s.tickets[id]?.status === 'merged';
export const ticketParked = (s: LoopState, id: string): boolean => s.tickets[id]?.status === 'parked'; // #603: parked is a STATUS (startRun skips it)
/** Every port the run reads through: its own, or one pair per repository. */
const allPorts = (deps: LoopDeps): Array<{ forge: ForgePort; git: GitPort }> => {
  const s = deps.repoPorts ? readLoopState(deps.home, deps.run) : null;
  return s?.repos ? Object.keys(s.repos).map((r) => deps.repoPorts!(r)) : [{ forge: deps.forge, git: deps.git }];
};
/** Plan tickets still to deliver: not merged, not dropped, not parked. */
export const activeTickets = (s: LoopState): string[] => (s.plan?.tickets ?? []).filter((id) => { const t = s.tickets[id]; return !!t && t.status !== 'merged' && t.status !== 'dropped' && t.status !== 'parked'; });
const implementerTicket = (s: LoopState, ws: string): string | null => Object.entries(s.tickets).find(([, t]) => t.implementer === ws)?.[0] ?? null;

/** #744 — the heads of `id`'s upstreams as they are NOW (the loop's state, its merge records and git): carried by every CONNECT / SYNC / rebase order, so the author works on what the upstreams ARE, not on the head an earlier message named. `list` = `<upstream>@<head12>` for the journal. */
export async function upstreamHeadsOf(ctx: LoopCtx, s: LoopState, id: string): Promise<{ text: string; list: string[] }> {
  const t = s.tickets[id];
  const lines: string[] = [];
  const list: string[] = [];
  const git = portsOf(ctx.deps, s, id).git; // an upstream is in its dependent's repository
  for (const up of t?.dependsOn ?? []) {
    const u = s.tickets[up];
    if (!u) continue;
    const merged = u.status === 'merged';
    let tip: string | null = null;
    try { tip = u.branch ? await git.head(u.branch) : null; } catch { tip = null; } // git's word first; an unreadable ref falls back to what the loop recorded
    const cur = merged ? u.mergedHead ?? u.head ?? tip : tip ?? u.head;
    if (!cur) continue;
    const built = t.builtOn[up];
    lines.push(`${up}: ${merged ? 'MERGED' : u.status} at ${cur.slice(0, 12)}${merged ? '' : u.branch ? ` (branch ${u.branch})` : ''}${built ? ` — you built on ${built.slice(0, 12)}${loopSameSha(built, cur) ? ' (same)' : ' (it moved)'}` : ' — you are not connected to it yet'}`);
    list.push(`${up}@${cur.slice(0, 12)}`);
  }
  return { text: lines.length ? `Upstream heads NOW (the loop's state and git — use these, not an older message):\n${lines.map((l) => `  ${l}`).join('\n')}` : '', list };
}

export function renderConnectAsk(i: { ticket: string; upstream: string; branch: string | null; head: string; /** #675 — `renderRunChoices(state)`: '' / absent = none (the message is byte-identical) */ choices?: string; /** #744 — `upstreamHeadsOf`: the heads of the ticket's upstreams NOW; '' / absent = none (byte-identical) */ heads?: string }): string {
  return [
    `CONNECT ${i.upstream} ${i.head}`,
    `${i.ticket}: your upstream ${i.upstream}${i.branch ? ` (branch ${i.branch})` : ''} was approved at ${i.head}. Connect once: merge it into your branch with a MERGE COMMIT (git merge --no-ff ${i.head} — never rebase, never squash),`,
    `rebuild on its real names, push, then run \`orchestra fanout status ${i.ticket} connected "<new head sha>"\`. Keep going on your own ticket meanwhile; do not wait for anything else.`,
    ...(i.heads ? [i.heads] : []),
    ...(i.choices ? ['', '## Choices of the run', i.choices] : []),
  ].join('\n');
}

/** The state port of reconcile / end, which journals the dependents a park moved (`cascadeEvents`); the releases stay reconcile's own `unpark` events. */
function journaledPort(ctx: LoopCtx): StatePort {
  const port = fileStatePort(ctx.deps.home, ctx.deps.run);
  return {
    read: () => port.read(),
    update: (mutate) => {
      let before: FanoutState | null = null;
      const after = port.update((cur) => { before = cur; return mutate(cur); });
      for (const ev of cascadeEvents(before, after, { releases: false })) ctx.event(ev);
      return after;
    },
  };
}

// ── steps ────────────────────────────────────────────────────────────────────────────────────────────────────
/** #608 — git and the forge overrule the state at each start: a merge made by hand is adopted, a closed PR parks its ticket, a parked ticket whose blocker merged is released. Nothing before the state exists (the plan step creates it). */
export async function stepReconcile(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  if (readLoopState(deps.home, deps.run)) await adoptBranchTwins(ctx); // #683: before the reality read, so the twin's head and PR are what reconcile sees
  if (!readLoopState(deps.home, deps.run)) return;
  // `readReality` turns a failed read into "unknown" (never "gone"); a process death (LoopKilled, the tests' seam) must still end the pass
  let killed: LoopKilled | null = null;
  const trap = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => { try { return await f(...a); } catch (e) { if (e instanceof LoopKilled) killed = e; throw e; } };
  const gitOf = (git: GitPort) => ({ head: trap((b: string) => git.head(b)), tree: trap((x: string) => git.tree(x)), isMerged: trap((b: string, base: string) => git.isMerged(b, base)) });
  const o = await runReconcile({ now: deps.now, log: (l, ev) => ctx.note(l, ev), git: gitOf(deps.git), forge: { prState: trap((n) => reopenClosed(ctx, n)) }, state: journaledPort(ctx), park: parkTicket, ...(deps.repoPorts ? { portsFor: (id: string) => ({ git: gitOf(portsOf(deps, ctx.st(), id).git), forge: { prState: trap((n: number) => reopenClosed(ctx, n, id)) } }) } : {}) });
  if (killed) throw killed;
  for (const id of o.adopted) ctx.did(`adopted ${id}: merged outside the loop`, DUP); // journaled by runReconcile (adopt)
  for (const id of o.released) ctx.did(`released ${id}: its parked upstream was merged`, DUP); // journaled by runReconcile (unpark)
  for (const p of o.parked) ctx.did(`parked ${p.ticket} [${p.cause}]: ${p.reason}`, DUP); // journaled by runReconcile (park)
}
/** #715 — a ticket's PR found CLOSED without a merge is reopened in the same pass (once per PR: a second close is a person's decision) — reconcile then reads it OPEN. Refused / already tried / no `reopen` on the port ⇒ read as closed: reconcile parks the ticket with the reason. */
async function reopenClosed(ctx: LoopCtx, n: number, ticket?: string): Promise<{ state: 'open' | 'merged' | 'closed'; head: string }> {
  const { deps } = ctx;
  const forge = ticket ? portsOf(deps, ctx.st(), ticket).forge : deps.forge;
  const p = await forge.prState(n);
  const id = p.state === 'closed' && forge.reopen ? activeTickets(ctx.st()).find((x) => ctx.st().tickets[x].pr === n && (!ticket || x === ticket)) : undefined;
  const key = id ? reopenKey(ctx.st(), id, n) : `reopen:${n}`;
  if (!id || (ctx.st().loop.replaced[key] ?? 0) >= 1) return p;
  ctx.update((x) => ({ ...x, loop: { ...x.loop, replaced: { ...x.loop.replaced, [key]: 1 } } })); // counted BEFORE the call: a refused reopen is not retried every pass
  try { await forge.reopen!(n); } catch (e) { ctx.note(`${id}: PR #${n} was closed without merging — reopen refused (${e instanceof Error ? e.message : String(e)}); parked for a person`, { kind: 'reopen', ticket: id, reason: 'refused', pr: n, actor: 'a person', error: e instanceof Error ? e.message : String(e) }); return p; }
  const q = await forge.prState(n);
  if (q.state === 'open') ctx.did(`${id}: PR #${n} was closed without merging — reopened (its branch is still there)`, { kind: 'reopen', ticket: id, reason: 'reopened', pr: n });
  return q;
}
/** #683 — a started ticket whose tracked branch is not on the remote but whose separator twin is (`impl/X` pushed for `impl-X`): the ticket follows the twin (head, PR as if tracked), said in the log. Unreadable remote ⇒ nothing adopted. */
export async function adoptBranchTwins(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const id of activeTickets(ctx.st())) {
    const t = ctx.st().tickets[id];
    if (!t?.branch || t.status === 'todo') continue;
    const git = portsOf(deps, ctx.st(), id).git;
    if (!git.twin) continue;
    if (await git.head(t.branch)) continue;
    const tw = await git.twin(t.branch);
    if (!tw || tw === t.branch) continue;
    ctx.update((x) => withLoop(applyTicketPatch(x, id, { branch: tw }, deps.now()), x.loop));
    ctx.did(`adopted ${tw} as the branch of ${id}: ${t.branch} is not on the remote, ${tw} is (same name apart from its separators)`, { kind: 'adopt', ticket: id, reason: 'branch-twin', branch: tw, was: t.branch });
  }
}
/** #607 — what a CI step reads from the loop: the deps, the state (read now) and the atomic write (the loop's own side file rides along untouched). */
const ciCtxOf = (ctx: LoopCtx): Parameters<typeof runCi>[0] => ({
  deps: { run: ctx.deps.run, now: ctx.deps.now, sleep: ctx.deps.sleep, log: (l, ev) => ctx.note(l, ev), fleet: ctx.deps.fleet, forge: ctx.deps.forge, git: ctx.deps.git, ...(ctx.deps.repoPorts ? { repoPorts: ctx.deps.repoPorts } : {}), options: ctx.deps.options },
  state: ctx.st(),
  update: (m) => ctx.update((x) => m(x)),
});
/** #607 (decision 9) — the optional start check: an empty PR into the target, its checks awaited, closed. A red or missing check refuses the start (`[run-start-check-<red|missing|timeout|unsupported|identity>]`, exit 2): nothing was launched. */
export async function stepStartCheck(ctx: LoopCtx): Promise<void> {
  const s = ctx.st();
  // several repositories: one empty pull request per repository, into ITS target
  for (const { repo, target } of s.repos ? runReposOf(s) : [{ repo: null, target: s.target }]) {
    const base = ciCtxOf(ctx);
    const where = s.repos ? ` of ${repo}` : '';
    const r = await runStartCheck(s.repos && repo ? { ...base, state: { ...base.state, target }, deps: { ...base.deps, ...ctx.deps.repoPorts!(repo) } } : base);
    if (!r.ok) throw new LoopRefusal(`run-${r.code}`, `${r.detail}${where}`);
    if (r.ok && r.flaky?.length) { // #654: red, then green on the one re-run — listed for the report
      const names = r.flaky.map((n) => (s.repos ? `${repo}:${n}` : n));
      ctx.update((x) => ({ ...x, startFlaky: [...new Set([...(x.startFlaky ?? []), ...names])], updatedAt: ctx.deps.now() }));
      for (const n of names) ctx.did(`flaky: start-check/${n}`, { kind: 'flaky', reason: 'start-check-green-on-rerun', check: n });
    }
    if (!r.skipped) ctx.did(`start check${where} passed (an empty pull request, its checks green, closed)`, { kind: 'start-check', reason: 'passed' });
  }
}
/** #607 (decision 8) — red CI: one re-run of the red jobs, then the author gets the check name and the log extract, the same failure after its fix parks the ticket; the same check red on several PRs pauses the run (the loop stops after this step). */
export async function stepCi(ctx: LoopCtx): Promise<void> {
  const r = await runCi(ciCtxOf(ctx));
  for (const id of r.reran) ctx.did(`re-ran the red CI jobs of ${id}`, DUP); // journaled by stepCi (ci-rerun)
  for (const id of r.told) ctx.did(`told the author of ${id} which check is red`, DUP); // journaled by stepCi (order ci)
  for (const id of r.parked) ctx.did(`parked ${id}: the same CI failure after its fix`, DUP); // journaled by stepCi (park)
  for (const f of r.flaky) ctx.did(`flaky: ${f}`, DUP); // journaled by stepCi (flaky)
  const pause = pausedOf(ctx.st());
  if (pause && r.paused) ctx.did(`PAUSED: ${pause.reason}`, DUP); // journaled by stepCi (pause)
  if (!r.paused) await stepCiMissing(ctx); // #775: a head whose CI never dispatched is re-delivered (a red one is stepCi's)
}
/** #655 — an automatic pause: the loop stays alive, re-runs the red checks with backoff and lifts the pause on the first green (a pause set by hand is untouched). */
export async function stepPauseWatch(ctx: LoopCtx): Promise<void> {
  const r = await runPauseWatch(ciCtxOf(ctx));
  for (const n of r.reran) ctx.did(`pause: re-ran the red checks of #${n}`, DUP); // journaled by stepPauseWatch (ci-rerun)
  if (r.lifted) ctx.did(`pause lifted by itself after ${Math.round(r.waitedMs / 60_000)} min: the red check is green again`, DUP); // journaled by stepPauseWatch (lift)
}
/** #606 — findings in ONE batch to the same author, the same reviewer reads the fix, the same situation (open findings + tree) twice parks the ticket. */
export async function stepCorrections(ctx: LoopCtx): Promise<void> {
  const out = await runCorrections({ deps: { ...ctx.deps, log: (l, ev) => ctx.say(l, ev) }, guard: ctx.guard });
  for (const o of out) {
    if (o.action === 'sent') ctx.did(`${o.ticket}: round ${o.round} sent to ${o.to} (${o.findings.join(', ')})`, DUP); // journaled by sendBatch (order corrections)
    else if (o.action === 'parked') ctx.did(`parked ${o.ticket}: ${o.why} (${o.findings.join(', ')})`, DUP); // journaled by runCorrections (park)
    else if (o.action === 'reviewer-woken') ctx.note(`${o.ticket}: reviewer ${o.reviewer} reads ${o.head.slice(0, 12)}`, DUP); // journaled by stepReview (review-brief), which runs first and is the one that really briefs the head — this call is the host's no-op on a head already briefed; NOT progress: the host op is a no-op on a head the reviewer already holds, so a silent reviewer would feed the stall clock every pass for ever
    else if (o.action === 'contract-point') ctx.did(`${o.ticket}: contract ${o.contract} held on the same tree twice — contract point ${o.point} opened (${o.findings.join(', ')})`, DUP); // journaled by runCorrections (contract-point)
    else if (o.action === 'blocked') ctx.note(`${o.ticket}: corrections blocked — ${o.why}`, DUP); // journaled by sendBatch (skip / error)
  }
  await stepRereads(ctx); // #751: « fixed » on an unchanged head = a new review round of the same head
  await runOpenPoints(ctx); // #676: the open points of the tickets: an order to the `about` implementer, a follow-up ticket when it is merged, the fixed rule when nobody addresses it
}

/** The state exists with its switches, the plan is declared and complete. */
export async function stepPlan(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  const o = deps.options;
  let s = readLoopState(deps.home, deps.run);
  if (!s) {
    s = updateLoopState(deps.home, deps.run, (cur) => cur ?? withLoop(newState(deps.run, { target: o.target, repo: o.repo, ...(o.repos ? { repos: o.repos } : {}), switches: { seatRecords: 'on', minorPolicy: o.minorPolicy, verifier: 'off', ...(o.criteriaTests ? { criteriaTests: 'on' as const } : {}) }, now: deps.now() })));
    ctx.did('state initialised (seatRecords=on)', { kind: 'plan', reason: 'state-initialised' });
  }
  if (s.plan && planMissing(s).length === 0) return;
  if (!o.plan && o.tickets?.length && deps.planner) { // #625: no plan file, tickets named: the plan agent is spawned (by the shipped `fanout plan`) and awaited
    ctx.did(`asking for a plan of ${o.tickets.join(', ')} (the plan agent is spawned)`, { kind: 'plan', reason: 'asked-plan-agent', tickets: o.tickets });
    await deps.planner(o.tickets);
    s = ctx.st();
    if (s.plan && planMissing(s).length === 0) { ctx.did(`plan accepted: ${s.plan.tickets.join(', ')}`, { kind: 'plan', reason: 'accepted', tickets: s.plan.tickets }); return; }
    throw new LoopRefusal('run-plan-incomplete', `the plan agent's plan is incomplete: ${planMissing(s).join('; ')}`);
  }
  if (!o.plan) throw new LoopRefusal('run-plan-needed', `run ${deps.run} has no complete plan${s.plan ? `: ${planMissing(s).join('; ')}` : ''} — pass --plan <plan.json> (#604's file) or --tickets a,b,c (the plan agent is spawned)`);
  const plan = o.plan;
  updateLoopState(deps.home, deps.run, (cur) => ({ ...withLoop(applyPlan(cur!, plan, deps.now()), cur!.loop) }));
  ctx.did(`plan applied: ${plan.tickets.map((t) => t.id).join(', ')}${o.noTreeCheck ? ' — tree checks NOT run (--no-tree-check): its paths were not checked against a base tree' : ''}`, { kind: 'plan', reason: 'applied', tickets: plan.tickets.map((t) => t.id), ...(o.noTreeCheck ? { treeCheck: 'off' } : {}) });
  const after = ctx.st();
  if (planMissing(after).length) throw new LoopRefusal('run-plan-incomplete', `the plan is incomplete: ${planMissing(after).join('; ')}`);
}

/** Decision 3: every implementer starts at once, on the frozen names. A start held by Admission is a wait, never a fault. A dead implementer is replaced at most `maxReplacements` times per (ticket, head), then the ticket is parked. */
export async function stepStart(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  await stepCiReportProbe(ctx); // #929: once per run — does the target's CI publish a JUnit report the loop can read?
  const s = ctx.st();
  const holdMs = deps.options.holdMs ?? 12 * 3_600_000;
  const cap = deps.options.maxReplacements ?? 2;
  // a hold EPISODE is over once the ticket shows a head other than the one it had when it was held: its entry and its age go
  const heldNow = activeTickets(s).filter((id) => id in s.loop.held && (s.tickets[id].head ?? '') === s.loop.held[id]);
  for (const id of heldNow) ctx.waitOn(`held:${id}`, holdMs); // reported earlier, not released yet: a wait, not a stall — for `holdMs`
  const over = Object.keys(s.loop.held).filter((id) => !heldNow.includes(id));
  for (const id of over) ctx.event({ kind: 'release-hold', ticket: id, reason: 'hold-episode-over', ...(s.tickets[id]?.head ? { head: head12(s.tickets[id].head) } : {}) });
  if (over.length) ctx.update((x) => ({ ...x, loop: { ...x.loop, held: Object.fromEntries(Object.entries(x.loop.held).filter(([id]) => !over.includes(id))), busySince: Object.fromEntries(Object.entries(x.loop.busySince).filter(([k]) => !over.some((id) => k === `held:${id}`))) } }));
  let need = activeTickets(s).filter((id) => { const t = s.tickets[id]; return (t.status === 'todo' || t.status === 'started') && (!t.implementer || !deps.fleet.live(t.implementer)); });
  for (const id of need) { // an implementer that is recorded but gone is a DEATH: replaced up to the cap
    const t = s.tickets[id];
    if (!t.implementer || s.loop.orders[id]?.replacing) continue; // #628: released on purpose — not a death, never charged to the cap
    const n = s.loop.replaced[`impl:${id}:${t.head ?? ''}`] ?? 0;
    if (n >= cap) {
      const reason = `implementer died ${n} times (replaced ${n}×, last at ${t.head ? t.head.slice(0, 12) : 'no head'})`;
      ctx.update((x) => (ticketParked(x, id) ? x : parkTicket(x, id, { cause: 'situation', reason }, deps.now())));
      ctx.did(`parked ${id}: ${reason}`, { kind: 'park', ticket: id, reason: 'implementer-died-too-often', cause: 'situation', actor: 'a person', deaths: n, ...(t.head ? { head: head12(t.head) } : {}) });
    }
  }
  const s2 = ctx.st();
  need = need.filter((id) => !ticketParked(s2, id));
  if (!need.length) return;
  if (deps.options.startCheck && !Object.values(s.tickets).some((t) => t.start)) await stepStartCheck(ctx);
  const r = await deps.fleet.start();
  const refused = Object.fromEntries(r.failed.map((x) => [x.ticket, x.error])); // #1179
  if (r.failed.length || s.loop.startRefused) ctx.update((y) => ({ ...y, loop: { ...y.loop, startRefused: r.failed.length ? refused : undefined } }));
  for (const x of r.started) ctx.did(`started ${x.ticket} (${x.ws})`, { kind: 'start', ticket: x.ticket, actor: x.ws, reason: 'first-start' });
  for (const x of r.respawned) {
    if (s.loop.orders[x.ticket]?.replacing) { ctx.update((y) => ({ ...y, loop: { ...y.loop, orders: { ...y.loop.orders, [x.ticket]: { ...y.loop.orders[x.ticket], replacing: undefined, n: 0 } } } })); ctx.did(`replaced the implementer of ${x.ticket} (${x.ws}) on its branch`, { kind: 'start', ticket: x.ticket, actor: x.ws, reason: 'respawn-after-release' }); continue; }
    const key = `impl:${x.ticket}:${s.tickets[x.ticket]?.head ?? ''}`;
    ctx.update((y) => ({ ...y, loop: { ...y.loop, replaced: { ...y.loop.replaced, [key]: (y.loop.replaced[key] ?? 0) + 1 } } }));
    ctx.did(`restarted ${x.ticket} (${x.ws})`, { kind: 'replace', role: 'implementer', ticket: x.ticket, actor: x.ws, reason: 'died', n: (s.loop.replaced[key] ?? 0) + 1, ...(s.tickets[x.ticket]?.head ? { head: head12(s.tickets[x.ticket].head) } : {}) });
  }
  if (r.waiting.length) {
    const fresh = r.waiting; // `startRun` reports a held start exactly once, in the call that spawned it: each report is a NEW hold episode and starts its own clock
    ctx.update((y) => ({ ...y, loop: { ...y.loop, held: { ...y.loop.held, ...Object.fromEntries(r.waiting.map((x) => [x.ticket, y.tickets[x.ticket]?.head ?? ''])) }, busySince: Object.fromEntries(Object.entries(y.loop.busySince).filter(([k]) => !fresh.some((x) => k === `held:${x.ticket}`))) } }));
  }
  for (const x of r.waiting) { ctx.waitOn(`held:${x.ticket}`, holdMs); ctx.note(`waiting: ${x.ticket} — ${x.why}`, DUP); ctx.event({ kind: 'hold', ticket: x.ticket, reason: 'admission', why: x.why }); } // each report is a NEW hold episode: its event does not follow the line's dedupe // an Admission hold is a wait, not a fault, and not a stall
  for (const x of r.failed) ctx.note(`could not start ${x.ticket}: ${x.error} (tried again next pass)`, { kind: 'error', ticket: x.ticket, reason: 'start-failed', error: x.error });
}

/** An agent's text goes into `choices` / a park reason: control characters would be refused by the state ([choice-bad]) and the message would be retried for ever. */
const loopClean = (t: string): string => t.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim() || '(empty)';
/** `recordChoice`, except past the state's cap (`CHOICES_MAX`): the choice is NOT listed (said in the log) — the answer still goes out; a refused listing would poison every restart. */
function listChoice(x: FanoutState, e: Parameters<typeof recordChoice>[1], now: string, note: LoopCtx['note']): FanoutState {
  if ((x.choices?.length ?? 0) >= CHOICES_MAX) { note(`choices are full (${CHOICES_MAX}): "${e.question.slice(0, 60)}" is not listed (it stays in the agent's PR body)`, { kind: 'skip', ticket: e.ticket, reason: 'choices-full', max: CHOICES_MAX }); return x; }
  return recordChoice(x, e, now);
}

/** The loop is the ONLY reader of the run's mail (one `fleet.mail()` per pass). The mail is acked only AFTER its batch is processed, and each message is handled idempotently (`loop.handled`): a kill mid-batch loses nothing — the
 *  question's choice is written BEFORE its answer is sent (`listed` → send → `done`), so a restart answers it once more (harmless: a constant) and lists it once. */
export async function stepMail(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  const mails = [...(await deps.fleet.mail())].sort((a, b) => a.seq - b.seq);
  const failed: number[] = [];
  const markDone = (seq: number): void => { ctx.update((x) => ({ ...x, loop: { ...x.loop, handled: { ...x.loop.handled, [seq]: 'done' as const } } })); };
  for (const m of mails) {
    const ok = await ctx.guard(`mail #${m.seq}`, async () => {
      const s = ctx.st();
      const h = s.loop.handled[m.seq];
      if (h === 'done') return;
      const ticket = m.ticket ?? implementerTicket(s, m.sender);
      if (ticket && s.tickets[ticket]) noteLife(ctx, ticket, `mail:${m.seq}`); // #771: a message from its agent is a sign of life: the ticket's deadline runs from it
      if (m.kind === 'status' || m.kind === 'worker_done') ctx.note(`mail #${m.seq} ${m.kind} from ${m.sender}${ticket ? ` (${ticket})` : ''}: ${loopClip(m.body, MAIL_LOG_MAX)}`, { kind: 'mail', reason: m.kind, seq: m.seq, from: m.sender, ...(ticket ? { ticket } : {}) }); // #701: an agent's own words, truncated — log only, nothing is forwarded
      if (m.kind === 'ask') {
        const first = loopClean(m.body.split('\n')[0]).slice(0, ASK_MAX); // `recordChoice` refuses longer text ([choice-bad]); the full text stays in the agent's PR body
        if (!h) {
          let listed = false;
          ctx.update((x) => { const y = listChoice(x, { ticket: ticket ?? m.sender, question: first, rule: 'reversible-default', answer: FIXED_ANSWER }, deps.now(), ctx.note); listed = (y.choices?.length ?? 0) > (x.choices?.length ?? 0); return { ...y, loop: { ...x.loop, handled: { ...x.loop.handled, [m.seq]: 'listed' as const } } }; });
          if (listed) ctx.event({ kind: 'choice', ticket: ticket ?? m.sender, rule: 'reversible-default', reason: 'listed-from-ask', seq: m.seq });
        }
        await deps.fleet.send(m.sender, FIXED_ANSWER, 'answer');
        markDone(m.seq);
        ctx.did(`answered ${ticket ?? m.sender}'s question with the fixed answer`, { kind: 'answer', ticket: ticket ?? m.sender, rule: 'reversible-default', reason: 'fixed-answer', actor: m.sender, seq: m.seq });
      } else if ((m.kind === 'status' || m.kind === 'worker_done') && ticket && s.tickets[ticket]?.implementer === m.sender) {
        const sig = isHeadSignal(s, ticket, m); // #1004: with no head yet only a mail that NAMES a nomination makes one readable — a status / memory warning is a sign of life (noted above) and nothing more
        if (sig) ctx.signals.add(ticket);
        const fixed = m.kind === 'status' && isFixedStatus(m.body); // #751: « fixed » — read by `stepRereads` (a new head consumes it; an unchanged one is a re-read of the same head)
        ctx.update((x) => ({ ...x, loop: { ...x.loop, ...(sig ? { signalled: { ...x.loop.signalled, [ticket]: true as const } } : {}), said: { ...x.loop.said, [ticket]: { at: deps.now(), head: x.tickets[ticket]?.head ?? '', body: loopClip(m.body, 600) } }, ...(fixed ? { fixed: { ...x.loop.fixed, [ticket]: { at: deps.now(), head: x.tickets[ticket]?.head ?? '', note: loopClip(m.body.replace(/^(?:[^\s:]+:\s*)?fixed\s*[—-]?\s*/i, ''), 200) } } } : {}), handled: { ...x.loop.handled, [m.seq]: 'done' as const } } })); // durable before the ack: the mail is gone once acked
      } else markDone(m.seq);
    });
    if (!ok) failed.push(m.seq);
  }
  if (!mails.length) return;
  const ackTo = failed.length ? Math.min(...failed) - 1 : mails[mails.length - 1].seq; // never past a message that is not handled yet
  if (ackTo < mails[0].seq) return;
  const acked = await ctx.guard('ack', async () => { await deps.fleet.ack(ackTo); });
  if (acked) ctx.update((x) => ({ ...x, loop: { ...x.loop, handled: Object.fromEntries(Object.entries(x.loop.handled).filter(([k]) => Number(k) > ackTo)) } }));
}

/** A head enters the state only when the implementer SIGNALLED it and git shows it (git is read, the message is not trusted). A dependent is `nominated` only once it is connected to every unmerged upstream (the state's early-gate rule:
 *  `builtOn` = the upstream head it was asked to connect to, contained in its own head) — until then it stays `started` with its head recorded, and its PR waits for the connection. */
export async function stepNominations(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const id of activeTickets(ctx.st())) await ctx.guard(`${id} nominations`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    if (!t.branch) return;
    const { git, forge } = portsOf(deps, s, id);
    const target = targetOfTicket(s, id);
    let head = t.head;
    let read = false; // a signalled ticket whose head git showed: its signal is spent when this iteration ends
    const nom = s.loop.nominated?.[id]; // #724: `fanout nominate` wrote its record: a signal whether or not its ping reached the mail
    const spend = (): void => { if (read) ctx.update((x) => { const { [id]: _g, ...rest } = x.loop.signalled; return { ...x, loop: { ...x.loop, signalled: rest } }; }); };
    if (ctx.signals.has(id) || s.loop.signalled[id] || (nom && (!t.head || !loopSameSha(nom.head, t.head)))) {
      const h = git.remoteHead ? await git.remoteHead(t.branch) : await git.head(t.branch); // #1004: the REMOTE's head (what the forge shows), never an unpushed local one
      if (h) { head = h; read = true; } else if (git.remoteHead && (await git.head(t.branch))) {
        read = true; spend(); // the branch is not on the remote: nothing to nominate, the signal is spent (a pushed head comes with `fanout nominate`, which reads the remote itself)
        ctx.note(`${id}: its branch ${t.branch} is not on the remote — nothing to nominate yet`, { kind: 'skip', ticket: id, reason: 'not-pushed' });
        return;
      }
    }
    if (!head) return;
    const builtOn = { ...t.builtOn };
    const builtOnTree = { ...t.builtOnTree };
    let connected = false;
    for (const [up, asked] of Object.entries(s.loop.asked[id] ?? {})) {
      if (builtOn[up] && loopSameSha(builtOn[up], asked)) continue;
      if (!(await git.isMerged(asked, head))) continue;
      builtOn[up] = asked;
      const tr = await git.tree(asked);
      if (tr) builtOnTree[up] = tr; else delete builtOnTree[up];
      connected = true;
    }
    const headChanged = !t.head || !loopSameSha(head, t.head);
    if (!headChanged && s.loop.emptyHeads?.[id]?.claim) { spend(); return; } // #744: the recorded head is the empty one its reviewer is verifying — never nominated
    if (headChanged && (await headHoldsNothing({ git }, head, target))) { // #744: a head already in the target holds no commit of its own (#1004: nor one that is only the target merged in) — never nominated (no PR can open on it, reconcile must not read it as merged): the implementer is ordered to push work (`stepEmptyHeads`)
      const carries = !!t.followUpOf && t.status === 'started' && openPointsOpen(s).some((p) => p.followUp === id); // a follow-up that carries an open point and pushed nothing is CLAIMING « nothing to change »: its head is recorded (no PR can open on it) and a REVIEWER verifies the claim (`stepReview`)
      ctx.note(`${id}: ${head.slice(0, 12)} is already in ${target} — ${carries ? 'no commit of its own: the claim « nothing to change » goes to a reviewer' : 'nothing to nominate (no commit of its own)'}`, { kind: 'skip', ticket: id, reason: carries ? 'empty-head-claim' : 'empty-head', head: head12(head) });
      if (!s.loop.emptyHeads?.[id] || !loopSameSha(s.loop.emptyHeads[id].head, head)) {
        const tree = carries ? await git.tree(head) : null;
        ctx.update((x) => withLoop(carries ? applyTicketPatch(x, id, { head }, deps.now(), { tree }) : x, { ...x.loop, emptyHeads: { ...x.loop.emptyHeads, [id]: { head, n: 0, at: deps.now(), ...(carries ? { claim: true as const } : {}) } } }));
      }
      spend();
      return;
    }
    // #715: after an `upstream-changed` order the implementer cannot write the state — once the new head HOLDS the merged upstream, the loop records `builtOn` and the order is spent (a new head restarts the count)
    const o715 = s.loop.orders[id];
    let spent715 = false;
    if (o715?.reason === 'upstream-changed' && !o715.replacing && !loopSameSha(o715.head, head)) {
      let stale = false;
      for (const up of t.dependsOn) {
        const u = s.tickets[up];
        if (!u?.pr || u.mergedAccepted || !ticketMerged(s, up) || !builtOn[up]) continue;
        const mh = (await forge.prState(u.pr)).head;
        if (loopSameSha(builtOn[up], mh)) continue;
        if (!(await git.isMerged(mh, head))) { stale = true; continue; }
        builtOn[up] = mh;
        const tr = await git.tree(mh);
        if (tr) builtOnTree[up] = tr; else delete builtOnTree[up];
        connected = true;
      }
      spent715 = !stale;
    }
    // #629: the implementer cannot record `--follows` (role guard: one writer) — the loop does, for every upstream with an interface this ticket is connected to (it sent the CONNECT) or whose merge it builds on
    const followsNew: Record<string, number> = {};
    for (const up of t.dependsOn) { const f = s.tickets[up]?.iface; if (f && t.follows?.[up] === undefined && (builtOn[up] || ticketMerged(s, up))) followsNew[up] = f.version; }
    const followed = Object.keys(followsNew).length > 0;
    // the state's early-gate rule decides: nominated needs, for every unmerged upstream, a candidate (nominated|gated) whose CURRENT content is what `builtOn` says this head was built on
    const view: LoopState = { ...s, tickets: { ...s.tickets, [id]: { ...t, head, builtOn, builtOnTree } } };
    const clear = unmergedUpstreams(s, id).every((u) => upstreamBlocker(view, view.tickets[id], u) === null);
    const want = clear ? (t.status === 'started' || t.status === 'nominated' ? 'nominated' : t.status) : (t.status === 'nominated' || t.status === 'gated' ? 'started' : t.status); // an upstream that moved under a nominated dependent: back to started until it is connected again
    if (!headChanged && !connected && !followed && want === t.status) { spend(); return; }
    const tree = headChanged ? await git.tree(head) : t.tree;
    const patch = (status: string): Record<string, unknown> => ({ head, ...(connected ? { builtOn } : {}), ...(followed ? { follows: { ...t.follows, ...followsNew } } : {}), status });
    const derived = { tree, ...(connected ? { builtOnTree } : {}) };
    let written: string = want; // what the state HOLDS afterwards: the log says this, never what was wanted
    try {
      ctx.update((x) => withLoop(applyTicketPatch(x, id, patch(want), deps.now(), derived), x.loop));
    } catch (e) {
      if (!(e instanceof FanoutStateError)) throw e;
      // the state refuses this nomination (e.g. `--follows` not recorded): the head is kept, the ticket stays as it was, the author is told what to fix — one ticket's omission never ends the run
      ctx.note(`${id}: cannot be ${want} yet — ${e.message}`, { kind: 'skip', ticket: id, reason: 'nomination-refused', want, error: e.message });
      written = t.status === 'nominated' || t.status === 'gated' ? 'started' : t.status;
      ctx.update((x) => withLoop(applyTicketPatch(x, id, { head, ...(connected ? { builtOn } : {}), status: written }, deps.now(), derived), x.loop));
      if ((headChanged || connected) && t.implementer && deps.fleet.live(t.implementer)) { await deps.fleet.send(t.implementer, `orchestra could not nominate ${id}: ${e.message}`, 'status'); ctx.event({ kind: 'order', order: 'nomination-fix', ticket: id, actor: t.implementer, reason: 'nomination-refused', head: head12(head) }); }
    }
    spend();
    if (followed && written === want) ctx.did(`${id}: recorded follows ${Object.entries(followsNew).map(([u, v]) => `${u}=${v}`).join(',')}`, { kind: 'head', ticket: id, reason: 'follows-recorded', head: head12(head), upstream: Object.keys(followsNew).join(',') });
    if (headChanged) ctx.did(`${id} ${written === 'nominated' ? 'nominated' : 'has a head'} at ${head.slice(0, 12)}`, { kind: written === 'nominated' ? 'nominate' : 'head', ticket: id, reason: written === 'nominated' ? 'nominated' : 'new-head', head: head12(head), status: written });
    if (connected) ctx.did(`${id} is connected to ${Object.keys(s.loop.asked[id] ?? {}).filter((u) => builtOn[u]).join(', ')}`, { kind: 'head', ticket: id, reason: 'connected', head: head12(head), upstream: Object.keys(s.loop.asked[id] ?? {}).filter((u) => builtOn[u]).join(',') });
    if (spent715) { ctx.update((x) => { const { [id]: _o, ...orders } = x.loop.orders; return { ...x, loop: { ...x.loop, orders } }; }); ctx.did(`${id}: the new head holds the merged upstream — built-on recorded, the verdict is read again on it`, { kind: 'head', ticket: id, reason: 'upstream-rebase-seen', head: head12(head) }); }
  });
}

/** #724 — an IDLE implementer that pushed a head and never nominated it gets ONE addressed order to nominate now (an agent that waits for a CONNECT believes nomination waits for it). Bounded by the idle rule: woken once, replaced at the next idle reading.
 *  Not for a ticket the connect / correction / delivery rules already own: a PR is open, a CONNECT was asked, or its head is recorded. */
export async function stepNominateOrders(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const id of activeTickets(ctx.st())) await ctx.guard(`${id} nominate-order`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    const ws = t.implementer;
    if (!ws || !t.branch || t.pr || t.status !== 'started' || !deps.fleet.live(ws)) return;
    if (Object.keys(s.loop.asked[id] ?? {}).length || ctx.signals.has(id) || s.loop.signalled[id]) return;
    const { git } = portsOf(deps, s, id);
    const head = git.remoteHead ? await git.remoteHead(t.branch) : await git.head(t.branch); // #1004: « pushed » is the remote's word
    const base = await git.head(targetOfTicket(s, id));
    if (!head || !base || (await headHoldsNothing({ git }, head, targetOfTicket(s, id)))) return; // nothing pushed beyond the target (or only the target merged in)
    if (t.head && loopSameSha(t.head, head)) return; // the loop already holds this head
    if (s.loop.nominated?.[id] && loopSameSha(s.loop.nominated[id].head, head)) return;
    const upstreams = t.dependsOn.filter((u) => !ticketMerged(s, u));
    const key = `nom:${id}:${head}:${ws}`;
    if (!s.loop.idle[key]) { // the ORDER: first reading of this implementer idle with a head it never nominated — one addressed message that names the action (an agent waiting for a CONNECT believes nomination waits for it)
      const idle = idleNow(ctx, ws);
      if (idle === null) return; // running, or something is queued for it: no order yet
      await deps.fleet.wake(ws, renderNominateOrder({ ticket: id, head, upstreams }));
      ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [key]: { wokenAt: deps.now() } } }));
      ctx.did(`${id}: ordered ${ws} to nominate ${head.slice(0, 12)} (idle ${Math.round(idle / 60_000)} min; pushed, nothing nominated)`, { kind: 'order', order: 'nominate', ticket: id, actor: ws, head: head12(head), reason: 'nomination-owed', n: 1, idleMin: Math.round(idle / 60_000) });
      return;
    }
    // ordered once: judged on what the order produced (#731) — no turn: replaced; a turn ended with nothing nominated: ONE explicit re-order, then replaced
    await owedAgent(ctx, { key, ws, ticket: id, role: 'implementer', order: 'nominate', head, what: `a nomination of ${head.slice(0, 12)}`, wake: (p) => deps.fleet.wake(ws, withPreface(p, renderNominateOrder({ ticket: id, head, upstreams }))), replace: async () => { await releaseImplementer(ctx, id, 'idle'); } });
  });
}

/** #1004 — `gh pr create` refused a head for a reason waiting does not cure (an unpushed head, « No commits between »): the refusal is recorded (the ladder reads the turn as the implementer's: ask → replace → park), and ONE order tells the idle implementer to push (owedAgent: re-order, then replace). Never a silent wait. */
async function orderOpenRefused(ctx: LoopCtx, id: string, error: string): Promise<void> {
  const { deps } = ctx;
  const s = ctx.st();
  const t = s.tickets[id];
  const head = t.head!;
  const ws = t.implementer;
  const prev = s.loop.openRefused?.[id];
  if (!prev || !loopSameSha(prev.head, head)) {
    ctx.update((x) => withLoop(x, { ...x.loop, openRefused: { ...x.loop.openRefused, [id]: { head, error: loopClip(error, 240), at: deps.now() } } }));
    ctx.note(`${id}: the forge refuses to open a PR for ${head.slice(0, 12)} — ${loopClip(error, 160)}`, { kind: 'skip', ticket: id, reason: 'pr-create-refused', head: head12(head), error: loopClip(error, 160) });
  }
  if (!ws || !t.branch || !deps.fleet.live(ws)) return; // `start` puts a fresh implementer on the branch; the order follows next pass
  const key = `open:${id}:${head}:${ws}`;
  const wake = (preface?: string): Promise<unknown> => deps.fleet.wake(ws, withPreface(preface, renderOpenRefusedOrder({ ticket: id, branch: t.branch!, head, error: loopClip(error, 240) })));
  if (!s.loop.idle[key]) {
    const idle = idleNow(ctx, ws);
    if (idle === null) return; // running: no order on top of a turn
    await wake();
    ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [key]: { wokenAt: deps.now() } } }));
    ctx.did(`${id}: ordered ${ws} to push — the forge refuses a PR for ${head.slice(0, 12)}`, { kind: 'order', order: 'push', ticket: id, actor: ws, head: head12(head), reason: 'pr-create-refused', n: 1 });
    return;
  }
  await owedAgent(ctx, { key, ws, ticket: id, role: 'implementer', order: 'push', head, what: `a pushed head the forge accepts a PR for (${id})`, wake, replace: async () => { await releaseImplementer(ctx, id, 'idle'); } });
}

/** One PR per ticket (idempotent per branch). */
export async function stepOpen(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const id of activeTickets(ctx.st())) await ctx.guard(`${id} open`, async () => {
    const t = ctx.st().tickets[id];
    if ((t.status !== 'nominated' && t.status !== 'gated') || !t.head || !t.branch || t.pr) return;
    let n: number;
    try { ({ n } = await portsOf(deps, ctx.st(), id).forge.openPr({ branch: t.branch, base: targetOfTicket(ctx.st(), id), title: `${id}${t.spec ? `: ${t.spec}` : ''}`.slice(0, 120) })); } catch (e) {
      if (e instanceof SeatRefusal || e instanceof LoopKilled) throw e; // a process death / a refusal is never a forge answer
      const why = e instanceof Error ? e.message : String(e);
      if (isTransientOpenFailure(why)) throw e; // network / 5xx / rate limit: retried next pass (the guard says so)
      await orderOpenRefused(ctx, id, why); // #1004: GitHub refuses THIS head — waiting never cures it: the implementer owns the push
      return;
    }
    if (ctx.st().loop.openRefused?.[id]) ctx.update((x) => { const { [id]: _r, ...rest } = x.loop.openRefused ?? {}; return withLoop(x, { ...x.loop, openRefused: rest }); });
    ctx.update((x) => withLoop(applyTicketPatch(x, id, { pr: n }, deps.now()), x.loop));
    ctx.did(`opened PR ${prLabel(ctx.st(), id, n)} for ${id}`, { kind: 'pr-open', ticket: id, reason: 'nominated', pr: n, head: head12(t.head) });
  });
}

/** idle-rule — the wake of a silent reviewer: the SAME brief of the current head, headed by what is owed (and by the move, when its last record is on an older head). */
export function renderReviewReminder(t: { reviews?: Array<{ head: string }> }, briefText: string, head: string, late: string[] = []): string {
  const prev = (t.reviews ?? []).at(-1);
  const moved = !!prev && !loopSameSha(prev.head, head);
  const same = [`REMINDER — the loop is still waiting for your RECORDED verdict on ${head}.${moved ? ` The head moved: your last record is on ${prev!.head.slice(0, 12)}; read the new head and record again.` : ' A verdict you wrote but did not record with `orchestra fanout record` does not count: record it now.'}`, 'Your brief for this head, unchanged:', '', briefText].join('\n');
  return late.length ? [same, '', 'Since that brief the loop read the CI of this head: its « still running » wait is over.', ...late].join('\n') : same;
}
/** The ticket's reviewer reads its current head: spawned once, woken on a new head, never twice on the same one. */
export async function stepReview(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  await stepCarry(ctx); // #930: an approved head that moved with its own patch unchanged keeps its approval (no review order); a changed one gets only the interdiff in its brief
  await stepCiPreRead(ctx, activeTickets(ctx.st())); // #794: the head's CI log is read for its reviewer; #1153: the review order never waits for it
  for (const id of activeTickets(ctx.st())) await ctx.guard(`${id} review`, async () => {
    const t = ctx.st().tickets[id];
    if (!t.head || (!t.pr && !emptyClaimPoints(ctx.st(), id).length)) return; // #744: an empty follow-up has no PR — its claim « nothing to change » still gets a reviewer
    if (reviewOn(t, t.head, t.tree)) return; // a verdict on this content is recorded
    const last = t.review?.briefs[t.review.briefs.length - 1];
    const rv = t.review?.reviewer?.id;
    if (last && loopSameSha(last.head, t.head) && (!rv || deps.fleet.live(rv))) { // briefed on this head and the reviewer is alive: it owes its record (bounded); a DEAD reviewer is replaced below
      const head = t.head;
      if (ciAwaited(ctx.st(), id, head)) return; // #1153: it waits for the loop's CI reading to approve (bounded by `ciWaitMs`, counted as progress there): no record is owed yet
      const pre = ctx.st().loop.ciPre?.[id];
      const late = pre?.waited && pre.state !== 'wait' ? provenLinesOf(ctx.st().loop, id, head) : []; // #1153: a reminder never repeats a spent CI wait
      if (rv) { // idle-rule: alive but idle with no record: woken again, then released (the next pass replaces it like a dead one); once released and still there it is no progress
        const v = await owedAgent(ctx, { key: `rev:${rv}:${t.head}`, ws: rv, ticket: id, role: 'reviewer', head, what: `a review record on ${t.head.slice(0, 12)}`, wake: (p) => deps.fleet.wake(rv, withPreface(p, renderReviewReminder(t, last.text, head, late))), replace: async () => { await deps.fleet.replaceReviewer?.(id); } });
        if (v === 'stalled' || v === 'replaced') return;
      }
      ctx.waitOn(`review:${id}:${t.head}`, deps.options.stallMs);
      return;
    }
    const key = `rev:${id}:${t.head}`;
    const died = last && loopSameSha(last.head, t.head) ? ctx.st().loop.replaced[key] ?? 0 : 0; // the briefed reviewer is gone: a replacement, up to the cap
    if (last && loopSameSha(last.head, t.head)) {
      const cap = deps.options.maxReplacements ?? 2;
      if (died >= cap) {
        const reason = `reviewer died ${died} times on ${t.head.slice(0, 12)}`;
        ctx.update((x) => (ticketParked(x, id) ? x : parkTicket(x, id, { cause: 'situation', reason }, deps.now())));
        ctx.did(`parked ${id}: ${reason}`, { kind: 'park', ticket: id, reason: 'reviewer-died-too-often', cause: 'situation', actor: 'a person', deaths: died, head: head12(t.head) });
        return;
      }
    }
    const releasedOnPurpose = !!rv && !!ctx.st().loop.idle[`rev:${rv}:${t.head}`]?.replacedAt; // the idle rule released it: the respawn is that replacement's second half, not a death
    const r = await deps.fleet.spawnReviewer(id, t.head);
    if (last && loopSameSha(last.head, t.head)) ctx.update((x) => ({ ...x, loop: { ...x.loop, replaced: { ...x.loop.replaced, [key]: died + 1 } } })); // counted AFTER the spawn succeeded: a host op that fails (busy, down) is retried, never charged to the cap
    const sameHead = !!last && loopSameSha(last.head, t.head);
    ctx.did(`reviewer ${r.id} reads ${id} at ${t.head.slice(0, 12)}`, sameHead && !releasedOnPurpose ? { kind: 'replace', role: 'reviewer', ticket: id, actor: r.id, reason: 'died', head: head12(t.head), ...(rv ? { was: rv } : {}) } : { kind: 'review-brief', ticket: id, actor: r.id, reason: sameHead ? 'after-release' : last ? 'new-head' : 'first-brief', head: head12(t.head), ...(interdiffOf(ctx.st().loop, id, t.head) ? { delta: true } : {}) }); // #930: delta = its brief carries only the interdiff of the ticket's own patch
  });
}

/** #712 — the owner's "as today" criteria a consumer's review answered, one line per review: `<owner>#<n> met|unmet|unanswered`. null = the ticket has none, or no review yet. */
export function ownerCriteriaLine(s: LoopState, id: string): string | null {
  const kept = ownerCriteriaOf(s, id);
  const rev = (s.tickets[id]?.reviews ?? []).at(-1);
  if (!kept.length || !rev) return null;
  return `${id}: review ${rev.n} (${rev.verdict}) on ${rev.head.slice(0, 12)} — owner criteria kept: ${kept.map((c) => `${c.key} ${rev.ownerCriteria?.[c.key] ?? 'unanswered'}`).join(', ')}`;
}

/** #712 — the journal's twin of `ownerCriteriaLine`: the answers by criterion key (met / unmet / unanswered), no text. null = none. */
export function ownerCriteriaEvent(s: LoopState, id: string): EventInput | null {
  const kept = ownerCriteriaOf(s, id);
  const rev = (s.tickets[id]?.reviews ?? []).at(-1);
  if (!kept.length || !rev) return null;
  return { kind: 'criteria', ticket: id, reason: 'owner-criteria-answered', head: head12(rev.head), verdict: rev.verdict, review: rev.n, answers: kept.map((c) => `${c.key}=${rev.ownerCriteria?.[c.key] ?? 'unanswered'}`) };
}
/** `held:T` / `review:T:head` / `ci:T:head` / `point:…` → the part before the first colon. */
const waitKindOf = (key: string): string => key.split(':')[0];
/** what makes two notes the SAME event: the kind and the ids it is about (never the wording). */
const eventIdentity = (ev: EventInput): string => [ev.kind, ev.ticket, ev.reason, ev.head, ev.upstream, ev.point, ev.order, ev.actor, ev.wait, ev.label].map((x) => (x === undefined ? '' : String(x))).join('|');
/** the ticket (or open point) a wait key is about: `held:T` / `review:T:head` / `ci:T:head` / `point:<n>:…` */
const waitSubject = (key: string): { ticket?: string; point?: number } => { const [k, a] = key.split(':'); return k === 'point' ? (Number.isInteger(Number(a)) ? { point: Number(a) } : {}) : a ? { ticket: a } : {}; };

/** Approved = a RECORDED approve on the current content with nothing blocking left open. The loop never types a verdict. */
export async function stepApprovals(ctx: LoopCtx): Promise<void> {
  ctx.approved.clear();
  const s = ctx.st();
  for (const r of pointReleases(s).values()) ctx.note(r.text, { kind: 'deadlock-break', point: r.id, reason: r.kind }); // #691: a hold cycle is said, never waited out silently
  for (const id of activeTickets(s)) {
    const t = s.tickets[id];
    const kept = ownerCriteriaLine(s, id);
    if (kept) ctx.once(kept, ownerCriteriaEvent(s, id)!);
    if (!t.head) continue;
    const r = recordedVerdictOf(s, id, t.head, t.tree);
    if (!r.ok || r.recorded.verdict !== 'approve') continue;
    if (r.recorded.blocking > 0 || r.recorded.major > 0) { ctx.note(`${id}: approval held — ${r.recorded.blocking} BLOCKING / ${r.recorded.major} MAJOR finding(s) still open on the recorded approve; lifted by ${id}'s implementer fixing them and its reviewer recording again`, { kind: 'approval-held', ticket: id, reason: 'open-findings', head: head12(t.head), blocking: r.recorded.blocking, major: r.recorded.major }); continue; }
    const minors = blockingMinors(s, id);
    if (minors.length) { ctx.note(`${id}: approval held — unsettled finding(s) ${minors.join(', ')} (a MINOR the policy blocks on); lifted by the fix (state set ${id} --settle <finding>=fixed:<head>) or the coordinator's decision (--decide)`, { kind: 'approval-held', ticket: id, reason: 'blocking-minors', head: head12(t.head), findings: minors }); continue; }
    if (openPointBlocked(s, id)) { for (const h of openPointHolds(s, id)) ctx.note(h.line, { kind: 'approval-held', ticket: id, reason: 'open-point', point: h.point, head: head12(t.head) }); continue; } // #676: an unsettled open point holds the approval — the merge and the CONNECT of its dependents (#691: not the raiser's, when the point is about its dependent)
    if ((await gateCiClaims(ctx, id)) === 'hold') continue; // #753 rule 1: a criterion test proven by the head's CI stands only when the forge bears the claim out
    const entry = reviewOn(t, t.head, t.tree);
    if (entry) ctx.approved.set(id, { head: t.head, at: entry.at, round: r.recorded.round });
  }
}

/** Decision 4: a dependent is asked to connect to its upstream when the upstream's reviewer approved it — not at nomination, not at merge. Once per (dependent, upstream, head); a changed upstream asks again. */
export async function stepConnect(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const id of activeTickets(ctx.st())) await ctx.guard(`${id} connect`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    if (!t.implementer || !deps.fleet.live(t.implementer)) return;
    const heads = await upstreamHeadsOf(ctx, s, id);
    for (const up of t.dependsOn) {
      const u = s.tickets[up];
      const a = ctx.approved.get(up);
      if (!u || ticketMerged(s, up) || !a) continue;
      const asked = s.loop.asked[id]?.[up];
      const connected = !!t.builtOn[up] && loopSameSha(t.builtOn[up], a.head);
      if (asked && loopSameSha(asked, a.head) && s.loop.askedTo[id]?.[up] === t.implementer) { // once per (dependent, upstream, head, AUTHOR): a respawned author is asked again
        if (!connected) { // idle-rule: asked, alive, idle, still not connected: the same CONNECT again, then a fresh author (asked again on its own)
          const ws = t.implementer;
          await owedAgent(ctx, { key: `connect:${id}:${up}:${a.head}:${ws}`, ws, ticket: id, role: 'implementer', order: 'connect', upstream: up, head: a.head, what: `the connection to ${up} at ${a.head.slice(0, 12)}`, wake: (p) => deps.fleet.wake(ws, withPreface(p, renderConnectAsk({ ticket: id, upstream: up, branch: u.branch, head: a.head, choices: renderRunChoices(ctx.st()), heads: heads.text }))), replace: async () => { await releaseImplementer(ctx, id, 'idle'); ctx.update((x) => { const { [id]: _a, ...asked } = x.loop.asked; const { [id]: _t, ...askedTo } = x.loop.askedTo; return { ...x, loop: { ...x.loop, asked, askedTo, idle: Object.fromEntries(Object.entries(x.loop.idle).filter(([k]) => !k.startsWith(`connect:${id}:`))) } }; }); } }); // the fresh author starts clean: asked again, whatever its workspace id
        }
        continue;
      }
      if (connected) continue;
      await deps.fleet.wake(t.implementer, renderConnectAsk({ ticket: id, upstream: up, branch: u.branch, head: a.head, choices: renderRunChoices(ctx.st()), heads: heads.text }));
      const moved = !!asked && !loopSameSha(asked, a.head); // #649: a CONNECT sent again because the upstream moved (a respawned author re-asked on the SAME head is not one)
      ctx.update((x) => ({ ...x, loop: { ...x.loop, ...(moved ? { reconnects: { ...x.loop.reconnects, [id]: (x.loop.reconnects[id] ?? 0) + 1 } } : {}), asked: { ...x.loop.asked, [id]: { ...(x.loop.asked[id] ?? {}), [up]: a.head } }, askedTo: { ...x.loop.askedTo, [id]: { ...(x.loop.askedTo[id] ?? {}), [up]: t.implementer! } } } }));
      ctx.did(`asked ${id} to connect to ${up} at ${a.head.slice(0, 12)}`, { kind: 'order', order: 'connect', ticket: id, upstream: up, actor: t.implementer, head: head12(a.head), reason: moved ? 'upstream-moved' : 'upstream-approved', n: 1, ...(heads.list.length ? { upstreamHeads: heads.list } : {}) });
    }
  });
}

/** #628 — refusals another step already has a rule for (CI waits and parks, the corrections / review steps, the nominations step reading a moved head, an unfinished upstream, a closed PR): noted only. Every OTHER refusal goes to the ticket's implementer (#715: `upstream-changed` too — nobody else owes the rebase). */
export const RULED_REFUSALS: ReadonlySet<string> = new Set(['head-moved', 'ci-red', 'no-checks', 'zero-steps', 'review-blocking', 'verdict-head-mismatch', 'upstream-not-merged', 'pr-closed', 'record-missing', 'no-verdict', 'timeout', 'acceptance-pending', 'gh-failed', 'pr-not-open', 'pr-mismatch', 'no-ticket']);
/** #856 — the reasons whose order is the SYNC order: the delivery's `merge-conflict` and the loop's own `conflicting` (the PR reads CONFLICTING, whatever made it so). */
export const isSyncReason = (r: string): boolean => r === 'merge-conflict' || r === 'conflicting';
export function renderSyncOrder(i: { ticket: string; target: string; pr: number; reason: string; detail: string; /** #744 — `upstreamHeadsOf`: '' / absent = none (byte-identical) */ heads?: string }): string {
  const out = renderSyncBody(i);
  return i.heads ? `${out}\n${i.heads}` : out;
}
function renderSyncBody(i: { ticket: string; target: string; pr: number; reason: string; detail: string }): string {
  const conflict = isSyncReason(i.reason);
  if (i.reason === 'upstream-changed') { // #715: the upstream merged at another head than the one this ticket was built on — the merged content comes in by a merge commit, the LOOP records --built-on, the reviewer reads the new head
    return [
      `SYNC ${i.target}`,
      `${i.ticket}: PR #${i.pr} cannot merge — ${i.detail.split(' — ')[0]}; the verdict on your head is void.`,
      `Merge ${i.target} (it holds the upstream's merge) into your branch with a MERGE COMMIT (git fetch origin && git merge --no-ff origin/${i.target} — never rebase, never squash), resolve the conflicts, run the checks, push,`,
      `then run \`orchestra fanout status ${i.ticket} synced "<new head sha>"\`. Do not run \`fanout state set\` (the loop records what you were built on) and do not wait for anything else.`,
    ].join('\n');
  }
  return [
    conflict ? `SYNC ${i.target}` : `FIX ${i.reason}`,
    `${i.ticket}: the forge refuses to merge PR #${i.pr}: ${i.reason}${i.detail ? ` — ${i.detail}` : ''}.`,
    `${conflict ? 'Merge' : 'Fix what it names; if it is about the base, merge'} ${i.target} into your branch with a MERGE COMMIT (git fetch origin && git merge --no-ff origin/${i.target} — never rebase, never squash), resolve the conflicts, run the checks, push,`,
    `then run \`orchestra fanout status ${i.ticket} synced "<new head sha>"\`. Do not wait for anything else.`,
  ].join('\n');
}
/** #628 — a delivery refusal the loop has no rule for goes to the ticket's implementer with the raw reason (`merge-conflict` = the SYNC order). Orders are spaced by `orderWaitMs`; 2 orders with the head unchanged replace the implementer
 *  with a fresh one on the same branch, and the order goes out again. Never a park, never a global limit (owner, 2026-11-26). */
async function orderImplementer(ctx: LoopCtx, id: string, reason: string, detail: string): Promise<void> {
  if (RULED_REFUSALS.has(reason)) return;
  const { deps } = ctx;
  const t = ctx.st().tickets[id];
  if (!t.implementer || !t.head || !t.pr) return;
  const o = ctx.st().loop.orders[id];
  const replacing = !!o?.replacing;
  const now = deps.now();
  if (!deps.fleet.live(t.implementer)) { // dead: `stepStart` puts a fresh one on the branch, the order follows next pass (a ticket released on purpose must read `started` for that)
    if (replacing && t.status !== 'started') ctx.update((x) => withLoop(applyTicketPatch(x, id, { status: 'started' }, now), x.loop));
    return;
  }
  const sameHead = !!o && loopSameSha(o.head, t.head);
  const send = async (n: number, preface?: string): Promise<void> => { // `preface` = the ONE explicit re-order (#731): the same order behind what is missing and the last answer; journaled as a `reorder`, not a second `order`
    const heads = await upstreamHeadsOf(ctx, ctx.st(), id);
    await deps.fleet.wake(t.implementer!, withPreface(preface, renderSyncOrder({ ticket: id, target: targetOfTicket(ctx.st(), id), pr: t.pr!, reason, detail, heads: heads.text })));
    ctx.update((x) => ({ ...x, loop: { ...x.loop, orders: { ...x.loop.orders, [id]: { head: t.head!, n, at: now, reason } } } }));
    ctx.did(`${id}: ${reason} — ${preface ? 're-order' : 'order'} ${n} sent to ${t.implementer}`, { kind: preface ? 'reorder' : 'order', role: 'implementer', ...(preface ? { what: `the ${isSyncReason(reason) || reason === 'upstream-changed' ? 'SYNC' : 'FIX'} order's new head` } : {}), order: isSyncReason(reason) ? 'sync' : reason === 'upstream-changed' ? 'rebase' : 'fix', ticket: id, actor: t.implementer!, reason, n, pr: t.pr!, head: head12(t.head), ...(heads.list.length ? { upstreamHeads: heads.list } : {}) });
  };
  if (!sameHead) return send(1); // a new head = progress: the count starts again
  if (replacing) { // released on purpose but still alive (the release failed): again
    await deps.fleet.replace(id);
    return;
  }
  if (o.n === 0) return send(1); // a fresh implementer: it gets the order at once
  const ws = t.implementer;
  const what = `the ${isSyncReason(reason) || reason === 'upstream-changed' ? 'SYNC' : 'FIX'} order's new head`;
  const waited = loopMs(now) - loopMs(o.at);
  const idle = idleNow(ctx, ws);
  const outcome = wakeOutcome({ idle, started: startedAfter(ctx, ws, o.sentAt ?? o.at) }); // #731: what the last order PRODUCED, not how long the session has been idle
  if (orderUnread(ctx, ws, o.sentAt ?? o.at)) { noteDeliveryWait(ctx, ws, what); ctx.busy = true; return; } // #774 rule 4: the member has not acked the lot holding the order: no turn it took counts, nothing is replaced — the host re-wakes it
  if (outcome !== 'pending' && o.outcomeSeen !== outcome) {
    ctx.event(outcomeEvent({ role: 'implementer', ticket: id, ws, outcome, after: o.n >= 2 ? 're-order' : 'order', what }));
    ctx.update((x) => ({ ...x, loop: { ...x.loop, orders: { ...x.loop.orders, [id]: { ...x.loop.orders[id], outcomeSeen: outcome } } } }));
  }
  if (outcome === 'running') { ctx.waitOn(`turn:${id}:order`, deps.options.stallMs); return; } // the implementer is on it: no replace clock, only the run's own stall bound
  if (outcome === 'no-turn' && busWakePending(ctx, ws, o.sentAt ?? o.at)) { noteDeliveryWait(ctx, ws, what); ctx.busy = true; return; } // #747 case 4: the order went by the bus — the host could not have woken the member yet, so no turn is not a reading
  if (outcome === 'pending' && waited < (deps.options.orderWaitMs ?? 15 * 60_000)) { ctx.busy = true; return; } // the order is queued / in dispatch: wait for it to be read
  if (outcome !== 'pending') ctx.did(idleNote(id, ws, idle!, what, outcome === 'ended-without-action' && o.n < 2 ? 'woken again' : 'replaced'), idleEvent(id, ws, idle!, what, outcome === 'ended-without-action' && o.n < 2 ? 'wake' : 'replace'));
  if (o.n < 2 && outcome !== 'no-turn') { // the turn ended without the new head: ONE explicit re-order, naming what is missing and quoting the last answer
    const preface = outcome === 'ended-without-action' ? renderReorder({ what, lastAnswer: await lastAnswerOf(ctx, ws) }) : undefined;
    return send(o.n + 1, preface);
  }
  // no turn at all, or 2 orders and the head never moved: a fresh implementer on the same branch (state first: `started` is what `fanout start` respawns; the release after — a failed release is retried)
  const because = outcome === 'no-turn' ? 'no-turn' : 'ended-twice';
  if (because === 'ended-twice') ctx.event({ kind: 'escalate', role: 'implementer', ticket: id, actor: ws, reason: 'ended-twice', what, to: 'replace', head: head12(t.head) });
  await releaseImplementer(ctx, id, reason, o);
  ctx.did(`${id}: ${o.n} order(s) without a new head (${because}) — implementer ${ws} replaced by a fresh one on the same branch`, { kind: 'replace', role: 'implementer', ticket: id, actor: ws, reason: 'orders-without-new-head', because, orders: o.n, head: head12(t.head) });
}

/** #628 / idle-rule — end the ticket's implementer ON PURPOSE (state first: `started` is what `fanout start` respawns; the release after — a failed release is retried). `replacing` keeps it from being charged as a death. */
async function releaseImplementer(ctx: LoopCtx, id: string, reason: string, o?: { head: string; n: number; at: string; reason: string }): Promise<void> {
  const now = ctx.deps.now();
  const t = ctx.st().tickets[id];
  const was = o ?? ctx.st().loop.orders[id] ?? { head: t.head ?? '', n: 0, at: now, reason };
  ctx.update((x) => ({ ...withLoop(applyTicketPatch(x, id, { status: 'started' }, now), x.loop), loop: { ...x.loop, orders: { ...x.loop.orders, [id]: { ...was, n: 0, at: now, replacing: true as const } } } }));
  await ctx.deps.fleet.replace(id);
}

interface Ready { id: string; readyAt: number; order: number; head: string; pr: number; dependents: number; unproven: NonNullable<CiRecord['unproven']> }
/** #649 — per ticket, how many UNFINISHED tickets (not merged, not dropped) depend on it, directly or through others. Cycle-safe. */
export function transitiveDependents(tickets: Record<string, { dependsOn: string[]; status: string }>): Record<string, number> {
  const open = Object.keys(tickets).filter((id) => tickets[id].status !== 'merged' && tickets[id].status !== 'dropped');
  const out: Record<string, number> = Object.fromEntries(Object.keys(tickets).map((id) => [id, 0]));
  for (const d of open) {
    const seen = new Set<string>();
    const walk = (id: string): void => { for (const u of tickets[id]?.dependsOn ?? []) if (u in tickets && !seen.has(u)) { seen.add(u); walk(u); } };
    walk(d);
    for (const u of seen) if (u !== d) out[u]++;
  }
  return out;
}
/** #649 — the merge order of the tickets ready in one pass: the most transitive dependents first (a chain root moves every dependent when another merge lands before it), then READINESS order. Never waits for a ticket that is not ready. */
export const sortReady = <T extends { dependents: number; readyAt: number; order: number }>(ready: T[]): T[] => [...ready].sort((x, y) => y.dependents - x.dependents || x.readyAt - y.readyAt || x.order - y.order);
/** What the forge and git say of every upstream of `t` (its head recorded): the input of `decideUpstreams`. A ticket never connected to an upstream must at least contain the merged head (`builtOn` null → the merged head). */
async function upstreamFactsOf(ctx: LoopCtx, s0: LoopState, t: LoopState['tickets'][string]): Promise<UpstreamFacts[]> {
  const { deps } = ctx;
  const facts: UpstreamFacts[] = [];
  const id = Object.keys(s0.tickets).find((x) => s0.tickets[x] === t) ?? t.dependsOn[0]; // an upstream is in its dependent's repository
  const { git, forge } = t.dependsOn.length ? portsOf(deps, s0, id) : deps;
  const target = targetOfTicket(s0, id);
  for (const up of t.dependsOn) {
    const u = s0.tickets[up];
    const upPr = u.pr ? await forge.prState(u.pr) : null;
    const builtOn = t.builtOn[up] ?? null;
    facts.push({
      id: up, accepted: !!u.mergedAccepted, builtOn,
      pr: upPr ? { state: upPr.state === 'merged' ? 'MERGED' : upPr.state === 'closed' ? 'CLOSED' : 'OPEN', baseRefName: target, headRefOid: upPr.head, mergeCommit: null } : null,
      sameTree: null,
      dependentOnBuiltOn: builtOn ? await git.isMerged(builtOn, t.head!) : upPr ? await git.isMerged(upPr.head, t.head!) : null,
      dependentOnMerge: null,
    });
  }
  return facts.map((f) => (f.builtOn === null ? { ...f, builtOn: f.pr?.headRefOid ?? null } : f));
}
/** #744 — the SYNC order of an `upstream-changed` refusal for a ticket with NO approval to deliver on (held by an open point, in review, findings open): the verdict on its head is void whatever its state, and a new head is what lifts a hold. Every upstream must be merged and the PR open; anything else is another step's. */
async function orderUpstreamChanged(ctx: LoopCtx, s0: LoopState, id: string): Promise<void> {
  const { deps } = ctx;
  const t = s0.tickets[id];
  if (!t.head || !t.pr || !t.dependsOn.length || t.dependsOn.some((u) => !ticketMerged(s0, u))) return;
  if (t.dependsOn.some((u) => s0.loop.asked[id]?.[u] && !t.builtOn[u])) return; // a CONNECT is in flight (asked, not yet recorded): the head it pushes holds the upstream — no second order on the same move
  if ((await portsOf(deps, s0, id).forge.prState(t.pr)).state !== 'open') return;
  const dec = decideUpstreams(await upstreamFactsOf(ctx, s0, t), targetOfTicket(s0, id));
  if (dec.ok || dec.reason !== 'upstream-changed') return;
  ctx.note(`${id}: not deliverable — ${dec.reason}: ${dec.detail}`, { kind: 'deliver-refused', ticket: id, reason: dec.reason, by: 'upstreams', head: head12(t.head) });
  await orderImplementer(ctx, id, dec.reason, dec.detail);
}

/** #856 — the readings of one head in a row, capped at 2 (= the order is owed); another head starts again at 1. */
export const nextConflictReading = (rec: { head: string; n: number } | undefined, head: string): number => (rec && loopSameSha(rec.head, head) ? Math.min(rec.n + 1, 2) : 1);
/** #856 — a ticket's open PR that the forge reads CONFLICTING (two readings, never UNKNOWN) gets the SYNC order, whatever made it conflict (a sibling's merge, an unrelated one, its upstream's) and whatever its approval: GitHub starts no CI on a conflicting PR, so an approval held on its CI proof,
 *  the ci-missing re-delivery (skips CONFLICTING) and the ladder's `ci` state would all wait for nobody. Journal `order` reason `conflicting`; a NEW head restarts the readings (ONE order per conflicting head, then `orderImplementer`'s own spacing / re-order / replace). */
async function orderConflicting(ctx: LoopCtx, s0: LoopState, id: string): Promise<void> {
  const t = s0.tickets[id];
  if (!t.head || !t.pr || !t.implementer) return;
  const rec = s0.loop.conflicting?.[id];
  const put = (v: { head: string; n: number } | null): void => { ctx.update((x) => { const { [id]: _o, ...rest } = x.loop.conflicting ?? {}; return withLoop(x, { ...x.loop, conflicting: v ? { ...rest, [id]: v } : rest }); }); };
  if (t.dependsOn.some((u) => !t.builtOn[u] && s0.loop.asked[id]?.[u])) return; // a CONNECT is in flight: the head it pushes is the move
  const pr = await portsOf(ctx.deps, s0, id).forge.prState(t.pr);
  if (pr.state !== 'open' || pr.mergeable === 'MERGEABLE') { if (rec) put(null); return; }
  if (pr.mergeable !== 'CONFLICTING') return; // UNKNOWN (GitHub is computing it) or a port that cannot tell: not a reading
  if (!loopSameSha(pr.head, t.head)) return; // the PR moved off the recorded head: another step's
  const n = nextConflictReading(rec, t.head);
  if (!rec || rec.n !== n || !loopSameSha(rec.head, t.head)) put({ head: t.head, n });
  if (n < 2) return;
  const o = ctx.st().loop.orders[id];
  if (o && loopSameSha(o.head, t.head) && o.reason === 'upstream-changed') return; // its SYNC order (merge the target in) already asks for this head
  await orderImplementer(ctx, id, 'conflicting', `the PR conflicts with ${targetOfTicket(s0, id)}`);
}

/** Decision 10 + #649: recorded approval on the head + green CI on the head + upstreams merged — merged most-depended-on first, then in READINESS order (the moment the last condition held), never declaration order. */
export async function stepDeliver(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  const s0 = ctx.st();
  const ready: Ready[] = [];
  const plan = s0.plan?.tickets ?? [];
  const dependents = transitiveDependents(s0.tickets);
  for (const id of activeTickets(s0)) await ctx.guard(`${id} deliver`, async () => {
    const t = s0.tickets[id];
    const a = ctx.approved.get(id);
    if (!t.head) { ctx.note(`${id}: not delivered — no head yet (status ${t.status})`, { kind: 'skip', ticket: id, reason: 'no-head', status: t.status }); return; } // #701: a skip is said, never silent
    if (!t.pr) { ctx.note(`${id}: not delivered — no PR yet (status ${t.status}, head ${t.head.slice(0, 12)})`, { kind: 'skip', ticket: id, reason: 'no-pr', status: t.status, head: head12(t.head) }); return; }
    if (!a) { // #744: no approval (a hold voids it) never hides the SYNC order the loop owes: the upstream merged at another head than the one this ticket was built on, whatever its approval state
      await orderUpstreamChanged(ctx, s0, id);
      await orderConflicting(ctx, s0, id); // #856: a CONFLICTING PR is the implementer's to sync whatever made it conflict — an approval held on its CI proof never reaches the delivery's own merge-conflict refusal (an approved head does: `decideDelivery`)
      ctx.note(`${id}: not delivered — no recorded approval on ${t.head.slice(0, 12)} yet — ${stuckWhy(s0, id)}`, { kind: 'skip', ticket: id, reason: 'no-approval', head: head12(t.head), turn: turnOf(s0, id, (ws) => deps.fleet.live(ws)) });
      return;
    }
    const unmerged = t.dependsOn.filter((u) => !ticketMerged(s0, u));
    if (unmerged.length) { ctx.note(`${id}: not delivered — waits for upstream ${unmerged.join(', ')} to merge first`, { kind: 'skip', ticket: id, reason: 'upstream-unmerged', upstream: unmerged.join(',') }); return; } // an unmerged upstream: never first
    const { git, forge } = portsOf(deps, s0, id);
    const target = targetOfTicket(s0, id);
    const pr = await forge.prState(t.pr);
    if (pr.state === 'closed') { ctx.note(`${id}: not delivered — PR #${t.pr} is closed; the next pass's reconcile reopens it (once) or parks the ticket for a person`, { kind: 'skip', ticket: id, reason: 'pr-closed', pr: t.pr }); return; }
    if (pr.state === 'merged') { // merged by hand: git and the forge overrule the state (#608 does the general case)
      ctx.update((x) => withLoop(applyTicketPatch(flakyAtMerge(x, id, deps.now()), id, { status: 'merged' }, deps.now()), x.loop));
      ctx.did(`${id} was already merged on the forge: adopted`, { kind: 'adopt', ticket: id, reason: 'merged-on-forge', pr: t.pr });
      return;
    }
    // upstreams: merged on the forge at the head this ticket was built on, and this head sits on it
    const facts = await upstreamFactsOf(ctx, s0, t);
    const upDecision = decideUpstreams(facts, target);
    if (!upDecision.ok) { ctx.note(`${id}: not deliverable — ${upDecision.reason}: ${upDecision.detail}`, { kind: 'deliver-refused', ticket: id, reason: upDecision.reason, by: 'upstreams', head: head12(t.head) }); if (upDecision.reason === 'upstream-changed') await orderImplementer(ctx, id, upDecision.reason, upDecision.detail); return; } // #715: the verdict is void and only the implementer can bring the merged upstream in: ONE order, counted like the others
    const checks = await forge.checks(t.pr, t.head);
    // `decideDelivery`'s own guards, fed with what the forge says: the check set must be IDENTICAL on two polls of this head (kept in the sidecar) and a green check must have run ≥1 step
    const githubRequired = await requiredFor(deps, s0, id);
    const decides = (name: string): boolean => !githubRequired || githubRequired.includes(name);
    const names = checks.map((c) => c.name).filter(decides).sort().join(','); // a job that does not decide may register late: it delays nothing
    const stable = s0.loop.checksSeen[t.head] === names;
    if (!stable) ctx.update((x) => ({ ...x, loop: { ...x.loop, checksSeen: { ...x.loop.checksSeen, [t.head!]: names } } }));
    const dc: DeliverCheck[] = checks.map((c) => ({ name: c.name, state: c.status === 'green' ? 'success' : c.status === 'red' ? 'failure' : 'pending', steps: c.steps ?? null, ...(c.timedOut ? { timedOut: true as const } : {}) }));
    const verdict = recordedVerdictOf(s0, id, t.head, t.tree);
    const rec = verdict.ok ? verdict.recorded : null;
    if (!rec) { ctx.note(`${id}: not delivered — no recorded verdict on ${t.head.slice(0, 12)} (${!verdict.ok ? verdict.detail.slice(0, 160) : 'none'})`, { kind: 'skip', ticket: id, reason: 'no-verdict', head: head12(t.head) }); return; } // no recorded verdict on this content: nothing to merge on (defence in depth: `ctx.approved` already says so)
    // #637 (#512's content key, as `fanout deliver` reads it): a head with another sha and the SAME git tree is covered by the verdict (`reviewOn` matched it), and so is a PR head that differs from the state's
    const covering = reviewOn(t, t.head, t.tree); // matched by sha or by tree: a different sha here IS the same tree
    const verdictSameTree = !!covering && !loopSameSha(covering.head, t.head);
    const prTree = loopSameSha(pr.head, t.head) ? null : await git.tree(pr.head);
    const headSameTree = !!prTree && !!t.tree && prTree === t.tree;
    const dec = decideDelivery({
      pr: { state: 'OPEN', baseRefName: target, headRefOid: pr.head, mergeable: pr.mergeable ?? 'MERGEABLE' }, checks: dc, into: target, verifiedHead: t.head,
      verdict: { round: rec.round, blocking: rec.blocking, major: rec.major, minor: rec.minor, head: rec.head },
      waitedMs: 0, noChecksGraceMs: Number.MAX_SAFE_INTEGER, stable, requiredChecks: deps.options.requiredChecks ?? [], verdictSameTree, headSameTree, treesDiffer: !loopSameSha(pr.head, t.head) && !!prTree && !headSameTree, githubRequired,
    });
    if (dec.action === 'wait') { ctx.waitOn(`ci:${id}:${t.head}`, deps.options.stallMs); return; } // a CI running / registering is work under way (bounded)
    const cutReds = cutKinds(checks.filter((c) => c.status === 'red'), githubRequired); // the CI step's own reading: a cut job's red aggregate is the cut's, never « nothing to fix » AND « red »
    if (dec.action === 'refuse' && dec.reason === 'ci-red' && checks.every((c) => c.status !== 'red' || !decides(c.name) || cutReds.has(c))) { // only checks cut by time are red: the CI step re-runs or parks, no agent has anything to fix
      ctx.note(`${id}: not delivered — ${dec.detail}: cut by the job time limit, the CI step re-runs it once`, { kind: 'skip', ticket: id, reason: 'ci-cut-required', head: head12(t.head) });
      ctx.waitOn(`ci:${id}:${t.head}`, deps.options.stallMs);
      return;
    }
    if (dec.action !== 'merge') { if (dec.action === 'refuse') { ctx.note(`${id}: not deliverable — ${dec.reason}: ${dec.detail}`, { kind: 'deliver-refused', ticket: id, reason: dec.reason, by: 'rules', head: head12(t.head), detail: dec.detail }); await orderImplementer(ctx, id, dec.reason, dec.detail); } return; }
    const upMergedAt = Math.max(0, ...t.dependsOn.map((u) => loopMs(s0.tickets[u].updatedAt)));
    const checkAt = Math.max(0, ...checks.map((c) => (c.at ? loopMs(c.at) : 0)));
    const unproven = (dec.unproven ?? []).flatMap((name) => checks.filter((c) => c.name === name && c.status !== 'green').map((c) => ({ name, job: c.jobId ?? name, pr: t.pr!, head: t.head!, why: c.status === 'pending' ? 'running' as const : c.timedOut ? 'cut' as const : 'red' as const })));
    ready.push({ id, readyAt: Math.max(loopMs(a.at), checkAt, upMergedAt), order: plan.indexOf(id), head: dec.head, pr: t.pr, dependents: dependents[id] ?? 0, unproven });
  });
  for (const r of sortReady(ready)) await ctx.guard(`${r.id} merge`, async () => {
    ctx.update((x) => withLoop(withUnproven(x, r.id, r.unproven, deps.now()), x.loop));
    const res = await portsOf(deps, ctx.st(), r.id).forge.merge(r.pr, r.head, 'merge'); // a MERGE COMMIT, never a squash (decision 3: dependents connect by merge commit)
    if (!res.ok) { ctx.note(`${r.id}: merge refused by the forge — ${res.reason ?? 'unknown'}${res.detail ? `: ${res.detail}` : ''}`, { kind: 'deliver-refused', ticket: r.id, reason: res.reason ?? 'unknown', by: 'forge', pr: r.pr, head: head12(r.head), ...(res.detail ? { detail: res.detail } : {}) }); if (!(res.reason === 'ci-red' && r.unproven.length)) await orderImplementer(ctx, r.id, res.reason ?? 'unknown', res.detail ?? ''); return; } // `ci-red` on a head with cut checks = `deliver` could not read what is required: the next pass judges it again
    ctx.update((x) => withLoop(applyTicketPatch(flakyAtMerge(x, r.id, deps.now()), r.id, { status: 'merged' }, deps.now()), x.loop));
    ctx.did(`merged ${r.id} (PR ${prLabel(ctx.st(), r.id, r.pr)})`, { kind: 'merge', ticket: r.id, reason: 'approved-green-upstreams-merged', pr: r.pr, head: head12(r.head), dependents: r.dependents, ...(r.unproven.length ? { unproven: r.unproven.map((u) => `${u.name} (job ${u.job})`) } : {}) });
  });
}

/** #608 — a ticket waiting behind a DROPPED upstream is parked (it can never be ready); the run is finished when every plan ticket is merged, dropped or parked (a parked ticket parks its dependents). The report itself is built at the exit (`finish`), with the per-ticket token costs. */
export async function stepEnd(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  await runEnd({ now: deps.now, log: (l, ev) => ctx.note(l, ev), state: journaledPort(ctx), park: parkTicket, costOf: (t) => deps.fleet.costOf(t) });
  ctx.finished = activeTickets(ctx.st()).length === 0;
}

const LOOP_STEP_FNS: Record<LoopStep, (ctx: LoopCtx) => Promise<void>> = {
  reconcile: stepReconcile, plan: stepPlan, start: stepStart, mail: stepMail, nominations: async (c) => { await stepNominations(c); await stepNominateOrders(c); await stepEmptyHeads(c); }, open: stepOpen, review: stepReview,
  approvals: stepApprovals, connect: stepConnect, ci: stepCi, corrections: stepCorrections, deliver: stepDeliver, end: async (c) => { await stepLadder(c, { classify: (st, id) => turnClassify(st, id, (ws) => c.deps.fleet.live(ws)), release: (cx, id) => releaseImplementer(cx, id, 'deadline') }); await stepContainers(c, { turnOf: (st, id) => turnOf(st, id, (ws) => c.deps.fleet.live(ws)) }); await stepEnd(c); }, // #771: the clock of every ticket (its actor's deadline, one ladder) runs before the run can end; #753 rule 2: so does the read of the waiting members' containers
};

/** #717 — a pass that starts after journal writes failed says so IN the journal (once the file can be written again): `lost` events are missing between the last line before the gap and this one. */
export function reportJournalGap(deps: Pick<LoopDeps, 'home' | 'run' | 'now'>, pass: number): void {
  try {
    const jf = readLoopState(deps.home, deps.run)?.loop.journalFailed;
    if (!jf || jf.count <= (jf.reported ?? 0)) return;
    appendEvent(eventsFile(deps.home, deps.run), { kind: 'error', reason: 'journal-write-failed', lost: jf.count - (jf.reported ?? 0), total: jf.count, last: jf.last, since: jf.at, ts: deps.now(), pass, step: 'journal' });
    updateLoopState(deps.home, deps.run, (cur) => withLoop(cur!, { ...cur!.loop, journalFailed: { ...cur!.loop.journalFailed!, reported: jf.count } }));
  } catch { /* still not writable: the next pass tries again */ }
}

export function newCtx(deps: LoopDeps, pass: number, seen: Map<string, number>, waits: Map<string, string> = new Map()): LoopCtx {
  const touched = new Set<string>(); // the wait keys asked for in THIS pass (#701: a key that was waited on and is not any more has ENDED)
  let journalFailed = false;
  /** a journal write that failed never ends the run (the journal is evidence, not a gate) but is never silent: a prose line (once per pass), a counter in loop.json that `fanout audit` reads, a journal event once it can be written again */
  let updating = 0; // > 0 while inside a state update: the counter is written once it is out (a second lock taken from inside the first would wait for it)
  const lost: string[] = [];
  const bump = (): void => {
    const msgs = lost.splice(0);
    if (!msgs.length) return;
    try {
      if (!readLoopState(deps.home, deps.run)) return;
      updateLoopState(deps.home, deps.run, (cur) => withLoop(cur!, { ...cur!.loop, journalFailed: { ...cur!.loop.journalFailed, count: (cur!.loop.journalFailed?.count ?? 0) + msgs.length, last: msgs[msgs.length - 1].slice(0, 200), at: deps.now() } }));
    } catch { /* the counter could not be written either: the prose line is what is left */ }
  };
  const journalFailure = (e: unknown): void => {
    const msg = e instanceof Error ? e.message : String(e);
    if (!journalFailed) { journalFailed = true; deps.log(`[pass ${pass}] journal-write-failed: cannot write events.jsonl (${msg}) — the run goes on and the event is lost (counted in loop.json; said in the journal once it can be written again)`); }
    lost.push(msg);
    if (!updating) bump();
  };
  /** the journal: one JSON line per decision (fanout-loop-events.ts). */
  // several repositories: a ticket's event names its repository (a pull request number repeats across them); read only once the ticket has one
  const repoTags = new Map<string, string>();
  const repoTag = (ticket: unknown): { repo?: string } => {
    if (typeof ticket !== 'string' || !deps.repoPorts) return {};
    let repo = repoTags.get(ticket);
    if (!repo) { try { repo = readLoopState(deps.home, deps.run)?.tickets[ticket]?.repo; } catch { /* a tag is never a gate */ } if (repo) repoTags.set(ticket, repo); }
    return repo ? { repo } : {};
  };
  const emit = (ev: EventOrDup): void => {
    if (ev === DUP) return;
    try { appendEvent(eventsFile(deps.home, deps.run), { ...repoTag(ev.ticket), ...ev, ts: deps.now(), pass, step: ctx.step }); } catch (e) { journalFailure(e); }
  };
  const ctx: LoopCtx = {
    note: (line, ev) => {
      const last = seen.get(line);
      const print = last === undefined || pass - last >= NOTE_REPEAT_PASSES;
      if (print) { seen.set(line, pass); deps.log(`[pass ${pass}] ${line}`); }
      if (ev === DUP) return;
      // the journal's gate is the event's IDENTITY, not the line's text: a refusal with the same words on a NEW head is a new event (no log line then); the line printed again is the same event said again (`repeat: n`)
      const key = `ev:${eventIdentity(ev)}`;
      if (!seen.has(key)) { seen.set(key, pass); emit(ev); } else if (print) { const k = (seen.get(`rep:${key}`) ?? 0) + 1; seen.set(`rep:${key}`, k); emit({ ...ev, repeat: k }); }
    },
    once: (line, ev) => { const key = `once:${line}`; if (!seen.has(key)) { seen.set(key, pass); deps.log(`[pass ${pass}] ${line}`); emit(ev); } },
    say: (line, ev) => { deps.log(line); emit(ev); },
    event: (ev) => emit(ev),
    step: 'pass',
    deps, run: deps.run, pass, signals: new Set(), approved: new Map(), progress: [], finished: false, busy: false,
    waitOn: (key, boundMs) => {
      let since = ctx.st().loop.busySince[key];
      if (!since) { since = deps.now(); const at = since; ctx.update((x) => ({ ...x, loop: { ...x.loop, busySince: { ...x.loop.busySince, [key]: at } } })); }
      touched.add(key);
      if (!waits.has(key)) { waits.set(key, since); ctx.say(`[pass ${pass}] wait start: ${key} (since ${since}, counted as progress for ${Math.round(boundMs / 60_000)} min)`, { kind: 'stall-wait-start', reason: waitKindOf(key), wait: key, ...waitSubject(key), since, boundMin: Math.round(boundMs / 60_000) }); } // #701: a wait is said when it begins, not only when it runs out
      if (loopMs(deps.now()) - loopMs(since) <= boundMs) { ctx.busy = true; return true; }
      ctx.note(`${key}: waited ${Math.round((loopMs(deps.now()) - loopMs(since)) / 60_000)} min — no longer counted as progress`, { kind: 'skip', reason: 'wait-expired', wait: key, ...waitSubject(key), since, waitedMin: Math.round((loopMs(deps.now()) - loopMs(since)) / 60_000) });
      return false;
    },
    guard: async (label, fn) => {
      try { await fn(); return true; } catch (e) {
        if (e instanceof LoopKilled || e instanceof SeatRefusal) throw e;
        ctx.note(`${label}: ${e instanceof Error ? e.message : String(e)} (retried next pass)`, { kind: 'error', reason: 'port-error-retried', label, error: e instanceof Error ? e.message : String(e) });
        return false;
      }
    },
    st: () => { const s = readLoopState(deps.home, deps.run); if (!s) throw new LoopRefusal('run-no-state', `no state for run ${deps.run}`); return s; },
    update: (fn) => {
      updating++;
      try {
        let before: FanoutState | null = null;
        const after = updateLoopState(deps.home, deps.run, (cur) => { before = cur; return fn(cur!); });
        for (const ev of cascadeEvents(before, after, { releases: true })) emit(ev); // a park / unpark moves its dependents too (parkTicket): each one is journaled, whoever the caller was
        return after;
      } finally { updating--; if (!updating) bump(); }
    },
    did: (msg, ev) => { ctx.progress.push(msg); deps.log(`[pass ${pass}] ${msg}`); emit(ev); },
    closeWaits: () => { for (const [key, since] of [...waits]) if (!touched.has(key)) { waits.delete(key); ctx.say(`[pass ${pass}] wait end: ${key} after ${Math.max(0, Math.round((loopMs(deps.now()) - loopMs(since)) / 60_000))} min (since ${since})`, { kind: 'stall-wait-end', reason: waitKindOf(key), wait: key, ...waitSubject(key), since, waitedMin: Math.max(0, Math.round((loopMs(deps.now()) - loopMs(since)) / 60_000)) }); } },
  };
  return ctx;
}

/** What a stalled ticket is waiting for, read from the state (the park reason says it). */
function stuckWhy(s: LoopState, id: string): string {
  const t = s.tickets[id];
  if (!t.implementer) return 'has no implementer';
  if (!t.head) return 'has no candidate (no head recorded)';
  if (!t.pr) return 'is not nominated (no PR)';
  const lastRev = (t.reviews ?? [])[(t.reviews ?? []).length - 1];
  if (lastRev?.verdict === 'changes-requested' && rereadOpen(t, t.head)) return `has changes requested by its reviewer (open: ${countsThrough(t, lastRev.n).open.join(', ') || 'none recorded'}); its implementer reports them fixed with no new head — the same head is read again`;
  if (lastRev?.verdict === 'changes-requested' && (loopSameSha(lastRev.head, t.head) || (!!lastRev.tree && lastRev.tree === t.tree))) return `has changes requested by its reviewer (open: ${countsThrough(t, lastRev.n).open.join(', ') || 'none recorded'}) and no fix yet`;
  if (!reviewOn(t, t.head, t.tree)) return 'has no recorded review on its head';
  const open = t.dependsOn.filter((u) => !ticketMerged(s, u));
  const held = openPointHolds(s, id).map((h) => h.point); // #744: the SAME source as the typed `approval-held` events (a point #691 releases the raiser from is no hold of it)
  const ord = orderOwed(s, id);
  if (held.length) return `is approved but held by open point${held.length > 1 ? 's' : ''} ${held.join(', ')}${ord?.reason === 'upstream-changed' ? ` — and its upstream merged at another head than the one it was built on: ${ord.n} order(s) to rebase sent, no new head yet` : ''}`;
  if (ord) return ord.reason === 'upstream-changed' ? `is approved but its upstream merged at another head than the one it was built on (verdict void) — ${ord.n} order(s) to rebase sent, no new head yet` : `is approved but the forge refuses to merge it (${ord.reason}) — ${ord.n} order(s) sent, no new head yet`;
  return open.length ? `waits for ${open.join(', ')}` : 'is approved but not mergeable (CI or the forge)';
}
/** #715 — a delivery-refusal order outstanding on the ticket's CURRENT head: the implementer owes the next action, not CI. */
function orderOwed(s: LoopState, id: string): { reason: string; n: number; replacing: boolean } | null {
  const t = s.tickets[id];
  const o = s.loop.orders[id];
  return o && t.head && loopSameSha(o.head, t.head) ? { reason: o.reason, n: o.n, replacing: !!o.replacing } : null;
}

/** #724 — has the upstream a recorded approve on its current head? (the CONNECT of its dependents is due only then) */
const upstreamApproved = (s: LoopState, up: string): boolean => { const u = s.tickets[up]; if (!u?.head) return false; const r = recordedVerdictOf(s, up, u.head, u.tree); return r.ok && r.recorded.verdict === 'approve'; };
/** #701 / #771 — whose move it is for ticket `id`, read from the state and the fleet: the turn state (a key of `STATE_RULES`: its actor and its deadline) and the turn in words. */
export function turnClassify(s: LoopState, id: string, live: (ws: string) => boolean): { state: TurnState; turn: string } {
  const t = s.tickets[id];
  const at = (state: TurnState, turn: string): { state: TurnState; turn: string } => ({ state, turn });
  if (!t.implementer || !live(t.implementer)) return at('start', 'the loop (an implementer is to be started)');
  if (!t.head) {
    if (s.loop.nominated?.[id]) return at('nominated-read', 'the loop (reads the nominated head)'); // #724: `fanout nominate` ran, the head is not read yet
    return at('implementing', Object.entries(s.loop.idle).some(([k, v]) => k.startsWith(`nom:${id}:`) && v.wokenAt) ? `the implementer ${t.implementer} (owes a nomination — order sent)` : `the implementer ${t.implementer}`);
  }
  if (!t.pr) {
    const up = t.dependsOn.filter((u) => !ticketMerged(s, u));
    const or = s.loop.openRefused?.[id];
    if ((t.status === 'nominated' || t.status === 'gated') && or && loopSameSha(or.head, t.head)) return at('order', `the implementer ${t.implementer} (push: the forge refuses a PR for this head — ${or.error.slice(0, 80)})`); // #1004
    if (t.status === 'nominated' || t.status === 'gated') return at('open-pr', 'the loop (opens the PR)');
    if (!up.length) return at('nomination', 'the implementer (nomination)');
    const unreviewed = up.filter((u) => !upstreamApproved(s, u));
    const connectTurn = unreviewed.length ? `waits for CONNECT from ${unreviewed.join(', ')} (not reviewed yet)` : `the implementer ${t.implementer} (CONNECT from ${up.join(', ')} is due — upstream approved)`; // #724: the real turn — nothing is owed to an agent whose upstream has no approved head
    return at(unreviewed.length ? 'connect-wait' : 'connect', connectTurn);
  }
  const rv = t.review?.reviewer?.id;
  const last = reviewOn(t, t.head, t.tree);
  if (!last) return rv ? at('review', `the reviewer ${rv}`) : at('review-spawn', 'the loop (spawns the reviewer)');
  if (last.verdict === 'changes-requested') return rereadOpen(t, t.head) && rv ? at('reread', `the reviewer ${rv} (re-reads the unchanged head — new verdict owed)`) : at('corrections', `the implementer ${t.implementer} (corrections)`);
  if (openPointBlocked(s, id)) return at('open-point', 'the implementer / reviewer named by the open point');
  if (t.dependsOn.some((u) => !ticketMerged(s, u))) return at('upstream', 'the upstream ticket');
  const ord = orderOwed(s, id);
  if (ord) { // #715: refused at delivery and told to the implementer — the turn is theirs
    if (ord.replacing) return at('order-replace', 'the loop (a fresh implementer is started on the same branch)');
    const ups = t.dependsOn.map((u) => `${u}@${(s.tickets[u]?.mergedHead ?? '').slice(0, 8) || 'merged'}`).join(', ');
    return at('order', `the implementer ${t.implementer} (${ord.reason === 'upstream-changed' ? `rebase on ${ups}` : `${ord.reason}: merge the target in`} — order ${ord.n} sent)`);
  }
  const cf = s.loop.conflicting?.[id]; // #856: the PR reads CONFLICTING (two readings) and no order is on the head yet (a fresh implementer, a head that moved): the sync is the implementer's, not CI's
  if (cf && cf.n >= 2 && loopSameSha(cf.head, t.head)) return at('order', `the implementer ${t.implementer} (conflicting: merge the target in)`);
  const cr = s.loop.ciRead?.[id]; // #823: a red check on the current head is the IMPLEMENTER's to move — the ladder asks, then replaces; it never parks as « ci owes it »
  if (cr && cr.head === t.head && cr.red.length) return at('ci-red', `the implementer ${t.implementer} (red: ${cr.red.join(', ')} — fix and push)`);
  return at('ci', 'CI / the forge (the loop merges when green)');
}
export const turnOf = (s: LoopState, id: string, live: (ws: string) => boolean): string => turnClassify(s, id, live).turn;
/** #701 — one state line of an active ticket. */
export const stateLineOf = (s: LoopState, id: string, live: (ws: string) => boolean): string => `state ${id}: status=${s.tickets[id].status} head=${s.tickets[id].head ? s.tickets[id].head!.slice(0, 12) : 'none'} — ${stuckWhy(s, id)} — turn: ${turnOf(s, id, live)}`;

/** #823 — one line for the whole run, every pass: per active ticket `T status@head waits <what> <who>` (`813 nominated@4951d842 waits review e990a312 · 814 started@bf168782 waits connect-wait 813`). */
export function passSummaryOf(s: LoopState, live: (ws: string) => boolean): { line: string; tickets: string[] } {
  const tickets = activeTickets(s).map((id) => {
    const t = s.tickets[id];
    const c = turnClassify(s, id, live);
    const open = t.dependsOn.filter((u) => !ticketMerged(s, u));
    const who = c.state === 'start' ? '' : ['upstream', 'connect-wait', 'connect', 'nomination'].includes(c.state) && open.length ? open.join(',') : (/(?:implementer|reviewer) (\S+)/.exec(c.turn)?.[1] ?? '').slice(0, 8);
    const why = c.state === 'start' ? s.loop.startRefused?.[id] : undefined; // #1179
    return `${id} ${t.status}@${t.head ? t.head.slice(0, 8) : 'none'} waits ${c.state}${who ? ` ${who}` : ''}${why ? ` — start refused: ${loopClip(why, 160)}` : ''}`;
  });
  const done = Object.keys(s.tickets).length - tickets.length;
  return { line: `${tickets.length ? tickets.join(' · ') : '(no active ticket)'}${done > 0 ? ` · ${done} merged or parked` : ''}`, tickets };
}

/** #1179 — a member taken back is idle and its turn is gone: give it one, and restart its clocks (the time the run was dead is not its silence — the ladder would replace it, on a fresh worktree). */
async function resumeTaken(deps: LoopDeps, taken: string[]): Promise<void> {
  try { if (await deps.fleet.runPause?.()) return; } catch { return; } // a paused run wakes nobody
  const cur = updateLoopState(deps.home, deps.run, (c) => {
    const s = resetAfterPause(c!, deps.now());
    const mine = (id: string): boolean => taken.includes(s.tickets[id]?.implementer ?? '') || taken.includes(s.tickets[id]?.review?.reviewer?.id ?? '');
    return withLoop(s, { ...s.loop, ladder: Object.fromEntries(Object.entries(s.loop.ladder ?? {}).filter(([id]) => !mine(id))) });
  });
  for (const ws of taken) {
    const ticket = activeTickets(cur).find((id) => cur.tickets[id].implementer === ws || cur.tickets[id].review?.reviewer?.id === ws);
    let failed = '';
    try { await deps.fleet.wake(ws, 'RESUME — this run had stopped and is running again. Your worktree is as you left it, uncommitted changes included. Go on with your task; if nothing is left to do, end your turn.'); }
    catch (e) { failed = e instanceof Error ? e.message : String(e); }
    try { appendEvent(eventsFile(deps.home, deps.run), { kind: 'wake', ...(ticket ? { ticket } : {}), actor: ws, reason: failed ? `resume-failed: ${failed}` : 'taken-back', ts: deps.now(), pass: 0, step: 'start' }, true); } catch { /* the journal is evidence, not a gate */ }
  }
}

export async function runLoop(deps0: LoopDeps): Promise<LoopResult> {
  let passes = 0;
  const deps: LoopDeps = { ...deps0, log: (line) => deps0.log(`${deps0.now()} ${line}`), fleet: wrapFleet(deps0.fleet, { home: deps0.home, run: deps0.run, now: () => deps0.now(), pass: () => passes, state: () => readLoopState(deps0.home, deps0.run) }) }; // #701: every line of the log carries its time; #747: every `fleet.wake` is journaled (`deliver`)
  const waits = new Map<string, string>();
  /** #788 rule 1 — the run is over, whatever the exit: the host stops every member (archived, transcripts and branches kept) and marks the run ended; what it did is journaled (`end` / `release`) and kept in loop.json (`ended`) for the audit's after-end count. Never throws: a host that cannot is said in the journal, the exit stays. */
  let toldExit: number | null = null; // #1014: the exit the process returns — the Avis de fin de boucle says THAT one (a finished run that merged nothing exits 1)
  const endMembers = async (exit: number, reason: string): Promise<void> => {
    if (exit === 4) { // a pause is made to be resumed: the members and their context stay, the run stays open; the beat says « paused on purpose » so the host's reaper leaves it alone
      try { writeBeat(deps.home, deps.run, deps.now(), true); } catch { /* the beat is the host's evidence, not a gate */ }
      try { appendEvent(eventsFile(deps.home, deps.run), { kind: 'end', phase: 'kept', reason: `paused: members kept (${reason})`.slice(0, 200), exit, ts: deps.now(), pass: passes, step: 'finish' }, true); } catch { /* the journal is evidence, not a gate */ }
      return;
    }
    const closePrs = async (): Promise<void> => { // #788 follow-up: a run that ends unmerged leaves no open PR (comment names the run + why; the branches stay)
      const r = await closeRunPrs({ home: deps.home, run: deps.run, at: deps.now(), forge: deps.forge, ...(deps.repoPorts ? { repoPorts: deps.repoPorts } : {}), step: 'finish', pass: passes }, exit, reason);
      if (r.closed.length || r.failed.length) deps.log(`run ended (exit ${exit}): ${r.closed.length} open PR(s) closed, branches kept${r.failed.length ? `; COULD NOT CLOSE ${r.failed.map((f) => `#${f.n}`).join(', ')}` : ''}`);
    };
    if (!deps.fleet.endRun) { await closePrs(); return; }
    let members: Awaited<ReturnType<NonNullable<FleetPort['endRun']>>> = [];
    let failed: string | null = null;
    try { members = await deps.fleet.endRun({ exit: toldExit ?? exit, reason }); } catch (e) { failed = e instanceof Error ? e.message : String(e); }
    const at = deps.now();
    const left = members.filter((m) => m.live).map((m) => m.ws);
    try { appendEvent(eventsFile(deps.home, deps.run), { kind: 'end', phase: 'release', reason: failed ? `release-failed: ${failed}`.slice(0, 200) : reason.slice(0, 200), exit, members: members.length, released: members.filter((m) => m.archived).map((m) => m.ws), left, ts: at, pass: passes, step: 'finish' }, true); } catch { /* the journal is evidence, not a gate */ }
    try { updateLoopState(deps.home, deps.run, (cur) => withLoop(cur!, { ...cur!.loop, ended: { at, exit, members: members.map((m) => ({ ws: m.ws, role: m.role, ticket: m.ticket, dir: m.dir, live: m.live })) } })); } catch { /* an unwritable sidecar must not change the exit */ }
    deps.log(`run over (exit ${exit}): ${members.filter((m) => m.archived).length} member(s) released${left.length ? `, STILL LIVE: ${left.join(', ')}` : ''}${failed ? ` — the host could not release (${failed})` : ''}`);
    await closePrs();
  };
  let lastProgress = loopMs(deps.now());
  const seen = new Map<string, number>();
  const finish = async (exit: LoopResult['exit'], reason?: string): Promise<LoopResult> => {
    const s = readLoopState(deps.home, deps.run) ?? withLoop({ version: STATE_VERSION, run: deps.run, target: deps.options.target, repo: null, tickets: {}, updatedAt: deps.now(), reconciledAt: null });
    try { appendEvent(eventsFile(deps.home, deps.run), { kind: 'end', phase: 'exit', reason: reason ? reason.slice(0, 200) : exit === 0 ? 'all-settled' : 'exit', exit, passes, ts: deps.now(), pass: passes, step: 'finish' }, true); } catch { /* the journal is evidence, not a gate */ }
    const report0 = buildReport(s, await collectCosts(s, (t) => deps.fleet.costOf(t)), s.loop.reconnects);
    const report = s.loop.ciNoReport ? { ...report0, ciNoReport: true as const } : report0; // #929: a criterion read no-report — the report says so first // story 21: the cost per ticket is READ from the transcripts, not left null
    // a finished run with nothing parked exits through the report's own rule (0, or 1 when nothing merged at all)
    toldExit = exit === 0 ? reportExit(report) === 1 ? 1 : 0 : exit;
    await endMembers(exit, reason ?? (exit === 0 ? 'all-settled' : 'exit')); // #788 rule 1: any exit releases the members
    return { exit: exit === 0 ? reportExit(report) === 1 ? 1 : 0 : exit, report, passes, ...(reason ? { reason } : {}) };
  };
  clearEndNotice(deps.home, deps.run); // #1014: a run that starts again has a new end to tell
  const beat = (): void => { try { writeBeat(deps.home, deps.run, deps.now()); } catch { /* the beat is the host's evidence, not a gate */ } };
  if (readLoopState(deps.home, deps.run)) beat(); // #1179: a crash's stale beat must not let the host's reaper re-release the members being taken back
  { // #788 / #1179: a run led again. A crash leaves no `ended` mark (and may leave no state): the host is always asked to reopen (a no-op on an open run) and to take back the members of the unfinished tickets that are not live
    const prior = readLoopState(deps.home, deps.run);
    const back = !prior ? [] : activeTickets(prior).flatMap((id) => {
      const t = prior.tickets[id];
      return [prior.loop.orders[id]?.replacing ? null : t.implementer, t.review?.reviewer?.id].filter((ws): ws is string => !!ws && !deps.fleet.live(ws));
    });
    try { await deps.fleet.beginRun?.(back); } catch (e) { deps.log(`could not reopen the run on the host: ${e instanceof Error ? e.message : String(e)}`); }
    const taken = back.filter((ws) => deps.fleet.live(ws));
    if (back.length) deps.log(`run led again: ${taken.length}/${back.length} released member(s) taken back${taken.length ? `: ${taken.join(', ')}` : ''}`);
    if (taken.length) await resumeTaken(deps, taken);
    if (prior?.loop.ended) updateLoopState(deps.home, deps.run, (cur) => { const { ended: _e, ...rest } = cur!.loop; return withLoop(cur!, rest); });
  }
  /** #823 — why the NEXT pass starts: the first one, the poll deadline, or what the signal saw (`mail #N`, `2 records of a member`), with when it landed (the audit's mail → pass delay) */
  let wake: { why: 'start' | 'poll' | 'signal'; trigger: string; since: number | null } = { why: 'start', trigger: 'start', since: null };
  /** #823 — the sleep between two passes: `pollMs` at most, ended at once by new mail / a member's journal record (when the port has a signal). */
  let signalOk = true;
  const rest = async (): Promise<void> => {
    const until = new Date(loopMs(deps.now()) + deps.options.pollMs).toISOString().slice(11, 19);
    deps.log(`sleeping until ${until}Z (poll)${deps.signal && signalOk ? ' or next mail' : ''}`);
    const r = await nap({ sleep: (ms) => deps.sleep(ms), ...(deps.signal && signalOk ? { signal: deps.signal } : {}), pollMs: deps.options.pollMs, ...(deps.options.napCheckMs !== undefined ? { checkMs: deps.options.napCheckMs } : {}), ...(deps.options.napBurstMs !== undefined ? { burstMs: deps.options.napBurstMs } : {}) });
    if (r.by === 'signal') {
      let since: number | null = null;
      try { since = deps.signal?.since?.() ?? null; } catch { /* unknown */ }
      wake = { why: 'signal', trigger: r.token, since };
      deps.log(`woken after ${(r.afterMs / 1000).toFixed(0)}s by ${r.token} (poll sleep is ${Math.round(deps.options.pollMs / 1000)}s)`);
    } else {
      wake = { why: 'poll', trigger: 'poll', since: null };
      if (r.by === 'broken') { signalOk = false; deps.log(`wake signal unreadable (${r.error.slice(0, 120)}): back to the ${Math.round(deps.options.pollMs / 1000)}s poll`); }
    }
  };
  /** #823 — the start line of EVERY pass, with its reason */
  const passStart = (pass: number): void => { deps.log(`pass ${pass} start — ${wake.why === 'start' ? 'first pass' : wake.trigger}`); };
  /** #823 — the end of EVERY pass, changed or not: one summary line (each ticket: state, head, what it waits on, who), the end line (duration, gh/git calls + times, slowest step), and the same numbers as a typed `pass` event. */
  const passDone = (timer: PassTimer, pass: number, ctx: LoopCtx): void => {
    const end = loopMs(deps.now());
    const calls = deps.calls?.snapshot() ?? null;
    let sum: ReturnType<typeof passSummaryOf> | null = null;
    try { const cur = readLoopState(deps.home, deps.run); if (cur) sum = passSummaryOf(cur, (ws) => deps.fleet.live(ws)); } catch { /* a summary is never a gate */ }
    if (sum) deps.log(`pass ${pass} state — ${sum.line}`);
    deps.log(timer.line(pass, end, calls));
    const slow = timer.slowest();
    try {
      ctx.event({ kind: 'pass', reason: wake.why, ms: end - timer.startMs, ...(calls ? { gh: calls.gh.n, ghMs: calls.gh.ms, git: calls.git.n, gitMs: calls.git.ms } : {}), ...(slow ? { slowest: slow.step, slowestMs: slow.ms } : {}), ...(wake.why === 'signal' ? { trigger: wake.trigger, ...(wake.since !== null ? { delayMs: Math.max(0, timer.startMs - wake.since) } : {}) } : {}), ...(sum ? { tickets: sum.tickets } : {}) });
    } catch { /* the journal is evidence, not a gate */ }
    try { deps.onPass?.({ pass, ms: end - timer.startMs, steps: timer.steps }); } catch { /* an observer never ends the loop */ }
  };
  beat();
  const beatTimer = setInterval(beat, 60_000); // a pass can wait minutes on a plan agent: the loop says it lives meanwhile
  beatTimer.unref();
  try {
  try { // #977: a Boucle différée holds BEFORE the first pass — no plan agent, no member, no PR until every condition holds (the stall clock starts at the release)
    const cur = readLoopState(deps.home, deps.run);
    const held = resolveDeferral({ home: deps.home, run: deps.run, ...(deps.options.notBefore ? { notBefore: deps.options.notBefore } : {}), ...(deps.options.afterClosed ? { afterClosed: deps.options.afterClosed } : {}), now: () => deps.now(), log: (l) => deps.log(l) }, !!cur && (!!cur.plan || Object.keys(cur.tickets).length > 0));
    if (held && !held.d.released) { await awaitDeferral({ home: deps.home, run: deps.run, d: held.d, resumed: held.resumed, forge: deps.forge, now: () => deps.now(), sleep: (ms) => deps.sleep(ms), log: (l) => deps.log(l), ...(deps.options.deferCheckMs !== undefined ? { checkMs: deps.options.deferCheckMs } : {}) }); lastProgress = loopMs(deps.now()); }
  } catch (e) {
    if (e instanceof SeatRefusal) { deps.log(`refused ${e.message}`); try { appendEvent(eventsFile(deps.home, deps.run), { kind: 'end', phase: 'refused', reason: e.message.slice(0, 200), ts: deps.now(), pass: passes, step: 'refusal' }, true); } catch { /* the journal is evidence, not a gate */ } return await finish(2, e.message); }
    throw e;
  }
  for (;;) {
    passes++;
    beat();
    const timer = new PassTimer(loopMs(deps.now()));
    deps.calls?.reset();
    passStart(passes);
    for (const p of allPorts(deps)) { p.git.beginPass?.(); p.forge.beginPass?.(); } // #823: what the ports read of the world in the last pass is forgotten; within this one it is read once
    try { const cur = readLoopState(deps.home, deps.run); if (cur) for (const p of allPorts(deps)) p.forge.prefetch?.(activeTickets(cur).flatMap((id) => (typeof cur.tickets[id].pr === 'number' && portsOf(deps, cur, id).forge === p.forge ? [cur.tickets[id].pr as number] : []))); } catch { /* a prefetch is a speed-up, never a gate */ } // #823: every open PR of the run is read at once
    if (deps.signal && signalOk) { try { await deps.signal.mark(); } catch (e) { signalOk = false; deps.log(`wake signal unreadable (${(e instanceof Error ? e.message : String(e)).slice(0, 120)}): back to the ${Math.round(deps.options.pollMs / 1000)}s poll`); } } // what is already there is THIS pass's to read; what lands after ends the nap
    const ctx = newCtx(deps, passes, seen, waits);
    reportJournalGap(deps, passes);
    try {
      ctx.step = 'pause';
      const gate = await hostPauseGate(ctx); // the HOST's pause of the run: every member is frozen, so the loop does nothing this pass and its stall clock does not run
      if (gate === 'paused') {
        lastProgress = loopMs(deps.now());
        holdClocks(ctx); // #771: every member is frozen — no ticket's deadline runs while the host's Pause lasts
        syncEvents(eventsFile(deps.home, deps.run));
        passDone(timer, passes, ctx);
        if (passes >= deps.options.maxPasses) return await finish(4, 'paused by the host: pass limit');
        await rest();
        continue;
      }
      if (gate === 'resumed') lastProgress = loopMs(deps.now());
      let cut = false; // a paused run skips the rest of the steps: no wait is judged ended then
      for (const step of LOOP_STEPS) {
        ctx.step = step;
        const t0 = loopMs(deps.now());
        try { await LOOP_STEP_FNS[step](ctx); } finally { timer.step(step, loopMs(deps.now()) - t0); }
        // a paused run (decision 8: the same check red on several PRs, or a pause set by hand) starts, merges and answers nothing more until it is resumed
        if (step === 'reconcile' || step === 'ci') { const cur = readLoopState(deps.home, deps.run); if (cur && pausedOf(cur)) { cut = true; break; } }
      }
      ctx.step = 'waits';
      if (!cut) ctx.closeWaits();
    } catch (e) {
      if (e instanceof SeatRefusal) { ctx.step = 'refusal'; ctx.say(`refused ${e.message}`, { kind: 'end', phase: 'refused', reason: e.message.slice(0, 200) }); syncEvents(eventsFile(deps.home, deps.run)); return await finish(2, e.message); }
      throw e;
    }
    ctx.step = 'pass-end';
    passDone(timer, passes, ctx);
    if (ctx.progress.length || ctx.busy) lastProgress = loopMs(deps.now());
    const s = ctx.st();
    const every = deps.options.stateEvery ?? DEFAULT_STATE_EVERY;
    if (every > 0 && passes % every === 0 && !ctx.finished) for (const id of activeTickets(s)) ctx.say(`[pass ${passes}] ${stateLineOf(s, id, (ws) => deps.fleet.live(ws))}`, { kind: 'state', ticket: id, reason: 'periodic', status: s.tickets[id].status, ...(s.tickets[id].head ? { head: head12(s.tickets[id].head) } : {}), why: stuckWhy(s, id).slice(0, 160), turn: turnOf(s, id, (ws) => deps.fleet.live(ws)).slice(0, 120) }); // #701: where each ticket stands, whatever the notes' dedupe
    // #655: an automatic pause is waited out (the wait is progress, never a stall); only a pause set by hand ends the run
    if (pausedOf(s)?.auto) { ctx.step = 'pause-watch'; await stepPauseWatch(ctx); lastProgress = loopMs(deps.now()); if (!pausedOf(ctx.st())) { syncEvents(eventsFile(deps.home, deps.run)); continue; } }
    else if (pausedOf(s)) { syncEvents(eventsFile(deps.home, deps.run)); return await finish(4, `paused: ${pausedOf(s)!.reason}`); }
    syncEvents(eventsFile(deps.home, deps.run)); // the pass boundary: what this pass journaled is on the disk
    if (ctx.finished) return await finish(parkedTickets(s).length ? 3 : 0);
    const stalled = loopMs(deps.now()) - lastProgress > deps.options.stallMs;
    if (stalled || passes >= deps.options.maxPasses) {
      const reason = stalled ? `stalled ${Math.round(deps.options.stallMs / 60_000)} min: ${activeTickets(s).map((id) => `${id} ${stuckWhy(s, id)}`).join('; ')}` : `pass limit ${deps.options.maxPasses}`;
      for (const id of activeTickets(s)) { if (ticketParked(ctx.st(), id)) continue; /* parked behind an upstream of this very loop: its cascade event says so */ ctx.update((x) => (ticketParked(x, id) ? x : parkTicket(x, id, { cause: 'situation', reason }, deps.now()))); ctx.event({ kind: 'park', ticket: id, reason: stalled ? 'stalled' : 'pass-limit', cause: 'situation', actor: 'a person' }); }
      ctx.step = 'end';
      ctx.say(`ending: ${reason}; the unfinished tickets are parked`, { kind: 'end', phase: 'stopped', reason: stalled ? 'stalled' : 'pass-limit', parked: activeTickets(s).length });
      syncEvents(eventsFile(deps.home, deps.run));
      return await finish(3, reason);
    }
    await rest();
  }
  } catch (e) { // #788 rule 1: a loop that dies (an unexpected throw, a kill) still releases its members; the error goes on
    if (!(e instanceof LoopKilled)) await endMembers(1, `crashed: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  } finally { clearInterval(beatTimer); }
}
