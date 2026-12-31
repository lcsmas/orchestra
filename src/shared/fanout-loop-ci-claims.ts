// #753 rule 1 (loop side) — a criterion's test may be proven by the CI of the exact head: the reviewer records `{"source":"ci","job":"<check name>","line":"<the test's line in that job>"}` instead of running a test whose stack it cannot start.
// ON-1 (v0.5.408, NMC-6512): CI ran the implementer's tests green on head 3b1ecde3 while the reviewer, refused its own Postgres + Redis by the Docker relay, recorded `tests: null` ×4. The record checks the SHAPE (job, a line that names the test, the test is on the head);
// the LOOP checks the CLAIM through the forge port: the job named is a check of the head the reviewer read, it concluded green and ran steps. A claim the forge does not bear out holds the approval and sends the reviewer ONE re-read of that head.
// Pure judgement here; `gateCiClaims` is the step (called from `stepApprovals`).
import { portsOf } from './fanout-repos.ts';
import type { LoopCtx } from './fanout-loop.ts';
import { head12 } from './fanout-loop-events.ts';
import { rereadOpen, reviewOn } from './fanout-record.ts';
import { requiredFor } from './fanout-loop-ci.ts';
import { ciLogOf } from './fanout-loop-ci-preread.ts';
import { recordReread } from './fanout-review.ts';
import { criteriaTestsOn, parkTicket, type ReviewEntry } from './fanout-state.ts';
import { withLoop } from './fanout-loop-side.ts';
import { judgeRead, readClaimsOf, readTestFile, renderReadRefusal, type CiReadItem, type ClaimVerdict } from './fanout-loop-ci-read.ts';
import type { ForgeCheck } from './fanout-loop-ports.ts';
import { parseTestRef } from './fanout-criteria-tests.ts';
import { REREAD_MAX } from './fanout-loop-reread.ts';

export interface CiClaim { k: string; test: string; job: string }
export const ciClaimsOf = (rv: Pick<ReviewEntry, 'tests'>): CiClaim[] => Object.entries(rv.tests ?? {}).filter(([, t]) => t.source === 'ci' && t.test !== null && !!t.job).map(([k, t]) => ({ k, test: t.test!, job: t.job! })).sort((a, b) => Number(a.k) - Number(b.k));

export type ClaimWhy = 'job-absent' | 'job-red' | 'job-ran-nothing' | 'job-unfinished-not-required';
export interface ClaimJudgement { verified: string[]; pending: string[]; refused: Array<{ job: string; why: ClaimWhy }> }
/** The forge's checks of the head against the jobs the reviewer cited (exact check name): green with steps = verified, pending = not yet, anything else = refused with its reason. */
export function judgeCiClaims(claims: CiClaim[], checks: ForgeCheck[], required: readonly string[] | null = null): ClaimJudgement {
  const over = !!required && required.every((n) => checks.some((c) => c.name === n && c.status !== 'pending'));
  const out: ClaimJudgement = { verified: [], pending: [], refused: [] };
  for (const job of [...new Set(claims.map((c) => c.job))]) {
    const c = checks.find((x) => x.name === job);
    if (!c) out.refused.push({ job, why: 'job-absent' });
    else if (c.status === 'pending' && over && !required!.includes(job)) out.refused.push({ job, why: 'job-unfinished-not-required' }); // never waited for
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
    `${i.ticket}: your verdict on ${i.head.slice(0, 12)} proves criterion test(s) ${i.claims.filter((c) => bad.has(c.job)).map((c) => c.k).join(', ')} by the CI of this head, and the forge does not bear it out: ${i.refused.map((r) => `${r.job} — ${r.why === 'job-unfinished-not-required' ? 'it has not finished and is not required: nothing waits for it' : r.why === 'job-absent' ? 'no check of that name on this head' : r.why === 'job-red' ? 'it is RED on this head' : 'it is green but ran no step'}`).join('; ')}.`,
    'Record again on the SAME head: run the test yourself and record it with "source":"ran" (or name a job that really ran it on this head), or "source":"not-runnable" if neither you nor a CI job of this head ran it — which is a BLOCKING finding, not an approval.',
  ].join('\n');
}

/** The gate: 'ok' = the approval stands (no CI claim, or every claim borne out by the forge); 'hold' = it does not (pending CI, a refused claim waiting for the reviewer's new record, an unreadable forge).
 *  #794: besides the named JOB, the loop reads the LOG of the head for each criterion test file and a local run (`ran`) stands only where that read agrees (fanout-loop-ci-read.ts). */
