// idle-rule — the idle rule: an agent that is ALIVE but IDLE while the loop waits on something it owes (a review record on a head, an order's new head, a CONNECT) is woken once with the same brief, then judged on what the wake PRODUCED (#731): no turn → replaced now; a turn running → waited on; a turn that ended without the action → ONE explicit re-order, then the existing last rung (replace).
// NO fixed delay: the loop acts at its next pass when the agent's session is idle, it owes the action, and nothing is queued or in dispatch for it (`idleReading` says so — a transient idle between turns, or a message
// still waiting, reads null: never a double send). An agent that is running (`idleFor` null) is never touched. Pure decisions here; the loop's steps do the waking / replacing through the FleetPort and say it in the log.
import type { LoopCtx } from './fanout-loop.ts';
import { head12, type EventInput } from './fanout-loop-events.ts';
import { withLoop } from './fanout-loop-side.ts';
import { busWakePending, noteDeliveryWait, orderUnread, workingOf } from './fanout-loop-deliver.ts';

export type IdleAction = 'none' | 'wake' | 'replace' | 'reorder' | 'escalate';
/** #731 — what the last message to an agent PRODUCED, read from the host's session state (a turn started after the send time? is it running or idle now?).
 *  pending = nothing started and the session is not idle (a message queued / in dispatch, or a turn that began before the send): wait. */
export type WakeOutcome = 'pending' | 'no-turn' | 'running' | 'ended-without-action';
export function wakeOutcome(i: { idle: number | null; started: boolean | null }): WakeOutcome {
  if (i.started === true) return i.idle === null ? 'running' : 'ended-without-action';
  return i.idle === null ? 'pending' : 'no-turn'; // started unknown (a port that cannot tell) reads as no turn: the pre-#731 rule, idle after a wake = replace
}

/** `idle` = what `FleetPort.idleFor` says (null = running / queued / unknown), `started` = `FleetPort.turnStartedAfter` the last send. First act: wake with the same brief. After it, #731: no turn started → replace now; a turn running → wait;
 *  a turn that ended with the action still owed → ONE explicit re-order, and if that turn ends the same way → escalate (the existing last rung: replace). Never a fixed delay. */
export function idleDecision(i: { idle: number | null; woken: boolean; reordered?: boolean; started?: boolean | null; /** #747: the last send went by the bus and the host's wake window has not run out — `no turn` is not yet a reading */ deliveryPending?: boolean }): IdleAction {
  if (!i.woken) return i.idle === null || i.deliveryPending ? 'none' : 'wake';
  const o = wakeOutcome({ idle: i.idle, started: i.started ?? null });
  if (o === 'no-turn') return i.deliveryPending ? 'none' : 'replace';
  if (o === 'ended-without-action') return i.reordered ? 'escalate' : 'reorder';
  return 'none'; // running or pending: no clock
}

/** The host's reading of ONE session (production: `fanout-acceptance-wiring.ts`; pure so the clause list is tested): ms since it went idle, or null when it is not idle OR something is queued / in dispatch for it —
 *  a turn in flight (`gateHeld`), a turn queued on the session, an opening prompt still owed, a prompt on the banner queue, a message parked in its inbox. Bus mail it has not acked is NOT a clause: an agent that read a
 *  message and never acted on it is exactly the one this rule exists for. */
export function idleReading(i: { status: string; archived?: boolean; gateHeld?: boolean; queuedCount?: number; pendingPromptCount?: number; queuedPrompts?: number; parkedInboxCount?: number; idleSince: number; now: number; /** #756 rule 3: `endedRunning`'s answer — a `running` row over a turn the session itself says is over */ endedRunningMs?: number | null }): number | null {
  const stale = i.status === 'running' && typeof i.endedRunningMs === 'number';
  if (i.archived || (i.status !== 'idle' && !stale) || i.gateHeld) return null;
  if ((i.queuedCount ?? 0) + (i.pendingPromptCount ?? 0) + (i.queuedPrompts ?? 0) + (i.parkedInboxCount ?? 0) > 0) return null;
  return stale ? Math.max(0, i.endedRunningMs!) : Math.max(0, i.now - i.idleSince);
}
/** #756 rule 3 — how long ago a turn that the row still calls `running` really ended, or null. The SDK session's own clock says the last turn ended (end ≥ start), no turn is in flight (`gateHeld` false) and its stream has been silent for STALE_RUNNING_MS:
 *  « waiting for the reviewer running in the background » with no job behind it leaves the dot on running for ever. A turn the CLI starts by itself streams, a live job is `workingBy` — neither reads as ended. */
