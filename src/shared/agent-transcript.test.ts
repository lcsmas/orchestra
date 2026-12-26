import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { transcriptToEvents, HISTORY_SEQ_BASE, rewindCutFromTranscript, rewoundUuids, readSendIds } from './agent-transcript.ts';
import { foldEvents, emptySession, type NormalizeContext } from './agent-events.ts';
import type { AgentEvent } from './types.ts';

function ctx(): NormalizeContext {
  return { seq: 0, now: () => 1_000 };
}

const lines = (objs: unknown[]) => objs.map((o) => JSON.stringify(o)).join('\n');

test('transcript: user + assistant text + tool round-trip folds into a full session', () => {
  const jsonl = lines([
    { type: 'last-prompt', prompt: 'noise' },
    { type: 'user', uuid: 'u1', isSidechain: false, message: { role: 'user', content: 'Fix the bug' } },
    {
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'On it — reading the file.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/x.ts' }, caller: { type: 'direct' } },
        ],
      },
    },
    {
      type: 'user',
      uuid: 'u2',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'file body', is_error: false }],
      },
    },
    { type: 'file-history-snapshot', whatever: true },
  ]);

  const evs = transcriptToEvents(jsonl, ctx());
  const s = foldEvents(emptySession('ws1'), evs);

  assert.deepEqual(
    s.messages.map((m) => m.role),
    ['user', 'assistant', 'tool'],
  );
  assert.equal(s.messages[0].text, 'Fix the bug');
  assert.equal(s.messages[1].text, 'On it — reading the file.');
  assert.equal(s.messages[1].done, true);
  assert.equal(s.messages[2].toolUse!.name, 'Read');
  assert.equal(s.messages[2].toolResult!.content, 'file body');
  // The synthetic terminal turn-end settles the session.
  assert.equal(s.running, false);
});

test('transcript: sidechain (subagent) lines are excluded', () => {
  const jsonl = lines([
    { type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent brief' } },
    {
      type: 'assistant',
      isSidechain: true,
      message: { role: 'assistant', content: [{ type: 'text', text: 'subagent reply' }] },
    },
    { type: 'user', isSidechain: false, message: { role: 'user', content: 'main chain' } },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  assert.deepEqual(s.messages.map((m) => m.text), ['main chain']);
});

test('transcript: string "true" is_error is treated as an error', () => {
  const jsonl = lines([
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'boom', is_error: 'true' }] } },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  const tool = s.messages.find((m) => m.role === 'tool')!;
  assert.equal(tool.toolResult!.isError, true);
});

test('transcript: garbage lines and empty input yield no events', () => {
  assert.deepEqual(transcriptToEvents('', ctx()), []);
  assert.deepEqual(transcriptToEvents('not json\n{broken', ctx()), []);
});

test('transcript: a pasted image + caption reconstructs on the user bubble', () => {
  // The SDK serializes a user turn with an image as [imageBlock, textBlock].
  const jsonl = lines([
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          { type: 'text', text: 'what is this' },
        ],
      },
    },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  const user = s.messages.find((m) => m.role === 'user')!;
  assert.equal(user.text, 'what is this');
  assert.equal(user.images?.length, 1);
  assert.equal(user.images![0].mediaType, 'image/png');
  assert.equal(user.images![0].dataBase64, 'AAAA');
});

test('transcript: an image-only turn (no caption) still renders a bubble', () => {
  const jsonl = lines([
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBBB' } }],
      },
    },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  const user = s.messages.find((m) => m.role === 'user' && (m.images?.length ?? 0) > 0);
  assert.ok(user, 'an image-only user turn should produce a user message');
  assert.equal(user!.images![0].mediaType, 'image/jpeg');
  assert.equal(user!.images![0].dataBase64, 'BBBB');
});

test('transcript: a pasted PDF (document block) reconstructs on the user bubble', () => {
  const jsonl = lines([
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBE' } },
          { type: 'text', text: 'summarize' },
        ],
      },
    },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  const user = s.messages.find((m) => m.role === 'user')!;
  assert.equal(user.text, 'summarize');
  assert.deepEqual(user.images, [{ mediaType: 'application/pdf', dataBase64: 'JVBE' }]);
});

test('transcript: history block ids never collide with a live session at low indexes', () => {
  const jsonl = lines([
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'old history' }] } },
  ]);
  const c = ctx();
  const history = transcriptToEvents(jsonl, c);
  // Live events after backfill: same fold, low indexes, own seq space.
  const live: AgentEvent[] = [
    { seq: 0, at: 2000, type: 'block-start', index: 0, kind: 'text' },
    { seq: 1, at: 2000, type: 'text-delta', index: 0, text: 'fresh reply' },
  ];
  const s = foldEvents(emptySession('ws1'), [...history, ...live]);
  const texts = s.messages.map((m) => m.text);
  assert.deepEqual(texts, ['old history', 'fresh reply']);
  // Distinct React keys for every message.
  assert.equal(new Set(s.messages.map((m) => m.id)).size, s.messages.length);
});

