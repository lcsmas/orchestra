// #751 — two rules so that no turn waits without a clock (ON-1, v0.5.407: NMC-6490 sat 90+ min behind « fixed — no code change »).
//  1. RE-READ: an implementer that reports `fixed` while its head is UNCHANGED (what it fixed is in the PR body / title / a link, not in the code) starts a new review round of the SAME head: the same reviewer is told to read the
//     PR again and record again (`rereadOpen` lets it, fanout-record.ts). The new verdict goes through the ordinary corrections, so the round limit (the same open findings on the same tree twice) and `REREAD_MAX` still apply.
//  2. WATCH: a ticket whose state has not changed for `watchMs` (default 20 min) while an AGENT owes the next move gets ONE typed `escalate` event and ONE re-dispatch of what its turn names (the corrections batch, a reminder);
//     an implementer that is running / queued / bus-pending is not touched (#747); a turn owned by the loop / CI / an upstream / a reviewer's record / an order's own ladder already has its clock.
import type { LoopCtx } from './fanout-loop.ts';
import type { LoopState } from './fanout-loop-side.ts';
import { withLoop } from './fanout-loop-side.ts';
import { head12 } from './fanout-loop-events.ts';
import { idleNow, owedAgent, withPreface } from './fanout-loop-idle.ts';
import { busWakePending } from './fanout-loop-deliver.ts';
import { batchTextOf } from './fanout-loop-corrections.ts';
import { countsThrough, reviewOn, rereadOpen } from './fanout-record.ts';
import { recordReread } from './fanout-review.ts';
import { parkTicket } from './fanout-state.ts';

/** Re-reads of ONE head: past it the ticket is left to the watch (and the run's stall bound). */
export const REREAD_MAX = 3;
/** The watch's default: a ticket with no state change for this long is escalated (`LoopOptions.watchMs`; 0 = off). */
export const DEFAULT_WATCH_MS = 20 * 60_000;

const isOpen = (s: LoopState, id: string): boolean => { const t = s.tickets[id]; return !!t && t.status !== 'merged' && t.status !== 'dropped' && t.status !== 'parked'; };
const openTickets = (s: LoopState): string[] => (s.plan?.tickets ?? []).filter((id) => isOpen(s, id));
const sameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
const mins = (ms: number): number => Math.round(ms / 60_000);

/** `<ticket>: fixed — …` (the verb) or `fixed — …` (a bare note): the implementer's « fixed » status. */
export const isFixedStatus = (body: string): boolean => /^(?:[^\s:]+:\s*)?fixed\b/i.test(body.trim());

export function renderRereadOrder(i: { ticket: string; head: string; pr: number | null; note: string; open: string[]; n: number }): string {
  return [
    `RE-READ ${i.ticket} ${i.head.slice(0, 12)}`,
    `${i.ticket}: its implementer reports « fixed »${i.note ? ` (${i.note.slice(0, 200)})` : ''} and the head is UNCHANGED at ${i.head.slice(0, 12)} — what it fixed is outside the code: the PR body, its title, a link.`,
    `Your last verdict on this head was changes-requested (open: ${i.open.join(', ') || 'none recorded'}). Read PR ${i.pr ? `#${i.pr}` : ''} again — body, title, metadata${i.pr ? ` (\`gh pr view ${i.pr} --json title,body\`)` : ''} — on the SAME head, then record a NEW verdict on ${i.head.slice(0, 12)}.`,
    `List in "fixed" every finding the PR now settles (a "process" finding is closed by the PR body); a finding that is still true stays open. The record is the answer: a message is not. (re-read ${i.n} of this head)`,
  ].join('\n');
}

