// Should the structured view request an on-disk history backfill for a pane?
//
// This is the gate that decides whether a REMOUNTED AgentView re-reads the
// workspace's transcript from disk. It is pure so `node --test` can cover the
// state combinations that only occur after a pane eviction (App.tsx's
// MAX_MOUNTED_PANES LRU), which is exactly where the "some transcript
// disappeared" bug lived.
//
// THE BUG (v0.5.192 and earlier). The old gate was `if (requested || messages > 0)
// return` with `requested` a per-MOUNT ref. That is correct only while a pane
// stays mounted, and it silently produces a TRUNCATED transcript otherwise:
//
//   1. A workspace's pane is evicted (the user visits >12 others — with 72
//      workspaces on this machine that is routine). The component unmounts, so
//      both the `historyRequested` ref AND the measured-row height cache die.
//   2. The `agent:event` subscription in store.ts is GLOBAL and ungated, so the
//      session keeps folding events for the UNMOUNTED workspace. A background
//      turn appends, say, 3 new messages to a session whose 400 earlier
//      messages were never in the store (they only ever existed on disk).
//   3. The user reopens that workspace. AgentView mounts fresh, and the
//      gate reads `messages.length > 0` → 3 → "already have history, skip".
//      The pane renders those 3 orphan messages as the ENTIRE conversation.
//      Everything before them is gone from the view while remaining on disk.
//
// The store-emptiness heuristic conflates "this session has been backfilled"
// with "this session has any messages at all". Those differ precisely when
// events land while no pane is mounted. So the gate must key on whether THIS
// session was actually backfilled — tracked explicitly on the session
// (`historyBackfilled`), which survives unmount because it lives in the store —
// rather than inferring it from message count.
//
// Note the fix deliberately does NOT depend on the eviction cap: raising
// MAX_MOUNTED_PANES only narrows the window, and a session can also receive
// events before its pane is ever opened (peer delivery, `orchestra spawn`,
// queued-prompt wake — all of which start turns headlessly).

/** Inputs the gate needs. All plain data — no React, no store handle. */
export interface HistoryBackfillState {
  /** Did THIS mount already fire a request? (the per-mount ref) */
  requestedThisMount: boolean;
  /** Has this workspace's session been backfilled from disk at least once?
   *  Lives on the folded session in the store, so it survives pane eviction. */
  alreadyBackfilled: boolean;
  /** Folded message count currently in the store for this workspace. */
  messageCount: number;
  /** Was the session explicitly cleared (`/clear`)? Main returns [] for a
   *  cleared session, but short-circuiting here saves the round trip and
   *  documents the intent. */
  cleared: boolean;
}

/**
 * True when the pane should ask main for the on-disk transcript.
 *
 * Backfill is requested once per SESSION (not once per mount): a remount of a
 * partially-folded session must still pull the history it never had.
 */
export function shouldRequestHistory(s: HistoryBackfillState): boolean {
  if (s.requestedThisMount) return false; // in flight / done this mount
  if (s.cleared) return false; // `/clear` — nothing to restore
  if (s.alreadyBackfilled) return false; // this session already has its history
  // NOTE: message count is deliberately NOT consulted. A non-empty session that
  // has never been backfilled is the bug case — messages folded in while the
  // pane was unmounted, with the earlier transcript still only on disk.
  return true;
}

/**
 * Where to splice backfilled history relative to messages already in the store.
 *
 * The old code dropped the backfill entirely when live messages had appeared
 * ("skip rather than append stale history after fresh messages") — which is what
 * turned an evicted-then-reopened pane into a 3-message transcript. History is
 * always OLDER than anything folded live, so the correct move is to PREPEND it,
 * not to discard it.
 *
 * Returns the ids of history events to keep: those not already represented in
 * the store (a session that folded a few live messages must not show them
 * twice once the same lines are read back off disk).
 */
/** Rows that are emitted live AND persisted for the backfill, under different ids: start-failure `error` rows (#227) and the Plafond mémoire notice rows (#322). A history row of that kind the live fold already
 *  holds (same role, notice kind, `at` and text) is the SAME row — drop it, so one event never renders twice in the pane that saw it live AND reads it back off the store. */
type EchoRow = { role: string; at?: number; text?: string; noticeKind?: string };
const echoKey = (m: EchoRow): string => `${m.role}|${m.noticeKind ?? ''}|${m.at}|${m.text}`;
const isEchoable = (m: EchoRow): boolean => m.role === 'error' || (m.role === 'system' && !!m.noticeKind);

