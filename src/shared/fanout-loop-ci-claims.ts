// #753 rule 1 (loop side) — a criterion's test may be proven by the CI of the exact head: the reviewer records `{"source":"ci","job":"<check name>","line":"<the test's line in that job>"}` instead of running a test whose stack it cannot start.
// ON-1 (v0.5.408, NMC-6512): CI ran the implementer's tests green on head 3b1ecde3 while the reviewer, refused its own Postgres + Redis by the Docker relay, recorded `tests: null` ×4. The record checks the SHAPE (job, a line that names the test, the test is on the head);
// the LOOP checks the CLAIM through the forge port: the job named is a check of the head the reviewer read, it concluded green and ran steps. A claim the forge does not bear out holds the approval and sends the reviewer ONE re-read of that head.
// Pure judgement here; `gateCiClaims` is the step (called from `stepApprovals`).
import type { LoopCtx } from './fanout-loop.ts';
import { head12 } from './fanout-loop-events.ts';
import { rereadOpen, reviewOn } from './fanout-record.ts';
import { recordReread } from './fanout-review.ts';
import { criteriaTestsOn, parkTicket, type ReviewEntry } from './fanout-state.ts';
import type { ForgeCheck } from './fanout-loop-ports.ts';
import { REREAD_MAX } from './fanout-loop-reread.ts';

export interface CiClaim { k: string; test: string; job: string }
export const ciClaimsOf = (rv: Pick<ReviewEntry, 'tests'>): CiClaim[] => Object.entries(rv.tests ?? {}).filter(([, t]) => t.source === 'ci' && t.test !== null && !!t.job).map(([k, t]) => ({ k, test: t.test!, job: t.job! })).sort((a, b) => Number(a.k) - Number(b.k));

export type ClaimWhy = 'job-absent' | 'job-red' | 'job-ran-nothing';
export interface ClaimJudgement { verified: string[]; pending: string[]; refused: Array<{ job: string; why: ClaimWhy }> }
/** The forge's checks of the head against the jobs the reviewer cited (exact check name): green with steps = verified, pending = not yet, anything else = refused with its reason. */
export function judgeCiClaims(claims: CiClaim[], checks: ForgeCheck[]): ClaimJudgement {
  const out: ClaimJudgement = { verified: [], pending: [], refused: [] };
  for (const job of [...new Set(claims.map((c) => c.job))]) {
    const c = checks.find((x) => x.name === job);
    if (!c) out.refused.push({ job, why: 'job-absent' });
    else if (c.status === 'pending') out.pending.push(job);
    else if (c.status === 'red') out.refused.push({ job, why: 'job-red' });
    else if (!(c.steps && c.steps > 0)) out.refused.push({ job, why: 'job-ran-nothing' });
    else out.verified.push(job);
  }
  return out;
}

export function renderClaimRefusal(i: { ticket: string; head: string; claims: CiClaim[]; refused: ClaimJudgement['refused'] }): string {
  const bad = new Set(i.refused.map((r) => r.job));
  return [
    `RE-READ ${i.ticket} ${i.head.slice(0, 12)}`,
    `${i.ticket}: your verdict on ${i.head.slice(0, 12)} proves criterion test(s) ${i.claims.filter((c) => bad.has(c.job)).map((c) => c.k).join(', ')} by the CI of this head, and the forge does not bear it out: ${i.refused.map((r) => `${r.job} — ${r.why === 'job-absent' ? 'no check of that name on this head' : r.why === 'job-red' ? 'it is RED on this head' : 'it is green but ran no step'}`).join('; ')}.`,
    'Record again on the SAME head: run the test yourself and record it with "source":"ran" (or name a job that really ran it on this head), or "source":"not-runnable" if neither you nor a CI job of this head ran it — which is a BLOCKING finding, not an approval.',
  ].join('\n');
}

