// #856 — run d1db4bda, ticket 456 (PR #852): approved 13:54, CONFLICTING since sibling 459 merged at 13:42, and 15+ min of `skip no-approval … CI / the forge` with NO order: GitHub starts no CI on a conflicting PR, the approval stayed held on its
// criteria CI proof (`criteria-ci no-run`), the ci-missing re-delivery skips CONFLICTING (« the SYNC order's ») and the SYNC order (#744) fires only for an UPSTREAM that merged at another head. Nobody owned the conflict.
// The rules below each have a mutant (scripts/fanout-conflicting-mutants.mjs): R1 an open PR read CONFLICTING twice ⇒ ONE SYNC order, journal `order` reason `conflicting`, once per conflicting head; R2 UNKNOWN is not a reading and a MERGEABLE read clears the count;
// R3 approved-and-held or not approved at all, same order; R4 the ladder reads a conflicting PR as the implementer's state; R5 `fanout audit` counts it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { readLoopState, updateLoopState } from './fanout-loop-side.ts';
import { nextConflictReading, turnClassify } from './fanout-loop.ts';
import { renderSummary, summarize } from './fanout-audit.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const load = (name: string, edit?: (raw: any) => void): Scenario => { const raw = JSON.parse(fs.readFileSync(path.join(here, 'fanout-loop-scenarios', `${name}.json`), 'utf8')); edit?.(raw); return parseScenario(raw); };
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-conflicting-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const MIN = 60_000;
const OPTS = { stallMs: 60 * MIN, maxPasses: 1500, criteriaTests: true };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const go = async (sc: Scenario, options: Record<string, unknown> = {}) => { const home = tmp(); const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, ...options } }); return { r, home, ev: journal(home, sc.run), world: r.world.events }; };
const conflicting = (ev: LoopEvent[], ticket = 'T2'): LoopEvent[] => ev.filter((e) => e.kind === 'order' && e.order === 'sync' && e.reason === 'conflicting' && e.ticket === ticket);
const audit = (run: string, events: LoopEvent[]) => summarize({ run, file: 'events.jsonl', events, bad: 0, tickets: [] });
const at = (e: LoopEvent): number => Date.parse(e.ts);

test('R1+R3 replay (ticket 456): the sibling merges first, the PR of T2 turns CONFLICTING while its approval is held on the CI proof — ONE SYNC order after the second reading, T2 syncs, is re-reviewed and merges', async () => {
  const { r, home, ev, world } = await go(load('conflicting-sibling'));
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  assert.deepEqual(r.violations, []);
  const orders = conflicting(ev);
  assert.equal(orders.length, 1, 'ONE order for the conflicting head, nothing sent twice');
  assert.equal(orders[0].actor, 'ws-impl-T2');
  const prOpen = ev.find((e) => e.kind === 'pr-open' && e.ticket === 'T2')!;
  assert.ok(ev.some((e) => e.kind === 'skip' && e.reason === 'no-approval' && e.ticket === 'T2' && at(e) < at(orders[0])), 'the live shape: T2 has no recorded approval to deliver on (its CI never ran) when the order goes out');
  const lag = (at(orders[0]) - at(prOpen)) / MIN;
  assert.ok(lag > 0 && lag <= 5, `the order goes out on the second reading, minutes after the PR opens — not when the hold finally settles (${lag} min)`);
  assert.equal(world.filter((e) => e.ev === 'sync-done' && e.ticket === 'T2').length, 1, 'T2 merged the target in');
  assert.equal(ev.filter((e) => e.kind === 'ci-missing' && e.ticket === 'T2').length, 0, 'never a re-delivery of a CONFLICTING head');
  assert.equal(readLoopState(home, 'conflicting-sibling')!.loop.conflicting?.T2, undefined, 'the readings are cleared once the PR reads MERGEABLE');
});