/** Rule 1 — read the `fixed` signal of every ticket: a new head consumes it (the ordinary re-review), an unchanged one starts a re-read of the same head. */
export async function stepRereads(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  for (const id of openTickets(ctx.st())) await ctx.guard(`${id} reread`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    const fixed = s.loop.fixed?.[id];
    const drop = (): void => { ctx.update((x) => { const { [id]: _f, ...rest } = x.loop.fixed ?? {}; return withLoop(x, { ...x.loop, fixed: rest }); }); };
    if (!t.head || !t.pr) return; // not reviewable yet: the signal waits (the nomination / PR steps own this)
    const cur = reviewOn(t, t.head, t.tree);
    const rv = t.review?.reviewer?.id ?? null;
    if (rereadOpen(t, t.head)) { // a re-read is out: the reviewer owes the record — judged on what its wake PRODUCED (the idle rule), replaced when dead
      if (!rv) return;
      const key = `reread:${id}:${t.head}:${t.review?.briefs.filter((b) => b.kind === 'reread' && sameSha(b.head, t.head!)).length ?? 0}`;
      if (!deps.fleet.live(rv)) {
        const rkey = `reread:${id}:${t.head}`;
        const died = s.loop.replaced[rkey] ?? 0;
        if (died >= (deps.options.maxReplacements ?? 2)) {
          const reason = `reviewer died ${died} times re-reading ${t.head.slice(0, 12)}`;
          ctx.update((x) => (x.tickets[id].status === 'parked' ? x : parkTicket(x, id, { cause: 'situation', reason }, deps.now())));
          ctx.did(`parked ${id}: ${reason}`, { kind: 'park', ticket: id, reason: 'reviewer-died-too-often', cause: 'situation', actor: 'a person', deaths: died, head: head12(t.head) });
          return;
        }
        const r = await deps.fleet.spawnReviewer(id, t.head); // a dead reviewer is replaced; the open re-read brief (newer than its last review) still lets the replacement record on this head
        ctx.update((x) => ({ ...x, loop: { ...x.loop, replaced: { ...x.loop.replaced, [rkey]: died + 1 } } }));
        ctx.did(`reviewer ${r.id} re-reads ${id} at ${t.head.slice(0, 12)} (${rv} is gone)`, { kind: 'replace', role: 'reviewer', ticket: id, actor: r.id, reason: 'died', via: 'reread', was: rv, head: head12(t.head) });
        return;
      }
      const brief = [...(t.review?.briefs ?? [])].reverse().find((b) => b.kind === 'reread');
      const v = await owedAgent(ctx, { key, ws: rv, ticket: id, role: 'reviewer', head: t.head, what: `a NEW verdict on ${t.head.slice(0, 12)} (re-read)`, wake: (p) => deps.fleet.wake(rv, withPreface(p, brief?.text ?? '')), replace: async () => { await deps.fleet.replaceReviewer?.(id); } });
      if (v === 'stalled' || v === 'replaced') return;
      ctx.waitOn(`reread:${id}:${t.head}`, deps.options.stallMs);
      return;
    }
    if (!fixed) return;
    if (!cur || !sameSha(cur.head, t.head)) { drop(); return; } // the head moved (a new sha, even with the same tree): the ordinary re-review reads it (stepReview / corrections wake the reviewer on it)
    if (cur.verdict !== 'changes-requested') { drop(); return; } // approved on this content: nothing to re-read
    const rnd = (t.rounds ?? []).find((q) => q.n === cur.n);
    if (!rnd) return; // its batch is not sent yet: the signal is read once it is
    if (Date.parse(fixed.at) < Date.parse(rnd.at)) { drop(); return; } // reported before the batch went out: not an answer to it
    const done = t.review?.briefs.filter((b) => b.kind === 'reread' && sameSha(b.head, t.head!)).length ?? 0;
    if (done >= REREAD_MAX) {
      drop();
      ctx.note(`${id}: « fixed » on the unchanged head ${t.head.slice(0, 12)} — ${done} re-reads of this head already: not read again`, { kind: 'skip', ticket: id, reason: 'reread-limit', head: head12(t.head), n: done });
      return;
    }
    if (!rv) return;
    const open = countsThrough(t, cur.n).open;
    const text = renderRereadOrder({ ticket: id, head: t.head, pr: t.pr, note: fixed.note, open, n: done + 1 });
    const now = deps.now();
    ctx.update((x) => {
      const { [id]: _f, ...rest } = x.loop.fixed ?? {};
      return withLoop(recordReread(x, id, { head: t.head!, text, now }), { ...x.loop, fixed: rest });
    });
    if (deps.fleet.live(rv)) {
      await deps.fleet.wake(rv, text);
      ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [`reread:${id}:${t.head}:${done + 1}`]: { wokenAt: now } } }));
    } // a dead reviewer is replaced at the next pass (above), the open re-read brief is what lets its replacement record
    ctx.did(`${id}: « fixed » on the unchanged head ${t.head.slice(0, 12)} — review ${(t.reviews ?? []).length + 1} of the SAME head asked of ${rv} (re-read ${done + 1} of ${REREAD_MAX}; the PR body / metadata)`, { kind: 'reread', ticket: id, actor: rv, reason: 'fixed-no-new-head', head: head12(t.head), review: cur.n, round: done + 1 });
  });
}

