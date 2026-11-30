// #733 — the loop's share of a CONTRACT point (fanout-contract-point.ts): ask the plan step about the contract (`deps.contractPlanner`), apply its answer, order the consumer, settle the point. A ticket whose point waits is held by it (gate / deliver / approvals),
// never parked; every way out that is not an answer is the existing escalation — the consumer is parked, the point decided by the fixed rule. Phases: `plan` → `amended` (the text moved to version n+1: the consumer pushes a NEW head, its reviewer answers
// the new version, the point settles) | `confirmed` (the text stands: the consumer is ordered to change its code, the point settles; the same situation again parks as before).
import type { LoopCtx } from './fanout-loop.ts';
import { LoopKilled } from './fanout-loop-kill.ts';
import { withLoop } from './fanout-loop-side.ts';
import { head12 } from './fanout-loop-events.ts';
import { mustFixOf, renderBatch } from './fanout-loop-corrections.ts';
import { OPEN_POINT_FIXED_RULE, openPointsOf } from './fanout-open-point.ts';
import { CONTRACT_POINT_MAX_ASKS, applyContractAnswer, contractPlanRequest, countAsk, parseContractAnswer, recordContractAnswer, settleContractPoint } from './fanout-contract-point.ts';
import { contractVersion } from './fanout-contracts.ts';
import { parkTicket, type FanoutState, type OpenPoint } from './fanout-state.ts';

/** Orders to the consumer after an amendment: a second after `orderWaitMs` with no new head, then the escalation. */
export const MAX_CONTRACT_ORDERS = 2;
const sameSha = (a: string, b: string): boolean => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
const ms = (iso: string): number => Date.parse(iso);

/** The order to the consumer's author after an amendment: its reviewer must read a NEW head (an empty commit is enough) to answer the new version; the batch still open is repeated. */
export function renderContractAmendedOrder(state: FanoutState, p: OpenPoint, n = 1): string {
  const c = (state.contracts ?? []).find((x) => x.id === p.contract!.contract)!;
  const t = state.tickets[p.from];
  const last = [...(t.reviews ?? [])].reverse().find((r) => r.verdict === 'changes-requested');
  const rest = last ? mustFixOf(state, p.from, last).fix : [];
  return [
    `CONTRACT ${c.id} AMENDED — the plan step changed the sentence your reviewer held (open point ${p.id}, version ${contractVersion(c)})${n > 1 ? ` (order ${n}: your head has not moved since)` : ''}: ${c.must}`,
    `Why: ${p.contract!.answer!.reason}`,
    `If your code already meets the new sentence, push a NEW head — an empty commit is enough (\`git commit --allow-empty -m "contract ${c.id} v${contractVersion(c)}"\`) — then run \`orchestra fanout status ${p.from} pushed "<new head sha>"\`: your reviewer reads that head and answers the contract again. Otherwise change the code, push, same command. Do not message anyone and do not record a verdict.`,
    ...(last && rest.length ? ['', renderBatch(state, p.from, { r: last, fix: rest }, t.rounds?.length ?? 1, false)] : []),
  ].join('\n');
}
/** The order after a confirmation: the plan step kept the sentence; the findings stand. */
export function renderContractConfirmedOrder(state: FanoutState, p: OpenPoint): string {
  const c = (state.contracts ?? []).find((x) => x.id === p.contract!.contract)!;
  const t = state.tickets[p.from];
  const last = [...(t.reviews ?? [])].reverse().find((r) => r.verdict === 'changes-requested');
  const fix = last ? mustFixOf(state, p.from, last).fix : [];
  return [
    `CONTRACT ${c.id} CONFIRMED — the plan step read your code and the reviewer's evidence (open point ${p.id}) and kept the sentence as written: ${c.must}`,
    `Why: ${p.contract!.answer!.reason}`,
    'The finding stands: change the code so that it meets the sentence, then push (one push).',
    ...(last && fix.length ? ['', renderBatch(state, p.from, { r: last, fix }, t.rounds?.length ?? 1, false)] : []),
  ].join('\n');
}

