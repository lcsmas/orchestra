import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatLastDemande, slackStatusCopy, SLACK_VIEW_UNREPORTED, type SlackStatus } from './slack-state.ts';

const NOW = new Date(2026, 11, 9, 14, 8).getTime();
const view = (state: 'off' | 'connected' | 'disconnected', reason?: string, enabled = true): SlackStatus['view'] => ({
  settings: { enabled, slackUserId: 'U012ABCDEF', defaultRepo: 'orchestra' },
  health: { state, ...(reason ? { reason } : {}) },
});

test('connected: green, no reason', () => {
  const c = slackStatusCopy({ view: view('connected'), lastDemandeAt: null }, NOW);
  assert.equal(c.tone, 'ok');
  assert.equal(c.reason, null);
  assert.match(c.headline, /^Connected/);
});

test('disconnected: red, carries the host reason verbatim; a missing reason is said, not hidden', () => {
  const c = slackStatusCopy({ view: view('disconnected', 'invalid_auth: the app-level token was revoked'), lastDemandeAt: null }, NOW);
  assert.equal(c.tone, 'bad');
  assert.equal(c.reason, 'invalid_auth: the app-level token was revoked');
  assert.match(slackStatusCopy({ view: view('disconnected'), lastDemandeAt: null }, NOW).reason!, /no reason reported/);
});

test('off: never reads connected, and names which cause the human can fix', () => {
  const offByDefault = slackStatusCopy({ view: view('off', undefined, false), lastDemandeAt: null }, NOW);
  assert.equal(offByDefault.tone, 'off');
  assert.match(offByDefault.reason!, /feature is off/);
  const noToken = slackStatusCopy({ view: view('off', undefined, true), lastDemandeAt: null }, NOW);
  assert.match(noToken.reason!, /gave no reason.*token or your Slack user id may be missing/);
  assert.equal(slackStatusCopy({ view: view('off', 'no tokens in the keyring'), lastDemandeAt: null }, NOW).reason, 'no tokens in the keyring');
});

test('the unreported view (host not started) is off', () => {
  const c = slackStatusCopy({ view: SLACK_VIEW_UNREPORTED, lastDemandeAt: null }, NOW);
  assert.equal(c.tone, 'off');
  assert.match(c.reason!, /not started/);
});

test('last demande: none yet / time + relative age', () => {
  assert.equal(formatLastDemande(null, NOW), 'No demande received yet');
  assert.equal(formatLastDemande(NaN, NOW), 'No demande received yet');
  assert.equal(formatLastDemande(NOW - 5 * 60_000, NOW), 'Last demande: 2026-12-09 14:03 (5 min ago)');
  assert.match(formatLastDemande(NOW - 10_000, NOW), /just now/);
  assert.match(formatLastDemande(NOW - 3 * 3600_000, NOW), /3 h ago/);
  assert.match(formatLastDemande(NOW - 5 * 86400_000, NOW), /5 days ago/);
});

test('the copy never carries a token even when the host reason does not (shape of the view has no token field)', () => {
  const c = slackStatusCopy({ view: view('connected'), lastDemandeAt: NOW }, NOW);
  assert.ok(!/xox[bp]-|xapp-/.test(JSON.stringify(c)));
});
