// #733 — the plan step re-run for ONE contract, live: the HOST op that spawns the single-use agent (`dispatchContractPlan`, op `contract-plan` of the `/fanoutAcceptance` route) and the SUBMIT the agent's CLI runs (`submitContractAnswer`).
// Same shape as the plan step (fanout-plan-host.ts) but smaller: the slot (`agent`) lives on the contract point in state.json, the answer is checked and recorded on the point under the state lock, the loop reads it from there.
import { PLAN_REPO, type PlanCheckout } from './fanout-plan-brief.ts';
import { contractPlanRequest, parseContractAnswer, recordContractAnswer, renderContractPlanBrief, type ContractAnswerReason } from './fanout-contract-point.ts';
import { FanoutStateError, SeatRefusal, assertRunId, readState, stateFile, updateState, type FanoutState } from './fanout-state.ts';
import { openPointsOf } from './fanout-open-point.ts';
import { journalFromVerb } from './fanout-loop-events.ts';
import type { PlanHostDeps, PlanHostResult } from './fanout-plan-host.ts';

export const CONTRACT_PLAN_PREFIX = 'explo-cplan-';
/** `explo-cplan-<run8><n>`: kept to what the naming policy accepts (the `explo-` prefix pins the explorer role). */
export function contractPlanAgentName(run: string, point: number): string {
  const slug = run.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^A-Za-z0-9]+/g, '').slice(0, 8);
  return `${CONTRACT_PLAN_PREFIX}${slug || 'run'}${point}`;
}
export const contractPlanSubmitCommand = (run: string, point: number): string => `orchestra fanout contract-plan submit <file> --run ${run} --point ${point}`;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const refusal = (name: string, detail: string): PlanHostResult => ({ ok: false, error: `[${name}] ${detail}` });
const pointOf = (state: FanoutState | null, n: number) => openPointsOf(state ?? ({} as FanoutState)).find((p) => p.id === n);

