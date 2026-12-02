// #747 — HOW a loop order reached its member, and what the loop may conclude from the silence that follows. Three things, one module:
//  1. every `fleet.wake` is journaled as a typed `deliver` event (path `prompt` | `bus`, ok / why / held) — the audit counts them (`wrapFleet`);
//  2. an order that went by the BUS is only delivered by the host's own wake, at most once per REWAKE_BOUND_MS (`already-woken`): until that window has run out the loop does NOT read "no turn" (case 4: `busWakePending`, journaled `delivery-wait`);
//  3. a member whose session is idle but that the host counts as WORKING (a background shell job; #756: NOT a container it started) is not idle (case 3: `idleNow` in fanout-loop-idle.ts reads `workingOf`, journaled `working`).
import type { Delivery, FleetPort } from './fanout-loop-ports.ts';
import type { LoopCtx } from './fanout-loop.ts';
import { appendEvent, eventsFile } from './fanout-loop-events.ts';
import { REWAKE_BOUND_MS } from './bus-wake.ts';
import type { LoopState } from './fanout-loop-side.ts';

/** The host wakes a member again at most once per REWAKE_BOUND_MS (+ a sweep): an order sent by the bus is owed no turn before then. */
export const BUS_WAKE_GRACE_MS = REWAKE_BOUND_MS + 30_000;

interface Sent { path: Delivery['path']; ok: boolean; held: boolean; ms: number }
interface Memo { sent: Map<string, Sent>; waiting: Set<string>; working: Map<string, string>; reads: Map<string, string> }
const MEMO = new WeakMap<object, Memo>();
const memoOf = (fleet: object): Memo => { let m = MEMO.get(fleet); if (!m) { m = { sent: new Map(), waiting: new Set(), working: new Map(), reads: new Map() }; MEMO.set(fleet, m); } return m; };

/** The ticket and role a workspace id belongs to in the state (an implementer, or a ticket's recorded reviewer). */
export function memberOf(s: LoopState, ws: string): { ticket: string; role: 'implementer' | 'reviewer' } | null {
  for (const [id, t] of Object.entries(s.tickets)) {
    if (t.implementer === ws) return { ticket: id, role: 'implementer' };
    if (t.review?.reviewer?.id === ws) return { ticket: id, role: 'reviewer' };
  }
  return null;
}

/** The fleet whose `wake` journals its delivery. A Proxy, so a class-based fleet (the dummy world) keeps its `this`. */
export function wrapFleet(fleet: FleetPort, i: { home: string; run: string; now: () => string; pass: () => number; state: () => LoopState | null }): FleetPort {
  const memo = memoOf(fleet);
  const wake: FleetPort['wake'] = async (ws, text) => {
    const d = await fleet.wake(ws, text);
    if (!d) return d;
    memo.sent.set(ws, { path: d.path, ok: d.ok, held: d.held === true, ms: Date.parse(i.now()) });
    const who = (() => { try { const s = i.state(); return s ? memberOf(s, ws) : null; } catch { return null; } })();
    const order = /^(CONNECT|SYNC|FIX|NOMINATE|EMPTY HEAD|RECHECK POINT|OPEN POINT|CONTRACT|RE-ORDER|RE-READ) /.exec(text)?.[1];
    try { appendEvent(eventsFile(i.home, i.run), { kind: 'deliver', ...(who ? { ticket: who.ticket, role: who.role } : {}), actor: ws, reason: d.ok ? (d.held ? 'held' : d.why ? `fallback: ${d.why}`.slice(0, 120) : 'delivered') : (d.why ?? 'refused').slice(0, 120), path: d.path, ok: d.ok, ...(d.held ? { held: true } : {}), ...(order ? { order: order.toLowerCase() } : {}), ts: i.now(), pass: i.pass(), step: 'deliver' }); } catch { /* the journal is evidence, not a gate */ }
    return d;
  };
  const wrapped = new Proxy(fleet, { get: (t, k) => { if (k === 'wake') return wake; const v = (t as unknown as Record<PropertyKey, unknown>)[k]; return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v; } });
  MEMO.set(wrapped, memo); // the loop reads the memo through the fleet it was handed — the wrapper
  return wrapped;
}

