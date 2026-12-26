// Pending-prompt identity — issue #57 fault (a).
//
// ── The bug this replaces ────────────────────────────────────────────────────
//
// `ws.sdkPendingPrompts` used to be a `string[]` of RAW prompt bodies, and
// `recoverPendingPrompts` decided what had already been consumed by TEXT
// MATCHING them against the on-disk transcript:
//
//     const missing = pending.filter((p) => !userTexts.some((t) => t.includes(p)));
//
// That predicate is unsound for INTER-AGENT (peer) messages, and measurably so.
// `sdkSend` persists the full envelope `formatPeerMessage` produced:
//
//     [message from agent 'X' (id)]\n<body>\n\nReply with: orchestra message …
//
// but the backfill that produces `userTexts` (agent-transcript.ts `pushUserText`)
// runs `recognizeFormattedPeerMessage` and stores only `<body>` — the header and
// the reply footer are stripped so the message renders as a compact peer row
// (issue #56). A stripped body is strictly SHORTER than the envelope it came
// from, so `body.includes(envelope)` is false BY CONSTRUCTION — not by accident
// of whitespace or truncation. The entry therefore reads as "never ran" on
// EVERY structured-view reopen, and is re-sent every time. Measured on a real
// captured envelope: 421 chars persisted, 255 chars rendered back, predicate
// says "missing" (scripts/verify-peer-redelivery.mjs, which reproduces this on
// the unfixed predicate and gates it on the fixed one).
//
// That is the user-reported "same message queued 3 times": not one duplicated
// send, but one consumed message resurrected once per restart.
//
// ── Why identity, not better text matching ───────────────────────────────────
//
// Any text predicate is a guess about what a renderer did to the body, and the
// renderer is free to change (it already did, for peer rows). So the entry
// carries a STABLE KEY minted at send time and written to the transcript's
// user-message event, and consumption is decided by key membership. Text is
// retained only to resend the prompt, never to identify it.
//
// The key is derived from the prompt text rather than random so that it is
// STABLE ACROSS PROCESSES: the transcript line was written by the CLI in a
// previous app run, and the store entry by this one. A random id minted in
// `sdkSend` would not appear on the disk line the backfill reads, so it could
// never match — the same failure wearing a different hat.

/** A prompt handed to a structured session whose turn has not completed.
 *  Persisted on `ws.sdkPendingPrompts` as insurance against the
 *  quit-right-after-send window (see types.ts). */
export interface PendingPrompt {
  /** Per-SEND unique id — this entry's own identity, distinct from every other
   *  entry even when the bodies are byte-identical.
   *
   *  Separate from {@link PendingPrompt.key} because the two answer different
   *  questions, and conflating them silently DROPPED messages (issue #57,
   *  review finding F2). `key` matches this prompt against the TRANSCRIPT and
   *  is necessarily body-derived, so two senders posting the same body share
   *  it. When consumption was decided by set membership on that shared key, ONE
   *  consumed occurrence suppressed BOTH entries and the second sender's
   *  message was lost — a drop, the direction this ticket explicitly forbids.
   *  Counting is done over `id`, matching over `key`. */
  id: string;
  /** Transcript-matching key — see {@link pendingPromptKey}. NOT an identity:
   *  two distinct prompts with the same body share it, by design. */
  key: string;
  /** The raw text to re-send if this prompt really was lost. Never used to
   *  decide whether it was consumed. */
  text: string;
  /** When it was handed to the CLI (epoch ms). A transcript message older than this is not this prompt. Absent on an older entry. */
  at?: number;
  /** Set when this prompt was an inter-agent delivery, so a resend re-enters
   *  tagged as a peer message instead of impersonating a human turn. */
  peer?: { from: string; name: string };
}

/** FNV-1a over the code points of `s`. Small, dependency-free, and stable
 *  across processes and app versions — the three properties that matter here.
 *  Not cryptographic: this is a dedupe key, not a security boundary. */
function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Normalize a prompt body to the form its identity is computed over.
 *
 *  Strips the peer envelope when present, because the ENVELOPE is exactly what
 *  the two sides disagree about: the store holds it, the transcript does not.
 *  Normalizing both sides to the inner body makes the key agree across that
 *  boundary. Whitespace is collapsed for the same reason — the fold trims, and
 *  a trailing newline must not mint a different identity.
 *
 *  Deliberately duplicated here rather than importing the recognizer from
 *  peer-messages.ts: this must key on the envelope SHAPE without depending on
 *  the display-layer footer rules, which are free to change independently. */
