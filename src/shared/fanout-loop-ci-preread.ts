// #794 (2nd round, switch `criteriaTests`) — the loop reads the head's CI log for the reviewer: the point is to AVOID the local run (cost, Docker), not to refuse it after the fact.
// #1153 — the review order NEVER waits for that read. The loop takes the test files from the implementer's PR body (`## Criteria tests`), reads the CI log of the exact head (`ForgePort.ciTestLog`):
// · CI finished → the criteria the log proves are kept in `loop.ciReads` and handed to the reviewer's brief as ALREADY PROVEN (job + line, the exact record); the reviewer runs only the rest (`fanout-review-host.ts` → `provenLinesOf`)
// · CI not finished (a job running, or no run yet: the #775 ci-missing rule re-delivers it) → the brief says so: a defect is recorded at once (`"source":"pending"` for what CI has not proven), an approval waits — the loop keeps reading and sends the reviewer ONE `CI READING` message
//   when the CI ends, or, after `ciWaitMs` (default 20 min, `wait-expired`, journaled), tells it to run what is left.
// Nothing here runs without the switch, a forge that reads a log + a PR body, or `ciWaitMs` > 0. Called by `stepReview` (before the review order of the same pass).
import { requiredFor } from './fanout-loop-ci.ts';
import type { CiTestLog } from './fanout-loop-ports.ts';
import { portsOf } from './fanout-repos.ts';
import type { LoopCtx } from './fanout-loop.ts';
import { head12 } from './fanout-loop-events.ts';
import { withLoop } from './fanout-loop-side.ts';
import type { LoopState } from './fanout-loop-side.ts';
import { ciProvenOf, criteriaTestsOfBody, readTestFile, renderCiReading, type CiReadItem } from './fanout-loop-ci-read.ts';
import { parseTestRef } from './fanout-criteria-tests.ts';
import { recordCommand, rereadOpen, reviewOn } from './fanout-record.ts';
import { criteriaTestsOn } from './fanout-state.ts';

export const DEFAULT_CI_WAIT_MS = 20 * 60_000;
const loopSameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
const mins = (ms: number): number => Math.round(ms / 60_000);

/** The head's CI log as the reviewer's reading takes it: once every required check is over, a job GitHub does not require is not waited for. */
export async function ciLogOf(ctx: LoopCtx, id: string, pr: number, head: string, files: string[]): Promise<CiTestLog | null> {
  const s = ctx.st();
  const { forge } = portsOf(ctx.deps, s, id);
  const log = await forge.ciTestLog!(pr, head, files);
  if (!log?.jobs.some((j) => j.status === 'pending')) return log;
  const required = await requiredFor(ctx.deps, s, id);
  if (!required) return log;
  const checks = await forge.checks(pr, head);
  if (!required.every((n) => checks.some((c) => c.name === n && c.status !== 'pending'))) return log;
  return { ...log, jobs: log.jobs.filter((j) => j.status !== 'pending' || required.includes(j.name)) };
}

type CiPre = NonNullable<LoopState['loop']['ciPre']>[string];
type Conclusive = NonNullable<LoopState['loop']['ciReads']>[string]['reads'];

/** #1153 — is the reviewer of `id` at `head` waiting for the loop's CI reading (CI of the head not finished; no verdict on it, or a re-read of it is open)? It owes no record meanwhile: the idle rule and the ladder leave it alone, bounded by `ciWaitMs`. */
export const ciAwaited = (s: Pick<LoopState, 'loop' | 'tickets'>, id: string, head: string): boolean => {
  const p = s.loop?.ciPre?.[id];
  const t = s.tickets[id];
  return !!p && p.state === 'wait' && loopSameSha(p.head, head) && (!(t?.reviews ?? []).some((r) => loopSameSha(r.head, head)) || rereadOpen(t!, head));
};

