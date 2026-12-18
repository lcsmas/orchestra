// #788 — series 15 v413 OFF-2: the loop exited 0 at 05:55Z and the implementer of NMC-6672 ran 28 h more: the host woke it every 5 min (« 0 new message(s), 4 not acked », 338 wakes, all « through seq 287 »), it answered
// « nothing new » and never acked. Four rules, one mutant each (scripts/fanout-run-end-mutants.mjs):
// R1 whatever the loop's exit, every member is stopped (archived) and the run is marked ended on the bus · R2 the host never wakes a member of an ended run, nor for a lot every message of which a `check` already showed (0 new)
// R3 the wake text shows the ack command and the briefs say to ack · R4 `fanout audit` reports the tokens and turns of each member after the end (0).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { afterEndOf, afterEndOfText, type EndedRecord } from './fanout-after-end.ts';
import { dispatchFanoutAcceptance, type AcceptanceHostDeps } from './fanout-acceptance-host.ts';
import { claimReviewer, reviewerName, settleReviewer } from './fanout-review.ts';
import { applyTicketPatch, newState, stateFile, updateState } from './fanout-state.ts';
import { REWAKE_BOUND_MS, WAKE_ACK_LINE, buildWakeOrder, coalesceWakeOrderInto, decideWake, isWakeOrder, wakeOrderRuns, wakeOrderSummary, type ReaderPendingState, type ReaderSessionState, type WakeLedgerEntry } from './bus-wake.ts';
import { LOOP_BRIEF } from './fanout-implementer-brief.ts';
import { renderLoopImplementerRole, renderLoopReviewerRole } from './fanout-loop-roles.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-end-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const MIN = 60_000;

const scenario = (faults: Record<string, unknown> = {}, run = 'run-end'): Scenario => parseScenario({ version: 1, run, repo: { tickets: [{ id: 'T1', dependsOn: [], spec: 'spec/T1.md' }, { id: 'T2', dependsOn: [], spec: 'spec/T2.md' }] }, ...(Object.keys(faults).length ? { faults } : {}) });
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const release = (ev: LoopEvent[]): LoopEvent[] => ev.filter((e) => e.kind === 'end' && e.phase === 'release');

// ── R1 the run is over: every member stopped, whatever the exit; nothing wakes one after ──────────────────────────────
test('R1 exit 0: the loop releases every member (implementers and reviewers), marks the run ended, the host that re-wakes a LIVE member of an ended run (v413) finds none — 0 live, 0 wakes after', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: scenario({ hostRewake: true }), options: { stallMs: 60 * MIN, maxPasses: 1500 } });
  assert.equal(r.result.exit, 0);
  assert.deepEqual(r.violations, [], 'the judge: no member live at the exit, no wake after it');
  const exit = r.world.events.find((e) => e.ev === 'loop-exit')!;
  assert.equal(exit.live, 0, '0 live members when the loop is gone');
  assert.equal(r.world.events.filter((e) => e.ev === 'wake-after-end').length, 0, '0 wakes after the end');
  assert.equal(r.world.events.filter((e) => e.ev === 'run-ended').length, 1);
  const rel = release(journal(home, 'run-end'));
  assert.equal(rel.length, 1, 'one typed `end/release` event per exit');
  assert.ok(Number(rel[0].members) >= 4, `2 implementers + their reviewers recorded (saw ${String(rel[0].members)})`);
  assert.equal((rel[0].released as string[]).length, Number(rel[0].members), 'every recorded member was archived');
  assert.deepEqual(rel[0].left, [], 'none left live');
  const ended = readLoopState(home, 'run-end')!.loop.ended!;
  assert.equal(ended.exit, 0);
  assert.equal(ended.members.length, Number(rel[0].members), 'loop.json keeps the members for the audit');
  assert.ok(ended.members.every((m) => m.live === false));
});

