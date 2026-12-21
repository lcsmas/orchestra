// #1004 (run cf7c4ac5, #905): a memory-warning `status` under the implementer's identity was read as a nomination, the loop read the branch head LOCALLY (an unpushed merge of origin/master), `gh pr create` failed every pass and the ladder parked the ticket
// 20 min later — while the implementer still worked. Three pure rules + one order text: which mail may make a head nominable, which `gh pr create` failure is the implementer's, and what the implementer is told.
import type { LoopState } from './fanout-loop-side.ts';

/** Rule 1 — may this mail of the ticket's implementer make a head readable? A ticket with NO head yet (recorded, claimed empty, or nominated) reads only a mail that NAMES a nomination (`fanout nominate`'s ping « T: nominated <branch> at <sha> »); a status / memory warning / progress note is a sign of life only.
 *  Once a head is known a report on it (`fixed`, `pushed`, `synced`, `connected`) is read as before: the head it moves is read from the REMOTE and must carry its own patch. */
export function isHeadSignal(s: LoopState, ticket: string, m: { body: string }): boolean {
  if (!s.tickets[ticket]) return false;
  if (s.tickets[ticket].head || s.loop.emptyHeads?.[ticket] || s.loop.nominated?.[ticket]) return true;
  return /\bnominated\b/i.test(m.body);
}

/** Rule 4 — a `gh pr create` failure that waiting does not cure (GitHub's 422 family: « Head ref must be a branch », « No commits between », a head sha it cannot see …) goes back to the implementer. A network / 5xx / rate-limit / timeout failure is transient: retried next pass as before. */
const TRANSIENT = /\b(?:50[0234]|429|rate.?limit|timed? ?out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|connection (?:reset|refused|closed)|could not resolve host|temporarily unavailable|bad gateway|service unavailable|gateway time-?out|unexpected EOF|TLS handshake)\b/i;
export const isTransientOpenFailure = (message: string): boolean => TRANSIENT.test(message);

export function renderOpenRefusedOrder(i: { ticket: string; branch: string; head: string; error: string }): string {
  return [
    `PUSH ${i.ticket} ${i.head.slice(0, 12)}`,
    `${i.ticket}: the loop could not open the pull request for ${i.branch} at ${i.head.slice(0, 12)} — GitHub refused it: ${i.error.replace(/\s+/g, ' ').slice(0, 240)}`,
    `Commit your work and push the branch (\`git push origin ${i.branch}\`), then run \`orchestra fanout nominate ${i.ticket}\` on the pushed head. A head that holds only a merge of the target has nothing to open a PR for.`,
    'Do not wait for anyone: the loop opens the PR itself once a head of your own is pushed and nominated.',
  ].join('\n');
}