export async function stepCiPreRead(ctx: LoopCtx, active: string[]): Promise<void> {
  const { deps } = ctx;
  const waitMs = deps.options.ciWaitMs ?? DEFAULT_CI_WAIT_MS;
  if (!criteriaTestsOn(ctx.st())) return;
  const set = (id: string, rec: CiPre): void => { ctx.update((x) => withLoop(x, { ...x.loop, ciPre: { ...x.loop.ciPre, [id]: rec } })); };
  for (const id of active) await ctx.guard(`${id} ci-preread`, async () => {
    const s = ctx.st();
    const t = s.tickets[id];
    if (!t.head || !t.pr) return;
    const { forge } = portsOf(deps, s, id);
    if (!forge.ciTestLog || !forge.prBody) return;
    const recorded = reviewOn(t, t.head, t.tree);
    const head = t.head, pr = t.pr;
    const cur = s.loop.ciPre?.[id];
    const mine = cur && loopSameSha(cur.head, head) ? cur : null;
    const last = t.review?.briefs[t.review.briefs.length - 1];
    const briefed = !!last && loopSameSha(last.head, head);
    if (mine ? mine.state !== 'wait' : briefed || !!recorded || waitMs <= 0) return; // read (or the wait is spent) for this head; a head briefed with no read stays as it is
    if (recorded?.verdict === 'approve' && !rereadOpen(t, head)) return; // else the read goes on: a re-read (of an approve too) or a replacement of this head still needs it
    const now = deps.now();
    const since = mine?.since ?? now;
    const criteria = mine?.criteria ?? criteriaTestsOfBody(await forge.prBody!(pr));
    const files = [...new Set(Object.values(criteria).map((r) => parseTestRef(r)?.path ?? '').filter(Boolean))];
    const ev = { ticket: id, head: head12(head), review: (t.reviews ?? []).length + 1 };
    if (!files.length) { set(id, { head, since, state: 'ready', criteria: {} }); return; } // the PR names no test: nothing to read, the reviewer finds them as before
    let log: CiTestLog | null;
    try { log = await ciLogOf(ctx, id, pr, head, files); } catch (e) {
      if (!mine || Date.parse(now) - Date.parse(since) < waitMs) throw e;
      log = null; // the bound holds even when the log cannot be read
    }
    if (log === null && !mine) { set(id, { head, since, state: 'ready', criteria: {} }); return; } // unknown (the head moved, the log cannot be read): the pre-#794 path
    const reads: Record<string, CiReadItem> = log === null ? {} : Object.fromEntries(files.map((f) => [f, readTestFile(f, log)]));
    const conclusive = Object.fromEntries(Object.entries(reads).filter(([, r]) => r.read !== 'pending' && r.read !== 'no-run')) as Conclusive;
    const keep = (): void => {
      const had = ctx.st().loop.ciReads?.[id];
      if (!Object.keys(conclusive).length || (had && had.head === head && Object.keys(conclusive).every((f) => had.reads[f]))) return;
      ctx.update((x) => withLoop(x, { ...x.loop, ciReads: { ...x.loop.ciReads, [id]: { head, at: now, reads: { ...(had && had.head === head ? had.reads : {}), ...conclusive } } }, ...(Object.values(conclusive).some((r) => r.read === 'no-report') ? { ciNoReport: true as const } : {}) }));
    };
    const open = log === null ? files.map((f) => `${f}=unread`) : Object.entries(reads).filter(([, r]) => r.read === 'pending' || r.read === 'no-run').map(([f, r]) => `${f}=${r.read}`);
    /** the reviewer briefed on this head while the CI ran gets the loop's reading, once (a dead one is replaced by `stepReview`, whose brief carries it) */
    const tell = async (state: 'ready' | 'expired'): Promise<void> => {
      const rv = ctx.st().tickets[id].review?.reviewer?.id;
      if (!mine || !briefed || !rv || !deps.fleet.live(rv) || (recorded && !rereadOpen(t, head))) return; // a verdict with no re-read: nobody is waiting
      const side = ctx.st().loop;
      const proven = ciProvenOf({ loop: { ...side, ciPre: { ...side.ciPre, [id]: { head, since, state, criteria } } } }, id, head);
      await deps.fleet.wake(rv, renderCiReading({ ticket: id, head, proven, waitedMin: state === 'expired' ? mins(Date.parse(now) - Date.parse(since)) : null, record: recordCommand(id, head) }));
      ctx.did(`${id}: reviewer ${rv} sent the loop's CI reading of ${head.slice(0, 12)}`, { kind: 'criteria-ci', ...ev, reason: 'ci-reading', actor: rv, proven: proven.proven.length, left: proven.left.length });
    };
    if (open.length) { // CI of this head not finished (or no run yet): the review order goes out, an approval waits for the reading, up to the bound
      keep();
      const waitedMs = Date.parse(now) - Date.parse(since);
      const waiting = !recorded || rereadOpen(t, head); // the bound runs only while someone owes a verdict on this head
      if (waiting && waitedMs >= waitMs) {
        await tell('expired');
        set(id, { head, since, state: 'expired', criteria, waited: true });
        ctx.did(`${id}: the CI of ${head.slice(0, 12)} is still not read after ${mins(waitedMs)} min — the reviewer runs what the CI does not prove`, { kind: 'criteria-ci', ...ev, reason: 'wait-expired', waitedMin: mins(waitedMs), reads: open });
        return;
      }
      if (!mine) set(id, { head, since, state: 'wait', criteria });
      ctx.once(`${id}: the CI of ${head.slice(0, 12)} is not finished (${open.map((o) => o.slice(o.lastIndexOf('=') + 1)).join(', ')}) — the review order goes out now; a defect is recorded at once, an approval waits for the loop's CI reading (up to ${mins(waitMs)} min)`, { kind: 'criteria-ci', ...ev, reason: 'ci-wait', reads: open });
      if (waiting) ctx.waitOn(`ciwait:${id}:${head}`, waitMs);
      return;
    }
    keep();
    await tell('ready'); // told BEFORE the state says `ready`: a failed send is retried next pass
    set(id, { head, since, state: 'ready', criteria, ...(mine ? { waited: true as const } : {}) });
    const proven = Object.entries(criteria).filter(([, r]) => { const x = reads[parseTestRef(r)?.path ?? '']; return x?.read === 'ci' || x?.read === 'ci-red'; }).map(([k]) => k);
    ctx.did(`${id}: the loop read the JUnit reports of the CI of ${head.slice(0, 12)} — criteria ${proven.length ? proven.join(', ') : 'none'} proven by CI, ${Object.keys(criteria).length - proven.length} left to the reviewer`, { kind: 'criteria-ci', ...ev, reason: 'pre-read', proven: proven.length, left: Object.keys(criteria).length - proven.length, reads: Object.entries(criteria).map(([k, r]) => `${k}=${reads[parseTestRef(r)?.path ?? ''].read}`) });
  });
}