test('R1 a parked exit (3) releases the members too — « any exit code »', async () => {
  const home = tmp();
  const sc = scenario({ hostRewake: true, closePr: [{ ticket: 'T1', afterMs: 1 }], reopenRefused: ['T1'] }, 'run-end-park');
  const r = await runDummyLoop({ home, scenario: sc, options: { stallMs: 40 * MIN, maxPasses: 1500 } });
  assert.notEqual(r.result.exit, 0, `a closed PR that cannot be reopened parks its ticket (exit ${r.result.exit})`);
  assert.deepEqual(r.violations, []);
  assert.equal(r.world.events.find((e) => e.ev === 'loop-exit')!.live, 0);
  assert.equal(release(journal(home, 'run-end-park')).length, 1);
});

test('R1 a loop that dies (an unexpected throw) releases its members before the error goes on', async () => {
  const home = tmp();
  let calls = 0;
  await assert.rejects(runDummyLoop({
    home, scenario: scenario({}, 'run-end-crash'), options: { stallMs: 60 * MIN, maxPasses: 1500 },
    wrap: (d) => ({ ...d, sleep: async (ms: number) => { if (++calls > 8) throw new Error('boom: the clock exploded'); return d.sleep(ms); } }),
  }), /boom/);
  const rel = release(journal(home, 'run-end-crash'));
  assert.equal(rel.length, 1, 'the crash is journaled as a release');
  assert.match(String(rel[0].reason), /crashed: boom/);
  assert.deepEqual(rel[0].left, []);
});

test('R1 a member the host could NOT stop is said STILL LIVE in the journal and the log (never « released »); a host that fails the release outright is said too — the exit code stays the loop\'s', async () => {
  const home = tmp();
  const stuck = await runDummyLoop({ home, scenario: scenario({}, 'run-end-stuck'), options: { stallMs: 60 * MIN, maxPasses: 1500 }, wrap: (d) => ({ ...d, fleet: { ...d.fleet, endRun: async () => [{ ws: 'ws-ok', role: 'implementer' as const, ticket: 'T1', dir: null, archived: true, live: false }, { ws: 'ws-stuck', role: 'reviewer' as const, ticket: 'T1', dir: null, archived: false, live: true }] } }) });
  assert.equal(stuck.result.exit, 0);
  const rel = release(journal(home, 'run-end-stuck'))[0];
  assert.deepEqual([rel.released, rel.left, rel.members], [['ws-ok'], ['ws-stuck'], 2]);
  assert.ok(stuck.log.some((l) => /STILL LIVE: ws-stuck/.test(l)), stuck.log.filter((l) => /run over/.test(l)).join('|'));
  assert.deepEqual(readLoopState(home, 'run-end-stuck')!.loop.ended!.members.map((m) => [m.ws, m.live]), [['ws-ok', false], ['ws-stuck', true]]);
  const home2 = tmp();
  const failed = await runDummyLoop({ home: home2, scenario: scenario({}, 'run-end-failed'), options: { stallMs: 60 * MIN, maxPasses: 1500 }, wrap: (d) => ({ ...d, fleet: { ...d.fleet, endRun: async () => { throw new Error('the host is gone'); } } }) });
  assert.equal(failed.result.exit, 0, 'a host that cannot release does not change the loop\'s exit');
  assert.match(String(release(journal(home2, 'run-end-failed'))[0].reason), /^release-failed: the host is gone/);
});

test('R1 a run led AGAIN (after a pause / a park): the run is reopened on the host and the `ended` mark is cleared', async () => {
  const home = tmp();
  const first = await runDummyLoop({ home, scenario: scenario({}, 'run-end-again'), options: { stallMs: 60 * MIN, maxPasses: 1500 } });
  assert.equal(first.result.exit, 0);
  assert.ok(readLoopState(home, 'run-end-again')!.loop.ended);
  const markAtStart: boolean[] = [];
  const second = await runDummyLoop({ home, scenario: scenario({}, 'run-end-again'), options: { stallMs: 60 * MIN, maxPasses: 1500 }, wrap: (d) => ({ ...d, fleet: { ...d.fleet, mail: async () => { markAtStart.push(!!readLoopState(home, 'run-end-again')?.loop.ended); return d.fleet.mail(); } } }) });
  assert.ok(markAtStart.length > 0 && markAtStart.every((x) => x === false), 'the previous exit\'s `ended` mark is cleared before the loop acts again');
  assert.equal(second.world.events.filter((e) => e.ev === 'run-begun').length, 1, 'the host was told the run is led again');
  assert.equal(release(journal(home, 'run-end-again')).length, 2, 'and it is released again at its new exit');
});

