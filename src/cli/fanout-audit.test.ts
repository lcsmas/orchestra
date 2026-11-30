// `orchestra fanout audit` (#717) through the verb: the journal of a dummy run, the titles of its state.json, the filters, the refusals, a torn last line, and the commands a person typed (journaled by `state set`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAudit, AUDIT_USAGE } from './fanout-audit.ts';
import { runFanout, type FanoutDeps, type Runner } from './fanout-state.ts';
import { runChoice } from './fanout-choice.ts';
import { parseScenario, runDummyLoop } from '../shared/fanout-loop-dummy.ts';
import { eventsFile } from '../shared/fanout-loop-events.ts';
import { applyTicketPatch, newState, setPlan, stateFile, writeStateAtomic } from '../shared/fanout-state.ts';
import { updateLoopState, withLoop } from '../shared/fanout-loop-side.ts';
import type { IdentityResolution } from '../shared/session-identity.ts';

const scenarioDir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'shared', 'fanout-loop-scenarios');
const mkHome = (t: { after: (fn: () => void) => void }): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-audit-cli-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const offline: Runner = () => ({ code: 1, stdout: '', stderr: 'offline' });
const HOST: IdentityResolution = { source: 'host', runId: 'r1', generation: null };
const depsOf = (home: string, who = 'r1'): FanoutDeps => ({ env: { ORCHESTRA_HOME: home, ORCHESTRA_WS_ID: who }, cwd: home, runner: offline, now: () => '2026-11-29T10:00:00.000Z', readStdin: () => '', identity: HOST } as never);
async function dummyRun(home: string, name: string): Promise<string> {
  const scenario = parseScenario(JSON.parse(fs.readFileSync(path.join(scenarioDir, `${name}.json`), 'utf8')));
  await runDummyLoop({ home, scenario, options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  return scenario.run ?? 'dummy-run';
}

test('a run with no journal is refused by name (a loop older than the journal), exit 1; usage errors and --help', (t) => {
  const home = mkHome(t);
  const r = runAudit(['nope'], depsOf(home));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^\[audit-no-journal\] no events\.jsonl for run nope/);
  assert.equal(runAudit([], depsOf(home)).code, 1);
  assert.equal(runAudit(['a', 'b'], depsOf(home)).code, 1);
  const h = runAudit(['--help'], depsOf(home));
  assert.deepEqual([h.code, h.stdout.trim()], [0, AUDIT_USAGE]);
});

test('the audit of a dummy run: titles from state.json, the timeline of each ticket, the run summary — and it writes nothing', async (t) => {
  const home = mkHome(t);
  const run = await dummyRun(home, 'conflict-invisible-replace');
  const before = fs.readFileSync(eventsFile(home, run), 'utf8');
  const r = runAudit([run], depsOf(home));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^AUDIT conflict-invisible-replace — .*events\.jsonl — 2026-01-01\n\nTICKET T1 — spec\/T1\.md \[merged\]/);
  assert.match(r.stdout, /ORDER sync #1 → ws-impl-T2/);
  assert.match(r.stdout, /orders        2: sync 2/);
  assert.match(r.stdout, /wake outcomes 3: ended-without-action 2, running 1   re-orders 1: implementer 1   escalations 1: implementer 1/); // #731: the second order is the ONE explicit re-order; the third turn that ends the same way escalates to the replacement
  assert.match(r.stdout, /replacements  1: by role implementer 1; by reason orders-without-new-head 1/);
  assert.equal(r.stderr, '');
  assert.equal(fs.readFileSync(eventsFile(home, run), 'utf8'), before, 'read-only');
  const two = runAudit([run, 'extra'], depsOf(home));
  assert.deepEqual([two.code, /usage: orchestra fanout audit/.test(two.stderr)], [1, true], 'one run at a time');
  const all = runAudit([run, '--all'], depsOf(home)).stdout;
  assert.ok(all.includes('no-approval') && all.length > r.stdout.length && !r.stdout.includes('no-approval'), '--all keeps the "still waiting" lines the default leaves out');
});

test('--json is one document; --ticket narrows the timeline and adds the ticket\'s own summary, never the run\'s counts', async (t) => {
  const home = mkHome(t);
  const run = await dummyRun(home, 'conflict-invisible-replace');
  const j = JSON.parse(runAudit([run, '--json'], depsOf(home)).stdout);
  assert.deepEqual([j.run, j.summary.merges, j.summary.orders.total, j.summary.reorders.total, j.summary.replacements.total, j.summary.exit], ['conflict-invisible-replace', 2, 2, 1, 1, 0]);
  assert.deepEqual(j.tickets.map((x: { id: string; title: string; status: string }) => [x.id, x.title, x.status]), [['T1', 'spec/T1.md', 'merged'], ['T2', 'spec/T2.md', 'merged']]);
  const one = JSON.parse(runAudit([run, '--json', '--ticket', 'T2'], depsOf(home)).stdout);
  assert.deepEqual(Object.keys(one.timeline), ['T2']);
  assert.equal(one.summary.merges, 2, 'the run summary is the whole run');
  assert.equal(one.ticketSummary.merges, 1, 'the ticket summary is the ticket\'s');
  const text = runAudit([run, '--ticket', 'T2'], depsOf(home)).stdout;
  assert.ok(text.includes('TICKET T2 — ') && !text.includes('TICKET T1 — ') && text.includes('TICKET SUMMARY — T2'));
  assert.match(runAudit([run, '--ticket', 'T9'], depsOf(home)).stdout, /no ticket T9 in this run/);
});

test('journal-write-failed: the counter of loop.json is read by the audit (text and JSON); a journal that cannot be read is refused by name, not a stack trace', async (t) => {
  const home = mkHome(t);
  const run = await dummyRun(home, 'rts7');
  assert.match(runAudit([run], depsOf(home)).stdout, /journal-write-failed  0\n/);
  updateLoopState(home, run, (cur) => withLoop(cur!, { ...cur!.loop, journalFailed: { count: 4, reported: 1, last: 'ENOSPC: no space left on device', at: '2026-01-01T00:30:00.000Z' } }));
  const text = runAudit([run], depsOf(home)).stdout;
  assert.match(text, /journal-write-failed  4 event\(s\) are MISSING from this journal \(0 of them said in it\); last: ENOSPC: no space left on device at 2026-01-01T00:30:00\.000Z/);
  assert.deepEqual(JSON.parse(runAudit([run, '--json'], depsOf(home)).stdout).summary.journalWriteFailed, { count: 4, saidInJournal: 0, last: 'ENOSPC: no space left on device', at: '2026-01-01T00:30:00.000Z' });
  fs.rmSync(eventsFile(home, run));
  fs.mkdirSync(eventsFile(home, run)); // a directory where the journal should be
  const r = runAudit([run], depsOf(home));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^\[audit-journal-unreadable\] .*EISDIR/);
});

