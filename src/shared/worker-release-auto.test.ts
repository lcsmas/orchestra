// #351 — the pure rules: the reminder under a `worker_done`, shown once by `bus check`'s output, the delay setting, and each hold of the automatic Congé.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoWorkerReleaseHold, workerReleaseDelayError, workerReleaseReminder, normalizeWorkerReleaseDelayHours, type WorkerReleaseAutoFacts } from './worker-release-auto.ts';
import { batchToOutput, renderBatchMarkdown } from '../cli/bus-verbs.ts';
import type { BusBatch } from '../main/bus.ts';
import type { Workspace } from './types.ts';

const HOUR = 3_600_000;
const fleet = new Map<string, Workspace>([
  ['L', { id: 'L' } as Workspace],
  ['W', { id: 'W', parentId: 'L', namedByParent: 'L' } as Workspace],
]);
const lookup = (id: string) => fleet.get(id);
const reminder = (over: Partial<Parameters<typeof workerReleaseReminder>[0]> = {}) => workerReleaseReminder({ reader: 'L', kind: 'worker_done', sender: 'W', lookup, ...over });
const withWorker = (patch: Partial<Workspace>) => (id: string) => (id === 'W' ? { ...fleet.get('W')!, ...patch } : fleet.get(id));

test('#351 the reminder: under a covered worker’s worker_done, to its launcher only, with both commands', () => {
  assert.equal(reminder(), 'Finished worker: release it (`orchestra workspace release W`) or give it more work (`orchestra bus send --type dispatch --to W "<task>"`).');
  assert.equal(reminder({ kind: 'status' }), null);
  assert.equal(reminder({ reader: 'X' }), null);
  assert.equal(reminder({ lookup: withWorker({ namedByParent: undefined }) }), null);
  assert.equal(reminder({ lookup: withWorker({ conge: { by: 'L', at: 1, outcome: 'pending' } }) }), null);
  assert.notEqual(reminder({ lookup: withWorker({ conge: { by: 'L', at: 1, outcome: 'cancelled' } }) }), null);
});

test('#351 `check` shows the reminder on the first showing of the report only, in JSON and markdown', () => {
  const message = { sequence: 5, run_id: 'L', sender: 'W', recipient: 'L', kind: 'worker_done' as const, thread_id: null, body: 'done', created_at: 1 };
  const lot = (freshAbove: number): BusBatch => ({ delivery: { id: 1, run_id: 'L', reader: 'L', from_seq: 0, to_seq: 5, taken_at: 1, acked_at: null }, replay: freshAbove > 0, messages: [message], freshAbove });
  const out = (freshAbove: number) => batchToOutput({ runId: 'L', handle: 'L' }, lot(freshAbove), [], undefined, () => 'REMINDER');
  assert.equal(out(0).messages[0].reminder, 'REMINDER');
  assert.match(renderBatchMarkdown(out(0)), /done\nREMINDER\n/);
  assert.equal(out(5).messages[0].reminder, undefined);
});

test('#351 the delay: default 24 h, 0 = off, negative / non-number refused', () => {
  assert.equal(normalizeWorkerReleaseDelayHours(undefined), 24);
  assert.equal(normalizeWorkerReleaseDelayHours(0), 0);
  assert.equal(normalizeWorkerReleaseDelayHours('12'), 24);
  for (const bad of [-1, Number.NaN, Infinity, '1', null]) assert.notEqual(workerReleaseDelayError(bad), null, String(bad));
  assert.equal(workerReleaseDelayError(0.5), null);
});

const facts: WorkerReleaseAutoFacts = { refusal: null, doneAt: 1000, lastTurnAt: null, active: false, waiting: false, unfinishedDescendant: false, paused: false, conge: undefined };
const at = 1000 + 24 * HOUR;

test('#351 each rule holds the automatic Congé back on its own', () => {
  assert.equal(autoWorkerReleaseHold(facts, 24, at), null);
  assert.equal(autoWorkerReleaseHold(facts, 24, at - 1), 'too-soon');
  assert.equal(autoWorkerReleaseHold(facts, 0, at), 'off');
  assert.equal(autoWorkerReleaseHold({ ...facts, refusal: 'no' }, 24, at), 'not-covered');
  assert.equal(autoWorkerReleaseHold({ ...facts, doneAt: null }, 24, at), 'not-finished');
  assert.equal(autoWorkerReleaseHold({ ...facts, lastTurnAt: 1001 }, 24, at), 'too-soon');
  assert.equal(autoWorkerReleaseHold({ ...facts, active: true }, 24, at), 'turn');
  assert.equal(autoWorkerReleaseHold({ ...facts, waiting: true }, 24, at), 'question');
  assert.equal(autoWorkerReleaseHold({ ...facts, unfinishedDescendant: true }, 24, at), 'descendant');
  assert.equal(autoWorkerReleaseHold({ ...facts, paused: true }, 24, at), 'pause');
  assert.equal(autoWorkerReleaseHold({ ...facts, conge: { by: 'L', at: 1, outcome: 'pending' } }, 24, at), 'given');
  assert.equal(autoWorkerReleaseHold({ ...facts, conge: { by: 'host', at: 1000, outcome: 'archived' } }, 24, at), 'given');
  assert.equal(autoWorkerReleaseHold({ ...facts, conge: { by: 'L', at: 999, outcome: 'cancelled' } }, 24, at), null);
});
