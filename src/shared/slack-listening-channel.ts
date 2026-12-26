// Écoute Slack of a whole channel (#1076): the pure half — the channel link, a heard message's own link, and why a place cannot be
// heard. Electron-free, I/O-free.

export const SLACK_INVITE_COMMAND = '/invite @Orchestra';

const slackUrl = (link: string): URL | null => {
  try {
    const url = new URL(link.trim().replace(/^<|>$/g, ''));
    return url.protocol === 'https:' && /(^|\.)slack\.com$/.test(url.hostname) ? url : null;
  } catch {
    return null;
  }
};

/** `https://<ws>.slack.com/archives/<channel>` — a channel and no message: the explicit ask to hear the whole channel. Null = not one. */
export function parseSlackChannelLink(link: string): { ok: true; channel: string } | { ok: false; error: string } | null {
  const channel = /^\/archives\/([A-Z0-9]{2,32})\/?$/.exec(slackUrl(link)?.pathname ?? '')?.[1];
  if (!channel) return null;
  return channel.startsWith('D') ? { ok: false, error: 'a direct message cannot be listened to yet — pass the link of a channel' } : { ok: true, channel };
}

/** The channel link of any channel or message link (`--whole-channel`), null when it is neither. */
export function slackChannelLinkOf(link: string): string | null {
  const url = slackUrl(link);
  const channel = /^\/archives\/([A-Z0-9]{2,32})(\/p\d+)?\/?$/.exec(url?.pathname ?? '')?.[1];
  return url && channel ? `${url.origin}/archives/${channel}` : null;
}

/** The permalink of a message heard in a whole channel: what says which thread to answer in. */
export function slackMessageLink(channelLink: string, m: { channel: string; ts: string; threadTs?: string }): string {
  const origin = slackUrl(channelLink)?.origin ?? 'https://slack.com';
  return `${origin}/archives/${m.channel}/p${m.ts.replace('.', '')}${m.threadTs ? `?thread_ts=${m.threadTs}&cid=${m.channel}` : ''}`;
}

/** Why the bot cannot hear a place, in words the agent can relay: the invitation to type, or the permission the app lacks. */
export function slackPlaceRefusal(method: string, r: { error?: string; needed?: unknown }): string {
  const code = String(r.error ?? 'failed');
  if (code === 'missing_scope') {
    const needed = typeof r.needed === 'string' && r.needed ? `\`${r.needed}\`` : `a permission for ${method}`;
    return `the Slack app lacks ${needed} — update it from docs/slack/app-manifest.json and reinstall it (scripts/slack-bot-wizard.sh), then run the command again`;
  }
  // A private channel the bot is not in is invisible to it (`channel_not_found`), and cannot be joined.
  if (code === 'channel_not_found' || code === 'method_not_supported_for_channel_type' || code === 'not_in_channel') {
    return `the bot is not in that channel and cannot join it (a private channel needs an invitation) — ask the owner to type \`${SLACK_INVITE_COMMAND}\` in the channel, then run the command again`;
  }
  if (code === 'thread_not_found' || code === 'message_not_found') return 'Slack has no such thread — check the link';
  if (code === 'is_archived') return 'that channel is archived: nothing can be heard there';
  return `the bot could not read that place (${method}: ${code})`;
}
