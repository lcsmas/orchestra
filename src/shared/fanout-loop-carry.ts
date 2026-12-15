// #930 — an approved ticket's head MOVES (a clean re-sync with the target after an upstream merged, new code, a resolved conflict): git, not an agent, says whether the ticket's OWN patch changed.
//  same patch → the approval is CARRIED to the new head (a recorded entry on it, journal `approval-carried`): no review order; delivery still waits for the head's green CI like any approval.
//  different patch → the review order's brief carries ONLY the interdiff (the sidecar `interdiff`, rendered by `fanout review`), and the reviewer answers on it.
// Anything git cannot read, any open finding, any hold that is not about the base: the full review of today.
import type { LoopCtx } from './fanout-loop.ts';
import { withLoop, type LoopSide, type LoopState } from './fanout-loop-side.ts';
import { head12 } from './fanout-loop-events.ts';
import { countsThrough, carryApproval, reviewOn } from './fanout-record.ts';
import { blockingMinors } from './fanout-state.ts';

const sameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
const isOpen = (s: LoopState, id: string): boolean => { const t = s.tickets[id]; return !!t && t.status !== 'merged' && t.status !== 'dropped' && t.status !== 'parked'; };

/** The interdiff the loop wrote for `ticket` at `head` (what `fanout review` hands to the brief); null = none for this head. */
export const interdiffOf = (side: Pick<LoopSide, 'interdiff'>, ticket: string, head: string): { from: string; text: string } | null => {
  const d = side.interdiff?.[ticket];
  return d && sameSha(d.head, head) ? { from: d.from, text: d.text } : null;
};

/** For every open ticket whose current head has no verdict yet and whose LAST review approved with nothing blocking open: carry the approval when git says the own patch is the same, else leave the interdiff for the review order. Runs before the review order of the pass. */
export async function stepCarry(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  const compare = deps.git.patchCompare?.bind(deps.git);
  if (!compare) return;
  for (const id of (ctx.st().plan?.tickets ?? []).filter((x) => isOpen(ctx.st(), x))) await ctx.guard(`${id} carry`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    if (!t.head || !t.pr || reviewOn(t, t.head, t.tree)) return; // nothing to carry to, or a verdict on this content is recorded
    if (interdiffOf(s.loop, id, t.head)) return; // the interdiff of THIS head is written: the review order is what is left (held or not), never read again
    const last = t.review?.briefs[t.review.briefs.length - 1];
    if (last && sameSha(last.head, t.head)) return; // a reviewer was already briefed on this head: the review is under way, never undone by a later reading
    const prev = (t.reviews ?? []).at(-1);
    if (!prev || prev.verdict !== 'approve' || sameSha(prev.head, t.head)) return; // only an APPROVED head that moved: a changes-requested one is fixed and read in full
    const c = countsThrough(t, prev.n);
    if (c.blocking > 0 || c.major > 0 || blockingMinors(s, id).length) return; // the approval was held: what lifts it is a reviewer reading the fix
    let cmp: Awaited<ReturnType<typeof compare>> = null;
    try { cmp = await compare(prev.head, t.head, s.target); } catch { cmp = null; } // git unreadable = unknown, never « same »
    if (!cmp) { ctx.note(`${id}: head ${t.head.slice(0, 12)} moved from the approved ${prev.head.slice(0, 12)} and git could not compare the ticket's own patch — reviewed in full`, { kind: 'skip', ticket: id, reason: 'patch-unreadable', head: head12(t.head), from: head12(prev.head) }); return; }
    if (cmp.same) {
      ctx.update((x) => withLoop(carryApproval(x, id, { from: prev, head: t.head!, tree: t.tree ?? null, now: deps.now() }), x.loop));
      ctx.did(`${id}: approval of ${prev.head.slice(0, 12)} carried to ${t.head.slice(0, 12)} — its own patch is unchanged (only the base moved); no review order, delivery waits for the head's green CI`, { kind: 'approval-carried', ticket: id, reason: 'same-patch', head: head12(t.head), from: head12(prev.head), round: prev.n });
      return;
    }
    ctx.update((x) => ({ ...x, loop: { ...x.loop, interdiff: { ...(x.loop.interdiff ?? {}), [id]: { head: t.head!, from: prev.head, text: cmp!.interdiff, at: deps.now() } } } }));
  });
}
