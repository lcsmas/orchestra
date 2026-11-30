// #724 — the HOST's wake and a fanout member's inbox agree: a member is woken by its loop only (`readPendingReaders`' `onlySender`, set from the no-agent mark by `wakeRosterEntry`). A message its inbox filters out
// (a peer's broadcast, a peer's question) must not wake it: a wake alone changes nothing, and it confirms the agent's belief that it is waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as bus from './bus.ts';
import { readPendingReaders } from './bus-wake.ts';

const RUN = 'loop';
function db(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-star-wake-'));
  const d = bus.openBus(path.join(dir, 'bus.sqlite'));
  t.after(() => { try { d.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });
  return d;
}
const pending = (d: ReturnType<typeof db>, onlySender?: string): boolean => readPendingReaders(d, [{ reader: 'impl-a', runId: RUN, ...(onlySender ? { onlySender } : {}) }])[0].pending;

test('#724 wake: a peer\'s broadcast, a peer\'s directed status and a peer\'s question wake a member NOT; the loop\'s order does', (t) => {
  const d = db(t);
  bus.send(d, { runId: RUN, sender: 'impl-b', recipient: null, kind: 'status', body: 'T1 merged (broadcast)' });
  bus.send(d, { runId: RUN, sender: 'impl-b', recipient: 'impl-a', kind: 'status', body: 'directed' });
  bus.send(d, { runId: RUN, sender: 'impl-b', recipient: 'impl-a', kind: 'question', body: 'which name?' });
  assert.equal(pending(d), true, 'control: a reader outside a fanout run IS woken by a peer');
  assert.equal(pending(d, 'loop'), false, 'a fanout member is not');
  bus.send(d, { runId: RUN, sender: 'loop', recipient: 'impl-a', kind: 'status', body: 'CONNECT T1 aaaa' });
  assert.equal(pending(d, 'loop'), true, 'its loop\'s order wakes it');
});

test('#724 wake: the filtered readers do not hide the pending run set either (the wake order names the loop\'s run only)', (t) => {
  const d = db(t);
  bus.send(d, { runId: RUN, sender: 'impl-b', recipient: null, kind: 'status', body: 'noise' });
  const [p] = readPendingReaders(d, [{ reader: 'impl-a', runId: RUN, onlySender: 'loop' }]);
  assert.deepEqual([p.pending, p.pendingRunIds ?? [], p.unackedThroughSeq], [false, [], 0]);
});
