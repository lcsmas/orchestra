// #774 — loop orders go through the BUS only, and the loop reads the RECEIPT: an order counts as delivered when the member acked the lot that holds it; « ended without the owed action » is counted only after that ack; before it the
// loop waits (the host re-wakes the member) and replaces no one. Rule 5 (the prompt path of #748 behind a switch, default OFF). Rules 1–3 (check shows newer mail, ack closes what was shown, the wake names what waits) are in
// src/main/bus.test.ts, src/cli/bus-verbs.test.ts, src/main/bus-wake-summary.test.ts; the route cap in src/shared/hook-body-cap.test.ts. Mutants: scripts/fanout-bus-orders-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { summarize } from './fanout-audit.ts';
import { createLiveFleet } from './fanout-loop-live-fleet.ts';
import { UNACKED_ESCALATE_MS } from './fanout-loop-deliver.ts';
import { dispatchFanoutAcceptance, type AcceptanceHostDeps } from './fanout-acceptance-host.ts';
import { applyTicketPatch, newState, stateFile, updateState } from './fanout-state.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string, patch: (raw: Record<string, unknown>) => void = () => undefined): Scenario => { const raw = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')) as Record<string, unknown>; patch(raw); return parseScenario(raw); };
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fanout-bus-orders-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
async function go(scenario: Scenario) {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario, options: { stallMs: 4 * 3_600_000, maxPasses: 4000 } });
  const read = readEvents(eventsFile(home, scenario.run ?? 'dummy-run'));
  const journal: LoopEvent[] = read.events.filter((e) => e.repeat === undefined);
  const ev = (kind: string, f: (e: LoopEvent) => boolean = () => true): LoopEvent[] => journal.filter((e) => e.kind === kind && f(e));
  const world = (name: string): Array<Record<string, unknown>> => (r.world.events as unknown as Array<Record<string, unknown>>).filter((e) => e.ev === name);
  return { r, journal, ev, world, home, read };
}

// ── rule 4 — the loop reads the receipt ──────────────────────────────────────────────────────────────────────────
test('rule 4 — the OFF-2 shape: the order sits behind an unacked lot the member replays; the loop waits for its ACK, counts nothing, replaces no one, and the member reads it when the host re-wakes it', async () => {
  const { r, ev, world } = await go(load('order-unacked'));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.ok(world('message-hidden').length >= 1, 'the order WAS hidden behind an unacked lot (the positive control: the instrument can see the failure)');
  assert.equal(world('connect-done').length, 1, 'and it was carried out once it was read');
  assert.equal(ev('replace').length, 0, 'no replacement');
  assert.equal(ev('wake-outcome').length, 0, 'no `no-turn`, no `ended without the owed action` before the ack');
  assert.equal(ev('reorder').length + ev('escalate').length, 0);
  const waits = ev('delivery-wait');
  assert.deepEqual(waits.map((e) => e.reason), ['order-unacked'], 'the wait is a typed decision, once per send');
  const receipts = ev('receipt');
  assert.equal(receipts.length, 1, 'the ack is journaled once');
  assert.equal(receipts[0].reason, 'acked');
  assert.ok(Date.parse(receipts[0].ts) >= Date.parse(waits[0].ts), 'the receipt follows the wait');
  assert.ok(ev('deliver').every((e) => e.path === 'bus'));
  assert.deepEqual(r.violations, []);
});
test('rule 4, CONTROL — the same run on a port that cannot tell (no receipts): the hidden order is judged by the clock and the member is replaced, the pre-#774 failure', async () => {
  const { ev } = await go(load('order-unacked', (raw) => { raw.run = 'order-unacked-control'; (raw.orders as Record<string, unknown>).receipt = false; (raw.orders as Record<string, unknown>).lotHides = { T2: 3 }; }));
  assert.ok(ev('replace', (e) => e.role === 'implementer').length >= 1);
  assert.equal(ev('receipt').length, 0);
});
test('rule 4 — a member that does not ack for a long time: ONE escalation event past the bound, still no replacement', async () => {
  const { r, ev } = await go(load('order-unacked', (raw) => { raw.run = 'order-unacked-long'; (raw.orders as Record<string, unknown>).lotHides = { T2: 6 }; }));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  const esc = ev('delivery-wait', (e) => e.reason === 'order-unacked-escalated');
  assert.equal(esc.length, 1);
  const first = ev('delivery-wait', (e) => e.reason === 'order-unacked')[0];
  assert.ok(Date.parse(esc[0].ts) - Date.parse(first.ts) >= UNACKED_ESCALATE_MS - 6 * 60_000, 'raised only after the bound');
  assert.equal(ev('replace').length, 0);
  assert.equal(ev('wake-outcome').length, 0);
});
test('rule 4 — after the ACK, « ended without the owed action » counts again: the member read the order, acked it and did nothing → ONE explicit re-order, then the usual ladder', async () => {
  const { ev } = await go(load('order-unacked', (raw) => { raw.run = 'order-acked-ignored'; (raw.orders as Record<string, unknown>).lotHides = {}; (raw.agents as Record<string, Record<string, unknown>>).T2.ignores = 2; }));
  const receipt = ev('receipt')[0];
  const ended = ev('wake-outcome', (e) => e.outcome === 'ended-without-action')[0];
  assert.ok(receipt && ended, 'a receipt, then an outcome');
  assert.ok(Date.parse(ended.ts) >= Date.parse(receipt.ts), 'counted only after the ack');
  assert.ok(ev('reorder').length >= 1, 'the explicit re-order follows');
  assert.equal(ev('replace').length, 0);
});

