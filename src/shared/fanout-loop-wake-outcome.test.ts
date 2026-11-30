// #731 — a wake / order is judged on what it PRODUCED (a turn started after it? running? ended with the action still owed?), not on a fixed delay. One dummy scenario per case, the journal's typed events, the audit's counts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseScenario, runDummyLoop, type Scenario } from './fanout-loop-dummy.ts';
import { idleDecision, lastAnswerFromTranscript, renderReorder, wakeOutcome, withPreface } from './fanout-loop-idle.ts';
import { eventsFile, readEvents, type LoopEvent } from './fanout-loop-events.ts';
import { summarize } from './fanout-audit.ts';
import { createLiveFleet } from './fanout-loop-live-fleet.ts';

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), 'fanout-loop-scenarios');
const load = (name: string): Scenario => parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
const made: string[] = [];
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-wake-outcome-')); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const T0 = Date.parse('2026-01-01T00:00:00Z');
async function go(name: string) {
  const home = tmp();
  const scenario = load(name);
  const r = await runDummyLoop({ home, scenario, options: { stallMs: 4 * 3_600_000, maxPasses: 3000 } });
  const journal: LoopEvent[] = readEvents(eventsFile(home, scenario.run ?? 'dummy-run')).events.filter((e) => e.repeat === undefined);
  const ev = (kind: string, f: (e: LoopEvent) => boolean = () => true): LoopEvent[] => journal.filter((e) => e.kind === kind && f(e));
  const world = (name: string): Array<Record<string, unknown>> => (r.world.events as unknown as Array<Record<string, unknown>>).filter((e) => e.ev === name);
  return { r, journal, ev, world, minutes: (t: number): number => (t - T0) / 60_000 };
}

test('wakeOutcome: four readings of what the last message produced — never a delay in it', () => {
  assert.equal(wakeOutcome({ idle: 0, started: false }), 'no-turn');
  assert.equal(wakeOutcome({ idle: 0, started: null }), 'no-turn', 'a port that cannot tell: the pre-#731 rule (idle after a wake = replace)');
  assert.equal(wakeOutcome({ idle: null, started: false }), 'pending', 'queued / in dispatch / a turn that began before the send');
  assert.equal(wakeOutcome({ idle: null, started: true }), 'running');
  assert.equal(wakeOutcome({ idle: 0, started: true }), 'ended-without-action');
});

test('idleDecision after a wake: no turn → replace; running / pending → none; ended → ONE re-order, then escalate', () => {
  const w = { woken: true };
  assert.equal(idleDecision({ idle: 5, ...w, started: false }), 'replace');
  assert.equal(idleDecision({ idle: null, ...w, started: true }), 'none');
  assert.equal(idleDecision({ idle: null, ...w, started: false }), 'none');
  assert.equal(idleDecision({ idle: 5, ...w, started: true }), 'reorder');
  assert.equal(idleDecision({ idle: 5, ...w, started: true, reordered: true }), 'escalate');
  assert.equal(idleDecision({ idle: 5, woken: false, started: true }), 'wake', 'the first act is still the wake');
  assert.equal(idleDecision({ idle: 90 * 60_000, ...w, started: true }), 'reorder', 'a long idle changes nothing: the outcome decides');
});

test('renderReorder names what is missing and quotes the agent\'s last answer; the order follows the preface', () => {
  const t = renderReorder({ what: 'the connection to T1 at 26a6043edf4e', lastAnswer: 'Lot 4 is a replay.\nNothing for me.' });
  assert.match(t, /^RE-ORDER — your last turn ended and the loop is still waiting for the connection to T1 at 26a6043edf4e/);
  assert.match(t, /Your last answer was: "Lot 4 is a replay\. Nothing for me\."/);
  assert.match(renderReorder({ what: 'x', lastAnswer: 'y'.repeat(2000) }), /y…"/, 'a long answer is cut');
  assert.match(renderReorder({ what: 'x', lastAnswer: null }), /could not read your last answer/);
  assert.equal(withPreface(undefined, 'CONNECT T1 abc'), 'CONNECT T1 abc');
  assert.equal(withPreface('RE-ORDER', 'CONNECT T1 abc'), 'RE-ORDER\n---\nCONNECT T1 abc');
});

test('lastAnswerFromTranscript: the last assistant text of the tail, never a sub-agent\'s, never a tool call; a cut first line is skipped', () => {
  const a = (text: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra });
  const tool = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }] } });
  const tail = ['cut-off-line {"type":"ass', a('first answer'), a('side answer', { isSidechain: true }), a('the real last answer'), tool, JSON.stringify({ type: 'system', subtype: 'stop_hook_summary' })].join('\n');
  assert.equal(lastAnswerFromTranscript(tail), 'the real last answer');
  assert.equal(lastAnswerFromTranscript(tool), null);
  assert.equal(lastAnswerFromTranscript(''), null);
});

