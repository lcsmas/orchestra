// #932 — the `orchestra` CLI runs inside the Electron binary (`<app> cli …`), so Chromium boots around it. On a host with no display (the daemon's) its GPU process tried EGL on an X
// display and put ~20 ANGLE / viz / dbus lines on the CLI's stderr before the real output. The CLI has no window: no GPU to use. Applied at the very top of the main process in CLI mode
// (before `ready`; the switches reach the child processes). A GPU *process* still exists (Chromium starts one regardless) but never initialises GL: SwiftShader, no EGL, no X, silent.
export const CLI_KEEP_CHROMIUM_ENV = 'ORCHESTRA_CLI_KEEP_CHROMIUM';

export interface CliChromiumApp {
  disableHardwareAcceleration(): void;
  commandLine: { appendSwitch(name: string, value?: string): void };
}

/** Returns false (nothing changed) when `ORCHESTRA_CLI_KEEP_CHROMIUM=1` asks to keep Chromium's own behaviour (debugging a real GPU problem, the rig's must-FAIL control). */
export function applyCliChromiumQuiet(app: CliChromiumApp, env: Readonly<Record<string, string | undefined>>): boolean {
  if (env[CLI_KEEP_CHROMIUM_ENV] === '1') return false;
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('log-level', '3'); // FATAL only: the browser process's own `bus.cc` dbus errors are not the CLI's output either
  return true;
}
