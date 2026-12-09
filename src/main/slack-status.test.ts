import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bindSlackBotView, recordSlackDemande, slackStatus } from './slack-status.ts';
import { lastDemandeFileIn, readLastDemandeIn, recordLastDemandeIn } from './slack-last-demande.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'slack-status-'));

test('last demande: absent / malformed ⇒ null; recorded ⇒ read back; the newest write wins; no temp file left', () => {
  const dir = tmp();
  assert.equal(readLastDemandeIn(dir), null);
  fs.writeFileSync(lastDemandeFileIn(dir), '{not json');
  assert.equal(readLastDemandeIn(dir), null);
  fs.writeFileSync(lastDemandeFileIn(dir), JSON.stringify({ at: 'yesterday' }));
  assert.equal(readLastDemandeIn(dir), null);
  recordLastDemandeIn(dir, 1000);
  recordLastDemandeIn(dir, 2000);
  assert.equal(readLastDemandeIn(dir), 2000);
  assert.deepEqual(fs.readdirSync(dir), ['last-demande.json']);
});

test('recording into an unwritable place never throws', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'file'), 'x');
  assert.doesNotThrow(() => recordLastDemandeIn(path.join(dir, 'file', 'sub'), 5));
});

test('status: unbound host ⇒ off (never connected); bound ⇒ the host view + the recorded arrival', () => {
  const dir = tmp();
  bindSlackBotView(null);
  assert.equal(slackStatus(dir).view.health.state, 'off');
  assert.equal(slackStatus(dir).lastDemandeAt, null);
  bindSlackBotView(() => ({ settings: { enabled: true, slackUserId: 'U1ABCDEFG', defaultRepo: 'r' }, health: { state: 'connected' } }));
  recordSlackDemande(1234, dir);
  const s = slackStatus(dir);
  assert.equal(s.view.health.state, 'connected');
  assert.equal(s.lastDemandeAt, 1234);
  bindSlackBotView(null);
});

test('status: a host view that throws reads disconnected with the reason, not a crash', () => {
  bindSlackBotView(() => {
    throw new Error('boom');
  });
  const s = slackStatus(tmp());
  assert.equal(s.view.health.state, 'disconnected');
  assert.match(s.view.health.reason!, /boom/);
  bindSlackBotView(null);
});