test('case 1 — the wake started NO turn: the agent is replaced at the next pass, not after a delay; no re-order, no escalation', async () => {
  const { r, ev, world, minutes } = await go('wake-no-turn');
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(world('message-lost').length, 2, 'the CONNECT and the wake reached a session that took no turn');
  assert.equal(world('reorder-read').length, 0);
  assert.deepEqual(ev('wake-outcome').map((e) => [e.outcome, e.after]), [['no-turn', 'wake']]);
  assert.equal(ev('reorder').length, 0);
  assert.equal(ev('escalate').length, 0);
  const rep = ev('replace', (e) => e.role === 'implementer');
  assert.deepEqual(rep.map((e) => e.because), ['no-turn']);
  const wake = ev('wake')[0];
  assert.ok(Date.parse(rep[0].ts) - Date.parse(wake.ts) <= 2 * 60_000, `replaced ${(Date.parse(rep[0].ts) - Date.parse(wake.ts)) / 60_000} min after the wake: one pass, as the wake is read`);
  assert.ok(minutes(r.world.t) > 0);
  assert.deepEqual(r.violations.map((v) => v.rule), ['duplicate-agent'], 'the judge counts a release on purpose as a second agent, as for every idle-rule replacement of an implementer');
});

test('case 2 — the wake started a turn and it is RUNNING: the agent is never replaced, never re-ordered; the run goes on and merges', async () => {
  const { r, ev, world } = await go('wake-running');
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(world('message-ignored').length, 1, 'the first CONNECT was read and not acted on');
  assert.equal(world('impl-replaced').length, 0, 'a running agent is not replaced');
  assert.ok(ev('wake-outcome', (e) => e.outcome === 'running').length === 1, 'the running turn is journaled once');
  assert.equal(ev('replace').length, 0);
  assert.equal(ev('reorder').length, 0);
  assert.equal(ev('escalate').length, 0);
  assert.equal(world('connect-done').length, 1, 'the connect ran to its end');
  assert.deepEqual(r.result.report.parked, []);
});

test('case 3 — the turn ENDED without the action: ONE explicit re-order naming what is missing and quoting the last answer; the agent acts on it, nothing is replaced', async () => {
  const { r, ev, world } = await go('wake-ended-reorder');
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(world('message-ignored').length, 2, 'the CONNECT and the wake: two turns that ended having read');
  const re = world('reorder-read');
  assert.equal(re.length, 1, 'ONE re-order');
  assert.equal(re[0].quoted, true, 'it quotes the last answer');
  assert.match(String(re[0].missing), /the connection to T1 at \w+/, 'it names what is missing');
  assert.deepEqual(ev('wake-outcome').map((e) => [e.outcome, e.after]), [['ended-without-action', 'wake']]);
  assert.equal(ev('reorder').length, 1);
  assert.equal(ev('reorder')[0].order, 'connect');
  assert.equal(ev('escalate').length, 0);
  assert.equal(ev('replace').length, 0, 'a replacement with the same brief would repeat it');
  assert.equal(world('connect-done').length, 1);
});