export function dropLiveEchoes<T extends EchoRow>(history: readonly T[], live: readonly EchoRow[]): T[] {
  const seen = new Set(live.filter(isEchoable).map(echoKey));
  return history.filter((m) => !(isEchoable(m) && seen.has(echoKey(m))));
}

type TurnRow = EchoRow & { id: string; rewindId?: string; sourceUuids?: string[]; messageId?: string; reasoning?: string };

/** Same assistant text block, live and on disk: same API message, and the live text is a piece of the disk text (all of it, its head while still streaming, or its tail when the window attached mid-block). */
const sameTextBlock = (h: TurnRow, l: TurnRow): boolean =>
  h.role === 'assistant' && l.role === 'assistant' && !!h.messageId && h.messageId === l.messageId && !!l.text?.trim() && !!h.text?.includes(l.text.trim());

/** Same reasoning block, live and on disk. Its live text can only be the disk text or its head. */
const sameReasoning = (h: TurnRow, l: TurnRow): boolean =>
  !!h.messageId && h.messageId === l.messageId && !!l.reasoning?.trim() && !!h.reasoning?.includes(l.reasoning.trim());

/** The first history row the live fold also holds: from there on, history is the live fold's own rows read back off disk (their ids differ by design). A user turn is known by `rewindId` (the transcript
 *  uuid); a turn nobody typed (Monitor event, background task end) has no user row, so its assistant text is known by `messageId`. Tool rows need no key: their id is the tool id on both sides. */
function sharedFrom(history: readonly TurnRow[], live: readonly TurnRow[]): { cut: number; liveRow?: TurnRow } {
  const liveTurns = new Set(live.filter((m) => m.role === 'user' && m.rewindId).map((m) => m.rewindId));
  const liveTexts = live.filter((m) => m.role === 'assistant' && m.messageId);
  for (let cut = 0; cut < history.length; cut++) {
    const h = history[cut];
    if (h.role === 'user' && h.rewindId && liveTurns.has(h.rewindId)) return { cut };
    const liveRow = liveTexts.find((l) => sameTextBlock(h, l));
    if (liveRow) return { cut, liveRow };
    if (h.reasoning && liveTexts.some((l) => sameReasoning(h, l))) return { cut };
  }
  return { cut: history.length };
}

/** A window that attached mid-block holds a text without its head; only the disk row has it. */
function withHead<L extends TurnRow>(liveRow: L, diskText: string): L {
  const piece = liveRow.text!.trim();
  if (diskText.trimStart().startsWith(piece)) return liveRow;
  return { ...liveRow, text: diskText.slice(0, diskText.lastIndexOf(piece)) + liveRow.text!.trimStart() };
}

/** The store's merge of a disk backfill into a session that already folded live messages: history is OLDER, so it is prepended; a row the live fold already holds — by id, as a turn or text it folded itself, or as an echo — is not repeated. */
export function mergeHistoryIntoLive<T extends TurnRow, L extends TurnRow>(history: readonly T[], live: readonly L[]): Array<T | L> {
  const liveIds = new Set(live.map((m) => m.id));
  const { cut, liveRow } = sharedFrom(history, live);
  const rows = liveRow ? live.map((m) => (m === liveRow ? withHead(m, history[cut].text!) : m)) : live;
  // #1213: an in-flight history row has no `rewindId`; it is the live row carrying one of its send uuids.
  const sent = new Set(live.flatMap((m) => (m.role === 'user' ? [m.rewindId, ...(m.sourceUuids ?? [])] : [])).filter(Boolean));
  return [...dropLiveEchoes(history.slice(0, cut).filter((m) => !liveIds.has(m.id) && !m.sourceUuids?.some((u) => sent.has(u))), live), ...rows];
}

export function dedupeHistoryAgainstLive(opts: {
  /** Stable ids of messages already folded into the store, in order. */
  liveIds: readonly string[];
  /** Stable ids the history backfill would produce, in order. */
  historyIds: readonly string[];
}): { prepend: string[]; overlap: number } {
  const live = new Set(opts.liveIds);
  const prepend = opts.historyIds.filter((id) => !live.has(id));
  return { prepend, overlap: opts.historyIds.length - prepend.length };
}
