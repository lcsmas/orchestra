// Bot slack — the PURE decision core (#813, spec #812, ADR 0015). Electron-free, I/O-free: the Slack process, main's routes and
// `node --test` all import it. Three jobs: normalise a Socket Mode `events_api` payload, decide what an event means (the OWNER
// CHECK is here and only here — sessions run in bypassPermissions, so this is the one guard on what runs), format the one reply.

/** What the Slack process reads out of an `events_api` payload — only the fields a decision needs. */
export interface SlackEvent {
  /** `app_mention` (a channel, or a group DM message that mentions the bot), or `message`: a DM (`dm`) or a plain message inside a thread (neither a mention nor a demande). */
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
  /** #1080: the channel of the owner's direct conversation with the bot (bot token `conversations.list`, types=im — never `authorizations`,
   *  which a colleague's conversation carries too). Unknown ⇒ every direct message is ignored: fail closed. */
  botDmChannel?: string;
  /** The bot's own user id: ITS mention is the address, not part of the request. Unknown ⇒ every mention stays. */
  botUserId?: string;
}

export type SlackDecision =
  | { kind: 'start'; key: string; channel: string; threadTs?: string; ts: string; prompt: string; repoPath: string }
  | { kind: 'send'; key: string; channel: string; threadTs?: string; ts: string; prompt: string }
  /** An owner's non-mention message in a bound fil lié (or a DM): main offers it to a pending question first (`/slack/answer`); when nothing took it,
   *  `fallbackSend` says whether it is then an ordinary demande (a DM) or just context (a plain thread message). */
  | { kind: 'answer'; key: string; channel: string; threadTs?: string; ts: string; text: string; fallbackSend: boolean }
  | { kind: 'ignore'; reason: string };

/** The fil lié key: team + channel + thread ts. A direct message with the bot is keyed by thread like a channel (#1080). */
export function linkedThreadKeyOf(p: { team: string; channel: string; threadTs?: string }): string {
  return p.threadTs ? `${p.team}:${p.channel}:${p.threadTs}` : `${p.team}:${p.channel}`;
}

/** Inverse of {@link linkedThreadKeyOf} — Slack ids and timestamps contain no ':'. */
export function parseLinkedThreadKey(key: string): { team: string; channel: string; threadTs?: string } | null {
  const parts = key.split(':');
  if (parts.length < 2 || parts.length > 3 || parts.some((p) => !p || !/^[A-Za-z0-9._-]+$/.test(p))) return null;
  return { team: parts[0], channel: parts[1], ...(parts[2] ? { threadTs: parts[2] } : {}) };
}

/** A user mention as Slack writes it: `<@U123>` or `<@U123|name>`. */
export const SLACK_MENTION = /<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g;

/** Removes the BOT's own mention (its address), nothing else: whom else the owner names is part of the request. */
export function removeBotMention(text: string, botUserId: string | undefined): string {
  return botUserId ? text.replace(SLACK_MENTION, (all, id: string) => (id === botUserId ? '' : all)) : text;
}

/** {@link removeBotMention}, with the spaces it leaves tidied: the request's own text. */
export function stripMentions(text: string, botUserId: string | undefined): string {
  return removeBotMention(text, botUserId).replace(/[ \t]+/g, ' ').replace(/^ +| +$/gm, '').trim();
}

