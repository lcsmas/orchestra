// #766 part 2 — behind a Dario gateway the bars show the POOL (`GET /accounts`), never one seat. Pure: a parsed response in, a PoolUsage out. Display-only: nothing here gates (rule 3 of usage-gateway.ts).
// Shape: askalf/dario src/proxy.ts `/accounts` → { mode:'pool', accounts:[{ alias, util5h, util7d (ratios, 1.04 = 104%), has5hWindow?, status: allowed|rejected|unknown|auth-cooldown, action: none|wait|regrant, resetInMs, … }] };
// `serviceable` / `paidFallback.serviceablePaid` (named in #766) are read when present — they are NOT in dario 6.25.2's source, so the seat verdict falls back to `status` + `action`.
import type { PoolUsage, UsageWindowDetail } from './accounts.ts';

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
  const serviceable = explicit ?? ((status === 'allowed' || status === 'unknown') && raw.action !== 'regrant');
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
  const best = [...ok].sort((a, b) => heat(a) - heat(b) || a.alias.localeCompare(b.alias))[0];
  const topPaid = isObj(body.paidFallback) && body.paidFallback.serviceablePaid === true;
  const paidReady = topPaid || seats.some((s) => s.paidServiceable);
  return {
    seats: seats.length,
    serviceable: ok.length,
    overLimit: seats.filter((s) => s.rejected).length,
    best: best ? { alias: best.alias, fiveHour: best.has5h && best.util5h !== null ? win(best.util5h) : null, sevenDay: win(best.util7d) } : null,
    paid: (ok.length === 0 && paidReady) || (routing ?? '').trim().toLowerCase() === 'paid',
  };
}

/** One line for the UI. The paid state leads and says it is billed. */
export function poolText(p: PoolUsage): string {
  const seats = `${p.serviceable}/${p.seats} seats serviceable`;
  const limit = p.overLimit > 0 ? ` · ${p.overLimit} at limit` : '';
  if (p.paid) return `served by paid fallback — billed · ${seats}${limit}`;
  return `pool · ${seats}${limit}${p.best ? ` · best ${p.best.alias}` : ''}`;
}