/** Op `contract-plan`: spawn (or adopt) the agent that answers contract point `point`. The caller must be the run's coordinator on the host's word. Idempotent: a live agent is adopted, never doubled. */
export async function dispatchContractPlan(input: Record<string, unknown>, deps: PlanHostDeps): Promise<PlanHostResult> {
  try {
    const run = assertRunId(str(input.run) ?? '');
    const caller = str(input.from);
    if (!caller || caller !== run || !deps.vouches || !deps.vouches(caller, str(input.key))) return refusal('contract-plan-caller', `only the run's coordinator (${run}) asks for a contract's plan step${caller && caller !== run ? `, not ${caller}` : ' — the host could not vouch this session'}`);
    const n = Number(input.point);
    if (!Number.isInteger(n) || n < 1) return refusal('contract-plan-point', 'name the contract point: orchestra fanout contract-plan --point <n>');
    const repoSlug = str(input.repo);
    if (repoSlug !== undefined && !PLAN_REPO.test(repoSlug)) return refusal('plan-bad-repo', `${JSON.stringify(repoSlug.slice(0, 60))} is not a repository (owner/name)`);
    const file = stateFile(deps.home, run);
    const live = deps.isLive ?? deps.isWorkspace;
    const now = deps.now();
    const name = contractPlanAgentName(run, n);
    let early: PlanHostResult | null = null;
    let adopted: { action: 'adopt' | 'in-flight' | 'accepted'; id: string | null } | null = null;
    let action: 'spawn' | 'respawn' = 'spawn';
    let task = '';
    let repo: string | null = null;
    let target = 'master';
    updateState(file, (cur) => { // the slot is claimed BEFORE the spawn, under the lock: two calls spawn ONE agent
      if (!cur) throw new FanoutStateError(`no fanout state for run ${run}`);
      const p = pointOf(cur, n);
      if (!p?.contract || p.status !== 'open') { early = refusal('contract-plan-point', `contract point ${n} is not open in run ${run}`); return cur; }
      if (p.contract.answer) { adopted = { action: 'accepted', id: null }; return cur; }
      const a = p.contract.agent;
      if (a?.id && live(a.id)) { adopted = { action: 'adopt', id: a.id }; return cur; }
      if (a && !a.id && Date.parse(now) - Date.parse(a.at) < 240_000) { adopted = { action: 'in-flight', id: null }; return cur; }
      action = a ? 'respawn' : 'spawn';
      repo = cur.repo; target = cur.target;
      task = renderContractPlanBrief(contractPlanRequest(cur, n), {});
      return { ...cur, openPoints: openPointsOf(cur).map((x) => (x.id === n ? { ...x, contract: { ...x.contract!, agent: { id: null, name, at: now } } } : x)), updatedAt: now };
    });
    if (early) return early;
    if (adopted) return { ok: true, op: 'contract-plan', action: (adopted as { action: 'adopt' | 'in-flight' | 'accepted' }).action, id: (adopted as { id: string | null }).id, name };
    const settle = (id: string | null): boolean => {
      let mine = true;
      updateState(file, (cur) => {
        const p = pointOf(cur, n);
        if (!cur || !p?.contract?.agent || p.contract.agent.id !== null || p.contract.agent.at !== now) { mine = false; return cur as FanoutState; }
        return { ...cur, openPoints: openPointsOf(cur).map((x) => (x.id === n ? { ...x, contract: id ? { ...x.contract!, agent: { id, name, at: deps.now() } } : (() => { const { agent: _a, ...rest } = x.contract!; return rest; })() } : x)), updatedAt: deps.now() };
      });
      return mine;
    };
    let checkouts: PlanCheckout[] = [];
    const repos = [...new Set([...(repo ? [repo as string] : []), ...(repoSlug ? [repoSlug] : [])])];
    if (repos.length && deps.checkouts) {
      try { checkouts = await deps.checkouts({ run, repos, target }); } catch (e) { settle(null); return refusal('plan-checkout-failed', `could not check out ${repos.join(', ')} for the contract's plan step: ${e instanceof Error ? e.message : String(e)}`); }
    }
    if (checkouts.length) { const st = readState(file); if (st) task = renderContractPlanBrief(contractPlanRequest(st, n), { checkouts }); }
    let res: Awaited<ReturnType<PlanHostDeps['spawn']>>;
    try {
      const parent = deps.isWorkspace(run) ? run : caller;
      res = await deps.spawn({ from: parent, name, task, repoPath: deps.repoPath({ run, ticket: '', from: caller, repo, implementer: null }) });
    } catch (e) { res = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    if (!res.ok || !res.id) { settle(null); return { ok: false, error: `could not spawn the contract's plan agent: ${res.error ?? 'spawn failed'}` }; }
    if (!settle(res.id)) return refusal('plan-claim-lost', `${res.id} was spawned but another call took over the claim of contract point ${n}`);
    return { ok: true, op: 'contract-plan', action, id: res.id, name };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Op `contract-plan-release`: once the point holds an answer, the single-use agent is archived (best effort, idempotent). */
export async function dispatchContractPlanRelease(input: Record<string, unknown>, deps: PlanHostDeps): Promise<PlanHostResult> {
  try {
    const run = assertRunId(str(input.run) ?? '');
    const caller = str(input.from);
    if (!caller || caller !== run || !deps.vouches || !deps.vouches(caller, str(input.key))) return refusal('contract-plan-release-caller', `the host could not vouch that the caller is the run's coordinator (${run})`);
    if (!deps.archive) return { ok: false, error: 'this host does not archive agents (contract-plan-release is not wired)' };
    const p = pointOf(readState(stateFile(deps.home, run)), Number(input.point));
    if (!p?.contract?.answer) return refusal('contract-plan-release-open', `contract point ${String(input.point)} has no answer yet: its agent is not released`);
    const id = p.contract.agent?.id ?? null;
    const live = deps.isLive ?? deps.isWorkspace;
    if (!id || !live(id)) return { ok: true, op: 'contract-plan-release', released: null };
    await deps.archive(id);
    return { ok: true, op: 'contract-plan-release', released: id };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export type SubmitContractResult = { kind: 'accepted'; decision: 'amend' | 'confirm' } | { kind: 'refused'; reasons: ContractAnswerReason[] };
/** `fanout contract-plan submit`, store-side: ONE critical section under the state lock. `caller` = the workspace the HOST vouched. `[contract-plan-caller]` unless it is the agent recorded on the point; a wrong answer is a RESULT (the reasons), an answer is final. */
export function submitContractAnswer(i: { home: string; run: string; point: number; text: string; caller: string | null; now: string }): SubmitContractResult {
  const run = assertRunId(i.run);
  if (i.text.length > 20_000) throw new FanoutStateError('the answer file is over 20000 bytes');
  let result: SubmitContractResult | null = null;
  updateState(stateFile(i.home, run), (cur) => {
    if (!cur) throw new FanoutStateError(`no fanout state for run ${run}`);
    const p = pointOf(cur, i.point);
    if (!p?.contract) throw new SeatRefusal('contract-plan-point', `run ${run} has no contract point ${i.point}`);
    if (p.status !== 'open' || p.contract.answer) throw new SeatRefusal('contract-plan-closed', `contract point ${i.point} was answered (${p.contract.answer?.decision ?? p.settled?.how ?? 'settled'}): you are done — end your session`);
    if (!i.caller || !p.contract.agent?.id || i.caller !== p.contract.agent.id) throw new SeatRefusal('contract-plan-caller', `only the plan agent of contract point ${i.point}${p.contract.agent?.id ? ` (${p.contract.agent.name})` : ' (not recorded yet — retry in a few seconds)'} submits its answer${i.caller ? `, not ${i.caller}` : ' — the host could not vouch this session'}`);
    const c = (cur.contracts ?? []).find((x) => x.id === p.contract!.contract);
    if (!c) throw new SeatRefusal('contract-plan-point', `contract ${p.contract.contract} is not in the plan of run ${run}`);
    const v = parseContractAnswer(i.text, cur, c);
    if (!v.ok) { result = { kind: 'refused', reasons: v.reasons }; return cur; }
    result = { kind: 'accepted', decision: v.answer.decision };
    return recordContractAnswer(cur, i.point, v.answer, i.now);
  });
  const done = result as SubmitContractResult | null;
  if (done?.kind === 'accepted') journalFromVerb(i.home, run, 'cli:contract-plan-submit', { kind: 'contract-point', reason: 'answered', point: i.point, decision: done.decision }, i.now);
  return done!;
}
