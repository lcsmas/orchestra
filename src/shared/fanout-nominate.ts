// #724 — `orchestra fanout nominate <ticket>`: the implementer's ONE closing act on a candidate. The rule is here (pure); the verb is src/cli/fanout-member.ts; the loop reads the record in `stepNominations`.
// A nomination does NOT wait for a CONNECT: it says "this head is self-gated and ready"; the loop merges the upstream's head in later (CONNECT) and opens the PR once the state's early-gate rule admits it.
import { SeatRefusal, seatRecordsOn } from './fanout-state.ts';
import type { LoopSide, LoopState } from './fanout-loop-side.ts';

export type Nomination = NonNullable<LoopSide['nominated']>[string];
const nominateRefuse = (name: string, msg: string): never => { throw new SeatRefusal(name, msg); };

/** Record the nomination of `ticket` at `head` in the loop's sidecar (what the loop reads), with the interface versions the head builds on (the frozen ones of its brief). Refusals are named. */
export function recordNomination(state: LoopState, ticket: string, a: { head: string; callerId: string | null; callerVouched: boolean; now: string }): LoopState {
  const t = state.tickets[ticket];
  if (!t) return nominateRefuse('nominate-unknown-ticket', `${ticket} is not in the state of run ${state.run} (tickets: ${Object.keys(state.tickets).join(', ') || 'none'})`);
  if (t.status === 'merged' || t.status === 'dropped' || t.status === 'parked') return nominateRefuse('nominate-closed', `${ticket} is ${t.status}: there is nothing to nominate`);
  if (seatRecordsOn(state)) {
    if (!a.callerVouched) return nominateRefuse('nominate-caller', `the host could not vouch for ${a.callerId ?? 'this session'}: only ${ticket}'s implementer, from its live session, nominates it`);
    if (!t.implementer || a.callerId !== t.implementer) return nominateRefuse('nominate-caller', `only ${ticket}'s implementer (${t.implementer ?? 'none recorded'}) nominates it; you are ${a.callerId ?? 'not identified'}`);
  }
  if (!/^[0-9a-f]{7,40}$/.test(a.head)) return nominateRefuse('nominate-no-head', `${ticket}: no pushed head to nominate (got ${JSON.stringify(a.head)}) — commit and push your branch first`);
  const follows: Record<string, number> = {};
  for (const up of t.dependsOn) { const v = state.tickets[up]?.iface?.version; if (v !== undefined) follows[up] = v; }
  const nomination: Nomination = { head: a.head, follows, at: a.now, by: a.callerId ?? 'unknown' };
  return { ...state, loop: { ...state.loop, nominated: { ...(state.loop.nominated ?? {}), [ticket]: nomination } } };
}

/** The ONE addressed order to an idle implementer that pushed and never nominated (bounded by the idle rule: woken once, then replaced). */
export function renderNominateOrder(i: { ticket: string; head: string; upstreams: string[] }): string {
  return [
    `NOMINATE ${i.ticket} ${i.head.slice(0, 12)}`,
    `You owe a nomination: your head ${i.head.slice(0, 12)} is pushed and the loop holds none from you. Self-gate now (typecheck, your diff's tests, the pre-review), then run \`orchestra fanout nominate ${i.ticket}\`.`,
    i.upstreams.length ? `No CONNECT is due before that: nomination does not wait for ${i.upstreams.join(', ')}; the loop sends CONNECT later, and you merge it then.` : 'Nothing else is due before that.',
    'Do not send anything else and do not wait for anyone.',
  ].join('\n');
}
