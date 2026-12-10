// #775 — a head whose CI NEVER DISPATCHED (a lost webhook: series 15 OFF-2, GitHub Actions outage 16:26Z–19:14Z, two heads pushed at 17:41Z never got a run) is re-triggered by the loop, not refused for ever.
// MEASURED: with only the Vercel checks on the head the verdict is `zero-steps` (or `no-checks` with none) — both are RULED refusals (`RULED_REFUSALS`: no order to the author, nothing the author could do), `stepCi` skips a head with 0 checks as « pending »,
// and `ci-rerun` only re-runs RED jobs: nothing in the loop ever acted, the run would have parked at the stall bound.
// The rule: an open, MERGEABLE PR whose head has ZERO Actions runs (`ForgePort.actionsRuns`) for `ciMissingMs` (default 10 min, `--ci-missing-min`) is `ci-missing`; the loop re-delivers the head WITHOUT a new sha (`ForgePort.redeliver`: close + reopen,
// never an empty commit), once per head per window, at most `CI_REDELIVER_MAX` times, then says `unrecovered` (then the ladder's `ci` state tells a person once and NEVER parks, #823; a declared outage freezes every ladder clock, #771). A CONFLICTING head gets no merge ref, so no run can start on it:
// that is the SYNC order of the delivery, never a re-delivery. A declared Actions outage (`LoopDeps.githubStatus`, read by the host) is an EXTERNAL pause in the journal (`pause`/`lift` by `external`): the clocks stop, the run is not stalled, no agent is counted.
// Unknown (`actionsRuns` null / absent, status unreadable) is never « missing » and never « outage ».
import type { LoopCtx } from './fanout-loop.ts';
import { head12 } from './fanout-loop-events.ts';
import { withLoop } from './fanout-loop-side.ts';
import type { LoopSide } from './fanout-loop-side.ts';

export const DEFAULT_CI_MISSING_MS = 10 * 60_000;
/** Re-deliveries of ONE head (one per window); past it the journal says `unrecovered` once and the loop does nothing more for that head. */
export const CI_REDELIVER_MAX = 2;
const OPEN_STATUSES = new Set(['started', 'nominated', 'gated']);
const mins = (ms: number): number => Math.round(ms / 60_000);
type Rec = NonNullable<LoopSide['ciMissing']>[string];