// ── rule 5 — the live fleet: the bus only, the prompt path behind a switch (default OFF) ────────────────────────
function live(host: (b: Record<string, unknown>) => Promise<Record<string, unknown>>, promptOrders?: boolean) {
  const sent: string[][] = [], hostCalls: Array<Record<string, unknown>> = [];
  let seq = 40;
  return { sent, hostCalls, make: () => createLiveFleet({ run: 'r', caller: 'c', key: 'k', ...(promptOrders === undefined ? {} : { promptOrders }), cli: async (a) => { sent.push(a); return { code: 0, stdout: a[1] === 'send' ? `${++seq}\n` : '{}', stderr: '' }; }, host: async (b) => { hostCalls.push(b); return host(b); }, readState: () => ({ tickets: { T: { implementer: 'w1' } } }) as never }) };
}
test('rule 5 — by default every order is a BUS message: the host\'s `order` op is never asked, the delivery carries the message sequence', async () => {
  const h = live(async (b) => (b.op === 'order' ? { ok: true, delivered: { w1: 'sent' } } : { ok: true, op: 'live', live: ['w1'], idle: { w1: 1000 } }));
  const f = await h.make();
  assert.deepEqual(await f.wake('w1', 'CONNECT T1 abc'), { path: 'bus', ok: true, seq: 41 });
  assert.deepEqual(await f.wake('w1', 'SYNC T1'), { path: 'bus', ok: true, seq: 42 });
  assert.deepEqual(h.sent, [['bus', 'send', '--type', 'status', '--to', 'w1', '--', 'CONNECT T1 abc'], ['bus', 'send', '--type', 'status', '--to', 'w1', '--', 'SYNC T1']]);
  assert.equal(h.hostCalls.filter((c) => c.op === 'order').length, 0, 'the prompt path is off');
});
test('rule 5 — the switch ON restores #747\'s prompt path (op `order` first, the bus as the fallback)', async () => {
  const h = live(async (b) => (b.op === 'order' ? { ok: true, delivered: { w1: 'sent' } } : { ok: true, live: ['w1'] }), true);
  assert.deepEqual(await (await h.make()).wake('w1', 'CONNECT'), { path: 'prompt', ok: true });
  assert.equal(h.hostCalls.filter((c) => c.op === 'order').length, 1);
});
test('rule 4 — the live fleet asks the host for the receipt of the LAST order it sent: unknown host → null, not acked → false, acked → true; an order newer than the answer is not acked yet', async () => {
  let acked = false;
  const h = live(async (b) => ({ ok: true, op: 'live', live: ['w1'], ...(b.seqs && (b.seqs as Record<string, number>).w1 === 41 ? { acked: { w1: acked } } : {}) }));
  const f = await h.make();
  assert.equal(f.acked!('w1', 41), null, 'no answer from the host yet: unknown (the pre-#774 window applies)');
  await f.wake('w1', 'CONNECT');
  await f.refresh();
  assert.equal(h.hostCalls.at(-1)!.seqs && (h.hostCalls.at(-1)!.seqs as Record<string, number>).w1, 41, 'the refresh names the order it wants the receipt of');
  assert.equal(f.acked!('w1', 41), false);
  acked = true;
  await f.refresh();
  assert.equal(f.acked!('w1', 41), true);
  await f.wake('w1', 'SYNC');
  assert.equal(f.acked!('w1', 42), false, 'a newer order is not acked by the older one\'s ack');
  const blind = await live(async () => ({ ok: true, op: 'live', live: ['w1'] })).make();
  assert.equal(blind.acked!('w1', 1), null, 'a host that never reports receipts: unknown');
  const none = await live(async () => ({ ok: true, op: 'live', live: [] })).make();
  assert.equal(none.acked!('w1', 1), null, 'a member that is not live: unknown');
});

