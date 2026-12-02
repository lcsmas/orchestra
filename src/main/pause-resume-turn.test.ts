// #756 rule 1 + rule 4 (host half) — over a REAL bus: the Reprise's gate opening starts no turn, so the host starts ONE for each member it released whose turn the Pause interrupted (never for an idle one, never twice,
// never for a member an agent coordinator releases), and every Pause it lifts is recorded (motive, length, members, interrupted) in the loop's journal. Each arm names the clause an in-place mutant breaks (scripts/fanout-reprise-mutants.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bus from './bus.ts';
import * as busRuns from './bus-runs.ts';
import { beginReprise, getRunPause, runSubtreeIds, setRunPause } from './bus-pause.ts';
import { insertBilan } from './bus-pause-records.ts';
import { finishRepriseIfDone, readCarrierColumns, releaseMembers, setLiveTreeSource, setRepriseEndedSink, sweepReprise } from './pause-reprise.ts';
import { journalPauseEnded, journalResumeTurn } from './pause-journal.ts';
import { DEFAULT_BUS_SWITCHES } from '../shared/bus-switches.ts';
import { eventsFile, readEvents } from '../shared/fanout-loop-events.ts';
import { stateFile } from '../shared/fanout-state.ts';
import { pauseMotive, renderResumeTurn, turnWasInterrupted, type PauseEnded } from '../shared/pause-resume-turn.ts';
import type { WaveNode } from './wave-run-id.ts';

const ROOT = path.join(os.homedir(), '.cache', `pause-resume-turn-${process.pid}`);
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const ON = { ...DEFAULT_BUS_SWITCHES, pause: true };
let n = 0;

/** L (the no-agent loop run) ⊃ workers: t1 / t2 interrupted mid-turn, t3 idle at the pause, t4 spared as the pauser ('exempt'). */
const NODES: WaveNode[] = [{ id: 'L', kind: 'orchestrator' }, ...['t1', 't2', 't3', 't4'].map((id) => ({ id, parentId: 'L' }))];
const INTERRUPT: Record<string, string> = { t1: 'interrupted', t2: 'attached-then-interrupted', t3: 'idle', t4: 'exempt' };

function rig(by = 'L') {
  fs.mkdirSync(ROOT, { recursive: true });
  const db = bus.openBus(path.join(ROOT, `r${n++}.sqlite`));
  busRuns.startRun(db, { id: 'L', kind: 'mission', coordinator: 'L' }, ON);
  const byId = new Map(NODES.map((w) => [w.id, w]));
  setLiveTreeSource(() => ({ get: (id) => byId.get(id), ids: () => NODES.map((w) => w.id) }));
  assert.equal(setRunPause(db, 'L', true, 'L'), 'paused');
  if (by !== 'L') db.prepare('UPDATE runs SET paused_by = ? WHERE id = ?').run(by, 'L');
  const pausedAt = getRunPause(db, 'L')!.pausedAt;
  for (const ws of ['L', 't1', 't2', 't3', 't4']) {
    insertBilan(db, { runId: 'L', wsId: ws, pausedAt, activity: { surface: 'sdk', memberRun: 'L', ...(INTERRUPT[ws] ? { interrupt: INTERRUPT[ws] as 'interrupted' } : {}) }, snapshotRef: `refs/orchestra/pause/L/${ws}/1`, dirty: false, killed: { killed: [], survivors: [], refused: [], spared: [] }, error: null });
  }
  db.prepare('UPDATE runs SET pause_trap_at = ? WHERE id = ?').run(pausedAt + 5, 'L');
  const members = () => NODES.filter((w) => w.parentId).map((w) => ({ wsId: w.id, runId: 'L' }));
  const calls: Array<{ run: string; wsId: string; text: string }> = [];
  const deps = { getBus: () => db, members, subtree: runSubtreeIds, isNoAgent: (id: string) => id === 'L', resumeTurn: async (i: { run: string; wsId: string; text: string }) => { calls.push(i); return 'sent' as const; } };
  return { db, pausedAt, deps, calls };
}

test('R1 the host starts ONE resume turn for each released member whose turn the Pause interrupted — and none for an idle member or the exempt pauser', () => {
  const { db, deps, calls } = rig();
  assert.equal(beginReprise(db, 'L', null, { host: true, reason: 'memory' }), 'resuming');
  sweepReprise(deps);
  assert.deepEqual(calls.map((c) => c.wsId).sort(), ['t1', 't2'], 'interrupted + attached-then-interrupted; idle and exempt get none');
  assert.ok(calls.every((c) => c.run === 'L' && /^REPRISE — the Pause that interrupted your turn is over/.test(c.text) && /CONSIGNE DE REPRISE/.test(c.text)), 'the text carries the member\'s own Consigne');
  db.close();
});

test('R2 once: a second sweep, or the same members released again, starts no second turn', () => {
  const { db, deps, calls } = rig();
  beginReprise(db, 'L', null, { host: true, reason: 'memory' });
  sweepReprise(deps);
  sweepReprise(deps);
  assert.equal(calls.length, 2);
  assert.deepEqual(releaseMembers(db, 'L', 'host', ['t1'], Date.now(), { host: true }).resumeTurns, undefined, 'already released: nothing to resume');
  db.close();
});

test('R3 only the HOST release restarts a turn: a coordinator\'s own `run release` returns none (it tells its workers itself, the bus wake carries it)', () => {
  const { db } = rig();
  beginReprise(db, 'L', null, { host: true, reason: 'memory' });
  const res = releaseMembers(db, 'L', 'L', ['t1', 't2']);
  assert.deepEqual(res.released.sort(), ['t1', 't2']);
  assert.equal(res.resumeTurns, undefined);
  db.close();
});

