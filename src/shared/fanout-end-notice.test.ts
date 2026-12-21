// #1014 — the Avis de fin de boucle: the agent that launched a Boucle gets ONE `status` mail when it stops for good. Rules, one mutant each (scripts/fanout-end-notice-mutants.mjs):
// N1 every end that is an end (exit 0 / 1 / 2 / 3, a killed loop the reaper ends, a Boucle différée stopped, the human's archive / delete, a `fanout run` refused before any loop) mails the PARENT from the Boucle, three lines · N2 a pause (4) is no end
// N3 no parent / a parent that is gone: no mail, no error, the end goes on · N4 once per end (an end then the reaper = one), a relaunch that ends again = a second · N5 the journal says it (`end-notice`), `fanout audit` shows it.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDummy, parseScenario, runDummyLoop, type Dummy, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { dispatchFanoutAcceptance, noticeOf, type AcceptanceHostDeps } from './fanout-acceptance-host.ts';
import { clearEndNotice, endNoticeFile, howText, noticeBody, noticeStopped, readEndNotice, sendEndNotice } from './fanout-loop-end-notice.ts';
import { DEFAULT_OPTIONS, runLoop } from './fanout-loop.ts';
import { LoopKilled } from './fanout-loop-kill.ts';
import { readBeat, updateLoopState, withLoop, writeBeat } from './fanout-loop-side.ts';
import { LOOP_DEAD_MS, membersOfRun, reapDeadLoops } from './fanout-loop-reaper.ts';
import { writeDeferred } from './fanout-loop-deferred.ts';
import { renderSummary, summarize } from './fanout-audit.ts';
import { newState, pauseRun } from './fanout-state.ts';
import { createLiveFleet } from './fanout-loop-live-fleet.ts';
import { runFanoutRun } from '../cli/fanout-run.ts';
import type { FanoutDeps } from '../cli/fanout-state.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-end-notice-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const MIN = 60_000;
const here = path.dirname(new URL(import.meta.url).pathname);
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(here, 'fanout-loop-scenarios', `${name}.json`), 'utf8')));
const plain = (run: string, faults: Record<string, unknown> = {}): Scenario => parseScenario({ version: 1, run, repo: { tickets: [{ id: 'T1', dependsOn: [], spec: 'spec/T1.md' }, { id: 'T2', dependsOn: [], spec: 'spec/T2.md' }] }, faults });
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const notices = (home: string, run: string): LoopEvent[] => journal(home, run).filter((e) => e.kind === 'end-notice');
const OPTS = { stallMs: 60 * MIN, maxPasses: 1500 };

interface World { posts: Array<{ to: string; sender: string; body: string }>; parent: string | null; postFails?: boolean; closed: string[] }
const world = (parent: string | null = 'launcher-ws'): World => ({ posts: [], parent, closed: [] });
/** The host as the app wires it, with a fake bus: `parentOf` = the launcher (null = none), `post` = the status mail. */
const hostDeps = (home: string, w: World): AcceptanceHostDeps => ({
  home, now: () => new Date().toISOString(), isWorkspace: () => true, isLive: () => false, archive: async () => undefined, closeRun: (r: string) => { w.closed.push(r); }, reopenRun: () => undefined, repoPath: () => undefined, spawn: async () => ({ ok: false }),
  parentOf: () => w.parent, post: (m: { to: string; sender: string; body: string }) => { if (w.postFails) throw new Error('the bus is not open'); w.posts.push(m); }, vouches: () => true,
} as unknown as AcceptanceHostDeps);
const ask = (home: string, w: World, run: string, o: Record<string, unknown>) => dispatchFanoutAcceptance({ run, from: run, key: 'k', ...o }, hostDeps(home, w));
/** The loop's fleet whose `endRun` is the REAL host op (`end`, exit + reason as the live fleet sends them). */
const asHost = (home: string, w: World, run: string) => (d: Dummy): Dummy => ({ ...d, fleet: { ...d.fleet, async endRun(how?: { exit: number; reason: string }) { const out = await d.fleet.endRun!(how); await ask(home, w, run, { op: 'end', ...(how ? { exit: how.exit, reason: how.reason } : {}) }); return out; } } });