/** Case 4 — the last send to `ws` is one the member could not have read yet, and no turn started since it: either it went by the BUS (the host's wake comes at best every REWAKE_BOUND_MS — `BUS_WAKE_GRACE_MS` from the send), or the host HOLDS it behind Admission (low memory; `holdMs`, as for a held start). Then neither "no turn" nor a second copy of the same order is owed. A prompt delivered at once, a failed one or no record = false (the pre-#747 reading). `sinceIso` (absent = any) is a lower bound on the send. */
export function busWakePending(ctx: LoopCtx, ws: string, sinceIso?: string): boolean {
  const d = memoOf(ctx.deps.fleet).sent.get(ws);
  const since = sinceIso ? Date.parse(sinceIso) : -Infinity;
  if (!d || !d.ok || Number.isNaN(since) || d.ms < since || (d.path !== 'bus' && !d.held)) return false;
  if (ctx.deps.fleet.turnStartedAfter?.(ws, d.ms) === true) return false; // a turn started after the send: it was read — what it produced is judged by the outcome rule, not waited on
  return Date.parse(ctx.deps.now()) - d.ms < (d.held ? ctx.deps.options.holdMs ?? 12 * 3_600_000 : BUS_WAKE_GRACE_MS);
}
/** The decision, journaled once per send: the loop waits for the host's wake instead of counting "no turn". */
export function noteDeliveryWait(ctx: LoopCtx, ws: string, what: string): void {
  const m = memoOf(ctx.deps.fleet);
  const key = `${ws}|${m.sent.get(ws)?.ms ?? 0}`;
  if (m.waiting.has(key)) return;
  m.waiting.add(key);
  const who = memberOf(ctx.st(), ws);
  const held = m.sent.get(ws)?.held === true;
  ctx.event({ kind: 'delivery-wait', ...(who ? { ticket: who.ticket, role: who.role } : {}), actor: ws, reason: held ? 'admission-held' : 'host-wake-throttle', what, graceMin: held ? Math.round((ctx.deps.options.holdMs ?? 12 * 3_600_000) / 60_000) : Math.round(BUS_WAKE_GRACE_MS / 60_000) });
}

/** Case 3 — why the host counts `ws` as working though its session is idle: a live PROCESS (a background job, a tool tree); journaled when it begins (and again after it ended and began anew).
 *  #756 rule 2: a live CONTAINER is not work — the member is idle owing its move and the watch wakes it; the reading is journaled `idle-read` (once per episode). Rule 3: the host read it idle through a stale `running` row — journaled the same way. */
export function workingOf(ctx: LoopCtx, ws: string, idleMs: number | null): 'process' | null {
  const m = memoOf(ctx.deps.fleet);
  const why = ctx.deps.fleet.workingBy?.(ws) ?? null;
  const proc = why === 'process' ? why : null; // a port that still says `container` says nothing the loop counts as work
  if (!proc) m.working.delete(ws);
  if (proc && idleMs !== null && m.working.get(ws) !== proc) {
    m.working.set(ws, proc);
    const who = memberOf(ctx.st(), ws);
    ctx.event({ kind: 'working', ...(who ? { ticket: who.ticket, role: who.role } : {}), actor: ws, reason: 'live-process', by: proc, idleMin: Math.round(idleMs / 60_000) });
  }
  const held = why === 'container' ? Math.max(1, ctx.deps.fleet.containersOf?.(ws) ?? 1) : ctx.deps.fleet.containersOf?.(ws) ?? 0;
  const read = !proc && idleMs !== null ? (ctx.deps.fleet.idleVia?.(ws) === 'ended-running' ? 'ended-running' : held > 0 ? 'container-not-work' : null) : null; // the idle reading's own cause, when it is one of #756's
  if (!read) m.reads.delete(ws);
  else if (m.reads.get(ws) !== read) {
    m.reads.set(ws, read);
    const who = memberOf(ctx.st(), ws);
    ctx.event({ kind: 'idle-read', ...(who ? { ticket: who.ticket, role: who.role } : {}), actor: ws, reason: read, idleMin: Math.round(idleMs! / 60_000), ...(held > 0 ? { containers: held } : {}) });
  }
  return proc;
}
