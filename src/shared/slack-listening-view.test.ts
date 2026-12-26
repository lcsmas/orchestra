import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alsoPrivateText, countText, markLabel, newerSlackListenings, placeText, sinceText, wakePlace, whoText, type SlackListeningView } from './slack-listening-view.ts';
import { buildSlackListeningPrompt } from './slack-listening.ts';
import { buildRenderItems } from './agent-render-items.ts';
import { digestQueuedPrompt } from './queued-prompt-digest.ts';

const view = (over: Partial<SlackListeningView> = {}): SlackListeningView => ({
  id: 'e1', workspaceId: 'ws-1', team: 'T0TEAM', channel: 'C0CHANNEL1', channelName: '#produit', threadTs: '1700000000.000100',
  awaited: [{ id: 'U0A', name: 'Alice' }], link: 'https://demo.slack.com/archives/C0CHANNEL1/p1700000000000100', openedAt: 0, ...over,
});

test('wording: who, where, since, count, the mark label', () => {
  assert.equal(whoText(view()), 'Alice');
  assert.equal(whoText({ awaited: [{ id: '1', name: 'Alice' }, { id: '2', name: 'Bob' }, { id: '3', name: 'Chloé' }] }), 'Alice, Bob et Chloé');
  assert.equal(placeText(view()), 'un fil de #produit');
  assert.equal(placeText(view({ threadTs: undefined })), '#produit');
  assert.equal(sinceText(0, 30_000), 'à l’instant');
  assert.equal(sinceText(0, 25 * 60_000), 'depuis 25 min');
  assert.equal(sinceText(0, 2 * 3_600_000 + 1), 'depuis 2 h');
  assert.equal(sinceText(0, 72 * 3_600_000), 'depuis 3 j');
  assert.equal(alsoPrivateText(false), ' et dans tes messages privés');
  assert.equal(alsoPrivateText(true), '', 'nothing promised while direct messages are not covered');
  assert.equal(countText(0), 'aucune écoute');
  assert.equal(countText(2), '2 écoutes');
  assert.equal(markLabel([view()], true), 'Slack coupé — Attend Alice');
});

test('an older pull never overwrites a newer push', () => {
  const push = { rev: 5, down: false, ecoutes: [] };
  assert.equal(newerSlackListenings(push, { rev: 4, down: true, ecoutes: [] }), push);
  assert.equal(newerSlackListenings(null, push), push);
  assert.equal(newerSlackListenings(null, [] as never), null, 'an answer that is no snapshot is ignored');
  assert.equal(newerSlackListenings(push, null), push);
});

test('a turn started by an écoute is its own row with the Slack message (author, place, text); a human turn is not', () => {
  const ecoute = view();
  const text = buildSlackListeningPrompt(ecoute, [{ ts: '1700000001.000100', user: 'U0A', author: 'Alice', place: '#produit', text: 'c’est bon, la clé est là' }]);
  const items = buildRenderItems([
    { id: 'u1', role: 'user', text, at: 1_700_000_001_000 },
    { id: 'u2', role: 'user', text: 'Slack écoute — tu en penses quoi ?', at: 1_700_000_002_000 },
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, 'slack-ecoute');
  assert.deepEqual(items[0].kind === 'slack-ecoute' && items[0].messages.map((m) => [m.author, m.place, m.text]), [['Alice', '#produit', 'c’est bon, la clé est là']]);
  assert.equal(items[1].kind, 'message', 'a human turn quoting the header stays a bubble');
});

test('a queued écoute turn reads as the Slack message in the queue tray', () => {
  const text = buildSlackListeningPrompt(view(), [{ ts: '1700000001.000100', user: 'U0A', author: 'Alice', place: '#produit', text: 'c’est bon' }]);
  const d = digestQueuedPrompt(text, false);
  assert.deepEqual([d.kind, d.title, d.meta], ['slack', 'c’est bon', 'Alice · #produit']);
  assert.equal(digestQueuedPrompt(text, true).kind, 'you', 'the human pasting it stays theirs');
});

test('a wake turn place reads in the views’ words, for a thread and a whole channel', () => {
  const link = 'https://demo.slack.com/archives/C0CHANNEL1/p1700000000000100';
  const names = { C0CHANNEL1: '#produit' };
  assert.deepEqual(wakePlace(`channel C0CHANNEL1, thread ${link}`, names), { text: 'un fil de #produit', link });
  assert.deepEqual(wakePlace(`channel C0CHANNEL1, in a thread, ${link}`, names), { text: 'un fil de #produit', link });
  assert.deepEqual(wakePlace(`channel C0CHANNEL1, top level, ${link}`, names), { text: '#produit', link });
  assert.deepEqual(wakePlace('#produit', names), { text: '#produit' });
});