export const STALE_RUNNING_MS = 5 * 60_000;
export function endedRunning(i: { status: string; gateHeld?: boolean; turnStartedAt: number | null; turnEndedAt: number | null; lastStreamMessageAt?: number | null; now: number }): number | null {
  if (i.status !== 'running' || i.gateHeld !== false || i.turnStartedAt === null || i.turnEndedAt === null || i.turnEndedAt < i.turnStartedAt) return null;
  const since = Math.max(i.turnEndedAt, i.lastStreamMessageAt ?? 0);
  return i.now - since >= STALE_RUNNING_MS ? i.now - since : null;
}
/** #747 case 3 — a session that reads idle but that the host counts as WORKING (a background job; #756: not a container) is not idle: null, as for a running one. */
export const idleNow = (ctx: LoopCtx, ws: string): number | null => {
  if (ctx.deps.options.idleRule === false) return null;
  const idle = ctx.deps.fleet.idleFor?.(ws) ?? null;
  return workingOf(ctx, ws, idle) ? null : idle;
};
export const idleNote = (ticket: string, ws: string, idle: number, what: string, did: 'woken again' | 'replaced'): string => `${ticket}: ${ws} idle ${Math.round(idle / 60_000)} min owing ${what} — ${did}`;

/** The idle reading as an event of its own, for a site where the ACTION is journaled by another call (an order re-sent, a release): kind `idle`, the rung it triggers in `action`. */
export const idleEvent = (ticket: string, ws: string, idle: number, what: string, action: 'wake' | 'replace'): EventInput => ({ kind: 'idle', ticket, actor: ws, reason: 'idle-owing', action, what, idleMin: Math.round(idle / 60_000) });

/** #731 — did a turn of `ws` start at or after `since` (ISO)? null = the port cannot tell (or the idle rule is off). */
export const startedAfter = (ctx: LoopCtx, ws: string, since: string): boolean | null => {
  const ms = Date.parse(since);
  return ctx.deps.options.idleRule === false || !Number.isFinite(ms) ? null : ctx.deps.fleet.turnStartedAfter?.(ws, ms) ?? null;
};
const QUOTE_MAX = 600;
/** #731 — the preface of the ONE explicit re-order: what is missing and the agent's own last answer, quoted. The original order follows it (`withPreface`). */
export function renderReorder(i: { what: string; lastAnswer: string | null }): string {
  const q = i.lastAnswer?.replace(/\s+/g, ' ').trim();
  return [
    `RE-ORDER — your last turn ended and the loop is still waiting for ${i.what}. Reading the order did not do it.`,
    q ? `Your last answer was: "${q.length > QUOTE_MAX ? `${q.slice(0, QUOTE_MAX - 1)}…` : q}"` : 'The loop could not read your last answer.',
    'That is not the action. Do it now, in this turn, then say so; do not answer with a status instead. The order again:',
  ].join('\n');
}
export const withPreface = (preface: string | undefined, text: string): string => (preface ? `${preface}\n---\n${text}` : text);
/** The agent's last answer for a re-order: a port without the read, or a failed read, quotes nothing (the re-order still goes out). */
export async function lastAnswerOf(ctx: LoopCtx, ws: string): Promise<string | null> {
  try { return (await ctx.deps.fleet.lastAnswer?.(ws)) ?? null; } catch { return null; }
}
/** The outcome of a wake / order as one typed event (once per outcome per send: `seen` remembers it in the loop's side file). `after` = which send it judges. */
export const outcomeEvent = (i: { role: 'reviewer' | 'implementer'; ticket: string; ws: string; outcome: Exclude<WakeOutcome, 'pending'>; after: 'wake' | 're-order' | 'order'; what: string }): EventInput => ({ kind: 'wake-outcome', role: i.role, ticket: i.ticket, actor: i.ws, reason: i.outcome, outcome: i.outcome, after: i.after, what: i.what });

/** A thing owed by `ws`, tracked under `key` in the loop's side file. Wakes (once), then decides on what the wake PRODUCED (#731): no turn → replace now; a turn running → wait; a turn ended without the action → ONE re-order naming what is missing
 *  and quoting the last answer, then (the same again) the existing last rung, replace. Returns what it did. `stalled` = released earlier and still there idle: the caller must NOT count the wait as progress. */