// ── N1 every end that is an end mails the launcher ───────────────────────────────────────────────────────────────────────────────────────
test('N1 a Boucle that merges everything (exit 0): ONE status mail from the Boucle to its parent, three lines — how it ended, merged / parked, the audit command', async () => {
  const home = tmp(); const w = world();
  const r = await runDummyLoop({ home, scenario: plain('n1-merged'), options: OPTS, wrap: asHost(home, w, 'n1-merged') });
  assert.equal(r.result.exit, 0);
  assert.equal(w.posts.length, 1);
  assert.equal(w.posts[0].to, 'launcher-ws');
  assert.equal(w.posts[0].sender, 'n1-merged', 'from the Boucle itself');
  const lines = w.posts[0].body.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Boucle n1-merged ended: every ticket merged\.$/);
  assert.match(lines[1], /^Merged 2 \(T1, T2\) · parked 0\.$/);
  assert.equal(lines[2], 'Detail: orchestra fanout audit n1-merged');
  assert.deepEqual(w.closed, ['n1-merged'], 'the end itself went on: the run is closed on the bus');
});

test('N1 a Boucle that ends with a parked ticket (exit 3) says which ticket and why', async () => {
  const home = tmp(); const w = world();
  const r = await runDummyLoop({ home, run: 'n1-parked', scenario: load('disagreement-parks'), options: { stallMs: 30 * MIN, maxPasses: 1500 }, wrap: asHost(home, w, 'n1-parked') });
  assert.equal(r.result.exit, 3);
  assert.equal(w.posts.length, 1);
  const [l1, l2] = w.posts[0].body.split('\n');
  assert.match(l1, /ended: ended with at least one parked ticket\./);
  assert.match(l2, /parked 1 \([A-Za-z0-9-]+: .+\)/, 'the parked ticket and its reason');
  assert.doesNotMatch(l2, /parked 0/);
});

test('N1 the exits 1 (could not run) and 2 (refused) the loop reports through the host op `end` each mail once, with their reason', async () => {
  const home = tmp(); const w = world();
  const one = await ask(home, w, 'n1-exit1', { op: 'end', exit: 1, reason: 'boom: the clock exploded' });
  assert.equal((one as { ok: boolean }).ok, true);
  assert.match(w.posts[0].body, /^Boucle n1-exit1 ended: could not run to the end \(boom: the clock exploded\)\./);
  await ask(home, w, 'n1-exit2', { op: 'end', exit: 2, reason: '[run-repo] cannot tell which GitHub repository this workspace targets' });
  assert.match(w.posts[1].body, /^Boucle n1-exit2 ended: refused \(\[run-repo\] cannot tell/);
  await ask(home, w, 'n1-exit1b', { op: 'end', exit: 1, reason: 'all-settled' });
  assert.match(w.posts[2].body, /ended: could not run to the end \(all-settled\)/, 'the reason is said as the loop gave it');
  assert.equal(w.posts.length, 3);
});

test('N1 a loop that CRASHES (an unexpected throw) tells its launcher too, through the same end', async () => {
  const home = tmp(); const w = world(); let calls = 0;
  const wrap = (d: Dummy): Dummy => { const h = asHost(home, w, 'n1-crash')(d); return { ...h, sleep: async (ms: number) => { if ([...d.world.prs.values()].some((p) => p.state === 'open') && ++calls > 2) throw new Error('boom: the clock exploded'); return d.sleep(ms); } }; };
  await assert.rejects(runDummyLoop({ home, scenario: plain('n1-crash'), options: OPTS, wrap }), /boom/);
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].body, /ended: could not run to the end \(crashed: boom/);
});

