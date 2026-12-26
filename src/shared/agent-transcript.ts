/**
 * Convert a Claude Code on-disk session transcript (the JSONL under
 * `<configDir>/projects/<mangled-cwd>/<sessionId>.jsonl`) into Orchestra's
 * {@link AgentEvent} stream, so a resumed workspace's structured view can
 * BACKFILL the conversation history instead of opening blank.
 *
 * The on-disk format is close to the live SDK stream but not identical
 * (verified against a real 1786-line transcript, 2026-07-21):
 *   • Lines carry a Claude-Code envelope (`uuid`, `timestamp`, `isSidechain`,
 *     `cwd`, …) around a `message` — the envelope is ignored here.
 *   • Assistant prose lives FINALIZED in `type:"assistant"` lines'
 *     `content[].text` blocks — there are NO `stream_event` deltas on disk, so
 *     we synthesize block-start/text-delta/block-stop triplets per text block.
 *   • Tool results arrive as `type:"user"` lines whose content array carries
 *     `tool_result` blocks (same as the live stream).
 *   • There are NO `result` lines — one synthetic terminal `turn-end` is
 *     appended so the folded session ends not-running.
 *   • `isSidechain: true` lines are Task-subagent transcripts interleaved into
 *     the same file — they must be skipped or the main transcript is flooded
 *     with subagent noise.
 *   • `type:"system", subtype:"local_command"` lines are the OUTPUT of a built-in
 *     slash command (`/recap`, `/usage`, …) — `<local-command-stdout>…` content,
 *     rendered as the same `command-output` notice the live stream yields (#341).
 *   • An IN-FLIGHT message (#1213, read during a turn) is an `attachment` line of
 *     type `queued_command` (send uuid in `source_uuid`); messages that arrived
 *     too late are MERGED into one `user` line (`mergedSendUuids`).
 *   • Other bookkeeping line types (`mode`, other attachments, `queue-operation`,
 *     `file-history-*`, `ai-title`, …) render nothing.
 *
 * Pure data-in/data-out (no node/electron imports) so `node --test` covers it.
 */

import type { AgentEvent, AgentImage } from './types';
// Explicit .ts extension: the `node --test` strip-types runner resolves this
// import at runtime (vite/esbuild don't care either way).
import {
  peerOriginLabel,
  recognizeFormattedPeerMessage,
} from './peer-messages.ts';
import {
  stamp,
  normalizeResultContent,
  classifyUserText,
  originLabel,
  wrappedCommandOutput,
  type NormalizeContext,
} from './agent-events.ts';
import {
  contextUsageFromTranscript,
  transcriptContextTokens,
  type TranscriptUsage,
} from './context-usage.ts';
import { attachmentFromBlock } from './attachments.ts';

/** Block indexes for synthesized history blocks start here — far above any real
 *  SDK content-block index (single digits), so a live session's early blocks
 *  can never be matched into a history message by the fold's index lookup. */
const HISTORY_INDEX_BASE = 100_000;

/** `seq` for a history backfill starts here, for the same reason
 *  HISTORY_INDEX_BASE exists — but for message IDENTITY rather than block
 *  correlation.
 *
 *  Every RenderMessage id the fold mints is built from `event.seq`
 *  (`user:<seq>`, `error:<seq>`, `notice:<seq>`, `<sessionId>:<seq>:<index>`),
 *  and those ids are the React keys, the virtualizer's measured-height cache
 *  keys AND its scroll-anchor keys. A backfill used to run on a fresh
 *  `{seq: 0}` cursor, so history's FIRST message was `user:0` — colliding with
 *  the first user turn of the live session, which also starts at 0. The
 *  transcript then held two rows with the same id, one at the very top and one
 *  at the very bottom, and `AgentView`'s anchor lookup (`indexOf`)
 *  resolved the bottom one to the top one: scrolling up a hair from the bottom
 *  teleported the viewport to the beginning of the transcript. Reproduced
 *  against a real 181-message transcript before this base existed.
 *
 *  A live cursor is per-workspace-monotonic (see agent-sdk.ts) and would need a
 *  billion events in one workspace to reach this floor, so history ids and live
 *  ids now occupy disjoint id spaces by construction. */
export const HISTORY_SEQ_BASE = 1_000_000_000;

