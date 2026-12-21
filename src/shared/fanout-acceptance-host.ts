// #515 — the HOST half of the forced acceptance flow (the `/fanoutAcceptance` socket route): spawn the ticket's `accept-` writer, post the freeze status. Pure of Electron: the app's spawn
// and bus come in as `deps` (src/main/fanout-acceptance-wiring.ts), so the rig and the tests drive this very function. Decisions on the state: src/shared/fanout-acceptance.ts.
import {
  FanoutStateError, assertRunId, readState, stateFile, updateState, type FanoutState,
} from './fanout-state.ts';
import { readRepoFacts } from './fanout-harness-facts.ts';
import { resolveHarness, type RepoFacts, type ResolvedHarness } from './fanout-harness.ts';
import { dispatchReview, type ReviewHostDeps, type ReviewHostResult } from './fanout-review-host.ts';
import { dispatchContractPlan, dispatchContractPlanRelease } from './fanout-contract-plan-host.ts';
import { dispatchPlan, dispatchPlanRelease, type PlanHostDeps, type PlanHostResult } from './fanout-plan-host.ts';
import { startRun, type StartDeps, type StartResult } from './fanout-start.ts';
import type { EndedMember } from './fanout-loop-ports.ts';
import { endRunMembers } from './fanout-loop-reaper.ts';
import { sendEndNotice, type EndHow, type NoticeOutcome } from './fanout-loop-end-notice.ts';
import { acceptanceBranch, acceptorBrief, acceptorName, amendedStatusText, claimAcceptor, frozenRecipients, frozenStatusText, settleAcceptor } from './fanout-acceptance.ts';

/** #747 — what the member reads first in an order delivered as its prompt: this is NOT mail (nothing to check, nothing to ack). */
export const ORDER_PROMPT_HEADER = '[loop order — delivered in this prompt, not by mail: no `orchestra bus check`, no ack; act on it now]';
export const ORDER_TEXT_MAX = 20_000;

