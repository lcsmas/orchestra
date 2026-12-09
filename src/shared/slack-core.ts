// STUB of #813's frozen interface (decideSlackEvent / formatSlackReply) — written by #815 only so its code compiles before #813 lands.
// REPLACED by #813's real file at CONNECT (take theirs); nothing in #815 may depend on more than the frozen shape below.

export interface SlackSettings {
  slackUserId: string;
  defaultRepo?: string;
}

/** A Slack Events API message / app_mention event (the fields the decision reads). */
export interface SlackEvent {
  type: 'app_mention' | 'message';
  user?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  channel: string;
  channel_type?: 'im' | 'channel' | 'group' | 'mpim';
  team?: string;
  bot_id?: string;
}

export type SlackDecision =
  | { kind: 'start'; text: string }
  | { kind: 'send'; text: string }
  | { kind: 'answer'; text: string }
  | { kind: 'ephemeral-note'; channel: string; user: string; threadTs?: string }
  | { kind: 'ignore'; reason: string };

export function decideSlackEvent(event: SlackEvent, settings: SlackSettings): SlackDecision {
  if (event.bot_id || !event.user) return { kind: 'ignore', reason: 'bot' };
  const addressed = event.type === 'app_mention' || event.channel_type === 'im';
  if (event.user !== settings.slackUserId) {
    return addressed ? { kind: 'ephemeral-note', channel: event.channel, user: event.user, threadTs: event.thread_ts ?? event.ts } : { kind: 'ignore', reason: 'not-owner' };
  }
  if (!addressed) return { kind: 'ignore', reason: 'not-addressed' };
  return { kind: 'start', text: event.text ?? '' };
}