interface TranscriptEnvelope {
  type?: string;
  /** `system` lines only: `local_command` is a built-in command's output. */
  subtype?: string;
  /** `system` lines only: the text (`<local-command-stdout>…</…>` for command output). */
  content?: unknown;
  isSidechain?: boolean;
  /** The Claude Code message UUID for this line — the **rewind target** for a
   *  user turn (see AgentUserMessageEvent.rewindId). Note the on-disk envelope
   *  is camelCase (`uuid`, `parentUuid`, `sessionId`) where the live wire shape
   *  is snake_case (`session_id`) — two different serializations. */
  uuid?: string;
  /** The chain entry this line was appended to. A rewind resumes at an earlier
   *  entry, so the abandoned turns stay in the file as a dead branch — see
   *  {@link rewoundUuids}. */
  parentUuid?: string | null;
  /** A `user` line that opened a turn with SEVERAL waiting messages: the send uuids of all but the last (`uuid`). */
  mergedSendUuids?: unknown;
  /** `queue-operation` lines only: the CLI's own queue bookkeeping (`enqueue` carries the message's text). */
  operation?: string;
  /** `attachment` lines only. */
  attachment?: {
    type?: string;
    /** `queued_command`: the message, as the content it was sent with. */
    prompt?: unknown;
    /** `queued_command`: the uuid the message was sent with. */
    source_uuid?: string;
    /** `prompt` for a message; `task-notification` for a task notice. */
    commandMode?: string;
    isMeta?: boolean;
    origin?: { kind?: string; from?: string; name?: string };
  };
  /** ISO-8601 wall-clock time the line was written — the REAL historical time
   *  of the message. Recovered so backfilled bubbles/turn dividers show when
   *  the conversation actually happened, not when the workspace was reopened. */
  timestamp?: string;
  /** The on-disk spelling of the wire's `isSynthetic` (the CLI persists
   *  `isMeta: msg.isSynthetic`): a CLI-GENERATED user frame the human never
   *  typed — skill-body expansions ("Base directory for this skill: …" +
   *  the whole SKILL.md), "Continue from where you left off." continuation
   *  prompts, `[Image: …]` coordinate-mapping placeholders,
   *  `<local-command-caveat>` wrappers. The live normalize path drops their
   *  text (`msg.isSynthetic !== true`, agent-events.ts), so none of these
   *  ever render in a live session. */
  isMeta?: boolean;
  /** The compact/continuation summary frame ("This session is being continued
   *  from a previous conversation…") — CLI context plumbing, not a user turn.
   *  The SDK's own resume replay skips these lines wholesale. */
  isCompactSummary?: boolean;
  /** Same shape the live wire carries on `msg.origin` — recovered so a
   *  reopened workspace keeps the origin badge (claude.ai / peer / task
   *  notification) its externally-originated turns had live. */
  origin?: { kind?: string; from?: string; name?: string; body?: string };
  /** Assistant lines carry the API call's `usage`. Read for the context gauge:
   *  a history/detached session has no live `Query` to ask, so the last
   *  main-chain assistant turn's input components are the only context figure
   *  available (same formula as `activity.ts computeContextTokens`). */
  message?: {
    /** Assistant lines: the API message id, shared with the live stream's `message_start`. */
    id?: string;
    role?: string;
    content?: unknown;
    usage?: TranscriptUsage;
    /** Model id the line ran under (e.g. `claude-opus-4-8`, or an alias
     *  carrying `[1m]`). The transcript records NO window — verified absent on
     *  every real assistant line — so this is the only signal available to
     *  derive one for the gauge. */
    model?: string;
  };
}

interface TranscriptBlock {
  type?: string;
  text?: string;
  /** Present on `thinking` blocks: the summary, empty when none was asked for. */
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: unknown;
  /** Present on `image` blocks — the base64 vision source the user pasted, in
   *  the Messages API shape (`{type:'base64', media_type, data}`). */
  source?: { type?: string; media_type?: string; data?: string };
}

/** A prompt the human (or a peer) typed: a non-synthetic `user` line whose
 *  content is text/images, never a tool_result frame. */
function isTypedPrompt(e: TranscriptEnvelope): boolean {
  if (e.type !== 'user' || e.isMeta === true || e.isCompactSummary === true) return false;
  const c = e.message?.content;
  if (typeof c === 'string') return c.trim() !== '';
  return Array.isArray(c) && c.length > 0 && !c.some((b) => (b as TranscriptBlock)?.type === 'tool_result');
}

