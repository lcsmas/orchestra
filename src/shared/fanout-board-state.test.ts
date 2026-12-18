// The board of the no-agent pane (noagent-pane.ts) replays events.jsonl ONLY. Whatever state.json says about a ticket when a run ends, the folded journal must say the same (d6f1169c: a ticket parked
// behind a parked upstream was `parked` in the state and « in progress » on the board, the `Parked` tile at 1 while the `end` event said 2). One scenario for the cascade, one invariant over every dummy scenario.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventsFile, readEvents } from './fanout-loop-events.ts';
import { parseScenario, runDummyLoop } from './fanout-loop-dummy.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { boardView, emptyBoard, foldJournal, type TicketState } from './noagent-pane.ts';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fanout-loop-scenarios');
/** what the board must say for each status of the state */
export const BOARD_OF: Record<string, TicketState> = { todo: 'planned', started: 'started', nominated: 'nominated', gated: 'nominated', merged: 'merged', parked: 'parked', dropped: 'dropped' };

async function runScenario(name: string): Promise<{ home: string; run: string; exit: number }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'board-state-'));
  const sc = parseScenario(JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), 'utf8')));
  const r = await runDummyLoop({ home, scenario: sc, options: { stallMs: 30 * 60_000, maxPasses: 1500 } });
  return { home, run: sc.run ?? 'dummy-run', exit: r.result.exit };
}
const boardOf = (home: string, run: string) => { const b = emptyBoard(); foldJournal(b, fs.readFileSync(eventsFile(home, run), 'utf8')); return b; };

/** every ticket of the state: its board row says the same; the tiles equal the `end` event's counts. Returns the mismatches. */
export function boardDivergences(home: string, run: string): string[] {
  const s = readLoopState(home, run)!;
  const b = boardOf(home, run);
  const bad: string[] = [];
  for (const [id, t] of Object.entries(s.tickets)) { const got = b.rows[id]?.state ?? 'absent'; if (got !== BOARD_OF[t.status]) bad.push(`${id}: state ${t.status} → board ${got}`); }
  // the board's reconcile at `end` (a journal of an older build) must not hide a missing event: the journal itself names each terminal ticket
  const { events } = readEvents(eventsFile(home, run));
  const journaled: Record<string, string[]> = { parked: ['park'], merged: ['merge', 'adopt', 'command'], dropped: ['drop'] };
  for (const [id, t] of Object.entries(s.tickets)) if (journaled[t.status] && !events.some((e) => e.ticket === id && journaled[t.status].includes(e.kind))) bad.push(`${id}: ${t.status} in the state, no ${journaled[t.status].join('/')} event in the journal`);
  const v = boardView(b, {});
  const count = (st: string): number => Object.values(s.tickets).filter((t) => t.status === st).length;
  if (b.end?.merged != null && (b.end.merged !== count('merged') || v.merged !== count('merged'))) bad.push(`merged: end ${b.end.merged}, tile ${v.merged}, state ${count('merged')}`);
  if (b.end?.parked != null && (b.end.parked !== count('parked') || v.parked !== count('parked'))) bad.push(`parked: end ${b.end.parked}, tile ${v.parked}, state ${count('parked')}`);
  return bad;
}

test('a ticket parked behind a parked upstream is a parked row on the board — with the upstream as the reason — and the tile equals the end event', async () => {
  const { home, run, exit } = await runScenario('park-cascade');
  const s = readLoopState(home, run)!;
  assert.equal(exit, 3);
  assert.deepEqual(['T1', 'T2', 'T3'].map((id) => s.tickets[id].status), ['parked', 'parked', 'parked']);
  assert.equal(s.tickets.T2.parked?.cause, 'upstream');
  const { events } = readEvents(eventsFile(home, run));
  const parks = events.filter((e) => e.kind === 'park');
  assert.deepEqual(parks.filter((e) => e.cause === 'upstream').map((e) => [e.ticket, e.upstream]).sort(), [['T2', 'T1'], ['T3', 'T1']], 'one park event per dependent, naming the upstream that blocks it (T3 depends on T2, which depends on T1: the root blocks both)');
  const b = boardOf(home, run);
  assert.equal(b.rows.T2.state, 'parked');
  assert.equal(b.rows.T2.why, 'blocked by T1');
  assert.equal(b.rows.T3.why, 'blocked by T1');
  const v = boardView(b, {});
  assert.equal(v.parked, 3);
  assert.equal(b.end?.parked, 3, 'the end event counts what the tile counts');
  assert.deepEqual(boardDivergences(home, run), []);
});

test('a journal written before the fix (no cascade event) is reconciled at its `end` when the counts add up — the dependents show parked, the tile equals the end event', async () => {
  const { home, run } = await runScenario('park-cascade');
  const old = fs.readFileSync(eventsFile(home, run), 'utf8').split('\n').filter((l) => !/"by":"cascade"/.test(l)).join('\n');
  const b = emptyBoard();
  foldJournal(b, old);
  assert.deepEqual([b.rows.T2.state, b.rows.T3.state], ['parked', 'parked']);
  assert.equal(boardView(b, {}).parked, 3);
  assert.equal(b.end?.parked, 3);
  const unreconciled = old.split('\n').filter((l) => !/"phase":"settled"/.test(l)).join('\n'); // no `end`: nothing says the rows are parked, so none is guessed
  const c = emptyBoard();
  foldJournal(c, unreconciled);
  assert.notEqual(c.rows.T2.state, 'parked');
});

// the guard against the whole class: after ANY scenario ends, the folded board says what state.json says
const names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, '')).sort();
for (const name of names) {
  test(`board = state at the end of the run: ${name}`, async () => {
    const { home, run } = await runScenario(name);
    assert.deepEqual(boardDivergences(home, run), []);
  });
}
