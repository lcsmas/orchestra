// Unit coverage for the pending-prompt identity that replaced text matching
// (issue #57 fault a). The end-to-end reproduction — real captured envelope
// through the REAL backfill — lives in scripts/verify-peer-redelivery.mjs;
// these pin the pure contract that fix rests on.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { classifyUserText } from './agent-events.ts';
import {
  countConsumedKeys,
  filterUnconsumedPrompts,
  normalizePendingPrompts,
  pendingPromptKey,
  unreadPrompts,
} from './pending-prompts.ts';

// #441 — the CURRENT one-command reply footer formatPeerMessage emits; the #169 two-alternative footer and the pre-#169 one still strip.
const envelope = (from: string, id: string, body: string) =>
  `[message from agent '${from}' (${id})]\n${body}\n\n` +
  `Reply with: orchestra send --type status --to ${id} "<reply>"`;
const twoAlternativeEnvelope = (from: string, id: string, body: string) =>
  `[message from agent '${from}' (${id})]\n${body}\n\n` +
  `Reply with: orchestra send --type status --to ${id} "<reply>" ` +
  `(bus run) — or orchestra message ${id} "<reply>" on a legacy delivery-OFF run`;
// The pre-#169 footer that on-disk transcripts still carry.
const legacyEnvelope = (from: string, id: string, body: string) =>
  `[message from agent '${from}' (${id})]\n${body}\n\nReply with: orchestra message ${id} "<reply>"`;

test('the key survives the backfill stripping the peer envelope (the whole bug)', () => {
  const body = 'stand down and wait for the re-brief';
  // What sdkSend persists vs what the transcript backfill renders.
  const stored = envelope('triage', 'ws-1', body);
  assert.equal(pendingPromptKey({ text: stored }), pendingPromptKey({ text: body }));
});

test('#169 the LEGACY peer-message footer strips to the same identity (backfill)', () => {
  const body = 'stand down and wait for the re-brief';
  // A pre-#169 on-disk delivery and a live one must share the prompt identity, or
  // a re-delivery would dedup as a different body (the #57-class trap).
  assert.equal(
    pendingPromptKey({ text: legacyEnvelope('triage', 'ws-1', body) }),
    pendingPromptKey({ text: body }),
  );
  // And the current footer strips to the SAME thing as the legacy one.
  assert.equal(
    pendingPromptKey({ text: envelope('triage', 'ws-1', body) }),
    pendingPromptKey({ text: legacyEnvelope('triage', 'ws-1', body) }),
  );
  assert.equal(
    pendingPromptKey({ text: twoAlternativeEnvelope('triage', 'ws-1', body) }),
    pendingPromptKey({ text: legacyEnvelope('triage', 'ws-1', body) }),
  );
});

test('the legacy socket-curl footer is stripped too', () => {
  const body = 'ping';
  const legacy = `[message from agent 'a' (id1)]\n${body}\n\nReply via the orchestra socket: curl -s --unix-socket "$X" http://x/message`;
  assert.equal(pendingPromptKey({ text: legacy }), pendingPromptKey({ text: body }));
});

test('trailing whitespace does not mint a different identity', () => {
  assert.equal(pendingPromptKey({ text: 'hello  ' }), pendingPromptKey({ text: 'hello' }));
  assert.equal(pendingPromptKey({ text: 'a\nb' }), pendingPromptKey({ text: 'a b' }));
});

test('DIFFERENT bodies get different keys (the key discriminates)', () => {
  assert.notEqual(pendingPromptKey({ text: 'do X' }), pendingPromptKey({ text: 'do Y' }));
  // Two senders posting the same body DO share a key — the key matches the
  // TRANSCRIPT, it is not an identity. That is why entries also carry a
  // per-send `id` and why consumption is counted as a MULTISET: the earlier
  // claim here, that a shared key "can only cause an under-delivery if BOTH
  // were lost", was FALSE and was measured to drop a message (review finding
  // F2 — 2 pending, 1 consumed occurrence, 0 recovered). Recorded rather than
  // deleted so the disproved reasoning is not re-derived.
  assert.equal(
    pendingPromptKey({ text: envelope('alpha', 'w1', 'ok') }),
    pendingPromptKey({ text: envelope('beta', 'w2', 'ok') }),
  );
});

test('an empty / missing text keys without throwing', () => {
  assert.equal(typeof pendingPromptKey({}), 'string');
  assert.equal(pendingPromptKey({ text: null }), pendingPromptKey({ text: '' }));
});

test('filterUnconsumedPrompts keeps only what the transcript lacks', () => {
  const a = { id: 'i1', key: pendingPromptKey({ text: 'ran' }), text: 'ran' };
  const b = { id: 'i2', key: pendingPromptKey({ text: 'lost' }), text: 'lost' };
  const consumed = new Set([a.key]);
  assert.deepEqual(filterUnconsumedPrompts([a, b], consumed), [b]);
});