export async function owedAgent(ctx: LoopCtx, o: { key: string; ws: string; ticket: string; role: 'reviewer' | 'implementer'; /** the order a re-order repeats (`connect` | `nominate`): the audit counts re-orders by it */ order?: string; upstream?: string; head?: string; what: string; wake: (preface?: string) => Promise<unknown>; replace: () => Promise<void> }): Promise<'active' | 'woken' | 'replaced' | 'stalled'> {
  const { deps } = ctx;
  const idle = idleNow(ctx, o.ws);
  const e = ctx.st().loop.idle[o.key];
  if (e?.replacedAt) { // released, and the agent is still there idle: try again, the wait is no progress
    if (idle !== null) { await o.replace(); return 'stalled'; }
    return 'active';
  }
  const since = e?.reorderedAt ?? e?.wokenAt;
  const started = since ? startedAfter(ctx, o.ws, since) : null;
  const outcome = since ? wakeOutcome({ idle, started }) : 'pending';
  const after = e?.reorderedAt ? 're-order' : 'wake';
  const ids = { ...(o.upstream ? { upstream: o.upstream } : {}), ...(o.head ? { head: head12(o.head) } : {}) };
  if (orderUnread(ctx, o.ws, since)) { noteDeliveryWait(ctx, o.ws, o.what); ctx.busy = true; return 'active'; } // #774 rule 4: the member has not ACKED the lot holding the order — nothing it did since counts (no outcome, no wake, no re-order, no replacement): the host re-wakes it
  if (outcome !== 'pending' && e?.outcomeSeen !== outcome) { // the wake's outcome, journaled once (a `running` turn that later ends is a second outcome)
    ctx.event(outcomeEvent({ role: o.role, ticket: o.ticket, ws: o.ws, outcome, after, what: o.what }));
    ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [o.key]: { ...x.loop.idle[o.key], outcomeSeen: outcome } } }));
  }
  const deliveryPending = (since ? outcome === 'no-turn' : idle !== null) && busWakePending(ctx, o.ws, since); // #747 case 4: the order went by the bus — the host could not have woken the member yet: no turn is not a reading, and a second copy of the order is not owed
  if (deliveryPending) { noteDeliveryWait(ctx, o.ws, o.what); ctx.busy = true; }
  const act = idleDecision({ idle, woken: !!e?.wokenAt, reordered: !!e?.reorderedAt, started, deliveryPending });
  if (act === 'none') { if (outcome === 'running') ctx.waitOn(`turn:${o.ticket}:${o.key}`, deps.options.stallMs); return 'active'; } // a turn is running: no replace clock, only the run's own stall bound
  const at = deps.now();
  const idleMin = Math.round(idle! / 60_000);
  if (act === 'wake') {
    await o.wake();
    ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [o.key]: { wokenAt: at } } }));
    ctx.did(idleNote(o.ticket, o.ws, idle!, o.what, 'woken again'), { kind: 'wake', role: o.role, ticket: o.ticket, actor: o.ws, reason: 'idle-owing', what: o.what, idleMin, ...ids });
    return 'woken';
  }
  if (act === 'reorder') {
    await o.wake(renderReorder({ what: o.what, lastAnswer: await lastAnswerOf(ctx, o.ws) }));
    ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [o.key]: { wokenAt: x.loop.idle[o.key]?.wokenAt, reorderedAt: at } } }));
    ctx.did(`${o.ticket}: ${o.ws} ended its turn without ${o.what} — ordered again, naming what is missing`, { kind: 'reorder', role: o.role, ticket: o.ticket, actor: o.ws, reason: 'ended-without-action', what: o.what, idleMin, ...(o.order ? { order: o.order } : {}), ...ids });
    return 'woken';
  }
  const because = act === 'escalate' ? 'ended-twice' : 'no-turn';
  if (act === 'escalate') ctx.event({ kind: 'escalate', role: o.role, ticket: o.ticket, actor: o.ws, reason: 'ended-twice', what: o.what, to: 'replace', ...ids });
  await o.replace();
  ctx.update((x) => withLoop(x, { ...x.loop, idle: { ...x.loop.idle, [o.key]: { ...x.loop.idle[o.key], replacedAt: at } } }));
  ctx.did(idleNote(o.ticket, o.ws, idle!, o.what, 'replaced'), { kind: 'replace', role: o.role, ticket: o.ticket, actor: o.ws, reason: 'idle-owing', because, what: o.what, idleMin, ...ids });
  return 'replaced';
}

/** #731 — the text of the LAST assistant message that has any, from the tail of a Claude Code transcript (JSONL; the first line of a tail read may be cut and is skipped). null = none. */
export function lastAnswerFromTranscript(tail: string): string | null {
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    try {
      const d = JSON.parse(lines[i]) as { type?: string; isSidechain?: boolean; message?: { content?: unknown } };
      if (d.type !== 'assistant' || d.isSidechain) continue;
      const c = d.message?.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x): x is { type: string; text: string } => !!x && typeof x === 'object' && (x as { type?: unknown }).type === 'text' && typeof (x as { text?: unknown }).text === 'string').map((x) => x.text).join('\n') : '';
      if (text.trim()) return text.trim();
    } catch { /* a torn or foreign line */ }
  }
  return null;
}
