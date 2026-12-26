// #756 — after a host Pause: (1) every member whose turn the Pause interrupted gets ONE resume turn from the Reprise, (2) a live container is not work (an idle member holding one is woken, not waited on), (3) a turn that ended
// « waiting for a background job » with no job behind it reads idle though its row says running, (4) the audit counts the Pauses the host lifted — a 16 s Pause the loop never saw included. One dummy scenario per rule + the typed
// journal + the audit; the host's real halves are src/main/pause-resume-turn.test.ts and src/main/fanout-acceptance-wiring.test.ts. Mutants: scripts/fanout-reprise-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Dummy, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { createLiveFleet } from './fanout-loop-live-fleet.ts';
import { endedRunning, idleReading, STALE_RUNNING_MS } from './fanout-loop-idle.ts';
import { dispatchFanoutAcceptance, type AcceptanceHostDeps } from './fanout-acceptance-host.ts';
import { applyTicketPatch, newState, stateFile, updateState } from './fanout-state.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'fanout-reprise-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
async function go(scenario: Scenario, wrap?: (d: Dummy) => Dummy, extra: { watchMs?: number } = {}) {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario, options: { stallMs: 4 * 3_600_000, maxPasses: 3000, ...extra }, ...(wrap ? { wrap } : {}) });
  const journal: LoopEvent[] = readEvents(eventsFile(home, scenario.run ?? 'dummy-run')).events.filter((e) => e.repeat === undefined);
  const ev = (kind: string, f: (e: LoopEvent) => boolean = () => true): LoopEvent[] => journal.filter((e) => e.kind === kind && f(e));
  const world = (name: string): Array<Record<string, unknown>> => (r.world.events as unknown as Array<Record<string, unknown>>).filter((e) => e.ev === name);
  const sum = () => summarize({ run: scenario.run ?? 'dummy-run', file: '', events: readEvents(eventsFile(home, scenario.run ?? 'dummy-run')).events, bad: 0, tickets: [{ id: 'T1', title: null, status: 'merged' }, { id: 'T2', title: null, status: 'merged' }] });
  return { r, journal, ev, world, sum };
}

// ── rule 1 — a Reprise starts ONE turn for each member the Pause interrupted ────────────────────────────────────
test('rule 1 — a 16 s memory Pause interrupts both implementers mid-step; the Reprise starts ONE resume turn each, journaled; nobody is replaced and the run merges', async () => {
  const { r, ev, world } = await go(load('pause-reprise-turn'));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  assert.equal(world('turn-interrupted').length, 2);
  assert.equal(world('resume-turn').length, 2, 'one turn per interrupted member');
  assert.deepEqual(ev('resume-turn').map((e) => [e.reason, e.outcome]), [['interrupted-by-pause', 'sent'], ['interrupted-by-pause', 'sent']]);
  assert.equal(new Set(ev('resume-turn').map((e) => e.actor)).size, 2, 'two different members, once each');
  assert.equal(world('impl-replaced').length + world('act-while-paused').length, 0);
  assert.deepEqual(r.violations, []);
});
test('rule 1, CONTROL — a Reprise that only opens the gate (the pre-#756 host): the interrupted members stay idle with no turn, nothing in the journal, the run parks (exit 3)', async () => {
  const { r, ev, world } = await go(load('pause-reprise-gate'), undefined, { watchMs: 0 }); // #771: with the ladder ON the silent members would be asked and finish — the control proves what the host's resume turn does, so the ladder is OFF here
  assert.equal(world('resume-turn').length + ev('resume-turn').length, 0);
  assert.equal(ev('pause-record').length, 1, 'the host still records the Pause it lifted');
  assert.notEqual(r.result.exit, 0, 'members that were interrupted and never restarted do not finish by themselves');
});

