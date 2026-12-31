// Which Linux display platform Chromium must run on, and how to get it there. Pure; main/index.ts acts on it.
// Measured on Electron 45.8.2 (#1159): `ELECTRON_OZONE_PLATFORM_HINT` is ignored (removed in 38). Chromium picks the platform BEFORE the main
// script runs — `wayland` only when XDG_SESSION_TYPE=wayland, else `x11` — and `appendSwitch('ozone-platform')` is too late: only the
// `--ozone-platform=` argument of the launch decides. The main script does run before a platform that cannot start exits the process.

export const OZONE_FLAG = '--ozone-platform=';

/** The flag a display-less CLI start needs (without it: "Missing X server or $DISPLAY", exit 1). */
export const HEADLESS_OZONE_FLAG = `${OZONE_FLAG}headless`;

/** Index of the first of the app's own arguments in `args` (= process.argv.slice(1)): past dev's `.`, any leading platform flag and the
 *  `--no-sandbox` the AppImage's AppRun puts first where unprivileged user namespaces are refused (Ubuntu 24.04 AppArmor). */
export function userArgStart(args: readonly string[]): number {
  let i = 0;
  while (i < args.length && (args[i] === '.' || args[i] === '--no-sandbox' || args[i].startsWith(OZONE_FLAG))) i++;
  return i;
}

export interface OzoneFacts {
  /** `hostd` = the windowless daemon. */
  role: 'app' | 'hostd' | 'cli';
  /** `app.commandLine.getSwitchValue('ozone-platform')` at the top of the main script: what Chromium chose. */
  effective: string;
  env: Readonly<Record<string, string | undefined>>;
  /** process.argv.slice(1) */
  args: readonly string[];
}

/** The platform to restart on, or null when this process already runs on the right one. */
export function ozoneRestartTarget(f: OzoneFacts): 'wayland' | 'x11' | 'headless' | null {
  if (f.role === 'cli') {
    // The CLI has no window: it only needs a platform that starts. With a display, whatever Chromium chose works.
    return !f.env.WAYLAND_DISPLAY && !f.env.DISPLAY && f.effective !== 'headless' ? 'headless' : null;
  }
  if (f.role === 'hostd') return f.effective === 'headless' ? null : 'headless';
  const override = f.env.ORCHESTRA_OZONE;
  const forced = override === 'x11' || override === 'wayland' ? override : null;
  // A platform named on the command line is the launcher's choice; only ORCHESTRA_OZONE outranks it.
  if (!forced && f.args.some((a) => a.startsWith(OZONE_FLAG))) return null;
  const want = forced ?? (f.env.WAYLAND_DISPLAY ? 'wayland' : 'x11');
  return f.effective === want ? null : want;
}

/** What a CLI process puts between its binary and a command to run itself again: `cli.js` under node; `[flag] cli` under the app binary. */
export function selfCliPrefix(argv: readonly string[]): string[] {
  const args = argv.slice(1);
  return args.slice(0, userArgStart(args) + 1);
}

/** `args` with the platform replaced: the flag goes FIRST (Chromium stops reading switches at `--`). */
export function withOzone(args: readonly string[], platform: string): string[] {
  return [`${OZONE_FLAG}${platform}`, ...args.filter((a) => !a.startsWith(OZONE_FLAG))];
}