test('N1 a killed loop: nothing was told at the exit; the host\'s reaper ends the run and tells the launcher ONCE — a second look says nothing more', async () => {
  const home = tmp(); const w = world(); let calls = 0;
  await assert.rejects(runDummyLoop({ home, scenario: plain('n1-dead'), options: OPTS, wrap: (d) => ({ ...d, sleep: async (ms: number) => { if ([...d.world.prs.values()].some((p) => p.state === 'open') && ++calls > 2) throw new LoopKilled('killed'); return d.sleep(ms); } }) }));
  assert.equal(w.posts.length, 0, 'a SIGKILL runs no end of its own');
  const live = new Set(membersOfRun(home, 'n1-dead').keys());
  const beatAt = Date.parse(readBeat(home, 'n1-dead')!.at);
  const reap = (now: number) => reapDeadLoops({ home, now: () => now, isLive: (id: string) => live.has(id), archive: async (id: string) => { live.delete(id); }, closeRun: () => undefined, notice: noticeOf(hostDeps(home, w)) });
  const r = await reap(beatAt + LOOP_DEAD_MS + MIN);
  assert.equal(r.length, 1);
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].body, /^Boucle n1-dead ended: its loop died \(no beat for 11 min\) — the host ended the run\./);
  assert.equal((await reap(beatAt + 5 * LOOP_DEAD_MS)).length, 0);
  assert.equal(w.posts.length, 1, 'once');
});

test('N1 a Boucle DIFFÉRÉE killed while it waits (a beat and a deferred.json, no state yet): the reaper tells the launcher once — « nothing of the vague had started »', async () => {
  const home = tmp(); const w = world(); const run = 'n1-deferred';
  writeDeferred(home, run, { notBefore: '2099-01-01T00:00:00.000Z', afterClosed: [], since: '2026-12-21T09:00:00.000Z' });
  writeBeat(home, run, '2026-12-21T09:00:00.000Z');
  const reap = (now: number) => reapDeadLoops({ home, now: () => now, isLive: () => false, archive: async () => undefined, closeRun: (r: string) => { w.closed.push(r); }, notice: noticeOf(hostDeps(home, w)) });
  const t0 = Date.parse('2026-12-21T09:00:00.000Z');
  assert.equal((await reap(t0 + 5 * MIN)).length, 0, 'still beating enough: not dead');
  assert.equal((await reap(t0 + LOOP_DEAD_MS + MIN)).length, 1);
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].body, /ended: its loop died while waiting for its conditions \(no beat for 11 min\) — nothing of the vague had started\./);
  assert.match(w.posts[0].body.split('\n')[1], /^No ticket merged or parked\.$/);
  assert.equal((await reap(t0 + 9 * LOOP_DEAD_MS)).length, 0);
  assert.equal(w.posts.length, 1);
  assert.deepEqual(w.closed, [], 'the bus run is NOT closed: a relaunched Boucle différée never reopens one (no state, no `begin`)');
});

test('N1 a RELEASED deferral (the vague has started) with no state yet is not « waiting »: the reaper leaves it alone', async () => {
  const home = tmp(); const w = world(); const run = 'n1-released';
  writeDeferred(home, run, { notBefore: null, afterClosed: [965], since: '2026-12-21T09:00:00.000Z', released: '2026-12-21T09:10:00.000Z' });
  writeBeat(home, run, '2026-12-21T09:10:00.000Z');
  const r = await reapDeadLoops({ home, now: () => Date.parse('2026-12-21T12:00:00.000Z'), isLive: () => false, archive: async () => undefined, notice: noticeOf(hostDeps(home, w)) });
  assert.equal(r.length, 0);
  assert.equal(w.posts.length, 0);
});

