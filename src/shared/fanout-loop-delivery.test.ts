// #747 — a loop order REACHES its member (case 1: in its prompt, not behind a lot to ack), is judged on the turn it really produced (case 2: the session's own turn clock), never reads "idle" for a member the host sees working
// (case 3: a live job / container) and is never judged "no turn" before the host could deliver it (case 4: the 5-min wake throttle). One dummy scenario per case + the typed journal + the audit; the pieces under the loop (live fleet, host op, turn clock).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Dummy, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { summarize } from './fanout-audit.ts';
import { createLiveFleet } from './fanout-loop-live-fleet.ts';
import { BUS_WAKE_GRACE_MS } from './fanout-loop-deliver.ts';
import { REWAKE_BOUND_MS } from './bus-wake.ts';
import { idleReading, wakeOutcome } from './fanout-loop-idle.ts';
import { idleSinceOf, mergedTurnStart } from './turn-clock.ts';
import { dispatchFanoutAcceptance, ORDER_PROMPT_HEADER, type AcceptanceHostDeps } from './fanout-acceptance-host.ts';
import { applyTicketPatch, newState, stateFile, updateState } from './fanout-state.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string, patch: (raw: Record<string, unknown>) => void = () => undefined): Scenario => { const raw = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')) as Record<string, unknown>; patch(raw); return parseScenario(raw); };
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fanout-delivery-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
async function go(scenario: Scenario, wrap?: (d: Dummy) => Dummy) {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario, options: { stallMs: 4 * 3_600_000, maxPasses: 3000 }, ...(wrap ? { wrap } : {}) });
  const journal: LoopEvent[] = readEvents(eventsFile(home, scenario.run ?? 'dummy-run')).events.filter((e) => e.repeat === undefined);
  const ev = (kind: string, f: (e: LoopEvent) => boolean = () => true): LoopEvent[] => journal.filter((e) => e.kind === kind && f(e));
  const world = (name: string): Array<Record<string, unknown>> => (r.world.events as unknown as Array<Record<string, unknown>>).filter((e) => e.ev === name);
  return { r, journal, ev, world };
}

// ── case 1 — an order hidden behind an unacked lot ───────────────────────────────────────────────────────────────
test('case 1 — a member with an unacked lot still gets the order: it goes IN ITS PROMPT, so nothing is replayed in its place; no replacement, one connect', async () => {
  const { r, ev, world } = await go(load('order-lot-hidden'));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(world('message-hidden').length, 0, 'the unacked lot hid nothing: the order text was the turn');
  assert.equal(world('connect-done').length, 1);
  assert.equal(ev('replace').length, 0);
  assert.deepEqual(ev('deliver').map((e) => [e.path, e.order, e.ok]), [['prompt', 'connect', true]], 'the delivery path is journaled, per order');
  assert.deepEqual(r.violations, []);
});
test('case 1, CONTROL — the same member by the BUS: the order sits behind the replayed lot, the member acts on nothing and is replaced (the failure of essai-13, reproduced in the dummy)', async () => {
  const sc = load('order-lot-hidden', (raw) => { raw.run = 'order-lot-hidden-bus'; raw.orders = { path: 'bus', lagMs: 240_000, lotHides: { T2: 3 } }; });
  const { world, ev } = await go(sc);
  assert.ok(world('message-hidden').length >= 1, 'a bus order IS hidden by a stale lot');
  assert.ok(ev('replace', (e) => e.role === 'implementer').length >= 1, 'and the loop paid for it with a replacement');
  assert.ok(ev('deliver').every((e) => e.path === 'bus'));
});

