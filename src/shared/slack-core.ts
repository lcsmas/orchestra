// Bot slack — the PURE decision core (#813, spec #812, ADR 0015). Electron-free, I/O-free: the Slack process, main's routes and
// `node --test` all import it. Three jobs: normalise a Socket Mode `events_api` payload, decide what an event means (the OWNER
// CHECK is here and only here — sessions run in bypassPermissions, so this is the one guard on what runs), format the one reply.

/** What the Slack process reads out of an `events_api` payload — only the fields a decision needs. */
export interface SlackEvent {
  /** `app_mention` (a channel), or `message`: a DM (`dm`) or a plain message inside a thread (neither a mention nor a demande). */
  type: 'app_mention' | 'message';
  /** Slack team id (`team_id` of the payload). */
  team: string;
  channel: string;
  /** The author's Slack user id. */
  user: string;
  /** This message's own timestamp — the message the 👀 goes on. */
  ts: string;
  /** The thread root when the message is in a thread. */
  threadTs?: string;
  text: string;
  /** `true` for a direct message (`channel_type: 'im'`). */
  dm: boolean;
  /** A plain thread message that carries no mention of the bot; absent / false for `app_mention` and DMs. */
  plain?: boolean;
  /** Set by the caller that holds the fil lié table: this thread is already linked to a workspace ⇒ `send`, not `start`. */
  linked?: boolean;
}

export interface SlackCoreSettings {
  /** The owner's Slack user id; empty = the feature is not configured ⇒ fail closed. */
  slackUserId: string;
  /** Path of the registered repo a fresh demande starts in. */
  defaultRepo: string;
}

export type SlackDecision =
  | { kind: 'start'; key: string; channel: string; threadTs?: string; ts: string; prompt: string; repoPath: string }
  | { kind: 'send'; key: string; channel: string; threadTs?: string; ts: string; prompt: string }
  /** An owner's non-mention message in a bound fil lié (or a DM): main offers it to a pending question first (`/slack/answer`); when nothing took it,
   *  `fallbackSend` says whether it is then an ordinary demande (a DM) or just context (a plain thread message). */
  | { kind: 'answer'; key: string; channel: string; threadTs?: string; ts: string; text: string; fallbackSend: boolean }
  | { kind: 'ephemeral-note'; channel: string; user: string; threadTs?: string; note: string }
  | { kind: 'ignore'; reason: string };

/** The fil lié key: team + channel + thread ts; a direct message is one conversation, so channel only (no thread). */
export function filLieKeyOf(p: { team: string; channel: string; threadTs?: string }): string {
  return p.threadTs ? `${p.team}:${p.channel}:${p.threadTs}` : `${p.team}:${p.channel}`;
}

/** Inverse of {@link filLieKeyOf} — Slack ids and timestamps contain no ':'. */
export function parseFilLieKey(key: string): { team: string; channel: string; threadTs?: string } | null {
  const parts = key.split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !p || !/^[A-Za-z0-9._-]+$/.test(p))) return null;
  return { team: parts[0], channel: parts[1], ...(parts[2] ? { threadTs: parts[2] } : {}) };
}

/** The mention tokens (`<@U123>`, `<@U123|name>`) are the bot's address, not part of the request. */
export function stripMentions(text: string): string {
  return text.replace(/<@[A-Z0-9]+(?:\|[^>]*)?>/g, ' ').replace(/[ \t]+/g, ' ').replace(/^ +| +$/gm, '').trim();
}

const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;

/** A Socket Mode `events_api` payload → the event, or null for everything the bot never acts on (other event types, bot / edited /
 *  deleted messages, a channel `message` — the mention arrives as `app_mention`, so acting on both would run the demande twice). */
export function slackEventFrom(payload: unknown): SlackEvent | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as { team_id?: unknown; event?: unknown };
  const e = p.event as Record<string, unknown> | undefined;
  if (!e || typeof e !== 'object') return null;
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const type = str(e.type);
  const team = str(p.team_id) ?? str(e.team);
  const channel = str(e.channel);
  const user = str(e.user);
  const ts = str(e.ts);
  const text = str(e.text);
  if (!team || !channel || !user || !ts || text === undefined) return null;
  if (!SLACK_ID.test(team) || !SLACK_ID.test(channel) || !SLACK_ID.test(user) || !SLACK_TS.test(ts)) return null;
  const threadTs = str(e.thread_ts);
  if (threadTs !== undefined && !SLACK_TS.test(threadTs)) return null;
  if (type === 'app_mention') return { type, team, channel, user, ts, ...(threadTs ? { threadTs } : {}), text, dm: false };
  if (type === 'message') {
    if (e.subtype !== undefined || e.bot_id !== undefined) return null; // edits, deletions, bot posts (including our own)
    if (str(e.channel_type) === 'im') return { type, team, channel, user, ts, ...(threadTs ? { threadTs } : {}), text, dm: true };
    // A plain message INSIDE a thread (message.channels / message.groups). One that carries a mention is dropped: it also arrives as `app_mention`,
    // and acting on both would run the demande twice. A top-level channel message is never ours.
    if (threadTs && !/<@[A-Z0-9]+/.test(text)) return { type, team, channel, user, ts, threadTs, text, dm: false, plain: true };
  }
  return null;
}

