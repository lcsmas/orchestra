// #744 — an implementer that signals a head with NO commit of its own (the tip is already in the target): never nominated, never adopted as merged, never a PR (the forge refuses `No commits between`).
// A FOLLOW-UP carrying an open point is CLAIMING « nothing to change »: its head is recorded, a REVIEWER verifies the claim (stepReview, `emptyClaimPoints`) — approve with the point `addressed` settles it and this step drops the carrier (never merged), changes-requested
// sends the implementer back (corrections). Any other ticket gets an order to push work (2 at most, the idle rule spaces them), then a bounded wait for a person.
import type { LoopCtx } from './fanout-loop.ts';
import { head12 } from './fanout-loop-events.ts';
import { idleDecision, idleNow } from './fanout-loop-idle.ts';
import { withLoop } from './fanout-loop-side.ts';
import { openPointsOpen } from './fanout-open-point.ts';
import { applyTicketPatch } from './fanout-state.ts';

/** Orders to push work before the last rung (the fixed rule for a follow-up; a bounded wait for any other ticket). */
export const EMPTY_HEAD_ORDERS = 2;

export function renderEmptyHeadOrder(i: { ticket: string; target: string; head: string; n: number }): string {
  return [
    `EMPTY HEAD ${i.ticket}${i.n > 1 ? ` (order ${i.n}: your branch has not moved)` : ''}`,
    `${i.ticket}: your branch is at ${i.head.slice(0, 12)}, which is already in ${i.target} (or holds only ${i.target} merged in) — it holds no change of its own, so there is nothing to nominate, to open a PR for or to review.`,
    `Push the change your ticket asks for, then run \`orchestra fanout status ${i.ticket} pushed "<new head sha>"\`. If there is nothing to change, say so with \`orchestra fanout status ${i.ticket} blocked "<why>"\`.`,
  ].join('\n');
}

/** #1004 — a head that holds nothing of its own over the target: contained in it (#744) OR only the target merged into a branch that has no change of its own (its tree is its merge-base's). A port that cannot read the second keeps #744's reading. */
export async function headHoldsNothing(deps: LoopCtx['deps'], head: string, target: string): Promise<boolean> {
  if (await deps.git.isMerged(head, target)) return true;
  return (await deps.git.ownPatchEmpty?.(head, target)) === true;
}

const isOpen = (status: string): boolean => status !== 'merged' && status !== 'dropped' && status !== 'parked';

export async function stepEmptyHeads(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const id of Object.keys(ctx.st().loop.emptyHeads ?? {})) await ctx.guard(`${id} empty-head`, async () => {
    const s = ctx.st();
    const e = s.loop.emptyHeads?.[id];
    const t = s.tickets[id];
    if (!e) return;
    const forget = (x: ReturnType<LoopCtx['st']>): ReturnType<LoopCtx['st']> => { const { [id]: _g, ...rest } = x.loop.emptyHeads ?? {}; return withLoop(x, { ...x.loop, emptyHeads: rest }); };
    if (!t || !t.branch || !isOpen(t.status)) { ctx.update(forget); return; }
    const head = await deps.git.head(t.branch);
    if (!head || !(await headHoldsNothing(deps, head, s.target))) { ctx.update(forget); return; } // it pushed (`nominations` reads the new head) or the branch is gone (reconcile says so)
    if (e.claim) { // the claim of a follow-up: the reviewer and the corrections own it; this step only closes the carrier once its point is no longer open
      const open = openPointsOpen(s).filter((p) => p.followUp === id);
      if (open.length) return;
      const how = (s.openPoints ?? []).find((p) => p.followUp === id)?.settled?.how;
      ctx.update((x) => forget(withLoop(applyTicketPatch(x, id, { status: 'dropped' }, deps.now()), x.loop)));
      ctx.did(`${id}: its point is settled (${how === 'addressed' ? 'its reviewer verified « nothing to change »' : 'decided'}) and it holds no commit — it leaves the run, never as merged`, { kind: 'drop', ticket: id, reason: how === 'addressed' ? 'nothing-to-change-verified' : 'point-decided', head: head12(head) });
      return;
    }
    const impl = t.implementer;
    if (!impl || !deps.fleet.live(impl)) { ctx.waitOn(`empty:${id}:start`, deps.options.stallMs); return; } // `start` puts a fresh implementer on the branch; the order follows next pass
    const now = deps.now();
    const send = async (n: number): Promise<void> => {
      await deps.fleet.wake(impl, renderEmptyHeadOrder({ ticket: id, target: s.target, head, n }));
      ctx.update((x) => withLoop(x, { ...x.loop, emptyHeads: { ...x.loop.emptyHeads, [id]: { head, n, at: now } } }));
      ctx.did(`${id}: ${head.slice(0, 12)} is already in ${s.target} — order ${n} sent to ${impl} to push work`, { kind: 'order', order: 'push', ticket: id, actor: impl, reason: 'empty-head', n, head: head12(head) });
    };
    if (e.n < 1) return send(1);
    const idle = idleNow(ctx, impl);
    const act = idleDecision({ idle, woken: e.n >= EMPTY_HEAD_ORDERS }); // idle-rule: the order read and the branch still empty = the next rung at the next pass; a running implementer keeps the orderWaitMs clock
    if (Date.parse(now) - Date.parse(e.at) < (deps.options.orderWaitMs ?? 15 * 60_000) && act === 'none') { ctx.busy = true; return; }
    if (e.n < EMPTY_HEAD_ORDERS) return send(e.n + 1);
    ctx.waitOn(`empty:${id}:orders`, deps.options.stallMs); // any other ticket: a bounded wait, then the run stalls for a person — never an adoption, never a PR on nothing
    ctx.note(`${id}: ${e.n} orders and its branch still holds nothing beyond ${s.target} — waiting for a person`, { kind: 'skip', ticket: id, reason: 'empty-head-unanswered', head: head12(head), n: e.n });
  });
}
