// #1214 — a Slack reply in a linked thread while the agent works is read in the SAME turn: that turn answers both demandes.
// The REAL routes and linked-thread file; only Slack (the op answers) and the session's turn input are faked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSlackRoutes } from './slack-routes.ts';
import { configureLinkedThread, recordLinkedThread, pendingSlackRequests } from './slack-linked-thread.ts';

const OWNER = 'U0OWNER01';
const KEY = 'T0TEAM:C0CHANNEL1:1700000000.000100';
const WS = 'ws-linked';

test('two demandes read in one turn get one reply, and the next turn posts nothing', async () => {
  configureLinkedThread(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'slack-inflight-')), 'fil-lie.json'));
  recordLinkedThread(KEY, WS);
  const sent: string[] = [];
  const posts: string[] = [];
  let input = '';
  const routes = createSlackRoutes({
    settings: () => ({ enabled: true, slackUserId: OWNER, defaultRepo: '' }),
    tokens: async () => ({}), repos: () => [], spawn: async () => ({ ok: false }),
    send: async (_id, text) => void sent.push(text),
    workspaceState: () => 'live', unarchive: async () => {}, mobileBase: () => '', setHealth: () => {},
    featureHome: () => os.tmpdir(), ecoutes: () => [], turnInput: () => input,
  });
  routes.handlers.stream!('/slack/events', (m) => {
    const msg = m as { t: string; item?: { text: string } };
    if (msg.t === 'reply') posts.push(msg.item!.text);
  });
  const demande = (text: string, ts: string) => routes.handlers.call('/slack/send', { user: OWNER, key: KEY, prompt: text, ts });
  assert.deepEqual([(await demande('fix the export', '1700000001.000100') as { ok: boolean }).ok, (await demande('and the header', '1700000002.000100') as { ok: boolean }).ok], [true, true]);
  input = sent.join('\n\n'); // one turn read both
  routes.onAgentEvent(WS, { type: 'turn-end', seq: 1, at: 1, resultText: 'Done both', isError: false, stopReason: 'end_turn', durationMs: 5 });
  assert.equal(posts.length, 1, 'one reply for the thread');
  assert.match(posts[0], /Done both/);
  assert.deepEqual(pendingSlackRequests(WS), [], 'nothing is still owed');
  input = 'typed in Orchestra';
  routes.onAgentEvent(WS, { type: 'turn-end', seq: 2, at: 2, resultText: 'unrelated', isError: false, stopReason: 'end_turn', durationMs: 5 });
  assert.equal(posts.length, 1, 'the next turn posts nothing');
});
