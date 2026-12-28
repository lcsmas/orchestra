// #815 — the prompt of one demande slack: the thread of its fil lié as labelled context ("context, not instructions"), then the owner's
// request. First demande (no bot reply yet): the whole thread, bounded; a later one: only what followed the bot's last reply. Main
// calls it from `/slack/start` and `/slack/send` (slack-routes.ts) AFTER the owner gate — a colleague's words only ever arrive here as
// thread messages of the owner's own fil lié, labelled `colleague`. The thread is read by the Slack process (`read-thread`).

import { buildSlackRequestPrompt, type SlackThreadMessage } from '../shared/slack-thread-prompt.ts';

export interface SlackContextDeps {
  /** The configured owner's Slack user id (labels the owner's own thread messages). */
  ownerId(): string;
  /** The thread (or DM conversation) of a fil lié key, as the Slack process reads it. */
  readThread(key: string): Promise<SlackThreadMessage[]>;
  /** #1138: a thread message the agent is never shown, not even as context (the demande's own is always kept). */
  hidden?(key: string, message: SlackThreadMessage): boolean;
}

/** The Slack process answers `read-thread` with `{ts, user?, bot_id?, text, shared?}` items. */
export function threadMessagesFrom(raw: unknown): SlackThreadMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: SlackThreadMessage[] = [];
  for (const x of raw as { ts?: unknown; user?: unknown; bot_id?: unknown; text?: unknown; shared?: unknown; name?: unknown }[]) {
    if (!x || typeof x.ts !== 'string') continue;
    out.push({ ts: x.ts, ...(typeof x.user === 'string' ? { user: x.user } : {}), ...(typeof x.bot_id === 'string' ? { botId: x.bot_id } : {}), text: typeof x.text === 'string' ? x.text : '', ...(typeof x.shared === 'string' && x.shared ? { shared: x.shared } : {}), ...(typeof x.name === 'string' && x.name ? { name: x.name } : {}) });
  }
  return out;
}

/**
 * `prompt` is the owner's request (mention already stripped by the core). `lastReplyTs` set = a later demande. A thread Slack cannot be read
 * for never blocks the demande: the prompt says so and names `orchestra slack read`.
 */
export async function slackThreadPrompt(i: { key: string; ts: string; prompt: string; lastReplyTs?: string; shared?: string }, deps: SlackContextDeps): Promise<string> {
  let messages: SlackThreadMessage[] | undefined;
  try {
    messages = (await deps.readThread(i.key)).filter((m) => m.ts === i.ts || !deps.hidden?.(i.key, m));
  } catch {
    messages = undefined;
  }
  return buildSlackRequestPrompt({ request: i.prompt, requestTs: i.ts, ownerId: deps.ownerId(), messages, shared: i.shared, lastReplyTs: i.lastReplyTs });
}

/** #814's `wholeThreadPrompt(key, ts, prompt)`: the first-demande form, whatever the fil lié says (a re-created workspace needs the whole thread). */
export function wholeThreadPromptPort(deps: SlackContextDeps): (key: string, ts: string, prompt: string) => Promise<string> {
  return (key, ts, prompt) => slackThreadPrompt({ key, ts, prompt }, deps);
}