test('N1 the human archiving or deleting a RUNNING Boucle: one mail saying who stopped it; a Boucle that waits for its conditions says so; the reaper that finds the dead loop afterwards says nothing more', async () => {
  const home = tmp(); const w = world();
  const deps = { home, now: () => new Date().toISOString(), parentOf: () => w.parent, post: (m: { to: string; sender: string; body: string }) => { w.posts.push(m); } };
  // a running Boucle with a state: archived
  const d = buildDummy({ home, run: 'n1-archived', scenario: plain('n1-archived') });
  await assert.rejects(runLoopUntilKilled(home, 'n1-archived', d));
  assert.equal(noticeStopped(deps, 'n1-archived', { by: 'archived', wasRunning: true }), 'sent');
  assert.equal(w.posts.length, 1);
  assert.match(w.posts[0].body, /^Boucle n1-archived ended: stopped by the human \(archived\) before the end of the vague\./);
  const live = new Set(membersOfRun(home, 'n1-archived').keys());
  const beatAt = Date.parse(readBeat(home, 'n1-archived')!.at);
  assert.equal((await reapDeadLoops({ home, now: () => beatAt + LOOP_DEAD_MS + MIN, isLive: (id) => live.has(id), archive: async (id) => { live.delete(id); }, notice: noticeOf(hostDeps(home, w)) })).length, 1, 'the dead loop is still ended');
  assert.equal(w.posts.length, 1, 'but its launcher was told already');
  // a Boucle différée, deleted while it waits
  writeDeferred(home, 'n1-wait', { notBefore: '2099-01-01T00:00:00.000Z', afterClosed: [], since: '2026-12-21T09:00:00.000Z' });
  writeBeat(home, 'n1-wait', '2026-12-21T09:00:00.000Z');
  assert.equal(noticeStopped(deps, 'n1-wait', { by: 'deleted', wasRunning: true }), 'sent');
  assert.match(w.posts[1].body, /ended: stopped by the human \(deleted\) while still waiting for its conditions — nothing of the vague had started\./);
});

test('N2 a Boucle whose command was NOT running (finished, paused, never started), or whose loop already said its end, has nothing to tell when the human archives it', async () => {
  const home = tmp(); const w = world();
  const deps = { home, now: () => new Date().toISOString(), parentOf: () => w.parent, post: (m: { to: string; sender: string; body: string }) => { w.posts.push(m); } };
  const d = buildDummy({ home, run: 'n2-idle', scenario: plain('n2-idle') });
  await assert.rejects(runLoopUntilKilled(home, 'n2-idle', d));
  assert.equal(noticeStopped(deps, 'n2-idle', { by: 'archived', wasRunning: false }), null, 'its process was not running');
  assert.equal(noticeStopped(deps, 'n2-no-dir', { by: 'archived', wasRunning: true }), null, 'a no-agent workspace that is no Boucle (no run directory)');
  updateLoopState(home, 'n2-idle', (cur) => withLoop(cur!, { ...cur!.loop, ended: { at: '2026-12-21T10:00:00.000Z', exit: 0, members: [] } }));
  assert.equal(noticeStopped(deps, 'n2-idle', { by: 'archived', wasRunning: true }), null, 'its end was told by the loop');
  assert.equal(w.posts.length, 0);
});

async function runLoopUntilKilled(home: string, run: string, d: Dummy): Promise<unknown> {
  let n = 0;
  return runLoop({ home, run, caller: run, fleet: d.fleet, forge: d.forge, git: d.git, now: d.now, sleep: async (ms) => { if (++n > 3) throw new LoopKilled('killed'); return d.sleep(ms); }, log: () => undefined, options: { ...DEFAULT_OPTIONS, plan: d.plan } });
}

// ── N1 a `fanout run` refused before any loop exists ─────────────────────────────────────────────────────────────────────────────────────
const cliDeps = (home: string, vouched: string | null, env: Record<string, string> = {}): FanoutDeps => ({ env: { ORCHESTRA_HOME: home, ORCHESTRA_SESSION_KEY: 'k', ...env }, cwd: '/', runner: () => ({ code: 1, stdout: '', stderr: '' }), now: () => '2026-12-21T10:00:00.000Z', readStdin: () => '', vouchedCaller: vouched });

