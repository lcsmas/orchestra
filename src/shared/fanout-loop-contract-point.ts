// #733 — the loop's share of a CONTRACT point (fanout-contract-point.ts): ask the plan step about the contract (`deps.contractPlanner`), apply its answer, order the consumer, settle the point. A ticket whose point waits is held by it (gate / deliver / approvals),
// never parked; every way out that is not an answer is the existing escalation — the consumer is parked, the point decided by the fixed rule. Phases: `plan` → `amended` (the text moved to version n+1: the consumer pushes a NEW head, its reviewer answers
// the new version, the point settles) | `confirmed` (the text stands: the consumer is ordered to change its code, the point settles; the same situation again parks as before).
import type { LoopCtx } from './fanout-loop.ts';
import { LoopKilled } from './fanout-loop-kill.ts';
import { withLoop } from './fanout-loop-side.ts';
import { head12 } from './fanout-loop-events.ts';
import { mustFixOf, renderBatch } from './fanout-loop-corrections.ts';
import { OPEN_POINT_FIXED_RULE, openPointsOf, openPointsOpen } from './fanout-open-point.ts';
import { CONTRACT_POINT_MAX_ASKS, answeredCurrent, applyContractAnswer, contractPlanRequest, countAsk, parseContractAnswer, recordContractAnswer, settleContractPoint } from './fanout-contract-point.ts';
import { contractVersion } from './fanout-contracts.ts';
import { parkTicket, type FanoutState, type OpenPoint } from './fanout-state.ts';

/** Orders to the consumer after an amendment: a second after `orderWaitMs` with no new head, then the escalation. */
export const MAX_CONTRACT_ORDERS = 2;
const sameSha = (a: string, b: string): boolean => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
const ms = (iso: string): number => Date.parse(iso);