test('a genuinely lost prompt is ALWAYS still recoverable (the anti-drop control)', () => {
  const p = { id: 'i1', key: pendingPromptKey({ text: 'never ran' }), text: 'never ran' };
  assert.deepEqual(filterUnconsumedPrompts([p], new Set()), [p]);
});

// ── MULTIPLICITY (review finding F2) ────────────────────────────────────────
// The suite used to test only SINGLE entries, so it was structurally incapable
// of catching the drop below: N entries sharing a body were all suppressed by
// ONE consumed occurrence. Every case here uses N>1 deliberately.

test('two senders, same body, ONE ran -> the other is still recovered', () => {
  const body = 'ledger updated: re-read the artifact';
  const key = pendingPromptKey({ text: body });
  const two = [
    { id: 'send-ops', key, text: body },
    { id: 'send-lead', key, text: body },
  ];
  const recovered = filterUnconsumedPrompts(two, countConsumedKeys([{ text: body }]));
  assert.equal(recovered.length, 1, 'one consumed occurrence must cancel exactly one entry');
});

test('two senders, same body, BOTH ran -> nothing recovered', () => {
  const body = 'same text';
  const key = pendingPromptKey({ text: body });
  const two = [
    { id: 'a', key, text: body },
    { id: 'b', key, text: body },
  ];
  const consumed = countConsumedKeys([{ text: body }, { text: body }]);
  assert.deepEqual(filterUnconsumedPrompts(two, consumed), []);
});

test('two senders, same body, NEITHER ran -> both recovered', () => {
  const body = 'same text';
  const key = pendingPromptKey({ text: body });
  const two = [
    { id: 'a', key, text: body },
    { id: 'b', key, text: body },
  ];
  assert.equal(filterUnconsumedPrompts(two, countConsumedKeys([])).length, 2);
});

test('the multiset never over-cancels: 3 consumed, 2 pending -> 0 recovered, no throw', () => {
  const body = 'x';
  const key = pendingPromptKey({ text: body });
  const two = [
    { id: 'a', key, text: body },
    { id: 'b', key, text: body },
  ];
  const consumed = countConsumedKeys([{ text: body }, { text: body }, { text: body }]);
  assert.deepEqual(filterUnconsumedPrompts(two, consumed), []);
});

test('a bare Set still means "one occurrence" (back-compat with existing callers)', () => {
  const body = 'y';
  const key = pendingPromptKey({ text: body });
  const two = [
    { id: 'a', key, text: body },
    { id: 'b', key, text: body },
  ];
  assert.equal(filterUnconsumedPrompts(two, new Set([key])).length, 1);
});

test('countConsumedKeys tallies occurrences, and a peer envelope counts as its body', () => {
  const body = 'ping';
  const counts = countConsumedKeys([
    { text: body },
    { text: `[message from agent 'a' (w1)]\n${body}\n\nReply with: orchestra message w1 "<reply>"` },
  ]);
  assert.equal(counts.get(pendingPromptKey({ text: body })), 2);
});

test('entries with DIFFERENT bodies are unaffected by each other counts', () => {
  const a = { id: 'a', key: pendingPromptKey({ text: 'alpha' }), text: 'alpha' };
  const b = { id: 'b', key: pendingPromptKey({ text: 'beta' }), text: 'beta' };
  const recovered = filterUnconsumedPrompts([a, b], countConsumedKeys([{ text: 'alpha' }]));
  assert.deepEqual(recovered.map((p) => p.id), ['b']);
});

test('legacy string[] entries migrate rather than being dropped', () => {
  const got = normalizePendingPrompts(['old prompt']);
  assert.equal(got.length, 1);
  assert.equal(got[0].text, 'old prompt');
  assert.equal(got[0].key, pendingPromptKey({ text: 'old prompt' }));
  assert.ok(got[0].id, 'a migrated entry must still get a per-send id');
});

test('two legacy entries with the SAME body stay distinguishable', () => {
  // They are two real prompts; collapsing them is the F2 drop in another guise.
  const got = normalizePendingPrompts(['dup', 'dup']);
  assert.equal(got.length, 2);
  assert.notEqual(got[0].id, got[1].id, 'ids must be unique per entry');
  assert.equal(got[0].key, got[1].key, 'but the transcript key is shared, by design');
});

test('normalizePendingPrompts is total: junk in, empty out', () => {
  assert.deepEqual(normalizePendingPrompts(undefined), []);
  assert.deepEqual(normalizePendingPrompts(null), []);
  assert.deepEqual(normalizePendingPrompts('nope'), []);
  assert.deepEqual(normalizePendingPrompts([null, 42, {}, '   ']), []);
});

test('normalizePendingPrompts preserves the peer origin so a resend stays tagged', () => {
  const got = normalizePendingPrompts([
    { key: 'k', text: 'hi', peer: { from: 'w1', name: 'alpha' } },
  ]);
  assert.deepEqual(got[0].peer, { from: 'w1', name: 'alpha' });
});