/** What a Slack event means. The owner check comes FIRST and nothing below it can start, send or answer for another author. */
export const NOT_OWNER_NOTE = "Ce bot n'agit que pour son propriétaire : votre message n'a rien lancé.";

/** The fil lié key an event belongs to (a DM: its channel; a mention at the top of a channel: its own ts is the thread root). */
export function eventKey(event: SlackEvent): string {
  const threadTs = event.dm ? undefined : (event.threadTs ?? event.ts);
  return filLieKeyOf({ team: event.team, channel: event.channel, threadTs });
}

export function decideSlackEvent(event: SlackEvent, settings: SlackCoreSettings): SlackDecision {
  const ownerUserId = settings.slackUserId;
  if (!ownerUserId) return { kind: 'ignore', reason: 'not-configured' };
  if (event.user !== ownerUserId) {
    // Nothing runs for anyone else. A mention or a DM earns a private note (posted by the ticket that owns it); a plain message is just ignored.
    if (!event.plain) return { kind: 'ephemeral-note', channel: event.channel, user: event.user, ...(event.threadTs && !event.dm ? { threadTs: event.threadTs } : {}), note: NOT_OWNER_NOTE };
    return { kind: 'ignore', reason: 'not-owner' };
  }
  const prompt = stripMentions(event.text);
  if (!prompt) return { kind: 'ignore', reason: 'empty' };
  // A mention at the top of a channel opens its own thread: that message IS the thread root. A DM has no thread key at all.
  const threadTs = event.dm ? undefined : (event.threadTs ?? event.ts);
  const key = eventKey(event);
  const where = { key, channel: event.channel, ...(threadTs ? { threadTs } : {}), ts: event.ts };
  if (event.plain) return event.linked ? { kind: 'answer', ...where, text: prompt, fallbackSend: false } : { kind: 'ignore', reason: 'not-linked' };
  if (event.linked && event.dm) return { kind: 'answer', ...where, text: prompt, fallbackSend: true };
  if (event.linked) return { kind: 'send', ...where, prompt };
  // #816: `repoPath` is only the Settings default ('' = unset); the repo step (slack-repo.ts) picks the real one, or refuses with a reply.
  return { kind: 'start', ...where, prompt, repoPath: settings.defaultRepo };
}

// ---------- the reply ----------

/** A result is clipped near this many characters; the rest is read in Orchestra. */
export const SLACK_REPLY_CLIP = 3000;
export const SLACK_CLIP_NOTE = 'suite dans Orchestra';

export interface SlackReplyInput {
  text: string | null | undefined;
  outcome: 'ok' | 'failed';
  durationMs: number | null | undefined;
  workspaceId: string;
  /** The Accès mobile base URL (`https://<tailnet host>:<port>`), no token. Empty ⇒ no link (the feature is not paired). */
  mobileBase: string | null | undefined;
}

export interface SlackReply {
  text: string;
  reaction: 'white_check_mark' | 'x';
}

/** « 1 h 02 », « 2 min 05 s », « 12 s », « < 1 s ». */
export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 1) return '< 1 s';
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
}

/** Slack mrkdwn treats `&`, `<`, `>` as control characters: an agent's text must never become a mention (`<!channel>`) or a link. */
export function escapeSlackText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The Accès mobile link to one workspace: the PWA opens the conversation on `#w=<id>`. */
export function mobileLink(mobileBase: string | null | undefined, workspaceId: string): string | null {
  const base = (mobileBase ?? '').trim().replace(/\/+$/, '');
  if (!base || !/^https:\/\//.test(base)) return null;
  return `${base}/#w=${workspaceId}`;
}

/** The ONE reply of a turn end: the result (clipped near {@link SLACK_REPLY_CLIP}), the duration, the link; plus the reaction that
 *  replaces 👀. */
export function formatSlackReply(input: SlackReplyInput): SlackReply {
  const raw = (input.text ?? '').trim();
  let body: string;
  if (!raw) body = input.outcome === 'ok' ? '(aucun texte)' : '(le tour a échoué)';
  else if (raw.length <= SLACK_REPLY_CLIP) body = escapeSlackText(raw);
  else {
    // Cut on a whitespace boundary when one is close, never inside a surrogate pair.
    let cut = raw.slice(0, SLACK_REPLY_CLIP);
    const lastSpace = cut.search(/\s\S*$/);
    if (lastSpace > SLACK_REPLY_CLIP - 200) cut = cut.slice(0, lastSpace);
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    body = `${escapeSlackText(cut.trimEnd())}… _${SLACK_CLIP_NOTE}_`;
  }
  const link = mobileLink(input.mobileBase, input.workspaceId);
  const meta = [`${input.outcome === 'ok' ? '✅' : '❌ échec'} · ${formatDuration(input.durationMs)}`, ...(link ? [link] : [])].join(' · ');
  return { text: `${body}\n\n${meta}`, reaction: input.outcome === 'ok' ? 'white_check_mark' : 'x' };
}