/** A display name is a colleague's own text, shown inside the owner's request: letters, digits, spaces and `.'’_-` only, ≤ 40. */
export function mentionName(raw: string | undefined): string | undefined {
  return (raw ?? '').replace(/[^\p{L}\p{M}\p{N}.'’_-]+/gu, ' ').trim().slice(0, 40).trim() || undefined;
}

/** A person as {@link renderMentions} writes one. Readers of the owner's words skip it: a name is a colleague's text, never his. */
export const NAMED_PERSON = /@[\p{L}\p{M}\p{N}.'’_ -]{1,40} \([UW][A-Z0-9]{4,}\)|@[UW][A-Z0-9]{4,}/gu;

/** `<@U1>` → `@Name (U1)`; a person with no name known keeps the id (`@U1`), never dropped. */
export function renderMentions(text: string, names: ReadonlyMap<string, string>): string {
  return text.replace(SLACK_MENTION, (_, id: string, label: string | undefined) => {
    const name = mentionName(names.get(id) ?? label);
    return name ? `@${name} (${id})` : `@${id}`;
  });
}

const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;

/** A Socket Mode `events_api` payload → the event, or null for everything the bot never acts on (other event types, bot / edited /
 *  deleted messages, a channel `message` — the mention arrives as `app_mention`, so acting on both would run the demande twice). */
/** A `message` of a group DM (`channel_type: 'mpim'`): reading it needs the bot's own user id (`slackEventFrom`'s second argument). */
export function isGroupDmPayload(payload: unknown): boolean {
  const e = (payload as { event?: { type?: unknown; channel_type?: unknown } } | null)?.event;
  return e?.type === 'message' && e.channel_type === 'mpim';
}

export function slackEventFrom(payload: unknown, botUserId?: string): SlackEvent | null {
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
    // #1080: a DM with a file, or « also send as direct message », is still the owner's reply.
    const sentToDm = str(e.channel_type) === 'im' && (e.subtype === 'file_share' || e.subtype === 'thread_broadcast');
    if ((e.subtype !== undefined && !sentToDm) || e.bot_id !== undefined) return null; // edits, deletions, bot posts (including our own)
    if (str(e.channel_type) === 'im') return { type, team, channel, user, ts, ...(threadTs ? { threadTs } : {}), text, dm: true };
    // A group DM: Slack documents no `app_mention` there, so a `message.mpim` that mentions THE BOT is the mention (if both arrive, the
    // process's seen-set runs it once). Without the bot's id nothing is a mention: fail closed.
    const mentionsBot = !!botUserId && new RegExp(`<@${botUserId}(?:\\|[^>]*)?>`).test(text);
    if (str(e.channel_type) === 'mpim' && mentionsBot) return { type: 'app_mention', team, channel, user, ts, ...(threadTs ? { threadTs } : {}), text, dm: false };
    // A plain message INSIDE a thread (message.channels / message.groups / message.mpim). A top-level channel message is never ours, and one
    // that mentions the bot is dropped: it also arrives as `app_mention`, and acting on both would run the demande twice.
    if (!threadTs || mentionsBot) return null;
    // Someone else's mention: the bot's id must be known (it could be the bot's), and a message OPENING on one talks to that person.
    if (/<@[A-Z0-9]+/.test(text) && (!botUserId || /^\s*<@/.test(text))) return null;
    return { type, team, channel, user, ts, threadTs, text, dm: false, plain: true };
  }
  return null;
}

/** The fil lié key an event belongs to: its thread, else its own ts — a message at the top (channel or DM) is its thread's root. */
export function eventKey(event: SlackEvent): string {
  return linkedThreadKeyOf({ team: event.team, channel: event.channel, threadTs: event.threadTs ?? event.ts });
}

/** What a Slack event means. The owner check comes FIRST and nothing below it can start, send or answer for another author. */
export function decideSlackEvent(event: SlackEvent, settings: SlackCoreSettings): SlackDecision {
  const ownerUserId = settings.slackUserId;
  if (!ownerUserId) return { kind: 'ignore', reason: 'not-configured' };
  // Nothing runs for anyone else, and nothing is sent to them (#1078): 👀 means an écoute took the message, nothing means nobody did.
  if (event.user !== ownerUserId) return { kind: 'ignore', reason: 'not-owner' };
  // #1080: the owner also writes to colleagues: only the conversation with the bot, positively identified, is a demande.
  if (event.dm && (!settings.botDmChannel || event.channel !== settings.botDmChannel)) return { kind: 'ignore', reason: 'not-bot-dm' };
  const prompt = stripMentions(event.text, settings.botUserId);
  if (!prompt) return { kind: 'ignore', reason: 'empty' };
  // A message at the top of a channel or of the bot's DM opens its own thread: that message IS the thread root.
  const threadTs = event.threadTs ?? event.ts;
  const key = eventKey(event);
  const where = { key, channel: event.channel, threadTs, ts: event.ts };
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
  /** Plain words of Orchestra's own under the answer (the skills used); never clipped. */
  note?: string;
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

/** The label of the workspace link in a bot post. */
export const SLACK_OPEN_LABEL = 'Ouvrir dans Orchestra';

/** {@link mobileLink} as a Slack mrkdwn link `<url|Ouvrir dans Orchestra>` (url escaped, `|` encoded); null when there is no https base. */
export function mobileSlackLink(mobileBase: string | null | undefined, workspaceId: string): string | null {
  const url = mobileLink(mobileBase, workspaceId);
  return url ? `<${escapeSlackText(url).replace(/\|/g, '%7C')}|${SLACK_OPEN_LABEL}>` : null;
}

// ---------- CommonMark → Slack mrkdwn ----------
// The agent writes CommonMark; Slack's mrkdwn is a different dialect (`*bold*`, `<url|text>`, no headings / tables). SAFETY: every character
// of the agent's text goes through `escapeSlackText`; the ONLY raw `<…>` in the output are the links built here (http / https / mailto, url re-encoded)
// and the allow-listed `SLACK_REF` tokens (user mention, channel ref, `<https://…|text>`) — so an agent text can never produce `<!channel>` / `<!here>` /
// `<!subteam^…>` or a link Slack resolves to anything else.

interface InlineCtx {
  /** The style is already on (an enclosing span / heading): a nested span of the same style adds no marker. */
  bold: boolean;
  italic: boolean;
  strike: boolean;
  /** No markers at all: link labels, table cells. */
  plain: boolean;
  /** Escapes a literal chunk: `escapeSlackText`, or the identity when the caller escapes the whole result. */
  esc: (s: string) => string;
}

/** The only `<…>` an agent's text may keep: `<@U…>` / `<@W…>` (user), `<#C…>` (channel, optional `|name`), `<https://…|text>`. NOT `<!…>` (broadcast, subteam, date). */
const SLACK_REF = /^<(?:((?:@[UW][A-Z0-9]+|#C[A-Z0-9]+))(?:\|([^<>|\s&]{1,80}))?|(https?:\/\/[^\s<>|]+)\|([^<>|\n]{1,200}))>/;

const INLINE: InlineCtx = { bold: false, italic: false, strike: false, plain: false, esc: escapeSlackText };
const isAlnum = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}]/u.test(c);
const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);

/** The index of the closing backtick run of exactly `n` backticks at or after `from`, or -1. */
function closeBackticks(s: string, from: number, n: number): number {
  for (let j = from; j < s.length; ) {
    if (s[j] !== '`') { j++; continue; }
    let m = 1;
    while (s[j + m] === '`') m++;
    if (m === n) return j;
    j += m;
  }
  return -1;
}

/** `[label](dest "title")` starting at `s[start] === '['`; null when it is not a complete inline link. */
function parseLink(s: string, start: number): { label: string; url: string; end: number } | null {
  let depth = 0;
  let j = start;
  for (; j < s.length; j++) {
    const ch = s[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '`') {
      let n = 1;
      while (s[j + n] === '`') n++;
      const c = closeBackticks(s, j + n, n);
      j = c >= 0 ? c + n - 1 : j + n - 1;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']' && --depth === 0) break;
  }
  if (j >= s.length || s[j + 1] !== '(') return null;
  let k = j + 2;
  while (s[k] === ' ' || s[k] === '\t') k++;
  let url: string;
  if (s[k] === '<') {
    const e = s.indexOf('>', k);
    if (e < 0) return null;
    url = s.slice(k + 1, e);
    k = e + 1;
  } else {
    const b = k;
    let d = 0;
    for (; k < s.length; k++) {
      const ch = s[k];
      if (ch === '\\') { k++; continue; }
      if (/\s/.test(ch)) break;
      if (ch === '(') d++;
      else if (ch === ')') { if (d === 0) break; d--; }
    }
    url = s.slice(b, k);
  }
  while (isSpace(s[k]) && k < s.length) k++;
  const t = s[k];
  if (t === '"' || t === "'" || t === '(') {
    const e = s.indexOf(t === '(' ? ')' : t, k + 1);
    if (e < 0) return null;
    k = e + 1;
    while (isSpace(s[k]) && k < s.length) k++;
  }
  if (s[k] !== ')') return null;
  return { label: s.slice(start + 1, j), url, end: k + 1 };
}

/** The destination as a Slack-safe link target, or null when its scheme is not http / https / mailto. */
function slackLinkUrl(url: string): string | null {
  const u = url.trim();
  if (!/^(?:https?:\/\/[^\s]|mailto:[^\s])/i.test(u)) return null;
  return u.replace(/[\s<>|\u0000-\u001f\u007f]/g, (ch) => encodeURIComponent(ch)); // `<` `>` `|` and blanks would end the Slack link early
}

/** The closer of an emphasis span opened by a run of `n` × `c` that ends at `from`: a run of exactly `n`, not after a blank, not before a letter. */
function closeEmphasis(s: string, from: number, c: string, n: number): number {
  for (let k = from; k < s.length; ) {
    const ch = s[k];
    if (ch === '\\') { k += 2; continue; }
    if (ch === '`') {
      let m = 1;
      while (s[k + m] === '`') m++;
      const e = closeBackticks(s, k + m, m);
      k = e >= 0 ? e + m : k + m;
      continue;
    }
    if (ch !== c) { k++; continue; }
    let m = 1;
    while (s[k + m] === c) m++;
    if (m === n && k > from && !isSpace(s[k - 1]) && !isAlnum(s[k + n])) return k;
    k += m;
  }
  return -1;
}

/** One line of inline CommonMark → mrkdwn. A span that does not close, or an intra-word `_` / `*`, stays literal text. */
function inlineToMrkdwn(s: string, ctx: InlineCtx): string {
  const text = (t: string): string => ctx.esc(t);
  let out = '';
  let lit = '';
  const flush = (): void => { if (lit) { out += text(lit); lit = ''; } };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length && /[!-/:-@[-`{-~]/.test(s[i + 1])) { lit += s[i + 1]; i += 2; continue; } // `\*` → `*`: a backslash is never shown
    if (c === '`') {
      let n = 1;
      while (s[i + n] === '`') n++;
      const close = closeBackticks(s, i + n, n);
      const code = close < 0 ? '' : s.slice(i + n, close).replace(/`/g, 'ˋ');
      if (close < 0 || !code.trim()) { lit += s.slice(i, i + n); i += n; continue; }
      flush();
      out += ctx.plain ? text(code) : `\`${text(code)}\``; // verbatim: nothing inside is converted
      i = close + n;
      continue;
    }
    if (c === '[' || (c === '!' && s[i + 1] === '[')) {
      const link = parseLink(s, c === '!' ? i + 1 : i);
      if (link) {
        flush();
        const label = inlineToMrkdwn(link.label, { ...ctx, plain: true, esc: (t) => t }).trim();
        const url = ctx.plain ? null : slackLinkUrl(link.url);
        if (url) out += !label || label === link.url.trim() ? `<${escapeSlackText(url)}>` : `<${escapeSlackText(url)}|${text(label)}>`;
        else out += text(label && label !== link.url ? `${label} (${link.url})` : link.url); // not http(s) / mailto, or a plain context: « t (u) », never a link
        i = link.end;
        continue;
      }
    }
    if (c === '<' && !ctx.plain) {
      const ref = SLACK_REF.exec(s.slice(i)); // a user mention / channel ref / `<https://…|text>` the agent wrote: Slack renders it; broadcasts (`<!channel>`) never match
      if (ref) {
        flush();
        out += ref[1] ? `<${ref[1]}${ref[2] ? `|${text(ref[2])}` : ''}>` : `<${escapeSlackText(slackLinkUrl(ref[3]) ?? '')}|${text(ref[4])}>`;
        i += ref[0].length;
        continue;
      }
    }
    if (c === '<') {
      const auto = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(s.slice(i)); // `<https://x>` autolink: the bare URL, Slack links it itself
      if (auto) { lit += auto[1]; i += auto[0].length; continue; }
    }
    if ((c === 'h' || c === 'H') && !isAlnum(s[i - 1])) {
      const m = /^https?:\/\/[^\s<>]+/i.exec(s.slice(i)); // a raw URL stays plain — and its `_` / `*` are not emphasis
      if (m) {
        let u = m[0];
        while (/[*_~`.,;:!?'"\]]$/.test(u) || (u.endsWith(')') && u.split(')').length > u.split('(').length)) u = u.slice(0, -1);
        lit += u;
        i += u.length;
        continue;
      }
    }
    if (c === '*' || c === '_' || c === '~') {
      let n = 1;
      while (s[i + n] === c) n++;
      const ok = (c === '~' ? n === 2 : n <= 3) && !isAlnum(s[i - 1]) && !isSpace(s[i + n]);
      const close = ok ? closeEmphasis(s, i + n, c, n) : -1;
      if (close >= 0) {
        flush();
        const bold = c !== '~' && n >= 2;
        const italic = c !== '~' && n !== 2;
        const strike = c === '~';
        const inner = inlineToMrkdwn(s.slice(i + n, close), { ...ctx, bold: ctx.bold || bold, italic: ctx.italic || italic, strike: ctx.strike || strike });
        const marks = ctx.plain ? [] : [...(bold && !ctx.bold ? ['*'] : []), ...(italic && !ctx.italic ? ['_'] : []), ...(strike && !ctx.strike ? ['~'] : [])];
        out += marks.join('') + inner + marks.reverse().join('');
        i = close + n;
        continue;
      }
      lit += s.slice(i, i + n);
      i += n;
      continue;
    }
    lit += c;
    i++;
  }
  flush();
  return out;
}

/** Lines → a Slack code block; a stray ``` inside would end it early. */
function codeBlock(lines: string[]): string[] {
  return ['```', ...lines.map((l) => escapeSlackText(l).replace(/```/g, '`​``')), '```'];
}

const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const tableCells = (line: string): string[] => line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

/** A GFM table → an aligned monospace block (Slack has no tables). */
function tableBlock(rows: string[][]): string[] {
  const text = rows.map((r) => r.map((c) => inlineToMrkdwn(c, { ...INLINE, plain: true, esc: (t) => t })));
  const cols = Math.max(...text.map((r) => r.length));
  const width = Array.from({ length: cols }, (_, k) => Math.max(...text.map((r) => [...(r[k] ?? '')].length)));
  const line = (r: string[]): string => width.map((w, k) => (r[k] ?? '') + ' '.repeat(w - [...(r[k] ?? '')].length)).join(' | ').trimEnd();
  return codeBlock([line(text[0]), width.map((w) => '-'.repeat(w)).join('-+-'), ...text.slice(1).map(line)]);
}

/** One non-fence, non-table line: heading, rule, bullet, quote, or plain text with inline conversion. */
function blockLine(line: string): string {
  const heading = /^ {0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
  if (heading) return `*${inlineToMrkdwn(heading[1], { ...INLINE, bold: true })}*`;
  if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) return '———';
  const bullet = /^(\s*)[-*+][ \t]+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}• ${inlineToMrkdwn(bullet[2], INLINE)}`;
  const quote = /^ {0,3}(?:>[ \t]?)+(.*)$/.exec(line);
  if (quote) return `> ${blockLine(quote[1])}`; // the one raw `>`: the marker we build, never the agent's
  return inlineToMrkdwn(line, INLINE);
}

/** The agent's CommonMark as Slack mrkdwn (see the safety note above). Pure; never throws. */
export function slackMrkdwnFrom(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      const closer = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      const body: string[] = [];
      for (i++; i < lines.length && !closer.test(lines[i]); i++) body.push(lines[i]);
      i++; // the closing line; an unclosed fence runs to the end of the text
      out.push(...codeBlock(body));
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('|') && TABLE_SEP.test(lines[i + 1])) {
      const rows = [tableCells(line)];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) rows.push(tableCells(lines[i]));
      out.push(...tableBlock(rows));
      continue;
    }
    out.push(blockLine(line));
    i++;
  }
  return out.join('\n');
}

/** Cut already-converted mrkdwn near {@link SLACK_REPLY_CLIP}, never inside a `<url|text>` link or an entity, and CLOSE a code fence / code span the cut leaves open. */
function clipMrkdwn(m: string): string {
  let cut = m.slice(0, SLACK_REPLY_CLIP);
  // Cut on a whitespace boundary when one is close, never inside a surrogate pair.
  const lastSpace = cut.search(/\s\S*$/);
  if (lastSpace > SLACK_REPLY_CLIP - 200) cut = cut.slice(0, lastSpace);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  // Every `<` left in converted text opens a link we built (an agent's `<` is `&lt;`): an open one goes, and so does a half entity.
  if (cut.lastIndexOf('<') > cut.lastIndexOf('>')) cut = cut.slice(0, cut.lastIndexOf('<'));
  cut = cut.replace(/&[a-z]{0,3}$/, '').replace(/\n`{1,2}$/, '').trimEnd();
  if ((cut.match(/^```$/gm) ?? []).length % 2) return `${cut}\n\`\`\`\n… _${SLACK_CLIP_NOTE}_`;
  const tail = cut.slice(cut.lastIndexOf('\n') + 1);
  return `${cut}${(tail.match(/`/g) ?? []).length % 2 ? '`' : ''}… _${SLACK_CLIP_NOTE}_`;
}

/** The agent's text as the thread shows it: CommonMark → mrkdwn, clipped near {@link SLACK_REPLY_CLIP}. Shared by the turn reply and `orchestra slack reply` (#850). */
function replyBody(raw: string): string {
  const m = slackMrkdwnFrom(raw);
  return m.length <= SLACK_REPLY_CLIP ? m : clipMrkdwn(m);
}

/** The ONE reply of a turn end: the result (CommonMark → mrkdwn, clipped near {@link SLACK_REPLY_CLIP}), the duration, the link; plus the reaction that
 *  replaces 👀. */
export function formatSlackReply(input: SlackReplyInput): SlackReply {
  const raw = (input.text ?? '').trim();
  const body = raw ? replyBody(raw) : input.outcome === 'ok' ? '(aucun texte)' : '(le tour a échoué)';
  const link = mobileSlackLink(input.mobileBase, input.workspaceId);
  const meta = [`${input.outcome === 'ok' ? '✅' : '❌ échec'} · ${formatDuration(input.durationMs)}`, ...(link ? [link] : [])].join(' · ');
  const note = input.note ? `\n\n${escapeSlackText(input.note)}` : '';
  return { text: `${body}${note}\n\n${meta}`, reaction: input.outcome === 'ok' ? 'white_check_mark' : 'x' };
}

/** #850: a message the fil lié agent posts itself (`orchestra slack reply`) — the same conversion + clip as a turn reply, then the workspace link; no duration, no reaction. */
export function formatSlackFollowUp(input: { text: string; workspaceId: string; mobileBase: string | null | undefined }): string {
  const link = mobileSlackLink(input.mobileBase, input.workspaceId);
  return `${replyBody(input.text.trim())}${link ? `\n\n${link}` : ''}`;
}