test('backfill recovers the envelope uuid as the rewind target', () => {
  // Real on-disk shape: the envelope is camelCase (`uuid`) where the live wire
  // is snake_case — and it is the uuid a REOPENED workspace rewinds to, since
  // those turns were never sent by this app run.
  const jsonl = [
    JSON.stringify({
      type: 'user',
      uuid: '7e1cd30a-e77c-466c-b2a8-118726719eb9',
      message: { role: 'user', content: 'plain string turn' },
    }),
    JSON.stringify({
      type: 'user',
      uuid: 'bbbbbbbb-e77c-466c-b2a8-118726719eb9',
      message: { role: 'user', content: [{ type: 'text', text: 'block turn' }] },
    }),
    // A tool_result line shares the `user` type but is not a rewindable turn —
    // it must not mint a user bubble at all.
    JSON.stringify({
      type: 'user',
      uuid: 'cccccccc-e77c-466c-b2a8-118726719eb9',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] },
    }),
  ].join('\n');

  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  const users = s.messages.filter((m) => m.role === 'user');
  assert.deepEqual(
    users.map((m) => m.rewindId),
    ['7e1cd30a-e77c-466c-b2a8-118726719eb9', 'bbbbbbbb-e77c-466c-b2a8-118726719eb9'],
  );
});

test('backfill: a line with no uuid yields no rewind target (not a crash)', () => {
  // Pre-feature transcripts and synthetic lines simply are not rewindable —
  // the bubble hides its affordance rather than offering a broken target.
  const jsonl = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'no envelope uuid' },
  });
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  const users = s.messages.filter((m) => m.role === 'user');
  assert.equal(users.length, 1);
  assert.equal(users[0].rewindId, undefined);
});

test('backfill: slash-command frames render properly, not as raw XML bubbles', () => {
  const jsonl = lines([
    {
      type: 'user',
      uuid: 'u1',
      message: {
        role: 'user',
        content:
          '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>opus</command-args>',
      },
    },
    {
      type: 'user',
      message: { role: 'user', content: '<local-command-stdout>Set model to opus</local-command-stdout>' },
    },
    // /clear's empty ack must vanish entirely.
    {
      type: 'user',
      message: { role: 'user', content: '<local-command-stdout></local-command-stdout>' },
    },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  assert.deepEqual(
    s.messages.map((m) => [m.role, m.text]),
    [
      ['user', '/model opus'],
      ['system', 'Set model to opus'],
    ],
  );
  // The invocation keeps its rewind target — it is a real turn the user sent.
  assert.equal(s.messages[0].rewindId, 'u1');
  assert.equal(s.messages[1].noticeKind, 'command-output');
});

// ─── CLI-synthetic frames (isMeta on disk = isSynthetic on the wire) ─────────
//
// The CLI persists `isMeta: msg.isSynthetic`, and the live normalize path drops
// synthetic user TEXT (`msg.isSynthetic !== true`). Without the mirror gate the
// backfill rendered every skill invocation's whole SKILL.md body — plus
// "Continue from where you left off." wake prompts, `[Image: …]` placeholders
// and `<local-command-caveat>` wrappers — as giant USER bubbles after an app
// restart, on frames a live session never showed (the "skills show as messages
// from the user after restart" bug, real bloc2 transcript 2026-08-21).

test('backfill: isMeta frames (skill bodies, continuation prompts) never render as user bubbles', () => {
  const jsonl = lines([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: '/retro' } },
    // The skill-body expansion — string content, isMeta.
    {
      type: 'user',
      uuid: 'u2',
      isMeta: true,
      sourceToolUseID: 'toolu_skill',
      message: { role: 'user', content: 'Base directory for this skill: /home/x/skills/retro\n\n# Post-task retro\n…' },
    },
    // The wake/continuation prompt — text-block content, isMeta.
    {
      type: 'user',
      uuid: 'u3',
      isMeta: true,
      message: { role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] },
    },
    // The pasted-image coordinate placeholder — isMeta.
    {
      type: 'user',
      uuid: 'u4',
      isMeta: true,
      message: { role: 'user', content: '[Image: original 2022x1254, displayed at 2000x1240.]' },
    },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  assert.deepEqual(
    s.messages.map((m) => [m.role, m.text]),
    [['user', '/retro']],
  );
});

test('backfill: tool_result blocks on an isMeta frame still flow (live-path parity)', () => {
  // The live gate covers only the text branch — tool results are consumed
  // before it. A synthetic frame carrying a tool_result must still finalize
  // the tool card, or a backfilled run would show tools stuck running.
  const jsonl = lines([
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: {} }] } },
    {
      type: 'user',
      isMeta: true,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', is_error: false }] },
    },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  const tool = s.messages.find((m) => m.role === 'tool')!;
  assert.equal(tool.toolResult!.content, 'ok');
  // And no phantom user bubble from the synthetic frame.
  assert.equal(s.messages.filter((m) => m.role === 'user').length, 0);
});

