// Slack bot (#817): what Settings SAYS about the bot slack — connected / disconnected and why, and when the last demande slack arrived.
// Pure (no fs/Electron). The state comes from the host (`slackBotView`, #813 c5); this file only words it. Tokens are never in it.

import type { SlackBotSettingsView } from './slack-bot.ts';

export interface SlackStatusCopy {
  /** The badge: green / red / grey. */
  tone: 'ok' | 'bad' | 'off';
  headline: string;
  /** Why it is not connected (disconnected: the host's reason; off: why nothing connects). null when connected. */
  reason: string | null;
  lastDemande: string;
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** « Last demande: 2026-12-09 14:03 (5 min ago) » / « No demande received yet ». `at` in the viewer's local time. */
export function formatLastSlackRequest(at: number | null, now: number): string {
  if (at == null || !Number.isFinite(at)) return 'No demande received yet';
  const d = new Date(at);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `Last demande: ${day} ${hh}:${mm} (${ago(now - at)})`;
}

/** The view slice the wording needs (a `SlackBotSettingsView` minus the token flags). */
export type SlackStatusInput = Pick<SlackBotSettingsView, 'settings' | 'health' | 'lastDemandeAt'>;

export function slackStatusCopy(status: SlackStatusInput, now: number): SlackStatusCopy {
  const { health, settings } = status;
  const lastDemande = formatLastSlackRequest(status.lastDemandeAt, now);
  if (health.state === 'connected') return { tone: 'ok', headline: 'Connected to Slack', reason: null, lastDemande };
  if (health.state === 'disconnected') {
    return { tone: 'bad', headline: 'Disconnected from Slack', reason: health.reason?.trim() || 'no reason reported by the Slack process', lastDemande };
  }
  // off: nothing connects — the host reports `off` only while the feature is switched off.
  return { tone: 'off', headline: 'Off — nothing connects', reason: settings.enabled ? 'the Slack host reports it off' : 'the feature is off (default)', lastDemande };
}

/** The sidebar strip (prototype verdict B, 2026-12-18): shown only while the feature is on; a click opens Settings > Bot Slack. */
export interface SlackStripCopy {
  tone: 'ok' | 'bad';
  label: string;
  /** Right-hand detail: the last demande's age (connected) or the host's reason (disconnected). */
  detail: string;
}

function agoFr(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'à l’instant';
  const m = Math.round(s / 60);
  if (m < 60) return `il y a ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `il y a ${h} h`;
  return `il y a ${Math.round(h / 24)} j`;
}

/** null = no strip (feature off, or never read). `unreadable` = the last polls failed: never leave a frozen « connecté » on screen. */
export function slackStripCopy(status: SlackStatusInput | null, now: number, unreadable = false): SlackStripCopy | null {
  if (!status || !status.settings.enabled || status.health.state === 'off') return null;
  if (unreadable) return { tone: 'bad', label: 'Statut Slack indisponible', detail: '' };
  if (status.health.state === 'connected') {
    const at = status.lastDemandeAt;
    const detail = at == null || !Number.isFinite(at) ? 'aucune demande' : `dernière ${agoFr(now - at)}`;
    return { tone: 'ok', label: 'Slack connecté', detail };
  }
  return { tone: 'bad', label: 'Slack déconnecté', detail: status.health.reason?.trim() || 'aucune raison donnée' };
}
