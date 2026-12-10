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

/** Days the per-person card covers: the ledger's `users` split, today and the 6 UTC days before it. */
export const LEDGER_USER_DAYS = 7;

/** Per-person spend from a `GET /analytics/ledger` body (dario ≥ 6.27, mobile-club/dario#313): `users` = day → Tailscale login → model → bucket cells, `priced.users` the same as USD. Over the last `days` UTC days, most expensive first. Null = no `users` split or nothing in the range (the caller falls back to `/analytics`). */
export function readDarioLedgerUsers(body: unknown, now: number, days: number = LEDGER_USER_DAYS): PoolUser[] | null {
  if (!isObj(body) || !isObj(body.users)) return null;
  const priced = isObj(body.priced) && isObj(body.priced.users) ? body.priced.users : {};
  const from = new Date(now - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const byUser = new Map<string, { requests: number; cost: number; models: Map<string, { requests: number; cost: number }> }>();
  for (const [day, logins] of Object.entries(body.users)) {
    if (day < from || !isObj(logins)) continue;
    const dayCost = isObj(priced[day]) ? (priced[day] as Record<string, unknown>) : {};
    for (const [login, models] of Object.entries(logins)) {
      if (!isObj(models)) continue;
      const costs = isObj(dayCost[login]) ? (dayCost[login] as Record<string, unknown>) : {};
      const u = byUser.get(login) ?? { requests: 0, cost: 0, models: new Map() };
      for (const [model, row] of Object.entries(models)) {
        if (!isObj(row)) continue;
        const priceRow = isObj(costs[model]) ? (costs[model] as Record<string, unknown>) : {};
        let requests = 0;
        let cost = 0;
        for (const bucket of ['covered', 'metered']) {
          const cell = row[bucket];
          if (isObj(cell)) requests += num(cell.requests);
          cost += num(priceRow[bucket]);
        }
        const m = u.models.get(model) ?? { requests: 0, cost: 0 };
        m.requests += requests;
        m.cost += cost;
        u.models.set(model, m);
        u.requests += requests;
        u.cost += cost;
      }
      byUser.set(login, u);
    }
  }
  if (byUser.size === 0) return null;
  return [...byUser.entries()]
    .map(([user, u]): PoolUser => ({
      user,
      requests: u.requests,
      cost: u.cost,
      models: [...u.models.entries()].map(([model, m]) => ({ model, ...m })).sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.model.localeCompare(b.model)),
    }))
    .sort((a, b) => b.cost - a.cost || b.requests - a.requests || a.user.localeCompare(b.user));
}

/** The model families the per-person bar is cut into, in bar order. */
export const MODEL_FAMILIES = ['opus', 'sonnet', 'fable', 'haiku', 'other'] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

export function modelFamily(model: string): ModelFamily {
  const m = model.toLowerCase();
  return (MODEL_FAMILIES.find((f) => f !== 'other' && m.includes(f)) ?? 'other') as ModelFamily;
}

/** A person's cost per model family, in {@link MODEL_FAMILIES} order, zero families dropped. */
export function costByFamily(u: PoolUser): Array<{ family: ModelFamily; cost: number }> {
  const sums = new Map<ModelFamily, number>();
  for (const m of u.models ?? []) sums.set(modelFamily(m.model), (sums.get(modelFamily(m.model)) ?? 0) + m.cost);
  return MODEL_FAMILIES.filter((f) => (sums.get(f) ?? 0) > 0).map((family) => ({ family, cost: sums.get(family)! }));
}

/** One line for the UI. The paid state leads and says it is billed. */
export function poolText(p: PoolUsage): string {
  const seats = `${p.serviceable}/${p.seats} seats serviceable`;
  const limit = p.overLimit > 0 ? ` · ${p.overLimit} at limit` : '';
  if (p.paid) return `served by paid fallback — billed · ${seats}${limit}`;
  return `pool · ${seats}${limit}${p.best ? ` · best ${p.best.alias}` : ''}`;
}