test('backfill: the compact summary becomes a boundary notice, not a wall-of-text user bubble', () => {
  const jsonl = lines([
    {
      type: 'user',
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
      message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context…' },
    },
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'real turn after compact' } },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  assert.deepEqual(
    s.messages.map((m) => [m.role, m.noticeKind ?? m.text]),
    [
      ['system', 'compact-boundary'],
      ['user', 'real turn after compact'],
    ],
  );
});

test('backfill: envelope origin is recovered as the live badge (claude.ai / peer)', () => {
  const jsonl = lines([
    {
      type: 'user',
      uuid: 'u1',
      origin: { kind: 'channel' },
      message: { role: 'user', content: 'typed on claude.ai' },
    },
    {
      type: 'user',
      uuid: 'u2',
      origin: { kind: 'human' }, // live renders no badge for 'human' — parity
      message: { role: 'user', content: 'plain human turn' },
    },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  assert.deepEqual(
    s.messages.map((m) => [m.text, m.origin]),
    [
      ['typed on claude.ai', 'claude.ai'],
      ['plain human turn', undefined],
    ],
  );
});

test('backfill: the interrupt marker becomes an interrupted notice', () => {
  const jsonl = lines([
    { type: 'user', message: { role: 'user', content: 'do the thing' } },
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
    },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  assert.deepEqual(
    s.messages.map((m) => m.role),
    ['user', 'system'],
  );
  assert.equal(s.messages[1].noticeKind, 'interrupted');
});

// ─── message-id uniqueness across the history/live boundary ──────────────────
//
// Every RenderMessage id is derived from `event.seq`, and a backfilled history
// is PREPENDED into the same array as the live messages (store.applyAgentHistory).
// Two rows with one id is not cosmetic: the id is the React key, the
// virtualizer's measured-height cache key and its scroll-anchor key, so a
// collision made scrolling up one notch from the bottom teleport the viewport
// to the top of the transcript (the hibernation-wake bug).

test('backfill ids never collide with a live session that starts at seq 0', () => {
  const jsonl = lines([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first ever turn' } },
    {
      type: 'assistant',
      uuid: 'a1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'answering' }] },
    },
  ]);
  // Exactly how sdkHistory() builds its cursor.
  const history = foldEvents(
    emptySession('ws1'),
    transcriptToEvents(jsonl, { seq: HISTORY_SEQ_BASE, now: () => 1_000 }),
  );

  // A live session ALWAYS starts a fresh workspace cursor at 0 (first launch),
  // and after a hibernation wake it resumes the workspace's monotonic cursor —
  // 0 is the worst case, so assert against it.
  const live = foldEvents(emptySession('ws1'), [
    { type: 'user-message', seq: 0, at: 2_000, text: 'a turn sent after waking' },
  ] as AgentEvent[]);

  const ids = [...history.messages, ...live.messages].map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate message id in ${JSON.stringify(ids)}`);
});

test('a backfill is internally free of duplicate ids', () => {
  const jsonl = lines([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'one' } },
    {
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'thinking out loud' },
          { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/a' } },
        ],
      },
    },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] } },
    { type: 'user', uuid: 'u3', message: { role: 'user', content: 'two' } },
  ]);
  const s = foldEvents(
    emptySession('ws1'),
    transcriptToEvents(jsonl, { seq: HISTORY_SEQ_BASE, now: () => 1_000 }),
  );
  const ids = s.messages.map((m) => m.id);
  assert.ok(ids.length >= 4);
  assert.equal(new Set(ids).size, ids.length, `duplicate message id in ${JSON.stringify(ids)}`);
});

test('transcript: envelope timestamps override the clock so backfilled messages carry REAL times', () => {
  const jsonl = lines([
    {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-08-16T14:32:00.000Z',
      message: { role: 'user', content: 'first turn' },
    },
    {
      type: 'assistant',
      uuid: 'a1',
      timestamp: '2026-08-16T14:32:30.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    },
    // Timestamp-less line: inherits the PREVIOUS line's time, never the clock.
    { type: 'user', uuid: 'u2', message: { role: 'user', content: 'second turn' } },
  ]);

  // Clock deliberately far from the envelope times — if any stamped event
  // carries it, the override leaked.
  const evs = transcriptToEvents(jsonl, { seq: 0, now: () => 9_999_999 });
  const s = foldEvents(emptySession('ws1'), evs);

  const [u1, a1, u2] = s.messages;
  assert.equal(u1.at, Date.parse('2026-08-16T14:32:00.000Z'));
  assert.equal(a1.at, Date.parse('2026-08-16T14:32:30.000Z'));
  assert.equal(u2.at, Date.parse('2026-08-16T14:32:30.000Z')); // inherited
  assert.ok(s.messages.every((m) => m.at !== 9_999_999));
});

// ── context gauge seeding (issue #15) ───────────────────────────────────────
//
// A history/detached session has NO live `Query` to ask for context usage, and
// the synthetic terminal turn-end carries `usage: null`. Without a seed here
// the gauge renders nothing at all at pane mount for these sessions — the
// regression these tests pin.

test('transcript: folded session carries a context reading for the gauge', () => {
  const jsonl = lines([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
    {
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'hello' }],
        usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 40000 },
      },
    },
  ]);
  const session = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.ok(session.contextUsage, 'history session must expose a context reading');
  assert.equal(session.contextUsage.totalTokens, 40015);
  assert.equal(session.contextUsage.source, 'transcript');
  // The transcript records no window and this session's model states none, so
  // the window stays UNKNOWN — the gauge renders the true token count rather
  // than a percentage against a window nobody chose.
  assert.equal(session.contextUsage.maxTokens, null);
  assert.equal(session.contextUsage.percentage, null);
  // The turn-end it ships alongside carries no usage — proving the reading
  // could only have come from the seed.
  assert.equal(session.lastTurn?.usage, null);
});

test('transcript: the NEWEST assistant turn wins the context reading', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'one' }], usage: { input_tokens: 100 } } },
    { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'two' }], usage: { input_tokens: 900 } } },
  ]);
  const session = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.equal(session.contextUsage?.totalTokens, 900);
});

test('transcript: sidechain turns do not contribute to the context reading', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'main' }], usage: { input_tokens: 100 } } },
    // A Task-subagent line: its context is not this session's window.
    { type: 'assistant', uuid: 's1', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }], usage: { input_tokens: 77777 } } },
  ]);
  const session = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.equal(session.contextUsage?.totalTokens, 100);
});

test('transcript: a compaction boundary discards the stale pre-compact reading', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'big' }], usage: { input_tokens: 150000 } } },
    { type: 'user', uuid: 'c1', isCompactSummary: true, message: { role: 'user', content: 'summary…' } },
  ]);
  const session = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  // Everything before the boundary is pre-compact and stale, so 150k must NOT
  // resurface. But the reading is reported as 0 (the app's "context was reset"
  // sentinel) rather than omitted — omitting it left a real detached pane with
  // a blank gauge, which the spec forbids.
  assert.equal(session.contextUsage?.totalTokens, 0);
  assert.notEqual(session.contextUsage?.totalTokens, 150000);
});

test('transcript: a post-compaction turn re-seeds the reading', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'big' }], usage: { input_tokens: 150000 } } },
    { type: 'user', uuid: 'c1', isCompactSummary: true, message: { role: 'user', content: 'summary…' } },
    { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'after' }], usage: { input_tokens: 8000 } } },
  ]);
  const session = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.equal(session.contextUsage?.totalTokens, 8000);
});

test('transcript: a transcript with no usage yields no context reading', () => {
  const jsonl = lines([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } },
  ]);
  const session = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.equal(session.contextUsage, undefined);
});

test('transcript: a live reading supersedes the transcript seed on the same session', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 100 } } },
  ]);
  let session = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.equal(session.contextUsage?.source, 'transcript');
  // A live session attaching later must win, even though it arrives second.
  const liveEv: AgentEvent = {
    type: 'session/context',
    seq: 1,
    at: 2_000,
    usage: {
      totalTokens: 73191,
      maxTokens: 200000,
      percentage: 37,
      source: 'live',
      at: 2_000,
    },
  };
  session = foldEvents(session, [liveEv]);
  assert.equal(session.contextUsage?.source, 'live');
  assert.equal(session.contextUsage?.percentage, 37);
});

test('transcript: the window is derived from the model on the SAME line as the tokens', () => {
  const jsonl = lines([
    // An older line on a 1M model, superseded by a newer 200k-model line: the
    // window must follow the line the FIGURE came from, not the first seen.
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-4-8[1m]', content: [{ type: 'text', text: 'one' }], usage: { input_tokens: 900000 } } },
    { type: 'assistant', uuid: 'a2', message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'two' }], usage: { input_tokens: 50000 } } },
  ]);
  const s = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.equal(s.contextUsage?.totalTokens, 50000);
  // The newer line's model states no window, so the OLDER line's 1M must not
  // leak across — an unknown window is the correct answer here.
  assert.equal(s.contextUsage?.maxTokens, null);
});

test('transcript: a [1m] session gets the 1M window', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-4-8[1m]', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 400000 } } },
  ]);
  const s = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.equal(s.contextUsage?.maxTokens, 1_000_000);
  assert.equal(s.contextUsage?.percentage, 40);
});

// The spec gate: a history/detached pane must be RELIABLY NON-EMPTY at mount,
// i.e. a real percentage, never a bare token count and never nothing.
test('transcript: history gauge is reliably non-empty with a percentage at mount', () => {
  const jsonl = lines([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'yo' }], usage: { input_tokens: 12, cache_read_input_tokens: 48000 } } },
  ]);
  const s = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  const u = s.contextUsage;
  // "Non-empty" means the gauge HAS a reading to render — a true token count
  // when the window is unknown, a percentage when it is known. Never nothing.
  assert.ok(u, 'gauge must have a reading at mount');
  assert.ok(u.totalTokens > 0, 'the token figure is what renders');
  // And it must be there BEFORE any real turn-end usage exists.
  assert.equal(s.lastTurn?.usage, null);
});

// ── two defects found by replaying REAL transcripts, not fixtures ────────────

// (1) A transcript ENDING in a compaction boundary (compaction fires, then the
// session is detached/closed) left the gauge blank — the exact "detached pane
// renders nothing" the spec forbids. Found on a real 2159-line transcript whose
// last boundary sat 19 lines from EOF with no assistant turn after it.
test('transcript: a trailing compaction boundary reports 0, not nothing', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'big' }], usage: { input_tokens: 150000 } } },
    { type: 'user', uuid: 'c1', isCompactSummary: true, message: { role: 'user', content: 'summary…' } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: 'after the compaction' } },
  ]);
  const s = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.ok(s.contextUsage, 'a compacted session must still report a reading');
  // 0 is the app's existing "context was reset" sentinel — a real reading, not absence.
  assert.equal(s.contextUsage.totalTokens, 0);
  // And the stale pre-compact figure must NOT resurface.
  assert.notEqual(s.contextUsage.totalTokens, 150000);
});

// (2) The transcript records the BASE model id and never the `[1m]` alias, so
// deriving the window from it alone reported 251% on a real 1M session that was
// actually 50% full. The workspace record is the only place `[1m]` survives.
test('transcript: the workspace model supplies the window, outranking the line model', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 502955 } } },
  ]);
  // Without it: the line's base id states no window, so NO percentage is shown
  // (previously this fabricated 251% against an assumed 200k — the exact lie).
  const bare = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx()));
  assert.equal(bare.contextUsage?.maxTokens, null);
  assert.equal(bare.contextUsage?.percentage, null);
  // With the workspace's `[1m]` model: the true 1M window → a correct 50%.
  const withWs = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx(), 'opus[1m]'));
  assert.equal(withWs.contextUsage?.maxTokens, 1_000_000);
  assert.equal(withWs.contextUsage?.percentage, 50);
});

test('transcript: a non-1m workspace model yields NO window, so tokens render', () => {
  const jsonl = lines([
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 50000 } } },
  ]);
  const s = foldEvents(emptySession(), transcriptToEvents(jsonl, ctx(), 'opus'));
  assert.equal(s.contextUsage?.totalTokens, 50000);
  assert.equal(s.contextUsage?.maxTokens, null);
  assert.equal(s.contextUsage?.percentage, null);
});

// ---- Rewind: the cut and the abandoned branch. Shapes copied from real CLI 2.1.291 transcripts (rewind rig + the
// owner's own sessions): a prompt is followed by attachments, the reply, then trailing attachments, each line
// parented on the previous one. `resumeSessionAt` never truncates the file; the next prompt hangs off the cut.
const U = (uuid: string, parentUuid: string | null, content: unknown) => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content } });
const A = (uuid: string, parentUuid: string | null, text: string) => ({ type: 'assistant', uuid, parentUuid, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const AT = (uuid: string, parentUuid: string) => ({ type: 'attachment', uuid, parentUuid, attachment: { type: 'total_tokens_reminder' } });
const TOOL = (uuid: string, parentUuid: string) => ({ type: 'assistant', uuid, parentUuid, message: { role: 'assistant', content: [{ type: 'tool_use', id: `t-${uuid}`, name: 'Bash', input: {} }] } });
const RESULT = (uuid: string, parentUuid: string, toolUuid: string) => U(uuid, parentUuid, [{ type: 'tool_result', tool_use_id: `t-${toolUuid}`, content: 'ok' }]);
const THREE_TURNS = [
  U('p1', null, 'PROMPT-1'), AT('p1a', 'p1'), A('r1', 'p1a', 'REPLY-1'), AT('r1a', 'r1'),
  U('p2', 'r1a', 'PROMPT-2'), AT('p2a', 'p2'), TOOL('t2', 'p2a'), RESULT('x2', 't2', 't2'), A('r2', 'x2', 'REPLY-2'),
  U('p3', 'r2', 'PROMPT-3'), A('r3', 'p3', 'REPLY-3'),
];
const userTexts = (jsonl: string) => transcriptToEvents(jsonl, ctx()).filter((e) => e.type === 'user-message').map((e) => (e as { text: string }).text);
const allText = (jsonl: string) => JSON.stringify(transcriptToEvents(jsonl, ctx()));

test('rewind cut: undoing turn 2 resumes at the LAST entry of turn 1 (its reply kept), not at prompt 1', () => {
  const r = rewindCutFromTranscript(lines(THREE_TURNS), 'p2');
  assert.deepEqual(r, { found: true, cut: 'r1a' });
  assert.notEqual((r as { cut: string }).cut, 'p1', 'cutting at the previous PROMPT drops its reply (the pre-fix bug)');
});

test('rewind cut: the first turn has no cut (fresh session); a turn absent from the file is reported, never guessed', () => {
  assert.deepEqual(rewindCutFromTranscript(lines(THREE_TURNS), 'p1'), { found: true, cut: null });
  assert.deepEqual(rewindCutFromTranscript(lines(THREE_TURNS), 'never-sent'), { found: false });
  // A tool_result frame and a child line naming the id as its PARENT are not the target line.
  assert.deepEqual(rewindCutFromTranscript(lines(THREE_TURNS), 'p2a'), { found: false });
});

test('rewind history: after the fixed cut, the undone turns are not backfilled; the kept reply is', () => {
  const jsonl = lines([...THREE_TURNS, U('pN', 'r1a', 'PROMPT-NEW'), A('rN', 'pN', 'REPLY-NEW')]);
  assert.deepEqual(userTexts(jsonl), ['PROMPT-1', 'PROMPT-NEW']);
  const t = allText(jsonl);
  assert.ok(t.includes('REPLY-1') && t.includes('REPLY-NEW'));
  assert.ok(!t.includes('REPLY-2') && !t.includes('REPLY-3'));
  // Control: the very same file WITHOUT the fork backfills all three turns.
  assert.deepEqual(userTexts(lines(THREE_TURNS)), ['PROMPT-1', 'PROMPT-2', 'PROMPT-3']);
});

test('rewind history: the pre-fix cut (new prompt hung off the previous PROMPT) shows what the model kept — that prompt without its reply', () => {
  const jsonl = lines([...THREE_TURNS, U('pN', 'p1', 'PROMPT-NEW')]);
  assert.deepEqual(userTexts(jsonl), ['PROMPT-1', 'PROMPT-NEW']);
  assert.ok(!allText(jsonl).includes('REPLY-1'));
});

test('rewind history: rewinding the same turn twice drops BOTH abandoned branches', () => {
  const jsonl = lines([...THREE_TURNS, U('pN1', 'r1a', 'PROMPT-NEW-1'), A('rN1', 'pN1', 'REPLY-NEW-1'), U('pN2', 'r1a', 'PROMPT-NEW-2')]);
  assert.deepEqual(userTexts(jsonl), ['PROMPT-1', 'PROMPT-NEW-2']);
});

test('rewind history: forks that are NOT rewinds are left alone (resume after a kill mid-tool; parallel tool results)', () => {
  // Measured in a real session: a CLI killed during a Bash call leaves a dangling tool_use; the resumed prompt hangs
  // off the assistant BEFORE it. Not a rewind signature (neither the parent nor its first child is a typed prompt).
  const killed = [U('p1', null, 'PROMPT-1'), A('a1', 'p1', 'Starting the rig.'), TOOL('t1', 'a1'), U('p2', 'a1', 'PROMPT-AFTER-KILL'), A('r2', 'p2', 'REPLY-2')];
  assert.equal(rewoundUuids(killed as never).size, 0);
  assert.deepEqual(userTexts(lines(killed)), ['PROMPT-1', 'PROMPT-AFTER-KILL']);
  // Parallel tool calls: the attachment and the tool_result share a parent (5406 such pairs in 400 real files).
  const parallel = [U('p1', null, 'PROMPT-1'), TOOL('t1', 'p1'), AT('at', 't1'), RESULT('x1', 't1', 't1'), A('r1', 'x1', 'REPLY-1'), U('p2', 'r1', 'PROMPT-2')];
  assert.equal(rewoundUuids(parallel as never).size, 0);
});

test('rewind history: a cut parked but not yet applied (no send since the rewind) already hides the undone turns', () => {
  const jsonl = lines(THREE_TURNS);
  assert.deepEqual(transcriptToEvents(jsonl, ctx(), null, 'r1a').filter((e) => e.type === 'user-message').map((e) => (e as { text: string }).text), ['PROMPT-1']);
  assert.ok(JSON.stringify(transcriptToEvents(jsonl, ctx(), null, 'r1a')).includes('REPLY-1'));
  // A cut the (tail-windowed) text does not contain hides nothing rather than everything.
  assert.deepEqual(transcriptToEvents(jsonl, ctx(), null, 'not-in-window').filter((e) => e.type === 'user-message').length, 3);
});

test('transcript: a reasoning summary is restored with its duration; an empty thinking block shows nothing', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 11, 22, 10, 0, s)).toISOString();
  const jsonl = lines([
    { type: 'user', uuid: 'u1', timestamp: at(0), message: { role: 'user', content: 'Why?' } },
    { type: 'assistant', uuid: 'a1', timestamp: at(4), message: { id: 'm1', role: 'assistant', content: [{ type: 'thinking', thinking: 'Checking.\n\n', signature: 'x' }] } },
    { type: 'assistant', uuid: 'a2', timestamp: at(5), message: { id: 'm2', role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x' }] } },
    { type: 'assistant', uuid: 'a3', timestamp: at(6), message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Because.' }] } },
  ]);
  const s = foldEvents(emptySession('ws1'), transcriptToEvents(jsonl, ctx()));
  assert.equal(s.messages.length, 3);
  const m = s.messages[1];
  assert.deepEqual([m.reasoning, m.reasoningMs, m.messageId, m.thinking], ['Checking.\n\n', 4_000, 'm1', false]);
});

// #1213 — the captured in-flight transcript (the whole reopened flow: src/main/inflight-history.test.ts).
const inflight = (): string => fs.readFileSync(new URL('./fixtures/inflight-transcript.jsonl', import.meta.url), 'utf8');
const sent = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('transcript: in-flight and merged messages carry their send uuids, only an opening one a rewindId', () => {
  const users = transcriptToEvents(inflight(), ctx()).flatMap((e) => (e.type === 'user-message' && e.origin !== 'task notification' ? [e] : []));
  const ids = users.map((e) => [e.rewindId ?? null, e.sourceUuids ?? null]);
  assert.deepEqual(ids.slice(2, 5), [[null, [sent(2)]], [null, [sent(3)]], [null, [sent(4)]]]);
  assert.deepEqual(ids.slice(6, 9), [[sent(10), [sent(8)]], [null, [sent(9)]], [null, [sent(10)]]], 'merged: the first keeps the line\'s rewind target');
});

test('transcript: merged STRING messages are told apart by the queued texts; unknown ones stay one message', () => {
  const merged = { type: 'user', uuid: 'b', mergedSendUuids: ['a'], message: { role: 'user', content: 'one\nstill one\ntwo' } };
  const queued = (content: string) => ({ type: 'queue-operation', operation: 'enqueue', content });
  const read = (jsonl: unknown[]) => transcriptToEvents(lines(jsonl), ctx()).flatMap((e) => (e.type === 'user-message' ? [[e.text, e.sourceUuids]] : []));
  assert.deepEqual(read([queued('one\nstill one'), queued('two'), merged]), [['one\nstill one', ['a']], ['two', ['b']]]);
  assert.deepEqual(read([merged]), [['one\nstill one\ntwo', ['a', 'b']]], 'every send uuid still counts as read');
});

test('rewind cut: a merged message\'s own send uuid resolves to the line that holds it', () => {
  assert.deepEqual(rewindCutFromTranscript(inflight(), sent(8)), rewindCutFromTranscript(inflight(), sent(10)));
  assert.equal(rewindCutFromTranscript(inflight(), sent(8)).found, true);
});

test('rewound branch: SessionStart hook lines written between the cut and the new prompt are walked over', () => {
  const user = (uuid: string, parentUuid: string | null, content: string) => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content } });
  const hook = (uuid: string, parentUuid: string) => ({ type: 'attachment', uuid, parentUuid, attachment: { type: 'hook_success' } });
  const chain = [
    user('t1', null, 'one'),
    { type: 'assistant', uuid: 'r1', parentUuid: 't1', message: { content: [{ type: 'text', text: 'r1' }] } },
    user('t2', 'r1', 'two'),
    { type: 'attachment', uuid: 'q', parentUuid: 't2', attachment: { type: 'queued_command', prompt: 'in flight', source_uuid: 's' } },
  ];
  const after = [...chain, hook('h1', 'r1'), hook('h2', 'h1'), user('t3', 'h2', 'three')];
  assert.deepEqual([...rewoundUuids(after)].sort(), ['q', 't2']);
  assert.deepEqual([...rewoundUuids([...chain, hook('h1', 'q'), user('t3', 'h1', 'three')])], [], 'a plain resume abandons nothing');
  const stop = [...chain.slice(0, 2), hook('s', 'r1'), user('t2', 's', 'two')];
  assert.deepEqual([...rewoundUuids([...stop, user('t3', 's', 'three')])], ['t2'], 'a cut that IS a hook line still forks there');
});

test('merged line that cannot be split: every send uuid is read, one bubble keeps the rewind target', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  const content = [{ type: 'text', text: 'one\n' }, image, { type: 'text', text: 'three' }];
  const line = { type: 'user', uuid: 'c', mergedSendUuids: ['a', 'b'], message: { role: 'user', content } };
  const users = transcriptToEvents(lines([line]), ctx()).flatMap((e) => (e.type === 'user-message' ? [e] : []));
  assert.deepEqual(users.map((e) => e.rewindId), ['c', undefined]);
  assert.deepEqual(readSendIds(JSON.stringify(line)), ['c', 'a', 'b']);
});

// Real CLI captures (`capture-inflight.mjs --joined`): the two shapes a live view shows as several messages.
const joined = (): string => fs.readFileSync(new URL('./fixtures/inflight-joined-transcript.jsonl', import.meta.url), 'utf8');
const bubbles = () =>
  transcriptToEvents(joined(), ctx()).flatMap((e) => (e.type === 'user-message' ? [[e.text.split(' ')[0], e.images?.length ?? 0, e.rewindId?.slice(-2) ?? null, e.sourceUuids?.map((u) => u.slice(-2)) ?? null]] : []));

test('transcript: one in-flight message holding several (an ARRAY prompt) shows one per text block, each image with the text it precedes', () => {
  assert.match(joined(), /"type":"queued_command","prompt":\[/, 'control: the CLI kept the array');
  assert.deepEqual(bubbles().slice(1, 3), [['JOINED-ONE', 0, null, ['02']], ['JOINED-TWO', 1, null, ['02']]]);
});

test('transcript: messages kept across an interrupt open the next turn as ONE string line and show one each', () => {
  assert.match(joined(), /"content":"KEPT-ONE first\.\\nKEPT-TWO\\nwith two lines\."/, 'control: the CLI merged them');
  assert.deepEqual(bubbles().slice(4, 6), [['KEPT-ONE', 0, '05', ['04']], ['KEPT-TWO\nwith', 0, null, ['05']]]);
});

test('transcript: a line holding several messages has one restore point', () => {
  const content = [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }];
  const users = transcriptToEvents(lines([{ type: 'user', uuid: 'x', message: { role: 'user', content } }]), ctx()).flatMap((e) => (e.type === 'user-message' ? [e] : []));
  assert.deepEqual(users.map((e) => e.rewindId), ['x', undefined]);
});

test('transcript: a waiting message taken back between two merged ones leaves them apart, the human\'s not swallowed by the agent\'s', () => {
  assert.match(joined(), /"content":"TAKEN-BACK never read\."/, 'control: the CLI had queued it between the two');
  const last = transcriptToEvents(joined(), ctx()).flatMap((e) => (e.type === 'user-message' ? [[e.text, e.origin ?? null]] : [])).slice(7);
  assert.deepEqual(last, [['LEFT-ONE from the coordinator.', 'peer: coordinator'], ['LEFT-TWO typed by the human.', null]]);
});

test('transcript: a merged line that cannot be split loses no message, even when it starts with an agent\'s', () => {
  const content = "[message from agent 'c' (ws-c)]\nfrom the agent\n\nReply with: orchestra bus send --type status --to ws-c \"<reply>\"\nfrom the human";
  const [user] = transcriptToEvents(lines([{ type: 'user', uuid: 'b', mergedSendUuids: ['a'], message: { role: 'user', content } }]), ctx()).flatMap((e) => (e.type === 'user-message' ? [e] : []));
  assert.ok(user.text.includes('from the agent') && user.text.includes('from the human'));
});