test('case 3, again — the re-order\'s turn ends the same way: ESCALATE = the existing last rung (replace); the fresh author connects', async () => {
  const { r, ev, world } = await go('wake-ended-escalate');
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(world('reorder-read').length, 1, 'never a second re-order');
  assert.deepEqual(ev('wake-outcome').map((e) => [e.outcome, e.after]), [['ended-without-action', 'wake'], ['ended-without-action', 're-order']]);
  assert.equal(ev('reorder').length, 1);
  assert.equal(ev('escalate').length, 1);
  assert.equal(ev('escalate')[0].to, 'replace');
  assert.deepEqual(ev('replace', (e) => e.role === 'implementer').map((e) => e.because), ['ended-twice']);
  const order = ev('wake-outcome').length && ['wake', 'reorder', 'escalate', 'replace'].map((k) => journalIndex(ev, k));
  assert.deepEqual(order, [...order!].sort((a, b) => a - b), 'wake → re-order → escalate → replace, in that order');
  assert.equal(world('connect-done').length, 1);
});
const journalIndex = (ev: (k: string) => LoopEvent[], k: string): number => Date.parse(ev(k)[0].ts) * 1000 + ev(k)[0].pass!;

test('the SYNC order ladder: order → ended without the new head → ONE re-order (journaled as a `reorder`, not a second `order`) → ended again → escalate → replace', async () => {
  const { r, ev, world } = await go('conflict-invisible-replace');
  assert.equal(r.result.exit, 0, JSON.stringify(r.result.report.parked));
  assert.equal(ev('order', (e) => e.order === 'sync').length, 2, 'the order, then the same order to the fresh implementer');
  assert.deepEqual(ev('reorder').map((e) => [e.order, e.role, e.n]), [['sync', 'implementer', 2]], 'the one re-order, as a re-order');
  assert.equal(world('sync-order').length, 3, 'the agent read the order and the re-order; the successor reads its own');
  assert.deepEqual(ev('wake-outcome').slice(0, 2).map((e) => [e.outcome, e.after]), [['ended-without-action', 'order'], ['ended-without-action', 're-order']]);
  assert.equal(ev('escalate').length, 1);
  assert.deepEqual(ev('replace', (e) => e.role === 'implementer').map((e) => e.because), ['ended-twice']);
});

test('fanout audit counts each outcome and each decision', async () => {
  const home = tmp();
  const scenario = load('wake-ended-escalate');
  await runDummyLoop({ home, scenario, options: { stallMs: 4 * 3_600_000, maxPasses: 3000 } });
  const { events, bad } = readEvents(eventsFile(home, scenario.run!));
  const s = summarize({ run: scenario.run!, file: '-', events, bad, tickets: [{ id: 'T1', title: null, status: 'merged' }, { id: 'T2', title: null, status: 'merged' }] });
  assert.deepEqual(s.wakeOutcomes, { total: 2, byOutcome: { 'ended-without-action': 2 } });
  assert.deepEqual(s.reorders, { total: 1, byRole: { implementer: 1 }, byOrder: { connect: 1 } });
  assert.deepEqual(s.escalations, { total: 1, byRole: { implementer: 1 } });
  assert.equal(s.replacements.byRoleReason['implementer:idle-owing'], 1);
});

test('the live fleet reads a turn start from the host: after the send time = true, before / never = false, a host that says nothing = unknown', async () => {
  const mk = (turns: Record<string, number> | undefined) => createLiveFleet({
    run: 'r', caller: 'c', cli: async () => ({ code: 0, stdout: '{}', stderr: '' }), key: 'k',
    host: async (b) => (b.op === 'last-answer' ? { ok: true, op: 'last-answer', answers: { w1: 'I am waiting.' } } : { ok: true, op: 'live', live: ['w1'], idle: { w1: 1000 }, ...(turns ? { turns } : {}) }),
    readState: () => ({ tickets: { T: { implementer: 'w1' } } }) as never,
  });
  const a = await mk({ w1: 5000 }); await a.refresh();
  assert.equal(a.turnStartedAfter!('w1', 4000), true);
  assert.equal(a.turnStartedAfter!('w1', 6000), false);
  assert.equal(await a.lastAnswer!('w1'), 'I am waiting.');
  const b = await mk({}); await b.refresh();
  assert.equal(b.turnStartedAfter!('w1', 1), false, 'the host reports turns and none for w1: it never took one');
  const c = await mk(undefined); await c.refresh();
  assert.equal(c.turnStartedAfter!('w1', 1), null, 'a host that does not report turns: unknown');
});