/** Uuids of the turns a REWIND abandoned. `resumeSessionAt` never truncates the
 *  file: the next prompt is appended to an earlier chain entry X, and the turns
 *  previously hanging off X stay on disk as a dead branch the model no longer
 *  sees. Only the rewind signature counts — X is a typed prompt (the pre-fix cut)
 *  or X's first child is (the fixed cut, `rewindCutFromTranscript`); other forks
 *  (parallel tool results, a resume after a kill mid-tool) are left alone.
 *  A resume writes its `SessionStart` hook attachments BETWEEN X and the new prompt (#1213): they are walked over. */
export function rewoundUuids(entries: readonly TranscriptEnvelope[]): Set<string> {
  const byId = new Map<string, TranscriptEnvelope>();
  const children = new Map<string, TranscriptEnvelope[]>();
  const dead = new Set<string>();
  for (const e of entries) {
    if (e.isSidechain === true || typeof e.uuid !== 'string' || !e.uuid) continue;
    const p = typeof e.parentUuid === 'string' && e.parentUuid ? e.parentUuid : null;
    if (p && isTypedPrompt(e)) {
      // The fork is at the direct parent (old behaviour), or below the resume's hook lines: each level up is tried.
      let head = e;
      let at: string = p;
      for (;;) {
        const x = byId.get(at);
        const earlier = (children.get(at) ?? []).filter((k) => k !== head);
        if (earlier.length > 0 && ((x && isTypedPrompt(x)) || isTypedPrompt(earlier[0]))) {
          const stack = [...earlier];
          while (stack.length) {
            const k = stack.pop()!;
            if (dead.has(k.uuid!)) continue;
            dead.add(k.uuid!);
            stack.push(...(children.get(k.uuid!) ?? []));
          }
          break;
        }
        if (x?.type !== 'attachment' || !x.attachment?.type?.startsWith('hook_') || !x.parentUuid) break;
        head = x;
        at = x.parentUuid;
      }
    }
    byId.set(e.uuid, e);
    if (p) {
      const list = children.get(p);
      if (list) list.push(e);
      else children.set(p, [e]);
    }
  }
  return dead;
}

/** The `resumeSessionAt` cut that UNDOES user turn `rewindId`: the chain entry
 *  its prompt was appended to, i.e. the LAST entry of the kept history, reply
 *  included. Cutting at the previous user PROMPT instead keeps that prompt but
 *  drops its reply (measured: the model then gets the old prompt merged with the
 *  new one). `cut: null` = the first turn (nothing to keep); `found: false` = the
 *  turn never reached the CLI's transcript. */
export function rewindCutFromTranscript(
  jsonl: string,
  rewindId: string,
): { found: false } | { found: true; cut: string | null } {
  for (const raw of jsonl.split('\n')) {
    if (!raw.includes(rewindId)) continue;
    let e: TranscriptEnvelope;
    try {
      e = JSON.parse(raw) as TranscriptEnvelope;
    } catch {
      continue;
    }
    const holds = e?.uuid === rewindId || (Array.isArray(e?.mergedSendUuids) && e.mergedSendUuids.includes(rewindId));
    if (!holds || e.type !== 'user' || e.isSidechain === true) continue;
    return { found: true, cut: typeof e.parentUuid === 'string' && e.parentUuid ? e.parentUuid : null };
  }
  return { found: false };
}

/** The send uuids one transcript line records as READ: a `user` line's `uuid` + `mergedSendUuids`, a `queued_command`'s `source_uuid`. */
export function readSendIds(line: string): string[] {
  let e: TranscriptEnvelope;
  try {
    e = JSON.parse(line) as TranscriptEnvelope;
  } catch {
    return [];
  }
  if (!e || e.isSidechain === true) return [];
  const ids =
    e.type === 'user' ? [e.uuid, ...(Array.isArray(e.mergedSendUuids) ? e.mergedSendUuids : [])]
    : e.attachment?.type === 'queued_command' ? [e.attachment.source_uuid]
    : [];
  return ids.filter((u): u is string => typeof u === 'string' && !!u);
}

/** `count` of the queued texts, in order, that joined by `\n` make `content` — latest first; gaps are messages taken back while
 *  waiting (the CLI's `dequeue` lines say nothing about which). Null when no such choice exists. */
