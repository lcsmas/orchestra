// #788 follow-up (2026-12-07) — parked / stopped / reaped bench runs left 19 PRs open on mobile-club/workspace (« PR open > 48 h »). Rules, one mutant each (scripts/fanout-close-prs-mutants.mjs):
// C1 a run that ends parked, stopped or crashed closes the open PRs of its unmerged tickets · C2 the host's reaper does the same for a loop that died · C3 a run that merged everything (exit 0), a paused run (4), a merged ticket,
// a PR already closed by a person: nothing is closed · C4 the comment names the run and the reason, the branch is kept · C5 the journal says it (`end` / `close-prs`) and `fanout audit` counts it · C6 a rerun reopens what the loop closed.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDummy, parseScenario, runDummyLoop, type Dummy, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { closeComment, closeRunPrs, exitClosesPrs } from './fanout-loop-close-prs.ts';
import { DEFAULT_OPTIONS, runLoop } from './fanout-loop.ts';
import { createLiveForge } from './fanout-loop-live-forge.ts';
import { LoopKilled } from './fanout-loop-kill.ts';
import { readBeat, readLoopState, updateLoopState, withLoop } from './fanout-loop-side.ts';
import { LOOP_DEAD_MS, membersOfRun, reapDeadLoops } from './fanout-loop-reaper.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { applyPlan } from './fanout-plan.ts';
import { newState, pauseRun } from './fanout-state.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-close-prs-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const MIN = 60_000;
const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const plain = (faults: Record<string, unknown> = {}, run = 'close-prs'): Scenario => parseScenario({ version: 1, run, repo: { tickets: [{ id: 'T1', dependsOn: [], spec: 'spec/T1.md' }, { id: 'T2', dependsOn: [], spec: 'spec/T2.md' }] }, ...(Object.keys(faults).length ? { faults } : {}) });
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const closeEv = (ev: LoopEvent[]): LoopEvent[] => ev.filter((e) => e.kind === 'end' && e.phase === 'close-prs');
const seed = (home: string, run: string, d: Dummy, patch: (t: Record<string, any>) => Record<string, any>, loop: Record<string, any> = {}): void => { // a run state with the dummy's plan, then the tickets patched
  updateLoopState(home, run, () => { const s = applyPlan(newState(run, { target: 'main', switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' }, now: d.now() }), d.plan, d.now()); return withLoop({ ...s, tickets: patch(s.tickets) }, { ...readLoopState(home, run)?.loop, ...loop } as never); });
};
const closes = (w: Dummy['world']) => w.events.filter((e) => e.ev === 'pr-close');
/** wrap: count the forge's `close` calls and keep the dummy for the test. */
const spy = (box: { d?: Dummy; closeCalls: number }) => (d: Dummy): Dummy => { box.d = d; return { ...d, forge: { ...d.forge, async close(n: number, c?: string) { box.closeCalls++; return d.forge.close(n, c); } } }; };

// ── C1 parked / stopped / crashed → the open PRs of the unmerged tickets are closed, with a comment, branches kept ───────────────────────────
test('C1+C4+C5 a run that parks a ticket (exit 3) closes THAT ticket\'s open PR with a comment naming the run and why — the merged ticket\'s PR is untouched, the branch stays, journal + audit say it', async () => {
  const home = tmp(); const box = { closeCalls: 0 } as { d?: Dummy; closeCalls: number };
  const r = await runDummyLoop({ home, scenario: load('disagreement-parks'), options: { stallMs: 30 * MIN, maxPasses: 1500 }, wrap: spy(box) });
  assert.equal(r.result.exit, 3);
  assert.deepEqual([...r.result.report.merged], ['T2']);
  const w = r.world;
  const t1 = [...w.prs.values()].find((p) => p.ticket === 'T1')!, t2 = [...w.prs.values()].find((p) => p.ticket === 'T2')!;
  assert.equal(t1.state, 'closed', 'the parked ticket\'s PR is closed');
  assert.equal(t2.state, 'merged', 'the merged one is not touched');
  assert.equal(box.closeCalls, 1, 'one close, for T1 only');
  const c = closes(w);
  assert.equal(c.length, 1);
  assert.match(String(c[0].comment), /run disagreement-parks ended without merging this ticket \(disagreement: F1 stood open/, 'names the run and the reason');
  assert.match(String(c[0].comment), /branch .* is kept|The branch is kept/);
  assert.ok(w.branches.has(t1.branch), 'the branch is kept (never deleted)');
  assert.deepEqual(r.violations, []);
  const ev = journal(home, 'disagreement-parks');
  const ce = closeEv(ev);
  assert.equal(ce.length, 1);
  assert.deepEqual([ce[0].closed, ce[0].tickets, ce[0].failed, ce[0].exit, ce[0].step], [[t1.n], ['T1'], [], 3, 'finish']);
  assert.ok(r.log.some((l) => /1 open PR\(s\) closed, branches kept/.test(l)));
  const sum = summarize({ events: ev, tickets: [], bad: 0, run: 'x' } as never);
  assert.deepEqual(sum.closedPrs, { events: 1, closed: 1, failed: 0, reaped: 0 });
  assert.match(renderSummary(sum, 'S').join('\n'), /closed PRs\s+1 open PR\(s\) closed at the end, branches kept/);
  assert.equal(summarize({ events: ev.filter((e) => e.phase !== 'close-prs'), tickets: [], bad: 0, run: 'x' } as never).closedPrs, undefined, 'a journal without one prints no line');
});

test('C1 a loop that crashes (an unexpected throw) closes the open PRs of the unmerged tickets too, before the error goes on', async () => {
  const home = tmp(); const box = { closeCalls: 0 } as { d?: Dummy; closeCalls: number };
  let calls = 0; const w = spy(box);
  await assert.rejects(runDummyLoop({ home, scenario: plain({}, 'close-prs-crash'), options: { stallMs: 60 * MIN, maxPasses: 1500 }, wrap: (d) => { const x = w(d); return { ...x, sleep: async (ms: number) => { if ([...d.world.prs.values()].some((p) => p.state === 'open') && ++calls > 2) throw new Error('boom: the clock exploded'); return d.sleep(ms); } }; } }), /boom/);
  const world = box.d!.world;
  const open = [...world.prs.values()].filter((p) => p.state === 'open');
  assert.equal(open.length, 0, 'no PR left open');
  assert.ok(closes(world).length >= 1, 'at least one PR was open at the crash and is now closed');
  const ce = closeEv(journal(home, 'close-prs-crash'));
  assert.equal(ce.length, 1);
  assert.equal(ce[0].exit, 1);
  assert.match(String(ce[0].reason), /^crashed: boom/);
});

test('C1 a PR the forge cannot close is said (journal `failed`, log « COULD NOT CLOSE ») — the exit code stays the loop\'s, the other PRs are still closed', async () => {
  const home = tmp();
  const r = await runDummyLoop({ home, scenario: load('disagreement-parks'), options: { stallMs: 30 * MIN, maxPasses: 1500 }, wrap: (d) => ({ ...d, forge: { ...d.forge, async close() { throw new Error('gh pr close: HTTP 502'); } } }) });
  assert.equal(r.result.exit, 3);
  const ce = closeEv(journal(home, 'disagreement-parks'));
  assert.equal(ce.length, 1);
  assert.deepEqual([ce[0].closed, (ce[0].failed as number[]).length], [[], 1]);
  assert.ok(r.log.some((l) => /COULD NOT CLOSE #\d+/.test(l)));
  assert.deepEqual(summarize({ events: journal(home, 'disagreement-parks'), tickets: [], bad: 0, run: 'x' } as never).closedPrs, { events: 1, closed: 0, failed: 1, reaped: 0 });
});

// ── C3 nothing to close ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('C3 a run that merged everything (exit 0) closes nothing and journals nothing', async () => {
  const home = tmp(); const box = { closeCalls: 0 } as { d?: Dummy; closeCalls: number };
  const r = await runDummyLoop({ home, scenario: plain({}, 'close-prs-merged'), options: { stallMs: 60 * MIN, maxPasses: 1500 }, wrap: spy(box) });
  assert.equal(r.result.exit, 0);
  assert.equal(box.closeCalls, 0);
  assert.equal(closes(r.world).length, 0);
  assert.equal(closeEv(journal(home, 'close-prs-merged')).length, 0);
});

test('C3 a pause (exit 4) closes nothing: the run stays open and its PRs with it', async () => {
  const home = tmp(); const run = 'close-prs-pause';
  const d = buildDummy({ home, run, scenario: plain({}, run) });
  let paused = false; let closeCalls = 0;
  const fleet = { ...d.fleet, async start() { const r = await d.fleet.start(); if (!paused) { paused = true; updateLoopState(home, run, (cur) => pauseRun(cur!, { reason: 'same check red on 3 PRs', check: 'build', prs: [1, 2, 3] }, d.now())); } return r; } };
  const forge = { ...d.forge, async close(n: number, c?: string) { closeCalls++; return d.forge.close(n, c); } };
  const first = await runLoop({ home, run, caller: run, fleet, forge, git: d.git, now: d.now, sleep: d.sleep, log: () => {}, options: { ...DEFAULT_OPTIONS, plan: d.plan } });
  assert.equal(first.exit, 4);
  assert.equal(closeCalls, 0);
  assert.equal(closeEv(journal(home, run)).length, 0);
});

test('C3 the pure rule: exits 1, 2, 3 and the reaper (−1) close; 0 and 4 do not', () => {
  assert.deepEqual([-1, 0, 1, 2, 3, 4].map(exitClosesPrs), [true, false, true, true, true, false]);
});

test('C3 a PR a person already closed (or merged) is not closed again; a merged ticket\'s PR is never closed even when the forge still reads it open', async () => {
  const home = tmp(); const run = 'close-prs-unit';
  const d = buildDummy({ home, run, scenario: plain({}, run) });
  seed(home, run, d, (t) => ({ ...t, T1: { ...t.T1, pr: 11, status: 'parked', parked: { cause: 'situation', reason: 'stalled 30 min', at: '2026-12-07T00:00:00.000Z' }, branch: 'impl/T1' }, T2: { ...t.T2, pr: 12, status: 'merged', branch: 'impl/T2' } }));
  const asked: number[] = [], closed: number[] = [];
  const forge = { async prState(n: number) { asked.push(n); return { state: n === 11 ? ('closed' as const) : ('open' as const), head: 'h' }; }, async close(n: number) { closed.push(n); } };
  const r = await closeRunPrs({ home, run, at: d.now(), forge, step: 'finish' }, 3, 'stalled 30 min');
  assert.deepEqual([r.closed, r.failed, closed], [[], [], []]);
  assert.ok(!asked.includes(12), 'the merged ticket\'s PR is not even read');
  assert.equal(closeEv(journal(home, run)).length, 0, 'nothing closed, nothing said');
});

// ── C4 the comment ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('C4 closeComment names the run and the reason, says the branch is kept, and stays short', () => {
  const c = closeComment('bench-17', 'stalled 30 min: T3 waiting for CI', 'impl/T3');
  assert.match(c, /run bench-17 ended without merging this ticket \(stalled 30 min: T3 waiting for CI\)/);
  assert.match(c, /The branch impl\/T3 is kept/);
  assert.ok(closeComment('r', 'x\n'.repeat(500), null).length < 400);
});

test('C4 the live forge closes with `gh pr close <n> --comment <text> --repo <r>` and NEVER `--delete-branch`; a PR that is not open is left alone', async () => {
  const calls: string[][] = []; let state = 'OPEN';
  const forge = createLiveForge({ repo: 'o/r', gh: async (args) => { calls.push(args); return args[1] === 'view' ? { code: 0, stdout: JSON.stringify({ state }), stderr: '' } : { code: 0, stdout: '', stderr: '' }; } });
  await forge.close(7, 'Closed by the Orchestra loop: run r1 …');
  const close = calls.find((a) => a[1] === 'close')!;
  assert.deepEqual(close, ['pr', 'close', '7', '--comment', 'Closed by the Orchestra loop: run r1 …', '--repo', 'o/r']);
  assert.ok(!close.includes('--delete-branch'), 'the branch stays');
  calls.length = 0; state = 'MERGED'; await forge.close(7, 'x');
  assert.ok(!calls.some((a) => a[1] === 'close'), 'a merged PR is never closed');
  calls.length = 0; state = 'OPEN'; await forge.close(8);
  assert.deepEqual(calls.find((a) => a[1] === 'close'), ['pr', 'close', '8', '--repo', 'o/r'], 'a bare close stays bare');
});

// ── C2 the reaper ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const reaperFor = (home: string, live: Set<string>, now: number, forgeOf?: (run: string, repo: string | null) => Dummy['forge'] | null) => ({
  home, now: () => now, isLive: (id: string) => live.has(id), archive: async (id: string) => { live.delete(id); }, transcriptDirOf: (id: string) => `/t/${id}`, closeRun: () => {}, ...(forgeOf ? { forgeOf } : {}),
});
async function killedRun(run: string): Promise<{ home: string; live: Set<string>; beatAt: number; d: Dummy }> {
  const home = tmp(); const box = {} as { d?: Dummy }; let calls = 0;
  await assert.rejects(runDummyLoop({ home, scenario: plain({}, run), options: { stallMs: 60 * MIN, maxPasses: 1500 }, wrap: (d) => { box.d = d; return { ...d, sleep: async (ms: number) => { if ([...d.world.prs.values()].some((p) => p.state === 'open') && ++calls > 2) throw new LoopKilled('killed'); return d.sleep(ms); } }; } }), /killed/);
  return { home, live: new Set(membersOfRun(home, run).keys()), beatAt: Date.parse(readBeat(home, run)!.at), d: box.d! };
}

test('C2 a loop KILLED with PRs open: the host\'s reaper closes them with the `loop-dead` reason, journals it (step reaper), the audit counts it; a second look does nothing', async () => {
  const { home, live, beatAt, d } = await killedRun('close-prs-dead');
  const before = [...d.world.prs.values()].filter((p) => p.state === 'open');
  assert.ok(before.length >= 1, 'the killed loop left open PRs');
  const r = await reapDeadLoops(reaperFor(home, live, beatAt + LOOP_DEAD_MS + 60_000, () => d.forge));
  assert.deepEqual(r.map((x) => x.run), ['close-prs-dead']);
  assert.equal([...d.world.prs.values()].filter((p) => p.state === 'open').length, 0, 'every open PR closed');
  assert.equal(r[0].prs?.closed.length, before.length);
  const c = closes(d.world);
  assert.equal(c.length, before.length);
  assert.match(String(c[0].comment), /run close-prs-dead ended without merging this ticket \(loop-dead: no beat for 11 min\)/);
  for (const p of before) assert.ok(d.world.branches.has(p.branch), 'branch kept');
  const ce = closeEv(journal(home, 'close-prs-dead'));
  assert.equal(ce.length, 1);
  assert.deepEqual([ce[0].step, ce[0].exit, (ce[0].closed as number[]).length], ['reaper', -1, before.length]);
  const s = summarize({ run: 'r', file: 'f', events: journal(home, 'close-prs-dead'), bad: 0, tickets: [] });
  assert.equal(s.closedPrs?.reaped, 1);
  assert.match(renderSummary(s, 'RUN').join('\n'), /\(1 run\(s\) by the host's reaper\)/);
  assert.deepEqual(await reapDeadLoops(reaperFor(home, live, beatAt + 5 * LOOP_DEAD_MS, () => d.forge)), []);
  assert.equal(closeEv(journal(home, 'close-prs-dead')).length, 1);
});

test('C2 a host with no forge for the run (no checkout, no repo) still ends the run and releases its members — the PRs are simply not closed', async () => {
  const { home, live, beatAt, d } = await killedRun('close-prs-noforge');
  const r = await reapDeadLoops(reaperFor(home, live, beatAt + LOOP_DEAD_MS + 60_000, () => null));
  assert.equal(r.length, 1);
  assert.equal(live.size, 0);
  assert.equal(r[0].prs, undefined);
  assert.ok([...d.world.prs.values()].some((p) => p.state === 'open'));
});

// ── C6 a rerun reopens what the loop closed ────────────────────────────────────────────────────────────────────────────────────────────────
test('C6 the PR the loop closed at the end is reopened by a rerun even when a person\'s close of it was already reopened once (the « once per PR » counter is cleared)', async () => {
  const home = tmp(); const run = 'close-prs-rerun';
  const d = buildDummy({ home, run, scenario: plain({}, run) });
  seed(home, run, d, (t) => ({ ...t, T1: { ...t.T1, pr: 11, status: 'parked', parked: { cause: 'situation', reason: 'stalled 30 min', at: '2026-12-07T00:00:00.000Z' }, branch: 'impl/T1' } }), { replaced: { 'reopen:11': 1, 'reopen:99': 1 } });
  const forge = { async prState() { return { state: 'open' as const, head: 'h' }; }, async close() {} };
  const r = await closeRunPrs({ home, run, at: d.now(), forge, step: 'finish' }, 3, 'pass limit 10');
  assert.equal(r.closed.length, 1);
  assert.deepEqual(Object.keys(readLoopState(home, run)!.loop.replaced).filter((k) => k.startsWith('reopen:')), ['reopen:99'], 'only the closed PR\'s counter is cleared');
});
