// Slack bot (#817): what the Slack app must be granted, as the code uses it. Pure — node --test checks `docs/slack/app-manifest.json`
// against this table, and that every Slack Web API method the sources call is listed here, so a new call cannot ship without its scope.

/** Bumped whenever the manifest changes in a way an installed app must be updated for (the wizard says so). */
export const SLACK_MANIFEST_VERSION = 1;

/** Bot-token scope each Web API method needs (docs.slack.dev/reference/methods/<method>). `connections:write` is the APP-level token's. */
export const SLACK_METHOD_SCOPES: Readonly<Record<string, readonly string[]>> = {
  'apps.connections.open': ['connections:write'],
  'reactions.add': ['reactions:write'],
  'reactions.remove': ['reactions:write'],
  'chat.postMessage': ['chat:write'],
  'chat.postEphemeral': ['chat:write'],
  'chat.update': ['chat:write'],
  'conversations.history': ['channels:history', 'groups:history', 'im:history'],
  'conversations.replies': ['channels:history', 'groups:history', 'im:history'],
  // DM channels only (im:read); a channel / group id would need channels:read / groups:read — do not call it for those.
  'conversations.info': ['im:read'],
  'users.info': ['users:read'],
  'auth.test': [],
};

/** Event each subscription delivers over Socket Mode, and the scope it needs. */
export const SLACK_EVENT_SCOPES: Readonly<Record<string, string>> = {
  app_mention: 'app_mentions:read',
  'message.channels': 'channels:history',
  'message.groups': 'groups:history',
  'message.im': 'im:history',
};

/** The app-level token's scope (Basic Information → App-Level Tokens): not a manifest field, the wizard creates it by hand. */
export const SLACK_APP_TOKEN_SCOPE = 'connections:write';

/** Token shapes the Settings fields and the wizard accept: bot `xoxb-…`, app-level `xapp-…`, member id `U…`/`W…`. */
export function looksLikeBotToken(v: string): boolean {
  return /^xoxb-[A-Za-z0-9-]{10,}$/.test(v.trim());
}
export function looksLikeAppToken(v: string): boolean {
  return /^xapp-[A-Za-z0-9-]{10,}$/.test(v.trim());
}
export function looksLikeSlackUserId(v: string): boolean {
  return /^[UW][A-Z0-9]{2,31}$/.test(v.trim());
}