function queuedParts(content: string, count: number, enqueued: readonly string[]): string[] | null {
  const failed = new Set<string>();
  const walk = (rest: string, left: number, below: number): string[] | null => {
    const key = `${rest.length}:${left}:${below}`;
    if (failed.has(key)) return null;
    for (let i = below - 1; i >= left - 1; i--) {
      const part = enqueued[i];
      if (left === 1) {
        if (part === rest) return [part];
      } else if (rest.endsWith(`\n${part}`)) {
        const head = walk(rest.slice(0, -part.length - 1), left - 1, i);
        if (head) return [...head, part];
      }
    }
    failed.add(key);
    return null;
  };
  return walk(content, count, enqueued.length);
}

/** The content of each message of a `user` line the CLI merged from `count` waiting ones; null when it cannot be told apart.
 *  Block content: a message is its attachments then its text block. String content: the CLI's `enqueue` lines hold the texts. */
function splitMerged(content: unknown, count: number, enqueued: readonly string[]): unknown[] | null {
  if (Array.isArray(content)) {
    const groups: TranscriptBlock[][] = [];
    let open: TranscriptBlock[] = [];
    for (const b of content as TranscriptBlock[]) {
      open.push(b);
      if (b?.type === 'text') {
        groups.push(open);
        open = [];
      }
    }
    if (open.length) groups.push(open);
    return groups.length === count ? groups : null;
  }
  return typeof content === 'string' ? queuedParts(content, count, enqueued) : null;
}

/** Convert raw transcript JSONL text into an ordered AgentEvent list. Unparsable
 *  or irrelevant lines are skipped, never thrown on. Returns `[]` for a
 *  transcript with no renderable content. */
