// STAND-IN for #844 (`startHostSidecars` / `stopHostSidecars`) — replaced by #844's file at CONNECT (take THEIRS on conflict). #456 OPEN POINT 5: the daemon calls this pair, the app attached to a daemon never does.
import { startSlackBotHost, stopSlackBotHost } from './slack-host';
import { startAccesMobileHost, stopAccesMobileHost } from './acces-mobile-host';
import { startClaudeCodeUpdate, stopClaudeCodeUpdate } from './claude-code-update-host';

/** Needs the store loaded and the hooks socket bound. Never throws. */
export function startHostSidecars(_role: 'app' | 'daemon' = 'app'): void {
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
