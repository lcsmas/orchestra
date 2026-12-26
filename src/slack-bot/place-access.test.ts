import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensurePlaceReadable } from './place-access.ts';
import type { SlackApi, SlackApiResult } from './api.ts';
import { parseSlackChannelLink, slackChannelLinkOf, slackMessageLink, slackPlaceRefusal } from '../shared/slack-listening-channel.ts';
import { matchSlackListenings, resolveSlackAwaited, slackListenedMessageFrom, type SlackListening } from '../shared/slack-listening.ts';

/** `answers[method]` in call order (the last one repeats); `calls` = the methods asked. */
function api(answers: Record<string, SlackApiResult[]>): SlackApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    call: async (method) => {
      calls.push(method);
      const q = answers[method] ?? [{ ok: false, error: 'unexpected' }];
      return q.length > 1 ? q.shift()! : q[0];
    },
  };
}

test('a readable channel is not joined; a public one without the bot is joined, then read again', async () => {
  const there = api({ 'conversations.history': [{ ok: true }] });
  assert.deepEqual(await ensurePlaceReadable(there, 'C0CHANNEL1'), { ok: true, joined: false });
  assert.deepEqual(there.calls, ['conversations.history']);
  const absent = api({ 'conversations.history': [{ ok: false, error: 'not_in_channel' }, { ok: true }], 'conversations.join': [{ ok: true }] });
  assert.deepEqual(await ensurePlaceReadable(absent, 'C0CHANNEL1'), { ok: true, joined: true });
  assert.deepEqual(absent.calls, ['conversations.history', 'conversations.join', 'conversations.history']);
});

test('refusals: the invitation to type, the missing permission by name; joined but still unreadable is a refusal', async () => {
  const hidden = api({ 'conversations.history': [{ ok: false, error: 'channel_not_found' }] });
  const r = await ensurePlaceReadable(hidden, 'C0PRIVATE1');
  assert.ok(!r.ok);
  assert.deepEqual(hidden.calls, ['conversations.history'], 'never joined');
  assert.match(slackPlaceRefusal(r.method, r), /\/invite @Orchestra/);
  const scope = await ensurePlaceReadable(api({ 'conversations.history': [{ ok: false, error: 'not_in_channel' }], 'conversations.join': [{ ok: false, error: 'missing_scope', needed: 'channels:join' }] }), 'C0CHANNEL1');
  assert.ok(!scope.ok);
  assert.match(slackPlaceRefusal(scope.method, scope), /lacks `channels:join`.*reinstall/);
  assert.doesNotMatch(slackPlaceRefusal(scope.method, scope), /invite/);
  assert.equal((await ensurePlaceReadable(api({ 'conversations.history': [{ ok: false, error: 'not_in_channel' }], 'conversations.join': [{ ok: true }] }), 'C0CHANNEL1')).ok, false);
});

test('channel links: only a link with no message is one; --whole-channel reads either; a heard message has its own link', () => {
  const channel = 'https://team.slack.com/archives/C0CHANNEL1';
  assert.deepEqual(parseSlackChannelLink(`<${channel}>`), { ok: true, channel: 'C0CHANNEL1' });
  assert.equal(parseSlackChannelLink(`${channel}/p1700000000000100`), null);
  assert.equal(parseSlackChannelLink('https://example.org/archives/C0CHANNEL1'), null);
  assert.equal(parseSlackChannelLink('https://team.slack.com/archives/D0CHAN')?.ok, false);
  assert.equal(slackChannelLinkOf(`${channel}/p1700000009000900?thread_ts=1700000000.000100&cid=C0CHANNEL1`), channel);
  assert.equal(slackChannelLinkOf('https://team.slack.com/team/U0ALICE01'), null);
  assert.equal(slackMessageLink(channel, { channel: 'C0CHANNEL1', ts: '1700000001.000200', threadTs: '1700000000.000100' }), `${channel}/p1700000001000200?thread_ts=1700000000.000100&cid=C0CHANNEL1`);
});

const payload = (event: Record<string, unknown>) => ({ team_id: 'T0TEAM', event: { type: 'message', channel: 'C0CHANNEL1', channel_type: 'channel', ts: '1700000001.000200', ...event } });

test('a bot is heard: by its user or its bot id, its words read from blocks or attachments', () => {
  const app = slackListenedMessageFrom(payload({ user: 'U0DEPLOY01', bot_id: 'B0DEPLOY01', text: 'deployment finished' }))!;
  assert.deepEqual([app.user, app.botId], ['U0DEPLOY01', 'B0DEPLOY01']);
  const hook = slackListenedMessageFrom(payload({ subtype: 'bot_message', bot_id: 'B0HOOK001', text: '', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'deployment finished' } }] }))!;
  assert.deepEqual([hook.user, hook.botId, hook.text], ['B0HOOK001', undefined, 'deployment finished']);
  const ecoute: SlackListening = { id: 'e1', workspaceId: 'w', team: 'T0TEAM', channel: 'C0CHANNEL1', awaited: [{ id: 'B0DEPLOY01', name: 'deploy' }], link: 'l', openedAt: 1 };
  assert.equal(matchSlackListenings(app, [ecoute], { ownerId: 'U0OWNER01' }).length, 1, 'awaited by bot id, the message has a user too');
});

test('a bot id resolves to itself; an all-caps name is a name', () => {
  const directory = [{ id: 'U0DEPLOY01', name: 'deploybot', botId: 'B0DEPLOY01' }, { id: 'U0BOB0001', name: 'BOB' }];
  assert.deepEqual(resolveSlackAwaited(['B0DEPLOY01', 'BOB'], directory, { ownerId: 'U0OWNER01' }), { ok: true, awaited: [{ id: 'B0DEPLOY01', name: 'deploybot' }, { id: 'U0BOB0001', name: 'BOB' }] });
});