test('N1 a `fanout run` refused before the loop starts (SeatRefusal, exit 2; FanoutStateError, exit 1) tells the launcher itself, naming the refusal — through the host op `notice`', async () => {
  const home = tmp(); const w = world(); const calls: Array<Record<string, unknown>> = [];
  const host = async (b: Record<string, unknown>) => { calls.push(b); return { ...(await dispatchFanoutAcceptance(b, hostDeps(home, w))) } as Record<string, unknown>; };
  const r = await runFanoutRun(['--ci-wait-min', 'soon', '--tickets', 'A'], cliDeps(home, 'boucle-x'), host);
  assert.equal(r.code, 2);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0].op, calls[0].run, calls[0].from], ['notice', 'boucle-x', 'boucle-x']);
  assert.equal(w.posts.length, 1);
  assert.equal(w.posts[0].sender, 'boucle-x');
  assert.match(w.posts[0].body.split('\n')[0], /^Boucle boucle-x ended: refused before it started \(\[run-ci-wait-min\] --ci-wait-min must be a whole number/);
  const r1 = await runFanoutRun(['stray'], cliDeps(home, 'boucle-y'), host);
  assert.equal(r1.code, 1);
  assert.match(w.posts[1].body, /^Boucle boucle-y ended: refused before it started \(unexpected argument stray/);
});

test('N1 …and says nothing when nobody vouched the caller, when there is no host route, or for the dummy `--scenario` (it never touches a real workspace)', async () => {
  const home = tmp(); const calls: Array<Record<string, unknown>> = [];
  const host = async (b: Record<string, unknown>) => { calls.push(b); return { ok: true }; };
  await runFanoutRun(['--ci-wait-min', 'soon'], cliDeps(home, null), host);
  await runFanoutRun(['--ci-wait-min', 'soon'], cliDeps(home, 'boucle-x'), undefined);
  await runFanoutRun(['--ci-wait-min', 'soon', '--scenario', 'nope.json'], cliDeps(home, 'boucle-x'), host);
  assert.deepEqual(calls, []);
});

test('N1 a refusal whose notice the host cannot send (host down) never changes the refusal: same exit, same text', async () => {
  const home = tmp();
  const r = await runFanoutRun(['--ci-wait-min', 'soon'], cliDeps(home, 'boucle-x'), async () => { throw new Error('socket closed'); });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^\[run-ci-wait-min\]/);
});

test('N1 the host op `notice` is the run\'s coordinator\'s: an unvouched caller sends nothing', async () => {
  const home = tmp(); const w = world();
  const deps = { ...hostDeps(home, w), vouches: () => false } as AcceptanceHostDeps;
  const r = await dispatchFanoutAcceptance({ op: 'notice', run: 'boucle-x', from: 'boucle-x', key: 'bad', reason: 'x' }, deps);
  assert.equal(r.ok, false);
  assert.equal(w.posts.length, 0);
});

test('N1 the LIVE fleet\'s `endRun` tells the host op how the loop ended — the exit code and its reason, bounded — and the host op answers with the notice sent from them', async () => {
  const home = tmp(); const w = world(); const sent: Array<Record<string, unknown>> = [];
  const host = async (b: Record<string, unknown>) => { sent.push(b); return { ...(await dispatchFanoutAcceptance(b, hostDeps(home, w))) } as Record<string, unknown>; };
  const fleet = await createLiveFleet({ run: 'n1-live', caller: 'n1-live', key: 'k', cli: async () => ({ code: 0, stdout: '{}', stderr: '' }), host, readState: () => ({ tickets: {} }) as never });
  await fleet.endRun!({ exit: 3, reason: `stalled ${'x'.repeat(900)}` });
  const end = sent.find((b) => b.op === 'end')!;
  assert.equal(end.exit, 3);
  assert.ok(String(end.reason).startsWith('stalled xxx') && String(end.reason).length <= 300);
  assert.match(w.posts[0].body, /^Boucle n1-live ended: ended with at least one parked ticket\./);
});