/** The gate: 'ok' = the approval stands (no CI claim, or every claim borne out by the forge); 'hold' = it does not (pending CI, a refused claim waiting for the reviewer's new record, an unreadable forge). */
export async function gateCiClaims(ctx: LoopCtx, id: string): Promise<'ok' | 'hold'> {
  const { deps } = ctx;
  const s = ctx.st();
  const t = s.tickets[id];
  if (!t.head || !criteriaTestsOn(s)) return 'ok';
  const rv = reviewOn(t, t.head, t.tree);
  if (!rv || rv.verdict !== 'approve') return 'ok';
  const claims = ciClaimsOf(rv);
  if (!claims.length) return 'ok';
  const ev = { ticket: id, head: head12(rv.head), review: rv.n, verdict: rv.verdict };
  const jobs = [...new Set(claims.map((c) => c.job))];
  let checks: ForgeCheck[];
  try { if (!t.pr) throw new Error('no pull request: no CI to read'); checks = await deps.forge.checks(t.pr, rv.head); } catch (e) {
    ctx.note(`${id}: the CI claim of review ${rv.n} cannot be checked now (${(e as Error).message.slice(0, 120)}) — the approval waits`, { kind: 'criteria-ci', ...ev, reason: 'unverifiable', jobs });
    return 'hold';
  }
  const j = judgeCiClaims(claims, checks);
  if (j.refused.length) {
    ctx.once(`${id}: the CI claim of review ${rv.n} is refused by the forge — ${j.refused.map((r) => `${r.job}: ${r.why}`).join('; ')}`, { kind: 'criteria-ci', ...ev, reason: 'refused', jobs: j.refused.map((r) => `${r.job}:${r.why}`) });
    const rvr = t.review?.reviewer?.id;
    if (rvr && !rereadOpen(t, rv.head) && (t.review?.briefs.filter((b) => b.kind === 'reread').length ?? 0) < REREAD_MAX) { // ONE re-read per refused review, bounded like the « fixed » re-reads
      const text = renderClaimRefusal({ ticket: id, head: rv.head, claims, refused: j.refused });
      ctx.update((x) => recordReread(x, id, { head: rv.head, text, now: deps.now() }));
      if (deps.fleet.live(rvr)) await deps.fleet.wake(rvr, text); // a dead reviewer is replaced by `stepRereads` (the open re-read brief is what lets its replacement record)
      ctx.did(`${id}: reviewer ${rvr} told to record review ${rv.n}'s head again — its CI claim is not borne out`, { kind: 'criteria-ci', ...ev, actor: rvr, reason: 'reread-asked' });
    } else if (!rereadOpen(t, rv.head) && (t.review?.briefs.filter((b) => b.kind === 'reread').length ?? 0) >= REREAD_MAX) { // the reviewer was told as often as a « fixed » is read: a claim the forge never bears out is a disagreement, not a stall
      const reason = `the CI claim of review ${rv.n} (${j.refused.map((r) => `${r.job}: ${r.why}`).join('; ')}) is refused by the forge and the reviewer was already told to record again ${REREAD_MAX} times`;
      ctx.update((x) => (x.tickets[id].status === 'parked' ? x : parkTicket(x, id, { cause: 'situation', reason }, deps.now())));
      ctx.did(`parked ${id}: ${reason}`, { kind: 'park', ticket: id, reason: 'ci-claim-refused', cause: 'situation', actor: 'a person', head: head12(rv.head), review: rv.n });
    }
    return 'hold';
  }
  if (j.pending.length) { ctx.waitOn(`ciclaim:${id}:${rv.head}`, deps.options.stallMs); return 'hold'; } // the job is still running: delivery waits for CI anyway
  ctx.once(`${id}: the CI claim of review ${rv.n} is borne out by the forge — ${j.verified.join(', ')} green on ${rv.head.slice(0, 12)}`, { kind: 'criteria-ci', ...ev, reason: 'verified', jobs: j.verified });
  return 'ok';
}
