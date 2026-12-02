import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PoolUsage } from './accounts.ts';
import { poolText, readDarioPool } from './dario-pool.ts';
import { gatewayText, gatingWindows } from './usage-gateway.ts';

// #766 part 2 — the pool behind a Dario gateway. RECORDED-SHAPE fixtures: the field set of askalf/dario v6.25.2 `GET /accounts` (src/proxy.ts), values invented to cover each verdict; the real gateway is never called.
// `serviceable` / `paidFallback.serviceablePaid` (named in #766) are NOT in that source: pinned both ways below.
const seat = (alias: string, o: Record<string, unknown>) => ({ alias, util5h: 0, util7d: 0, status: 'allowed', action: 'none', resetInMs: 0, claim: null, ...o });
const POOL = {
  mode: 'pool',
  healthy: 3,
  exhausted: 2,
  bestAccount: 'b',
  accounts: [
    seat('a', { util5h: 0.4, util7d: 0.2 }),
    seat('b', { util5h: 0.1, util7d: 0.15 }),
    seat('c', { util5h: 0.3, util7d: 1.04, status: 'rejected', action: 'wait', resetInMs: 3_600_000, claim: 'seven_day' }),
    seat('d', { status: 'unknown' }),
    seat('e', { status: 'auth-cooldown', action: 'regrant' }),
  ],
};
const allRejected = (extra: Record<string, unknown> = {}) => ({
  mode: 'pool',
  ...extra,
  accounts: ['x', 'y'].map((a) => seat(a, { util7d: 1.0, status: 'rejected', action: 'wait', resetInMs: 1000 })),
});

test('the pool: serviceable seats, seats at the limit, the least-used serviceable seat', () => {
  const p = readDarioPool(POOL, 'subscription');
  assert.ok(p);
  assert.equal(p.seats, 5);
  assert.equal(p.serviceable, 3); // a, b, d (unknown = no observation, still routable)
  assert.equal(p.overLimit, 1); // c
  assert.equal(p.best?.alias, 'd'); // heat 0 beats b (0.15) and a (0.4)
  assert.equal(p.paid, false);
  assert.equal(poolText(p), 'pool · 3/5 seats serviceable · 1 at limit · best d');
});

test('the best seat is the COOLEST serviceable one; ratios become percent, clamped', () => {
  const p = readDarioPool({ mode: 'pool', accounts: [seat('hot', { util5h: 0.9, util7d: 0.1 }), seat('cool', { util5h: 0.2, util7d: 0.3, serviceable: true }), seat('over', { util5h: 0.1, util7d: 1.04, serviceable: true })] }, null);
  assert.equal(p?.best?.alias, 'cool');
  assert.equal(p?.best?.fiveHour?.utilization, 20);
  assert.equal(p?.best?.sevenDay.utilization, 30);
  const over = readDarioPool({ mode: 'pool', accounts: [seat('over', { util7d: 1.04 })] }, null);
  assert.equal(over?.best?.sevenDay.utilization, 100);
});

test('a seat with no five-hour window shows none, never a made-up 0%', () => {
  const p = readDarioPool({ mode: 'pool', accounts: [seat('ultra', { has5hWindow: false, util7d: 0.25 })] }, null);
  assert.equal(p?.best?.fiveHour, null);
  assert.equal(p?.best?.sevenDay.utilization, 25);
});

test('an explicit `serviceable` from the gateway overrides the status-derived verdict', () => {
  const p = readDarioPool({ mode: 'pool', accounts: [seat('a', { serviceable: false }), seat('b', { status: 'rejected', serviceable: true })] }, null);
  assert.equal(p?.serviceable, 1);
  assert.equal(p?.best?.alias, 'b');
});

test('served by paid fallback: no serviceable seat + a paid route ready, or the last call routed paid', () => {
  const viaFlag = readDarioPool(allRejected({ paidFallback: { serviceablePaid: true } }), null);
  assert.equal(viaFlag?.serviceable, 0);
  assert.equal(viaFlag?.best, null);
  assert.equal(viaFlag?.paid, true);
  assert.equal(poolText(viaFlag!), 'served by paid fallback — billed · 0/2 seats serviceable · 2 at limit');
  const perSeat = readDarioPool({ mode: 'pool', accounts: [seat('x', { status: 'rejected', paidFallback: { serviceablePaid: true } })] }, null);
  assert.equal(perSeat?.paid, true);
  assert.equal(readDarioPool(POOL, ' Paid ')?.paid, true); // the probe call itself was billed
});

test('no seat serves and no paid route: NOT « paid » (the pool is simply exhausted)', () => {
  const p = readDarioPool(allRejected(), 'subscription');
  assert.equal(p?.paid, false);
  assert.equal(p?.serviceable, 0);
  assert.equal(poolText(p!), 'pool · 0/2 seats serviceable · 2 at limit');
  // a serviceable seat + a ready paid route is NOT paid either — the paid route is a standby
  assert.equal(readDarioPool({ ...POOL, paidFallback: { serviceablePaid: true } }, null)?.paid, false);
});

test('not a Dario pool body → null (the « via gateway » line stays)', () => {
  for (const b of [null, 'x', [], {}, { mode: 'single', accounts: [] }, { mode: 'pool' }, { mode: 'pool', accounts: [] }, { mode: 'pool', accounts: [{ util7d: 1 }] }]) assert.equal(readDarioPool(b, null), null, JSON.stringify(b));
});

test('the pool is display-only: it never gates, and gatewayText says the pool', () => {
  const dead: PoolUsage = { seats: 2, serviceable: 0, overLimit: 2, best: null, paid: false };
  assert.equal(gatingWindows({ data: null, ...({ pool: dead } as object) }), null);
  assert.equal(gatewayText({ gateway: { account: 'gcn-01', routing: 'paid' }, pool: dead }), 'pool · 0/2 seats serviceable · 2 at limit');
  assert.equal(gatewayText({ gateway: { account: 'gcn-01', routing: 'paid' } }), 'via gateway · gcn-01 · paid');
});
