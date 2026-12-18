// The journal events of a state write's DERIVED transitions: `parkTicket` parks the ticket AND every dependent (`upstream`), `unparkTicket` / `releaseUpstreamParks` free them again — one write, N tickets moved,
// while every park / unpark site journals only the ticket it named. Read the written state against the one it replaced and say each dependent that moved (d6f1169c: NMC-7576 parked behind NMC-7559, no event, a board stuck on « in progress »).
import type { FanoutState } from './fanout-state.ts';
import type { EventInput } from './fanout-loop-events.ts';

const upstreamOf = (s: FanoutState | null, id: string): string | null => {
  const t = s?.tickets[id];
  return t?.status === 'parked' && t.parked?.cause === 'upstream' ? (t.parked.blockedBy ?? '') : null;
};

/** Events for the tickets a write moved INTO `parked` for cause `upstream` (or re-pointed to another blocker), and — with `releases` — OUT of it. `releases: false` where the site already journals its releases (reconcile's `unpark`). */
export function cascadeEvents(before: FanoutState | null, after: FanoutState, o: { releases: boolean }): EventInput[] {
  const out: EventInput[] = [];
  for (const id of Object.keys(after.tickets)) {
    const was = upstreamOf(before, id);
    const now = upstreamOf(after, id);
    if (now !== null && was !== now) out.push({ kind: 'park', ticket: id, reason: 'upstream-parked', cause: 'upstream', upstream: now, by: 'cascade', actor: 'a person', detail: `blocked by ${now}` });
    else if (o.releases && now === null && was !== null && !['parked', 'merged', 'dropped'].includes(after.tickets[id].status)) out.push({ kind: 'unpark', ticket: id, reason: 'upstream-released', upstream: was, by: 'cascade' });
  }
  return out;
}
