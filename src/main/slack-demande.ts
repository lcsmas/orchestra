// #815 — one demande slack, from the Slack event to what main is asked to do: start / send a prompt that carries the thread (first demande:
// the whole thread, bounded; later: only what followed the bot's last reply), or post the colleague's ephemeral note and run NOTHING.
// The owner gate is #813's `decideSlackEvent` and is reached only through it (contract c1): this file never compares user ids itself.

import { decideSlackEvent, type SlackEvent, type SlackSettings } from '../shared/slack-core.ts';
import { buildDemandePrompt, type SlackThreadMessage } from '../shared/slack-thread-prompt.ts';
import { filLieKey, resolveFilLie } from './slack-fil-lie.ts';

export interface SlackDemandeDeps {
  settings: SlackSettings;
  /** Slack side (the Slack process): the thread of a channel message (`conversations.replies`), or a DM conversation (`conversations.history`). */
  fetchThread(p: { channel: string; threadTs?: string; dm: boolean }): Promise<SlackThreadMessage[]>;
  /** Slack side: display names for the thread's authors (`users.info`); optional — ids are used without it. */
  userNames?(ids: string[]): Promise<Record<string, string>>;
}

export type DemandePlan =
  | { op: 'start' | 'send'; key: string; prompt: string; ts: string; channel: string; threadTs?: string }
  | { op: 'ephemeral'; channel: string; user: string; threadTs?: string; text: string }
  | { op: 'none'; reason: string };

/** What a colleague who mentions someone else's bot reads — private to them, and nothing runs. */
export function colleagueNote(ownerId: string): string {
  return `This bot acts only for <@${ownerId}>. Your message was not sent to any agent.`;
}

export async function planDemande(event: SlackEvent, deps: SlackDemandeDeps): Promise<DemandePlan> {
  const d = decideSlackEvent(event, deps.settings);
  if (d.kind === 'ephemeral-note') {
    return { op: 'ephemeral', channel: d.channel, user: d.user, ...(d.threadTs ? { threadTs: d.threadTs } : {}), text: colleagueNote(deps.settings.slackUserId) };
  }
  if (d.kind !== 'start' && d.kind !== 'send') return { op: 'none', reason: d.kind === 'ignore' ? d.reason : d.kind };

  const dm = event.channel_type === 'im';
  const threadTs = dm ? undefined : (event.thread_ts ?? event.ts);
  const key = filLieKey({ team: event.team ?? '', channel: event.channel, threadTs });
  const filLie = resolveFilLie(key);
  // first demande = no fil lié yet, or one whose bot has not replied yet (nothing to be "since"): the whole thread, bounded
  const lastReplyTs = filLie?.lastReplyTs;
  let messages: SlackThreadMessage[] | undefined;
  let names: Record<string, string> | undefined;
  try {
    messages = await deps.fetchThread({ channel: event.channel, threadTs, dm });
    const ids = [...new Set(messages.map((m) => m.user).filter((u): u is string => !!u))];
    names = ids.length && deps.userNames ? await deps.userNames(ids).catch(() => undefined) : undefined;
  } catch {
    messages = undefined; // an unreadable thread never blocks the demande: the prompt says so and names `orchestra slack read`
  }
  const prompt = buildDemandePrompt({ request: d.text, requestTs: event.ts, ownerId: deps.settings.slackUserId, messages, lastReplyTs, names });
  return { op: filLie ? 'send' : 'start', key, prompt, ts: event.ts, channel: event.channel, ...(threadTs ? { threadTs } : {}) };
}
