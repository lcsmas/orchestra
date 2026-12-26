// The écoute Slack as the human sees it (#1079, prototype verdict D): what the host pushes to every view and how each one words it. Pure.

import { SLACK_PRIVATE_PLACE, type SlackListening } from './slack-listening.ts';

export interface SlackListeningView extends SlackListening {
  /** `#name` of the channel; the channel id while Slack has not named it. */
  channelName: string;
}

export interface SlackListeningSnapshot {
  /** Grows with every change, across host restarts: an older pull never overwrites a newer push. */
  rev: number;
  /** Nothing is being heard (Slack off or disconnected): the views turn red. */
  down: boolean;
  /** #1082: the écoutes hear channels only — the owner's direct messages are not covered. */
  noDirectMessages?: true;
  ecoutes: SlackListeningView[];
}

export const NO_DIRECT_MESSAGES_TEXT = 'Messages privés non couverts';

/** What follows the place when the awaited people's direct messages to the owner wake the agent too (#1082). */
export const alsoPrivateText = (noDirect: boolean): string => (noDirect ? '' : ' et dans tes messages privés');

/** An answer that is no snapshot (a host or a test stub that does not serve écoutes) is ignored. */
export const newerSlackListenings = (cur: SlackListeningSnapshot | null, next: SlackListeningSnapshot | null): SlackListeningSnapshot | null => (!Array.isArray(next?.ecoutes) || (cur && cur.rev > next.rev) ? cur : next);

/** « Alice », « Alice et Bob », « Alice, Bob et Chloé ». */
export function whoText(e: Pick<SlackListening, 'awaited'>): string {
  const names = e.awaited.map((a) => a.name);
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} et ${names[names.length - 1]}`;
}

/** « un fil de #produit » for a thread écoute, « #produit » for a whole channel. */
export function placeText(e: Pick<SlackListeningView, 'channelName' | 'threadTs'>): string {
  return e.threadTs ? `un fil de ${e.channelName}` : e.channelName;
}

/** Every channel name seen so far: a woken turn keeps naming its channel after the écoute closed. */
export const channelNames = (known: Record<string, string>, s: SlackListeningSnapshot | null): Record<string, string> => ({ ...known, ...Object.fromEntries((s?.ecoutes ?? []).filter((e) => e.channelName !== e.channel).map((e) => [e.channel, e.channelName])) });

/** The place of a wake turn as written by #1075 (`channel C…, thread <link>`; whole channel: `channel C…, in a thread, <link>` / `top level, <link>`) in the views' words; any other text stays as it is. */
export function wakePlace(place: string, names: Record<string, string> = {}): { text: string; link?: string } {
  if (place.startsWith(SLACK_PRIVATE_PLACE)) return { text: 'message privé' };
  const m = /^channel (\S+), (thread|in a thread,|top level,) (https:\/\/\S+)$/.exec(place);
  if (!m) return { text: place };
  const name = names[m[1]] ?? m[1];
  return { text: m[2] === 'top level,' ? name : `un fil de ${name}`, link: m[3] };
}

/** « depuis 25 min », « depuis 2 h », « depuis 3 j ». */
export function sinceText(openedAt: number, now: number): string {
  const min = Math.max(0, Math.floor((now - openedAt) / 60_000));
  if (min < 1) return 'à l’instant';
  if (min < 60) return `depuis ${min} min`;
  const h = Math.floor(min / 60);
  return h < 48 ? `depuis ${h} h` : `depuis ${Math.floor(h / 24)} j`;
}

export const countText = (n: number): string => (n === 0 ? 'aucune écoute' : `${n} écoute${n > 1 ? 's' : ''}`);

/** The accessible name of a row's mark. */
export function markLabel(list: SlackListeningView[], down: boolean): string {
  return `${down ? 'Slack coupé — ' : ''}Attend ${list.map(whoText).join(' ; ')}`;
}
