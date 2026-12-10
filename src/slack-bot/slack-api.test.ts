// `orchestra slack read` failed with a bare `invalid_arguments`: the client sent `conversations.replies` as application/json, a method
// that only reads form bodies — Slack drops a JSON body's arguments (measured: `api.test` echoes `args: {}`), so `channel`/`ts` never
// arrived. The fetch below behaves like Slack on that point; the error tests pin that a failure names the method and the argument.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSlackApi, slackErrorText } from './api.ts';

type Seen = { url: string; contentType: string; auth: string; args: Record<string, string> };

/** Slack's behaviour for a form-only read method: arguments come from a form body; a JSON body arrives empty. */
function slackLikeFetch(seen: Seen[]): typeof fetch {
  return (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const contentType = init.headers['Content-Type'] ?? '';
    const args: Record<string, string> = contentType.startsWith('application/x-www-form-urlencoded') ? Object.fromEntries(new URLSearchParams(init.body)) : {};
    seen.push({ url, contentType, auth: init.headers.Authorization ?? '', args });
    const reply = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    if (!args.channel) return reply({ ok: false, error: 'invalid_arguments', response_metadata: { messages: ['[ERROR] missing required field: channel'] } });
    if (!args.ts) return reply({ ok: false, error: 'invalid_arguments', response_metadata: { messages: ['[ERROR] missing required field: ts'] } });
    return reply({ ok: true, messages: [{ ts: args.ts, text: 'hi' }] });
  }) as unknown as typeof fetch;
}

test('a read call reaches Slack as a form body carrying channel, ts and limit', async () => {
  const seen: Seen[] = [];
  const api = createSlackApi({ botToken: 'xoxb-t', appToken: 'xapp-t', base: 'http://slack.test/api', fetchImpl: slackLikeFetch(seen) });
  const r = await api.call('conversations.replies', { channel: 'C0BG5A2AMD4', ts: '1796894871.291869', limit: 200 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(seen[0].args, { channel: 'C0BG5A2AMD4', ts: '1796894871.291869', limit: '200' });
  assert.equal(seen[0].auth, 'Bearer xoxb-t'); // the token stays in the header, never in the body
});

test('booleans and absent values encode as Slack reads them', async () => {
  const seen: Seen[] = [];
  const api = createSlackApi({ botToken: 'b', appToken: 'a', base: 'http://slack.test/api', fetchImpl: slackLikeFetch(seen) });
  await api.call('chat.postMessage', { channel: 'C1', text: 'a&b=c', unfurl_links: false, thread_ts: undefined });
  assert.deepEqual(seen[0].args, { channel: 'C1', text: 'a&b=c', unfurl_links: 'false' });
});

test('an invalid_arguments failure carries Slack\'s own words naming the argument', async () => {
  const api = createSlackApi({ botToken: 'b', appToken: 'a', base: 'http://slack.test/api', fetchImpl: slackLikeFetch([]) });
  const r = await api.call('conversations.replies', { channel: 'C0BG5A2AMD4', limit: 200 });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid_arguments');
  assert.match(String(r.detail), /missing required field: ts/);
  const text = slackErrorText('conversations.replies', r, { channel: 'C0BG5A2AMD4', limit: 200 });
  assert.match(text, /conversations\.replies/);
  assert.match(text, /invalid_arguments/);
  assert.match(text, /missing required field: ts/);
});

test('without Slack\'s detail the message still names the method and the arguments that were sent', () => {
  const text = slackErrorText('conversations.replies', { ok: false, error: 'invalid_arguments' }, { channel: 'C1', ts: '1.2', limit: 200 });
  assert.match(text, /^invalid_arguments/);
  assert.match(text, /conversations\.replies\(channel, ts, limit\)/);
  assert.doesNotMatch(text, /C1|1\.2/); // names, not values
});
