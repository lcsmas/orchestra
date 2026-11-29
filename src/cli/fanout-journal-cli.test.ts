// The verbs that act outside the loop's passes journal themselves into the run's events.jsonl — `fanout record` (verdict, findings, the rule-3 downgrade), `open-point` (raise / decide), `choice`, `state set` (a person's pause, park, edits).
// Each arm drives the production verb in-process; a REFUSED verb leaves no event; no text of a finding / point / choice goes in. The loop's own events: src/shared/fanout-loop-events.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFanout, type FanoutDeps, type Runner } from './fanout-state.ts';
import { runChoice } from './fanout-choice.ts';
import { runOpenPoint } from './fanout-open-point.ts';
import { runRecord } from './fanout-record.ts';
import type { IdentityResolution } from '../shared/session-identity.ts';
import { applyTicketPatch, newState, setPlan, stateFile, writeStateAtomic } from '../shared/fanout-state.ts';
import { eventsFile, readEvents } from '../shared/fanout-loop-events.ts';
import { withActions } from '../shared/fanout-test-actions.ts';

const NOW = '2026-11-29T10:00:00.000Z';
const A = 'a'.repeat(40);
const offline: Runner = () => ({ code: 1, stdout: '', stderr: 'offline' });
const HOST: IdentityResolution = { source: 'host', runId: 'r1', generation: null };
const mkHome = (t: { after: (fn: () => void) => void }): string => { const d = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'fanout-journal-cli-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const depsOf = (home: string, who: string, stdin = ''): FanoutDeps => ({ env: { ORCHESTRA_HOME: home, ORCHESTRA_WS_ID: who }, cwd: home, runner: offline, now: () => NOW, readStdin: () => stdin, identity: HOST } as never);
const brief = { n: 1, kind: 'spawn' as const, head: A, base: null, hash: '1'.repeat(64), text: 'brief', reviewer: 'rev1', at: NOW };
function seed(home: string): void {
  let s = newState('r1', { now: NOW, switches: { seatRecords: 'on' } as never });
  s = setPlan(s, ['T1', 'T2'], 'declare', NOW);
  s = applyTicketPatch(s, 'T2', { dependsOn: [] }, NOW);
  s = applyTicketPatch(s, 'T1', { dependsOn: [], status: 'nominated', branch: 't1', head: A, implementer: 'impl1' }, NOW);
  s = applyTicketPatch(s, 'T2', { implementer: 'impl2' }, NOW);
  s = { ...s, tickets: { ...s.tickets, T1: { ...s.tickets.T1, review: { reviewer: { id: 'rev1', name: 'review-T1', at: NOW }, head: A, base: null, briefs: [brief] } } } };
  writeStateAtomic(stateFile(home, 'r1'), s);
}
const journal = (home: string) => readEvents(eventsFile(home, 'r1')).events;

test('choice: the implementer\'s choice is one `choice` event (actor, number, rule) — the question and the option are not in it; a refused choice journals nothing', (t) => {
  const home = mkHome(t); seed(home);
  assert.equal(runChoice(['T1', '--run', 'r1', '--question', 'SECRET-QUESTION?', '--taken', 'SECRET-OPTION'], depsOf(home, 'rev1')).code, 2);
  assert.deepEqual(journal(home), [], 'a refusal is not a decision');
  assert.equal(runChoice(['T1', '--run', 'r1', '--question', 'SECRET-QUESTION?', '--taken', 'SECRET-OPTION'], depsOf(home, 'impl1')).code, 0);
  const [e] = journal(home);
  assert.deepEqual([e.kind, e.ticket, e.actor, e.n, e.rule, e.step, e.pass], ['choice', 'T1', 'impl1', 1, 'reversible-default', 'cli:choice', null]);
  assert.ok(!fs.readFileSync(eventsFile(home, 'r1'), 'utf8').includes('SECRET'));
});

test('record: the verdict, the findings with severity / action, and the rule-3 downgrade (argued MAJOR fix without file:line → MINOR later) are ONE event; no finding text', (t) => {
  const home = mkHome(t); seed(home);
  const r = runRecord(['T1', '--run', 'r1', '--head', A, '--verdict', 'approve', '--json', '-'], depsOf(home, 'rev1', JSON.stringify({ findings: { F1: { severity: 'MAJOR', evidence: 'argued', text: 'SECRET-FINDING-PROSE without any line', action: 'fix' } }, fixed: [] })));
  assert.equal(r.code, 0, r.stderr);
  const evs = journal(home);
  assert.equal(evs.length, 1);
  const e = evs[0];
  assert.deepEqual([e.kind, e.ticket, e.verdict, e.actor, e.head, e.review, e.findings, e.downgraded, e.step], ['record', 'T1', 'approve', 'rev1', A.slice(0, 12), 1, ['F1:MINOR:later'], ['F1:MAJOR>MINOR'], 'cli:record']);
  assert.ok(!fs.readFileSync(eventsFile(home, 'r1'), 'utf8').includes('SECRET'));
  // a refused record (no finding for changes-requested) leaves the journal as it was
  const bad = runRecord(['T1', '--run', 'r1', '--head', A, '--verdict', 'changes-requested', '--json', '-'], depsOf(home, 'rev1', JSON.stringify(withActions({ findings: {}, fixed: [] }))));
  assert.notEqual(bad.code, 0);
  assert.equal(journal(home).length, 1);
});

test('open-point: raised → point-open (about, from, actor); decided by the coordinator → point-decide; the point\'s text is not journaled', (t) => {
  const home = mkHome(t); seed(home);
  const r = runOpenPoint(['T1', '--run', 'r1', '--about', 'T2', '--text', 'SECRET-POINT-TEXT: T2 must handle the empty page in src/t2.ts:12 before T1 can paginate'], depsOf(home, 'impl1'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(runOpenPoint(['T1', '--run', 'r1', '--about', 'T2', '--text', 'SECRET-POINT-TEXT: T2 must handle the empty page in src/t2.ts:12 before T1 can paginate'], depsOf(home, 'impl1')).code, 0, 'the same point again is "already recorded"');
  const d = runOpenPoint(['--run', 'r1', '--decide', '1=not needed, the coordinator says so'], depsOf(home, 'r1'));
  assert.equal(d.code, 0, d.stderr);
  const evs = journal(home);
  assert.deepEqual(evs.map((e) => `${e.kind}:${e.point}`), ['point-open:1', 'point-decide:1'], 'an already-recorded point is not a second event');
  assert.deepEqual([evs[0].ticket, evs[0].from, evs[0].actor, evs[1].rule, evs[1].actor], ['T2', 'T1', 'impl1', 'coordinator', 'r1']);
  assert.ok(!fs.readFileSync(eventsFile(home, 'r1'), 'utf8').includes('SECRET'));
});

test('state set: a person\'s pause (with their reason) / resume / park / unpark / edits are events — keys and ids, never the values; a resume with nothing paused is none', (t) => {
  const home = mkHome(t); seed(home);
  const run = (a: string[]) => runFanout(['state', 'set', ...a, '--run', 'r1'], depsOf(home, 'r1'));
  assert.equal(run(['--pause', 'SECRET-WHY the check is red', '--pause-check', 'build']).code, 0);
  assert.equal(run(['--resume-run']).code, 0);
  assert.equal(run(['--resume-run']).code, 0, 'nothing to lift');
  assert.equal(run(['T2', '--park', 'situation', '--park-reason', 'a person looked']).code, 0);
  assert.equal(run(['T2', '--unpark']).code, 0);
  assert.equal(run(['T2', '--branch', 'b2']).code, 0);
  const evs = journal(home).map((e) => `${e.kind}${e.by ? `/${e.by}` : ''}:${e.reason}`);
  assert.deepEqual(evs, ['pause/human:manual-pause', 'lift/human:manual-resume', 'park/command:manual-park', 'unpark/command:manual-unpark', 'command:state-set']);
  const cmd = journal(home).at(-1)!;
  assert.deepEqual([cmd.ticket, cmd.keys, cmd.actor], ['T2', ['branch'], 'r1']);
  assert.ok(!fs.readFileSync(eventsFile(home, 'r1'), 'utf8').includes('b2'), 'values are not journaled');
  assert.equal(journal(home)[0].detail, 'SECRET-WHY the check is red', 'the person\'s own short reason for the pause is kept (that is what an audit asks)');
});