function identityBody(text: string): string {
  let body = text;
  const header = /^\[message from agent '.+?' \([^)]+\)\]\n/.exec(body);
  if (header) body = body.slice(header[0].length);
  // Every reply-footer form, stripped so identity is stable across a delivery
  // and its inbox re-delivery. #169 P4 added the bus-first
  // `Reply with: orchestra send … — or orchestra message …` footer alongside the
  // legacy `orchestra message` one; both must strip to the SAME identity or a
  // re-delivered prompt would dedup as a different body (the #57-class trap).
  body = body
    .replace(/\n\nReply with: orchestra (?:(?:bus )?send [\s\S]*?|message \S+ "<reply>")\s*$/, '')
    .replace(/\n\nReply via the orchestra socket:[\s\S]*$/, '');
  // `/implement` is recorded as `/<plugin>:implement`: the CLI writes the RESOLVED name, so the qualifier is not identity.
  return body.trim().replace(/^\/(?:[\w./-]+:)+(?=[\w-])/, '/').replace(/\s+/g, ' ');
}

/** The stable identity of a prompt, computed from its normalized body.
 *
 *  Accepts either a store entry or a rendered transcript message, so BOTH sides
 *  of the comparison are keyed by the same function — the property that makes
 *  the match sound. Length is mixed in to make accidental collisions between
 *  short bodies vanishingly unlikely without needing a real digest. */
export function pendingPromptKey(m: { text?: string | null }): string {
  const body = identityBody(m.text ?? '');
  return `${hash(body)}-${body.length.toString(36)}`;
}

/** The entries that were NOT consumed, counted as a MULTISET.
 *
 *  Each occurrence of a key in the transcript cancels AT MOST ONE pending entry
 *  carrying that key. So two senders whose bodies happen to be identical, of
 *  which only one turn ran before the quit, leave exactly one entry recoverable.
 *
 *  ── Why multiplicity and not set membership (issue #57, review finding F2) ──
 *  This was first written as `!consumedKeys.has(p.key)`. Because the key is
 *  body-derived, N pending entries sharing a body were ALL suppressed by ONE
 *  consumed occurrence — measured: 2 pending, 1 in the transcript, 0 recovered,
 *  i.e. the second sender's message silently LOST. That is a drop, and the
 *  issue is explicit that drops are the forbidden direction (*a duplicated
 *  order is idempotent against a ledger; a dropped one is silent*). Counting
 *  restores the intended asymmetry: at worst we re-send a message that did run
 *  (a duplicate), never swallow one that did not.
 *
 *  `counts` is consumed destructively against a local copy, so callers may pass
 *  the same map twice without the first call poisoning the second. */
export function filterUnconsumedPrompts<T extends { key: string }>(
  pending: readonly T[],
  consumedKeys: ReadonlySet<string> | ReadonlyMap<string, number>,
): T[] {
  // Accept a bare Set for the degenerate "at most one of each" case so existing
  // callers and tests keep working; a Set contributes one occurrence per key.
  const remaining = new Map<string, number>();
  if (consumedKeys instanceof Map) {
    for (const [k, n] of consumedKeys) remaining.set(k, n);
  } else {
    for (const k of consumedKeys as ReadonlySet<string>) remaining.set(k, 1);
  }
  const out: T[] = [];
  for (const p of pending) {
    const left = remaining.get(p.key) ?? 0;
    if (left > 0) {
      remaining.set(p.key, left - 1); // this occurrence is spoken for
      continue;
    }
    out.push(p);
  }
  return out;
}

/** Tally how many times each key occurs among the transcript's user messages —
 *  the multiset {@link filterUnconsumedPrompts} cancels against. */
