// The three opt-in sidecars the HOST runs (#844, B8): Slack bot, Accès mobile, « Mise à jour disponible ». PURE: what `orchestra bus-status`
// prints about them and when a stored Slack token counts as usable. Hosts: src/main/host-sidecars.ts (+ the three *-host.ts it composes).
import type { SlackBotHealth } from './slack-bot.ts';
import type { AccesMobileHealth } from './acces-mobile.ts';
import type { ClaudeCodeUpdateState } from './claude-code-update.ts';

/** The reason Slack reads when a token is absent OR stored but undecryptable (a locked keyring: the daemon started before any login, #460). */
export const SLACK_TOKENS_MISSING = 'jetons Slack manquants';

export interface SlackTokenCheck {
  /** Both tokens are stored (a ciphertext or a plaintext value exists). */
  stored: { bot: boolean; app: boolean };
  /** Both tokens decrypt to a non-empty string right now. */
  usable: { bot: boolean; app: boolean };
}

/** `usable` ⇒ the process may start. Otherwise the ONE reason Settings and `bus-status` show; `locked` = stored but unreadable (retry later, the keyring may unlock). */
export function slackTokenVerdict(c: SlackTokenCheck): { ok: true } | { ok: false; reason: string; locked: boolean } {
  if (c.usable.bot && c.usable.app) return { ok: true };
  const locked = (c.stored.bot && !c.usable.bot) || (c.stored.app && !c.usable.app);
  return { ok: false, reason: SLACK_TOKENS_MISSING, locked };
}

/** What `/busStatus` carries: the host's role and one entry per sidecar. */
export interface HostSidecarsView {
  /** Which role answers: the app (`fleetHost: app`) or the daemon (`hostd`). */
  host: 'app' | 'daemon';
  slack: SlackBotHealth;
  phone: AccesMobileHealth;
  update: ClaudeCodeUpdateState;
}

function slackText(h: SlackBotHealth): string {
  if (h.state === 'off') return 'off';
  if (h.state === 'connected') return 'connected';
  return `disconnected${h.reason ? ` — ${h.reason}` : ''}`;
}
function phoneText(h: AccesMobileHealth): string {
  if (h.state === 'off') return 'off';
  if (h.state === 'starting') return 'starting';
  if (h.state === 'listening') return 'listening';
  return `failed — ${h.error}${h.retryInMs != null ? ` (retry in ${Math.round(h.retryInMs / 1000)} s)` : ''}`;
}
function updateText(s: ClaudeCodeUpdateState): string {
  if (s.kind === 'none') return 'up to date';
  if (s.kind === 'available') return `available (${s.installed} → ${s.published})`;
  if (s.kind === 'running') return 'running';
  if (s.kind === 'installed') return `installed ${s.version}`;
  return `failed — ${s.error}`;
}

/** The `sidecars:` block of `orchestra bus-status`: one header (which role hosts them) + one line each. */
export function formatSidecarsLines(v: HostSidecarsView): string[] {
  return [`sidecars (hosted by the ${v.host}):`, `  slack: ${slackText(v.slack)}`, `  phone: ${phoneText(v.phone)}`, `  claude update: ${updateText(v.update)}`];
}