export async function gateCiClaims(ctx: LoopCtx, id: string): Promise<'ok' | 'hold'> {
  const { deps } = ctx;
  const s = ctx.st();
  const t = s.tickets[id];
  if (!t.head || !criteriaTestsOn(s)) return 'ok';
  const rv = reviewOn(t, t.head, t.tree);
  if (!rv || rv.verdict !== 'approve') return 'ok';
  const { forge } = portsOf(deps, s, id);
  const allClaims = ciClaimsOf(rv);
  const rclaims = forge.ciTestLog ? readClaimsOf(rv.tests) : []; // #794: a port that cannot read a log keeps the pre-#794 judgement
  if (!allClaims.length && !rclaims.length) return 'ok';
  const ev = { ticket: id, head: head12(rv.head), review: rv.n, verdict: rv.verdict };
  const jobs = [...new Set(allClaims.map((c) => c.job))];
  let claims = allClaims;
  let checks: ForgeCheck[] = [];
  let reads: Record<string, CiReadItem> = {}, verdicts: ClaimVerdict[] = [];
  try {
    if (!t.pr) throw new Error('no pull request: no CI to read');
    if (rclaims.length) {
      const kept = s.loop.ciReads?.[id];
      const have = kept && kept.head === rv.head ? kept.reads : {};
      const want = [...new Set(rclaims.map((c) => c.file))].filter((f) => !have[f]);
      const log = want.length ? await ciLogOf(ctx, id, t.pr, rv.head, want) : { runs: 1, jobs: [], reports: [] };
      if (log === null) throw new Error('the forge cannot read the JUnit reports of this head'); // unknown is never « nothing »: the approval waits
      const fresh: Record<string, CiReadItem> = Object.fromEntries(want.map((f) => [f, readTestFile(f, log)]));
      reads = { ...have, ...fresh };
      const sure = Object.fromEntries(Object.entries(reads).filter(([, r]) => r.read !== 'pending' && r.read !== 'no-run')) as NonNullable<typeof kept>['reads'];
      if (want.length && Object.keys(sure).length > Object.keys(have).length) ctx.update((x) => withLoop(x, { ...x.loop, ciReads: { ...x.loop.ciReads, [id]: { head: rv.head, at: deps.now(), reads: sure } }, ...(Object.values(sure).some((r) => r.read === 'no-report') ? { ciNoReport: true as const } : {}) }));
      // #929: a claim that cites the JUnit report the loop itself read for that file (its artifact name) is judged by that read, not as a check name
      claims = allClaims.filter((c) => { const r = reads[parseTestRef(c.test)?.path ?? '']; return !(r && (((r.read === 'ci' || r.read === 'ci-red') && r.job === c.job) || r.read === 'pending' || r.read === 'no-run')); }); // a head whose CI is not read yet (a carried approval's new head): the read holds it, the name is judged once the read is conclusive
    }
    if (claims.length) checks = await forge.checks(t.pr, rv.head);
  } catch (e) {
    ctx.note(`${id}: the CI claim of review ${rv.n} cannot be checked now (${(e as Error).message.slice(0, 120)}) — the approval waits`, { kind: 'criteria-ci', ...ev, reason: 'unverifiable', jobs });
    return 'hold';
  }
  const j = claims.length ? judgeCiClaims(claims, checks, await requiredFor(deps, s, id)) : { verified: [], pending: [], refused: [] } as ClaimJudgement;
  if (rclaims.length) {
    const rec = s.loop.ciMissing?.[id];
    const noRunSettled = !forge.actionsRuns || !!(rec && rec.head === rv.head && rec.unrecovered); // R3: a head with no run is re-delivered first; a local run only when that gave up (or is not in force)
    verdicts = rclaims.map((c) => judgeRead(c, reads[c.file], { reviewAt: rv.at, noRunSettled }));
  }
  const disagree = verdicts.filter((x) => x.verdict === 'disagree');
  const refusedTxt = [...j.refused.map((r) => `${r.job}: ${r.why}`), ...disagree.map((x) => `criterion ${x.k}: ${x.claim} > ${x.read}`)];
  if (rclaims.length && !verdicts.some((x) => x.verdict.startsWith('hold') || x.read === 'pending')) { // R4: the loop's own read, counted (once per review)
    const proofs = verdicts.filter((x) => x.proof);
    ctx.once(`${id}: the loop read the JUnit reports of the CI of ${rv.head.slice(0, 12)} for review ${rv.n} — ${verdicts.map((x) => `${x.k}=${x.read}`).join(' ')}${disagree.length ? `; the reviewer's claim refused for criterion ${disagree.map((x) => x.k).join(', ')}` : ''}`, { kind: 'criteria-ci', ...ev, reason: 'read', loopCi: proofs.length, reviewerRan: verdicts.filter((x) => x.verdict === 'agree' && x.claim !== 'ci' && !x.proof).length, reads: verdicts.map((x) => `${x.k}=${x.read}${x.proof ? `:${x.proof.jobId}` : ''}`), ...(disagree.length ? { disagree: disagree.map((x) => `${x.k}=${x.claim}>${x.read}`) } : {}) });
  }
  if (refusedTxt.length) {
    ctx.once(`${id}: the CI claim of review ${rv.n} is refused by the forge — ${refusedTxt.join('; ')}`, { kind: 'criteria-ci', ...ev, reason: 'refused', jobs: [...j.refused.map((r) => `${r.job}:${r.why}`), ...disagree.map((x) => `criterion-${x.k}:${x.claim}>${x.read}`)] });
    const rvr = t.review?.reviewer?.id;
    if (rvr && !rereadOpen(t, rv.head) && (t.review?.briefs.filter((b) => b.kind === 'reread').length ?? 0) < REREAD_MAX) { // ONE re-read per refused review, bounded like the « fixed » re-reads
      const text = [j.refused.length ? renderClaimRefusal({ ticket: id, head: rv.head, claims, refused: j.refused }) : `RE-READ ${id} ${rv.head.slice(0, 12)}`, ...(disagree.length ? [`${id}: your verdict on ${rv.head.slice(0, 12)} does not match what the loop read in the JUnit reports of this head's CI (the loop never takes « outside-ci » / « path-filter » on trust):`, ...renderReadRefusal({ ticket: id, head: rv.head, verdicts, reads, claims: rclaims }), 'Record again on the SAME head.'] : [])].join('\n');
      ctx.update((x) => recordReread(x, id, { head: rv.head, text, now: deps.now() }));
      if (deps.fleet.live(rvr)) await deps.fleet.wake(rvr, text); // a dead reviewer is replaced by `stepRereads` (the open re-read brief is what lets its replacement record)
      ctx.did(`${id}: reviewer ${rvr} told to record review ${rv.n}'s head again — its CI claim is not borne out`, { kind: 'criteria-ci', ...ev, actor: rvr, reason: 'reread-asked' });
    } else if (!rereadOpen(t, rv.head) && (t.review?.briefs.filter((b) => b.kind === 'reread').length ?? 0) >= REREAD_MAX) { // the reviewer was told as often as a « fixed » is read: a claim the forge never bears out is a disagreement, not a stall
      const reason = `the CI claim of review ${rv.n} (${refusedTxt.join('; ')}) is refused by the forge and the reviewer was already told to record again ${REREAD_MAX} times`;
      ctx.update((x) => (x.tickets[id].status === 'parked' ? x : parkTicket(x, id, { cause: 'situation', reason }, deps.now())));
      ctx.did(`parked ${id}: ${reason}`, { kind: 'park', ticket: id, reason: 'ci-claim-refused', cause: 'situation', actor: 'a person', head: head12(rv.head), review: rv.n });
    }
    return 'hold';
  }
  const noRun = verdicts.filter((x) => x.verdict === 'hold-no-run');
  if (noRun.length) { // R3: no Actions run for this head — the ci-missing rule re-delivers it BEFORE any local run
    ctx.once(`${id}: head ${rv.head.slice(0, 12)} has no CI run — the approval waits for the ci-missing re-delivery, not for a local run`, { kind: 'criteria-ci', ...ev, reason: 'no-run', reads: noRun.map((x) => `${x.k}=${x.read}`) });
    ctx.waitOn(`cirun:${id}:${rv.head}`, deps.options.stallMs);
    return 'hold';
  }
  if (j.pending.length || verdicts.some((x) => x.verdict === 'hold-pending')) { ctx.waitOn(`ciclaim:${id}:${rv.head}`, deps.options.stallMs); return 'hold'; } // the job is still running: delivery waits for CI anyway
  if (claims.length) ctx.once(`${id}: the CI claim of review ${rv.n} is borne out by the forge — ${j.verified.join(', ')} green on ${rv.head.slice(0, 12)}`, { kind: 'criteria-ci', ...ev, reason: 'verified', jobs: j.verified });
  return 'ok';
}