export interface AcceptanceHostDeps {
  home: string;
  now: () => string;
  /** Does `id` name a live workspace? (the run's coordinator owns the writer; an unknown run id falls back to the caller.) */
  isWorkspace: (id: string) => boolean;
  /** The checkout the writer works in: the ticket's implementer's repo, else the repo matching the state's `owner/name`, else the caller's. undefined = let the spawn inherit. */
  repoPath: (i: { run: string; ticket: string; from?: string; repo: string | null; implementer: string | null }) => string | undefined;
  /** #682 — the plan agent's read-only checkouts of the target repos (see PlanHostDeps.checkouts). */
  checkouts?: PlanHostDeps['checkouts'];
  /** The agent spawn route (`dispatchAgentSpawnRequest`): the role table pins the model from the name's `accept-` prefix. */
  spawn: (i: { from?: string; name: string; task: string; repoPath?: string }) => Promise<{ ok: boolean; id?: string; error?: string }>;
  /** #538 — the facts the harness discovery reads, from the TARGET ref of the repo at `repoPath` (null = cannot inspect). Default: git on that path (fanout-harness-facts.ts). */
  repoFacts?: (repoPath: string | undefined, target: string) => RepoFacts | null;
  /** #554 (review T3 m1) — the workspaces the run's owner spawned (direct children): the bus/host-side first-spawn signal, beside the state-side one. Absent = none known. */
  childrenOf?: (run: string) => string[];
  /** #554 — re-render the verified-fanout skill of these workspaces from their run's switches (the coordinator that just set them reads the text without a restart). Absent = nothing to refresh. */
  refreshSkills?: (ids: string[]) => Promise<string[]>;
  /** #588 — production: re-proves the caller of op `review` against the session-key registry (see ReviewHostDeps). */
  verifyCaller?: ReviewHostDeps['verifyCaller'];
  /** #724 — is the run led by the loop (its coordinator is a no-agent workspace)? Words the reviewer's brief (see ReviewHostDeps). */
  isLoopRun?: ReviewHostDeps['isLoopRun'];
  /** #588 — is this workspace alive (exists and is not archived)? Absent = `isWorkspace`: the review host wakes a LIVE reviewer and replaces a dead one. */
  isLive?: (id: string) => boolean;
  /** idle-rule — ms since this workspace went idle (its status is idle; the host's idle clock); null = running / waiting / unknown. Absent = the `live` op reports no idle times and the loop's idle rule never fires. */
  idleMs?: (id: string) => number | null;
  /** #756 rule 3 — HOW the last `idleMs` reading was reached: `ended-running` = the row says `running` but the SDK session's own turn ended, no turn is in flight and the stream has been silent (a stale dot). null = the plain `idle` status. Absent = never reported. */
  idleVia?: (id: string) => 'ended-running' | null;
  /** #731 — epoch ms the workspace's last turn STARTED (the host's `lastTurnStartAt`), null = never / unknown. Absent = the `live` op reports no turn starts and the loop reads "unknown" (the pre-#731 rule). */
  turnStartMs?: (id: string) => number | null;
  /** #747 case 3 — why this workspace counts as WORKING though its session reads idle: `process` (a background shell job / a tool process tree of its CLI, or a background task the SDK session owns); null = nothing running or unknown. #756 rule 2: a container is NOT work — the host no longer says `container` (a port that still does is read as nothing running). Absent = the `live` op reports no `working`. */
  workingBy?: (id: string) => Promise<'process' | 'container' | null> | 'process' | 'container' | null;
  /** #747 cases 1 + 4 — start a turn of this member's session with `text` AT ONCE: no lot, no ack, no wake throttle (the bus's wake is once per 5 min and its message sits behind an unacked lot). `held` = accepted, behind the Admission hold, delivered on release. Absent = op `order` is not wired (the loop falls back to the bus). */
  deliverOrder?: (id: string, text: string) => Promise<'sent' | 'held' | 'failed'>;
  /** #774 rule 4 — has `id` ACKED the lot holding bus message `seq` (its cursor in that message's run reached it)? null = unknown. Absent = the `live` op reports no `acked` and the loop keeps the pre-#774 time window. */
  ackedSeq?: (id: string, seq: number) => boolean | null;
  /** #753 rule 2 — how many attributed containers (the relay's `orchestra.ws` label) this workspace holds; null = unknown. Absent = the `live` op reports no `containers`. */
  containersOf?: (id: string) => number | null;
  /** #731 — the text of the workspace's last answer (read from its transcript), null = none / unreadable. Absent = op `last-answer` answers null. */
  lastAnswerOf?: (id: string) => string | null;
  /** #587 PR B — `fanout start`: is this implementer workspace live (exists, not archived)? Absent = `start` is not wired in this host. */
  implementerLive?: (id: string) => boolean;
  /** #587 PR B — the implementer spawn of `fanout start` (the ONLY door `handSpawnRefusal` leaves open for an `impl-` name of a seatRecords run). */
  spawnImplementer?: (i: { from: string; name: string; task: string; repoPath?: string; baseBranch?: string; reuseBranch?: boolean }) => Promise<{ ok: boolean; id?: string; branch?: string; held?: { since: number }; error?: string }>;
  /** #587 PR B — did the host vouch `id` with this session key (the live session of that workspace)? Absent = nobody is vouched and `start` is refused. */
  vouches?: (id: string, key: string | undefined) => boolean;
  /** #587 PR B — see StartDeps.orphanImplementer. */
  orphanImplementer?: StartDeps['orphanImplementer'];
  /** #599 — see StartDeps.worktreeRepo / refExists: which repository the implementers' worktrees are in, and whether the run target resolves there. */
  worktreeRepo?: StartDeps['worktreeRepo'];
  /** #683 — see StartDeps.prepareTicketBranch. */
  prepareTicketBranch?: StartDeps['prepareTicketBranch'];
  refExists?: StartDeps['refExists'];
  /** #614 — the on-disk Claude Code transcript directory of a workspace (its pinned account's config dir + the mangled worktree path), null = unknown workspace. Absent = op `transcripts` is not wired. */
  transcriptDirOf?: (id: string) => string | null;
  /** #629 / #628 — archive a workspace (the app's `archiveWorkspace`): ops `plan-release` (the plan agent once its plan is accepted) and `release` (a ticket's implementer the Boucle replaces). Absent = those ops are not wired. */
  archive?: (id: string) => Promise<void>;
  /** #788 rule 1 — mark the run ENDED on the bus (the wake sweep reads it: mail of a closed run wakes nobody) / open it again for a rerun. Absent = the run is not marked (the members are still archived). */
  closeRun?: (run: string) => void;
  reopenRun?: (run: string) => void;
  /** #1014 — the live workspace that launched the run's Boucle (its parent); null = none. Absent = no Avis de fin de boucle is sent from this host. */
  parentOf?: (run: string) => string | null;
  /** Post a bus status to `to` (in ITS run); throws when it cannot. */
  post: (i: { to: string; sender: string; body: string }) => void;
}

