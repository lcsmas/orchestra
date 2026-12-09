// Bot slack (#813): the pure decision core.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideSlackEvent, formatSlackReply, slackEventFrom, stripMentions, filLieKeyOf, parseFilLieKey, formatDuration, SLACK_REPLY_CLIP, type SlackEvent } from './slack-core.ts';
import { normalizeSlackBotSettings, patchSlackBotSettings, redactSlackTokens } from './slack-bot.ts';

const S = { slackUserId: 'U0OWNER01', defaultRepo: '/repos/orchestra' };
const ev = (o: Partial<SlackEvent> = {}): SlackEvent => ({ type: 'app_mention', team: 'T0TEAM', channel: 'C0CHAN', user: 'U0OWNER01', ts: '1700000001.000100', text: '<@U0BOT> do it', dm: false, ...o });

test('owner mention at the top of a channel starts; the message is the thread root', () => {
  assert.deepEqual(decideSlackEvent(ev(), S), { kind: 'start', key: 'T0TEAM:C0CHAN:1700000001.000100', channel: 'C0CHAN', threadTs: '1700000001.000100', ts: '1700000001.000100', prompt: 'do it', repoPath: '/repos/orchestra' });
});
test('a mention inside a thread keys on the thread root; a linked thread sends', () => {
  const d = decideSlackEvent(ev({ ts: '1700000009.000100', threadTs: '1700000001.000100', linked: true }), S);
  assert.equal(d.kind, 'send');
  assert.equal((d as { key: string }).key, 'T0TEAM:C0CHAN:1700000001.000100');
});
test('a DM keys on the channel only', () => {
  const d = decideSlackEvent(ev({ type: 'message', dm: true }), S);
  assert.equal(d.kind, 'start');
  assert.equal((d as { key: string }).key, 'T0TEAM:C0CHAN');
  assert.equal('threadTs' in d, false);
});
test('owner check: anyone else runs nothing (a mention or DM earns a private note, a plain message nothing); an unconfigured owner, nothing at all', () => {
  for (const e of [ev({ user: 'U0OTHER002' }), ev({ user: 'U0OTHER002', linked: true }), ev({ user: 'U0OTHER002', type: 'message', dm: true })]) {
    const d = decideSlackEvent(e, S);
    assert.equal(d.kind, 'ephemeral-note', 'a colleague gets a private note, never a start / send / answer');
    assert.equal((d as { user: string }).user, 'U0OTHER002');
  }
  assert.deepEqual(decideSlackEvent(ev({ user: 'U0OTHER002', type: 'message', plain: true, threadTs: '1700000000.000100', linked: true }), S), { kind: 'ignore', reason: 'not-owner' });
  assert.deepEqual(decideSlackEvent(ev({ user: '' }), { ...S, slackUserId: '' }), { kind: 'ignore', reason: 'not-configured' });
});
test("an owner's plain thread message / DM in a bound fil lié is an answer; a DM falls through to a send, a thread message does not", () => {
  const plain = ev({ type: 'message', plain: true, threadTs: '1700000000.000100', ts: '1700000009.000100', text: 'option B', linked: true });
  assert.deepEqual(decideSlackEvent(plain, S), { kind: 'answer', key: 'T0TEAM:C0CHAN:1700000000.000100', channel: 'C0CHAN', threadTs: '1700000000.000100', ts: '1700000009.000100', text: 'option B', fallbackSend: false });
  assert.deepEqual(decideSlackEvent({ ...plain, linked: false }, S), { kind: 'ignore', reason: 'not-linked' }, 'an unbound thread message is never a demande');
  const dm = decideSlackEvent(ev({ type: 'message', dm: true, linked: true, text: 'yes' }), S);
  assert.equal(dm.kind, 'answer');
  assert.equal((dm as { fallbackSend: boolean }).fallbackSend, true);
  assert.equal('threadTs' in dm, false, 'a DM has no thread');
});
test('empty text is ignored with a reason; an unset default repo still starts (the repo step answers, #816)', () => {
  assert.equal(decideSlackEvent(ev({ text: '<@U0BOT>  ' }), S).kind, 'ignore');
  assert.equal((decideSlackEvent(ev(), { ...S, defaultRepo: '' }) as { repoPath: string }).repoPath, '');
});
test('slackEventFrom keeps app_mention and a DM; drops bots, edits, channel messages, junk', () => {
  const p = (e: Record<string, unknown>) => ({ team_id: 'T0TEAM', event: { channel: 'C0CHAN', user: 'U0OWNER01', ts: '1700000001.000100', text: 'x', ...e } });
  assert.equal(slackEventFrom(p({ type: 'app_mention' }))?.type, 'app_mention');
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'im' }))?.dm, true);
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'channel' })), null, 'a top-level channel message is never ours; a mention arrives as app_mention — never both');
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'channel', thread_ts: '1700000000.000100' }))?.plain, true, 'a plain thread message');
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'channel', thread_ts: '1700000000.000100', text: '<@U0BOT> hi' })), null, 'a thread message that mentions arrives as app_mention too');
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'im', bot_id: 'B1' })), null);
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'im', subtype: 'message_changed' })), null);
  assert.equal(slackEventFrom(p({ type: 'reaction_added' })), null);
  assert.equal(slackEventFrom(p({ type: 'app_mention', ts: '../x' })), null);
  assert.equal(slackEventFrom(null), null);
  assert.equal(slackEventFrom({ team_id: 'T0TEAM' }), null);
});
test('stripMentions removes the bot address only', () => {
  assert.equal(stripMentions('<@U0BOT> hi <@U0ZZZ|bob> there'), 'hi there');
});
test('fil lié key round trip', () => {
  assert.equal(filLieKeyOf({ team: 'T1', channel: 'D1' }), 'T1:D1');
  assert.deepEqual(parseFilLieKey('T1:C1:1.2'), { team: 'T1', channel: 'C1', threadTs: '1.2' });
  assert.equal(parseFilLieKey('a:b:c:d'), null);
  assert.equal(parseFilLieKey('bad key'), null);
});
test('formatSlackReply: result, duration, link ending #w=<id>, reaction', () => {
  const r = formatSlackReply({ text: 'done', outcome: 'ok', durationMs: 125_000, workspaceId: 'abc-1', mobileBase: 'https://h.ts.net:8445/' });
  assert.equal(r.reaction, 'white_check_mark');
  assert.match(r.text, /^done\n\n/);
  assert.match(r.text, /2 min 05 s/);
  assert.ok(r.text.endsWith('https://h.ts.net:8445/#w=abc-1'));
  assert.equal(formatSlackReply({ text: 'x', outcome: 'failed', durationMs: 1, workspaceId: 'a', mobileBase: '' }).reaction, 'x');
});
test('formatSlackReply: clipped near 3000 with « suite dans Orchestra », never a Slack control sequence', () => {
  const long = formatSlackReply({ text: 'mot '.repeat(2000), outcome: 'ok', durationMs: 5000, workspaceId: 'a', mobileBase: 'https://h.ts.net' });
  assert.match(long.text, /suite dans Orchestra/);
  assert.ok(long.text.length < SLACK_REPLY_CLIP + 300 && long.text.length > SLACK_REPLY_CLIP - 300, `${long.text.length}`);
  const esc = formatSlackReply({ text: '<!channel> a & b <@U1>', outcome: 'ok', durationMs: 1, workspaceId: 'a', mobileBase: '' });
  assert.ok(!/<!channel>|<@U1>/.test(esc.text) && esc.text.includes('&amp;'));
  assert.equal(/#w=/.test(esc.text), false, 'no Accès mobile base ⇒ no link');
  assert.equal(formatSlackReply({ text: 'x', outcome: 'ok', durationMs: 1, workspaceId: 'a', mobileBase: 'http://insecure' }).text.includes('#w='), false, 'https only');
});
test('formatDuration', () => {
  assert.deepEqual([0, 12_400, 61_000, 3_725_000, null].map(formatDuration), ['< 1 s', '12 s', '1 min 01 s', '1 h 02', '—']);
});
test('settings: off by default, fail closed, a token key is never kept', () => {
  assert.deepEqual(normalizeSlackBotSettings(undefined), { enabled: false, slackUserId: '', defaultRepo: '' });
  assert.equal(normalizeSlackBotSettings({ enabled: true, slackUserId: '' }).enabled, false);
  const kept = normalizeSlackBotSettings({ enabled: true, slackUserId: 'U0OWNER01', botToken: 'xoxb-1-secret' } as never);
  assert.equal(JSON.stringify(kept).includes('xoxb'), false);
  assert.equal(patchSlackBotSettings(normalizeSlackBotSettings(undefined), { enabled: true }).ok, false);
  assert.equal(patchSlackBotSettings(normalizeSlackBotSettings(undefined), { slackUserId: 'bob' }).ok, false);
});
test('redactSlackTokens', () => {
  assert.equal(redactSlackTokens('a xoxb-123456-abcdef b xapp-1-ABCDEFG c'), 'a [redacted-slack-token] b [redacted-slack-token] c');
});
