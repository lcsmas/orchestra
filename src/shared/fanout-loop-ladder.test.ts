// #771 — every non-terminal ticket state has a named actor and a deadline, checked each pass, one ladder (ask → replace → park). (A) the machine is enumerated: a state without an actor or a deadline cannot merge; (B) the pure rules;
// (C) the clock on a seeded state with a stub harness — one arm per rule (deadline, sign of life, ladder, loop / delegated actors, config, pause); (D) the dummy fleet end to end (scenarios ladder-*, watch-silent-turn) and the audit counts.
// Mutants: scripts/fanout-ladder-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { DEFAULT_OPTIONS, newCtx, stepMail, type LoopDeps, type LoopOptions } from './fanout-loop.ts';
import { readLoopState, updateLoopState, withLoop } from './fanout-loop-side.ts';
import { STATE_RULES, STATUS_TURN_STATES, TURN_STATES, deadlineMsOf, holdClocks, nextRung, noteLife, parseDeadlines, stepLadder, type LadderHarness, type TurnState } from './fanout-loop-ladder.ts';
import type { FleetPort } from './fanout-loop-ports.ts';
import { wrapFleet } from './fanout-loop-deliver.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { TICKET_STATUSES, applyTicketPatch, newState, setPlan } from './fanout-state.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(here, 'fanout-loop-scenarios', `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-ladder-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const acts = (ev: LoopEvent[]): string[] => ev.filter((e) => e.kind === 'ladder').map((e) => String(e.act));

// ── A. the machine ────────────────────────────────────────────────────────────────────────────────────────────────
test('A1 every state of the machine has a named actor, a deadline and a way to climb the ladder — a state added without them is a red test (and does not compile)', () => {
  assert.deepEqual(Object.keys(STATE_RULES).sort(), [...TURN_STATES].sort(), 'the table is exhaustive over the machine');
  for (const st of TURN_STATES) {
    const r = STATE_RULES[st];
    assert.ok(r.actor, `${st}: no actor`);
    assert.ok(r.weight > 0 && Number.isFinite(r.weight), `${st}: no deadline (weight ${r.weight})`);
    assert.ok(['agent', 'loop', 'delegate', 'ci'].includes(r.rungs), `${st}: no ladder`);
    assert.ok(r.owes.length > 10, `${st}: the ask must say what the actor owes`);
    assert.ok(deadlineMsOf(st, {}) > 0, `${st}: the default deadline is positive`);
    assert.equal(r.rungs === 'agent', r.actor === 'implementer' || r.actor === 'reviewer', `${st}: only an agent is asked / replaced`);
  }
});

test('A2 `turnClassify` can answer exactly the states of the table — read from its source, not from a list that could drift', () => {
  const sf = ts.createSourceFile('l.ts', fs.readFileSync(path.join(here, 'fanout-loop.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
  const used = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === 'turnClassify') {
      const lits = (e: ts.Expression): void => { if (ts.isStringLiteral(e)) used.add(e.text); else if (ts.isConditionalExpression(e)) { lits(e.whenTrue); lits(e.whenFalse); } else assert.fail(`a state that is not a literal: ${e.getText(sf)}`); };
      const inner = (m: ts.Node): void => { if (ts.isCallExpression(m) && ts.isIdentifier(m.expression) && m.expression.text === 'at' && m.arguments[0]) lits(m.arguments[0]); ts.forEachChild(m, inner); };
      inner(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  assert.deepEqual([...used].sort(), [...TURN_STATES].sort());
});

test('A3 every non-terminal TICKET STATUS maps to states of the machine, and every state belongs to one status', () => {
  const open = TICKET_STATUSES.filter((s) => !['merged', 'dropped', 'parked'].includes(s));
  assert.deepEqual(Object.keys(STATUS_TURN_STATES).sort(), [...open].sort());
  const covered = new Set(Object.values(STATUS_TURN_STATES).flat());
  for (const st of TURN_STATES) assert.ok(covered.has(st), `${st} is in no status`);
  for (const st of covered) assert.ok((TURN_STATES as readonly string[]).includes(st));
});

// ── B. the pure rules ─────────────────────────────────────────────────────────────────────────────────────────────
test('B1 deadlines: the base × the state\'s weight; one state overridden in minutes; the heavy steps wait longer', () => {
  assert.equal(deadlineMsOf('corrections', {}), 20 * 60_000);
  assert.equal(deadlineMsOf('implementing', {}), 30 * 60_000);
  assert.equal(deadlineMsOf('ci', {}), 60 * 60_000);
  assert.equal(deadlineMsOf('review', { watchMs: 10 * 60_000 }), 10 * 60_000);
  assert.equal(deadlineMsOf('ci', { watchMs: 10 * 60_000, deadlinesMin: { ci: 90 } }), 90 * 60_000);
  assert.ok(deadlineMsOf('ci', {}) > deadlineMsOf('review', {}) && deadlineMsOf('connect', {}) > deadlineMsOf('review', {}));
  assert.deepEqual(parseDeadlines('ci=90, connect=45'), { ci: 90, connect: 45 });
  assert.throws(() => parseDeadlines('nope=3'), /--deadline wants/);
  assert.throws(() => parseDeadlines('ci=0'), /--deadline wants/);
});

test('B2 the next rung: ask → replace → park for an agent; straight to the park for the loop / CI; never for a delegated wait; nothing before the deadline', () => {
  const base = { quietMs: 60_000, deadlineMs: 60_000, canReplace: true, replacementsLeft: true };
  assert.deepEqual([0, 1, 2, 3].map((rung) => nextRung({ ...base, rungs: 'agent', rung })), ['ask', 'replace', 'park', 'park']);
  assert.equal(nextRung({ ...base, rungs: 'agent', rung: 0, quietMs: 59_999 }), null);
  assert.equal(nextRung({ ...base, rungs: 'loop', rung: 0 }), 'park');
  assert.equal(nextRung({ ...base, rungs: 'delegate', rung: 0, quietMs: 10 ** 12 }), null);
  assert.equal(nextRung({ ...base, rungs: 'agent', rung: 1, canReplace: false }), 'park', 'no way to replace: the park');
  assert.equal(nextRung({ ...base, rungs: 'agent', rung: 1, replacementsLeft: false }), 'park', 'replaced enough: the park');
});

test('B3 (#823) the rungs of a CI: re-deliver while there are tries, then say it to a person once — NEVER the park, however long it is silent', () => {
  const base = { rungs: 'ci' as const, rung: 0, deadlineMs: 60_000, canReplace: false, replacementsLeft: false };
  const at = (quietMs: number, tries: number, escalated: boolean, canRedeliver = true) => nextRung({ ...base, quietMs, ci: { tries, canRedeliver, escalated } });
  assert.equal(at(59_999, 0, false), null, 'before the deadline: nothing');
  assert.equal(at(60_000, 0, false), 'redeliver');
  assert.equal(at(60_000, 1, true), 'redeliver', 'the second try');
  assert.equal(at(60_000, 2, true), null, 'tries spent + a person told: nothing more');
  assert.equal(at(60_000, 2, false), 'escalate', 'tries spent and nobody told yet');
  assert.equal(at(60_000, 0, false, false), 'escalate', 'a forge that cannot re-deliver: the person');
  for (const q of [10 ** 6, 10 ** 9, 10 ** 12]) for (const tries of [0, 1, 2, 9]) for (const esc of [false, true]) assert.notEqual(at(q, tries, esc), 'park', 'never');
  assert.equal(nextRung({ ...base, quietMs: 10 ** 12 }), 'escalate', 'no counters given: still not a park');
});

// ── C. the clock ──────────────────────────────────────────────────────────────────────────────────────────────────
const T0 = '2026-12-02T10:00:00.000Z';
const A = 'a'.repeat(40);
interface Rig { home: string; run: string; calls: { wakes: Array<[string, string]>; released: string[]; replacedReviewer: string[] }; pass(advanceMin?: number): Promise<void>; setState(s: TurnState): void; idle: { ms: number | null }; ev(): LoopEvent[]; st(): ReturnType<typeof readLoopState> & object; ctx(): ReturnType<typeof newCtx>; clock: { t: number } }
function rig(opts: Partial<LoopOptions> = {}, fleet: Partial<FleetPort> = {}, wrap = false, forge: unknown = {}, pr?: number): Rig {
  const home = tmp(), run = 'r1';
  updateLoopState(home, run, () => {
    let s = newState(run, { now: T0, switches: { seatRecords: 'on' } as never });
    s = setPlan(s, ['T1'], 'declare', T0);
    s = applyTicketPatch(s, 'T1', { dependsOn: [], status: 'started', branch: 't1', head: A, implementer: 'impl1', ...(pr ? { pr } : {}) }, T0);
    return s;
  });
  const clock = { t: Date.parse(T0) };
  const calls: Rig['calls'] = { wakes: [], released: [], replacedReviewer: [] };
  const idle = { ms: 3_600_000 as number | null };
  const fl0 = { live: () => true, idleFor: () => idle.ms, async wake(ws: string, text: string) { calls.wakes.push([ws, text]); }, async replaceReviewer(t: string) { calls.replacedReviewer.push(t); }, ...fleet } as unknown as FleetPort;
  const fl = wrap ? wrapFleet(fl0, { home, run, now: () => new Date(clock.t).toISOString(), pass: () => 0, state: () => readLoopState(home, run) }) : fl0; // `wrap`: the loop's own delivery memo, so a bus order's receipt is read
  const deps: LoopDeps = { home, run, caller: 'x', fleet: fl, forge: forge as never, git: {} as never, now: () => new Date(clock.t).toISOString(), sleep: async () => {}, log: () => {}, options: { ...DEFAULT_OPTIONS, ...opts } };
  let state: TurnState = 'implementing';
  const h: LadderHarness = { classify: () => ({ state, turn: `the implementer impl1 (${state})` }), release: async (_c, id) => { calls.released.push(id); } };
  let n = 0;
  return {
    home, run, calls, idle, clock,
    async pass(advanceMin = 1) { clock.t += advanceMin * 60_000; await stepLadder(newCtx(deps, ++n, new Map()), h); },
    setState(s) { state = s; },
    ev: () => journal(home, run),
    st: () => readLoopState(home, run)!,
    ctx: () => newCtx(deps, ++n, new Map()),
  };
}
const passes = async (r: Rig, minutes: number): Promise<void> => { for (let i = 0; i < minutes; i++) await r.pass(1); };

test('C1 the deadline: a state\'s actor that has shown nothing for the state\'s deadline is asked — not before, and ONCE', async () => {
  const r = rig(); // `implementing` = weight 1.5 → 30 min
  await passes(r, 29);
  assert.equal(r.calls.wakes.length, 0, 'before the deadline: nothing');
  await passes(r, 2);
  assert.equal(r.calls.wakes.length, 1, 'at the deadline: the ask');
  assert.match(r.calls.wakes[0][1], /^WHERE ARE YOU — the loop has seen nothing from you on T1 for 3\d min\. The state is « implementing »/);
  assert.match(r.calls.wakes[0][1], /push its code and nominate the head/);
  await passes(r, 10);
  assert.equal(r.calls.wakes.length, 1, 'one rung per deadline, not one per pass');
  assert.deepEqual(acts(r.ev()), ['ask'], 'the next rung is a whole deadline of silence away');
  const l = r.ev().filter((e) => e.kind === 'ladder');
  assert.deepEqual([l[0].act, l[0].role, l[0].state, l[0].actor, l[0].reason, l[0].deadlineMin, l[0].rung], ['ask', 'implementer', 'implementing', 'impl1', 'silence', 30, 1]);
});

test('C2 the whole ladder, for every state with an agent actor: ask → replace → park, one rung per deadline of silence, each a typed event; the park names the state, the actor and its last statement', async () => {
  for (const state of TURN_STATES.filter((x) => STATE_RULES[x].rungs === 'agent')) {
    const r = rig();
    r.setState(state);
    updateLoopState(r.home, r.run, (cur) => withLoop(cur!, { ...cur!.loop, said: { T1: { at: T0, head: A, body: 'pushed, waiting for CI' } } }));
    const asked = STATE_RULES[state].actor === 'reviewer';
    if (asked) updateLoopState(r.home, r.run, (cur) => ({ ...cur!, tickets: { ...cur!.tickets, T1: { ...cur!.tickets.T1, review: { reviewer: { id: 'rev1', name: 'r', at: T0 }, head: A, base: null, briefs: [] } as never } } }));
    await passes(r, 4 * deadlineMsOf(state, {}) / 60_000);
    const ev = r.ev();
    assert.deepEqual(acts(ev), ['ask', 'replace', 'park'], state);
    assert.deepEqual(ev.filter((e) => e.kind === 'ladder').map((e) => e.rung), [1, 2, 3], state);
    const park = ev.find((e) => e.kind === 'park')!;
    assert.deepEqual([park.reason, park.cause, park.state], ['deadline', 'situation', state]);
    const t = r.st().tickets.T1;
    assert.equal(t.status, 'parked');
    assert.match(t.parked!.reason, new RegExp(`silent \\d+ min in state « ${state} »`), 'the state');
    assert.match(t.parked!.reason, new RegExp(`${STATE_RULES[state].actor}${asked ? ' rev1' : ' impl1'} owes it`), 'the actor');
    if (!asked) assert.match(t.parked!.reason, /last statement: implementer said « pushed, waiting for CI »/, 'its last statement');
    assert.equal(ev.filter((e) => e.kind === 'replace' && e.reason === 'deadline').length, 1, `${state}: the replacement is journaled as one`);
    assert.deepEqual(asked ? r.calls.replacedReviewer : r.calls.released, ['T1'], `${state}: the right actor was replaced`);
  }
});

test('C3 any sign of life extends the deadline: a running / queued turn, a test process, a bus message, an Admission hold — only FULL silence fires', async () => {
  const run = rig();
  run.idle.ms = null; // a turn is running (or queued)
  await passes(run, 300);
  assert.equal(run.calls.wakes.length, 0, 'a running turn is never asked where it is');
  run.idle.ms = 3_600_000; // …and the moment it falls silent the deadline runs from there, not from the state change 5 h ago
  await passes(run, 29);
  assert.equal(run.calls.wakes.length, 0);
  await passes(run, 3);
  assert.equal(run.calls.wakes.length, 1);

  const proc = rig({}, { workingBy: () => 'process' }); // a background test run: the session reads idle, the host sees work
  await passes(proc, 300);
  assert.equal(proc.calls.wakes.length, 0, 'a live test process is a sign of life');

  const msg = rig(); // a bus message from its agent at minute 25 and again at 50: the clock restarts at each
  await passes(msg, 25);
  noteLife(msg.ctx(), 'T1', 'mail:1');
  await passes(msg, 29);
  noteLife(msg.ctx(), 'T1', 'mail:2');
  await passes(msg, 29);
  assert.equal(msg.calls.wakes.length, 0, 'silent 29 min since its last message');
  await passes(msg, 3);
  assert.equal(msg.calls.wakes.length, 1);
  noteLife(msg.ctx(), 'T1', 'mail:2'); // the same sign twice is one sign
  assert.equal(msg.st().loop.life!.T1.key, 'mail:2');

  const held = rig(); // an Admission hold: the actor cannot be at work, and is not at fault
  updateLoopState(held.home, held.run, (cur) => withLoop(cur!, { ...cur!.loop, held: { T1: { since: T0 } as never } }));
  await passes(held, 300);
  assert.equal(held.calls.wakes.length, 0);
});

test('C10 the loop reads an agent\'s mail as a sign of life: a status from the ticket\'s implementer restarts its deadline (`stepMail` → `noteLife`)', async () => {
  const r = rig({}, { async mail() { return [{ seq: 7, kind: 'status', sender: 'impl1', ticket: 'T1', body: 'still on it' }]; }, async ack() {} });
  await stepMail(r.ctx());
  assert.equal(r.st().loop.life!.T1.key, 'mail:7');
  assert.equal(r.st().loop.life!.T1.at, new Date(r.clock.t).toISOString());
});

test('C11 #782 a member\'s ack of an order is a sign of life: the deadline runs from the ack; no ack, no life — an order unacked past the deadline is asked (rung 1)', async () => {
  const orderRig = async (acked: { v: boolean }) => {
    const r = rig({}, { async wake(ws: string, text: string) { r.calls.wakes.push([ws, text]); return { path: 'bus', ok: true, seq: 5 } as never; }, acked: (_ws: string, seq: number) => (seq === 5 ? acked.v : null) }, true);
    r.setState('order'); // the SYNC / FIX order: 20 min
    await r.pass(1); // the ladder sees the state
    await (r.ctx().deps.fleet.wake('impl1', 'SYNC the loop orders a sync')); // the loop's order, by the bus, at minute 1
    return r;
  };
  const asks = (r: Rig): number => r.calls.wakes.filter(([, t]) => t.startsWith('WHERE ARE YOU')).length;
  const none = await orderRig({ v: false }); // never acked: the order is no sign of life
  await passes(none, 19);
  assert.equal(asks(none), 0, 'before the deadline: nothing');
  await passes(none, 3);
  assert.equal(asks(none), 1, 'no ack past the deadline: rung 1 fires');
  assert.deepEqual(acts(none.ev()), ['ask']);

  const ack = { v: false };
  const acked = await orderRig(ack); // acked at minute 15: the clock restarts there
  await passes(acked, 14);
  ack.v = true;
  await passes(acked, 19); // minute 34: 19 min since the ack
  assert.equal(asks(acked), 0, 'the ack restarted the deadline');
  assert.equal(acked.st().loop.life!.T1.key, 'ack:impl1:5');
  assert.equal(acked.ev().filter((e) => e.kind === 'receipt').length, 1, 'the receipt is journaled once');
  await passes(acked, 3);
  assert.equal(asks(acked), 1, 'silent a whole deadline since its ack: asked');
});

test('C4 a state change starts the ladder again: a rung climbed in one state is not carried into the next', async () => {
  const r = rig();
  await passes(r, 32); // asked (rung 1)
  assert.equal(r.calls.wakes.length, 1);
  updateLoopState(r.home, r.run, (cur) => applyTicketPatch(cur!, 'T1', { head: 'b'.repeat(40) }, T0)); // a new head: the implementer moved
  await passes(r, 1);
  assert.equal(r.st().loop.ladder!.T1.rung, 0, 'a new state, a new ladder');
  await passes(r, 29);
  assert.equal(r.calls.wakes.length, 1, 'no second ask yet: the clock restarted at the change');
  await passes(r, 3);
  assert.equal(r.calls.wakes.length, 2);
  assert.deepEqual(acts(r.ev()), ['ask', 'ask']);
});

test('C5 the loop\'s own states go straight to the park (an ask has nobody to go to); a CI NEVER does (#823)', async () => {
  const lp = rig();
  lp.setState('review-spawn');
  await passes(lp, 32);
  assert.deepEqual(acts(lp.ev()), ['park']);
  assert.deepEqual(lp.ev().filter((e) => e.kind === 'ladder').map((e) => e.role), ['loop']);
});

const pending = (jobId: string) => [{ name: 'build', status: 'pending', jobId }];
function ciForge(checks: () => unknown, redeliveries: number[] = []) {
  return { checks: async () => checks(), redeliver: async () => { redeliveries.push(1); return { via: 'reopen' as const }; } };
}
test('C5b (#823) a CI with no job started or finished for its deadline (60 min) is re-delivered and a person is told ONCE; the ticket is never parked, however long it lasts', async () => {
  const re: number[] = [];
  const r = rig({}, {}, false, ciForge(() => pending('j1'), re), 7);
  r.setState('ci');
  await passes(r, 59);
  assert.deepEqual(acts(r.ev()), [], 'a running / queued CI is not silent before its deadline');
  assert.equal(r.calls.wakes.length, 0, 'nobody is woken: a CI is not an agent');
  await passes(r, 3);
  assert.deepEqual(acts(r.ev()), ['redeliver', 'escalate'], 'the first deadline: re-delivered, one person told');
  assert.equal(re.length, 1);
  await passes(r, 62);
  assert.equal(re.length, 2, 'the second deadline: the second re-delivery (#775\'s bound)');
  await passes(r, 600);
  assert.equal(re.length, 2, 'then no more');
  assert.deepEqual(acts(r.ev()), ['redeliver', 'escalate', 'redeliver'], 'ONE escalation');
  assert.equal(r.st().tickets.T1.status, 'started', 'never parked');
  assert.equal(r.ev().filter((e) => e.kind === 'escalate' && e.reason === 'ci-frozen').length, 1, 'one typed escalation to a person');
  assert.equal(r.st().loop.ciFrozen?.T1?.n, 2);
});
test('C5c (#823) a CI whose jobs START or FINISH is alive: it can run for hours and the deadline keeps moving', async () => {
  let n = 0;
  const re: number[] = [];
  const r = rig({}, {}, false, ciForge(() => pending(`j${n}`), re), 7);
  r.setState('ci');
  for (let k = 0; k < 8; k++) { n++; await passes(r, 50); } // a job turns over every 50 min, 400 min in all
  assert.deepEqual(acts(r.ev()), []);
  assert.equal(re.length, 0);
  assert.equal(r.st().tickets.T1.status, 'started');
});
test('C5d (#823) a forge that cannot re-deliver, or fails to: the person is told ONCE, the next try comes a deadline later, the ticket stays', async () => {
  const none = rig({}, {}, false, { checks: async () => pending('j1') }, 7);
  none.setState('ci');
  await passes(none, 130);
  assert.deepEqual(acts(none.ev()), ['redeliver-failed', 'escalate', 'redeliver-failed']);
  assert.equal(none.ev().filter((e) => e.kind === 'escalate').length, 1);
  assert.equal(none.ev().find((e) => e.kind === 'ladder' && e.act === 'redeliver-failed')!.error, 'this forge cannot re-deliver', 'the failure says why');
  assert.equal(none.st().tickets.T1.status, 'started');
  const nopr = rig({}, {}, false, ciForge(() => pending('j1')));
  nopr.setState('ci');
  await passes(nopr, 130);
  assert.deepEqual(acts(nopr.ev()), ['escalate'], 'no PR number: nothing to re-deliver, one escalation');
});
test('C5i (#823) #775\'s re-deliveries of the head count: two spent there leave the ladder only the person to tell', async () => {
  const re: number[] = [];
  const r = rig({}, {}, false, ciForge(() => pending('j1'), re), 7);
  updateLoopState(r.home, r.run, (x) => withLoop(x, { ...x.loop, ciMissing: { T1: { head: A, since: T0, attempts: 2 } } }));
  r.setState('ci');
  await passes(r, 62);
  assert.equal(re.length, 0);
  assert.deepEqual(acts(r.ev()), ['escalate']);
});
test('C5j (#823) a NEW head starts the CI\'s counters again: its own re-deliveries, its own escalation', async () => {
  const re: number[] = [];
  const r = rig({}, {}, false, ciForge(() => pending('j1'), re), 7);
  r.setState('ci');
  await passes(r, 125); // the first head spends both its re-deliveries
  assert.deepEqual(acts(r.ev()), ['redeliver', 'escalate', 'redeliver']);
  updateLoopState(r.home, r.run, (x) => applyTicketPatch(x, 'T1', { head: 'b'.repeat(40) }, T0));
  await passes(r, 64);
  assert.deepEqual(acts(r.ev()), ['redeliver', 'escalate', 'redeliver', 'redeliver', 'escalate']);
  assert.equal(re.length, 3);
});
test('C5e (#823) a CI the ladder cannot read is no sign of life and no crash: the same rungs run', async () => {
  const r = rig({}, {}, false, { checks: async () => { throw new Error('forge down'); }, redeliver: async () => ({ via: 'reopen' }) }, 7);
  r.setState('ci');
  await passes(r, 62);
  assert.deepEqual(acts(r.ev()), ['redeliver', 'escalate']);
});
test('C5f (#823) a RED check on the head is the implementer\'s: `ci-red` asks it, then replaces it — and what is parked is never « ci owes it »', async () => {
  const r = rig({}, {}, false, ciForge(() => [{ name: 'typecheck', status: 'red', jobId: 'j1' }, { name: 'e2e', status: 'pending', jobId: 'j2' }]), 7);
  r.setState('ci-red');
  await passes(r, 29);
  assert.equal(r.calls.wakes.length, 0, 'ci-red = 1.5 × 20 min');
  await passes(r, 3);
  assert.equal(r.calls.wakes.length, 1, 'the implementer is asked');
  assert.match(r.calls.wakes[0][1], /The state is « ci-red »/);
  assert.match(r.calls.wakes[0][1], /fix the red check/);
  await passes(r, 31);
  assert.deepEqual(r.calls.released, ['T1'], 'then replaced');
  assert.deepEqual(acts(r.ev()), ['ask', 'replace']);
  await passes(r, 31);
  assert.match(r.st().tickets.T1.parked!.reason, /silent \d+ min in state « ci-red »: implementer impl1 owes it/);
  assert.doesNotMatch(r.st().tickets.T1.parked!.reason, /ci owes it/);
});
test('C5g (#823) the CI\'s moves reach the clock WHATEVER the delivery step decided: a red check among pending ones (`refuse ci-red` in the delivery) still shows its jobs finishing', async () => {
  let n = 0;
  const r = rig({}, {}, false, ciForge(() => [{ name: 'typecheck', status: 'red', jobId: 'j1' }, { name: 'rig', status: n % 2 ? 'green' : 'pending', jobId: `r${n}` }]), 7);
  r.setState('ci-red');
  for (let k = 0; k < 4; k++) { n++; await passes(r, 25); } // a rig job finishes every 25 min: the implementer's silence is not the CI's — the CI moves
  assert.equal(r.calls.wakes.length, 0, 'the CI moved at every 25 min: no ask');
  assert.equal(r.st().tickets.T1.status, 'started');
  assert.deepEqual(r.st().loop.ciRead?.T1?.red, ['typecheck']);
});
test('C6 a wait on another ticket (an upstream, a CONNECT behind an unreviewed upstream, an open point) is that ticket\'s clock: this one is never asked, replaced or parked for it', async () => {
  for (const state of TURN_STATES.filter((x) => STATE_RULES[x].rungs === 'delegate')) {
    const r = rig();
    r.setState(state);
    await passes(r, 600);
    assert.deepEqual(acts(r.ev()), [], state);
    assert.equal(r.calls.wakes.length, 0, state);
    assert.equal(r.st().tickets.T1.status, 'started', state);
  }
});

test('C7 config: `deadlinesMin` moves one state, `watchMs` the base, `watchMs: 0` switches the clock off; the replacement cap sends a ladder that cannot replace to the park', async () => {
  const over = rig({ deadlinesMin: { implementing: 5 } });
  await passes(over, 7);
  assert.equal(over.calls.wakes.length, 1, 'the implementing deadline is 5 min here');
  const off = rig({ watchMs: 0 });
  await passes(off, 600);
  assert.deepEqual([off.calls.wakes.length, off.ev().length], [0, 0]);
  const base = rig({ watchMs: 10 * 60_000 });
  base.setState('corrections');
  await passes(base, 11);
  assert.equal(base.calls.wakes.length, 1);
  const cap = rig({ maxReplacements: 0 });
  await passes(cap, 100);
  assert.deepEqual(acts(cap.ev()), ['ask', 'park'], 'replaced 0 times allowed: ask, then the park');
  assert.deepEqual(cap.calls.released, []);
  const noRep = rig({}, { replaceReviewer: undefined });
  noRep.setState('review');
  updateLoopState(noRep.home, noRep.run, (cur) => ({ ...cur!, tickets: { ...cur!.tickets, T1: { ...cur!.tickets.T1, review: { reviewer: { id: 'rev1', name: 'r', at: T0 }, head: A, base: null, briefs: [] } as never } } }));
  await passes(noRep, 100);
  assert.deepEqual(acts(noRep.ev()), ['ask', 'park'], 'a port that cannot replace a reviewer: ask, then the park');
});

test('C8 the host\'s Pause freezes every clock: nothing runs while it lasts, and the deadline restarts when it lifts', async () => {
  const r = rig();
  await passes(r, 25);
  for (let i = 0; i < 300; i++) { r.clock.t += 60_000; holdClocks(r.ctx()); } // 5 h of Pause
  await passes(r, 1);
  assert.equal(r.calls.wakes.length, 0, 'the Pause is not silence');
  await passes(r, 28);
  assert.equal(r.calls.wakes.length, 0, 'the 30 min run from the lift, not from the state change');
  await passes(r, 3);
  assert.equal(r.calls.wakes.length, 1);
});

test('C9 an actor that is dead is the loop\'s own replacement path: the ladder does not ask a corpse', async () => {
  const r = rig({}, { live: () => false });
  await passes(r, 300);
  assert.equal(r.calls.wakes.length, 0);
  assert.deepEqual(acts(r.ev()), []);
});

// ── D. end to end on the dummy fleet ──────────────────────────────────────────────────────────────────────────────
test('D1 a silent actor that cannot be replaced: the reviewer of ladder-silent-reviewer is asked, replaced, then the ticket is parked with the state and the actor — and the audit counts each rung', async () => {
  const home = tmp();
  const wrap = (d: ReturnType<typeof import('./fanout-loop-dummy.ts').buildDummy>) => ({ ...d, fleet: { ...d.fleet, async replaceReviewer(): Promise<void> { /* the release does not take */ } } });
  const r = await runDummyLoop({ home, scenario: load('ladder-silent-reviewer'), options: { stallMs: 4 * 3_600_000, maxPasses: 3000 }, wrap });
  assert.equal(r.result.exit, 3, r.result.reason);
  const ev = journal(home, 'ladder-silent-reviewer');
  assert.deepEqual(acts(ev), ['ask', 'replace', 'park']);
  assert.ok(ev.filter((e) => e.kind === 'ladder').every((e) => e.state === 'review' && e.role === 'reviewer'));
  assert.match(r.result.report.parked[0].reason, /silent \d+ min in state « review »: reviewer \S+ owes it — record its review of the head/);
  const s = summarize({ run: 'ladder-silent-reviewer', file: eventsFile(home, 'ladder-silent-reviewer'), events: ev, bad: 0, tickets: [{ id: 'T1', title: null, status: 'parked' }] });
  assert.deepEqual(s.ladder, { total: 3, byStep: { ask: 1, park: 1, replace: 1 }, byState: { review: 3 }, byActor: { reviewer: 3 } });
  assert.match(renderSummary(s).join('\n'), /deadline ladder 3: .*ask 1.*park 1.*replace 1/);
});

test('D2 a CI that moves is work (50 min, under its 60 min deadline: merged, no rung); a CI frozen past its deadline is re-delivered + a person told, NEVER parked (#823); the deadline is the config\'s to move', async () => {
  const ok = tmp();
  const a = await runDummyLoop({ home: ok, scenario: load('ladder-slow-ci'), options: { stallMs: 4 * 3_600_000, maxPasses: 3000 } });
  assert.equal(a.result.exit, 0, a.result.reason);
  assert.deepEqual(acts(journal(ok, 'ladder-slow-ci')), []);
  const sc = { ...load('ladder-slow-ci'), run: 'ladder-stuck-ci', timing: { ciMs: 5 * 3_600_000 } };
  const stuck = tmp();
  const b = await runDummyLoop({ home: stuck, scenario: sc, options: { stallMs: 8 * 3_600_000, maxPasses: 3000 } });
  const ev = journal(stuck, 'ladder-stuck-ci');
  assert.ok(!acts(ev).includes('park'), `a slow CI never parks: ${acts(ev).join(',')}`);
  assert.ok(acts(ev).includes('escalate') && ev.filter((e) => e.kind === 'escalate' && e.reason === 'ci-frozen').length >= 1, 'a person is told');
  assert.equal(b.result.exit, 0, `the 5 h CI is waited for and merged: ${b.result.reason}`);
  const late = { ...load('ladder-slow-ci'), run: 'ladder-late-checks', timing: { ciMs: 100 * 60_000 }, faults: { lateCheck: { A: 50 * 60_000, B: 50 * 60_000 } } }; // the checks register 50 min in, the run ends at 100: the set that MOVED at minute 50 is a sign
  const lateHome = tmp();
  const l = await runDummyLoop({ home: lateHome, scenario: late, options: { stallMs: 8 * 3_600_000, maxPasses: 3000, requiredChecks: ['build'] } }); // `build` is required: the loop WAITS (lint alone is not enough) until the run registers it
  assert.equal(l.result.exit, 0, l.result.reason);
  assert.deepEqual(acts(journal(lateHome, 'ladder-late-checks')), [], 'a CI whose checks moved is not silent');
  const moved = tmp();
  const c = await runDummyLoop({ home: moved, scenario: { ...sc, run: 'ladder-moved-ci' }, options: { stallMs: 8 * 3_600_000, maxPasses: 3000, deadlinesMin: { ci: 400 } } });
  assert.equal(c.result.exit, 0, 'the CI deadline moved to 400 min: the 5 h CI is waited for');
  assert.deepEqual(acts(journal(moved, 'ladder-moved-ci')), []);
});

test('D4 a declared forge outage (#775) is an external pause: no ladder deadline runs inside it — an outage as long as the ci deadline fires no rung and the ticket merges after the lift', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('ci-missing-status-unreadable'), options: { stallMs: 30 * 60_000, maxPasses: 1500, watchMs: 20 * 60_000 } });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual(acts(journal(home, 'ci-missing-status-unreadable')), [], 'the 60-min outage (the ci deadline) fired no rung');
});
test('D3 the ladder is the #751 watch generalized: the silent corrections turn is asked ONCE with its batch (the first rung), and a state with a long RUNNING upstream behind it is left alone', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('watch-silent-turn'), options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  assert.equal(r.result.exit, 0);
  const ev = journal(home, 'watch-silent-turn');
  assert.deepEqual(acts(ev), ['ask']);
  assert.equal(ev.filter((e) => e.kind === 'escalate').length, 1);
  const q = tmp();
  const sc = { ...load('reread-fixed-no-commit'), run: 'ladder-delegated' };
  sc.agents!.T1.implementer = [{ do: 'code', afterMs: 90 * 60_000 }, { do: 'nominate' }, { do: 'fixnc', onOrder: true }];
  const d = await runDummyLoop({ home: q, scenario: sc, options: { stallMs: 4 * 3_600_000, maxPasses: 3000 } });
  assert.equal(d.result.exit, 0);
  assert.deepEqual(journal(q, 'ladder-delegated').filter((e) => e.kind === 'ladder' && e.ticket === 'T2'), [], 'T2 waits 90 min for T1: that is T1\'s clock');
});

test('D3 (#823) end to end: a red check nobody fixes is the implementer\'s — `ci-red` asks it, then replaces it; the run never parks it as « ci owes it » (on 443b23e4, 813 did)', async () => {
  const sc = load('red-ci');
  const silent = { ...sc, run: 'ladder-red-ci-silent', agents: { ...sc.agents, T1: { implementer: [{ do: 'code' }, { do: 'nominate' }] } } } as Scenario; // the author reads the red and does nothing
  const home = tmp();
  await runDummyLoop({ home, scenario: silent, options: { stallMs: 8 * 3_600_000, maxPasses: 3000 }, wake: true });
  const ev = journal(home, 'ladder-red-ci-silent');
  const l = ev.filter((e) => e.kind === 'ladder');
  assert.deepEqual(l.map((e) => [e.act, e.state, e.role]), [['ask', 'ci-red', 'implementer'], ['replace', 'ci-red', 'implementer']]);
  assert.ok(!ev.some((e) => e.kind === 'park' && e.state === 'ci'), 'never parked in state ci');
  assert.ok(!ev.some((e) => e.kind === 'park' && e.reason === 'deadline' && /ci/.test(String(e.owedBy ?? ''))), 'and never as « ci owes it »');
});
