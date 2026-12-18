// #977 — a Boucle DIFFÉRÉE: `fanout run --not-before <date> --after-closed <issue,…>` holds the start (no plan agent, no member, no PR) until every condition holds, journals the wait (`deferred` start / check / release),
// survives a kill (the conditions live in the run directory), and `fanout audit` shows the wait and its length. Mutants: scripts/fanout-deferred-mutants.mjs.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { LoopKilled } from './fanout-loop-kill.ts';
import { deferredFile, parseAfterClosed, parseNotBefore, readDeferred, waitingText } from './fanout-loop-deferred.ts';
import { renderSummary, summarize } from './fanout-audit.ts';

const here = path.dirname(new URL(import.meta.url).pathname);
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-deferred-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const MIN = 60_000, H = 60 * MIN;
const EPOCH = Date.parse('2026-01-01T00:00:00Z'); // the dummy world's clock starts here
const iso = (ms: number): string => new Date(EPOCH + ms).toISOString();
const plain = (faults: Record<string, unknown> = {}): Scenario => parseScenario({ version: 1, run: 'deferred', repo: { tickets: [{ id: 'T1', dependsOn: [], spec: 'spec/T1.md' }, { id: 'T2', dependsOn: ['T1'], spec: 'spec/T2.md' }] }, faults: { viaPlanner: true, ...faults } });
const OPTS = { stallMs: 60 * MIN, maxPasses: 1500 };
const journal = (home: string, run: string): LoopEvent[] => readEvents(eventsFile(home, run)).events;
const deferred = (ev: LoopEvent[], phase?: string): LoopEvent[] => ev.filter((e) => e.kind === 'deferred' && (phase === undefined || e.phase === phase));
const go = async (sc: Scenario, options: Record<string, unknown>, home = tmp()) => { const r = await runDummyLoop({ home, scenario: sc, options: { ...OPTS, ...options } }); return { r, home, ev: journal(home, sc.run!), world: r.world.events }; };
const at = (e: LoopEvent): number => Date.parse(e.ts);
/** every effect of the vague that must NOT exist while the Boucle waits */
const VAGUE_EFFECTS = ['plan-agent-spawn', 'spawn', 'pr-open', 'review-spawn', 'merge'];
const firstEffect = (world: Array<{ t: number; ev: string }>): number | null => { const x = world.filter((w) => VAGUE_EFFECTS.includes(w.ev) || w.ev.startsWith('spawn')); return x.length ? Math.min(...x.map((w) => w.t)) : null; };

test('H1 --not-before: no plan agent, no member, no PR before the date; the release is AT the date (not a poll later); the run then goes to its end', async () => {
  const NB = 3 * H + 2 * MIN; // not a multiple of the 5-min check: the release must be AT the date
  const { r, ev, world } = await go(plain(), { notBefore: iso(NB) });
  assert.equal(r.result.exit, 0, `${r.result.reason ?? ''} ${JSON.stringify(r.result.report.parked)}`);
  assert.deepEqual([...r.result.report.merged].sort(), ['T1', 'T2']);
  const rel = deferred(ev, 'release');
  assert.equal(rel.length, 1);
  assert.equal(rel[0].ts, iso(NB), 'released the moment the date is reached');
  const first = firstEffect(world as never);
  assert.ok(first !== null && first >= EPOCH + NB, `the first effect of the vague (${first === null ? 'none' : new Date(first).toISOString()}) is at or after the date`);
  assert.ok(ev.filter((e) => e.kind === 'plan' || e.kind === 'start').every((e) => at(e) >= EPOCH + NB), 'no plan / start event journaled before the release');
  const start = deferred(ev, 'start');
  assert.equal(start.length, 1);
  assert.equal(start[0].notBefore, iso(NB));
  const checks = deferred(ev, 'check');
  assert.ok(checks.length >= 3, `each check is journaled (${checks.length})`);
  assert.ok(checks.every((c, k) => k === 0 || at(c) - at(checks[k - 1]) <= 5 * MIN), 'a check at least every 5 minutes');
  assert.ok(at(rel[0]) - EPOCH >= NB && Number(rel[0].waitedMs) >= NB, 'the release says how long it waited');
});

test('H2 --after-closed: the hold lasts until the issue is CLOSED (read every 5 min); an issue that never closes never starts the vague, and the stall clock does not run', async () => {
  const closes = await go(plain({ issueClosedAt: { '965': 2 * H } }), { afterClosed: [965] });
  assert.equal(closes.r.result.exit, 0);
  const rel = deferred(closes.ev, 'release')[0];
  assert.ok(at(rel) >= EPOCH + 2 * H && at(rel) < EPOCH + 2 * H + 5 * MIN + 1, `released on the first check after the close (${rel.ts})`);
  assert.ok((firstEffect(closes.world as never) ?? 0) >= EPOCH + 2 * H, 'nothing before the close');
  assert.deepEqual(deferred(closes.ev, 'check')[0].open, [965]);
  // never closes: the loop is killed by the test's own sleep budget, with NOTHING spawned
  const home = tmp();
  let sleeps = 0;
  await assert.rejects(runDummyLoop({ home, scenario: plain({ issueClosedAt: {} }), options: { ...OPTS, afterClosed: [965] }, wrap: (d) => ({ ...d, sleep: async (ms: number) => { if (++sleeps > 60) throw new LoopKilled('enough'); return d.sleep(ms); } }) }), /enough/);
  const ev = journal(home, 'deferred');
  assert.equal(deferred(ev, 'release').length, 0);
  assert.ok(deferred(ev, 'check').length >= 50, 'it kept checking for 5 hours with a 60-minute stall bound');
  assert.equal(ev.filter((e) => e.kind === 'end').length, 0, 'the wait is never read as a stall');
});