export function transcriptToEvents(
  jsonl: string,
  ctx: NormalizeContext,
  /** The WORKSPACE's configured model (`ws.model`), used only to size the
   *  context window for the gauge.
   *
   *  Why it must come from the caller and cannot be read off the transcript:
   *  measured against real transcripts, `message.model` records the BASE id
   *  (`claude-opus-4-8`) and NEVER the `[1m]` long-context alias, while the
   *  workspace record persists exactly that alias (`opus[1m]`,
   *  `claude-fable-5[1m]` are live values in the real store). Deriving the
   *  window from `message.model` alone therefore reported 251% on a real 1M
   *  session that was actually 50% full — a confidently wrong number, which is
   *  worse than none. The transcript's own model id is the fallback when the
   *  caller has none. */
  workspaceModel?: string | null,
  /** A rewind's parked cut (`ws.sdkRewindCut`): until the next start applies it,
   *  the file still holds the undone turns AFTER this entry — hide them. */
  pendingRewindCut?: string,
): AgentEvent[] {
  const out: AgentEvent[] = [];
  let blockIndex = HISTORY_INDEX_BASE;
  /** Context size of the newest main-chain assistant turn seen so far — the
   *  gauge's only available figure for a session with no live `Query`. Reset at
   *  a compaction boundary: everything before it is pre-compact and stale, the
   *  mirror of the on-disk recompute returning 0 when the newest entry IS a
   *  boundary (activity.ts computeContextTokens). We walk oldest-first, so
   *  "reset on pass" is equivalent to its "stop at the newest boundary". */
  let contextTokens = 0;
  /** Model id of the line `contextTokens` came from — the transcript's only
   *  window signal (it records no window itself). */
  let contextModel: string | null = null;
  /** Whether a compaction boundary was passed — see the emit site below. */
  let sawCompactBoundary = false;

  // The current line's real wall-clock time (envelope `timestamp`), when
  // parsable. `stamp()` assigns `at` from the clock (= backfill-load time here);
  // this hook rewrites it to the historical instant so the structured view's
  // time indications are honest on reopened workspaces. Carried between lines
  // so blocks on a timestamp-less line inherit the previous line's time rather
  // than jumping to "now".
  let lineAt: number | undefined;
  const st: typeof stamp = (c, body) => {
    const e = stamp(c, body);
    return lineAt !== undefined ? { ...e, at: lineAt } : e;
  };

  /** Emit a user text as its PROPER event (see classifyUserText): slash-command
   *  invocations become the `/cmd args` the user typed, `<local-command-stdout>`
   *  acks a quiet command-output notice, interrupt markers an `interrupted`
   *  notice — instead of raw-XML user bubbles on backfill. Returns true when a
   *  user-message bubble was emitted (the image-attachment anchor). */
  const pushUserText = (
    text: string,
    extra: { rewindId?: string; sourceUuids?: string[]; images?: AgentImage[]; origin?: string },
    /** `text` may hold several messages: never read as ONE agent's (the reply footer would cut what follows it). */
    several = false,
  ): boolean => {
    // INTER-AGENT DELIVERIES ALREADY ON DISK (issue #56). The live path now tags
    // peer messages structurally at the dispatcher, but the ~1141 already
    // written to fleet transcripts predate that tag and carry no `origin` at
    // all — nothing structural survives for them to key on. So here, and ONLY
    // here, recognize the exact envelope this repo's `formatPeerMessage` emits
    // and recover its origin, letting a REOPENED coordinator pane collapse the
    // very history the owner screenshotted. The recognizer is anchored and needs
    // the full `[message from agent '<branch>' (<id>)]` header line, so prose
    // that merely quotes the phrase does not match (unit-tested, and the anchor
    // is mutation-tested). A live turn already carrying an origin is left alone.
    if (!extra.origin && !several) {
      const rec = recognizeFormattedPeerMessage(text);
      if (rec) {
        text = rec.body;
        extra = { ...extra, origin: peerOriginLabel(rec.origin) };
      }
    }
    const c = classifyUserText(text);
    if (c.kind === 'interrupted') {
      out.push(st(ctx, { type: 'notice', kind: 'interrupted', text: 'Interrupted by user' }));
      if (!c.rest) return false;
      out.push(st(ctx, { type: 'user-message', text: c.rest, ...extra }));
      return true;
    }
    if (c.kind === 'command-output') {
      if (c.text) out.push(st(ctx, { type: 'notice', kind: 'command-output', text: c.text }));
      return false;
    }
    if (!c.text) return false;
    out.push(st(ctx, { type: 'user-message', text: c.text, ...extra }));
    return true;
  };

  /** One message's content (a user line's, or a `queued_command` prompt): its tool results, then its text/images as a bubble. */
  const pushContent = (
    content: unknown,
    extra: { rewindId?: string; sourceUuids?: string[]; origin?: string },
    synthetic: boolean,
    several = false,
  ): void => {
    if (typeof content === 'string') {
      if (!synthetic && content.trim()) pushUserText(content, extra, several);
      return;
    }
    if (!Array.isArray(content)) return;
    const blocks = content as TranscriptBlock[];
    // Reconstruct pasted images so a reopened workspace shows them instead of
    // silently dropping them (the live echo carried them via makeUserMessage,
    // but the on-disk backfill used to skip `image` blocks entirely). A message
    // is `[...image blocks, text block]`, and several joined into one array
    // (#1213) keep that order: an image goes with the text block that FOLLOWS it.
    let images: AgentImage[] = [];
    let bubble: AgentEvent | undefined;
    for (const b of blocks) {
      const att = attachmentFromBlock(b); // image OR pasted PDF document
      if (att) images.push(att);
      else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        out.push(
          st(ctx, {
            type: 'tool-result',
            toolUseId: b.tool_use_id,
            content: normalizeResultContent(b.content),
            // Observed serialized both as a boolean and (in at least one
            // real file) as the string "true"/"false".
            isError: b.is_error === true || b.is_error === 'true',
            // The `tool_result_meta` sidecar is LIVE-STREAM ONLY: it is a
            // wrapper-level display field that is never replayed to the
            // model and, measured over 300 on-disk transcripts (47 of which
            // contain tool_use_id as a positive control), is never persisted
            // — 0 files carry it. So a reopened workspace cannot recover the
            // classification and correctly falls back to a plain "failed"
            // card. Do NOT string-match the result prose to fake it here.
            nonExecutionKind: null,
            userFeedback: null,
          }),
        );
      } else if (!synthetic && b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        if (pushUserText(b.text, { ...(images.length > 0 ? { images } : {}), ...extra })) {
          bubble = out[out.length - 1];
          images = [];
        }
      }
    }
    // Images after the last text belong to its bubble; an image-only turn (no caption) still renders one with them.
    if (synthetic || images.length === 0) return;
    if (bubble?.type === 'user-message') bubble.images = [...(bubble.images ?? []), ...images];
    else out.push(st(ctx, { type: 'user-message', text: '', images, ...extra }));
  };

  const entries: TranscriptEnvelope[] = [];
  for (const raw of jsonl.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const e = JSON.parse(line) as TranscriptEnvelope;
      if (e && typeof e === 'object') entries.push(e);
    } catch {
      /* unparsable line: skipped */
    }
  }
  // Turns a rewind abandoned are still on disk; the model no longer sees them, so neither does the pane.
  const rewound = rewoundUuids(entries);
  const cutAt = pendingRewindCut ? entries.findIndex((e) => e.uuid === pendingRewindCut) : -1;
  if (cutAt >= 0) entries.length = cutAt + 1;

  /** Texts the CLI queued, in order (`splitMerged`). */
  const enqueued: string[] = [];
  for (const entry of entries) {
    // Task-subagent lines share the file; only the main chain is our transcript.
    if (entry.isSidechain === true) continue;
    if (entry.type === 'queue-operation') {
      if (entry.operation === 'enqueue' && typeof entry.content === 'string') enqueued.push(entry.content);
      continue;
    }
    if (typeof entry.uuid === 'string' && rewound.has(entry.uuid)) continue;
    if (typeof entry.timestamp === 'string') {
      const t = Date.parse(entry.timestamp);
      if (!Number.isNaN(t)) lineAt = t;
    }

    if (entry.type === 'user') {
      const content = entry.message?.content;
      // A compact/continuation summary is not a user turn — without this gate
      // it backfilled as a wall-of-text user bubble no live session ever
      // showed. Surface it as the boundary marker it is (parity with the live
      // stream's compact_boundary notice).
      if (entry.isCompactSummary === true) {
        // Pre-compact usage is stale the moment the context is rewritten.
        contextTokens = 0;
        contextModel = null;
        sawCompactBoundary = true;
        out.push(st(ctx, { type: 'notice', kind: 'compact-boundary', text: 'Conversation compacted' }));
        continue;
      }
      // CLI-synthetic frames (see TranscriptEnvelope.isMeta): the live path
      // drops their TEXT but still consumes their tool_result blocks, so the
      // backfill must mirror exactly that — without this gate every skill
      // invocation rendered its entire SKILL.md body as a giant user message
      // after an app restart ("skills show as messages from the user").
      const synthetic = entry.isMeta === true;
      // The line's own uuid is this turn's rewind target — recovered so a
      // REOPENED workspace can rewind its history, not just turns sent live
      // this run. (Only user lines carry a usable target; tool_result lines
      // share the `user` type but are not turns the user can rewind to, so the
      // id rides only on the text/image bubbles below.)
      const rewindId = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : undefined;
      const origin = originLabel(entry.origin);
      const merged = Array.isArray(entry.mergedSendUuids) ? entry.mergedSendUuids.filter((u): u is string => typeof u === 'string') : [];
      const parts = merged.length ? splitMerged(content, merged.length + 1, enqueued) : null;
      const sent = merged.length && rewindId ? [...merged, rewindId] : [];
      // Only the FIRST bubble of a merged line carries the line's rewind target: the others have no restore point of their own.
      const lineStart = out.length;
      (parts ?? [content]).forEach((part, i) => {
        const ids = parts ? sent.slice(i, i + 1) : sent;
        pushContent(part, {
          ...(rewindId && i === 0 ? { rewindId } : {}),
          ...(ids.length ? { sourceUuids: ids } : {}),
          ...(origin ? { origin } : {}),
        }, synthetic, merged.length > 0 && !parts);
      });
      // A line holding several messages (joined, or merged and not split) has ONE restore point: its first bubble.
      out.slice(lineStart).filter((e) => e.type === 'user-message').slice(1).forEach((e) => delete (e as { rewindId?: string }).rewindId);
      continue;
    }

    // An IN-FLIGHT message, at the point the agent read it: never a rewind target (no `rewindId`).
    if (entry.type === 'attachment') {
      const a = entry.attachment;
      if (a?.type !== 'queued_command' || a.isMeta === true) continue;
      if ((a.commandMode && a.commandMode !== 'prompt') || a.origin?.kind === 'task-notification') continue;
      const origin = originLabel(a.origin);
      pushContent(a.prompt, {
        ...(typeof a.source_uuid === 'string' && a.source_uuid ? { sourceUuids: [a.source_uuid] } : {}),
        ...(origin ? { origin } : {}),
      }, false);
      continue;
    }

    // A built-in command's output (`/recap` …) is a `system/local_command` line
    // — the stream's synthetic-assistant twin (#341). Only the `<local-command-
    // stdout|stderr>` wrapper is output: a bare string is the invocation echo
    // (`/help`) and an empty wrapper (`/clear`'s ack) renders nothing.
    if (entry.type === 'system') {
      if (entry.subtype === 'local_command') {
        const text = wrappedCommandOutput(entry.content);
        if (text) out.push(st(ctx, { type: 'notice', kind: 'command-output', text }));
      }
      continue;
    }

    if (entry.type === 'assistant') {
      // Track the newest main-chain assistant turn's context size. Sidechain
      // lines were already skipped above, so every line reaching here counts.
      // Captured BEFORE the content guard below: a line whose content is not an
      // array still carries a usable `usage`, and skipping it would silently
      // drop the newest (i.e. the correct) reading.
      const lineTokens = transcriptContextTokens(entry.message?.usage);
      if (lineTokens > 0) {
        contextTokens = lineTokens;
        // Track the model alongside the tokens so the window is derived from
        // the SAME line the figure came from. `<synthetic>` lines carry no real
        // model and no usage, so they never reach here.
        contextModel = typeof entry.message?.model === 'string' ? entry.message.model : null;
      }
      const content = entry.message?.content;
      if (!Array.isArray(content)) continue;
      const mid = typeof entry.message?.id === 'string' ? { messageId: entry.message.id } : {};
      for (const b of content as TranscriptBlock[]) {
        if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const index = blockIndex++;
          out.push(st(ctx, { type: 'block-start', index, kind: 'text', ...mid }));
          out.push(st(ctx, { type: 'text-delta', index, text: b.text, ...mid }));
          out.push(st(ctx, { type: 'block-stop', index }));
        } else if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
          // Empty on disk when no summary was asked for: nothing to show.
          const index = blockIndex++;
          out.push(st(ctx, { type: 'block-start', index, kind: 'thinking', ...mid }));
          out.push(st(ctx, { type: 'thinking-delta', index, text: b.thinking }));
          out.push(st(ctx, { type: 'block-stop', index }));
        } else if (b?.type === 'tool_use' && typeof b.id === 'string') {
          const index = blockIndex++;
          // Carry the tool id/name like the live stream's content_block_start
          // does, so the fold mints the message with its final id up front
          // (stable React key — see agent-events.ts block-start).
          out.push(
            st(ctx, { type: 'block-start', index, kind: 'tool_use', toolUseId: b.id, name: b.name ?? '' }),
          );
          out.push(
            st(ctx, {
              type: 'tool-use',
              toolUseId: b.id,
              name: b.name ?? '',
              input: (b.input && typeof b.input === 'object'
                ? b.input
                : {}) as Record<string, unknown>,
            }),
          );
        }
      }
    }
  }

  if (out.length > 0) {
    // Seed the context gauge for a history/detached session. Without this the
    // gauge renders NOTHING at mount for these sessions: the synthetic
    // turn-end below carries `usage: null`, and there is no live `Query` to
    // ask. Tagged `transcript`, so if a live session later attaches, its
    // authoritative reading supersedes this one (isMoreAuthoritative) rather
    // than the two fighting.
    // A transcript ending in a compaction boundary with no assistant turn after
    // it (common: compaction fires, then the session is detached/closed) leaves
    // `contextTokens` at 0 — and rendering nothing there was a real regression
    // found by replaying REAL transcripts, not fixtures. The post-compact size
    // is genuinely unknown until the next turn, so report the compaction
    // explicitly with a 0 reading rather than staying silent: 0 is already the
    // app's "context was reset" sentinel (activity.ts resetContext) and the
    // gauge renders it as a real 0%, not as absence.
    if (contextTokens > 0 || sawCompactBoundary) {
      out.push(
        st(ctx, {
          type: 'session/context',
          usage: contextUsageFromTranscript(
            contextTokens,
            ctx.now ? ctx.now() : Date.now(),
            // Workspace model first: it is the only one carrying `[1m]`.
            workspaceModel ?? contextModel,
          ),
        }),
      );
    }
    // The on-disk transcript has no `result` lines; without a terminal
    // turn-end the fold would leave the session stuck `running` (the
    // user-message fold flips it on). One synthetic quiet turn-end settles it.
    out.push(
      st(ctx, {
        type: 'turn-end',
        isError: false,
        stopReason: 'end_turn',
        numTurns: 0,
        costUsd: null,
        usage: null,
        resultText: null,
        sessionId: '',
        durationMs: null,
      }),
    );
  }
  return out;
}