// ── case 4 — the loop escalates inside the host wake throttle ───────────────────────────────────────────────────
test('case 4 — an order by the bus is read 4 min later (the host wakes once per 5 min): the loop waits for the host, counts NO "no turn", sends no second copy, replaces no one', async () => {
  const { r, ev, world } = await go(load('order-inside-wake-throttle'));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(ev('delivery-wait').length, 1, 'the wait is a typed decision, once per send');
  assert.equal(ev('delivery-wait')[0].reason, 'host-wake-throttle');
  assert.equal(ev('replace').length, 0);
  assert.equal(ev('wake').length, 0, 'no second copy of the order while the first cannot have been read');
  assert.equal(ev('wake-outcome', (e) => e.outcome === 'no-turn').length, 0);
  assert.equal(world('connect-done').length, 1);
  assert.deepEqual(r.violations, []);
});
test('case 4 — the wait is BOUNDED by the host window: an order not read after it (a host that never wakes the member) is judged as before — replaced', async () => {
  const lag = BUS_WAKE_GRACE_MS + 15 * 60_000;
  const { ev } = await go(load('order-inside-wake-throttle', (raw) => { raw.run = 'order-throttle-beyond'; raw.orders = { path: 'bus', lagMs: lag }; }));
  assert.ok(ev('delivery-wait').length >= 1);
  assert.ok(ev('replace', (e) => e.role === 'implementer').length >= 1, 'past the window "no turn" is a reading again');
  const wake = ev('wake')[0], rep = ev('replace', (e) => e.role === 'implementer')[0];
  assert.ok(Date.parse(rep.ts) - Date.parse(wake.ts) >= REWAKE_BOUND_MS, `the second copy (by the bus again) gets ITS window too: replaced ${(Date.parse(rep.ts) - Date.parse(wake.ts)) / 60_000} min after it`);
});
test('case 4 — a bus order that WAS read (a turn started after it) and ended without the action is not waited on: the window is for a turn that could not have started', async () => {
  const { ev } = await go(load('order-inside-wake-throttle', (raw) => { raw.run = 'order-throttle-read'; raw.orders = { path: 'bus', lagMs: 240_000 }; (raw.agents as Record<string, Record<string, unknown>>).T2.ignores = 1; }));
  const sent = Date.parse(ev('deliver')[0].ts), wake = ev('wake')[0];
  assert.ok(wake, 'the loop acted after the read turn ended with nothing done');
  assert.ok(Date.parse(wake.ts) - sent < BUS_WAKE_GRACE_MS, `woken ${(Date.parse(wake.ts) - sent) / 60_000} min after the order: inside the window, because a turn HAD started`);
});
test('case 4 — an order the HOST holds behind Admission (low memory) is not "no turn" either: the loop waits for the release, sends no second copy, replaces no one', async () => {
  const { r, ev, world } = await go(load('order-held-admission'));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.deepEqual(ev('deliver').map((e) => [e.path, e.reason]), [['prompt', 'held']]);
  assert.deepEqual(ev('delivery-wait').map((e) => e.reason), ['admission-held']);
  assert.equal(ev('wake').length + ev('replace').length, 0);
  assert.equal(world('connect-done').length, 1);
});
test('case 4 — a SYNC order by the bus (the delivery refusal path) waits for the host the same way', async () => {
  const sc = load('merge-conflict-sync', (raw) => { raw.run = 'sync-throttle'; raw.orders = { path: 'bus', lagMs: 240_000 }; });
  const { r, ev, world } = await go(sc);
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(ev('replace', (e) => e.role === 'implementer').length, 0);
  assert.ok(ev('delivery-wait').length >= 1);
  assert.equal(world('sync-done').length, 1);
});
test('case 4 — by the PROMPT the same member gets its turn at once: no wait is ever needed', async () => {
  const { ev } = await go(load('order-inside-wake-throttle', (raw) => { raw.run = 'order-throttle-prompt'; raw.orders = { path: 'prompt' }; }));
  assert.equal(ev('delivery-wait').length, 0);
  assert.equal(ev('replace').length, 0);
});

// ── case 3 — a member with a live child process counts as working ───────────────────────────────────────────────
test('case 3 — a member whose session reads idle but waits on a live background job is WORKING: not woken, not re-ordered, not replaced; it connects when the job ends', async () => {
  const { r, ev, world } = await go(load('working-not-idle'));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.deepEqual(ev('working').map((e) => [e.by, e.reason]), [['process', 'live-process']], 'journaled once, with what the host saw');
  assert.equal(ev('wake').length, 0);
  assert.equal(ev('reorder').length, 0);
  assert.equal(ev('replace').length, 0);
  assert.equal(world('impl-replaced').length, 0);
  assert.equal(world('connect-done').length, 1);
  assert.deepEqual(r.violations, []);
});
test('case 3, CONTROL — the same member when the host says nothing of its processes: idle + owing = woken, re-ordered, replaced (the replacement of essai-13 NMC-6310, reproduced)', async () => {
  const { world, ev } = await go(load('working-not-idle'), (d) => ({ ...d, fleet: { ...d.fleet, workingBy: undefined } }));
  assert.ok(ev('wake').length + ev('reorder').length >= 1);
  assert.ok(world('impl-replaced').length >= 1, 'a member that was working got replaced');
});

