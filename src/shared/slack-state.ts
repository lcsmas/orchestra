// Slack bot (#817): what Settings SAYS about the bot slack — connected / disconnected and why, and when the last demande slack arrived.
// Pure (no fs/Electron). The view comes from the host (`slackBotView`, #813 c5); this file only words it. Tokens are never in it.

export type SlackHealthState = 'off' | 'connected' | 'disconnected';

/** `slackBotView()` of src/main/slack-host.ts (frozen interface 813 v1) — the part Settings reads. */
export interface SlackBotView {
  settings: { enabled: boolean; slackUserId: string; defaultRepo: string };
  health: { state: SlackHealthState; reason?: string };
}

/** What crosses the IPC: the host's view + the time of the last demande slack the host received (ms epoch, null = none yet). */
export interface SlackStatus {
  view: SlackBotView;
  lastDemandeAt: number | null;
}

export interface SlackStatusCopy {
  /** The badge: green / red / grey. */
  tone: 'ok' | 'bad' | 'off';
  headline: string;
  /** Why it is not connected (disconnected: the host's reason; off: why nothing connects). null when connected. */
  reason: string | null;
  lastDemande: string;
}

/** The view shown while the host has not reported (before it starts): never "connected". */
export const SLACK_VIEW_UNREPORTED: SlackBotView = {
  settings: { enabled: false, slackUserId: '', defaultRepo: '' },
  health: { state: 'off', reason: 'the Slack host has not started' },
};

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** « Last demande: 14:03 (5 min ago) » / « No demande received yet ». `at` in the viewer's local time. */
export function formatLastDemande(at: number | null, now: number): string {
  if (at == null || !Number.isFinite(at)) return 'No demande received yet';
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `Last demande: ${day} ${hh}:${mm} (${ago(now - at)})`;
}

export function slackStatusCopy(status: SlackStatus, now: number): SlackStatusCopy {
  const { health, settings } = status.view;
  const lastDemande = formatLastDemande(status.lastDemandeAt, now);
  if (health.state === 'connected') return { tone: 'ok', headline: 'Connected to Slack', reason: null, lastDemande };
  if (health.state === 'disconnected') {
    return { tone: 'bad', headline: 'Disconnected from Slack', reason: health.reason?.trim() || 'no reason reported by the Slack process', lastDemande };
  }
  // off: nothing connects. Say which of the three causes the human can fix (health.reason when the host names one).
  const reason = health.reason?.trim() || (settings.enabled ? 'enabled, but not connected — the Slack host gave no reason (a token or your Slack user id may be missing)' : 'the feature is off (default)');
  return { tone: 'off', headline: 'Off — nothing connects', reason, lastDemande };
}