test('R1 the host op `end`: archives every LIVE recorded member (implementer + reviewer), names each transcript dir, closes the run on the bus, never touches a stranger; `begin` reopens; an unvouched caller is refused', async () => {
  const home = tmp();
  updateState(stateFile(home, 'run1'), () => {
    const s = applyTicketPatch(newState('run1', { target: 'main', repo: null, now: '2026-01-01T00:00:00.000Z' }), 'T1', { implementer: 'ws-impl' }, '2026-01-01T00:00:00.000Z');
    return settleReviewer(claimReviewer(s, 'T1', { kind: 'spawn', name: reviewerName('T1', 1), head: 'a'.repeat(40), base: null, text: 'brief', now: '2026-01-01T00:00:00.000Z' }), 'T1', { id: 'ws-rev' }, '2026-01-01T00:00:00.000Z');
  });
  const alive = new Set(['ws-impl', 'ws-rev', 'ws-stranger']);
  const archived: string[] = [];
  const bus: string[] = [];
  const deps = {
    archive: async (id: string) => { archived.push(id); alive.delete(id); }, home, now: () => '2026-01-01T00:00:00.000Z', isWorkspace: (id: string) => alive.has(id), repoPath: () => undefined, spawn: async () => ({ ok: false }), post: () => undefined,
    vouches: (id: string, key: string | undefined) => id === 'run1' && key === 'k-run1', transcriptDirOf: (id: string) => `/t/${id}`,
    closeRun: (run: string) => { bus.push(`close ${run}`); }, reopenRun: (run: string) => { bus.push(`reopen ${run}`); },
  } as unknown as AcceptanceHostDeps;
  const ask = (o: Record<string, unknown>) => dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k-run1', ...o }, deps);
  const r = await ask({ op: 'end' }) as { ok: boolean; members: Array<{ ws: string; role: string; ticket: string; dir: string; archived: boolean; live: boolean }>; closed: boolean };
  assert.equal(r.ok, true);
  assert.deepEqual(r.members.map((m) => [m.ws, m.role, m.ticket, m.dir, m.archived, m.live]), [['ws-impl', 'implementer', 'T1', '/t/ws-impl', true, false], ['ws-rev', 'reviewer', 'T1', '/t/ws-rev', true, false]]);
  assert.equal(r.closed, true);
  assert.deepEqual(archived, ['ws-impl', 'ws-rev'], 'the stranger is not touched');
  assert.ok(alive.has('ws-stranger'));
  assert.deepEqual(bus, ['close run1']);
  assert.deepEqual(await ask({ op: 'begin' }), { ok: true, op: 'begin', reopened: true });
  assert.deepEqual(bus, ['close run1', 'reopen run1']);
  for (const op of ['end', 'begin']) for (const bad of [{ key: undefined }, { key: 'k-other' }, { from: 'ws-stranger' }]) assert.match(String(((await ask({ op, ...bad })) as { error: string }).error), new RegExp(`^\\[${op}-caller\\]`));
  // a member the host could not archive is reported STILL LIVE, the run is still marked ended
  const stuck = { ...deps, archive: async () => { throw new Error('archive failed'); } } as unknown as AcceptanceHostDeps;
  alive.add('ws-impl');
  const r2 = await dispatchFanoutAcceptance({ run: 'run1', from: 'run1', key: 'k-run1', op: 'end' }, stuck) as { members: Array<{ ws: string; archived: boolean; live: boolean }> };
  assert.deepEqual(r2.members.filter((m) => m.live).map((m) => [m.ws, m.archived]), [['ws-impl', false]]);
});