export function countConsumedKeys(messages: readonly { text?: string | null }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of messages) {
    const k = pendingPromptKey(m);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/** A message of the history, as far as « was it read? » goes (#1213). */
export interface ReadMessage {
  text?: string | null;
  at?: number;
  rewindId?: string;
  sourceUuids?: readonly string[];
}

/** The pending prompts the history does not show as read. A prompt is read when a message carries its send uuid (`id`: the
 *  `user` line's `uuid` / `mergedSendUuids`, or a `queued_command`'s `source_uuid`); else, by body, by a message no pending id
 *  claims and not older than the prompt — an earlier « continue » never cancels a later unread one. `claimed` = every pending
 *  id, the live ones included. */
export function unreadPrompts<T extends PendingPrompt>(
  recoverable: readonly T[],
  history: readonly ReadMessage[],
  claimed: Iterable<string> = recoverable.map((p) => p.id),
): T[] {
  const idsOf = (m: ReadMessage): string[] => [...(m.rewindId ? [m.rewindId] : []), ...(m.sourceUuids ?? [])];
  const readIds = new Set(history.flatMap(idsOf));
  const pendingIds = new Set(claimed);
  const spare = history.filter((m) => !idsOf(m).some((id) => pendingIds.has(id)));
  return recoverable.filter((p) => {
    if (readIds.has(p.id)) return false;
    const i = spare.findIndex((m) => (p.at === undefined || m.at === undefined || m.at >= p.at) && pendingPromptKey(m) === p.key);
    if (i < 0) return true;
    spare.splice(i, 1); // one message cancels at most one prompt
    return false;
  });
}

/** Migrate a persisted value that may predate the typed shape.
 *
 *  `ws.sdkPendingPrompts` shipped as `string[]`; a store written by an older
 *  build is still on disk after an upgrade, and dropping those entries would
 *  lose exactly the prompts this feature exists to protect. Bare strings are
 *  re-keyed with the same function, so a legacy entry participates in the new
 *  identity match rather than being trusted or discarded wholesale. */
export function normalizePendingPrompts(raw: unknown, mintId: () => string = defaultId): PendingPrompt[] {
  if (!Array.isArray(raw)) return [];
  const out: PendingPrompt[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      // Legacy `string[]` entry: mint a fresh per-send id. Two legacy entries
      // with the same body are two REAL prompts and must stay distinguishable,
      // which is exactly what the shared `key` alone could not express.
      if (item.trim()) out.push({ id: mintId(), key: pendingPromptKey({ text: item }), text: item });
      continue;
    }
    if (item && typeof item === 'object') {
      const rec = item as Partial<PendingPrompt>;
      if (typeof rec.text === 'string' && rec.text.trim()) {
        out.push({
          id: typeof rec.id === 'string' && rec.id ? rec.id : mintId(),
          key: typeof rec.key === 'string' && rec.key ? rec.key : pendingPromptKey({ text: rec.text }),
          text: rec.text,
          ...(typeof rec.at === 'number' ? { at: rec.at } : {}),
          ...(rec.peer && typeof rec.peer.from === 'string' && typeof rec.peer.name === 'string'
            ? { peer: { from: rec.peer.from, name: rec.peer.name } }
            : {}),
        });
      }
    }
  }
  return out;
}

/** Monotonic fallback id source. Injectable so tests can be deterministic; the
 *  main process passes `randomUUID`. Uniqueness only has to hold within one
 *  workspace's pending list, which never survives a turn boundary. */
let idSeq = 0;
function defaultId(): string {
  return `pp-${(++idSeq).toString(36)}-${Math.trunc(performance.now()).toString(36)}`;
}

/** Split pending entries into the ones the live session still HOLDS and the
 *  ones eligible for quit-recovery — issue #112.
 *
 *  `recoverPendingPrompts` used to read "absent from the transcript" as "lost
 *  to a quit", but a prompt still queued behind session init is absent too —
 *  the CLI writes the user line only once it STARTS the turn. Every spawn hits
 *  that window, so spawned agents were re-sent their brief and ran it twice.
 *  Matching is on `PendingPrompt.id` (= the queue entry's uuid), not a time
 *  window: a threshold would just be the same guess with a new constant.
 *  Live entries are neither re-sent NOR cleared. See session-keeper.md. */
export function partitionLivePrompts<T extends { id: string }>(
  pending: readonly T[],
  liveIds: ReadonlySet<string>,
): { live: T[]; recoverable: T[] } {
  const live: T[] = [];
  const recoverable: T[] = [];
  for (const p of pending) (liveIds.has(p.id) ? live : recoverable).push(p);
  return { live, recoverable };
}
