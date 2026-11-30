// #676 — the loop's share of an OPEN POINT (`orchestra fanout open-point`): the point goes to the `about` ticket's implementer as an ORDER (like SYNC, #628); when `about` is already merged the loop opens a follow-up ticket
// (`followUpOf` set) that carries it; a point nobody addresses is closed by the loop's FIXED RULE, recorded as a decision the report lists — the loop never waits for a person (decision 11).
// Orders are spaced by `orderWaitMs`; the same head after 2 orders, or `MAX_POINT_ORDERS` orders over new heads that approve without addressing it, decides the point.
import type { LoopCtx } from './fanout-loop.ts';
import { withLoop, type LoopState } from './fanout-loop-side.ts';
import type { OpenPoint } from './fanout-state.ts';
import { OPEN_POINT_FIXED_RULE, askRecheck, decideOpenPoint, markRecheckUnanswered, openFollowUp, openPointsOf, openPointsOpen, renderPointOrder, renderRecheckOrder, staleTestedHead, unconnectedTowards } from './fanout-open-point.ts';
import { reviewOn } from './fanout-record.ts';
import { idleDecision, idleEvent, idleNote, idleNow } from './fanout-loop-idle.ts';
import { head12 } from './fanout-loop-events.ts';
import { stepContractPoint } from './fanout-loop-contract-point.ts';

/** Orders for ONE point over every head (a new head that approves without addressing it earns a new order): past this the fixed rule decides. */
export const MAX_POINT_ORDERS = 4;
const pointSameSha = (a: string, b: string): boolean => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
const pointMs = (iso: string): number => Date.parse(iso);

/** The fixed rule closes point `p` (the reversible option: the ticket it is about stays as recorded) — recorded as a decision the report lists. */
export function decideByFixedRule(ctx: LoopCtx, p: OpenPoint, why: string, now: string = ctx.deps.now(), also?: (x: LoopState) => LoopState): void {
  ctx.update((x) => withLoop(decideOpenPoint(also ? also(x) : x, p.id, { by: 'loop', text: `${OPEN_POINT_FIXED_RULE} — ${why}`, now }), x.loop));
  ctx.did(`open point ${p.id} (${p.from} → ${p.about}) decided by the fixed rule: ${why}`, { kind: 'point-decide', point: p.id, ticket: p.about, rule: 'fixed-rule', actor: 'loop', reason: why.slice(0, 200), from: p.from });
}

/** #744 — the point is about a head that is already behind (the raiser tested H, the ticket is now at H'): the loop answers the RAISER first (`RECHECK POINT`: re-run on the current head, `--recheck <n>=gone|still`) — before an order goes to the other ticket's implementer, before a follow-up opens. 2 asks unanswered = go on (never waits for a person). 'go' = nothing stale / answered / the raiser cannot answer. */
async function recheckGate(ctx: LoopCtx, p: OpenPoint, now: string): Promise<'go' | 'wait'> {
  const { deps } = ctx;
  const s = ctx.st();
  const stale = staleTestedHead(s, p);
  const raiser = s.tickets[p.from];
  if (!stale || p.recheck?.answer || !raiser || raiser.status === 'merged' || raiser.status === 'dropped' || raiser.status === 'parked' || raiser.parked) return 'go';
  const rimpl = raiser.implementer;
  if (!rimpl || !deps.fleet.live(rimpl)) { ctx.waitOn(`point:${p.id}:recheck-start`, deps.options.stallMs); return 'wait'; }
  const merged = s.tickets[p.about]?.status === 'merged';
  const ask = async (n: number): Promise<'wait'> => {
    await deps.fleet.wake(rimpl, renderRecheckOrder({ ...p, recheck: { head: stale.current, at: now, n } }, s.target, n, merged));
    ctx.update((x) => withLoop(askRecheck(x, p.id, { head: stale.current, now }), x.loop));
    ctx.did(`open point ${p.id}: ${p.about} is at ${stale.current.slice(0, 12)}${merged ? ' (merged)' : ''}, ${p.from} tested ${stale.tested.slice(0, 12)} — ask ${n} sent to ${rimpl} to re-run on the current head before ${merged ? 'a follow-up opens' : 'the other ticket is ordered'}`, { kind: 'recheck', point: p.id, ticket: p.about, actor: rimpl, reason: 'asked', n, from: p.from, head: head12(stale.current), tested: head12(stale.tested) });
    return 'wait';
  };
  if (!p.recheck) return ask(1);
  const idle = idleNow(ctx, rimpl);
  const act = idleDecision({ idle, woken: p.recheck.n >= 2 });
  if (pointMs(now) - pointMs(p.recheck.at) < (deps.options.orderWaitMs ?? 15 * 60_000) && act === 'none') { ctx.busy = true; return 'wait'; }
  if (p.recheck.n < 2) return ask(p.recheck.n + 1);
  ctx.update((x) => withLoop(markRecheckUnanswered(x, p.id, now), x.loop));
  ctx.did(`open point ${p.id}: ${p.from} did not answer the re-check after ${p.recheck.n} asks — the loop goes on`, { kind: 'recheck', point: p.id, ticket: p.about, actor: rimpl, reason: 'unanswered', n: p.recheck.n, from: p.from });
  return 'go';
}