// ── the host `live` op reads the receipt from the bus ────────────────────────────────────────────────────────────
test('host op `live` — `acked` is the host\'s reading of the member\'s cursor, only for the asked sequences of live members of the run', async () => {
  const home = tmp();
  updateState(stateFile(home, 'run1'), () => applyTicketPatch(newState('run1', { target: 'main', repo: null, now: '2026-01-01T00:00:00.000Z' }), 'T1', { implementer: 'ws-impl' }, '2026-01-01T00:00:00.000Z'));
  const asked: Array<[string, number]> = [];
  const deps = { home, now: () => '2026-01-01T00:00:00.000Z', isWorkspace: () => true, isLive: () => true, vouches: (id: string, key?: string) => id === 'run1' && key === 'k', ackedSeq: (id: string, seq: number) => { asked.push([id, seq]); return seq === 7 ? true : seq === 9 ? false : null; }, repoPath: () => undefined, spawn: async () => ({ ok: false }), post: () => undefined } as unknown as AcceptanceHostDeps;
  const ask = (seqs: unknown) => dispatchFanoutAcceptance({ op: 'live', run: 'run1', from: 'run1', key: 'k', ids: ['ws-impl'], seqs }, deps);
  assert.deepEqual(await ask({ 'ws-impl': 7 }), { ok: true, op: 'live', live: ['ws-impl'], acked: { 'ws-impl': true } });
  assert.deepEqual(await ask({ 'ws-impl': 9 }), { ok: true, op: 'live', live: ['ws-impl'], acked: { 'ws-impl': false } });
  assert.deepEqual(await ask({ 'ws-impl': 3 }), { ok: true, op: 'live', live: ['ws-impl'] }, 'unknown message: nothing said');
  assert.deepEqual(await ask({ 'ws-stranger': 7, 'ws-impl': 'x' }), { ok: true, op: 'live', live: ['ws-impl'] }, 'a stranger or a bad sequence is not asked');
  assert.ok(asked.every(([id]) => id === 'ws-impl'));
  const bare = await dispatchFanoutAcceptance({ op: 'live', run: 'run1', from: 'run1', key: 'k', ids: ['ws-impl'], seqs: { 'ws-impl': 7 } }, { ...deps, ackedSeq: undefined } as AcceptanceHostDeps);
  assert.deepEqual(bare, { ok: true, op: 'live', live: ['ws-impl'] }, 'a host that does not wire it says nothing');
});

// ── the audit counts the rule ────────────────────────────────────────────────────────────────────────────────────
test('fanout audit counts the receipts and the waits for an ack, and the escalations', async () => {
  const sum = async (sc: Scenario) => { const { read } = await go(sc); return summarize({ run: sc.run!, file: '-', events: read.events, bad: read.bad, tickets: [{ id: 'T1', title: null, status: 'merged' }, { id: 'T2', title: null, status: 'merged' }] }); };
  const a = await sum(load('order-unacked'));
  assert.deepEqual(a.receipts, { total: 1, unackedWaits: 1, escalated: 0 });
  const long = (raw: Record<string, unknown>) => { raw.run = 'order-unacked-long-audit'; (raw.orders as Record<string, unknown>).lotHides = { T2: 6 }; };
  const b = await sum(load('order-unacked', long));
  assert.deepEqual(b.receipts, { total: 1, unackedWaits: 2, escalated: 1 }, '#782: past its deadline an unacked order is asked (a ladder ask, itself a bus send waiting for an ack)');
  assert.equal(b.ladder.total, 1);
});

// ── the SYNC / FIX order step reads the receipt too ──────────────────────────────────────────────────────────────
test('rule 4 — a SYNC order hidden behind an unacked lot: the loop waits for the ack, counts no outcome, replaces no one; the member syncs when it reads it', async () => {
  const sc = load('merge-conflict-sync', (raw) => { raw.run = 'sync-unacked'; raw.orders = { path: 'bus', lagMs: 240_000, receipt: true, lotHides: { T2: 1 } }; });
  const { r, ev, world } = await go(sc);
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.ok(world('message-hidden').length >= 1, 'the SYNC order WAS hidden (positive control)');
  assert.equal(world('sync-done').length, 1);
  assert.equal(ev('replace', (e) => e.role === 'implementer').length, 0);
  const receipt = ev('receipt')[0];
  assert.ok(receipt, 'the ack was read');
  assert.ok(ev('wake-outcome').every((e) => Date.parse(e.ts) >= Date.parse(receipt.ts) && e.outcome === 'running'), 'no outcome is counted before the ack, and none against the member after it');
  assert.ok(ev('delivery-wait', (e) => e.reason === 'order-unacked').length >= 1);
});

// ── the wiring pins (the flag, the live runner) ──────────────────────────────────────────────────────────────────
test('rule 5 — `fanout run --prompt-orders` is the only way to turn the prompt path on: the flag → LoopOptions → the live fleet', () => {
  const read = (rel: string): string => fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', rel), 'utf8');
  assert.match(read('cli/fanout-run.ts'), /\['--start-check', '--no-tree-check', '--criteria-tests', '--prompt-orders'\]/);
  assert.match(read('cli/fanout-run.ts'), /p\.bools\.has\('--prompt-orders'\) \? \{ promptOrders: true \} : \{\}/);
  assert.match(read('cli/fanout-run.ts'), /--prompt-orders \(#774, off by default\)/);
  assert.match(read('cli/fanout-run-live.ts'), /promptOrders: i\.options\.promptOrders === true/);
  assert.match(read('main/fanout-acceptance-wiring.ts'), /ackedSeq: \(id, seq\) => \{ const db = getBus\(\); return db \? ackedThrough\(db, id, seq\) : null; \}/);
});