// ── R2 the host never wakes a lot every message of which a `check` already showed (0 new) ─────────────────────────────
const SESSION: ReaderSessionState = { reader: 'ws-m', wakeable: true } as ReaderSessionState;
const pendingOf = (newCount: number, unacked: number | null = 4): ReaderPendingState => ({ reader: 'ws-m', pendingThroughSeq: 287, pending: true, unackedThroughSeq: 287, ...(unacked === null ? {} : { wakeSummary: { newCount, unackedCount: unacked, oldestAt: 1_000 } }) } as ReaderPendingState);
const woke = (at: number): WakeLedgerEntry => ({ reader: 'ws-m', wokeThroughSeq: 287, wokeLotSeq: 287, wokeGateSeq: 0, lastWakeAt: at, wokeRunId: 'run-x' } as unknown as WakeLedgerEntry);

test('R2 the OFF-2 shape: « 0 new, 4 not acked », woken once, 5 min later — NOT woken again, said apart from the plain latch (`lot-shown`); a message that arrives (1 new) wakes it', () => {
  const t0 = 1_000_000;
  const a = decideWake(pendingOf(0), SESSION, woke(t0), true, false, undefined, t0 + REWAKE_BOUND_MS + 1);
  assert.deepEqual(a, { kind: 'skip', reader: 'ws-m', why: 'lot-shown' });
  for (let k = 1; k <= 12; k++) assert.equal(decideWake(pendingOf(0), SESSION, woke(t0), true, false, undefined, t0 + k * REWAKE_BOUND_MS).kind, 'skip', `no wake at +${k * 5} min`);
  assert.equal(decideWake(pendingOf(1), SESSION, woke(t0), true, false, undefined, t0 + REWAKE_BOUND_MS + 1).kind, 'fire', 'a lot with something never shown is still ordered by the #183 bound');
});
test('R2 the #183 bound is kept for a lot nothing showed and for a caller that does not count', () => {
  const t0 = 1_000_000;
  assert.equal(decideWake(pendingOf(4), SESSION, woke(t0), true, false, undefined, t0 + REWAKE_BOUND_MS + 1).kind, 'fire');
  assert.equal(decideWake(pendingOf(0, null), SESSION, woke(t0), true, false, undefined, t0 + REWAKE_BOUND_MS + 1).kind, 'fire', 'no summary = the pure suite: unchanged');
  assert.equal(decideWake(pendingOf(0), SESSION, woke(t0), true, false, undefined, t0 + 1_000).kind, 'skip', 'inside the bound: the plain latch');
});

// ── R3 the wake shows the ack command; the briefs say to ack ─────────────────────────────────────────────────────────
test('R3 the wake order carries the ack command, stays a wake order, and coalescing keeps it', () => {
  const o = buildWakeOrder(['run-b', 'run-a'], { newCount: 0, unackedCount: 4, oldestAt: 1_000 });
  assert.ok(o.endsWith(WAKE_ACK_LINE) && /orchestra bus ack <lot-id>/.test(o), o);
  assert.ok(isWakeOrder(o));
  assert.deepEqual(wakeOrderRuns(o), ['run-a', 'run-b']);
  assert.match(wakeOrderSummary(o) ?? '', /^0 new message\(s\), 4 not acked/);
  assert.ok(isWakeOrder(o.replace(`\n${WAKE_ACK_LINE}`, '')), 'an order from before the ack line is still a wake order');
  const c = coalesceWakeOrderInto(buildWakeOrder(['run-c']), [buildWakeOrder(['run-a'])]);
  assert.deepEqual(wakeOrderRuns(c!.mergedText), ['run-a', 'run-c']);
  assert.ok(c!.mergedText.endsWith(WAKE_ACK_LINE));
});
test('R3 the briefs and the role files of a member of the loop say to ack a lot, « nothing new » included', () => {
  for (const [what, text] of [['LOOP_BRIEF', LOOP_BRIEF], ['implementer role', renderLoopImplementerRole()], ['reviewer role', renderLoopReviewerRole()]] as const) {
    assert.match(text, /`lot pending`/, what);
    assert.match(text, /`orchestra bus ack <lot-id>`/, what);
    assert.match(text, /also when nothing in the lot was new/, what);
  }
});

