import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PoolUsage } from './accounts.ts';
import { costByFamily, LEDGER_USER_DAYS, modelFamily, poolText, readDarioLedgerUsers, readDarioPool, readDarioUsers } from './dario-pool.ts';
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
  assert.equal(p.best?.alias, 'b'); // the gateway's bestAccount, over d (heat 0)
  assert.equal(p.paid, false);
  assert.equal(poolText(p), 'pool · 3/5 seats serviceable · 1 at limit · best b');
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

test('an explicit `serviceable` may veto a seat, never revive one at its limit (dario 6.25.2 says true on a rejected seat, 2026-12-07)', () => {
  const p = readDarioPool({ mode: 'pool', accounts: [seat('a', { serviceable: false }), seat('b', { status: 'rejected', serviceable: true }), seat('c', { status: 'unknown', serviceable: true })] }, null);
  assert.equal(p?.serviceable, 1);
  assert.equal(p?.overLimit, 1);
  assert.equal(p?.best?.alias, 'c');
});

test("the best seat is the gateway's own pick (`bestAccount`) when it names a serviceable seat, not the coolest one", () => {
  const accounts = [seat('never-read', { status: 'unknown' }), seat('serving', { util7d: 0.87 }), seat('full', { util7d: 1, status: 'rejected' })];
  assert.equal(readDarioPool({ mode: 'pool', bestAccount: 'serving', accounts }, null)?.best?.alias, 'serving');
  assert.equal(readDarioPool({ mode: 'pool', bestAccount: 'serving', accounts }, null)?.best?.sevenDay.utilization, 87);
  assert.equal(readDarioPool({ mode: 'pool', bestAccount: 'full', accounts }, null)?.best?.alias, 'never-read'); // a pick at its limit falls back to the coolest
  assert.equal(readDarioPool({ mode: 'pool', accounts }, null)?.best?.alias, 'never-read');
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

test('every seat is listed, coolest 7-day window first; a seat at its limit is flagged', () => {
  const p = readDarioPool(POOL, 'subscription');
  assert.deepEqual(p?.seatList, [
    { alias: 'd', sevenDay: 0, atLimit: false },
    { alias: 'e', sevenDay: 0, atLimit: false },
    { alias: 'b', sevenDay: 15, atLimit: false },
    { alias: 'a', sevenDay: 20, atLimit: false },
    { alias: 'c', sevenDay: 100, atLimit: true },
  ]);
});

// Recorded shape of a live gateway's `GET /analytics` perClient (2026-12-07): keyed by address, `user` = Tailscale login, costs per model.
test('per-user spend: one row per person (two addresses merge), costs summed across models, most expensive first', () => {
  const users = readDarioUsers({
    perClient: {
      '100.1.1.1': { requests: 10, user: 'ann@x.io', perModelCost: { opus: 3, sonnet: 1.5 } },
      '100.1.1.2': { requests: 5, user: 'ann@x.io', perModelCost: { opus: 0.5 } },
      '100.2.2.2': { requests: 40, user: 'bob@x.io', perModelCost: { sonnet: 2, unknown: 0 } },
      '100.3.3.3': { requests: 1, perModelCost: {} },
    },
  });
  assert.deepEqual(users, [
    { user: 'ann@x.io', requests: 15, cost: 5 },
    { user: 'bob@x.io', requests: 40, cost: 2 },
    { user: '100.3.3.3', requests: 1, cost: 0 },
  ]);
});

test('per-user spend: no perClient (an older gateway, or the route refused) → null, never an empty list read as « nobody »', () => {
  assert.equal(readDarioUsers(null), null);
  assert.equal(readDarioUsers({ window: {} }), null);
});

// mobile-club/dario#313 — the ledger's `users` split (day → tailnet login → model → bucket cells; `priced.users` the same as USD). Shape recorded from a live 6.27.0 gateway 2026-12-10, values invented.
const cell = (requests: number) => ({ requests, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0, thinkingTokens: 0 });
const NOW = Date.parse('2026-12-10T12:00:00Z');
const LEDGER = {
  days: {},
  users: {
    '2026-12-03': { 'ann@x.io': { 'claude-opus-5-5': { covered: cell(99) } } }, // 8th day back: out of range
    '2026-12-04': { 'ann@x.io': { 'claude-opus-5-5': { covered: cell(10) } } },
    '2026-12-10': {
      'ann@x.io': { 'claude-opus-5-5': { covered: cell(5), metered: cell(1) }, 'claude-haiku-4-5-20251001': { covered: cell(4) } },
      'bob@x.io': { 'claude-sonnet-5-5': { covered: cell(50) } },
    },
  },
  priced: {
    days: {},
    users: {
      '2026-12-03': { 'ann@x.io': { 'claude-opus-5-5': { covered: 1000 } } },
      '2026-12-04': { 'ann@x.io': { 'claude-opus-5-5': { covered: 3 } } },
      '2026-12-10': {
        'ann@x.io': { 'claude-opus-5-5': { covered: 2, metered: 0.5 }, 'claude-haiku-4-5-20251001': { covered: 0.01 } },
        'bob@x.io': { 'claude-sonnet-5-5': { covered: 4 } },
      },
    },
  },
};

test('per-person spend from the ledger: the last 7 UTC days, both buckets, per model, most expensive first', () => {
  assert.equal(LEDGER_USER_DAYS, 7);
  const users = readDarioLedgerUsers(LEDGER, NOW);
  assert.deepEqual(users, [
    { user: 'ann@x.io', requests: 20, cost: 5.51, models: [
      { model: 'claude-opus-5-5', requests: 16, cost: 5.5 },
      { model: 'claude-haiku-4-5-20251001', requests: 4, cost: 0.01 },
    ] },
    { user: 'bob@x.io', requests: 50, cost: 4, models: [{ model: 'claude-sonnet-5-5', requests: 50, cost: 4 }] },
  ]);
});

test('per-person spend from the ledger: no `users` split or nothing in range → null (the caller falls back to /analytics)', () => {
  assert.equal(readDarioLedgerUsers(null, NOW), null);
  assert.equal(readDarioLedgerUsers({ days: {}, priced: {} }, NOW), null); // dario before #313
  assert.equal(readDarioLedgerUsers({ users: { '2026-11-01': LEDGER.users['2026-12-04'] } }, NOW), null);
  // A ledger with no priced block still counts the calls (cost 0), never drops the person.
  assert.equal(readDarioLedgerUsers({ users: LEDGER.users }, NOW)?.[0]?.requests, 50);
});

test('the per-person bar: cost per model family, in a fixed order, zero families dropped', () => {
  assert.equal(modelFamily('claude-haiku-4-5-20251001'), 'haiku');
  assert.equal(modelFamily('claude-fable-5-2'), 'fable');
  assert.equal(modelFamily('unknown'), 'other');
  const u = { user: 'a', requests: 0, cost: 0, models: [
    { model: 'claude-sonnet-5-5', requests: 1, cost: 2 },
    { model: 'claude-opus-5-5', requests: 1, cost: 5 },
    { model: 'claude-opus-4-1', requests: 1, cost: 1 },
    { model: 'unknown', requests: 1, cost: 0 },
  ] };
  assert.deepEqual(costByFamily(u), [{ family: 'opus', cost: 6 }, { family: 'sonnet', cost: 2 }]);
  assert.deepEqual(costByFamily({ user: 'b', requests: 1, cost: 1 }), []); // the /analytics fallback has no models: one grey bar
});