// ── rule 4 — the audit counts the Pauses the host lifted ────────────────────────────────────────────────────────
test('rule 4 — the audit counts the host Pause (motive, length, members, interrupted) and its resume turns from the host\'s own record, with NO `pause` / `lift` of the loop in the journal (the real 16 s Pause fell between two passes)', async () => {
  const { journal } = await go(load('pause-reprise-turn'));
  const unseen = journal.filter((e) => e.kind !== 'pause' && e.kind !== 'lift'); // what the journal of the v409 run held: the loop saw nothing
  const s = summarize({ run: 'r', file: '', events: unseen, bad: 0, tickets: [{ id: 'T1', title: null, status: 'merged' }, { id: 'T2', title: null, status: 'merged' }] });
  assert.equal(s.pauses.total, 0, 'the line that read « pauses 0 » while orchestra.log held a memory pause');
  assert.deepEqual(s.hostPauses, { total: 1, byMotive: { memory: 1 }, ms: 16_000, members: 2, interrupted: 2, spans: [{ since: '2026-01-01T00:05:00.000Z', motive: 'memory', ms: 16_000, members: 2, interrupted: 2 }] });
  assert.deepEqual(s.resumeTurns, { total: 2, byOutcome: { sent: 2 } });
  assert.match(renderSummary(s, 'x').join('\n'), /host pauses   1: memory 1 — 16 s in all, 2 member\(s\) covered, 2 turn\(s\) interrupted; resume turns 2: sent 2/);
});
test('rule 4 — a run with no host Pause prints no host-pause line and carries no `hostPauses` (the existing outputs do not change)', async () => {
  const { sum } = await go(load('wake-ended-reorder'));
  const s = sum();
  assert.equal(s.hostPauses, undefined);
  assert.equal(s.resumeTurns, undefined);
  assert.doesNotMatch(renderSummary(s, 'x').join('\n'), /host pauses|resume turns/);
});

// ── rule 2 — a live container is not work ───────────────────────────────────────────────────────────────────────
test('rule 2 — an idle member that holds 2 live containers and the host COUNTS them is not working: it is woken and re-ordered like any idle member; the reading is journaled `idle-read`, never `working`', async () => {
  const { r, ev, sum } = await go(load('container-idle'));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(ev('working').length, 0, 'a container is not a live process');
  assert.deepEqual(ev('idle-read').map((e) => [e.reason, e.containers, e.role]), [['container-not-work', 2, 'implementer']]);
  assert.ok(ev('wake').length + ev('reorder').length >= 1, 'the idle rule acted on it');
  assert.deepEqual(sum().idleReads, { total: 1, byReason: { 'container-not-work': 1 } });
  assert.deepEqual(r.violations, []);
});
test('rule 2 — a live PROCESS still is work (#747 intact): the same member with a background job is not woken and not replaced', async () => {
  const { ev, world } = await go(load('working-not-idle'));
  assert.deepEqual(ev('working').map((e) => e.reason), ['live-process']);
  assert.equal(ev('idle-read').length + ev('wake').length + ev('reorder').length + world('impl-replaced').length, 0);
});

