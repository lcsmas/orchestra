// Écoute Slack (#1075): the persisted table and the one wake path's gates. All ids and messages are invented (public repo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeSlackListening, configureSlackListenings, listSlackListenings, onSlackListeningsChanged, openSlackListening, recordSlackListeningDelivered } from './slack-listening.ts';
import { configureSlackListeningTurn, deliverSlackListening, wakeSlackListening } from './slack-listening-turn.ts';

const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ecoute-store-')), 'slack', 'ecoutes.json');
const lines: string[] = [];
configureSlackListenings(file, (l) => void lines.push(l));
const open = (workspaceId = 'ws-1'): string => openSlackListening({ workspaceId, team: 'T0TEAM', channel: 'C0CHANNEL1', threadTs: '1700000000.000100', awaited: [{ id: 'U0ALICE01', name: 'Alice' }], link: 'l' }).id;
const item = (ts: string) => ({ ts, user: 'U0ALICE01', author: 'Alice', place: 'p', text: 't' });
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function world(over: Partial<{ paused: boolean; memory: boolean; accepts: boolean }> = {}) {
  const w = { paused: false, memory: false, accepts: true, running: null as string | null, failed: 0, turns: [] as string[], ...over };
  configureSlackListeningTurn({
    workspaceState: () => 'live', paused: () => w.paused, heldForMemory: async () => w.memory,
    start: async (_ws, text) => { if (w.accepts) w.turns.push(text); return w.accepts; },
    runningTurn: () => w.running, onFailed: () => void w.failed++, log: () => {}, heldRetryMs: 20, retryMs: 20, busyPollMs: 5,
  });
  return w;
}

test('the table: owner-only file, change listeners, forward-only lastDeliveredTs, a torn file reads as empty with one line', () => {
  let changes = 0;
  const off = onSlackListeningsChanged(() => void changes++);
  const id = open();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  recordSlackListeningDelivered(id, '1700000005.000000');
  recordSlackListeningDelivered(id, '1700000004.000000');
  assert.equal(listSlackListenings()[0].lastDeliveredTs, '1700000005.000000');
  assert.equal(closeSlackListening(id), true);
  assert.equal(closeSlackListening(id), false);
  assert.equal(changes, 3);
  off();
  fs.writeFileSync(file, '{"version":1,"ecou');
  configureSlackListenings(file, (l) => void lines.push(l));
  assert.deepEqual(listSlackListenings(), []);
  assert.equal(lines.filter((l) => /unreadable/.test(l)).length, 1);
});

test('a Pause or a memory hold keeps the message, unmarked, and it is delivered when the gate opens', async () => {
  for (const gate of ['paused', 'memory'] as const) {
    const w = world({ [gate]: true });
    const id = open();
    assert.equal(await deliverSlackListening(id, [item('1700000001.000000')]), 'held');
    wakeSlackListening(id, item('1700000001.000000'));
    await sleep(60);
    assert.deepEqual([w.turns.length, listSlackListenings()[0].lastDeliveredTs], [0, undefined], gate);
    w[gate] = false;
    await sleep(80);
    assert.deepEqual([w.turns.length, listSlackListenings()[0].lastDeliveredTs], [1, '1700000001.000000'], gate);
    closeSlackListening(id);
  }
});

test('a refused start is retried with a growing delay, with nobody writing again; one failure per message, marked only once it started', async () => {
  let attempts = 0;
  const w = world({ accepts: false });
  configureSlackListeningTurn({
    workspaceState: () => 'live', paused: () => false, heldForMemory: async () => false, runningTurn: () => null,
    start: async (_ws, text) => { attempts++; if (w.accepts) w.turns.push(text); return w.accepts; },
    onFailed: () => void w.failed++, log: () => {}, retryMs: 40,
  });
  const id = open();
  wakeSlackListening(id, item('1700000001.000000'));
  await sleep(200); // tries at 0, 40, 120
  assert.ok(attempts >= 2 && attempts <= 3, `${attempts} attempts: retried, and not in a tight loop`);
  assert.deepEqual([w.failed, listSlackListenings()[0].lastDeliveredTs], [1, undefined]);
  w.accepts = true;
  await sleep(350);
  assert.deepEqual([w.turns.length, listSlackListenings()[0].lastDeliveredTs], [1, '1700000001.000000']);
  closeSlackListening(id);
});

test('the messages of two écoutes of one workspace received during a turn go in the ONE next turn', async () => {
  const w = world();
  w.running = 'turn-1';
  const [a, b] = [open(), open()];
  wakeSlackListening(a, item('1700000001.000000'));
  wakeSlackListening(b, item('1700000002.000000'));
  await sleep(40);
  w.running = null;
  await sleep(60);
  assert.equal(w.turns.length, 1);
  assert.equal(w.turns[0].match(/### Slack message/g)!.length, 2);
  assert.deepEqual(listSlackListenings().map((e) => e.lastDeliveredTs), ['1700000001.000000', '1700000002.000000']);
  for (const id of [a, b]) closeSlackListening(id);
});

test('a running turn is waited out: everything received during it goes in ONE turn, and a later turn does not starve the écoute', async () => {
  const w = world();
  w.running = 'turn-1';
  const id = open();
  wakeSlackListening(id, item('1700000001.000000'));
  wakeSlackListening(id, item('1700000002.000000'));
  await sleep(40);
  assert.deepEqual([w.turns.length, listSlackListenings()[0].lastDeliveredTs], [0, undefined]);
  w.running = 'turn-2'; // the awaited one ended, another is already running: the message is queued behind it
  await sleep(40);
  assert.equal(w.turns.length, 1);
  assert.equal(w.turns[0].match(/### Slack message/g)!.length, 2);
  closeSlackListening(id);
});

test('two écoutes of one workspace on one message wake it once; two workspaces are both woken', async () => {
  const w = world();
  const [a, b, c] = [open(), open(), open('ws-2')];
  for (const id of [a, b, c]) assert.equal(await deliverSlackListening(id, [item('1700000001.000000')]), 'delivered');
  assert.equal(w.turns.length, 2);
  for (const id of [a, b, c]) closeSlackListening(id);
});
