// #766 part 2 — behind a Dario gateway the bars show the POOL (`GET /accounts`), never one seat. Pure: a parsed response in, a PoolUsage out. Display-only: nothing here gates (rule 3 of usage-gateway.ts).
// Shape: askalf/dario src/proxy.ts `/accounts` → { mode:'pool', accounts:[{ alias, util5h, util7d (ratios, 1.04 = 104%), has5hWindow?, status: allowed|rejected|unknown|auth-cooldown, action: none|wait|regrant, resetInMs, … }] };
// `serviceable` / `paidFallback.serviceablePaid` (named in #766) are read when present — they are NOT in dario 6.25.2's source, so the seat verdict falls back to `status` + `action`.
import type { PoolSeat, PoolUsage, PoolUser, UsageWindowDetail } from './accounts.ts';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ratio = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const pct = (r: number): number => Math.max(0, Math.min(100, r * 100));
const win = (r: number): UsageWindowDetail => ({ utilization: pct(r), resetsAt: '' });

interface Seat {
  alias: string;
  serviceable: boolean;
  rejected: boolean;
  util5h: number | null;
  util7d: number;
  has5h: boolean;
  paidServiceable: boolean;
}

function readSeat(raw: unknown): Seat | null {
  if (!isObj(raw) || typeof raw.alias !== 'string') return null;
  const status = typeof raw.status === 'string' ? raw.status : '';
  const explicit = typeof raw.serviceable === 'boolean' ? raw.serviceable : null;
  // Dario 6.25.2 reports `serviceable: true` on a REJECTED seat (its paid fallback is ready — measured 2026-12-07): an explicit verdict may veto a seat, never revive one at its limit.
  const serviceable = status !== 'rejected' && (explicit ?? ((status === 'allowed' || status === 'unknown') && raw.action !== 'regrant'));
  const util7d = ratio(raw.util7d);
  const has5h = raw.has5hWindow !== false;
  return {
    alias: raw.alias,
    serviceable,
    rejected: status === 'rejected',
    util5h: has5h ? ratio(raw.util5h) : null,
    util7d: util7d ?? 0,
    has5h,
    paidServiceable: isObj(raw.paidFallback) && raw.paidFallback.serviceablePaid === true,
  };
}

/** The pool a `GET /accounts` body describes. `routing` = the `x-dario-routing` of the probe call ('paid' ⇒ that call was billed). Null = not a Dario pool body. */
export function readDarioPool(body: unknown, routing: string | null | undefined): PoolUsage | null {
  if (!isObj(body) || body.mode !== 'pool' || !Array.isArray(body.accounts)) return null;
  const seats = body.accounts.map(readSeat).filter((s): s is Seat => s !== null);
  if (seats.length === 0) return null;
  const ok = seats.filter((s) => s.serviceable);
  const heat = (s: Seat): number => Math.max(s.util5h ?? 0, s.util7d);
  // The gateway's own pick (`bestAccount`) is where the next request goes; the coolest seat is only the fallback — a never-read seat reads 0 yet Dario's expiring-first routes to it LAST.
  const best = ok.find((s) => s.alias === body.bestAccount) ?? [...ok].sort((a, b) => heat(a) - heat(b) || a.alias.localeCompare(b.alias))[0];
  const topPaid = isObj(body.paidFallback) && body.paidFallback.serviceablePaid === true;
  const paidReady = topPaid || seats.some((s) => s.paidServiceable);
  return {
    seats: seats.length,
    serviceable: ok.length,
    overLimit: seats.filter((s) => s.rejected).length,
    best: best ? { alias: best.alias, fiveHour: best.has5h && best.util5h !== null ? win(best.util5h) : null, sevenDay: win(best.util7d) } : null,
    paid: (ok.length === 0 && paidReady) || (routing ?? '').trim().toLowerCase() === 'paid',
    seatList: seats
      .map((s): PoolSeat => ({ alias: s.alias, sevenDay: pct(s.util7d), atLimit: s.rejected }))
      .sort((a, b) => a.sevenDay - b.sevenDay || a.alias.localeCompare(b.alias)),
  };
}

/** Per-person spend from a `GET /analytics` body: `perClient` is keyed by address, `user` names the person (one person on two machines = one row). Most expensive first. Null = no perClient. */
export function readDarioUsers(body: unknown): PoolUser[] | null {
  if (!isObj(body) || !isObj(body.perClient)) return null;
  const byUser = new Map<string, PoolUser>();
  for (const [addr, raw] of Object.entries(body.perClient)) {
    if (!isObj(raw)) continue;
    const user = typeof raw.user === 'string' && raw.user ? raw.user : addr;
    const requests = typeof raw.requests === 'number' && Number.isFinite(raw.requests) ? raw.requests : 0;
    const costs = isObj(raw.perModelCost) ? Object.values(raw.perModelCost) : [];
    const cost = costs.reduce<number>((t, c) => t + (typeof c === 'number' && Number.isFinite(c) ? c : 0), 0);
    const row = byUser.get(user) ?? { user, requests: 0, cost: 0 };
    row.requests += requests;
    row.cost += cost;
    byUser.set(user, row);
  }
  return [...byUser.values()].sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.user.localeCompare(b.user));
}

/** One line for the UI. The paid state leads and says it is billed. */
export function poolText(p: PoolUsage): string {
  const seats = `${p.serviceable}/${p.seats} seats serviceable`;
  const limit = p.overLimit > 0 ? ` · ${p.overLimit} at limit` : '';
  if (p.paid) return `served by paid fallback — billed · ${seats}${limit}`;
  return `pool · ${seats}${limit}${p.best ? ` · best ${p.best.alias}` : ''}`;
}
