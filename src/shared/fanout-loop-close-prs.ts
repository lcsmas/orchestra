// #788 follow-up (2026-12-07) — a run that ends WITHOUT merging everything (parked tickets, a stop, a crash, a reaped loop) must not leave its pull requests open: they age in the team's « PR open > 48 h » count (19 PRs of
// stopped bench runs on mobile-club/workspace). `closeRunPrs`: every ticket of the run that is not merged and whose PR is still OPEN gets that PR closed WITH A COMMENT naming the run and the reason; the BRANCH stays (never
// `--delete-branch`), so a rerun reopens the PR (`reopenClosed`, once per PR). Journal `end` / `close-prs`; `fanout audit` counts it. Called by the loop at its exit (`finish`) and by the host's reaper (a loop that died).
import type { ForgePort } from './fanout-loop-ports.ts';
import { appendEvent, eventsFile } from './fanout-loop-events.ts';
import { readLoopState, updateLoopState, withLoop } from './fanout-loop-side.ts';

/** Which exits of the loop close its open PRs: 1 crash / nothing merged, 2 refused, 3 parked or stopped, −1 the reaper (loop dead). NOT 0 (everything merged) and NOT 4 (a pause is made to be resumed: the run stays open). */
export const exitClosesPrs = (exit: number): boolean => exit !== 0 && exit !== 4;

export interface ClosedPr { ticket: string; n: number; branch: string | null }
export interface CloseResult { closed: ClosedPr[]; failed: Array<ClosedPr & { error: string }> }

/** The comment the forge shows on the closed PR: the run, why it ended, that the branch is kept. */
export const closeComment = (run: string, reason: string, branch: string | null): string =>
  `Closed by the Orchestra loop: run ${run} ended without merging this ticket (${reason.replace(/\s+/g, ' ').trim().slice(0, 160) || 'no reason given'}). ${branch ? `The branch ${branch} is kept` : 'The branch is kept'}; reopen this PR to continue.`;

export interface CloseDeps {
  home: string;
  run: string;
  /** ISO time of the event */
  at: string;
  forge: Pick<ForgePort, 'prState' | 'close'>;
  /** `finish` (the loop) or `reaper` (the host) */
  step: 'finish' | 'reaper';
  pass?: number | null;
}

/** Close the open PRs of the run's unmerged tickets. Never throws: a PR the forge could not close is said in `failed` and the journal. */
export async function closeRunPrs(deps: CloseDeps, exit: number, reason: string): Promise<CloseResult> {
  const out: CloseResult = { closed: [], failed: [] };
  if (!exitClosesPrs(exit)) return out;
  const s = readLoopState(deps.home, deps.run);
  if (!s) return out;
  const seen = new Set<number>();
  for (const [ticket, t] of Object.entries(s.tickets)) {
    if (t.pr === null || t.pr === undefined || t.status === 'merged' || seen.has(t.pr)) continue;
    seen.add(t.pr);
    const c: ClosedPr = { ticket, n: t.pr, branch: t.branch ?? null };
    try {
      const p = await deps.forge.prState(t.pr);
      if (p.state !== 'open') continue; // merged or already closed (by a person): not ours to touch
      await deps.forge.close(t.pr, closeComment(deps.run, t.status === 'parked' && t.parked?.reason ? t.parked.reason : reason === 'exit' ? `exit ${exit}` : reason, c.branch)); // a parked ticket says its OWN park reason
      out.closed.push(c);
    } catch (e) { out.failed.push({ ...c, error: (e instanceof Error ? e.message : String(e)).slice(0, 160) }); }
  }
  if (out.closed.length) { // a rerun reopens what the loop closed here (the « once per PR » rule is for a person's close)
    try { updateLoopState(deps.home, deps.run, (cur) => { const replaced = { ...cur!.loop.replaced }; for (const c of out.closed) delete replaced[`reopen:${c.n}`]; return withLoop(cur!, { ...cur!.loop, replaced }); }); } catch { /* the sidecar is not a gate */ }
  }
  if (out.closed.length || out.failed.length) {
    try { appendEvent(eventsFile(deps.home, deps.run), { kind: 'end', phase: 'close-prs', reason: reason.slice(0, 200), exit, closed: out.closed.map((c) => c.n), tickets: out.closed.map((c) => c.ticket), failed: out.failed.map((c) => c.n), ts: deps.at, pass: deps.pass ?? null, step: deps.step }, true); } catch { /* the journal is evidence, not a gate */ }
  }
  return out;
}
