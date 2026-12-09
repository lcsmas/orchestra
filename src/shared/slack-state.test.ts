import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatLastDemande, slackStatusCopy, type SlackStatusInput } from './slack-state.ts';

const NOW = new Date(2026, 11, 9, 14, 8).getTime();
const view = (state: 'off' | 'connected' | 'disconnected', reason?: string, enabled = true, lastDemandeAt: number | null = null): SlackStatusInput => ({
  settings: { enabled, slackUserId: 'U012ABCDEF', defaultRepo: 'orchestra' },
  health: state === 'disconnected' ? { state, ...(reason ? { reason } : {}) } : { state },
  lastDemandeAt,
});

test('connected: green, no reason', () => {
  const c = slackStatusCopy(view('connected'), NOW);
  assert.equal(c.tone, 'ok');
  assert.equal(c.reason, null);
  assert.match(c.headline, /^Connected/);
});

test('disconnected: red, carries the host reason verbatim; a missing reason is said, not hidden', () => {
  const c = slackStatusCopy(view('disconnected', 'invalid_auth: the app-level token was revoked'), NOW);
  assert.equal(c.tone, 'bad');
  assert.equal(c.reason, 'invalid_auth: the app-level token was revoked');
  assert.match(slackStatusCopy(view('disconnected'), NOW).reason!, /no reason reported/);
});

test('off: never reads connected; it says the feature is off', () => {
  const c = slackStatusCopy(view('off', undefined, false), NOW);
  assert.equal(c.tone, 'off');
  assert.match(c.headline, /^Off/);
  assert.match(c.reason!, /feature is off/);
});

test('enabled without tokens (what the host reports: disconnected + « jetons Slack manquants ») reads red with that reason', () => {
  const c = slackStatusCopy(view('disconnected', 'jetons Slack manquants'), NOW);
  assert.equal(c.tone, 'bad');
  assert.equal(c.reason, 'jetons Slack manquants');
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
  const c = slackStatusCopy(view('connected', undefined, true, NOW), NOW);
  assert.match(c.lastDemande, /^Last demande: /);
  assert.ok(!/xox[bp]-|xapp-/.test(JSON.stringify(c)));
});