// ── rule 3 — a turn ended « waiting for a background job » with no job behind it ────────────────────────────────
test('rule 3 — a member whose row says running over an ended turn reads idle: journaled `idle-read` ended-running, then woken once, then the #748 ladder (re-order)', async () => {
  const { r, ev, sum } = await go(load('ended-running'));
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.deepEqual(ev('idle-read').map((e) => [e.reason, e.role]), [['ended-running', 'implementer']]);
  assert.equal(ev('wake').length, 1, 'woken once');
  assert.ok(ev('reorder').length >= 1, 'then the ladder');
  assert.deepEqual(sum().idleReads, { total: 1, byReason: { 'ended-running': 1 } });
});
test('rule 3 — the host reading: `running` over an ended turn is idle only past the stream-silence bound, with no turn in flight, none queued, and the session\'s own clock saying the turn ended', () => {
  const now = 10_000_000, ended = now - STALE_RUNNING_MS - 1_000;
  const base = { status: 'running', gateHeld: false, turnStartedAt: ended - 60_000, turnEndedAt: ended, lastStreamMessageAt: ended, now };
  assert.equal(endedRunning(base), STALE_RUNNING_MS + 1_000);
  assert.equal(endedRunning({ ...base, gateHeld: true }), null, 'a turn in flight is running');
  assert.equal(endedRunning({ ...base, gateHeld: undefined }), null, 'no live session: unknown is never idle');
  assert.equal(endedRunning({ ...base, turnEndedAt: ended - 120_000 }), null, 'the last turn START is after its END: a turn is open');
  assert.equal(endedRunning({ ...base, lastStreamMessageAt: now - 1_000 }), null, 'the stream spoke a second ago: the CLI is working');
  assert.equal(endedRunning({ ...base, turnStartedAt: null }), null);
  assert.equal(endedRunning({ ...base, status: 'idle' }), null);
  const row = { status: 'running', idleSince: ended, now };
  assert.equal(idleReading({ ...row, endedRunningMs: STALE_RUNNING_MS + 1_000 }), STALE_RUNNING_MS + 1_000);
  assert.equal(idleReading(row), null, 'without the SDK reading a running row is running');
  assert.equal(idleReading({ ...row, endedRunningMs: STALE_RUNNING_MS + 1_000, queuedCount: 1 }), null, 'something queued for it');
  assert.equal(idleReading({ ...row, endedRunningMs: STALE_RUNNING_MS + 1_000, gateHeld: true }), null);
  assert.equal(idleReading({ ...row, endedRunningMs: STALE_RUNNING_MS + 1_000, archived: true }), null);
  assert.equal(idleReading({ status: 'idle', idleSince: now - 7_000, now }), 7_000, 'a plain idle row is unchanged');
});

// ── the pieces under the loop: host op `live` and the live fleet carry `via` ────────────────────────────────────
test('host op `live` names the members read idle through a stale running row (`via`) — only among the idle ones; the live fleet exposes it as `idleVia`; a host that does not say reads null', async () => {
  const home = tmp();
  updateState(stateFile(home, 'run1'), () => applyTicketPatch(newState('run1', { target: 'main', repo: null, now: '2026-01-01T00:00:00.000Z' }), 'T1', { implementer: 'w1' }, '2026-01-01T00:00:00.000Z'));
  const deps = { home, now: () => '2026-01-01T00:00:00.000Z', isWorkspace: () => true, isLive: () => true, vouches: (id: string, key?: string) => id === 'run1' && key === 'k', idleMs: (id: string) => (id === 'w1' ? 900_000 : null), idleVia: (id: string) => (id === 'w1' || id === 'w2' ? 'ended-running' as const : null) } as unknown as AcceptanceHostDeps;
  const r = await dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k', op: 'live', ids: ['w1'] }, deps) as { via?: Record<string, string> };
  assert.deepEqual(r.via, { w1: 'ended-running' });
  const none = await dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k', op: 'live', ids: ['w1'] }, { ...deps, idleVia: () => null } as AcceptanceHostDeps) as { via?: unknown };
  assert.equal(none.via, undefined, 'nothing to say: the field is absent (the wire shape does not change)');
  const mk = (live: Record<string, unknown>) => createLiveFleet({ run: 'r', caller: 'c', key: 'k', cli: async () => ({ code: 0, stdout: '{}', stderr: '' }), host: async () => ({ ok: true, op: 'live', ...live }), readState: () => ({ tickets: { T1: { implementer: 'w1' }, T2: { implementer: 'w2' } } }) as never });
  const f = await mk({ live: ['w1', 'w2'], idle: { w1: 900_000, w2: 900_000 }, via: { w1: 'ended-running', w2: 'nonsense' } });
  assert.equal(f.idleVia!('w1'), 'ended-running');
  assert.equal(f.idleVia!('w2'), null, 'an unknown reason is not a reading');
  assert.equal((await mk({ live: ['w1'], idle: { w1: 1 } })).idleVia!('w1'), null);
});