export type AcceptanceHostResult =
  | { ok: true; op: 'spawn'; id: string; name: string }
  | { ok: true; op: 'skills'; refreshed: string[] }
  | { ok: true; op: 'children'; children: string[] }
  | Extract<ReviewHostResult, { ok: true }> // #588: `fanout review`
  | { ok: true; op: 'start'; result: StartResult }
  | { ok: true; op: 'live'; live: string[]; idle?: Record<string, number>; turns?: Record<string, number>; working?: Record<string, string>; via?: Record<string, string>; containers?: Record<string, number>; acked?: Record<string, boolean> } // #774: `acked` = per asked `seqs` entry, did the member ack the lot holding that order; #614: which of the asked workspaces are alive (exist, not archived); idle-rule / #731 / #747: their idle ms, last turn start, and why the host counts one as working
  | { ok: true; op: 'transcripts'; dirs: Record<string, string | null> } // #614: where each asked workspace's transcripts are
  | { ok: true; op: 'last-answer'; answers: Record<string, string | null> } // #731: what each asked workspace last said (the loop's one explicit re-order quotes it)
  | { ok: true; op: 'order'; delivered: Record<string, string> } // #747: per asked workspace — `sent` | `held` | `failed` | `dead` (not live) | `refused` (not a member of the run)
  | { ok: true; op: 'end'; members: EndedMember[]; closed: boolean } // #788: every member of the ended run, archived (or not), and whether the bus run is marked ended
  | { ok: true; op: 'notice'; outcome: NoticeOutcome } // #1014: the Avis de fin de boucle of a `fanout run` refused before any loop existed
  | { ok: true; op: 'begin'; reopened: boolean } // #788: the run is led again
  | { ok: true; op: 'release'; released: string[] } // #628: the implementers archived (the Boucle replaces them)
  | Extract<PlanHostResult, { ok: true }> // #604: `fanout plan`
  | { ok: true; op: 'frozen' | 'amended'; notified: string[]; failed: Array<{ id: string; error: string }>; note?: string }
  | { ok: false; error: string };

