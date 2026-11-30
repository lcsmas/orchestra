// #604 (ledger #613 FROZEN v1) — the plan step's flow, pure of Electron: the HOST op that spawns the single-use plan agent (`dispatchPlan`, op `plan` of the `/fanoutAcceptance` route) and the
// SUBMIT the agent's CLI runs (`submitPlan`): check the plan, answer with the reasons still wrong, up to PLAN_CORRECTION_ROUNDS corrections (#720), a refusal after the last ends the run. State: the plan itself lands in state.json (`applyPlan`); what the
// step has to remember (which agent, how many submissions) lives in `fanout/<run>/plan-agent.json`, written under the state lock.
import fs from 'node:fs';
import path from 'node:path';
import { TICKET_ID, applyPlan, parsePlan, planHash, validatePlan, PlanError, type Plan, type PlanCtx, type PlanNormalisation, type PlanReason } from './fanout-plan.ts';
import { headShaOf, snapshotTree, type PlanBase } from './fanout-plan-tree.ts';
import { journalFromVerb } from './fanout-loop-events.ts';
import { PLAN_REPO, planAgentName, renderPlanBrief, type PlanCheckout } from './fanout-plan-brief.ts';
import { FanoutStateError, SeatRefusal, assertRunId, readState, seatRecordsOn, stampDefaults, stateFile, switchesLockedWhy, updateState, type FanoutState } from './fanout-state.ts';

/** #720 — the correction rounds the plan agent gets after its first submission (it was 1: one missed line ended a run). A refusal AFTER the last round ends the run (`plan-refused-final`, #723: it was `plan-refused-twice`). */
export const PLAN_CORRECTION_ROUNDS = 3;
export const PLAN_MAX_SUBMISSIONS = 1 + PLAN_CORRECTION_ROUNDS;
/** The agent may be (re)spawned at most this many times for one run (a dead one is replaced once). */
export const PLAN_MAX_SPAWNS = 2;
/** A claim whose spawn never settled (the host died between the two writes) is taken over after this long. */
export const PLAN_CLAIM_STALE_MS = 240_000; // longer than the CLI's 180 s host call: a slow spawn is not taken over
export const PLAN_FILE_MAX = 1_000_000;

export interface PlanSidecar {
  version: 1;
  /** The run's tickets, as the coordinator named them (`--tickets`): what the plan is checked against. */
  tickets: string[];
  /** The plan agent: `id` null = the spawn is in flight (or failed). */
  agent: { id: string | null; name: string; at: string } | null;
  spawns: number;
  /** `normalised` (#720) = the values the check read tolerantly and rewrote (a `where` / an emitter), whether or not the submission was accepted. */
  attempts: Array<{ at: string; ok: boolean; reasons: PlanReason[]; normalised?: PlanNormalisation[] }>;
  /** #723 — the repositories the plan agent read, each at the commit its checkout was at when the agent was spawned: the base tree the plan's meaning pass reads (`git ls-tree -r --name-only <sha>`), and the shas the `plan-accepted` event records. Absent = no snapshot (the tree checks are not run, and the verb says so). */
  bases?: PlanBase[];
  /** #723 — `off` = the coordinator asked, by name (`--no-tree-check`), for a plan checked WITHOUT a base tree: said in the journal, in the verb's output and in the accepted answer. Absent + no `bases` = `plan-tree-missing`. */
  treeCheck?: 'off';
  /** `failed` = a plan that passed the check could not be recorded (`failure` = why): the step ends, the coordinator is told. #723: `refused-final` was `refused-twice` (read as the new name, rewritten with the next write). */
  outcome: 'open' | 'accepted' | 'refused-final' | 'failed';
  failure?: string;
}

export const planSidecarFile = (home: string, run: string): string => path.join(path.dirname(stateFile(home, run)), 'plan-agent.json');