// ── R4 the audit reports what each member did after the end ──────────────────────────────────────────────────────────
const row = (o: Record<string, unknown>): string => JSON.stringify(o);
const END = '2026-12-03T05:55:30.000Z';
const transcript = [
  row({ type: 'user', timestamp: '2026-12-03T05:00:00.000Z', message: { content: 'build it' } }),
  row({ type: 'assistant', timestamp: '2026-12-03T05:00:05.000Z', message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } }),
  row({ type: 'user', timestamp: '2026-12-03T05:58:19.000Z', message: { content: 'lot pending — run the check command(s) below, then ack each lot:' } }),
  row({ type: 'assistant', timestamp: '2026-12-03T05:58:25.000Z', message: { id: 'm2', usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 7_000, cache_creation_input_tokens: 0 } } }),
  row({ type: 'assistant', timestamp: '2026-12-03T05:58:26.000Z', message: { id: 'm2', usage: { input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 7_000, cache_creation_input_tokens: 0 } } }), // the same message streamed again: counted once, at its final size
  row({ type: 'user', timestamp: '2026-12-03T05:58:30.000Z', message: { content: [{ type: 'tool_result', content: 'x' }] } }), // a tool result is not a turn
].join('\n');
test('R4 afterEndOfText: tokens of each assistant message once, turns = real prompts, only past the end', () => {
  assert.deepEqual(afterEndOfText(transcript, Date.parse(END), new Map()), { tokens: 7_012, turns: 1 });
  assert.deepEqual(afterEndOfText(transcript, Date.parse('2026-12-03T06:00:00.000Z'), new Map()), { tokens: 0, turns: 0 });
});
test('R4 afterEndOf: per member, a member with no readable transcript is UNMEASURED (never 0), a live one is named; the audit prints it and counts the release event', () => {
  const ended: EndedRecord = { at: END, exit: 0, members: [{ ws: 'ws-a', role: 'implementer', ticket: 'T1', dir: '/d/a', live: false }, { ws: 'ws-b', role: 'reviewer', ticket: 'T1', dir: '/d/b', live: true }, { ws: 'ws-c', role: 'reviewer', ticket: 'T2', dir: null, live: false }] };
  const a = afterEndOf(ended, { files: (d) => (d === '/d/a' ? ['/d/a/s.jsonl'] : d === '/d/b' ? ['/d/b/s.jsonl'] : []), read: (f) => (f.startsWith('/d/a') ? transcript : row({ type: 'user', timestamp: '2026-12-03T05:00:00.000Z', message: { content: 'old' } })) });
  assert.deepEqual([a.tokens, a.turns, a.stillLive, a.unmeasured], [7_012, 1, ['ws-b'], ['ws-c']]);
  assert.deepEqual(a.byMember['ws-a'], { tokens: 7_012, turns: 1 });
  const ev = [{ kind: 'end', phase: 'release', reason: 'all-settled', exit: 0, members: 3, released: ['ws-a', 'ws-c'], left: ['ws-b'], ts: END, pass: 9, step: 'finish' }] as unknown as LoopEvent[];
  const s = summarize({ run: 'r', file: 'f', events: ev, bad: 0, tickets: [], afterEnd: a });
  assert.deepEqual(s.release, { events: 1, members: 3, archived: 2, left: 1, failed: 0, reaped: 0, kept: 0 });
  const text = renderSummary(s, 'RUN').join('\n');
  assert.match(text, /release\s+2 of 3 member\(s\) stopped at the exit, 1 STILL LIVE/);
  assert.match(text, /after the end 7012 token\(s\), 1 turn\(s\) of 3 member\(s\)/);
  assert.match(text, /unmeasured \(no transcript read\): ws-c/);
  assert.equal(summarize({ run: 'r', file: 'f', events: [], bad: 0, tickets: [] }).afterEnd, undefined, 'a run never released prints no after-end line');
});
test('R4 end to end on the dummy run: the audit of a released run reads 0 live and its release line', async () => {
  const home = tmp();
  await runDummyLoop({ home, scenario: scenario({}, 'run-end-audit'), options: { stallMs: 60 * MIN, maxPasses: 1500 } });
  const s = summarize({ run: 'run-end-audit', file: 'f', events: journal(home, 'run-end-audit'), bad: 0, tickets: [] });
  assert.ok(s.release && s.release.left === 0 && s.release.archived === s.release.members && s.release.members >= 4, JSON.stringify(s.release));
});

