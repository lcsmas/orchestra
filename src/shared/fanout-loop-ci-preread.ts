// #794 (2nd round, switch `criteriaTests`) — the loop reads the head's CI log BEFORE the reviewer is briefed: the point is to AVOID the local run (cost, Docker), not to refuse it after the fact.
// For a head not yet read by a reviewer, the loop takes the test files from the implementer's PR body (`## Criteria tests`), reads the CI log of that exact head (`ForgePort.ciTestLog`):
// · CI finished → the criteria the log proves are kept in `loop.ciReads` and handed to the reviewer's brief as ALREADY PROVEN (job + line, the exact record); the reviewer runs only the rest (`fanout-review-host.ts` → `provenLinesOf`)
// · CI not finished (a job running, or no run yet: the #775 ci-missing rule re-delivers it) → NO review order goes out: stepReview and the corrections' reviewer wake wait, up to `ciWaitMs` (default 20 min), then the reviewer runs what is left (`wait-expired`, journaled)
// Nothing here runs without the switch, a forge that reads a log + a PR body, or `ciWaitMs` > 0. Called by `stepReview` (before the corrections step of the same pass).
import type { LoopCtx } from './fanout-loop.ts';
import { head12 } from './fanout-loop-events.ts';
import { withLoop } from './fanout-loop-side.ts';
import type { LoopState } from './fanout-loop-side.ts';
import { criteriaTestsOfBody, readTestFile, type CiReadItem } from './fanout-loop-ci-read.ts';
import { parseTestRef } from './fanout-criteria-tests.ts';
import { reviewOn } from './fanout-record.ts';
import { criteriaTestsOn } from './fanout-state.ts';

export const DEFAULT_CI_WAIT_MS = 20 * 60_000;
const loopSameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
const mins = (ms: number): number => Math.round(ms / 60_000);

/** Is the review order of `id` at `head` held back for the CI of that head? (read by `stepReview` and by the corrections' reviewer wake) */
export const ciPreHeld = (s: Pick<LoopState, 'loop'>, id: string, head: string): boolean => { const p = s.loop?.ciPre?.[id]; return !!p && p.state === 'wait' && loopSameSha(p.head, head); };

export async function stepCiPreRead(ctx: LoopCtx, active: string[]): Promise<void> {
  const { deps } = ctx;
  const waitMs = deps.options.ciWaitMs ?? DEFAULT_CI_WAIT_MS;
  if (!criteriaTestsOn(ctx.st()) || !deps.forge.ciTestLog || !deps.forge.prBody || waitMs <= 0) return;
  const set = (id: string, rec: NonNullable<LoopState['loop']['ciPre']>[string]): void => { ctx.update((x) => withLoop(x, { ...x.loop, ciPre: { ...x.loop.ciPre, [id]: rec } })); };
  for (const id of active) await ctx.guard(`${id} ci-preread`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    if (!t.head || !t.pr || reviewOn(t, t.head, t.tree)) return;
    const last = t.review?.briefs[t.review.briefs.length - 1];
    if (last && loopSameSha(last.head, t.head)) return; // the reviewer is already briefed on this head
    const cur = s.loop.ciPre?.[id];
    if (cur && loopSameSha(cur.head, t.head) && cur.state !== 'wait') return; // read (or the wait is spent) for this head
    const now = deps.now();
    const since = cur && loopSameSha(cur.head, t.head) ? cur.since : now;
    const criteria = criteriaTestsOfBody(await deps.forge.prBody!(t.pr));
    const files = [...new Set(Object.values(criteria).map((r) => parseTestRef(r)?.path ?? '').filter(Boolean))];
    const ev = { ticket: id, head: head12(t.head), review: (t.reviews ?? []).length + 1 };
    if (!files.length) { set(id, { head: t.head, since, state: 'ready', criteria: {} }); return; } // the PR names no test: nothing to read, the reviewer finds them as before
    const log = await deps.forge.ciTestLog!(t.pr, t.head, files);
    if (log === null) { set(id, { head: t.head, since, state: 'ready', criteria: {} }); return; } // unknown (the head moved, the log cannot be read): the pre-#794 path
    const reads: Record<string, CiReadItem> = Object.fromEntries(files.map((f) => [f, readTestFile(f, log)]));
    const open = Object.entries(reads).filter(([, r]) => r.read === 'pending' || r.read === 'no-run');
    if (open.length) { // CI of this head not finished (or no run yet): no review order, never a local run, until the bound
      const waitedMs = Date.parse(now) - Date.parse(since);
      if (waitedMs >= waitMs) {
        set(id, { head: t.head, since, state: 'expired', criteria });
        ctx.did(`${id}: the CI of ${t.head.slice(0, 12)} is still not read after ${mins(waitedMs)} min — the reviewer is briefed and runs what the CI does not prove`, { kind: 'criteria-ci', ...ev, reason: 'wait-expired', waitedMin: mins(waitedMs), reads: open.map(([f, r]) => `${f}=${r.read}`) });
        return;
      }
      if (!cur || !loopSameSha(cur.head, t.head)) set(id, { head: t.head, since, state: 'wait', criteria });
      ctx.once(`${id}: review order for ${t.head.slice(0, 12)} waits for its CI (${open.map(([, r]) => r.read).join(', ')}) — up to ${mins(waitMs)} min, then the reviewer runs the tests itself`, { kind: 'criteria-ci', ...ev, reason: 'ci-wait', reads: open.map(([f, r]) => `${f}=${r.read}`) });
      ctx.waitOn(`ciwait:${id}:${t.head}`, waitMs);
      return;
    }
    const conclusive = Object.fromEntries(Object.entries(reads).filter(([, r]) => r.read !== 'pending' && r.read !== 'no-run')) as NonNullable<LoopState['loop']['ciReads']>[string]['reads'];
    ctx.update((x) => withLoop(x, { ...x.loop, ciReads: { ...x.loop.ciReads, [id]: { head: t.head!, at: now, reads: conclusive } }, ...(Object.values(conclusive).some((r) => r.read === 'no-report') ? { ciNoReport: true as const } : {}), ciPre: { ...x.loop.ciPre, [id]: { head: t.head!, since, state: 'ready', criteria } } }));
    const proven = Object.entries(criteria).filter(([, r]) => { const x = reads[parseTestRef(r)?.path ?? '']; return x?.read === 'ci' || x?.read === 'ci-red'; }).map(([k]) => k);
    ctx.did(`${id}: the loop read the JUnit reports of the CI of ${t.head.slice(0, 12)} before the review — criteria ${proven.length ? proven.join(', ') : 'none'} proven by CI, ${Object.keys(criteria).length - proven.length} left to the reviewer`, { kind: 'criteria-ci', ...ev, reason: 'pre-read', proven: proven.length, left: Object.keys(criteria).length - proven.length, reads: Object.entries(criteria).map(([k, r]) => `${k}=${reads[parseTestRef(r)?.path ?? ''].read}`) });
  });
}
