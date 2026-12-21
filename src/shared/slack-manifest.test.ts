import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SLACK_EVENT_SCOPES,
  SLACK_FEATURE_SCOPES,
  SLACK_MANIFEST_VERSION,
  SLACK_METHOD_SCOPES,
  looksLikeAppToken,
  looksLikeBotToken,
  looksLikeSlackUserId,
} from './slack-manifest.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/slack/app-manifest.json'), 'utf8'));
const botScopes: string[] = manifest.oauth_config.scopes.bot;
const botEvents: string[] = manifest.settings.event_subscriptions.bot_events;

const FAMILIES = 'chat|reactions|conversations|users|apps|auth|files|views|pins|bots|emoji|team|search|dnd|usergroups';
// a quoted name ('chat.postMessage'), a URL tail (…/api/chat.postMessage, `${base}/chat.postMessage`), or a client call (web.chat.postMessage(…))
const METHOD_RE = new RegExp(`(?:['"\`/]|\\b(?:client|web|app|slack)\\.)((?:${FAMILIES})\\.[a-z][A-Za-z]+)(?=['"\`(?\\s,)]|$)`, 'g');

/** Slack Web API methods named in a source text. */
export function slackMethodsIn(text: string): string[] {
  return [...text.matchAll(METHOD_RE)].map((m) => m[1]);
}

/** Every non-test source under src/ whose path says "slack" (the Slack process, its host, the routes), minus the scope table itself. */
function slackSources(dir = path.join(ROOT, 'src')): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...slackSources(p));
    else if (/slack/i.test(path.relative(path.join(ROOT, 'src'), p)) && /\.(ts|tsx|mjs|js)$/.test(e.name) && !/\.test\./.test(e.name) && e.name !== 'slack-manifest.ts') out.push(p);
  }
  return out;
}

test('the scanner sees a planted method call (an instrument that cannot fail proves nothing)', () => {
  assert.deepEqual(slackMethodsIn("await call('chat.postMessage', {}); const x = 'not.amethod';"), ['chat.postMessage']);
  assert.deepEqual(slackMethodsIn("fetch('https://slack.com/api/reactions.add', {})"), ['reactions.add']);
  assert.deepEqual(slackMethodsIn('fetch(`${base}/conversations.replies?x=1`)'), ['conversations.replies']);
  assert.deepEqual(slackMethodsIn('await client.chat.postEphemeral({ channel })'), ['chat.postEphemeral']);
  assert.deepEqual(slackMethodsIn('const a = this.users.info;'), []);
});

test('every Slack Web API method the sources call is in the scope table', () => {
  for (const f of slackSources()) {
    for (const m of slackMethodsIn(fs.readFileSync(f, 'utf8'))) {
      assert.ok(m in SLACK_METHOD_SCOPES, `${path.relative(ROOT, f)} calls ${m}: add it to SLACK_METHOD_SCOPES and grant its scope in docs/slack/app-manifest.json`);
    }
  }
});

test('the manifest grants exactly the scopes the code needs (methods + events), no more', () => {
  const need = new Set<string>([
    ...Object.values(SLACK_METHOD_SCOPES).flat().filter((s) => s !== 'connections:write'),
    ...Object.values(SLACK_EVENT_SCOPES),
    ...Object.values(SLACK_FEATURE_SCOPES),
  ]);
  assert.deepEqual([...botScopes].sort(), [...need].sort());
});

test('the manifest subscribes exactly to the events the code handles, in Socket Mode, with a bot user', () => {
  assert.deepEqual([...botEvents].sort(), Object.keys(SLACK_EVENT_SCOPES).sort());
  assert.equal(manifest.settings.socket_mode_enabled, true);
  assert.ok(manifest.features.bot_user.display_name);
  assert.ok(manifest.features.agent_view.agent_description, 'agent_view: without it the app is not listed in a group DM\'s « Add people »');
  assert.ok(!('assistant_view' in manifest.features));
  assert.equal(manifest.features.bot_user.always_online, true); // Socket Mode gives a bot no presence: without it the bot reads offline
  assert.equal(manifest.features.app_home.messages_tab_enabled, true); // a DM needs the Messages tab
  assert.equal(manifest.features.app_home.messages_tab_read_only_enabled, false);
  assert.ok(!('request_url' in manifest.settings.event_subscriptions), 'Socket Mode: no public URL (ADR 0015)');
});

test('the scopes are the spec list of #812 plus the group DM pair', () => {
  assert.deepEqual(
    [...botScopes].sort(),
    ['app_mentions:read', 'assistant:write', 'chat:write', 'reactions:write', 'channels:history', 'groups:history', 'im:history', 'im:read', 'mpim:history', 'mpim:read', 'users:read'].sort(),
  );
  assert.equal(SLACK_MANIFEST_VERSION, 4);
});

test('token shapes', () => {
  assert.ok(looksLikeBotToken('xoxb-1234567890-abcdefghij'));
  assert.ok(!looksLikeBotToken('xapp-1-A0123-456-abcdef'));
  assert.ok(looksLikeAppToken('xapp-1-A0123456-7890123-abcdef0123'));
  assert.ok(!looksLikeAppToken('xoxb-1234567890-abcdefghij'));
  assert.ok(looksLikeSlackUserId('U012ABCDEF'));
  assert.ok(!looksLikeSlackUserId('@lucas'));
});