// ── N2 a pause is no end ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('N2 a pause (exit 4) sends nothing — the run stays open and its launcher hears when it really ends', async () => {
  const home = tmp(); const w = world(); const run = 'n2-pause';
  const d = asHost(home, w, run)(buildDummy({ home, run, scenario: plain(run) }));
  let paused = false;
  const fleet = { ...d.fleet, async start() { const r = await d.fleet.start(); if (!paused) { paused = true; updateLoopState(home, run, (cur) => pauseRun(cur!, { reason: 'same check red on 3 PRs', check: 'build', prs: [1, 2, 3] }, d.now())); } return r; } };
  const first = await runLoop({ home, run, caller: run, fleet, forge: d.forge, git: d.git, now: d.now, sleep: d.sleep, log: () => undefined, options: { ...DEFAULT_OPTIONS, plan: d.plan } });
  assert.equal(first.exit, 4);
  assert.equal(w.posts.length, 0);
  assert.equal(notices(home, run).length, 0);
  assert.equal(readEndNotice(home, run), null);
});

// ── N3 nobody to tell ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('N3 no launcher (launched by the human, detached, or its parent archived / deleted): no mail, no error, the end goes on unchanged — and the journal says « no-recipient »', async () => {
  const home = tmp(); const w = world(null);
  const r = await runDummyLoop({ home, scenario: plain('n3-orphan'), options: OPTS, wrap: asHost(home, w, 'n3-orphan') });
  assert.equal(r.result.exit, 0);
  assert.equal(w.posts.length, 0);
  assert.deepEqual(w.closed, ['n3-orphan'], 'the run is closed on the bus all the same');
  const n = notices(home, 'n3-orphan');
  assert.equal(n.length, 1);
  assert.deepEqual([n[0].outcome, n[0].to], ['no-recipient', undefined]);
  await ask(home, w, 'n3-orphan', { op: 'end', exit: 0, reason: 'all-settled' }); // the same end seen again: nobody to tell, said once
  assert.equal(notices(home, 'n3-orphan').length, 1);
});

test('N3 a bus that refuses the mail never holds up the end: the host op still answers ok with its members, the journal says « failed », and the NEXT look at this end (the reaper) tries again', async () => {
  const home = tmp(); const w = world(); w.postFails = true;
  const r = await ask(home, w, 'n3-busdown', { op: 'end', exit: 3, reason: 'parked' }) as { ok: boolean; closed: boolean };
  assert.deepEqual([r.ok, r.closed], [true, true]);
  assert.deepEqual(notices(home, 'n3-busdown').map((e) => e.outcome), ['failed']);
  assert.equal(readEndNotice(home, 'n3-busdown'), null, 'no mark: nobody was told');
  w.postFails = false;
  await ask(home, w, 'n3-busdown', { op: 'end', exit: 3, reason: 'parked' });
  assert.equal(w.posts.length, 1);
});

// ── N4 once per end ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('N4 an end, then the same end seen again (the host op twice, the reaper): ONE mail; a relaunch that ends again: a second', async () => {
  const home = tmp(); const w = world(); const run = 'n4-once';
  await ask(home, w, run, { op: 'end', exit: 3, reason: 'parked' });
  await ask(home, w, run, { op: 'end', exit: 3, reason: 'parked' });
  assert.equal(w.posts.length, 1);
  assert.equal(readEndNotice(home, run)?.outcome, 'sent');
  assert.equal(journal(home, run).filter((e) => e.kind === 'end-notice').length, 1);
  // the launch starts again: its loop (or its CLI) clears the mark…
  clearEndNotice(home, run);
  await ask(home, w, run, { op: 'end', exit: 0, reason: 'all-settled' });
  assert.equal(w.posts.length, 2);
  assert.match(w.posts[1].body, /ended: every ticket merged/);
});