test('a torn last line (a kill in the middle of a write) is counted and said, never fatal; the counts stay those of the whole lines', async (t) => {
  const home = mkHome(t);
  const run = await dummyRun(home, 'rts7');
  const clean = JSON.parse(runAudit([run, '--json'], depsOf(home)).stdout).summary;
  fs.appendFileSync(eventsFile(home, run), '{"kind":"merge","ts":"2026-01');
  const r = runAudit([run, '--json'], depsOf(home));
  assert.equal(r.code, 0);
  assert.match(r.stderr, /warning: 1 unreadable line\(s\)/);
  const s = JSON.parse(r.stdout).summary;
  assert.deepEqual([s.badLines, s.merges, s.events], [1, clean.merges, clean.events]);
  assert.match(runAudit([run], depsOf(home)).stdout, /1 UNREADABLE line\(s\)/);
});

test('what a person typed is in the audit: a pause, its resume, a park, an edit — as `human` commands, with who and when', (t) => {
  const home = mkHome(t);
  let s = newState('r1', { now: '2026-11-29T10:00:00.000Z', switches: { seatRecords: 'on' } as never });
  s = setPlan(s, ['T1', 'T2'], 'declare', '2026-11-29T10:00:00.000Z');
  s = applyTicketPatch(s, 'T1', { dependsOn: [] }, '2026-11-29T10:00:00.000Z');
  s = applyTicketPatch(s, 'T2', { dependsOn: [] }, '2026-11-29T10:00:00.000Z');
  writeStateAtomic(stateFile(home, 'r1'), s);
  const run = (a: string[]) => runFanout(['state', 'set', ...a, '--run', 'r1'], depsOf(home, 'ws-human'));
  assert.equal(run(['--pause', 'checking the bench']).code, 0);
  assert.equal(run(['--resume-run']).code, 0);
  assert.equal(run(['T2', '--park', 'situation', '--park-reason', 'a person looked']).code, 0);
  assert.equal(run(['T2', '--branch', 'b2']).code, 0);
  runChoice(['T1', '--run', 'r1', '--question', 'q?', '--taken', 'a'], depsOf(home, 'nobody')); // refused: not an event
  const r = runAudit(['r1'], depsOf(home));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /human         4 command\(s\): .*pause.*lift.*park.*command/s);
  assert.match(r.stdout, /pauses        1: human 1\n\s+human \(ws-human\): 2026-11-29T10:00:00\.000Z → 2026-11-29T10:00:00\.000Z = 0 s/);
  assert.match(r.stdout, /PARK situation — manual-park → who acts: ws-human/);
  const j = JSON.parse(runAudit(['r1', '--json'], depsOf(home)).stdout).summary;
  assert.deepEqual(j.humanCommands.map((c: { kind: string }) => c.kind), ['pause', 'lift', 'park', 'command']);
});
