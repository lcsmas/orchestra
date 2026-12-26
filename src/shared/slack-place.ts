// #1078 — WHERE an agent may write: its fil lié(s) and the places it listens to, and nowhere else. PURE: the place comes from the tables the host holds,
// never from the caller — `--to` only CHOOSES among them.

import { linkedThreadKeyOf, parseLinkedThreadKey } from './slack-core.ts';
import type { SlackListening } from './slack-listening.ts';

export interface SlackPlace {
  /** The fil lié key form (team:channel[:threadTs]) — what an agent post is recorded under. */
  key: string;
  channel: string;
  threadTs?: string;
}

const SLACK_TS = /^\d{1,12}\.\d{1,9}$/;

/** A Slack permalink → its channel, its message ts and (for a reply) the thread root; null for anything else. */
export function parseSlackLink(link: string): { channel: string; ts: string; threadTs?: string } | null {
  const m = /^<?https:\/\/[a-z0-9.-]+\.slack\.com\/archives\/([CDG][A-Z0-9]+)\/p(\d{1,12})(\d{6})(\?[^>|\s]*)?(?:\|[^>]*)?>?$/i.exec(link.trim());
  if (!m) return null;
  const root = new URLSearchParams((m[4] ?? '').slice(1).replace(/&amp;/g, '&')).get('thread_ts');
  if (root !== null && !SLACK_TS.test(root)) return null;
  return { channel: m[1], ts: `${m[2]}.${m[3]}`, ...(root ? { threadTs: root } : {}) };
}

/** A place as a permalink, for a refusal that must tell the agent what `--to` accepts. */
export function slackPlaceLink(p: { channel: string; threadTs?: string }): string {
  return `https://slack.com/archives/${p.channel}${p.threadTs ? `/p${p.threadTs.replace('.', '')}` : ''}`;
}

function linkedThreadPlaces(linkedThreadKeys: readonly string[]): SlackPlace[] {
  return linkedThreadKeys.flatMap((key) => {
    const w = parseLinkedThreadKey(key);
    return w ? [{ key, channel: w.channel, ...(w.threadTs ? { threadTs: w.threadTs } : {}) }] : [];
  });
}

/** May this place be written? A fil lié of the workspace, or a place one of its OPEN écoutes covers. A direct message is only ever the bot's own (a fil lié). */
export function slackPlaceAllowed(place: SlackPlace, linkedThreadKeys: readonly string[], ecoutes: readonly SlackListening[]): boolean {
  if (linkedThreadKeys.includes(place.key)) return true;
  if (place.channel.startsWith('D') || !place.threadTs) return false;
  return ecoutes.some((e) => e.channel === place.channel && place.key === linkedThreadKeyOf({ team: e.team, channel: e.channel, threadTs: place.threadTs }) && (!e.threadTs || e.threadTs === place.threadTs));
}

function listed(linkedThreadKeys: readonly string[], ecoutes: readonly SlackListening[]): string {
  const rows = [
    ...linkedThreadPlaces(linkedThreadKeys).map((p) => `${slackPlaceLink(p)} (your Slack thread)`),
    ...ecoutes.filter((e) => !e.channel.startsWith('D')).map((e) => (e.threadTs ? `${e.id} (listened thread)` : `${e.id}:<thread ts> (listened channel ${e.channel})`)),
  ];
  return rows.length ? `you may write in: ${rows.join(', ')}` : 'you listen nowhere and have no Slack thread';
}

export type SlackPlaceResult = { ok: true; place: SlackPlace } | { ok: false; error: string };

/**
 * The place a post goes to. No `to`: THE fil lié (exactly one). `to`: a Slack message link, an écoute id (a listened thread), or
 * `<écoute id>:<thread ts>` (a listened channel). Every answer is then checked against the two tables.
 */
export function resolveSlackPlace(to: string | undefined, linkedThreadKeys: readonly string[], ecoutes: readonly SlackListening[]): SlackPlaceResult {
  const refuse = (why: string): SlackPlaceResult => ({ ok: false, error: `${why} — ${listed(linkedThreadKeys, ecoutes)}` });
  const own = linkedThreadPlaces(linkedThreadKeys);
  const target = to?.trim();
  if (!target) {
    if (own.length === 1) return { ok: true, place: own[0] };
    return refuse(own.length ? 'several Slack threads are linked to this workspace: say which with --to' : 'this workspace is not linked to a Slack thread: say where with --to');
  }
  const link = parseSlackLink(target);
  if (link) {
    const root = link.threadTs ?? link.ts;
    const mine = own.find((p) => p.channel === link.channel && (!p.threadTs || p.threadTs === root));
    if (mine) return { ok: true, place: mine };
    const e = ecoutes.find((x) => x.channel === link.channel && (!x.threadTs || x.threadTs === root));
    const place = e ? { key: linkedThreadKeyOf({ team: e.team, channel: e.channel, threadTs: root }), channel: e.channel, threadTs: root } : undefined;
    return place && slackPlaceAllowed(place, linkedThreadKeys, ecoutes) ? { ok: true, place } : refuse('that is not a place you may write in');
  }
  // `https://slack.com/archives/<channel>…` — the form a refusal prints for a fil lié.
  const printed = own.find((p) => slackPlaceLink(p) === target);
  if (printed) return { ok: true, place: printed };
  const [id, ts] = target.split(':');
  const e = ecoutes.find((x) => x.id === id);
  if (!e) return refuse('that is not a place you may write in (a closed écoute is not one)');
  const root = e.threadTs ?? ts;
  if (!root || !SLACK_TS.test(root) || (ts !== undefined && ts !== root)) return refuse(`écoute ${e.id} listens to a whole channel: name the thread, ${e.id}:<thread ts>, or pass a message link`);
  const place = { key: linkedThreadKeyOf({ team: e.team, channel: e.channel, threadTs: root }), channel: e.channel, threadTs: root };
  return slackPlaceAllowed(place, linkedThreadKeys, ecoutes) ? { ok: true, place } : refuse('that is not a place you may write in');
}