/** #1014 — the Avis de fin de boucle of THIS host (null = not wired); the reaper in the app builds the same one. */
export function noticeOf(deps: Pick<AcceptanceHostDeps, 'home' | 'now' | 'parentOf' | 'post'>): ((run: string, how: EndHow) => NoticeOutcome) | undefined {
  const parentOf = deps.parentOf;
  return parentOf ? (run, how) => sendEndNotice({ home: deps.home, now: deps.now, parentOf, post: deps.post }, run, how) : undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** #538 — DECLARED in the state, else DISCOVERED on the target ref (never the implementer's worktree), else none. The facts are only read when nothing is declared; a failed read never blocks the spawn. */
function harnessFor(state: FanoutState, repoPath: string | undefined, deps: AcceptanceHostDeps): ResolvedHarness {
  const declared = resolveHarness(state.harness, null);
  if (declared.source === 'declared') return declared;
  let facts: RepoFacts | null = null;
  try { facts = (deps.repoFacts ?? readRepoFacts)(repoPath, state.target); } catch { /* unreadable = not inspected */ }
  return resolveHarness(null, facts);
}

export async function dispatchFanoutAcceptance(input: Record<string, unknown>, deps: AcceptanceHostDeps): Promise<AcceptanceHostResult> {
  try {
    const run = assertRunId(str(input.run) ?? '');
    if (input.op === 'children') { // #554 (review T3 delta m1): a custom `--run <id>` is no workspace — its owner is the caller (`from`)
      const owner = deps.isWorkspace(run) ? run : (str(input.from) && deps.isWorkspace(str(input.from)!) ? str(input.from)! : null);
      return { ok: true, op: 'children', children: owner && deps.childrenOf ? deps.childrenOf(owner) : [] };
    }
    if (input.op === 'skills') { // #554: `state init|set --switch` asks the host to re-render the caller's (and the run owner's) skill from the switches it just wrote
      const ids = [...new Set([str(input.from), deps.isWorkspace(run) ? run : undefined].filter((x): x is string => !!x && deps.isWorkspace(x)))];
      return { ok: true, op: 'skills', refreshed: deps.refreshSkills ? await deps.refreshSkills(ids) : [] };
    }
    if (input.op === 'review') return await dispatchReview(input, deps); // #588: spawn / wake / replace the ticket's reviewer (src/shared/fanout-review-host.ts)
    if (input.op === 'plan') return await dispatchPlan(input, deps); // #604: spawn (or adopt) the single-use plan agent (src/shared/fanout-plan-host.ts)
    if (input.op === 'contract-plan') return await dispatchContractPlan(input, deps); // #733: spawn (or adopt) the single-use agent that answers a contract point (src/shared/fanout-contract-plan-host.ts)
    if (input.op === 'contract-plan-release') return await dispatchContractPlanRelease(input, deps);
    if (input.op === 'plan-release') return await dispatchPlanRelease(input, deps); // #629: archive the plan agent once its plan is accepted
    if (input.op === 'start') { // #587 PR B: launch the implementers of the plan (every refusal is a SeatRefusal: its message starts with [name])
      if (!deps.implementerLive || !deps.spawnImplementer) return { ok: false, error: 'this host does not launch implementers (fanout start is not wired)' };
      const spawnImplementer = deps.spawnImplementer;
      const caller = str(input.from);
      const vouched = !!caller && !!deps.vouches && deps.vouches(caller, str(input.key)); // the caller is the coordinator only on the HOST's word, not on an env id
      const result = await startRun(run, vouched ? caller : undefined, { orphanImplementer: deps.orphanImplementer, prepareTicketBranch: deps.prepareTicketBranch, worktreeRepo: deps.worktreeRepo, refExists: deps.refExists, home: deps.home, now: deps.now, implementerLive: deps.implementerLive, repoPath: ({ run: r, ticket: tk, repo }) => deps.repoPath({ run: r, ticket: tk, from: str(input.from), repo, implementer: null }), spawn: spawnImplementer });
      return { ok: true, op: 'start', result };
    }
    if (input.op === 'notice') { // #1014: the command was refused before any loop existed (no state, no run to end): it tells its launcher itself, with the refusal's reason — the run's coordinator's call, vouched like `end`
      const caller = str(input.from);
      if (!caller || caller !== run || !deps.vouches || !deps.vouches(caller, str(input.key))) return { ok: false, error: `[notice-caller] the host could not vouch that the caller is the run's coordinator (${run})` };
      const send = noticeOf(deps);
      if (!send) return { ok: false, error: 'this host does not send end notices (notice is not wired)' };
      return { ok: true, op: 'notice', outcome: send(run, { kind: 'refused', reason: typeof input.reason === 'string' ? input.reason : 'refused' }) };
    }
    if (input.op === 'end' || input.op === 'begin' || input.op === 'live' || input.op === 'transcripts' || input.op === 'release' || input.op === 'last-answer' || input.op === 'order') { // #614: the Boucle's two host-only facts. Read-only, but still the run's coordinator's: vouched by the host like `start`, and only for workspaces of THIS run's state
      const caller = str(input.from);
      if (!caller || caller !== run || !deps.vouches || !deps.vouches(caller, str(input.key))) return { ok: false, error: `[${input.op}-caller] the host could not vouch that the caller is the run's coordinator (${run})` };
      const asked = Array.isArray(input.ids) ? (input.ids as unknown[]).filter((x): x is string => typeof x === 'string') : [];
      const ofRun = new Set(Object.values(readState(stateFile(deps.home, run))?.tickets ?? {}).flatMap((t) => [t.implementer, t.review?.reviewer?.id, ...(t.review?.briefs ?? []).map((b) => b.reviewer)].filter((x): x is string => !!x)));
      const ids = asked.filter((id) => ofRun.has(id));
      if (input.op === 'begin') { // #788: a rerun of the run: it is open again before anything is started
        if (deps.reopenRun) deps.reopenRun(run);
        return { ok: true, op: 'begin', reopened: !!deps.reopenRun };
      }
      if (input.op === 'end') { // #788 rule 1: the loop's run is over (any exit but a pause) — every member recorded in the state is stopped (archived: transcript and branch stay), then the run is marked ended on the bus
        if (!deps.archive) return { ok: false, error: 'this host does not archive agents (end is not wired)' };
        const how: EndHow = { kind: 'exit', exit: typeof input.exit === 'number' && Number.isInteger(input.exit) ? input.exit : null, reason: typeof input.reason === 'string' ? input.reason : '' }; // #1014: the loop says how it ended; a pause (4) never calls `end`
        const r = await endRunMembers(run, { home: deps.home, isLive: deps.isLive ?? deps.isWorkspace, archive: deps.archive, transcriptDirOf: deps.transcriptDirOf, closeRun: deps.closeRun, notice: noticeOf(deps) }, how);
        return { ok: true, op: 'end', members: r.members, closed: r.closed };
      }

      if (input.op === 'release') { // #628: only an IMPLEMENTER of this run's state (idle-rule: or a ticket's recorded REVIEWER), only a live one: its branch stays, `fanout start` puts a fresh agent on it
        if (!deps.archive) return { ok: false, error: 'this host does not archive agents (release is not wired)' };
        const impls = new Set(Object.values(readState(stateFile(deps.home, run))?.tickets ?? {}).flatMap((t) => [t.implementer, t.review?.reviewer?.id]).filter((x): x is string => !!x));
        const live = deps.isLive ?? deps.isWorkspace;
        const released: string[] = [];
        for (const id of ids.filter((x) => impls.has(x) && live(x))) { await deps.archive(id); released.push(id); }
        return { ok: true, op: 'release', released };
      }
      if (input.op === 'live') {
        const live = deps.isLive ?? deps.isWorkspace;
        const alive = ids.filter((id) => live(id));
        const idle = deps.idleMs ? Object.fromEntries(alive.flatMap((id) => { const ms = deps.idleMs!(id); return ms === null || !Number.isFinite(ms) ? [] : [[id, Math.max(0, Math.round(ms))]]; })) : null; // idle-rule
        const turns = deps.turnStartMs ? Object.fromEntries(alive.flatMap((id) => { const ms = deps.turnStartMs!(id); return ms === null || !Number.isFinite(ms) ? [] : [[id, Math.round(ms)]]; })) : null; // #731
        // #747 case 3: of the members the idle clock reads idle, the ones the host sees working (a background job; #756: a container is not work) — asked only for those: it is a probe of the member's process table
        const working: Record<string, string> = {};
        if (deps.workingBy && idle) for (const id of alive) { if (idle[id] === undefined) continue; try { const w = await deps.workingBy(id); if (w) working[id] = w; } catch { /* unknown is never "working" */ } }
        const containers = deps.containersOf ? Object.fromEntries(alive.flatMap((id) => { const n = deps.containersOf!(id); return n === null || !Number.isFinite(n) ? [] : [[id, n]]; })) : null; // #753 rule 2
        const via = deps.idleVia && idle ? Object.fromEntries(alive.flatMap((id) => (idle[id] !== undefined && deps.idleVia!(id) === 'ended-running' ? [[id, 'ended-running']] : []))) : null; // #756 rule 3
        const seqs = typeof input.seqs === 'object' && input.seqs !== null && !Array.isArray(input.seqs) ? (input.seqs as Record<string, unknown>) : {};
        const acked = deps.ackedSeq ? Object.fromEntries(alive.flatMap((id) => { const q = seqs[id]; if (typeof q !== 'number' || !Number.isInteger(q) || q <= 0) return []; try { const a = deps.ackedSeq!(id, q); return a === null ? [] : [[id, a]]; } catch { return []; } })) : null; // #774 rule 4: the receipt, read from the bus
        return { ok: true, op: 'live', live: alive, ...(acked && Object.keys(acked).length ? { acked } : {}), ...(idle ? { idle } : {}), ...(via && Object.keys(via).length ? { via } : {}), ...(turns ? { turns } : {}), ...(deps.workingBy ? { working } : {}), ...(containers ? { containers } : {}) };
      }
      if (input.op === 'order') { // #747: the loop's order, in the member's PROMPT. Only a LIVE member of this run's state; the text is the loop's own rendered order (never read from a file or the mail).
        if (!deps.deliverOrder) return { ok: false, error: 'this host does not deliver orders in a prompt (order is not wired)' };
        const text = typeof input.text === 'string' ? input.text : '';
        if (!text.trim() || text.length > ORDER_TEXT_MAX) return { ok: false, error: `[order-text] an order is 1..${ORDER_TEXT_MAX} characters` };
        const live = deps.isLive ?? deps.isWorkspace;
        const delivered: Record<string, string> = {};
        for (const id of asked) delivered[id] = !ofRun.has(id) ? 'refused' : !live(id) ? 'dead' : await deps.deliverOrder(id, `${ORDER_PROMPT_HEADER}\n${text}`).catch(() => 'failed' as const);
        return { ok: true, op: 'order', delivered };
      }
      if (input.op === 'last-answer') { // #731: what the agent last said, for the loop's one explicit re-order
        return { ok: true, op: 'last-answer', answers: Object.fromEntries(ids.map((id) => [id, deps.lastAnswerOf?.(id) ?? null])) };
      }
      if (!deps.transcriptDirOf) return { ok: false, error: 'this host does not report transcript directories' };
      return { ok: true, op: 'transcripts', dirs: Object.fromEntries(ids.map((id) => [id, deps.transcriptDirOf!(id)])) };
    }
    const ticket = str(input.ticket);
    if (!ticket) return { ok: false, error: 'missing ticket' };
    const from = str(input.from);
    const file = stateFile(deps.home, run);
    if (input.op === 'spawn') {
      const name = acceptorName(ticket);
      // Claim the slot under the state lock BEFORE spawning: two concurrent `state set` calls spawn ONE writer.
      let spec = '';
      const claimed = updateState(file, (cur) => {
        if (!cur) throw new FanoutStateError(`no fanout state for run ${run}`);
        const next = claimAcceptor(cur, ticket, name, deps.now(), { replace: input.replace === true });
        spec = next.tickets[ticket].spec ?? '';
        return next;
      });
      const t = claimed.tickets[ticket];
      const parent = deps.isWorkspace(run) ? run : from;
      // the writer exists once the spawn answered: losing its id (a lock timeout…) would strand the ticket, so the write is retried
      const settle = (r: { id: string } | { error: string }): void => {
        for (let k = 0; ; k++) {
          try { updateState(file, (cur) => (cur ? settleAcceptor(cur, ticket, r, deps.now()) : cur as never)); return; } catch (e) { if (k >= 3) throw e; }
        }
      };
      let res: Awaited<ReturnType<AcceptanceHostDeps['spawn']>>;
      try {
        const repoPath = deps.repoPath({ run, ticket, from, repo: claimed.repo, implementer: t.implementer });
        const task = acceptorBrief({ run, ticket, spec, repo: claimed.repo, target: claimed.target, harness: harnessFor(claimed, repoPath, deps) });
        res = await deps.spawn({ ...(parent ? { from: parent } : {}), name, task, repoPath });
      } catch (e) {
        res = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      if (!res.ok || !res.id) { const error = res.error ?? 'spawn failed'; settle({ error }); return { ok: false, error: `could not spawn the writer: ${error}` }; }
      settle({ id: res.id });
      return { ok: true, op: 'spawn', id: res.id, name };
    }
    if (input.op === 'frozen' || input.op === 'amended') {
      const state = readState(file);
      const t = state?.tickets[ticket];
      if (!state || !t) return { ok: false, error: `ticket ${ticket} is not in the fanout state of run ${run}` };
      if (!t.acceptance) return { ok: false, error: `${ticket}: nothing is frozen yet` };
      const writer = t.accept?.acceptor?.id ?? null;
      const retro = Array.isArray(input.to) ? (input.to as unknown[]).filter((x): x is string => typeof x === 'string') : null; // a recipient recorded after the freeze: the recorded status goes to those ids only
      if (!retro && from && from !== writer && from !== run) return { ok: false, error: `${from} is neither ${ticket}'s writer nor the run's coordinator: the freeze status is not posted on its word` };
      const last = t.acceptance.amendments.at(-1);
      const where = { run, ticket, files: Object.keys(t.acceptance.files), branch: t.acceptance.source.branch ?? acceptanceBranch(run), head: t.acceptance.source.head };
      const body = input.op === 'amended' && last?.kind === 'harness-only' ? amendedStatusText({ ...where, reason: last.reason }) : frozenStatusText({ ...where, runCmd: t.acceptance.run });
      const to = frozenRecipients(t, writer).filter((id) => !retro || retro.includes(id));
      const notified: string[] = [];
      const failed: Array<{ id: string; error: string }> = [];
      for (const id of to) {
        try { deps.post({ to: id, sender: from ?? run, body }); notified.push(id); } catch (e) { failed.push({ id, error: e instanceof Error ? e.message : String(e) }); }
      }
      return { ok: true, op: input.op, notified, failed, ...(to.length === 0 ? { note: `no --implementer / --verifier recorded on ${ticket} (state set ${ticket} --implementer <id> --verifier <id>): nobody was told` } : {}) };
    }
    return { ok: false, error: `unknown op ${JSON.stringify(input.op)}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