test('R1 a head that conflicts AGAIN (a second sibling merges after the sync) gets ITS OWN order: one per conflicting head, each after its own two readings', async () => {
  const { r, ev, world } = await go(load('conflicting-sibling-twice'));
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2', 'T3']);
  assert.deepEqual(r.violations, []);
  const orders = conflicting(ev);
  assert.equal(orders.length, 2, 'two conflicting heads, two orders — never one per pass');
  assert.notEqual(orders[0].head, orders[1].head);
  assert.deepEqual(orders.map((o) => o.n), [1, 1], 'each head starts its count again');
  const t3 = ev.find((e) => e.kind === 'merge' && e.ticket === 'T3')!;
  assert.ok(at(orders[1]) - at(t3) >= 2 * MIN, `the second head is ordered after TWO readings of it (merge of T3 at ${t3.ts}, order at ${orders[1].ts})`);
  assert.equal(world.filter((e) => e.ev === 'sync-done' && e.ticket === 'T2').length, 2);
});

test('R1 the readings: one per pass on a head, capped at two; ANOTHER head starts again at one', () => {
  const A = 'a'.repeat(40), B = 'b'.repeat(40);
  assert.equal(nextConflictReading(undefined, A), 1);
  assert.equal(nextConflictReading({ head: A, n: 1 }, A), 2);
  assert.equal(nextConflictReading({ head: A, n: 2 }, A), 2);
  assert.equal(nextConflictReading({ head: A, n: 2 }, B), 1, 'a new head is a new conflict: its own two readings');
});

test('R3 a ticket with NO approval at all (its review is slow) gets the same order — whatever its approval, a CONFLICTING PR is the implementer\'s', async () => {
  const sc = load('conflicting-sibling', (raw) => { raw.agents.T2.reviewer = [{ do: 'approve', afterMs: 40 * MIN }]; });
  const { r, ev } = await go(sc, { criteriaTests: false });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.equal(conflicting(ev).length, 1);
});

test('R2 UNKNOWN is not a reading: a PR GitHub never finishes computing gets no order from the rule', async () => {
  const sc = load('conflicting-sibling', (raw) => { raw.faults.mergeableUnknown = ['T2']; });
  const { ev } = await go(sc, { stallMs: 45 * MIN });
  assert.equal(conflicting(ev).length, 0);
});

test('R4 the ladder: a PR read CONFLICTING twice is the IMPLEMENTER\'s state (`order`), not CI\'s (`ci`) — whatever the order\'s own bookkeeping says', async () => {
  const { home, r } = await go(load('conflicting-sibling'));
  const run = 'conflicting-sibling';
  const s0 = readLoopState(home, run)!;
  const head = s0.tickets.T2.head!;
  const seed = (n: number | null): ReturnType<typeof readLoopState> & object => {
    updateLoopState(home, run, (cur) => { const { T2: _o, ...orders } = cur!.loop.orders; const conf = n === null ? {} : { T2: { head, n } }; return { ...cur!, loop: { ...cur!.loop, orders, conflicting: conf } }; });
    return readLoopState(home, run)!;
  };
  assert.equal(turnClassify(seed(2), 'T2', () => true).state, 'order');
  assert.match(turnClassify(seed(2), 'T2', () => true).turn, /conflicting: merge the target in/);
  assert.equal(turnClassify(seed(1), 'T2', () => true).state, 'ci', 'one reading is not yet a state');
  assert.equal(turnClassify(seed(null), 'T2', () => true).state, 'ci');
  updateLoopState(home, run, (cur) => ({ ...cur!, loop: { ...cur!.loop, conflicting: { T2: { head: 'c'.repeat(40), n: 2 } } } }));
  assert.equal(turnClassify(readLoopState(home, run)!, 'T2', () => true).state, 'ci', 'a reading of ANOTHER head is not this head\'s');
  void r;
});

test('R5 `fanout audit` counts the conflicting-sync orders and says so', async () => {
  const { ev } = await go(load('conflicting-sibling'));
  const s = audit('conflicting-sibling', ev);
  assert.equal(s.orders.conflicting, 1);
  assert.match(renderSummary(s).join("\n"), /conflicting\s+1 SYNC order\(s\) sent for a PR the forge read CONFLICTING/);
  const none = await go(load('merge-conflict-sync'), { criteriaTests: false });
  assert.equal(audit('merge-conflict-sync', none.ev).orders.conflicting, undefined, 'a delivery\'s merge-conflict order is not the loop\'s own reading');
});