test('H3 both conditions: every one must hold — the date first or the issue first, the later one releases', async () => {
  const dateLast = await go(plain({ issueClosedAt: { '965': 30 * MIN } }), { notBefore: iso(H), afterClosed: [965] });
  assert.equal(deferred(dateLast.ev, 'release')[0].ts, iso(H));
  const issueLast = await go(plain({ issueClosedAt: { '965': 2 * H } }), { notBefore: iso(H), afterClosed: [965] });
  assert.ok(at(deferred(issueLast.ev, 'release')[0]) >= EPOCH + 2 * H);
  const two = await go(plain({ issueClosedAt: { '965': H, '966': 90 * MIN } }), { afterClosed: [965, 966] });
  assert.ok(at(deferred(two.ev, 'release')[0]) >= EPOCH + 90 * MIN, 'two issues: both closed');
  assert.deepEqual(deferred(two.ev, 'check').find((c) => at(c) >= EPOCH + 70 * MIN)!.open, [966], 'a check says which issue is still open');
});

test('H4 a kill then a restart resumes waiting on the SAME conditions (flags not repeated), and a release is never re-waited', async () => {
  const home = tmp();
  const sc = plain({ issueClosedAt: { '965': 2 * H } });
  let sleeps = 0;
  await assert.rejects(runDummyLoop({ home, scenario: sc, options: { ...OPTS, notBefore: iso(H), afterClosed: [965] }, wrap: (d) => ({ ...d, sleep: async (ms: number) => { if (++sleeps > 3) throw new LoopKilled('killed'); return d.sleep(ms); } }) }), /killed/);
  const saved = readDeferred(home, 'deferred')!;
  assert.deepEqual({ nb: saved.notBefore, ac: saved.afterClosed, released: saved.released }, { nb: iso(H), ac: [965], released: undefined });
  assert.ok(fs.existsSync(deferredFile(home, 'deferred')));
  // restarted by the same command line minus nothing it needs: NO flags at all — the conditions come from the run
  const again = await runDummyLoop({ home, scenario: sc, options: OPTS });
  assert.equal(again.result.exit, 0, again.result.reason);
  const ev = journal(home, 'deferred');
  assert.equal(deferred(ev, 'start').length, 2);
  assert.equal(deferred(ev, 'start')[1].resumed, true);
  assert.equal(deferred(ev, 'release').length, 1);
  assert.ok((firstEffect(again.world.events as never) ?? 0) >= EPOCH + 2 * H - 0, 'the restarted loop spawned nothing before the issue closed (its own clock restarted at the epoch: it waited the whole 2 h)');
  assert.ok(readDeferred(home, 'deferred')!.released, 'the release is recorded in the run');
  // a third start (the same command again): the vague exists, nothing is waited for
  const third = await runDummyLoop({ home, scenario: sc, options: OPTS });
  assert.equal(deferred(journal(home, 'deferred'), 'check').length, deferred(ev, 'check').length, 'no new check: a released Boucle starts at once');
  assert.ok(third.result.exit === 0 || third.result.exit === 3);
});

test('H5 restarted with OTHER conditions than the ones it holds: refused [run-deferred-changed] — never silently replaced', async () => {
  const home = tmp();
  let sleeps = 0;
  await assert.rejects(runDummyLoop({ home, scenario: plain(), options: { ...OPTS, notBefore: iso(5 * H) }, wrap: (d) => ({ ...d, sleep: async (ms: number) => { if (++sleeps > 2) throw new LoopKilled('killed'); return d.sleep(ms); } }) }), /killed/);
  const r = await runDummyLoop({ home, scenario: plain(), options: { ...OPTS, notBefore: iso(9 * H) } });
  assert.equal(r.result.exit, 2);
  assert.match(r.result.reason ?? '', /\[run-deferred-changed\]/);
  assert.equal(firstEffect(r.world.events as never), null, 'nothing spawned');
});

test('H6 --after-closed on a forge that cannot read an issue is refused [run-after-closed] before anything starts (never read as « closed » or ignored)', async () => {
  const r = await runDummyLoop({ home: tmp(), scenario: plain(), options: { ...OPTS, afterClosed: [965] } });
  assert.equal(r.result.exit, 2);
  assert.match(r.result.reason ?? '', /\[run-after-closed\]/);
  assert.equal(firstEffect(r.world.events as never), null);
});