// ── the journal + the audit ─────────────────────────────────────────────────────────────────────────────────────
test('fanout audit counts each delivery path, each wait for the host and each working reading', async () => {
  const sum = async (sc: Scenario) => { const home = tmp(); await runDummyLoop({ home, scenario: sc, options: { stallMs: 4 * 3_600_000, maxPasses: 3000 } }); const { events, bad } = readEvents(eventsFile(home, sc.run!)); return summarize({ run: sc.run!, file: '-', events, bad, tickets: [{ id: 'T1', title: null, status: 'merged' }, { id: 'T2', title: null, status: 'merged' }] }); };
  const a = await sum(load('order-inside-wake-throttle'));
  assert.deepEqual(a.deliveries, { total: 1, byPath: { bus: 1 }, failed: 0, fallbacks: 0 });
  assert.deepEqual(a.deliveryWaits, { total: 1, byRole: { implementer: 1 } });
  const b = await sum(load('working-not-idle'));
  assert.deepEqual(b.working, { total: 1, by: { process: 1 } });
  assert.deepEqual(b.deliveries, { total: 1, byPath: { prompt: 1 }, failed: 0, fallbacks: 0 });
  const c = await sum(load('order-lot-hidden'));
  assert.deepEqual(c.deliveries.byPath, { prompt: 1 });
  assert.deepEqual(c.deliveryWaits.total + c.working.total, 0);
});

// ── the live fleet: the order goes through the host, the bus is the fallback ───────────────────────────────────
function liveFleet(host: (b: Record<string, unknown>) => Promise<Record<string, unknown>>) {
  const sent: string[][] = [], hostCalls: Array<Record<string, unknown>> = [];
  return { sent, hostCalls, make: () => createLiveFleet({ run: 'r', caller: 'c', key: 'k', promptOrders: true, /* #774: the prompt path is a switch, default OFF — these are its ON cases */ cli: async (a) => { sent.push(a); return { code: 0, stdout: '{}', stderr: '' }; }, host: async (b) => { hostCalls.push(b); return host(b); }, readState: () => ({ tickets: { T: { implementer: 'w1' } } }) as never }) };
}
test('case 1 — the live fleet hands the order to the HOST (op `order`, the full text) and sends NO bus message when the host takes it', async () => {
  const h = liveFleet(async (b) => (b.op === 'order' ? { ok: true, op: 'order', delivered: { w1: 'sent' } } : { ok: true, op: 'live', live: ['w1'], idle: { w1: 1000 } }));
  const f = await h.make();
  const d = await f.wake('w1', 'CONNECT T1 abc\nconnect now');
  assert.deepEqual(d, { path: 'prompt', ok: true });
  const o = h.hostCalls.find((c) => c.op === 'order')!;
  assert.deepEqual([o.ids, o.text, o.from, o.key], [['w1'], 'CONNECT T1 abc\nconnect now', 'c', 'k']);
  assert.deepEqual(h.sent, [], 'nothing went by the bus: no lot, no ack');
  assert.deepEqual(await f.wake('w1', 'x'), { path: 'prompt', ok: true });
});
test('case 1 — a host that holds the order behind Admission still counts as delivered by the prompt', async () => {
  const f = await liveFleet(async (b) => (b.op === 'order' ? { ok: true, delivered: { w1: 'held' } } : { ok: true, live: ['w1'] })).make();
  assert.deepEqual(await f.wake('w1', 'CONNECT'), { path: 'prompt', ok: true, held: true });
});
test('case 1 — a host that refuses / cannot (not wired, dead member, a throw) → the order goes by the BUS as before, and the path says so (`bus`, the reason)', async () => {
  for (const reply of [{ ok: false, error: 'this host does not deliver orders in a prompt (order is not wired)' }, { ok: true, delivered: { w1: 'dead' } }, { ok: true, delivered: { w1: 'failed' } }]) {
    const h = liveFleet(async (b) => (b.op === 'order' ? reply : { ok: true, live: ['w1'] }));
    const f = await h.make();
    const d = await f.wake('w1', 'CONNECT T1');
    assert.equal(d?.path, 'bus');
    assert.ok(d?.ok && /^host: /.test(d.why ?? ''), JSON.stringify(d));
    assert.deepEqual(h.sent, [['bus', 'send', '--type', 'status', '--to', 'w1', '--', 'CONNECT T1']]);
  }
  const t = liveFleet(async (b) => { if (b.op === 'order') throw new Error('socket closed'); return { ok: true, live: ['w1'] }; });
  assert.equal((await (await t.make()).wake('w1', 'CONNECT'))?.path, 'bus');
});
test('case 3 — the live fleet reads the host\'s `working` of the idle members: process / container → working; a host that says nothing → null', async () => {
  const f = await liveFleet(async () => ({ ok: true, live: ['w1', 'w2'], idle: { w1: 1000, w2: 1000 }, working: { w1: 'container', w2: 'nonsense' } })).make();
  assert.equal(f.workingBy!('w1'), 'container');
  assert.equal(f.workingBy!('w2'), null, 'an unknown reason is not "working"');
  const g = await liveFleet(async () => ({ ok: true, live: ['w1'], idle: { w1: 1000 } })).make();
  assert.equal(g.workingBy!('w1'), null);
});

