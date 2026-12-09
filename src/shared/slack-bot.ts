// Bot slack — settings + health types (#813). Pure. The two tokens are NEVER in these types: they live in the keyring
// (src/main/secrets.ts) and cross to the Slack process once, over its private fd-3 channel.

export interface SlackBotSettings {
  /** Off by default: nothing runs and nothing connects until the owner enables it. */
  enabled: boolean;
  /** The owner's Slack user id (`U…`): the ONLY author whose mention runs anything. */
  slackUserId: string;
  /** Path of the registered repo a fresh demande starts in. */
  defaultRepo: string;
}

export const DEFAULT_SLACK_BOT_SETTINGS: SlackBotSettings = { enabled: false, slackUserId: '', defaultRepo: '' };

export type SlackBotHealth = { state: 'off' } | { state: 'connected' } | { state: 'disconnected'; reason?: string };

export interface SlackBotView {
  settings: SlackBotSettings;
  health: SlackBotHealth;
}

export const SLACK_USER_ID_RE = /^[UW][A-Z0-9]{2,31}$/;

export function normalizeSlackBotSettings(raw: Partial<SlackBotSettings> | undefined | null): SlackBotSettings {
  const r = raw ?? {};
  const slackUserId = typeof r.slackUserId === 'string' ? r.slackUserId.trim() : '';
  return {
    // Fail closed: a missing / malformed owner id can never leave the feature on.
    enabled: r.enabled === true && SLACK_USER_ID_RE.test(slackUserId),
    slackUserId,
    defaultRepo: typeof r.defaultRepo === 'string' ? r.defaultRepo.trim() : '',
  };
}

export type SlackBotPatchResult = { ok: true; settings: SlackBotSettings } | { ok: false; error: string };

export function patchSlackBotSettings(current: SlackBotSettings, patch: Partial<SlackBotSettings>): SlackBotPatchResult {
  const merged = { ...current, ...patch };
  const slackUserId = typeof merged.slackUserId === 'string' ? merged.slackUserId.trim() : '';
  if (slackUserId && !SLACK_USER_ID_RE.test(slackUserId)) return { ok: false, error: 'Slack user id looks like U0123ABCD' };
  if (merged.enabled === true && !slackUserId) return { ok: false, error: 'set your Slack user id before enabling the bot' };
  return { ok: true, settings: normalizeSlackBotSettings(merged) };
}

/** What Settings reads: the view plus which tokens are stored (their value never crosses IPC). */
export interface SlackBotSettingsView extends SlackBotView {
  tokens: { bot: boolean; app: boolean };
  /** ms epoch the last demande slack ARRIVED (an owner event that reached start / send / answer), null = none yet (#817). */
  lastDemandeAt: number | null;
}
export type SlackBotSetResult = { ok: true; view: SlackBotSettingsView } | { ok: false; error: string; view: SlackBotSettingsView };

/** Slack token shapes (`xoxb-…` bot, `xapp-…` app-level, `xoxp-…` user): main scrubs them from anything the Slack process prints
 *  before it reaches a log — the process never prints one, this is the second lock. */
export function redactSlackTokens(line: string): string {
  return line.replace(/\bx(?:ox[a-z]|app)-[A-Za-z0-9-]{6,}/g, '[redacted-slack-token]');
}
