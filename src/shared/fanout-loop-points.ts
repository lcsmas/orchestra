// #676 — the loop's share of an OPEN POINT (`orchestra fanout open-point`): the point goes to the `about` ticket's implementer as an ORDER (like SYNC, #628); when `about` is already merged the loop opens a follow-up ticket
// (`followUpOf` set) that carries it; a point nobody addresses is closed by the loop's FIXED RULE, recorded as a decision the report lists — the loop never waits for a person (decision 11).
// Orders are spaced by `orderWaitMs`; the same head after 2 orders, or `MAX_POINT_ORDERS` orders over new heads that approve without addressing it, decides the point.
import type { LoopCtx } from './fanout-loop.ts';
import { withLoop } from './fanout-loop-side.ts';
import { OPEN_POINT_FIXED_RULE, decideOpenPoint, openFollowUp, openPointsOf, openPointsOpen, renderPointOrder, unconnectedTowards } from './fanout-open-point.ts';
import { reviewOn } from './fanout-record.ts';
import { idleDecision, idleNote, idleNow } from './fanout-loop-idle.ts';

/** Orders for ONE point over every head (a new head that approves without addressing it earns a new order): past this the fixed rule decides. */
export const MAX_POINT_ORDERS = 4;
const pointSameSha = (a: string, b: string): boolean => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
const pointMs = (iso: string): number => Date.parse(iso);

export async function stepOpenPoints(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const p0 of openPointsOpen(ctx.st())) await ctx.guard(`open point ${p0.id}`, async () => {
    const s = ctx.st();
    const p = openPointsOf(s).find((x) => x.id === p0.id);
    if (!p || p.status !== 'open') return;
    const now = deps.now();
    const decide = (why: string): void => {
      ctx.update((x) => withLoop(decideOpenPoint(x, p.id, { by: 'loop', text: `${OPEN_POINT_FIXED_RULE} — ${why}`, now }), x.loop));
      ctx.did(`open point ${p.id} (${p.from} → ${p.about}) decided by the fixed rule: ${why}`);
    };
    const about = s.tickets[p.about];
    if (!p.followUp && about?.status === 'merged') { // the ticket it is about is already in the target: a follow-up ticket carries the point (the normal steps start, review and merge it)
      ctx.update((x) => withLoop(openFollowUp(x, p.id, now), x.loop));
      ctx.did(`open point ${p.id}: ${p.about} is merged — follow-up ticket ${openPointsOf(ctx.st()).find((x) => x.id === p.id)?.followUp} opened (followUpOf ${p.about})`);
      return;
    }
    const target = p.followUp ?? p.about;
    const tt = s.tickets[target];
    if (!tt || tt.status === 'dropped' || tt.status === 'parked' || tt.parked) { decide(`${target} is ${tt ? (tt.status === 'parked' || tt.parked ? 'parked' : tt.status) : 'gone'} — nothing can address the point`); return; }
    if (p.followUp) { ctx.waitOn(`point:${p.id}:${target}`, deps.options.stallMs); return; } // the follow-up flows through the ordinary steps; its reviewer settles the point
    const impl = tt.implementer;
    const o = s.loop.pointOrders[String(p.id)];
    const unconnected = o ? [] : unconnectedTowards(s, target, p.from); // #691: a ticket that depends on the raiser gets the order once it is CONNECTED to it (before, it cannot even be reviewed): the connection is the loop's own step, bounded here
    if (unconnected.length) { ctx.waitOn(`point:${p.id}:connect`, deps.options.stallMs); ctx.note(`open point ${p.id}: order to ${target} waits for its connection to ${unconnected.join(', ')}`); return; }
    if (!impl || !deps.fleet.live(impl)) { ctx.waitOn(`point:${p.id}:start`, deps.options.stallMs); return; } // `start` puts a fresh implementer on the ticket; the order follows next pass
    const head = tt.head ?? '';
    const send = async (n: number, total: number, strict = false): Promise<void> => {
      await deps.fleet.wake(impl, renderPointOrder(s, p, n, strict));
      ctx.update((x) => ({ ...x, loop: { ...x.loop, pointOrders: { ...x.loop.pointOrders, [String(p.id)]: { head, n, at: now, total, ...(strict ? { strict: true as const } : {}) } } } }));
      ctx.did(`open point ${p.id}: ${strict ? 'STRICT reading ordered' : `order ${n} sent`} to ${impl} (${p.about})`);
    };
    // Rule 1: the fixed rule does NOT close a choice point (a choice that narrows its own ticket): the implementer gets the strict reading ONCE, and the point stays open until its reviewer answers it or a decision is recorded
    const exhausted = async (why: string): Promise<void> => { // reached with no strict reading out yet: a new head (the new-head branch) or a strict one already waited on at the line below
      if (p.choice === undefined) return decide(why);
      return send(Math.max(2, o!.n), o!.total + 1, true);
    };
    if (!o) return send(1, 1);
    if (!pointSameSha(o.head, head) && (o.head || head)) { // the implementer pushed since the order: the reviewer reads it (it was briefed with the point)
      const rv = head ? reviewOn(tt, head, tt.tree) : null;
      if (!rv || rv.verdict !== 'approve') { ctx.waitOn(`point:${p.id}:${head}`, deps.options.stallMs); return; } // not read yet / changes requested: the review and corrections steps are on it
      if (o.total >= MAX_POINT_ORDERS) return exhausted(`${o.total} orders and the approved head ${head.slice(0, 12)} still does not address it`);
      return send(1, o.total + 1); // approved without addressing it: a new order on this head
    }
    if (p.choice !== undefined && o.strict) { ctx.waitOn(`point:${p.id}:strict`, deps.options.stallMs); ctx.note(`open point ${p.id}: choice ${p.choice} of ${p.about} stays OPEN — strict reading ordered, no new head; only its reviewer or a recorded decision settles it`); return; } // the strict reading is out: nothing more to order, nothing to decide (#704: the ONLY guard — a new head orders it again)
    const idle = idleNow(ctx, impl);
    const act = idleDecision({ idle, woken: o.n >= 2 }); // idle-rule: session idle, nothing queued for it, the order unanswered: the next rung comes at the next pass, without waiting `orderWaitMs` (a running implementer keeps that wait; the last rung is the fixed rule, not a replacement)
    if (pointMs(now) - pointMs(o.at) < (deps.options.orderWaitMs ?? 15 * 60_000) && act === 'none') { ctx.busy = true; return; } // the implementer is on it
    if (o.n < 2) { if (act === 'wake') ctx.did(idleNote(p.about, impl, idle!, `the answer to open point ${p.id}`, 'woken again')); return send(o.n + 1, o.total + 1); }
    await exhausted(`${o.n} orders to ${impl} and ${p.about} has no new head`);
  });
}
