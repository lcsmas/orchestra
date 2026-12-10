// The login-shell environment an agent must inherit (PATH with `claude` / `nvim`, rc-exported secrets). ONE function for the app and the windowless daemon (#460): a systemd
// user unit starts with the manager's thin env, so without this a daemon-spawned agent would miss what the same agent gets from the app. Captured when the host STARTS
// (`orchestra hostd restart` refreshes it). `capture` is injectable for tests.
import { shellEnvSync } from 'shell-env';

/** Drop the npm lifecycle vars (they make nvm refuse to switch Node), then merge `$SHELL -ilc env` onto `env`. Never throws. */
export function applyLoginEnv(env: NodeJS.ProcessEnv, capture: () => Record<string, string> = shellEnvSync): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith('npm_')) delete env[key];
  }
  try {
    Object.assign(env, capture());
  } catch {
    // shell-env already falls back internally; ignore any unexpected failure.
  }
}