export async function stepOpenPoints(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const p0 of openPointsOpen(ctx.st())) await ctx.guard(`open point ${p0.id}`, async () => {
    const s = ctx.st();
    const p = openPointsOf(s).find((x) => x.id === p0.id);
    if (!p || p.status !== 'open') return;
    const now = deps.now();
    const decide = (why: string): void => decideByFixedRule(ctx, p, why, now);
    if (p.contract) return stepContractPoint(ctx, p); // #733: a contract point — the plan step is asked, never an order about code
    const about = s.tickets[p.about];
    if (!p.followUp && about?.status === 'merged') { // the ticket it is about is already in the target: a follow-up ticket carries the point (the normal steps start, review and merge it)
      if ((await recheckGate(ctx, p, now)) === 'wait') return; // #744: the raiser tested an OLDER head than the one that merged: ITS implementer re-runs first
      ctx.update((x) => withLoop(openFollowUp(x, p.id, now), x.loop));
      ctx.did(`open point ${p.id}: ${p.about} is merged — follow-up ticket ${openPointsOf(ctx.st()).find((x) => x.id === p.id)?.followUp} opened (followUpOf ${p.about})`, { kind: 'follow-up', point: p.id, ticket: openPointsOf(ctx.st()).find((x) => x.id === p.id)?.followUp ?? p.about, reason: 'about-ticket-merged', about: p.about });
      return;
    }
    const target = p.followUp ?? p.about;
    const tt = s.tickets[target];
    if (!tt || tt.status === 'dropped' || tt.status === 'parked' || tt.parked) { decide(`${target} is ${tt ? (tt.status === 'parked' || tt.parked ? 'parked' : tt.status) : 'gone'} — nothing can address the point`); return; }
    if (p.followUp && tt.status === 'merged') { decide(`${target} is merged and its reviewer never addressed the point (adopted or merged outside the loop) — nothing else can settle it`); return; } // #744: a point never waits for a carrier that is already done
    if (p.followUp) { ctx.waitOn(`point:${p.id}:${target}`, deps.options.stallMs); return; } // the follow-up flows through the ordinary steps; its reviewer settles the point
    const impl = tt.implementer;
    const o = s.loop.pointOrders[String(p.id)];
    const unconnected = o ? [] : unconnectedTowards(s, target, p.from); // #691: a ticket that depends on the raiser gets the order once it is CONNECTED to it (before, it cannot even be reviewed): the connection is the loop's own step, bounded here
    if (unconnected.length) { ctx.waitOn(`point:${p.id}:connect`, deps.options.stallMs); ctx.note(`open point ${p.id}: order to ${target} waits for its connection to ${unconnected.join(', ')}`, { kind: 'skip', point: p.id, ticket: target, reason: 'point-order-waits-for-connection', upstream: unconnected.join(',') }); return; }
    if (!impl || !deps.fleet.live(impl)) { ctx.waitOn(`point:${p.id}:start`, deps.options.stallMs); return; } // `start` puts a fresh implementer on the ticket; the order follows next pass
    const head = tt.head ?? '';
    const send = async (n: number, total: number): Promise<void> => {
      await deps.fleet.wake(impl, renderPointOrder(s, p, n));
      ctx.update((x) => ({ ...x, loop: { ...x.loop, pointOrders: { ...x.loop.pointOrders, [String(p.id)]: { head, n, at: now, total } } } }));
      ctx.did(`open point ${p.id}: order ${n} sent to ${impl} (${p.about})`, { kind: 'order', order: 'point', point: p.id, ticket: p.about, actor: impl, reason: 'open-point', n, total, ...(head ? { head: head12(head) } : {}) });
    };
    if (!o && (await recheckGate(ctx, p, now)) === 'wait') return; // #744: the ticket moved since the head the raiser tested: the raiser re-runs BEFORE the first order
    if (!o) return send(1, 1);
    if (!pointSameSha(o.head, head) && (o.head || head)) { // the implementer pushed since the order: the reviewer reads it (it was briefed with the point)
      const rv = head ? reviewOn(tt, head, tt.tree) : null;
      if (!rv || rv.verdict !== 'approve') { ctx.waitOn(`point:${p.id}:${head}`, deps.options.stallMs); return; } // not read yet / changes requested: the review and corrections steps are on it
      if (o.total >= MAX_POINT_ORDERS) return decide(`${o.total} orders and the approved head ${head.slice(0, 12)} still does not address it`);
      return send(1, o.total + 1); // approved without addressing it: a new order on this head
    }
    const idle = idleNow(ctx, impl);
    const act = idleDecision({ idle, woken: o.n >= 2 }); // idle-rule: session idle, nothing queued for it, the order unanswered: the next rung comes at the next pass, without waiting `orderWaitMs` (a running implementer keeps that wait; the last rung is the fixed rule, not a replacement)
    if (pointMs(now) - pointMs(o.at) < (deps.options.orderWaitMs ?? 15 * 60_000) && act === 'none') { ctx.busy = true; return; } // the implementer is on it
    if (o.n < 2) { if (act === 'wake') ctx.did(idleNote(p.about, impl, idle!, `the answer to open point ${p.id}`, 'woken again'), { ...idleEvent(p.about, impl, idle!, `the answer to open point ${p.id}`, 'wake'), point: p.id }); return send(o.n + 1, o.total + 1); }
    decide(`${o.n} orders to ${impl} and ${p.about} has no new head`);
  });
}