test('N4 `runLoop` itself clears the mark when it starts again, so the relaunch\'s end is a new end (the CLI does the same before a refusal can come)', async () => {
  const home = tmp(); const run = 'n4-relaunch';
  fs.mkdirSync(path.dirname(endNoticeFile(home, run)), { recursive: true });
  fs.writeFileSync(endNoticeFile(home, run), JSON.stringify({ at: '2026-12-21T09:00:00.000Z', outcome: 'sent', to: 'launcher-ws' }));
  const d = buildDummy({ home, run, scenario: plain(run) });
  await assert.rejects(runLoopUntilKilled(home, run, d));
  assert.equal(readEndNotice(home, run), null);
  // the CLI: a launch refused before the loop clears the stale mark too, so ITS refusal is told
  const w = world();
  fs.mkdirSync(path.dirname(endNoticeFile(home, 'boucle-z')), { recursive: true });
  fs.writeFileSync(endNoticeFile(home, 'boucle-z'), JSON.stringify({ at: '2026-12-21T09:00:00.000Z', outcome: 'sent', to: 'launcher-ws' }));
  await runFanoutRun(['--ci-wait-min', 'soon'], cliDeps(home, 'boucle-z'), async (b) => ({ ...(await dispatchFanoutAcceptance(b, hostDeps(home, w))) } as Record<string, unknown>));
  assert.equal(w.posts.length, 1);
});

// ── N5 the journal and the audit ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test('N5 the journal records the notice (sent / no-recipient) as a typed `end-notice` event and `fanout audit` shows it', async () => {
  const home = tmp(); const w = world();
  await runDummyLoop({ home, scenario: plain('n5-sent'), options: OPTS, wrap: asHost(home, w, 'n5-sent') });
  const ev = notices(home, 'n5-sent');
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].outcome, ev[0].to, ev[0].how, ev[0].step], ['sent', 'launcher-ws', 'exit', 'notice']);
  const sum = summarize({ run: 'n5-sent', file: 'f', events: journal(home, 'n5-sent'), bad: 0, tickets: [] });
  assert.deepEqual(sum.endNotice, { total: 1, sent: 1, noRecipient: 0, failed: 0, to: 'launcher-ws' });
  assert.match(renderSummary(sum, 'RUN').join('\n'), /end notice\s+sent to launcher-ws/);
  const none = summarize({ run: 'n5-none', file: 'f', events: [{ kind: 'end-notice', reason: 'no-recipient', outcome: 'no-recipient', how: 'exit', ts: '2026-12-21T10:00:00.000Z', pass: null, step: 'notice' }], bad: 0, tickets: [] });
  assert.deepEqual(none.endNotice, { total: 1, sent: 0, noRecipient: 1, failed: 0, to: null });
  assert.match(renderSummary(none, 'RUN').join('\n'), /end notice\s+no launcher to tell/);
  assert.equal(summarize({ run: 'x', file: 'f', events: [], bad: 0, tickets: [] }).endNotice, undefined, 'a journal without one prints no line');
});

// ── the text ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('the body is three lines whatever the run: a reason with newlines or a long list of tickets stays three lines and bounded', () => {
  const body = noticeBody('r', { kind: 'refused', reason: `line one\nline two ${'x'.repeat(900)}` }, { merged: Array.from({ length: 3 }, (_, i) => `M${i}`), parked: [{ ticket: 'P1', reason: `a\nb ${'y'.repeat(400)}` }] });
  assert.equal(body.split('\n').length, 3);
  assert.ok(body.length < 1200, `bounded (${body.length})`);
  assert.match(howText({ kind: 'stopped', by: 'deleted' }), /deleted/);
  assert.equal(sendEndNotice({ home: tmp(), now: () => 'x', parentOf: () => null, post: () => undefined }, 'r', { kind: 'exit', exit: 0, reason: '' }), 'no-recipient');
});