/** #741 — the accepted plan itself (the normalised plan, pretty JSON), next to state.json: state.json keeps only its hash, and the agent's working file may be purged. Replayable with `fanout plan check <run>`. */
export const planArchiveFile = (home: string, run: string): string => path.join(path.dirname(stateFile(home, run)), 'plan-accepted.json');

/** Best effort AFTER the state write (the state is the truth): a failed archive is said on stderr, never undoes an accepted plan. */
function archivePlan(home: string, run: string, plan: Plan): void {
  const file = planArchiveFile(home, run);
  try {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) { process.stderr.write(`plan archive not written (${file}): ${e instanceof Error ? e.message : String(e)}\n`); }
}

export function readPlanSidecar(home: string, run: string): PlanSidecar | null {
  let raw: string;
  try { raw = fs.readFileSync(planSidecarFile(home, run), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
  let v: PlanSidecar;
  try { v = JSON.parse(raw) as PlanSidecar; } catch (e) { throw new FanoutStateError(`${planSidecarFile(home, run)} is not JSON (${e instanceof Error ? e.message : String(e)}) — remove it to ask for the plan again`); }
  if (v?.version !== 1 || !Array.isArray(v.tickets) || !Array.isArray(v.attempts)) throw new FanoutStateError(`${planSidecarFile(home, run)} is not a plan record (version 1)`);
  if ((v.outcome as string) === 'refused-twice') v.outcome = 'refused-final'; // #723: the renamed outcome; every write spreads the record, so the file is rewritten with the next one
  return v;
}

function writePlanSidecar(home: string, run: string, sc: PlanSidecar): void {
  const file = planSidecarFile(home, run);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(sc, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const reasonsText = (rs: PlanReason[]): string => rs.map((r) => `[${r.code}] ${r.detail}`).join('\n');

export type SubmitResult =
  | { kind: 'accepted'; attempts: number; hash: string; tickets: number; normalised: PlanNormalisation[]; /** #723 — the base the tree checks read; absent = none (they were not run) */ bases?: PlanBase[] }
  | { kind: 'refused'; attempt: number; final: boolean; reasons: PlanReason[]; normalised: PlanNormalisation[] };

/** #720 — the typed `plan` event of a submission that was read tolerantly (the prose line is `normalisedText`, printed by the verbs). Best effort. */
export function journalNormalised(home: string, run: string, step: string, n: PlanNormalisation[], submission: number, recorded: boolean, now: string): void {
  if (!n.length) return;
  journalFromVerb(home, run, step, { kind: 'plan', reason: 'plan-normalised', count: n.length, submission, recorded, fields: n.map((x) => x.field), to: n.map((x) => x.to) }, now);
}
/** #723 — the typed `plan-accepted` event of an accepted submission: which tickets, how many submissions, and the base the tree checks read (`<repo>@<sha>` per repository; `none` = no snapshot, the tree checks were not run) — what makes the check reproducible. Best effort. */
export function journalAccepted(home: string, run: string, step: string, i: { attempts: number; tickets: string[]; bases: PlanBase[] | undefined }, now: string): void {
  journalFromVerb(home, run, step, { kind: 'plan', reason: 'plan-accepted', submission: i.attempts, tickets: i.tickets, base: i.bases?.length ? i.bases.map((b) => `${b.repo}@${b.sha}`) : ['none'] }, now);
}
/** The values the ACCEPTED submission had read tolerantly (what the coordinator's verb prints, and so what the run's prose log holds). */
export function acceptedNormalised(home: string, run: string): PlanNormalisation[] {
  try { return readPlanSidecar(home, run)?.attempts.find((a) => a.ok)?.normalised ?? []; } catch { return []; }
}
/** The prose line(s) of what was read tolerantly: the field, the value written, the value recorded. */
export const normalisedText = (n: PlanNormalisation[]): string => (n.length ? `${n.length} value${n.length === 1 ? '' : 's'} read tolerantly and recorded in canonical form:\n${n.map((x) => `  ${x.field}: ${JSON.stringify(x.from)} -> ${JSON.stringify(x.to)}`).join('\n')}\n` : '');

/** `orchestra fanout plan submit`, store-side: ONE critical section under the state lock. `caller` = the workspace the HOST vouched (null = nobody). Refusals that are not about the plan throw a SeatRefusal:
 *  `[plan-not-requested]` · `[plan-closed]` (a plan was accepted) · `[plan-refused-final]` · `[plan-caller]` (not the recorded plan agent, or not vouched). A plan refused is a RESULT (the reasons), counted. */
export function submitPlan(i: { home: string; run: string; text: string; caller: string | null; now: string }): SubmitResult {
  const run = assertRunId(i.run);
  if (i.text.length > PLAN_FILE_MAX) throw new FanoutStateError(`the plan file is over ${PLAN_FILE_MAX} bytes`);
  let result: SubmitResult | null = null;
  let failure: unknown = null;
  const accepted: { sc: PlanSidecar | null; plan: Plan | null } = { sc: null, plan: null };
  updateState(stateFile(i.home, run), (cur) => {
    if (!cur) throw new FanoutStateError(`no fanout state for run ${run} — run \`orchestra fanout state init\` first`);
    const sc = readPlanSidecar(i.home, run);
    if (cur.loopPlan) throw new SeatRefusal('plan-closed', `the plan of run ${run} was accepted (${cur.loopPlan.at}): you are done — end your session`);
    if (cur.planRefusal) throw new SeatRefusal(cur.planRefusal.code, `the plan step of run ${run} ended (${cur.planRefusal.at}): ${cur.planRefusal.detail}`); // the state remembers it: deleting the plan record reopens nothing
    if (!sc) throw new SeatRefusal('plan-not-requested', `run ${run} has no plan request (the coordinator asks for one with \`orchestra fanout plan --tickets <id,…>\`)`);
    if (!i.caller || !sc.agent?.id || i.caller !== sc.agent.id) throw new SeatRefusal('plan-caller', `only the plan agent of run ${run}${sc.agent?.id ? ` (${sc.agent.name})` : ' (not recorded yet — retry in a few seconds)'} submits its plan${i.caller ? `, not ${i.caller}` : ' — the host could not vouch this session'}`);
    if (!sc.bases?.length && sc.treeCheck !== 'off') throw new SeatRefusal('plan-tree-missing', `run ${run} has no base tree to check the plan's paths against (no checkout of the target repository was made) and the coordinator did not ask to go without one (\`fanout plan --no-tree-check\`) — nothing was counted; tell the coordinator`);
    const ctx: PlanCtx = { tickets: sc.tickets, tree: sc.bases?.length ? snapshotTree(sc.bases) : null }; // #723: the base tree at the recorded shas
    const v = validatePlan(i.text, ctx);
    const n = sc.attempts.length + 1;
    if (v.ok && v.plan) {
      let next: FanoutState;
      try { next = applyPlan(cur, v.plan, i.now, n); } catch (e) { // a plan that passed the check but cannot be recorded (seat-records-off, plan-after-spawn, a pre-declared interface…): not a refusal of the plan, the step ENDS and the coordinator is told
        const msg = e instanceof Error ? e.message : String(e);
        writePlanSidecar(i.home, run, { ...sc, outcome: 'failed', failure: msg });
        failure = e;
        return { ...cur, planRefusal: { at: i.now, code: 'plan-apply-failed', detail: msg }, updatedAt: i.now };
      }
      accepted.sc = sc; accepted.plan = v.plan; // the sidecar says `accepted` only AFTER the state write below succeeded (the state is the truth)
      result = { kind: 'accepted', attempts: n, hash: planHash(v.plan), tickets: v.plan.tickets.length, normalised: v.normalised, ...(sc.bases?.length ? { bases: sc.bases } : {}) };
      return next;
    }
    const final = n >= PLAN_MAX_SUBMISSIONS;
    writePlanSidecar(i.home, run, { ...sc, attempts: [...sc.attempts, { at: i.now, ok: false, reasons: v.reasons, ...(v.normalised.length ? { normalised: v.normalised } : {}) }], outcome: final ? 'refused-final' : 'open' });
    result = { kind: 'refused', attempt: n, final, reasons: v.reasons, normalised: v.normalised };
    return final ? { ...cur, planRefusal: { at: i.now, code: 'plan-refused-final', detail: `refused after ${n} submissions — ${v.reasons.map((r) => `[${r.code}] ${r.detail}`).join('; ').slice(0, 1500)}` }, updatedAt: i.now } : cur;
  });
  const done = result as SubmitResult | null; // assigned inside the lock callback
  const sc0n = done ? (done.kind === 'accepted' ? done.attempts : done.attempt) : 0;
  if (failure) throw failure; // after the state remembered it
  if (accepted.sc) writePlanSidecar(i.home, run, { ...accepted.sc, attempts: [...accepted.sc.attempts, { at: i.now, ok: true, reasons: [], ...(result!.normalised.length ? { normalised: result!.normalised } : {}) }], outcome: 'accepted' });
  if (accepted.plan) archivePlan(i.home, run, accepted.plan);
  if (done) journalNormalised(i.home, run, 'cli:plan-submit', done.normalised, sc0n, done.kind === 'accepted', i.now);
  if (done?.kind === 'accepted') journalAccepted(i.home, run, 'cli:plan-submit', { attempts: done.attempts, tickets: accepted.sc!.tickets, bases: done.bases }, i.now);
  return result!;
}

/** What the agent is told. Accepted ends it; a refusal lists ONLY what is still wrong (field + value received) and the rounds left; a refusal after the last correction round is final. */
export function submitText(r: SubmitResult): { code: number; stdout: string; stderr: string } {
  if (r.kind === 'accepted') return { code: 0, stdout: `plan accepted (${r.tickets} tickets, submission ${r.attempts}, ${r.hash.slice(0, 12)}; paths checked against ${r.bases?.length ? r.bases.map((b) => `${b.repo}@${b.sha.slice(0, 12)}`).join(', ') : 'NO base tree: the where / emitter checks were not run'}). ${normalisedText(r.normalised)}You are done: end your session now, write nothing else.\n`, stderr: '' };
  if (r.final) return { code: 2, stdout: '', stderr: `[plan-refused-final] the plan was refused after ${r.attempt} submissions (the ${PLAN_CORRECTION_ROUNDS} correction rounds are used) — the run does not start. Reasons:\n${reasonsText(r.reasons)}\nYou are done: end your session.\n` };
  const used = r.attempt, left = PLAN_CORRECTION_ROUNDS - used + 1;
  return { code: 2, stdout: '', stderr: `plan refused (${r.reasons.length} reason${r.reasons.length === 1 ? '' : 's'}) — fix ONLY the lines below and submit again: correction round ${used} of ${PLAN_CORRECTION_ROUNDS} (${left} left); a refusal after the last round ends the run. Each line names the JSON path, the rule and the value received:\n${reasonsText(r.reasons)}\n${normalisedText(r.normalised)}` };
}

// ── the host op: spawn the single-use agent ────────────────────────────────────────────────────────────────────
export interface PlanHostDeps {
  home: string;
  now: () => string;
  isWorkspace: (id: string) => boolean;
  /** Is this workspace alive (exists, not archived)? Absent = `isWorkspace`. */
  isLive?: (id: string) => boolean;
  repoPath: (i: { run: string; ticket: string; from?: string; repo: string | null; implementer: string | null }) => string | undefined;
  /** #682 — a read-only checkout of each target repo at the run's target, made BEFORE the plan agent is spawned, so its brief names real paths and it can read the code the tickets name. Absent = the agent reads its working directory. A throw ends the call `[plan-checkout-failed]`. */
  checkouts?: (i: { run: string; repos: string[]; target: string }) => Promise<PlanCheckout[]>;
  /** The agent spawn route: the role table pins the explorer role from the `explo-` prefix. */
  spawn: (i: { from?: string; name: string; task: string; repoPath?: string }) => Promise<{ ok: boolean; id?: string; error?: string }>;
  /** Did the host vouch `id` with this session key (the live session of that workspace)? Absent = nobody is vouched and the op is refused. */
  vouches?: (id: string, key: string | undefined) => boolean;
  /** #629 — archive a workspace (the app's `archiveWorkspace`): the plan agent is released once its plan is accepted. Absent = `plan-release` is not wired. */
  archive?: (id: string) => Promise<void>;
}
export type PlanHostResult =
  | { ok: true; op: 'plan'; action: 'spawn' | 'respawn' | 'adopt' | 'in-flight' | 'accepted'; id: string | null; name: string }
  | { ok: true; op: 'plan-release'; released: string | null }
  | { ok: true; op: 'contract-plan'; action: 'spawn' | 'respawn' | 'adopt' | 'in-flight' | 'accepted'; id: string | null; name: string } // #733
  | { ok: true; op: 'contract-plan-release'; released: string | null }
  | { ok: false; error: string };

export type PlanAgentDecision = { action: 'spawn' | 'respawn' | 'adopt' | 'in-flight'; id?: string } | { action: 'refuse'; refusal: string; detail: string };
/** Pure: what a `plan` call does given the sidecar, the clock and liveness. */
export function decidePlanAgent(sc: PlanSidecar | null, tickets: string[], now: string, live: (id: string) => boolean): PlanAgentDecision {
  if (!sc) return { action: 'spawn' };
  const same = sc.tickets.length === tickets.length && sc.tickets.every((t) => tickets.includes(t));
  if (!same) return { action: 'refuse', refusal: 'plan-tickets-changed', detail: `the plan of this run was requested for ${sc.tickets.join(', ')} — not for ${tickets.join(', ')}` };
  const a = sc.agent;
  if (!a) return sc.spawns >= PLAN_MAX_SPAWNS ? { action: 'refuse', refusal: 'plan-agent-dead', detail: 'the plan agent could not be started' } : { action: 'spawn' };
  if (a.id) {
    if (live(a.id)) return { action: 'adopt', id: a.id };
    return sc.spawns >= PLAN_MAX_SPAWNS ? { action: 'refuse', refusal: 'plan-agent-dead', detail: `the plan agent ${a.name} (${a.id}) died with no plan, and was already replaced once` } : { action: 'respawn' };
  }
  const age = Date.parse(now) - Date.parse(a.at);
  if (Number.isFinite(age) && age < PLAN_CLAIM_STALE_MS) return { action: 'in-flight' };
  return sc.spawns >= PLAN_MAX_SPAWNS ? { action: 'refuse', refusal: 'plan-agent-dead', detail: 'the plan agent could not be started' } : { action: 'respawn' };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const refusal = (name: string, detail: string): PlanHostResult => ({ ok: false, error: `[${name}] ${detail}` });

/** Op `plan` of the `/fanoutAcceptance` route: spawn the plan agent (or adopt the live one — never two). The caller must be the run's coordinator ON THE HOST'S WORD. */
export async function dispatchPlan(input: Record<string, unknown>, deps: PlanHostDeps): Promise<PlanHostResult> {
  try {
    const run = assertRunId(str(input.run) ?? '');
    const caller = str(input.from);
    if (!caller || caller !== run || !deps.vouches || !deps.vouches(caller, str(input.key))) return refusal('plan-caller', `only the run's coordinator (${run}) asks for its plan${caller && caller !== run ? `, not ${caller}` : ' — the host could not vouch this session'}`);
    const tickets = Array.isArray(input.tickets) ? [...new Set((input.tickets as unknown[]).filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean))] : [];
    const badId = tickets.find((t) => !TICKET_ID.test(t));
    if (badId !== undefined) return refusal('plan-bad-ticket-id', `${JSON.stringify(badId.slice(0, 40))} is not a ticket id (letters, digits, . _ # : -, at most 64): the brief is rendered from ids, never from text`);
    if (!tickets.length) return refusal('plan-no-tickets', 'name the run\'s tickets: orchestra fanout plan --tickets <id,id,…>');
    const file = stateFile(deps.home, run);
    const live = deps.isLive ?? deps.isWorkspace;
    const now = deps.now();
    const name = planAgentName(run);
    let action: 'spawn' | 'respawn' = 'spawn';
    let early: PlanHostResult | null = null;
    let adopted: { action: 'adopt' | 'in-flight' | 'accepted'; id: string | null } | null = null;
    let task = '';
    let repo: string | null = null;
    let target = 'master';
    const noTreeCheck = input.noTreeCheck === true;
    const alsoRepos = Array.isArray(input.repos) ? [...new Set((input.repos as unknown[]).filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean))] : [];
    const badRepo = alsoRepos.find((t) => !PLAN_REPO.test(t));
    if (badRepo !== undefined) return refusal('plan-bad-repo', `${JSON.stringify(badRepo.slice(0, 60))} is not a repository (owner/name): the brief names repositories from validated slugs, never from text`);
    updateState(file, (cur) => { // EVERYTHING is decided under the state lock, and the slot is claimed BEFORE the spawn: two concurrent calls spawn ONE agent, a plan that lands meanwhile spawns none
      if (!cur) throw new FanoutStateError(`no fanout state for run ${run}`);
      if (!seatRecordsOn(cur)) { early = refusal('seat-records-off', `run ${run} has seatRecords=off: the plan step is a seatRecords rule (state init --switch seatRecords=on)`); return cur; }
      if (cur.loopPlan) { adopted = { action: 'accepted', id: null }; return cur; }
      if (cur.planRefusal) { early = refusal(cur.planRefusal.code, `the plan step of run ${run} ended (${cur.planRefusal.at}): ${cur.planRefusal.detail}`); return cur; }
      const locked = switchesLockedWhy(stampDefaults(cur));
      if (locked) { early = refusal('plan-after-spawn', `run ${run} already spawned (${locked}) — the plan of the loop is written before the first spawn`); return cur; }
      if (cur.decisions?.length) { early = refusal('plan-after-decision', `run ${run} already holds ${cur.decisions.length} run decision(s): they ride in every brief verbatim — no plan agent is spawned (start from a state with none)`); return cur; }
      repo = cur.repo;
      target = cur.target;
      const sc = readPlanSidecar(deps.home, run);
      const d = decidePlanAgent(sc, tickets, now, live);
      if (d.action === 'refuse') { early = refusal(d.refusal, d.detail); return cur; }
      if (d.action === 'adopt' || d.action === 'in-flight') { adopted = { action: d.action, id: d.action === 'adopt' ? d.id! : null }; return cur; }
      action = d.action;
      writePlanSidecar(deps.home, run, { version: 1, tickets, agent: { id: null, name, at: now }, spawns: (sc?.spawns ?? 0) + 1, attempts: sc?.attempts ?? [], outcome: 'open', ...(noTreeCheck ? { treeCheck: 'off' as const } : {}) });
      return cur;
    });
    if (early) return early;
    if (adopted) return { ok: true, op: 'plan', action: (adopted as { action: 'adopt' | 'in-flight' | 'accepted' }).action, id: (adopted as { id: string | null }).id, name };
    const settle = (id: string | null): boolean => { // false = the claim was taken over meanwhile (this agent is NOT the recorded one)
      for (let k = 0; ; k++) {
        try {
          let mine = true;
          updateState(file, (cur) => {
            const sc = readPlanSidecar(deps.home, run);
            if (!sc || sc.agent?.id !== null || sc.agent.at !== now) { mine = false; return cur as FanoutState; }
            writePlanSidecar(deps.home, run, id ? { ...sc, agent: { id, name, at: deps.now() }, ...(bases.length ? { bases } : {}) } : { ...sc, agent: null, spawns: Math.max(0, sc.spawns - 1) });
            return cur as FanoutState;
          });
          return mine;
        } catch (e) { if (k >= 3) throw e; }
      }
    };
    let res: Awaited<ReturnType<PlanHostDeps['spawn']>>;
    let checkouts: PlanCheckout[] = [];
    let bases: PlanBase[] = []; // #723: the commit each checkout is at (the wiring's `sha`, else the checkout's HEAD): the plan's paths are checked against it
    const repos = [...new Set([...(repo ? [repo as string] : []), ...alsoRepos])];
    if (repos.length && deps.checkouts) { // #682: the code the tickets name is there to be read before the agent writes a name
      try { checkouts = await deps.checkouts({ run, repos, target }); } catch (e) { settle(null); return refusal('plan-checkout-failed', `could not check out ${repos.join(', ')} for the plan agent: ${e instanceof Error ? e.message : String(e)}`); }
      bases = checkouts.flatMap((c) => { const sha = c.sha ?? headShaOf(c.path); return sha ? [{ repo: c.repo, path: c.path, sha }] : []; });
    }
    if (!bases.length && !noTreeCheck) { settle(null); return refusal('plan-tree-missing', `no base tree for the plan of run ${run}: ${repos.length ? `the checkout of ${repos.join(', ')} gave no commit` : 'the run names no target repository (state repo / --repo)'} — the plan's paths cannot be checked. Name the repository (\`fanout plan --repo <owner/name>\`), or go without a tree check on purpose with \`--no-tree-check\``); }
    if (!bases.length) journalFromVerb(deps.home, run, 'host:plan', { kind: 'plan', reason: 'plan-tree-unchecked', tickets }, now); // asked for by name: the journal says the paths of this plan are NOT checked
    task = renderPlanBrief(tickets, { run, checkouts });
    try {
      const parent = deps.isWorkspace(run) ? run : caller;
      res = await deps.spawn({ from: parent, name, task, repoPath: deps.repoPath({ run, ticket: '', from: caller, repo, implementer: null }) });
    } catch (e) { res = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    if (!res.ok || !res.id) { const error = res.error ?? 'spawn failed'; settle(null); return { ok: false, error: `could not spawn the plan agent: ${error}` }; }
    if (!settle(res.id)) return refusal('plan-claim-lost', `${res.id} was spawned but another call took over the claim: it is not the recorded plan agent of run ${run}`);
    return { ok: true, op: 'plan', action, id: res.id, name };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Op `plan-release` of the `/fanoutAcceptance` route (#629): once the plan is ACCEPTED, the single-use plan agent is archived (it would sit idle and raise `no session activity` escalations). Vouched like `live` — the run's coordinator on the host's word.
 *  Idempotent (a second call finds it gone: `released: null`); refused until a plan was accepted, so a plan agent still writing is never cut. */
export async function dispatchPlanRelease(input: Record<string, unknown>, deps: PlanHostDeps): Promise<PlanHostResult> {
  try {
    const run = assertRunId(str(input.run) ?? '');
    const caller = str(input.from);
    const vouched = !!caller && caller === run && !!deps.vouches && deps.vouches(caller, str(input.key));
    if (!vouched) return refusal('plan-release-caller', `the host could not vouch that the caller is the run's coordinator (${run})`);
    if (!deps.archive) return { ok: false, error: 'this host does not archive agents (plan-release is not wired)' };
    const st = readState(stateFile(deps.home, run));
    if (!st?.loopPlan) return refusal('plan-release-open', `run ${run} has no accepted plan yet: the plan agent is not released`);
    const id = readPlanSidecar(deps.home, run)?.agent?.id ?? null;
    const live = deps.isLive ?? deps.isWorkspace;
    if (!id || !live(id)) return { ok: true, op: 'plan-release', released: null };
    await deps.archive(id);
    return { ok: true, op: 'plan-release', released: id };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** `fanout run --plan <plan.json>` (#605): a plan a HUMAN hands over — no agent, no attempts. Checked against its OWN tickets (or `ticketIds`), recorded with `loopPlan` set. A plan that fails the check is a RESULT (the reasons);
 *  one that passes but cannot be recorded (`[seat-records-off]`, `[plan-after-spawn]`, `[plan-already-applied]`…) throws a SeatRefusal. The same plan again is a no-op (the loop starts again at any step). */
export function applyPlanText(i: { home: string; run: string; text: string; ticketIds?: string[]; tree?: PlanCtx['tree']; now: string }): { ok: true; hash: string; tickets: number } | { ok: false; reasons: PlanReason[] } {
  const run = assertRunId(i.run);
  if (i.text.length > PLAN_FILE_MAX) throw new FanoutStateError(`the plan file is over ${PLAN_FILE_MAX} bytes`);
  let ids = i.ticketIds;
  if (!ids) {
    try { ids = parsePlan(i.text).tickets.map((t) => t.id); } catch (e) { if (e instanceof PlanError) return { ok: false, reasons: e.reasons }; throw e; }
  }
  const v = validatePlan(i.text, { tickets: ids, tree: i.tree ?? null }); // #723: a plan a human hands over has no snapshot unless the caller gives one: the tree checks are not run
  if (!v.ok || !v.plan) return { ok: false, reasons: v.reasons };
  journalNormalised(i.home, run, 'cli:plan-file', v.normalised, 1, true, i.now);
  const plan = v.plan;
  updateState(stateFile(i.home, run), (cur) => {
    if (!cur) throw new FanoutStateError(`no fanout state for run ${run} — run \`orchestra fanout state init\` first`);
    return applyPlan(cur, plan, i.now, 1);
  });
  archivePlan(i.home, run, plan);
  return { ok: true, hash: planHash(plan), tickets: plan.tickets.length };
}

/** #741 — `fanout plan check <file|run> --base <sha>`: the two passes of #726 (shape, then meaning against the tree at `base`) on a STORED plan. A file path wins; otherwise the argument is a run id and its `plan-accepted.json` is read.
 *  `tickets` = the run's tickets when the plan is a run's (its sidecar), else the plan's own ids. Reads only; never records anything. */
export function checkStoredPlan(i: { home: string; target: string; base: PlanBase | null; exists?: (p: string) => boolean }): { ok: boolean; hash: string | null; tickets: number; source: string; reasons: PlanReason[] } {
  const isFile = (i.exists ?? ((p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } }))(i.target);
  let source = i.target, tickets: string[] | null = null;
  if (!isFile) {
    assertRunId(i.target);
    source = planArchiveFile(i.home, i.target);
    try { tickets = readPlanSidecar(i.home, i.target)?.tickets ?? null; } catch { tickets = null; }
  }
  let text: string;
  try { text = fs.readFileSync(source, 'utf8'); } catch (e) { throw new FanoutStateError(`cannot read the plan ${source}${isFile ? '' : ` (run ${i.target} archived none: a run accepted before #741 has no copy)`}: ${e instanceof Error ? e.message : String(e)}`); }
  if (text.length > PLAN_FILE_MAX) throw new FanoutStateError(`the plan file is over ${PLAN_FILE_MAX} bytes`);
  if (!tickets) { try { tickets = parsePlan(text).tickets.map((t) => t.id); } catch (e) { if (e instanceof PlanError) return { ok: false, hash: null, tickets: 0, source, reasons: e.reasons }; throw e; } }
  const v = validatePlan(text, { tickets, tree: i.base ? snapshotTree([i.base]) : null });
  return { ok: v.ok, hash: v.plan ? planHash(v.plan) : null, tickets: v.plan?.tickets.length ?? 0, source, reasons: v.reasons };
}