test('a malformed peer field is dropped, not half-carried', () => {
  const got = normalizePendingPrompts([{ key: 'k', text: 'hi', peer: { from: 'w1' } }]);
  assert.equal(got[0].peer, undefined);
});

// ── LEAD RULING on the resend shape (issue #57) ─────────────────────────────
// Replay each undelivered prompt as its OWN turn, retagged with its original
// sender; the fused `join('\n')` shape is rejected. Two refinements ride with
// the ruling and are pinned here:
//   (1) the tag must be the STRUCTURAL peer-origin tag, so a replay renders as
//       an issue-#56 compact peer row and never as a human-shaped turn;
//   (2) ordering must preserve arrival order when known.

test('RULING: recovery preserves ARRIVAL ORDER through append + filter', () => {
  const bodies = ['first from ops', 'second from lead', 'third from verifier'];
  const pending = bodies.map((text, i) => ({
    id: `send-${i}`,
    key: pendingPromptKey({ text }),
    text,
  }));
  // The MIDDLE one ran before the quit; the survivors must keep their order.
  const consumed = countConsumedKeys([{ text: bodies[1] }]);
  const missing = filterUnconsumedPrompts(pending, consumed).map((p) => p.text);
  assert.deepEqual(missing, [bodies[0], bodies[2]], 'survivors must stay in arrival order');
});

test('RULING: filtering never reorders, even when everything survives', () => {
  const bodies = ['a', 'b', 'c', 'd'];
  const pending = bodies.map((text, i) => ({ id: `s${i}`, key: pendingPromptKey({ text }), text }));
  assert.deepEqual(
    filterUnconsumedPrompts(pending, countConsumedKeys([])).map((p) => p.text),
    bodies,
  );
});

test('RULING: normalizePendingPrompts preserves order (store round-trip)', () => {
  const bodies = ['one', 'two', 'three'];
  assert.deepEqual(normalizePendingPrompts(bodies).map((p) => p.text), bodies);
});

test('RULING: a recovered peer entry keeps the sender needed to RETAG it', () => {
  // The retag is structural: `peer` survives the store round-trip so
  // recoverPendingPrompts can rebuild `{kind:'peer', ...}` for sdkSend. If this
  // is dropped, a replayed peer message re-enters shaped like a human turn.
  const stored = [{ id: 's1', key: 'k', text: 'body', peer: { from: 'ws-ops', name: 'ops' } }];
  const got = normalizePendingPrompts(stored);
  assert.deepEqual(got[0].peer, { from: 'ws-ops', name: 'ops' });
});

test('a slash command typed by its short name is recognised under the full name the transcript records', () => {
  // The CLI resolves `/implement` to its plugin's skill and writes THAT name; the prompt was re-sent at every app start.
  const raw =
    '<command-message>my-plugin:implement</command-message>\n<command-name>/my-plugin:implement</command-name>\n<command-args>all the rest</command-args>';
  const shown = classifyUserText(raw);
  assert.equal(shown.kind, 'command');
  const pending = normalizePendingPrompts(['/implement all the rest']);
  assert.deepEqual(filterUnconsumedPrompts(pending, countConsumedKeys([shown as { text: string }])), []);
});

test('a slash command that did NOT run stays recoverable: other name, other args, or plain text', () => {
  const pending = normalizePendingPrompts(['/implement all the rest']);
  for (const text of ['/my-plugin:review all the rest', '/my-plugin:implement the first', 'implement all the rest', 'my-plugin:implement all the rest']) {
    assert.equal(filterUnconsumedPrompts(pending, countConsumedKeys([{ text }])).length, 1, text);
  }
});

// #1213 — « was it read? »: by send uuid first, then by body, never against a message older than the prompt.
test('unreadPrompts: a send uuid (opening or in flight) or a later message of the same body marks a prompt read', () => {
  const p = (id: string, text: string, at?: number) => ({ id, key: pendingPromptKey({ text }), text, ...(at === undefined ? {} : { at }) });
  const history = [
    { text: 'continue', rewindId: 'old', at: 10 },
    { text: 'whatever the line says', rewindId: 'a', at: 110 },
    { text: 'in flight', sourceUuids: ['b'], at: 120 },
    { text: 'resent body', rewindId: 'other', at: 130 },
  ];
  const owed = [p('a', 'first', 100), p('b', 'second', 100), p('c', 'continue', 100), p('d', 'resent body', 100)];
  assert.deepEqual(unreadPrompts(owed, history).map((x) => x.id), ['c']);
  assert.deepEqual(unreadPrompts([p('e', 'continue')], history), [], 'an entry with no send time matches any occurrence, as before');
  assert.equal(normalizePendingPrompts([p('f', 'x', 7)])[0].at, 7, 'the send time survives the store');
});