/** One contract point, one pass. Called by `stepOpenPoints` for every open point that has `contract`. */
export async function stepContractPoint(ctx: LoopCtx, p0: OpenPoint): Promise<void> {
  const { deps } = ctx;
  const s = ctx.st();
  const p = openPointsOf(s).find((x) => x.id === p0.id);
  if (!p?.contract || p.status !== 'open') return;
  const ci = p.contract;
  const now = deps.now();
  const t = s.tickets[p.from];
  const c = (s.contracts ?? []).find((x) => x.id === ci.contract);
  const decide = (why: string, ev: Record<string, string> = {}): void => {
    ctx.update((x) => withLoop(settleContractPoint(x, p.id, { how: 'decided', text: `${OPEN_POINT_FIXED_RULE} — ${why}`.slice(0, 1900), now }), x.loop));
    ctx.did(`contract point ${p.id} (${p.from}, ${ci.contract}) decided by the fixed rule: ${why}`, { kind: 'point-decide', point: p.id, ticket: p.from, rule: 'fixed-rule', actor: 'loop', reason: why.slice(0, 200), from: p.from, contract: ci.contract, ...ev });
  };
  /** the existing escalation: the consumer is parked (cause `situation`) and the point decided — the loop never waits for a person (decision 11) */
  const escalate = (why: string): void => {
    ctx.update((x) => { const y = x.tickets[p.from]?.status === 'parked' ? x : parkTicket(x, p.from, { cause: 'situation', reason: `contract ${ci.contract} (open point ${p.id}): ${why}`.slice(0, 1900) }, now); return withLoop(settleContractPoint(y, p.id, { how: 'decided', text: `${OPEN_POINT_FIXED_RULE} — ${why}`.slice(0, 1900), now }), x.loop); });
    ctx.did(`parked ${p.from}: contract point ${p.id} — ${why}`, { kind: 'park', ticket: p.from, reason: 'contract-point-escalated', cause: 'situation', actor: 'a person', point: p.id, contract: ci.contract, detail: why.slice(0, 200) });
    ctx.did(`contract point ${p.id} (${p.from}, ${ci.contract}) decided by the fixed rule: ${why}`, { kind: 'point-decide', point: p.id, ticket: p.from, rule: 'fixed-rule', actor: 'loop', reason: why.slice(0, 200), from: p.from, contract: ci.contract });
  };
  if (!t || !c) return decide('the ticket or the contract is not in the plan any more');
  if (t.status === 'merged' || t.status === 'dropped') return decide(`${p.from} is ${t.status}`);
  if (t.status === 'parked' || t.parked) return decide(`${p.from} is parked — nothing can wait on the point`);

  // ── the plan step is asked, once an answer is recorded the next phase applies it
  if (ci.phase === 'plan') {
    if (!ci.answer) {
      if (ci.version !== contractVersion(c)) return decide(`contract ${c.id} moved to version ${contractVersion(c)} while the point waited`);
      if (ci.asks >= CONTRACT_POINT_MAX_ASKS) return escalate(`${ci.asks} asks of the plan step gave no answer the check accepts`);
      if (!deps.contractPlanner) return escalate('no plan step is wired for a contract point in this run');
      ctx.update((x) => withLoop(countAsk(x, p.id, now), x.loop));
      ctx.did(`contract point ${p.id}: the plan step is asked about ${c.id} (ask ${ci.asks + 1} of ${CONTRACT_POINT_MAX_ASKS})`, { kind: 'contract-point', ticket: p.from, reason: 'asked', contract: c.id, version: contractVersion(c), point: p.id, n: ci.asks + 1 });
      ctx.busy = true;
      let raw: unknown;
      try { raw = await deps.contractPlanner(contractPlanRequest(ctx.st(), p.id)); } catch (e) {
        if (e instanceof LoopKilled) throw e;
        ctx.did(`contract point ${p.id}: the plan step failed (${(e as Error).message.slice(0, 160)}) — asked again on the next pass`, { kind: 'error', ticket: p.from, reason: 'contract-plan-failed', point: p.id, contract: c.id, error: (e as Error).message });
        return;
      }
      const after = openPointsOf(ctx.st()).find((x) => x.id === p.id);
      if (!after?.contract?.answer) { // the live plan agent's submit already recorded its (checked) answer on the point; a port that hands it over is checked and recorded here
        const v = parseContractAnswer(raw, ctx.st(), c);
        if (!v.ok) { ctx.did(`contract point ${p.id}: the plan step's answer was refused — ${v.reasons.map((r) => `${r.path}: ${r.rule}`).join('; ').slice(0, 300)}`, { kind: 'contract-point', ticket: p.from, reason: 'answer-refused', contract: c.id, point: p.id, count: v.reasons.length }); return; }
        ctx.update((x) => withLoop(recordContractAnswer(x, p.id, v.answer, now), x.loop));
      }
    }
    const rec = openPointsOf(ctx.st()).find((x) => x.id === p.id)!;
    const ans = rec.contract!.answer!;
    ctx.update((x) => withLoop(applyContractAnswer(x, p.id, now), x.loop));
    const nc = (ctx.st().contracts ?? []).find((x) => x.id === c.id)!;
    ctx.did(ans.decision === 'amend' ? `contract point ${p.id}: the plan step AMENDED ${c.id} to version ${contractVersion(nc)} — ${p.from} is ordered to push a new head, its reviewer answers it again` : `contract point ${p.id}: the plan step CONFIRMED ${c.id} — ${p.from} must change its code`,
      { kind: 'contract-point', ticket: p.from, reason: ans.decision === 'amend' ? 'amended' : 'confirmed', contract: c.id, version: contractVersion(nc), point: p.id, detail: ans.reason.slice(0, 200) });
    return;
  }

  const impl = t.implementer;
  if (!impl || !deps.fleet.live(impl)) { ctx.waitOn(`point:${p.id}:start`, deps.options.stallMs); return; } // `start` puts a fresh implementer on the ticket; the order follows next pass
  // ── confirmed: the order (the batch + the plan step's reason), then the point is over — the ticket flows through the ordinary steps, and the same situation again parks
  if (ci.phase === 'confirmed') {
    await deps.fleet.wake(impl, renderContractConfirmedOrder(s, p));
    ctx.did(`contract point ${p.id}: order to ${impl} — ${c.id} confirmed, change the code`, { kind: 'order', order: 'contract', ticket: p.from, actor: impl, reason: 'contract-confirmed', point: p.id, contract: c.id, ...(t.head ? { head: head12(t.head) } : {}) });
    ctx.update((x) => withLoop(settleContractPoint(x, p.id, { how: 'decided', text: `contract ${c.id} confirmed by the plan step (${ci.answer?.reason.slice(0, 300) ?? ''}): ${p.from} is ordered to change its code`, now }), x.loop));
    ctx.did(`contract point ${p.id} settled: ${c.id} confirmed`, { kind: 'point-decide', point: p.id, ticket: p.from, rule: 'plan-step', actor: 'loop', reason: 'contract-confirmed', from: p.from, contract: c.id });
    return;
  }

  // ── amended: the consumer pushes a new head, its reviewer reads it (a NEW sha even with the same tree) and answers the new version
  const head = t.head ?? '';
  const o = s.loop.pointOrders[String(p.id)];
  const send = async (k: number, total: number): Promise<void> => {
    await deps.fleet.wake(impl, renderContractAmendedOrder(s, p, k));
    ctx.update((x) => ({ ...x, loop: { ...x.loop, pointOrders: { ...x.loop.pointOrders, [String(p.id)]: { head, n: k, at: now, total } } } }));
    ctx.did(`contract point ${p.id}: order ${k} to ${impl} — ${c.id} amended, push a new head`, { kind: 'order', order: 'contract', ticket: p.from, actor: impl, reason: 'contract-amended', point: p.id, contract: c.id, n: k, total, ...(head ? { head: head12(head) } : {}) });
  };
  if (!o) return send(1, 1);
  if (head && !sameSha(o.head, head)) { // pushed since the order
    if ((t.reviews ?? []).some((r) => sameSha(r.head, head))) { // its reviewer has read the new head and answered (an approve answers every contract; a changes-requested raises its own findings)
      ctx.update((x) => withLoop(settleContractPoint(x, p.id, { how: 'addressed', ticket: p.from, head, now }), x.loop));
      ctx.did(`contract point ${p.id} settled: ${p.from}'s reviewer read ${head.slice(0, 12)} against ${c.id} version ${contractVersion(c)}`, { kind: 'point-settle', point: p.id, ticket: p.from, actor: 'loop', reason: 'contract-amended-reviewed', from: p.from, contract: c.id, head: head12(head) });
      return;
    }
    const rv = t.review?.reviewer?.id;
    const briefed = (t.review?.briefs ?? []).some((b) => sameSha(b.head, head));
    if (!briefed || (rv && !deps.fleet.live(rv))) {
      const r = await deps.fleet.spawnReviewer(p.from, head); // the ordinary review step skips a new sha whose TREE already has a verdict: this one must be read (a finding / answer is only closed on a later head)
      ctx.did(`reviewer ${r.id} reads ${p.from} at ${head.slice(0, 12)} — it answers ${c.id} version ${contractVersion(c)}`, { kind: 'review-brief', ticket: p.from, actor: r.id, reason: 'contract-amended', head: head12(head), point: p.id });
    }
    ctx.waitOn(`point:${p.id}:${head}`, deps.options.stallMs);
    return;
  }
  if (ms(now) - ms(o.at) < (deps.options.orderWaitMs ?? 15 * 60_000)) { ctx.busy = true; return; } // the implementer is on it
  if (o.n < MAX_CONTRACT_ORDERS) return send(o.n + 1, o.total + 1);
  escalate(`${o.n} orders to ${impl} and ${p.from} has no new head`);
}
