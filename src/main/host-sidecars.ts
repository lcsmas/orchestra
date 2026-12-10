// The opt-in sidecars of the HOST (#844, B8, ADR 0013): Slack bot (#813), Accès mobile (#334), « Mise à jour disponible ». None needs a window —
// whichever role is the host (the app under `fleetHost: app`, the daemon under `hostd`) calls ONE start and ONE stop, so they live and die with the
// HOST, not with a window. Each is gated by its own setting inside its own module (off ⇒ no process, nothing connects); the update monitor has no setting.
import { startSlackBotHost, stopSlackBotHost, slackBotView } from './slack-host';
import { startAccesMobileHost, stopAccesMobileHost, accesMobileHealth } from './acces-mobile-host';
import { startClaudeCodeUpdate, stopClaudeCodeUpdate, claudeCodeUpdateState } from './claude-code-update-host';
import type { HostSidecarsView } from '../shared/host-sidecars';

let hostRole: 'app' | 'daemon' = 'app';

/** The role index.ts captured BEFORE `stripProcessLocalEnv` deleted ORCHESTRA_ROLE (#844 review F1): never re-read from the env. */
export function setHostSidecarsRole(role: 'app' | 'daemon'): void {
  hostRole = role;
}

/** Needs the store loaded and the hooks socket bound (the phone's routes and Slack's spawn go through the host). Never throws: an OPTIONAL feature never blocks the host's boot. */
export function startHostSidecars(): void {
  startAccesMobileHost();
  startSlackBotHost();
  startClaudeCodeUpdate();
}

/** Before the hooks socket goes away (the phone relays through it). Idempotent. */
export function stopHostSidecars(): void {
  stopSlackBotHost();
  stopAccesMobileHost();
  stopClaudeCodeUpdate();
}

/** What `orchestra bus-status` prints (`/busStatus` → `sidecars`). */
export function hostSidecarsView(): HostSidecarsView {
  return { host: hostRole, slack: slackBotView().health, phone: accesMobileHealth(), update: claudeCodeUpdateState() };
}