// ── the host op `order` ─────────────────────────────────────────────────────────────────────────────────────────
function orderHost() {
  const home = tmp();
  updateState(stateFile(home, 'run1'), () => applyTicketPatch(newState('run1', { target: 'main', repo: null, now: '2026-01-01T00:00:00.000Z' }), 'T1', { implementer: 'ws-impl' }, '2026-01-01T00:00:00.000Z'));
  const alive = new Set(['ws-impl', 'ws-stranger']);
  const got: Array<[string, string]> = [];
  const deps = { home, now: () => '2026-01-01T00:00:00.000Z', isWorkspace: (id: string) => alive.has(id), isLive: (id: string) => alive.has(id), vouches: (id: string, key?: string) => id === 'run1' && key === 'k', deliverOrder: async (id: string, text: string) => { got.push([id, text]); return 'sent' as const; }, repoPath: () => undefined, spawn: async () => ({ ok: false }), post: () => undefined } as unknown as AcceptanceHostDeps;
  return { deps, alive, got, ask: (o: Record<string, unknown>) => dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k', ids: ['ws-impl'], text: 'CONNECT T1 abc', op: 'order', ...o }, deps) };
}
test('host op `order`: a LIVE member of the run gets the text as its prompt, behind the header that says it is not mail; a stranger / a dead one gets nothing', async () => {
  const h = orderHost();
  assert.deepEqual(await h.ask({ ids: ['ws-impl', 'ws-stranger', 'ws-nobody'] }), { ok: true, op: 'order', delivered: { 'ws-impl': 'sent', 'ws-stranger': 'refused', 'ws-nobody': 'refused' } });
  assert.deepEqual(h.got, [['ws-impl', `${ORDER_PROMPT_HEADER}\nCONNECT T1 abc`]]);
  assert.match(ORDER_PROMPT_HEADER, /not by mail/);
  h.alive.delete('ws-impl');
  assert.deepEqual(await h.ask({}), { ok: true, op: 'order', delivered: { 'ws-impl': 'dead' } });
  assert.equal(h.got.length, 1, 'a dead member was not started');
});
test('host op `order`: only the run\'s coordinator (vouched by the host), a non-empty bounded text, and a host that wires it', async () => {
  const h = orderHost();
  for (const bad of [{ key: undefined }, { key: 'other' }, { from: 'ws-stranger' }]) assert.match(String(((await h.ask(bad)) as { error?: string }).error), /^\[order-caller\]/);
  for (const text of ['', '   ', 'x'.repeat(20_001)]) assert.match(String(((await h.ask({ text })) as { error?: string }).error), /^\[order-text\]/);
  assert.equal(h.got.length, 0);
  const { deps } = orderHost();
  const unwired = { ...deps, deliverOrder: undefined } as AcceptanceHostDeps;
  assert.match(String(((await dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k', ids: ['ws-impl'], text: 'x', op: 'order' }, unwired)) as { error?: string }).error), /order is not wired/);
});
test('host op `live` (case 3): of the members the idle clock reads idle, the ones the host sees working are named with why; a probe that throws is NOT "working"', async () => {
  const h = orderHost();
  const deps = { ...h.deps, idleMs: (id: string) => (id === 'ws-impl' ? 900_000 : null), workingBy: async (id: string) => { if (id === 'ws-throws') throw new Error('x'); return id === 'ws-impl' ? 'container' as const : null; } } as AcceptanceHostDeps;
  assert.deepEqual(await dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k', op: 'live', ids: ['ws-impl'] }, deps), { ok: true, op: 'live', live: ['ws-impl'], idle: { 'ws-impl': 900_000 }, working: { 'ws-impl': 'container' } });
  const throwing = { ...deps, workingBy: async () => { throw new Error('probe failed'); } } as AcceptanceHostDeps;
  assert.deepEqual(((await dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k', op: 'live', ids: ['ws-impl'] }, throwing)) as { working: unknown }).working, {});
});

// ── case 2 — the turn the host really took ──────────────────────────────────────────────────────────────────────
test('case 2 — merged turn start: the later of the spool\'s stamp and the SDK session\'s; either alone is read; neither = unknown', () => {
  assert.equal(mergedTurnStart(1000, { startedAt: 2000, endedAt: 2500 }), 2000);
  assert.equal(mergedTurnStart(3000, { startedAt: 2000, endedAt: null }), 3000);
  assert.equal(mergedTurnStart(undefined, { startedAt: 2000, endedAt: null }), 2000, 'a spool that applied nothing: the SDK clock alone');
  assert.equal(mergedTurnStart(1000, null), 1000);
  assert.equal(mergedTurnStart(undefined, { startedAt: null, endedAt: null }), null);
});
test('case 2 — idle SINCE the turn ended: the later of the idle clock and the SDK\'s turn end', () => {
  assert.equal(idleSinceOf(1000, { startedAt: 1500, endedAt: 6000 }), 6000);
  assert.equal(idleSinceOf(9000, { startedAt: 1500, endedAt: 6000 }), 9000);
  assert.equal(idleSinceOf(1000, null), 1000);
  assert.equal(idleSinceOf(1000, { startedAt: 1500, endedAt: null }), 1000);
});
test('case 2 — essai-13 NMC-6312 c94258e0 replayed: order 00:50:36, a turn 00:51:55–00:52:01 the spool never applied, loop reads at 00:52:26 — before: no-turn (replace); now: a turn ended without the action (ONE re-order)', () => {
  const T = (hms: string): number => Date.parse(`2026-12-01T${hms}Z`);
  const sentAt = T('00:50:36.000'), now = T('00:52:26.000');
  const spool = { lastTurnStartAt: T('00:46:34.179'), idleClock: T('00:46:39.898') }; // what the spool had applied: the previous wake's turn
  const sdk = { startedAt: T('00:51:55.841'), endedAt: T('00:52:01.115') };
  const read = (clock: typeof sdk | null) => {
    const idle = idleReading({ status: 'idle', idleSince: idleSinceOf(spool.idleClock, clock), now });
    return wakeOutcome({ idle, started: (mergedTurnStart(spool.lastTurnStartAt, clock) ?? -1) >= sentAt });
  };
  assert.equal(read(null), 'no-turn', 'the spool alone: the turn is invisible, the member would be replaced');
  assert.equal(read(sdk), 'ended-without-action', 'with the session\'s own clock the turn is seen');
  assert.equal(idleReading({ status: 'idle', idleSince: idleSinceOf(spool.idleClock, sdk), now }), now - sdk.endedAt, 'idle since the turn END (25 s), not since the last spooled event (5 min)');
});
// #1216 — an order sent while the member works is read DURING that turn: no turn starts after it, only the read stamp says it was taken.
test('an order read by a running turn counts as taken: ended without the action is re-ordered once, never "no turn" (which replaces the member)', () => {
  const sentAt = 10_000, spoolStart = 1000, now = 100_000;
  const read = (readAt: number | null) => {
    const clock = { startedAt: 2000, endedAt: 20_000, readAt };
    const idle = idleReading({ status: 'idle', idleSince: idleSinceOf(spoolStart, clock), now });
    return wakeOutcome({ idle, started: (mergedTurnStart(spoolStart, clock) ?? -1) >= sentAt });
  };
  assert.equal(read(null), 'no-turn');
  assert.equal(read(12_000), 'ended-without-action');
});
test('the grace is the host\'s own bound plus a sweep: REWAKE_BOUND_MS (5 min), not a number of its own', () => {
  assert.equal(REWAKE_BOUND_MS, 5 * 60_000);
  assert.equal(BUS_WAKE_GRACE_MS, REWAKE_BOUND_MS + 30_000);
});