// ── a pause (exit 4) keeps the members; a killed loop is ended by the host's reaper ───────────────────────────────────
import { buildDummy } from './fanout-loop-dummy.ts';
import { DEFAULT_OPTIONS, runLoop } from './fanout-loop.ts';
import { LoopKilled } from './fanout-loop-kill.ts';
import { readBeat, updateLoopState, withLoop } from './fanout-loop-side.ts';
import { LOOP_DEAD_MS, membersOfRun, reapDeadLoops } from './fanout-loop-reaper.ts';
import { pauseRun, resumeRun } from './fanout-state.ts';

test('R1 exit 4 (a pause) keeps every member and the run open — journaled `kept`, the beat says « paused on purpose », the resume continues with the same agents and the exit 0 releases them', async () => {
  const home = tmp();
  const d = buildDummy({ home, run: 'run-end-pause', scenario: scenario({}, 'run-end-pause') });
  let paused = false;
  const fleet = { ...d.fleet, async start() { const r = await d.fleet.start(); if (!paused) { paused = true; updateLoopState(home, 'run-end-pause', (cur) => pauseRun(cur!, { reason: 'same check red on 3 PRs', check: 'build', prs: [1, 2, 3] }, d.now())); } return r; } };
  const deps = { home, run: 'run-end-pause', caller: 'run-end-pause', fleet, forge: d.forge, git: d.git, now: d.now, sleep: d.sleep, log: () => {}, options: { ...DEFAULT_OPTIONS, plan: d.plan } };
  const first = await runLoop(deps);
  assert.equal(first.exit, 4);
  assert.equal(d.world.events.filter((e) => e.ev === 'run-ended').length, 0, 'a pause releases nobody');
  assert.equal(readLoopState(home, 'run-end-pause')!.loop.ended, undefined, 'and does not mark the run ended');
  assert.ok(d.world.impls.size > 0, 'the members are still live');
  const kept = journal(home, 'run-end-pause').filter((e) => e.kind === 'end' && e.phase === 'kept');
  assert.equal(kept.length, 1);
  assert.equal(release(journal(home, 'run-end-pause')).length, 0);
  assert.equal(readBeat(home, 'run-end-pause')!.paused, true);
  assert.equal(summarize({ run: 'r', file: 'f', events: journal(home, 'run-end-pause'), bad: 0, tickets: [] }).release?.kept, 1, 'the audit counts it');
  updateLoopState(home, 'run-end-pause', (cur) => resumeRun(cur!, d.now()));
  const spawnsBefore = d.world.events.filter((e) => e.ev === 'spawn').length;
  const second = await runLoop(deps);
  assert.equal(second.exit, 0);
  assert.equal(d.world.events.filter((e) => e.ev === 'spawn').length, spawnsBefore, 'the resume started no new agent');
  assert.equal(d.world.events.filter((e) => e.ev === 'run-ended').length, 1, 'the real end released them');
  assert.equal(readBeat(home, 'run-end-pause')!.paused, undefined, 'the beat is alive again');
});

const reaperFor = (home: string, live: Set<string>, now: number, closed: string[] = [], archived: string[] = []) => ({
  home, now: () => now, isLive: (id: string) => live.has(id), archive: async (id: string) => { archived.push(id); live.delete(id); }, transcriptDirOf: (id: string) => `/t/${id}`, closeRun: (run: string) => { closed.push(run); },
});
async function killedRun(run: string): Promise<{ home: string; live: Set<string>; beatAt: number }> {
  const home = tmp();
  let calls = 0;
  await assert.rejects(runDummyLoop({ home, scenario: scenario({}, run), options: { stallMs: 60 * MIN, maxPasses: 1500 }, wrap: (d) => ({ ...d, sleep: async (ms: number) => { if (++calls > 8) throw new LoopKilled('killed'); return d.sleep(ms); } }) }), /killed/);
  assert.equal(release(journal(home, run)).length, 0, 'a killed loop never ran its own release');
  return { home, live: new Set(membersOfRun(home, run).keys()), beatAt: Date.parse(readBeat(home, run)!.at) };
}