test('R4 a Reprise with no `resumeTurn` dep (the pre-#756 host) releases and starts nothing', () => {
  const { db, deps } = rig();
  beginReprise(db, 'L', null, { host: true, reason: 'memory' });
  const { resumeTurn: _r, ...bare } = deps;
  sweepReprise(bare);
  assert.equal(readCarrierColumns(db, 'L')!.pausedAt, null, 'the Reprise still closes');
  db.close();
});

test('R5 a failing turn start is warned, never thrown into the sweep (the release stands)', async () => {
  const { db, deps } = rig();
  beginReprise(db, 'L', null, { host: true, reason: 'memory' });
  const warns: string[] = [];
  sweepReprise({ ...deps, resumeTurn: async () => { throw new Error('keeper gone'); }, warn: (m) => void warns.push(m) });
  await new Promise((r) => setImmediate(r));
  assert.equal(warns.length, 2);
  assert.match(warns[0], /resume turn of t[12] failed/);
  db.close();
});

test('P1 the lifted Pause is recorded ONCE with its motive, members and the turns it interrupted — before the columns are cleared', () => {
  const { db, deps, pausedAt } = rig('host:memory');
  const got: PauseEnded[] = [];
  setRepriseEndedSink((p) => void got.push(p));
  try {
    beginReprise(db, 'L', null, { host: true, reason: 'memory' });
    sweepReprise(deps);
    sweepReprise(deps);
    assert.equal(got.length, 1);
    assert.deepEqual([got[0].runId, got[0].pausedAt, got[0].by, got[0].mode, got[0].interrupted], ['L', pausedAt, 'host:memory', 'hard', 2]);
    assert.ok(got[0].members >= 4 && got[0].endedAt >= pausedAt);
    assert.equal(pauseMotive(got[0].by), 'memory');
  } finally { setRepriseEndedSink(null); }
  db.close();
});

test('P2 a sink that throws never blocks the lift; with no sink registered (the store-less CLI) nothing is recorded and the run still goes active', () => {
  const { db, deps } = rig();
  setRepriseEndedSink(() => { throw new Error('disk full'); });
  try {
    beginReprise(db, 'L', null, { host: true, reason: 'memory' });
    sweepReprise(deps);
    assert.equal(readCarrierColumns(db, 'L')!.pausedAt, null);
  } finally { setRepriseEndedSink(null); }
  const b = rig();
  beginReprise(b.db, 'L', null, { host: true, reason: 'memory' });
  sweepReprise(b.deps);
  assert.equal(readCarrierColumns(b.db, 'L')!.pausedAt, null);
  db.close(); b.db.close();
});

test('P3 a Pause lifted by a plain `finishRepriseIfDone` (a human\'s release in the app) is recorded too — the sink sits on the lift, not on the sweep', () => {
  const { db } = rig();
  const got: PauseEnded[] = [];
  setRepriseEndedSink((p) => void got.push(p));
  try {
    beginReprise(db, 'L', null, { host: true, reason: 'memory' });
    releaseMembers(db, 'L', 'L', 'all');
    assert.equal(got.length, 1, 'closed by the last release');
    assert.equal(finishRepriseIfDone(db, 'L'), false, 'already active: no second record');
    assert.equal(got.length, 1);
  } finally { setRepriseEndedSink(null); }
  db.close();
});

test('J1 the journal line is written only into a LOOP run\'s journal (its state.json exists), with ids, a motive, counts and a duration — nothing else', () => {
  const home = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'pj-'));
  try {
    const p: PauseEnded = { runId: 'run1', pausedAt: Date.parse('2026-12-02T08:04:02Z'), endedAt: Date.parse('2026-12-02T08:04:19Z'), by: 'host:memory', mode: 'hard', members: 8, interrupted: 7 };
    journalPauseEnded(home, p);
    assert.equal(readEvents(eventsFile(home, 'run1')).events.length, 0, 'no state.json: not a loop run, nothing written');
    fs.mkdirSync(path.dirname(stateFile(home, 'run1')), { recursive: true });
    fs.writeFileSync(stateFile(home, 'run1'), '{}');
    journalPauseEnded(home, p, '2026-12-02T08:04:19.000Z');
    journalResumeTurn(home, 'run1', 'ws-a', 'sent', '2026-12-02T08:04:19.500Z');
    const ev = readEvents(eventsFile(home, 'run1')).events;
    assert.deepEqual(ev.map((e) => [e.kind, e.reason]), [['pause-record', 'host-pause-lifted'], ['resume-turn', 'interrupted-by-pause']]);
    assert.deepEqual([ev[0].motive, ev[0].durationMs, ev[0].members, ev[0].interrupted, ev[1].outcome], ['memory', 17_000, 8, 7, 'sent']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('U1 pure: which interrupts count as « the turn was aborted »; the motive of a Pause; the turn text keeps the Consigne', () => {
  assert.equal(turnWasInterrupted(['interrupted']), true);
  assert.equal(turnWasInterrupted(['attached-then-interrupted']), true);
  assert.equal(turnWasInterrupted(['idle', 'exempt', 'skipped', 'failed', null, undefined]), false);
  assert.equal(turnWasInterrupted(['idle', 'interrupted']), true, 'an EARLIER epoch\'s interrupt counts when the re-Pause found it idle');
  assert.deepEqual(['host:memory', 'host:usage_limit', 'humain', 'o1', null].map(pauseMotive), ['memory', 'usage_limit', 'human', 'coordinator', 'unknown']);
  assert.match(renderResumeTurn('BODY-X'), /BODY-X$/);
});