/** The order to the consumer's author after an amendment: its reviewer must read a NEW head (an empty commit is enough) to answer the new version; the batch still open is repeated. */
export function renderContractAmendedOrder(state: FanoutState, p: OpenPoint, ticket: string = p.from, n = 1): string {
  const c = (state.contracts ?? []).find((x) => x.id === p.contract!.contract)!;
  const t = state.tickets[ticket];
  const last = [...(t.reviews ?? [])].reverse().find((r) => r.verdict === 'changes-requested');
  const rest = last ? mustFixOf(state, ticket, last).fix : [];
  return [
    `CONTRACT ${c.id} AMENDED — the plan step changed the sentence ${ticket === p.from ? 'your reviewer held' : `of a contract ${ticket} is part of; you answered the earlier text`} (open point ${p.id}, version ${contractVersion(c)})${n > 1 ? ` (order ${n}: your head has not moved since)` : ''}: ${c.must}`,
    `Why: ${p.contract!.answer!.reason}`,
    `If your code already meets the new sentence, push a NEW head — an empty commit is enough (\`git commit --allow-empty -m "contract ${c.id} v${contractVersion(c)}"\`) — then run \`orchestra fanout status ${ticket} pushed "<new head sha>"\`: your reviewer reads that head and answers the contract again. Otherwise change the code, push, same command. Do not message anyone and do not record a verdict.`,
    ...(last && rest.length ? ['', renderBatch(state, ticket, { r: last, fix: rest }, t.rounds?.length ?? 1, false)] : []),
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
    const after2 = openPointsOpen(ctx.st()).find((x) => x.id === p.id)?.contract;
    const reanswer = after2?.reanswer ?? [], mergedParties = after2?.merged ?? [];
    for (const m of mergedParties) { const mp = openPointsOf(ctx.st()).find((x) => !x.contract && x.about === m && x.from === p.from && x.at === now); ctx.did(`contract point ${p.id}: ${m} is merged — open point ${mp?.id ?? '?'} asks that its merged code be checked against ${c.id} version ${contractVersion(nc)}`, { kind: 'contract-point', ticket: m, from: p.from, actor: 'loop', reason: 'merged-party-point', point: mp?.id ?? 0, contract: c.id }); }
    ctx.did(ans.decision === 'amend' ? `contract point ${p.id}: the plan step AMENDED ${c.id} to version ${contractVersion(nc)} — touched: ${p.from} (holder)${reanswer.length ? `, re-answering: ${reanswer.join(', ')}` : ''}${mergedParties.length ? `, merged (a point each): ${mergedParties.join(', ')}` : ''}` : `contract point ${p.id}: the plan step CONFIRMED ${c.id} — ${p.from} must change its code`,
      { kind: 'contract-point', ticket: p.from, reason: ans.decision === 'amend' ? 'amended' : 'confirmed', contract: c.id, version: contractVersion(nc), point: p.id, detail: ans.reason.slice(0, 200), ...(ans.decision === 'amend' ? { touched: [p.from, ...reanswer, ...mergedParties], reanswer, merged: mergedParties } : {}) });
    return;
  }

  // ── confirmed: the order (the batch + the plan step's reason), then the point is over — the ticket flows through the ordinary steps, and the same situation again parks
  if (ci.phase === 'confirmed') {
    const impl = t.implementer;
    if (!impl || !deps.fleet.live(impl)) { ctx.waitOn(`point:${p.id}:start`, deps.options.stallMs); return; } // `start` puts a fresh implementer on the ticket; the order follows next pass
    await deps.fleet.wake(impl, renderContractConfirmedOrder(s, p));
    ctx.did(`contract point ${p.id}: order to ${impl} — ${c.id} confirmed, change the code`, { kind: 'order', order: 'contract', ticket: p.from, actor: impl, reason: 'contract-confirmed', point: p.id, contract: c.id, ...(t.head ? { head: head12(t.head) } : {}) });
    ctx.update((x) => withLoop(settleContractPoint(x, p.id, { how: 'decided', text: `contract ${c.id} confirmed by the plan step (${ci.answer?.reason.slice(0, 300) ?? ''}): ${p.from} is ordered to change its code`, now }), x.loop));
    ctx.did(`contract point ${p.id} settled: ${c.id} confirmed`, { kind: 'point-decide', point: p.id, ticket: p.from, rule: 'plan-step', actor: 'loop', reason: 'contract-confirmed', from: p.from, contract: c.id });
    return;
  }

  // ── amended: EVERY party that must answer the new version — the holder, and the unmerged owner / consumers whose last answer was at an older one — pushes a new head (an empty commit is enough), its reviewer reads it
  // (a NEW sha even with the same tree) and answers the new version; the point settles when all have. A party that cannot (no new head after 2 orders) is parked, the holder's failure also decides the point.
  const drive = async (id: string, holder: boolean): Promise<'done' | 'wait' | 'escalated'> => {
    const cur = ctx.st();
    const tt = cur.tickets[id];
    if (!tt || tt.status === 'merged' || tt.status === 'dropped' || tt.status === 'parked' || tt.parked) return 'done';
    if (!holder && answeredCurrent(tt, c)) return 'done';
    const impl = tt.implementer;
    if (!impl || !deps.fleet.live(impl)) { ctx.waitOn(`point:${p.id}:${id}:start`, deps.options.stallMs); return 'wait'; } // `start` puts a fresh implementer on the ticket; the order follows next pass
    const head = tt.head ?? '';
    const key = holder ? String(p.id) : `${p.id}:${id}`;
    const o = cur.loop.pointOrders[key];
    const send = async (k: number, total: number): Promise<'wait'> => {
      await deps.fleet.wake(impl, renderContractAmendedOrder(cur, p, id, k));
      ctx.update((x) => ({ ...x, loop: { ...x.loop, pointOrders: { ...x.loop.pointOrders, [key]: { head, n: k, at: now, total } } } }));
      ctx.did(`contract point ${p.id}: order ${k} to ${impl} — ${c.id} amended, ${id} pushes a new head and answers version ${contractVersion(c)}`, { kind: 'order', order: 'contract', ticket: id, actor: impl, reason: 'contract-amended', point: p.id, contract: c.id, n: k, total, ...(head ? { head: head12(head) } : {}) });
      return 'wait';
    };
    if (!o) return send(1, 1);
    if (head && !sameSha(o.head, head)) { // pushed since the order
      if (holder ? (tt.reviews ?? []).some((r) => sameSha(r.head, head)) : answeredCurrent(tt, c)) return 'done'; // its reviewer has read the new head and answered
      const rv = tt.review?.reviewer?.id;
      const briefed = (tt.review?.briefs ?? []).some((b) => sameSha(b.head, head));
      if (!briefed || (rv && !deps.fleet.live(rv))) {
        const r = await deps.fleet.spawnReviewer(id, head); // the ordinary review step skips a new sha whose TREE already has a verdict: this one must be read (a finding / answer is only closed on a later head)
        ctx.did(`reviewer ${r.id} reads ${id} at ${head.slice(0, 12)} — it answers ${c.id} version ${contractVersion(c)}`, { kind: 'review-brief', ticket: id, actor: r.id, reason: 'contract-amended', head: head12(head), point: p.id });
      }
      ctx.waitOn(`point:${p.id}:${id}:${head}`, deps.options.stallMs);
      return 'wait';
    }
    if (ms(now) - ms(o.at) < (deps.options.orderWaitMs ?? 15 * 60_000)) { ctx.busy = true; return 'wait'; } // the implementer is on it
    if (o.n < MAX_CONTRACT_ORDERS) return send(o.n + 1, o.total + 1);
    if (holder) { escalate(`${o.n} orders to ${impl} and ${id} has no new head`); return 'escalated'; }
    ctx.update((x) => withLoop(parkTicket(x, id, { cause: 'situation', reason: `contract ${c.id} amended to version ${contractVersion(c)} (open point ${p.id}): ${o.n} orders to ${impl}, no new head to answer it`.slice(0, 1900) }, now), x.loop));
    ctx.did(`parked ${id}: contract point ${p.id} — ${o.n} orders, no new head`, { kind: 'park', ticket: id, reason: 'contract-point-escalated', cause: 'situation', actor: 'a person', point: p.id, contract: c.id });
    return 'escalated';
  };
  const results = [await drive(p.from, true)];
  if (results[0] === 'escalated') return;
  for (const id of ci.reanswer ?? []) results.push(await drive(id, false));
  if (results.some((r) => r === 'wait')) return;
  const head = ctx.st().tickets[p.from]?.head ?? '';
  ctx.update((x) => withLoop(settleContractPoint(x, p.id, { how: 'addressed', ticket: p.from, head: head || ci.head, now }), x.loop));
  ctx.did(`contract point ${p.id} settled: ${[p.from, ...(ci.reanswer ?? [])].join(', ')} answered ${c.id} version ${contractVersion(c)}`, { kind: 'point-settle', point: p.id, ticket: p.from, actor: 'loop', reason: 'contract-amended-reviewed', from: p.from, contract: c.id, ...(head ? { head: head12(head) } : {}), answered: [p.from, ...(ci.reanswer ?? [])] });
}