test('R1 a loop KILLED (SIGKILL, reboot): silent 9 min = alive; silent 10 min = the host ends the run — members archived, run closed on the bus, journaled `loop-dead`, loop.json `ended`, counted by the audit; a second look does nothing', async () => {
  const { home, live, beatAt } = await killedRun('run-end-dead');
  assert.ok(live.size >= 2, 'the killed loop left live members');
  const closed: string[] = [], archived: string[] = [];
  assert.deepEqual(await reapDeadLoops(reaperFor(home, live, beatAt + LOOP_DEAD_MS - 60_000, closed, archived)), [], 'silent for 9 min: still alive');
  assert.deepEqual([closed, archived, live.size > 0], [[], [], true]);
  const r = await reapDeadLoops(reaperFor(home, live, beatAt + LOOP_DEAD_MS + 60_000, closed, archived));
  assert.deepEqual(r.map((x) => x.run), ['run-end-dead']);
  assert.equal(live.size, 0, '0 live members');
  assert.deepEqual(closed, ['run-end-dead']);
  const rel = release(journal(home, 'run-end-dead'));
  assert.equal(rel.length, 1);
  assert.match(String(rel[0].reason), /^loop-dead: no beat for 11 min/);
  assert.deepEqual(rel[0].left, []);
  const ended = readLoopState(home, 'run-end-dead')!.loop.ended!;
  assert.deepEqual([ended.exit, ended.members.length > 0, ended.members.every((m) => !m.live)], [-1, true, true]);
  const s = summarize({ run: 'r', file: 'f', events: journal(home, 'run-end-dead'), bad: 0, tickets: [] });
  assert.equal(s.release?.reaped, 1);
  assert.match(renderSummary(s, 'RUN').join('\n'), /1 run\(s\) ended by the host because their loop died/);
  assert.deepEqual(await reapDeadLoops(reaperFor(home, live, beatAt + 5 * LOOP_DEAD_MS, closed, archived)), [], 'idempotent: an ended run is not looked at again');
  assert.equal(release(journal(home, 'run-end-dead')).length, 1);
});

test('R1 the reaper leaves alone: a paused loop (exit 4), a run whose state is paused, a run a loop never led (no beat), a loop that exited (ended), a loop that beat again (rerun)', async () => {
  const { home, live, beatAt } = await killedRun('run-end-alive');
  const far = beatAt + 3 * LOOP_DEAD_MS;
  const look = (h: string) => reapDeadLoops(reaperFor(h, new Set(membersOfRun(h, 'run-end-alive').keys()), far));
  // a state paused by hand
  updateLoopState(home, 'run-end-alive', (cur) => pauseRun(cur!, { reason: 'manual', check: null, prs: [] }, '2026-01-01T00:00:00.000Z'));
  assert.deepEqual(await look(home), [], 'state paused');
  updateLoopState(home, 'run-end-alive', (cur) => resumeRun(cur!, '2026-01-01T00:00:00.000Z'));
  // a loop that exited 4 on purpose
  const { writeBeat } = await import('./fanout-loop-side.ts');
  writeBeat(home, 'run-end-alive', new Date(beatAt).toISOString(), true);
  assert.deepEqual(await look(home), [], 'beat says paused on purpose');
  // a beat that is fresh (a rerun)
  writeBeat(home, 'run-end-alive', new Date(far - 60_000).toISOString());
  assert.deepEqual(await look(home), [], 'beat fresh');
  // no beat: a run no loop led (a verified-fanout coordinator's)
  fs.rmSync(path.join(path.dirname(stateFile(home, 'run-end-alive')), 'loop.alive'));
  assert.deepEqual(await look(home), [], 'no beat = never reaped');
  // already ended
  writeBeat(home, 'run-end-alive', new Date(beatAt).toISOString());
  updateLoopState(home, 'run-end-alive', (cur) => withLoop(cur!, { ...cur!.loop, ended: { at: '2026-01-01T00:00:00.000Z', exit: 0, members: [] } }));
  assert.deepEqual(await look(home), [], 'ended');
  assert.ok(live.size > 0);
});
