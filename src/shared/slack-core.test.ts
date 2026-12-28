// Bot slack (#813): the pure decision core.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideSlackEvent, eventKey, formatSlackReply, isGroupDmPayload, slackEventFrom, stripMentions, linkedThreadKeyOf, parseLinkedThreadKey, formatDuration, formatSlackFollowUp, mobileSlackLink, slackMrkdwnFrom, SLACK_REPLY_CLIP, type SlackEvent } from './slack-core.ts';
import { normalizeSlackBotSettings, patchSlackBotSettings, redactSlackTokens } from './slack-bot.ts';

const S = { slackUserId: 'U0OWNER01', defaultRepo: '/repos/orchestra', botUserId: 'U0BOT' };
const ev = (o: Partial<SlackEvent> = {}): SlackEvent => ({ type: 'app_mention', team: 'T0TEAM', channel: 'C0CHAN', user: 'U0OWNER01', ts: '1700000001.000100', text: '<@U0BOT> do it', dm: false, ...o });

test('owner mention at the top of a channel starts; the message is the thread root', () => {
  assert.deepEqual(decideSlackEvent(ev(), S), { kind: 'start', key: 'T0TEAM:C0CHAN:1700000001.000100', channel: 'C0CHAN', threadTs: '1700000001.000100', ts: '1700000001.000100', prompt: 'do it', repoPath: '/repos/orchestra' });
});
test('a mention inside a thread keys on the thread root; a linked thread sends', () => {
  const d = decideSlackEvent(ev({ ts: '1700000009.000100', threadTs: '1700000001.000100', linked: true }), S);
  assert.equal(d.kind, 'send');
  assert.equal((d as { key: string }).key, 'T0TEAM:C0CHAN:1700000001.000100');
});
const BOT_DM = { ...S, botDmChannel: 'D0BOTDM' };
const dmEv = (o: Partial<SlackEvent> = {}): SlackEvent => ev({ type: 'message', dm: true, channel: 'D0BOTDM', text: 'do it', ...o });
test('#1080: a DM with the bot is keyed by thread like a channel', () => {
  const top = decideSlackEvent(dmEv(), BOT_DM);
  assert.deepEqual(top, { kind: 'start', key: 'T0TEAM:D0BOTDM:1700000001.000100', channel: 'D0BOTDM', threadTs: '1700000001.000100', ts: '1700000001.000100', prompt: 'do it', repoPath: '/repos/orchestra' });
  const reply = decideSlackEvent(dmEv({ ts: '1700000009.000100', threadTs: '1700000001.000100' }), BOT_DM);
  assert.equal((reply as { key: string }).key, 'T0TEAM:D0BOTDM:1700000001.000100');
  assert.equal(eventKey(dmEv()), 'T0TEAM:D0BOTDM:1700000001.000100');
  assert.equal(eventKey(dmEv({ ts: '1700000009.000100', threadTs: '1700000001.000100' })), 'T0TEAM:D0BOTDM:1700000001.000100');
});
test('#1080: only the owner\'s conversation with the bot: another direct conversation, or one not identified, starts, continues and answers nothing', () => {
  for (const [e, s] of [
    [dmEv({ channel: 'D0COLLEAG' }), BOT_DM],
    [dmEv({ channel: 'D0COLLEAG', linked: true }), BOT_DM],
    [dmEv(), S],
    [dmEv({ linked: true }), { ...S, botDmChannel: '' }],
  ] as const) assert.deepEqual(decideSlackEvent(e, s), { kind: 'ignore', reason: 'not-bot-dm' });
});
test('owner check: anyone else runs nothing and is sent nothing; an unconfigured owner, nothing at all', () => {
  for (const e of [ev({ user: 'U0OTHER002' }), ev({ user: 'U0OTHER002', linked: true }), ev({ user: 'U0OTHER002', type: 'message', dm: true })]) {
    const d = decideSlackEvent(e, S);
    assert.deepEqual(d, { kind: 'ignore', reason: 'not-owner' }, 'never a start / send / answer, and no note (#1078)');
  }
  assert.deepEqual(decideSlackEvent(ev({ user: 'U0OTHER002', type: 'message', plain: true, threadTs: '1700000000.000100', linked: true }), S), { kind: 'ignore', reason: 'not-owner' });
  assert.deepEqual(decideSlackEvent(ev({ user: '' }), { ...S, slackUserId: '' }), { kind: 'ignore', reason: 'not-configured' });
});
test("an owner's plain thread message / DM in a bound fil lié is an answer; a DM falls through to a send, a thread message does not", () => {
  const plain = ev({ type: 'message', plain: true, threadTs: '1700000000.000100', ts: '1700000009.000100', text: 'option B', linked: true });
  assert.deepEqual(decideSlackEvent(plain, S), { kind: 'answer', key: 'T0TEAM:C0CHAN:1700000000.000100', channel: 'C0CHAN', threadTs: '1700000000.000100', ts: '1700000009.000100', text: 'option B', fallbackSend: false });
  assert.deepEqual(decideSlackEvent({ ...plain, linked: false }, S), { kind: 'ignore', reason: 'not-linked' }, 'an unbound thread message is never a demande');
  const dm = decideSlackEvent(dmEv({ linked: true, text: 'yes', threadTs: '1700000000.000100' }), BOT_DM);
  assert.equal(dm.kind, 'answer');
  assert.equal((dm as { fallbackSend: boolean }).fallbackSend, true);
  assert.equal((dm as { threadTs: string }).threadTs, '1700000000.000100');
});
test('empty text is ignored with a reason; an unset default repo still starts (the repo step answers, #816)', () => {
  assert.equal(decideSlackEvent(ev({ text: '<@U0BOT>  ' }), { ...S, botUserId: 'U0BOT' }).kind, 'ignore');
  assert.equal((decideSlackEvent(ev(), { ...S, defaultRepo: '' }) as { repoPath: string }).repoPath, '');
});
test('slackEventFrom keeps app_mention and a DM; drops bots, edits, channel messages, junk', () => {
  const p = (e: Record<string, unknown>) => ({ team_id: 'T0TEAM', event: { channel: 'C0CHAN', user: 'U0OWNER01', ts: '1700000001.000100', text: 'x', ...e } });
  assert.equal(slackEventFrom(p({ type: 'app_mention' }))?.type, 'app_mention');
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'im' }))?.dm, true);
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'channel' })), null, 'a top-level channel message is never ours; a mention arrives as app_mention — never both');
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'channel', thread_ts: '1700000000.000100' }))?.plain, true, 'a plain thread message');
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'channel', thread_ts: '1700000000.000100', text: '<@U0BOT> hi' })), null, 'a thread message that mentions arrives as app_mention too');
  // A group DM: the mention of THE BOT in message.mpim is the mention; anyone else's, or an unknown bot id, is nothing.
  const g = { type: 'message', channel_type: 'mpim', channel: 'G0GROUP001' };
  assert.equal(slackEventFrom(p({ ...g, text: '<@U0BOT> hi' }), 'U0BOT')?.type, 'app_mention');
  assert.equal(slackEventFrom(p({ ...g, text: '<@U0BOT|orchestra> hi', thread_ts: '1700000000.000100' }), 'U0BOT')?.threadTs, '1700000000.000100');
  assert.equal(slackEventFrom(p({ ...g, text: '<@U0OTHER> hi' }), 'U0BOT'), null, 'a mention of another member');
  assert.equal(slackEventFrom(p({ ...g, text: '<@U0BOT2> hi' }), 'U0BOT'), null, 'an id that only starts like the bot');
  assert.equal(slackEventFrom(p({ ...g, text: '<@U0BOT> hi' })), null, 'no bot id known: fail closed');
  const reply = (text: string, bot?: string) => slackEventFrom(p({ type: 'message', channel_type: 'channel', thread_ts: '1700000000.000100', text }), bot)?.plain;
  assert.equal(reply('oui, avec <@U0OTHER>', 'U0BOT'), true, 'naming someone does not lose a reply');
  assert.equal(reply('<@U0OTHER> tu en penses quoi ?', 'U0BOT'), undefined, 'opening on a mention talks to that person');
  assert.equal(reply('oui <@U0BOT>', 'U0BOT'), undefined, 'it arrives as app_mention');
  assert.equal(reply('oui, avec <@U0OTHER>'), undefined, 'bot id unknown: it could be the bot');
  assert.equal(slackEventFrom(p({ ...g, thread_ts: '1700000000.000100', text: 'oui <@U0OTHER>' }), 'U0BOT')?.plain, true, 'group DM thread too');
  assert.equal(slackEventFrom(p({ ...g, text: 'hi' }), 'U0BOT'), null, 'a top-level group message without a mention');
  assert.equal(slackEventFrom(p({ ...g, text: 'hi', thread_ts: '1700000000.000100' }), 'U0BOT')?.plain, true);
  assert.equal(isGroupDmPayload(p(g)), true);
  assert.equal(isGroupDmPayload(p({ type: 'message', channel_type: 'im' })), false);
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'im', bot_id: 'B1' })), null);
  assert.equal(slackEventFrom(p({ type: 'message', channel_type: 'im', subtype: 'message_changed' })), null);
  assert.equal(slackEventFrom(p({ type: 'reaction_added' })), null);
  assert.equal(slackEventFrom(p({ type: 'app_mention', ts: '../x' })), null);
  assert.equal(slackEventFrom(null), null);
  assert.equal(slackEventFrom({ team_id: 'T0TEAM' }), null);
});
test('stripMentions removes the bot address only', () => {
  assert.equal(stripMentions('<@U0BOT|orchestra> hi <@U0ZZZ|bob> there <@U0BOT2>', 'U0BOT'), 'hi <@U0ZZZ|bob> there <@U0BOT2>');
  assert.equal(stripMentions('<@U0BOT> hi', undefined), '<@U0BOT> hi', 'bot id unknown: nothing is taken for the address');
});
test('fil lié key round trip', () => {
  assert.equal(linkedThreadKeyOf({ team: 'T1', channel: 'D1' }), 'T1:D1');
  assert.deepEqual(parseLinkedThreadKey('T1:C1:1.2'), { team: 'T1', channel: 'C1', threadTs: '1.2' });
  assert.equal(parseLinkedThreadKey('a:b:c:d'), null);
  assert.equal(parseLinkedThreadKey('bad key'), null);
});
test('formatSlackReply: result, duration, link ending #w=<id>, reaction', () => {
  const r = formatSlackReply({ text: 'done', outcome: 'ok', durationMs: 125_000, workspaceId: 'abc-1', mobileBase: 'https://h.ts.net:8445/' });
  assert.equal(r.reaction, 'white_check_mark');
  assert.match(r.text, /^done\n\n/);
  assert.match(r.text, /2 min 05 s/);
  assert.ok(r.text.endsWith('<https://h.ts.net:8445/#w=abc-1|Ouvrir dans Orchestra>'));
  assert.equal(r.text.replace(/<[^>]*>/g, '').includes('https://'), false, 'the raw URL is no longer printed as text');
  assert.equal(formatSlackFollowUp({ text: 'hi', workspaceId: 'abc-1', mobileBase: 'https://h.ts.net:8445/' }), 'hi\n\n<https://h.ts.net:8445/#w=abc-1|Ouvrir dans Orchestra>');
  assert.equal(formatSlackFollowUp({ text: 'hi', workspaceId: 'a', mobileBase: 'http://h' }), 'hi', 'https only');
  assert.equal(mobileSlackLink('https://h/?a=1&b=<x>|y', 'w'), '<https://h/?a=1&amp;b=&lt;x&gt;%7Cy/#w=w|Ouvrir dans Orchestra>', 'url escaped');
  assert.equal(formatSlackReply({ text: 'x', outcome: 'failed', durationMs: 1, workspaceId: 'a', mobileBase: '' }).reaction, 'x');
});
test('formatSlackReply: clipped near 3000 with « suite dans Orchestra », never a Slack control sequence', () => {
  const long = formatSlackReply({ text: 'mot '.repeat(2000), outcome: 'ok', durationMs: 5000, workspaceId: 'a', mobileBase: 'https://h.ts.net' });
  assert.match(long.text, /suite dans Orchestra/);
  assert.ok(long.text.length < SLACK_REPLY_CLIP + 300 && long.text.length > SLACK_REPLY_CLIP - 300, `${long.text.length}`);
  const esc = formatSlackReply({ text: '<!channel> a & b <@U1>', outcome: 'ok', durationMs: 1, workspaceId: 'a', mobileBase: '' });
  assert.ok(!/<!channel>/.test(esc.text) && esc.text.includes('&amp;') && esc.text.includes('<@U1>'));
  assert.equal(/#w=/.test(esc.text), false, 'no Accès mobile base ⇒ no link');
  assert.equal(formatSlackReply({ text: 'x', outcome: 'ok', durationMs: 1, workspaceId: 'a', mobileBase: 'http://insecure' }).text.includes('#w='), false, 'https only');
});
// ---- CommonMark → mrkdwn: the agent's reply is no longer posted raw ----
const md = slackMrkdwnFrom;
/** Every `<` of converted text must open a link WE built: `<http(s)://…|…>` / `<mailto:…|…>`, closed by a `>`. */
const onlyOurLinks = (out: string): boolean => (out.match(/<[^>]*>?/g) ?? []).every((t) => /^<(?:(?:https?:\/\/|mailto:)[^\s<>|]+(?:\|[^<>]*)?|[@#][UWC][A-Z0-9]+(?:\|[^<>]*)?)>$/.test(t));
const REPLY_2026_12_10 = [
  '**Verdict : le run est vert, `size_only` passe.**',
  '→ [run 48521855676](https://github.com/mobile-club/workspace/actions/runs/48521855676) — 3 jobs, 0 échec',
  '→ le garde `size_only` ne regarde que la taille du bundle (size_only reste snake_case)',
  '',
  '- **Reste** : rien à faire',
].join('\n');

test('the 2026-12-10 reply: bold first line, → lines, a run link, a size_only code span', () => {
  assert.equal(md(REPLY_2026_12_10), [
    '*Verdict : le run est vert, `size_only` passe.*',
    '→ <https://github.com/mobile-club/workspace/actions/runs/48521855676|run 48521855676> — 3 jobs, 0 échec',
    '→ le garde `size_only` ne regarde que la taille du bundle (size_only reste snake_case)',
    '',
    '• *Reste* : rien à faire',
  ].join('\n'));
  const r = formatSlackReply({ text: REPLY_2026_12_10, outcome: 'ok', durationMs: 5000, workspaceId: 'a', mobileBase: '' });
  assert.ok(!/\*\*|\]\(/.test(r.text), 'no raw Markdown left in the posted reply');
});
test('emphasis: ** and __ → *, * and _ → _, ~~ → ~, *** → both; intra-word _ and * stay; an unclosed span stays literal', () => {
  assert.equal(md('**a** __b__ *c* _d_ ~~e~~ ***f***'), '*a* *b* _c_ _d_ ~e~ *_f_*');
  assert.equal(md('snake_case_name and a*b*c and 2 * 3 * 4 and **open'), 'snake_case_name and a*b*c and 2 * 3 * 4 and **open');
  assert.equal(md('**bold _it_ more** and *it **b** x*'), '*bold _it_ more* and _it *b* x_');
  assert.equal(md('**https://x.io/a_b_c/d**, ok'), '*https://x.io/a_b_c/d*, ok', 'a raw URL keeps its underscores and stays plain');
  assert.equal(md('\\*x\\* C:\\Users'), '*x* C:\\Users', 'a backslash before punctuation is dropped, others kept');
});
test('links: http / https / mailto → <url|text>; any other scheme → « t (u) »; & in a url is escaped; a url cannot close the link early', () => {
  assert.equal(md('[a](https://h.io/p?x=1&y=2) [m](mailto:a@b.io) [**b**](http://h.io)'), '<https://h.io/p?x=1&amp;y=2|a> <mailto:a@b.io|m> <http://h.io|b>');
  assert.equal(md('[x](javascript:alert(1))'), 'x (javascript:alert(1))');
  assert.equal(md('[f](ftp://h/x) [r](./rel/path) [a](#anchor) [d](data:text/html,<b>)'), 'f (ftp://h/x) r (./rel/path) a (#anchor) d (data:text/html,&lt;b&gt;)');
  assert.equal(md('[u](https://h.io/a>b|c) [v](<https://h.io/a b>)'), '<https://h.io/a%3Eb%7Cc|u> <https://h.io/a%20b|v>', '`>`, `|` and blanks in a url are percent-encoded: they would end the Slack link early');
  assert.equal(md('[https://h.io](https://h.io) and ![img](https://h.io/p.png) and <https://h.io/z_z>'), '<https://h.io> and <https://h.io/p.png|img> and https://h.io/z_z');
  assert.equal(md('see https://h.io/a_b and http://h.io/(x)).'), 'see https://h.io/a_b and http://h.io/(x)).', 'a raw URL stays plain');
});
test('mentions: <@U…> / <#C…> / <https://…|text> pass through; broadcasts, stray < and & stay escaped', () => {
  assert.equal(md('lundi 14/12 <@U09SNNV5GBX>.'), 'lundi 14/12 <@U09SNNV5GBX>.');
  assert.equal(md('<@W0ABC123> and <#C0123ABC> and <#C0123ABC|general> and **<@U09SNNV5GBX>**'), '<@W0ABC123> and <#C0123ABC> and <#C0123ABC|general> and *<@U09SNNV5GBX>*');
  assert.equal(md('<https://h.io/a?b=1&c=2|the doc & co>'), '<https://h.io/a?b=1&amp;c=2|the doc &amp; co>');
  assert.equal(md('<https://h.io/x|a <b> doc>'), '&lt;https://h.io/x|a &lt;b&gt; doc&gt;', 'a label with < is not a link');
  assert.equal(md('<!channel> <!here> <!everyone> <!subteam^S123> <!date^1|x>'), '&lt;!channel&gt; &lt;!here&gt; &lt;!everyone&gt; &lt;!subteam^S123&gt; &lt;!date^1|x&gt;');
  assert.equal(md('a < b & c > d <@U1 <@> <@u1> <@U1|<!here>>'), 'a &lt; b &amp; c &gt; d &lt;@U1 &lt;@&gt; &lt;@u1&gt; &lt;@U1|&lt;!here&gt;&gt;');
  assert.equal(md('`<@U09SNNV5GBX>`'), '`&lt;@U09SNNV5GBX&gt;`', 'code stays verbatim, escaped');
  const r = formatSlackReply({ text: 'ping <@U09SNNV5GBX> <!channel>', outcome: 'ok', durationMs: 1, workspaceId: 'a', mobileBase: '' });
  assert.ok(r.text.startsWith('ping <@U09SNNV5GBX> &lt;!channel&gt;\n\n'), r.text);
  assert.equal(formatSlackFollowUp({ text: 'ping <@U09SNNV5GBX> <!here>', workspaceId: 'a', mobileBase: '' }), 'ping <@U09SNNV5GBX> &lt;!here&gt;', 'the agent post path (orchestra slack reply)');
});
test('safety: <!channel> and a javascript: link never survive as Slack control sequences', () => {
  const out = md('<!channel> <@U123|bob> <!here> <#C123> [x](javascript:alert(1)) [<!channel>](https://h.io) `<!channel>`\n> <!channel>\n```\n<!channel> [x](javascript:alert(1))\n```\n| <!channel> | b |\n|---|---|\n| [<@U1>](https://h.io) | **<!here>** |');
  assert.ok(!/<!/.test(out), out);
  assert.ok(onlyOurLinks(out), out);
  assert.ok(out.includes('&lt;!channel&gt;') && out.includes('x (javascript:alert(1))'), out);
  const r = formatSlackReply({ text: '<!channel> [x](javascript:alert(1))', outcome: 'ok', durationMs: 1, workspaceId: 'a', mobileBase: '' });
  assert.ok(r.text.startsWith('&lt;!channel&gt; x (javascript:alert(1))\n\n'), r.text);
  // a hostile soup: whatever the shape, every `<` of the output opens one of OUR links
  const soup = ['<', '>', '&', '[', ']', '(', ')', '`', '*', '_', '~', '|', '!', '\\', '\n', ' ', 'http://a.b/', '<!channel>', '<@U1>', '](javascript:x)', '](https://h.io/', '```', '> ', '# ', '- '];
  let seed = 7;
  for (let n = 0; n < 400; n++) {
    let t = '';
    for (let k = 0; k < 30; k++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; t += soup[seed % soup.length]; }
    const o = md(t);
    assert.ok(onlyOurLinks(o), `${JSON.stringify(t)} → ${JSON.stringify(o)}`);
  }
});
test('blocks: # headings → *bold*, bullets → •, numbered lists kept, quotes kept, rules, tables → a code block', () => {
  assert.equal(md('# Titre **fort**\n## Sous\nsuite'), '*Titre fort*\n*Sous*\nsuite');
  assert.equal(md('- a\n* b **c**\n+ d\n  - nested\n1. one\n2. _two_'), '• a\n• b *c*\n• d\n  • nested\n1. one\n2. _two_');
  assert.equal(md('> a **b** <x>\n>> deeper'), '> a *b* &lt;x&gt;\n> deeper');
  assert.equal(md('a\n---\nb'), 'a\n———\nb');
  assert.equal(md('#hashtag and C#'), '#hashtag and C#');
  assert.equal(md('| a | b |\n|---|:-:|\n| **x** | `y` |\n| long | [t](https://u.io) |\nend'), '```\na    | b\n-----+-----------------\nx    | y\nlong | t (https://u.io)\n```\nend');
});
test('code: spans and fences are kept verbatim — nothing inside is converted, only escaped', () => {
  assert.equal(md('`a **b** [c](https://d.io) <!here>` ok'), '`a **b** [c](https://d.io) &lt;!here&gt;` ok');
  assert.equal(md('```ts\nconst a = "<b>" ** x ** [t](https://u.io)\n# not a heading\n- not a bullet\n```\nafter **x**'), '```\nconst a = "&lt;b&gt;" ** x ** [t](https://u.io)\n# not a heading\n- not a bullet\n```\nafter *x*');
  assert.equal(md('~~~\n```\n~~~'), '```\n`\u200b``\n```', 'a ``` inside cannot end the Slack block early');
  assert.equal(md('```\nunclosed'), '```\nunclosed\n```', 'an unclosed fence is closed');
  assert.equal(md('a ``` b ```` c'), 'a ``` b ```` c', 'unmatched backtick runs are text');
});
test('clip: never inside a code fence (it is closed), a <url|text> link or an entity; never leaves an odd fence', () => {
  const clipped = (text: string) => formatSlackReply({ text, outcome: 'ok', durationMs: 1, workspaceId: 'a', mobileBase: '' }).text.split('\n\n').slice(0, -1).join('\n\n');
  let sawFence = 0, sawLink = 0, sawEntity = 0;
  for (let pad = 2850; pad < 3010; pad++) {
    const fence = clipped('a '.repeat(pad / 2 - 10) + '\n```\n' + 'code <x> & line\n'.repeat(80) + '```\nend');
    assert.match(fence, /suite dans Orchestra/);
    assert.equal((fence.match(/^```$/gm) ?? []).length % 2, 0, `pad ${pad}: odd fences`);
    if (/\n```\n… _suite/.test(fence)) sawFence++;
    const link = clipped('a '.repeat(pad / 2 - 10) + ' [a rather long link label with words](https://example.com/some/long/path?a=1&b=2) ' + 'tail '.repeat(200));
    assert.ok(onlyOurLinks(link), `pad ${pad}: ${link.slice(-120)}`);
    if (/<https:[^>]*>… /.test(link) || /\|[^<>]*>/.test(link.slice(2800))) sawLink++;
    const ent = clipped('x'.repeat(pad - 100) + '&'.repeat(400)); // no blank near the cut ⇒ a hard cut, which can land inside `&amp;`
    assert.ok(!/&[a-z]{0,3}…/.test(ent), `pad ${pad}: half entity ${ent.slice(-40)}`);
    if (/&amp;… /.test(ent)) sawEntity++;
  }
  assert.ok(sawFence > 0 && sawLink > 0 && sawEntity > 0, `the sweep must reach each boundary (${sawFence}/${sawLink}/${sawEntity})`);
  const span = clipped('x '.repeat(1480) + '`code span that runs past the cut ' + 'w '.repeat(100) + '`');
  assert.equal((span.match(/`/g) ?? []).length % 2, 0, 'an open code span is closed');
});
test('formatDuration', () => {
  assert.deepEqual([0, 12_400, 61_000, 3_725_000, null].map(formatDuration), ['< 1 s', '12 s', '1 min 01 s', '1 h 02', '—']);
});
test('settings: off by default, fail closed, a token key is never kept', () => {
  assert.deepEqual(normalizeSlackBotSettings(undefined), { enabled: false, slackUserId: '', defaultRepo: '', waitMessages: true, waitDelayMin: 0, quietStart: '22:00', quietEnd: '08:00' });
  assert.equal(normalizeSlackBotSettings({ enabled: true, slackUserId: '' }).enabled, false);
  const kept = normalizeSlackBotSettings({ enabled: true, slackUserId: 'U0OWNER01', botToken: 'xoxb-1-secret' } as never);
  assert.equal(JSON.stringify(kept).includes('xoxb'), false);
  assert.equal(patchSlackBotSettings(normalizeSlackBotSettings(undefined), { enabled: true }).ok, false);
  assert.equal(patchSlackBotSettings(normalizeSlackBotSettings(undefined), { slackUserId: 'bob' }).ok, false);
});
test('redactSlackTokens', () => {
  assert.equal(redactSlackTokens('a xoxb-123456-abcdef b xapp-1-ABCDEFG c'), 'a [redacted-slack-token] b [redacted-slack-token] c');
});
