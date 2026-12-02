// #753 rule 3 — a repeated disagreement parks. ON-1 (v0.5.408, NMC-6512): a finding stood open round after round, the reviewer kept it, the implementer answered without changing it, and the ladder (same open set / same tree seen twice)
// never fired because the reviewer ADDED a finding each round, so the open set was never the same twice; the only exit was the 4-hour stall of the whole run. A finding id still open (never in a record's `fixed`) in
// DISAGREEMENT_ROUNDS consecutive reviews of the SAME content (same head, or same tree) parks the ticket `disagreement` at once, with the last two statements. Pure.
import { countsThrough } from './fanout-record.ts';
import { sameContent, type ReviewEntry, type TicketState } from './fanout-state.ts';

/** Rounds (changes-requested reviews of one content, the finding open in each) after which the ticket is parked. */
export const DISAGREEMENT_ROUNDS = 3;
export const STATEMENT_MAX = 220;

const clip = (s: string, n = STATEMENT_MAX): string => { const x = s.replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };

/** The consecutive changes-requested reviews, ending at `latest`, that read the same CONTENT as `latest` (a verdict of another kind, or of another head / tree, ends the run). Oldest first. */
export function sameContentRun(t: TicketState, latest: Pick<ReviewEntry, 'n' | 'head' | 'tree'>): ReviewEntry[] {
  const run: ReviewEntry[] = [];
  for (const r of [...(t.reviews ?? [])].filter((x) => x.n <= latest.n).reverse()) {
    if (r.verdict !== 'changes-requested' || !sameContent(r.head, r.tree, latest.head, latest.tree)) break;
    run.unshift(r);
  }
  return run;
}

/** Of the findings `fix` (what the author owes as of `latest`), those open in each of the last DISAGREEMENT_ROUNDS reviews of the same content — i.e. raised before or in the first of them and in no `fixed` since. Empty = no disagreement yet. */
export function standingFindings(t: TicketState, latest: ReviewEntry, fix: string[], rounds = DISAGREEMENT_ROUNDS): { ids: string[]; reviews: number[] } {
  const run = sameContentRun(t, latest);
  if (run.length < rounds) return { ids: [], reviews: [] };
  const last = run.slice(-rounds);
  const ids = fix.filter((id) => last.every((r) => countsThrough(t, r.n).open.includes(id)));
  return { ids, reviews: last.map((r) => r.n) };
}

/** The park reason: the finding(s), the rounds, and the LAST TWO statements — the reviewer's (the finding as it stands) and the implementer's last answer. ≤ PARK_REASON_MAX by construction. */
export function disagreementReason(i: { ids: string[]; reviews: number[]; where: string; reviewerSaid: string; implementerSaid: string | null }): string {
  return `disagreement: ${i.ids.join(', ')} stood open through reviews ${i.reviews.join(', ')} of ${i.where} — no new head, no « fixed » — reviewer: « ${clip(i.reviewerSaid)} » — implementer: ${i.implementerSaid ? `« ${clip(i.implementerSaid)} »` : '(said nothing)'}`;
}
