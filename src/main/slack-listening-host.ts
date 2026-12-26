// Écoute Slack (#1075): the host side of `orchestra slack open | list | close`, hooks-socket route `/slackListen`. Identity is the
// host-resolved caller (`{id, key}` checked against the session-key registry): an agent opens, lists and closes ITS OWN écoutes only.
// This is the ONE path that records an écoute — it resolves the awaited people and refuses when the bot cannot read the place.
// Electron-free: the Slack calls are the Slack process's (`check-thread`, `list-users`), injected by `slack-host.ts`.

import { brokeFlag } from '../shared/feature-report.ts';
import { isSlackBotId, parseSlackThreadLink, resolveSlackAwaited, type SlackDirectoryUser, type SlackListening } from '../shared/slack-listening.ts';
import { parseSlackChannelLink, slackPlaceRefusal } from '../shared/slack-listening-channel.ts';
import type { SlackDmCoverage } from '../shared/slack-bot.ts';
import { addSlackListeningAwaited, closeSlackListening, listSlackListenings, openSlackListening } from './slack-listening.ts';

export type SlackListenCode = 'unregistered' | 'superseded' | 'unknown-workspace' | 'unavailable' | 'bad-request' | 'refused';
export type SlackListenReply = { ok: true; text: string; ecoute?: SlackListening; ecoutes?: SlackListening[] } | { ok: false; code: SlackListenCode; error: string; failed?: true };

export interface SlackThreadCheck {
  /** Slack's error code when the place could not be read; absent = readable. */
  error?: string;
  /** The method that failed, and the permission Slack says is missing. */
  method?: string;
  needed?: string;
  team?: string;
  botUserId?: string;
}

export interface SlackListenDeps {
  verify(id: string, key: string): 'ok' | 'superseded' | 'unregistered';
  isLiveWorkspace(id: string): boolean;
  /** The bot slack as Settings shows it. */
  bot(): { state: 'off' | 'connected' | 'disconnected'; reason?: string };
  ownerId(): string;
  /** Can the bot read this thread, or (no `threadTs`) this channel? It joins a public channel to do so. Rejects when the Slack process does not answer. */
  checkThread(channel: string, threadTs?: string): Promise<SlackThreadCheck>;
  /** The team's people and bots; `botIds` = bots asked by id that may not be users. */
  listUsers(botIds: string[]): Promise<SlackDirectoryUser[]>;
  /** #1082: whether the owner's direct messages are heard. */
  directMessages(): Promise<SlackDmCoverage>;
}

const directNote = (c: SlackDmCoverage): string =>
  c.covered
    ? 'What they write your owner in a direct message wakes you too. It is private: never repeat it in a thread — ask your owner instead.'
    : `Direct messages are NOT covered: ${c.reason ?? 'unknown reason'}.`;