/** The pass: read the Actions runs of every open head, the forge's own status when a head waits on CI, and act. Called by the `ci` step (never a step of its own: LOOP_STEPS is pinned). */
export async function stepCiMissing(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  const forge = deps.forge;
  const thresholdMs = deps.options.ciMissingMs ?? DEFAULT_CI_MISSING_MS;
  if (!forge.actionsRuns || thresholdMs <= 0) return; // a port that cannot count runs (or the rule switched off): not in force, never a guess
  const set = (id: string, rec: Rec | null): void => { ctx.update((x) => { const { [id]: _o, ...rest } = x.loop.ciMissing ?? {}; return withLoop(x, { ...x.loop, ciMissing: rec ? { ...rest, [id]: rec } : rest }); }); };

  // 1. the facts: which open heads have no Actions run at all
  const zero: Array<{ id: string; pr: number; head: string }> = [];
  for (const id of ctx.st().plan?.tickets ?? []) await ctx.guard(`${id} ci-missing`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    const rec = s.loop.ciMissing?.[id];
    if (!t || t.pr === null || t.head === null || !OPEN_STATUSES.has(t.status) || t.parked) { if (rec) set(id, null); return; }
    const pr = await forge.prState(t.pr);
    if (pr.state !== 'open' || pr.mergeable === 'CONFLICTING') { if (rec) set(id, null); return; } // CONFLICTING: no merge ref, so no run can start — the SYNC order is the move (#856: the loop's own `orderConflicting`, approved or not), not a re-delivery
    if (pr.mergeable === 'UNKNOWN') return; // GitHub is still computing it: not a reading
    const runs = await forge.actionsRuns!(t.pr, pr.head);
    if (runs === null) return; // unknown is never « none »
    if (runs > 0) {
      if (rec?.detected) {
        const by = rec.attempts > 0 ? 'redelivery' : 'itself';
        ctx.did(`${id}: CI is running on ${head12(pr.head)} (${runs} run(s)) — ${by === 'redelivery' ? 'the re-delivery worked' : 'it dispatched by itself'}`, { kind: 'ci-missing', ticket: id, reason: 'recovered', pr: t.pr, head: head12(pr.head), by, attempts: rec.attempts, runs, ...(rec.lastAt ? { afterMin: mins(Date.parse(deps.now()) - Date.parse(rec.lastAt)) } : {}) });
      }
      if (rec) set(id, null);
      return;
    }
    zero.push({ id, pr: t.pr, head: pr.head });
  });

  // 2. the forge's own outage: an EXTERNAL pause (like a quota pause) — no clock runs, nobody is counted, the run is not stalled
  const ext = ctx.st().loop.external;
  if (!zero.length && !ext) return;
  let down: boolean | null = null, detail = '';
  if (deps.githubStatus) {
    try { const st = await deps.githubStatus(); down = st.down; detail = st.detail; }
    catch (e) { ctx.note(`ci-missing: the forge's status is unreadable (${e instanceof Error ? e.message : String(e)}) — no outage is assumed or lifted this pass`, { kind: 'error', reason: 'forge-status-unreadable', error: e instanceof Error ? e.message : String(e) }); }
  }
  const now = deps.now();
  if (down === false && ext) {
    const waitedMs = Date.parse(now) - Date.parse(ext.since);
    ctx.update((x) => withLoop(x, { ...x.loop, external: undefined, ciMissing: Object.fromEntries(Object.entries(x.loop.ciMissing ?? {}).map(([k, r]) => [k, { ...r, since: now }])) })); // every head's clock starts again at the lift: the pushes lost in the outage get their full window
    ctx.say(`[pass ${ctx.pass}] external pause lifted after ${mins(waitedMs)} min: ${ext.what} is back — the clocks of the heads without CI start again`, { kind: 'lift', by: 'external', reason: 'forge-outage-over', waitedMs, what: ext.what });
  }
  if (down === true) {
    if (!ext) {
      ctx.update((x) => withLoop(x, { ...x.loop, external: { since: now, what: 'github-actions' } }));
      ctx.say(`[pass ${ctx.pass}] external pause: GitHub Actions is down (${detail || 'declared outage'}) — a head with no CI waits for it; no clock runs, no agent is counted`, { kind: 'pause', by: 'external', reason: 'forge-outage', what: 'github-actions', ...(detail ? { detail } : {}) });
    }
    if (zero.length) ctx.busy = true; // waiting on a service outside the run is work under way, not a stall
    return;
  }
  if (down === null && ext) return; // unreadable while an outage is open: it stays open (never lifted on a guess)

  // 3. each head without a run: the clock, then the re-delivery
  for (const z of zero) await ctx.guard(`${z.id} ci-missing`, async () => {
    const rec = ctx.st().loop.ciMissing?.[z.id];
    if (!rec || rec.head !== z.head) { set(z.id, { head: z.head, since: now, attempts: 0 }); return; } // first seen so (or a new head): the clock starts
    const waitedMs = Date.parse(now) - Date.parse(rec.since);
    const sinceAttempt = rec.lastAt ? Date.parse(now) - Date.parse(rec.lastAt) : Number.POSITIVE_INFINITY;
    if (waitedMs < thresholdMs || sinceAttempt < thresholdMs) return; // inside the window (the first, or the one after an attempt)
    let cur = rec;
    if (!cur.detected) {
      cur = { ...cur, detected: true };
      set(z.id, cur);
      ctx.did(`${z.id}: PR #${z.pr} head ${head12(z.head)} has had no Actions run for ${mins(waitedMs)} min while MERGEABLE — ci-missing`, { kind: 'ci-missing', ticket: z.id, reason: 'detected', pr: z.pr, head: head12(z.head), waitedMin: mins(waitedMs) });
    }
    if (!forge.redeliver || cur.attempts >= CI_REDELIVER_MAX) {
      if (!cur.unrecovered) {
        set(z.id, { ...cur, unrecovered: true });
        ctx.did(`${z.id}: PR #${z.pr} head ${head12(z.head)} still has no CI after ${cur.attempts} re-delivery(ies) — unrecovered (a person, or the ladder, is next)`, { kind: 'ci-missing', ticket: z.id, reason: 'unrecovered', pr: z.pr, head: head12(z.head), attempts: cur.attempts, cause: forge.redeliver ? 'attempts-spent' : 'port-cannot-redeliver' });
      }
      return;
    }
    const n = cur.attempts + 1;
    set(z.id, { ...cur, attempts: n, lastAt: now }); // recorded BEFORE the call: a crash never re-delivers twice in one window
    try {
      const r = await forge.redeliver(z.pr, z.head);
      ctx.did(`${z.id}: PR #${z.pr} head ${head12(z.head)} re-delivered by ${r.via} (attempt ${n}) — no new sha`, { kind: 'ci-missing', ticket: z.id, reason: 'redeliver', via: r.via, n, pr: z.pr, head: head12(z.head) });
    } catch (e) {
      ctx.did(`${z.id}: re-delivering PR #${z.pr} failed (${e instanceof Error ? e.message : String(e)}) — next try in ${mins(thresholdMs)} min`, { kind: 'ci-missing', ticket: z.id, reason: 'redeliver-failed', n, pr: z.pr, head: head12(z.head), error: e instanceof Error ? e.message : String(e) });
    }
  });
}