test('H8 an issue the forge cannot read is NOT « closed »: the Boucle keeps waiting and the check says which one it could not read', async () => {
  const home = tmp();
  let sleeps = 0;
  await assert.rejects(runDummyLoop({ home, scenario: plain({ issueClosedAt: {} }), options: { ...OPTS, afterClosed: [965] }, wrap: (d) => ({ ...d, forge: { ...d.forge, issueState: async () => null }, sleep: async (ms: number) => { if (++sleeps > 6) throw new LoopKilled('enough'); return d.sleep(ms); } }) }), /enough/);
  const ev = journal(home, 'deferred');
  assert.equal(deferred(ev, 'release').length, 0);
  assert.deepEqual(deferred(ev, 'check')[0].unreadable, [965]);
});

test('H7 no condition = today: no `deferred` event, no deferred.json', async () => {
  const { r, ev, home } = await go(plain(), {});
  assert.equal(r.result.exit, 0);
  assert.equal(deferred(ev).length, 0);
  assert.equal(fs.existsSync(deferredFile(home, 'deferred')), false);
});

test('A1 `fanout audit` shows the wait and its length', async () => {
  const { ev, r } = await go(plain({ issueClosedAt: { '965': 2 * H } }), { notBefore: iso(H), afterClosed: [965] });
  const s = summarize({ run: 'deferred', file: 'events.jsonl', events: ev, bad: 0, tickets: [] });
  assert.ok(s.deferred, 'the summary carries the deferral');
  assert.equal(s.deferred!.released, true);
  assert.equal(s.deferred!.checks, deferred(ev, 'check').length);
  assert.ok(s.deferred!.waitedMs >= 2 * H && s.deferred!.waitedMs < 2 * H + 6 * MIN, `waited ${s.deferred!.waitedMs}`);
  const text = renderSummary(s, 'run').join('\n');
  assert.match(text, /deferred +waited 12\d min/, text);
  assert.match(text, /#965/);
  assert.equal(summarize({ run: 'x', file: 'e', events: [], bad: 0, tickets: [] }).deferred, undefined, 'a run that never waited prints no line');
  assert.equal(r.result.exit, 0);
});

test('P1 the conditions parse strictly; the waiting text names what is still unmet', () => {
  assert.equal(parseNotBefore('2026-12-21T09:07:00Z'), '2026-12-21T09:07:00.000Z');
  assert.equal(parseNotBefore('2026-12-21 09:07+01:00'), '2026-12-21T08:07:00.000Z');
  assert.ok(parseNotBefore('2026-12-21 09:07'), 'no zone = the computer\'s local time');
  for (const bad of ['', 'soon', '21/12', '2026-13-40', '2026-12-21T25:00Z']) assert.throws(() => parseNotBefore(bad), /\[run-not-before\]/, bad);
  assert.deepEqual(parseAfterClosed('965, #966,965'), [965, 966]);
  for (const bad of ['', 'abc', '0', '-3', '1.5', '965,']) assert.throws(() => parseAfterClosed(bad), /\[run-after-closed\]/, bad);
  const u = { dateHeld: false, open: [965, 966] };
  assert.equal(waitingText({ notBefore: '2026-12-21T09:07:00.000Z', afterClosed: [965, 966] }, u, { utc: true }), '21/12 09:07 + #965, #966 fermés');
  assert.equal(waitingText({ notBefore: '2026-12-21T09:07:00.000Z', afterClosed: [965] }, { dateHeld: true, open: [965] }, { utc: true }), '#965 fermé');
  assert.equal(waitingText({ notBefore: '2026-12-21T09:07:00.000Z', afterClosed: [] }, { dateHeld: false, open: [] }, { utc: true }), '21/12 09:07');
});

test('L1 the live forge reads an issue with `gh issue view` on the run\'s repository; an unreadable answer is NOT « closed »', async () => {
  const { createLiveForge } = await import('./fanout-loop-live-forge.ts');
  const calls: string[][] = [];
  const answers: Record<string, string | Error> = { '965': '{"state":"CLOSED"}', '966': '{"state":"OPEN"}', '967': new Error('gh: HTTP 404'), '968': 'not json', '969': '{"state":"WEIRD"}' };
  const forge = createLiveForge({ repo: 'o/r', gh: async (args) => { calls.push(args); const a = answers[args[2]]; return a instanceof Error ? { code: 1, stdout: '', stderr: a.message } : { code: 0, stdout: a, stderr: '' }; }, branchHead: async () => null, deliver: async () => ({ ok: false, reason: 'x' }) });
  assert.equal(await forge.issueState!(965), 'closed');
  assert.equal(await forge.issueState!(966), 'open');
  for (const n of [967, 968, 969]) assert.equal(await forge.issueState!(n), null, `#${n}`);
  assert.deepEqual(calls[0], ['issue', 'view', '965', '--json', 'state', '--repo', 'o/r']);
});