const describe = (e: SlackListening): string => `${e.id}  awaiting ${e.awaited.map((a) => `${a.name} (${a.id})`).join(', ')}  in ${e.link}${e.threadTs ? '' : ' (whole channel)'}  since ${new Date(e.openedAt).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;

export async function slackListenReply(msg: Record<string, unknown>, deps: SlackListenDeps): Promise<SlackListenReply> {
  const id = typeof msg.id === 'string' ? msg.id.trim() : '';
  const key = typeof msg.key === 'string' ? msg.key.trim() : '';
  if (!id || !key) return { ok: false, code: 'unregistered', error: "orchestra slack open/list/close needs a live Orchestra session (no session key in this shell) — run it from the agent's own terminal" };
  const verdict = deps.verify(id, key);
  if (verdict === 'superseded') return { ok: false, code: 'superseded', error: 'this session was replaced by a newer one for the same workspace' };
  if (verdict !== 'ok') return { ok: false, code: 'unregistered', error: 'the host cannot vouch for this session — restart the workspace session' };
  if (!deps.isLiveWorkspace(id)) return { ok: false, code: 'unknown-workspace', error: `unknown or archived workspace ${id}` };

  if (msg.action === 'list') {
    const mine = listSlackListenings(id);
    return { ok: true, ecoutes: mine, text: mine.length ? [...mine.map(describe), directNote(await deps.directMessages())].join('\n') : 'no open écoute' };
  }
  if (msg.action === 'close') {
    const ecouteId = typeof msg.ecouteId === 'string' ? msg.ecouteId.trim() : '';
    // Only its own: another workspace's id reads like an unknown one.
    if (!listSlackListenings(id).some((e) => e.id === ecouteId) || !closeSlackListening(ecouteId)) {
      return { ok: false, code: 'refused', error: `you have no open écoute « ${ecouteId} » — see \`orchestra slack list\`` };
    }
    return { ok: true, text: `closed ${ecouteId}` };
  }
  if (msg.action !== 'open') return { ok: false, code: 'bad-request', error: 'action must be open, list or close' };

  // #1076: `open` with an `ecouteId` adds people to that écoute; its place is the recorded one.
  const ecouteId = typeof msg.ecouteId === 'string' ? msg.ecouteId.trim() : '';
  const existing = listSlackListenings(id).find((e) => e.id === ecouteId);
  if (ecouteId && !existing) return { ok: false, code: 'refused', error: `you have no open écoute « ${ecouteId} » — see \`orchestra slack list\`` };
  const link = existing ? existing.link : typeof msg.link === 'string' ? msg.link.trim().replace(/^<|>$/g, '') : '';
  let place: { channel: string; threadTs?: string };
  if (existing) place = existing;
  else {
    const whole = parseSlackChannelLink(link); // a channel link and no message = the whole channel
    if (whole) {
      if (!whole.ok) return { ok: false, code: 'bad-request', error: whole.error };
      place = { channel: whole.channel };
    } else {
      const parsed = parseSlackThreadLink(link);
      if (!parsed.ok) return { ok: false, code: 'bad-request', error: parsed.error };
      place = parsed.place;
    }
  }
  const queries = Array.isArray(msg.awaited) ? msg.awaited.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
  if (!queries.length) return { ok: false, code: 'bad-request', error: 'name at least one awaited person (--await <Slack id or name>) — an écoute with nobody to await would wake for no one' };
  const bot = deps.bot();
  const owner = deps.ownerId();
  if (bot.state === 'off' || !owner) return { ok: false, code: 'unavailable', error: 'the bot slack is off in this Orchestra (Settings > Bot Slack) — nothing was recorded' };
  if (bot.state !== 'connected') return { ok: false, code: 'unavailable', error: `the bot slack is disconnected${bot.reason ? ` (${bot.reason})` : ''} — nothing was recorded` };
  const { channel, threadTs } = place;
  let check: SlackThreadCheck;
  let users: SlackDirectoryUser[];
  try {
    // The people first: a mistyped name must not make the bot join a channel.
    users = await deps.listUsers(queries.map((q) => q.trim()).filter(isSlackBotId));
    const early = resolveSlackAwaited(queries, users, { ownerId: owner });
    if (!early.ok) return { ok: false, code: 'refused', error: early.error };
    check = await deps.checkThread(channel, threadTs);
    if (check.error) return { ok: false, code: 'refused', error: `${slackPlaceRefusal(check.method ?? 'conversations.history', check)} — nothing was recorded` };
  } catch (e) {
    return { ok: false, code: 'unavailable', error: `Slack could not be read: ${e instanceof Error ? e.message : String(e)} — nothing was recorded`, ...brokeFlag(e) };
  }
  if (!check.team) return { ok: false, code: 'unavailable', error: 'Slack did not say which team this is — nothing was recorded', failed: true };
  const who = resolveSlackAwaited(queries, users, { ownerId: owner, ...(check.botUserId ? { botUserId: check.botUserId } : {}) });
  if (!who.ok) return { ok: false, code: 'refused', error: who.error };
  // The session may have been archived, or the écoute closed, while Slack answered.
  if (!deps.isLiveWorkspace(id)) return { ok: false, code: 'unknown-workspace', error: `unknown or archived workspace ${id}` };
  if (existing) {
    const added = addSlackListeningAwaited(existing.id, who.awaited);
    if (!added) return { ok: false, code: 'refused', error: `the écoute « ${existing.id} » was closed meanwhile` };
    return { ok: true, ecoute: added, text: `listening ${describe(added)}\n${directNote(await deps.directMessages())}` };
  }
  const ecoute = openSlackListening({ workspaceId: id, team: check.team, channel, ...(threadTs ? { threadTs } : {}), awaited: who.awaited, link });
  return {
    ok: true,
    ecoute,
    text: `listening ${describe(ecoute)}\nEach of their messages there wakes you — do not poll or wait. Close it with \`orchestra slack close ${ecoute.id}\`.\n${directNote(await deps.directMessages())}`,
  };
}

let deps: SlackListenDeps | undefined;
/** The Slack host registers the real seam at boot. */
export function setSlackListenDeps(d: SlackListenDeps | undefined): void {
  deps = d;
}

export async function dispatchSlackListenRequest(msg: Record<string, unknown>): Promise<SlackListenReply> {
  if (!deps) return { ok: false, code: 'unavailable', error: 'the Slack bot is not running in this Orchestra' };
  return slackListenReply(msg, deps);
}