/** What a ticket's state looks like to the watch: anything an agent or the loop CHANGED about it. The watch's own re-dispatch is not in it. */
function fingerprint(s: LoopState, id: string): string {
  const t = s.tickets[id];
  const o = s.loop.orders[id];
  return JSON.stringify([t.status, t.head, t.pr, t.implementer, t.review?.reviewer?.id ?? null, (t.reviews ?? []).length, t.review?.briefs?.length ?? 0, (t.rounds ?? []).length,
    countsThrough(t, (t.reviews ?? []).length).open.length, Object.values(t.findings).filter((f) => f.settled || f.decision).length, o ? [o.head, o.n, !!o.replacing] : null, s.loop.nominated?.[id]?.head ?? null, Object.keys(s.loop.asked[id] ?? {}).length, Object.keys(t.builtOn).length]);
}

type Target = { role: 'implementer'; ws: string; redo: 'batch' | 'reminder' } | null;
/** The IMPLEMENTER whose turn it is and what to send it again — null when the turn is the loop's, CI's, an upstream's, a reviewer's (`stepReview`'s idle ladder owns an owed record), or has its own ladder (a delivery order, an open point, a CONNECT / nomination order, an owed re-read). */
function targetOf(ctx: LoopCtx, s: LoopState, id: string): Target {
  const t = s.tickets[id];
  const live = (ws: string): boolean => ctx.deps.fleet.live(ws);
  if (id in s.loop.held || !t.implementer || !live(t.implementer)) return null;
  if (!t.head) return { role: 'implementer', ws: t.implementer, redo: 'reminder' }; // no head: the next move is its code. A head with no PR (no review: `last` below) waits on a CONNECT / its nomination order — each has its own ladder
  const last = reviewOn(t, t.head, t.tree);
  if (!last) return null;
  if (last.verdict === 'changes-requested') return rereadOpen(t, t.head) ? null : { role: 'implementer', ws: t.implementer, redo: 'batch' };
  return null;
}

/** Rule 2 — the clock of every ticket: no state change for `watchMs` while an agent owes the next move = ONE `escalate` event and ONE re-dispatch (never to a running / queued / bus-pending agent). */
export async function stepWatch(ctx: LoopCtx, h: { turnOf: (s: LoopState, id: string) => string }): Promise<void> {
  const { deps } = ctx;
  const watchMs = deps.options.watchMs ?? DEFAULT_WATCH_MS;
  if (watchMs <= 0) return;
  const was = ctx.step;
  ctx.step = 'watch';
  for (const id of openTickets(ctx.st())) await ctx.guard(`${id} watch`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    const now = deps.now();
    const fp = fingerprint(s, id);
    const w = s.loop.watch?.[id];
    if (!w || w.fp !== fp) { ctx.update((x) => withLoop(x, { ...x.loop, watch: { ...x.loop.watch, [id]: { fp, since: now } } })); return; }
    const waited = Date.parse(now) - Date.parse(w.since);
    if (w.escalated || waited < watchMs) return;
    const tg = targetOf(ctx, s, id);
    if (!tg) return;
    const idle = idleNow(ctx, tg.ws);
    if (idle === null || busWakePending(ctx, tg.ws)) return; // running / queued / its order still on the host's wake: the turn is under way, the next pass reads it again
    const turn = h.turnOf(s, id).slice(0, 120);
    let sent = false;
    const lead = `${id}: no state change for ${mins(waited)} min — ${turn}`;
    if (tg.redo === 'batch') {
      const b = batchTextOf(s, id);
      if (b) {
        await deps.fleet.wake(tg.ws, b.text);
        ctx.did(`${lead} — the corrections batch of round ${b.round} sent again to ${tg.ws}`, { kind: 'order', order: 'corrections', ticket: id, reason: 'no-state-change', actor: tg.ws, round: b.round, findings: b.findings, head: head12(b.head), resend: true });
        sent = true;
      }
    } else {
      await deps.fleet.wake(tg.ws, [`REMINDER — the loop has seen no change on ${id} for ${mins(waited)} min and the next move is yours: ${turn}.`, `Do it now (push your branch and run \`orchestra fanout nominate ${id}\` / \`orchestra fanout status ${id} <code>\`), then say so — do not answer with a message instead.`].join('\n'));
      ctx.did(`${lead} — the implementer ${tg.ws} reminded of what it owes`, { kind: 'order', order: 'reminder', ticket: id, actor: tg.ws, reason: 'no-state-change', what: turn, idleMin: mins(idle) });
      sent = true;
    }
    ctx.event({ kind: 'escalate', role: tg.role, ticket: id, actor: tg.ws, reason: 'no-state-change', what: turn, to: sent ? 'redispatch' : 'none', waitedMin: mins(waited), idleMin: mins(idle) });
    ctx.update((x) => withLoop(x, { ...x.loop, watch: { ...x.loop.watch, [id]: { ...x.loop.watch![id], escalated: true as const } } }));
  });
  ctx.step = was;
}

