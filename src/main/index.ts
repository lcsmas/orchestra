import { app, BrowserWindow, ipcMain, dialog, Menu, Notification } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { applyLoginEnv } from './login-env';
import { startFanoutLoopReaper } from './fanout-acceptance-wiring.ts';
import { APPIMAGE_PATH } from './app-image';
import { stripProcessLocalEnv } from '../shared/child-env';
import { shouldMuteAudio } from '../shared/audio-mute';
import { processKindFromEnv, type ProcessKind } from '../shared/host-role';
import { setHostSidecarsRole } from './host-sidecars';
import { ensureDaemonForApp } from './hostd-autostart';
import { applyCliChromiumQuiet } from '../shared/cli-chromium';
import { ozoneRestartTarget, userArgStart, withOzone } from '../shared/ozone-platform';

// ---------------------------------------------------------------- CLI mode ---
// The same binary doubles as the `orchestra` CLI: `Orchestra.AppImage cli …`
// (and the ~/.local/bin/orchestra shim the GUI installs) routes here. When a
// leading `cli` token is present among the user args we run the CLI against the
// *already-running* app's unix socket and exit — never opening a window,
// running the ozone relaunch, or merging the shell env (none of which the CLI
// needs, and the relaunch would fork a second GUI). The flag is computed first
// and every GUI-only top-level side-effect below is guarded by it. argv layout:
// packaged = [exec, ...userArgs]; dev (`electron .`) = [electron, '.', ...args].
const ORCHESTRA_CLI_MODE = (() => {
  const argv = process.argv.slice(1);
  return argv[userArgStart(argv)] === 'cli';
})();

// #455: the role of this process — `hostd` (ORCHESTRA_ROLE=hostd: windowless, runs only the host) or `app` (the window; today also the host).
const ROLE: ProcessKind = processKindFromEnv(process.env);
setHostSidecarsRole(ROLE === 'hostd' ? 'daemon' : 'app'); // #844: `bus-status` says which role hosts the sidecars; the env var is stripped below
// #457 (B2a): the daemon role captures ipcMain so every host channel is served over the attach socket (hostd-host.ts); an app that meets a live daemon is its CLIENT (`hostdLink`, set in whenReady).
const hostdIpc = !ORCHESTRA_CLI_MODE && ROLE === 'hostd' ? captureIpcHandle(ipcMain) : null;
let attachAsClient = false;
let ownedDaemon: import('node:child_process').ChildProcess | null = null; // #462: the foreground daemon of a rig / dev home, stopped when this app quits (a default home's daemon outlives the app)
let noDaemonReason: string | null = null; // #462: set when the app found no daemon and could not start one — it hosts nothing, whenReady says so and exits
let hostdLink: HostdClient | null = null;
let appMachines: AppMachines | null = null; // ADR 0021: the links to the Remote machines, app side
let hostdBoot: typeof import('./hostd') | null = null; // the daemon role's module, loaded only for ORCHESTRA_ROLE=hostd (#462)

if (ORCHESTRA_CLI_MODE) {
  // #461: with no display Chromium cannot start a CLI either. The shim passes the flag; a direct `<app> cli` re-runs itself with it here,
  // before the platform starts (measured: this script runs first).
  if (process.platform === 'linux') {
    const headless = ozoneRestartTarget({ role: 'cli', effective: app.commandLine.getSwitchValue('ozone-platform'), env: process.env, args: process.argv.slice(1) });
    if (headless) process.exit(spawnSync(process.execPath, withOzone(process.argv.slice(1), headless), { stdio: 'inherit' }).status ?? 1);
  }
  applyCliChromiumQuiet(app, process.env); // #932: no GPU init, no Chromium noise on the CLI's stderr — before `ready`
  const argv = process.argv.slice(1);
  const start = userArgStart(argv);
  // Dynamic import so the GUI path never loads the CLI module. runCli() prints
  // and exits the process itself (0 on success, 1 via fail()).
  void import('../cli')
    .then(({ runCli }) => {
      restoreSessionBusForChildren(process.env); // every git / gh a verb spawns
      return runCli(argv.slice(start + 1));
    })
    .catch((err: unknown) => {
      // Flush before exiting, for the same reason as every exit inside the CLI
      // itself (issue #62): `process.exit()` in the same tick as a write to a
      // PIPE abandons whatever is still buffered. Messages on this path are
      // short, so truncation is unlikely — but the pattern is the defect, and
      // leaving one same-tick exit here would make the CLI's "every terminal
      // exit flushes" guarantee false. The backstop timer is deliberately NOT
      // unref'd, matching `exitAfterFlush` in src/cli/index.ts: an unref'd timer
      // does not hold the event loop open, so in exactly the case it guards it
      // may never fire. (An earlier version of this file unref'd it while the
      // CLI argued the opposite — same problem, opposite solution, one commit.)
      // A long bound is safe here because this path writes ONE short line: it
      // cannot be cut off mid-verdict the way a fixed bound truncated a slow
      // reader in the CLI (issue #62 NEW-1).
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`, () => {
        process.exit(1);
      });
      setTimeout(() => process.exit(1), 10_000);
    });
}

// Set when this process has handed over to its ozone relaunch: it must take no lock (below).
let ozoneRelaunching = false;

// Ozone platform selection (rule and measurements: shared/ozone-platform.ts). Only the launch argument moves the browser process, so when
// Chromium's own choice is not the one we want we relaunch once with `--ozone-platform=`. Staying on XWayland under Wayland is what makes
// HiDPI blurry (the compositor upscales X11 buffers); ORCHESTRA_OZONE=x11|wayland overrides. #455: the windowless role wants `headless`
// (#404 F-B1); the systemd unit and the foreground mode already pass the flag and never relaunch.
if (!ORCHESTRA_CLI_MODE && process.platform === 'linux') {
  const want = ozoneRestartTarget({
    role: ROLE === 'hostd' ? 'hostd' : 'app',
    effective: app.commandLine.getSwitchValue('ozone-platform'),
    env: process.env,
    args: process.argv.slice(1),
  });
  if (want && !process.env.ORCHESTRA_OZONE_RELAUNCHED) {
    process.env.ORCHESTRA_OZONE_RELAUNCHED = '1';
    const args = withOzone(process.argv.slice(1), want);
    try {
      if (APPIMAGE_PATH) {
        // app.relaunch() can't be used here: its relauncher is forked from
        // this process and execs only after we exit — by which point the
        // AppImage's FUSE mount is gone and the relauncher dies (verified:
        // the new instance never appears). Spawn the replacement AppImage
        // ourselves while the mount is still alive, then exit. The brief
        // two-instance overlap is safe — we exit before `ready`, so this
        // instance never opened a window or touched the store.
        spawn(APPIMAGE_PATH, args, {
          detached: true,
          stdio: 'ignore',
          env: process.env as NodeJS.ProcessEnv,
        }).unref();
      } else {
        app.relaunch({ args });
      }
      ozoneRelaunching = true;
      app.exit(0);
    } catch {
      // Spawning failed — carry on in this process; worst case is XWayland.
    }
  }
}

// The ozone decision above is the LAST consumer of this process's own
// packaging/bootstrap vars, so drop them now — before anything can spawn a
// child. Everything Orchestra spawns (agent sessions, per-repo run/setup/archive
// scripts, the SDK subprocess) inherits `process.env` wholesale, and an
// inherited `APPIMAGE` makes a child Electron believe it is the packaged app:
// a workspace whose run script starts a DEV Electron build re-execs the
// INSTALLED AppImage and exits, so the script silently launches the shipped
// binary instead of the user's worktree. One choke point here covers every
// current and future spawn site. `APPIMAGE_PATH` kept the value for the two
// places that legitimately need it (the relaunch above, the CLI shim).
/** #1206: set = this start is a « Relancer » asked from outside the computer (read before the strip below). */
let relaunchPlace = parseRelaunchPlace(process.env[RELAUNCH_PLACE_ENV]);
if (!ORCHESTRA_CLI_MODE) {
  stripProcessLocalEnv(process.env);
}

// Desktop launchers (file manager, app grid, .desktop files, rofi/combi) start
// Electron without sourcing the user's shell rc, so the process inherits only
// the bare graphical-session environment: PATH lacks agent binaries like
// `claude`/`nvim`, AND exported secrets (e.g. MCP DB creds sourced from
// ~/.zshrc) are missing. Since the agent's `claude` is exec'd directly (no shell,
// see the keeper / SDK spawn), whatever is absent here never reaches the agent's MCP servers.
// Capture the full login+interactive shell environment once, before anything
// spawns a child process, and merge it onto process.env. shell-env runs
// `$SHELL -ilc env` (sourcing .zshrc), strips ANSI, and returns every export;
// it no-ops to process.env on Windows or shell failure, and is effectively a
// no-op when launched from a terminal (the env is already present). This
// supersedes fix-path, which only ever repaired PATH and discarded the rest.
// Launching via `npm run dev` / `npm start` injects npm_* lifecycle vars
// (npm_config_prefix, npm_package_*, …) into our environment. They propagate to
// every child we spawn — agent PTYs and the run/setup/archive scripts — and
// npm_config_prefix in particular makes nvm refuse to switch Node ("nvm is not
// compatible with the npm_config_prefix environment variable"), silently
// breaking run scripts that call `nvm use`. Strip them *before* capturing the
// shell env below, so the shell-env child (which inherits our env) and every
// process we later spawn see the clean environment a real GUI launch gets. A
// user who genuinely exports an npm_* var from their rc gets it back via the
// shellEnvSync merge, since that runs after this and re-sources their rc.
if (!ORCHESTRA_CLI_MODE) {
  applyLoginEnv(process.env); // #460: the SAME function the windowless daemon runs, so an agent it spawns gets the env the app would give it
}

// ORCHESTRA_HOME relocates ALL of this instance's mutable state — userData
// (store.json, login dirs) and, via getEventsDir(), the activity event spool
// dir — under one root. Set it for a dev build (`vite` → `electron .`) so dev
// and a packaged app run fully isolated: separate stores, separate spools, and
// separate single-instance locks (the lock is keyed by userData). MUST run
// before `import { store }` below — the store resolves userData lazily but
// well before anything else moves it. A no-op when unset (the packaged
// default). The CLI path returned above never reaches here.
if (!ORCHESTRA_CLI_MODE && process.env.ORCHESTRA_HOME) {
  app.setPath('userData', path.join(process.env.ORCHESTRA_HOME, 'userData'));
}
import { initPlatform, orchestraHome, platform } from './platform';
import { createElectronPlatform } from './platform/electron';
import { destroyPanel, flushBrowserTabs, flushProfileStorage, initBrowserPanels } from './browser-panel';
import { bindProfilesMirror, initBrowserProfiles } from './browser-profiles-host';
import { createProfilesMirror } from './hostd-profiles';
import { initChromeSyncSettings } from './chrome-sync-settings-host';
import { createWindowCommands, registerWindowCommands } from './window-commands';
import { initWindowActions } from './window-actions-host';
import type { BrowserProfilesService } from './browser-profiles';
import type { ChromeSyncSettingsService } from './chrome-sync-settings';
import type { BlocNavigationGate } from './bloc-html-guard';
import { startChromeSync, stopChromeSync } from './chrome-sync-host';
import { effectiveProfileId } from '../shared/browser-profile';
import { createBrowserTabsStore } from './browser-tabs-store';
import { restoreSessionBusForChildren, selectLinuxPasswordStore } from './linux-keyring';
import { setKeyringSelectionReason } from './secrets';
import { disposeAllEndpoints, initBrowserCliHost } from './browser-cdp-host';
import { initVoice, disposeVoice } from './voice';
import { installWindowUsage } from './window-usage-host';
import { store } from './store';
import { getBus, send } from './bus';
import { registerBusPaneIpc, registerStaleRunSource } from './bus-pane';
import { registerWatchersIpc } from './watchers-host';
import { registerPauseUiIpc } from './pause-ui-host';
import { setLiveSwitches, getLiveSwitches } from './bus-settings';
import { registerWaveMarksIpc } from './asleep-wave-host';
import { listStaleRunWorkspaces } from './workspaces';
import { stopAll, startPty, isRunning as ptyIsRunning, stopPty, repaintPty } from './pty';
import { createClientTerminals } from './hostd-terminals';
import { clientHandshake } from './hostd-handshake-wiring';
import { reverseClientSeam } from './hostd-reverse-wiring';
import { loginShellArgv } from './scripts';
import { accountConfigDir, armLoginWatch, cancelLoginWatch } from './account-usage';
import { installLoginBrowserShim } from './cli-shim';
import { hostSocketPath } from './hooks-server';
import { isClaudeAuthUrl } from '../shared/accounts';
import { setAppQuitting } from './keeper-client';
import { humanGateResolveHandler } from './human-gates';
import { registerMemoryBannerIpc } from './memory-banner-host';
import { registerAppUpdateIpc, watchInstalledApp, stopAppUpdate, appUpdateState, relaunchInstalled, relaunchThisWindow } from './app-update-host';
import { relaunchAppAndDaemon } from './app-relaunch';
import { applyRelaunchPlace } from './window-place';
import { parseRelaunchPlace, RELAUNCH_PLACE_ENV, WINDOW_RELAUNCH_METHOD } from '../shared/window-relaunch';
import { addHostRequestHandlers } from './hostd-reverse-wiring';
import { registerClaudeCodeUpdateIpc } from './claude-code-update-host';
import { apiHandlers, METHOD_IPC_CHANNELS, openUrlExternally } from './api-handlers';
import { noteClientsChanged, openLocal } from './host-clients';
import { acquireClientLock, acquireHostRole, releaseClientLock, releaseHostLock, setClientFocusHandler, setHostLockHome } from './host-lock';
import { PARKED_METHOD } from '../shared/hostd-protocol';
import { isFrontendOnlyMethod } from '../shared/host-api-split';
import { attachHostdClient, attachIdentity, HostdLinkError, type HostdClient } from './hostd-client';
import { createAppMachines, MACHINES_STATUS_CHANNEL, type AppMachines } from './machines-app';
import { recordHostChannels } from './host-method-table';
import { captureIpcHandle, installForwarders, runHostOpen, DAEMON_PUSH_DROPPED, HOST_LINK_CHANNEL, HOST_OPEN_CHANNEL } from './hostd-methods';
import { bindHostdFocusClient, hostdFocusPlatform } from './hostd-focus';
import { initLogger, log, isLevelEnabled } from './logger';
import { onBlocNavigationAttempt, createBlocNavigationGate, installBlocNavigationGate, blocFrameInfo, registerBlocNavigationIpc, BLOC_NAV_PUSH_CHANNEL } from './bloc-html-guard';

let mainWindow: BrowserWindow | null = null;
/** #1187: what the window verbs act on, filled by registerFrontend; the app serves them to the daemon once attached. */
let frontend: { profiles: BrowserProfilesService; chromeSync: ChromeSyncSettingsService; bloc: BlocNavigationGate } | null = null;
const windowCommands = createWindowCommands({
  send: (channel, payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    mainWindow.webContents.send(channel, payload);
    return true;
  },
});

// The platform seam (src/main/platform/): every subsystem broadcasts, opens
// URLs, reads app paths, etc. through it instead of touching Electron. The
// Electron implementation targets the main window via this live accessor —
// installed at module scope so it is in place before the first store access.
// #456/#458: the windowless host has no window to attach to — its events spool drains anyway (no UI gate); #842: the daemon's « seen » + notifications are its attached client's
initPlatform(ROLE === 'hostd' ? { ...createElectronPlatform(() => null), ...hostdFocusPlatform } : createElectronPlatform(() => mainWindow));


// Wrap ipcMain.handle so any error thrown by a handler is logged with its
// channel before being re-thrown back to the renderer. Without this, a failing
// IPC call surfaces only as a rejected promise in the renderer with no
// main-process trace — exactly the kind of bug that's impossible to diagnose
// from a desktop-launched build.
// Additionally, at `trace` level every call is recorded with its arguments and
// at `debug` every SLOW call is — so a hang or a jank spike can be attributed to
// a specific channel after the fact, instead of needing a live profiler attached
// at the moment it happens.
type IpcHandler = (event: Electron.IpcMainInvokeEvent, ...args: any[]) => unknown;

/** Calls slower than this are always reported (at `debug`), even when per-call
 *  tracing is off: an IPC handler blocking the main process this long is a bug
 *  or a symptom of one, and it's the class that's hardest to catch live. */
const SLOW_IPC_MS = 250;

/** Channels whose args are high-volume or sensitive and must never be spilled
 *  into the log: keystrokes (`pty:write`) would record everything typed,
 *  including secrets pasted into an agent. Their calls are still counted and
 *  timed — only the payload is withheld. */
const NO_ARG_LOG = new Set(['pty:write', 'pty:data', 'secrets:set', 'linear:setApiKey']);

function redactArgs(channel: string, args: unknown[]): unknown {
  if (NO_ARG_LOG.has(channel)) return `<${args.length} arg(s) redacted>`;
  return args;
}

function handle(channel: string, fn: IpcHandler): void {
  ipcMain.handle(channel, async (event, ...args) => {
    const started = Date.now();
    if (isLevelEnabled('trace')) log.trace(`[ipc] → ${channel}`, redactArgs(channel, args));
    try {
      const result = await fn(event, ...args);
      const ms = Date.now() - started;
      if (ms >= SLOW_IPC_MS) log.debug(`[ipc] ${channel} SLOW ${ms}ms`);
      else if (isLevelEnabled('trace')) log.trace(`[ipc] ← ${channel} ${ms}ms`);
      return result;
    } catch (err) {
      // Include the args on failure regardless of level: a failing call's
      // inputs are the single most useful thing for reproducing it, and errors
      // are rare enough that the volume is irrelevant.
      log.error(`[ipc] ${channel} failed after ${Date.now() - started}ms`, err);
      log.error(`[ipc] ${channel} args`, redactArgs(channel, args));
      throw err;
    }
  });
}

const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL;

if (process.platform === 'linux') {
  app.commandLine.appendSwitch('disable-gpu-vsync');
}

// Rig instances chimed on the user's speakers despite their Sound=Silent.
if (shouldMuteAudio(process.env)) app.commandLine.appendSwitch('mute-audio');

// Linux keyring (#389): on a desktop Chromium does not recognise (sway…) safeStorage reports itself
// unavailable and every secret lands in plaintext, even with a Secret Service on the bus. Ask for
// `gnome-libsecret` when an UNLOCKED collection answers — BEFORE `ready`, when Chromium fixes its
// backend. Never in CLI mode (the CLI touches no secrets). The decision is logged once the logger
// exists (the ready handler below); the probe is bounded (shared/password-store.ts, linux-keyring.ts).
const keyringDecision = ORCHESTRA_CLI_MODE
  ? null
  : selectLinuxPasswordStore({
      platform: process.platform,
      env: process.env,
      argv: process.argv,
      hasSwitch: (name) => app.commandLine.hasSwitch(name),
      appendSwitch: (name, value) => app.commandLine.appendSwitch(name, value),
      exportBusAddress: (address) => {
        process.env.DBUS_SESSION_BUS_ADDRESS = address;
      },
      extraScratchDirs: [app.getPath('userData')], // the probe's scratch dir if TMPDIR and $XDG_RUNTIME_DIR are unusable
    });

setKeyringSelectionReason(keyringDecision?.reason ?? null);

// Expose Chrome DevTools Protocol in dev so chrome-devtools-mcp can attach.
// Port is overridable via ORCHESTRA_DEBUG_PORT so a second instance can be
// inspected without colliding with an already-running one already holding 9222.
if (VITE_DEV_SERVER_URL || process.env.ORCHESTRA_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env.ORCHESTRA_DEBUG_PORT || '9222');
  // Electron ≥ rejects CDP websocket handshakes whose Origin isn't allowlisted
  // (403), so chrome-devtools-mcp / any external inspector can't attach without
  // this. Dev-only, gated by the same condition as the port above.
  app.commandLine.appendSwitch('remote-allow-origins', '*');
}

function getMainWindow(): BrowserWindow {
  if (!mainWindow) throw new Error('main window not ready');
  return mainWindow;
}

/** Renderer / GPU crash recovery of the app window (what the in-app host window carried before #462): a dead renderer or a lost GL context is reloaded in place — everything the window holds is rebuildable
 *  from the daemon, agents keep running. Guarded against a reload loop: after 3 crash-triggered reloads in 60 s it stops and leaves the window as-is. A live-but-wedged renderer is only logged. */
function installRendererRecovery(win: BrowserWindow): void {
  let recentReloads: number[] = [];
  const guardedReload = (why: string) => {
    const now = Date.now();
    recentReloads = recentReloads.filter((t) => now - t < 60_000);
    recentReloads.push(now);
    if (recentReloads.length > 3) {
      log.error(`${why}: reload loop (${recentReloads.length} in 60s) — giving up on auto-reload; restart Orchestra manually`);
      return;
    }
    // a small delay lets a system-wide event (OOM killer sweep, GPU reset) settle before a fresh renderer / GPU context is asked for
    setTimeout(() => {
      if (!win.isDestroyed()) {
        log.info(`reloading renderer after ${why}`);
        win.webContents.reload();
      }
    }, 1000);
  };
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return;
    log.error(`renderer process gone: reason=${details.reason} exitCode=${details.exitCode}`);
    guardedReload('renderer crash');
  });
  // the GPU process died: the renderer survives with every GL context lost (black content, live window). Keyed off the app-level `child-process-gone`, type 'GPU'.
  const onGpuGone = (_event: Electron.Event, details: Electron.Details) => {
    if (details.type !== 'GPU' || details.reason === 'clean-exit') return;
    log.error(`gpu process gone: reason=${details.reason} exitCode=${details.exitCode} — recovering renderer GL contexts`);
    guardedReload('gpu crash');
  };
  app.on('child-process-gone', onGpuGone);
  win.on('closed', () => app.off('child-process-gone', onGpuGone));
  win.webContents.on('unresponsive', () => log.error('renderer unresponsive — window may appear black/frozen until it recovers'));
  win.webContents.on('responsive', () => log.info('renderer responsive again'));
}

/** #457 — the window of an app attached to the daemon: no store, no host service. Host channels forward over the link, host pushes land on the same channels, the link state rides `hostd:link`. */
async function createClientWindow(link: HostdClient): Promise<void> {
  Menu.setApplicationMenu(null);
  const windowIcon = path.join(__dirname, '../dist/icon.png');
  const relaunched = relaunchPlace;
  relaunchPlace = null; // only the first window of this process
  if (relaunched) await applyRelaunchPlace(relaunched);
  mainWindow = new BrowserWindow({
    show: !relaunched,
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Orchestra',
    backgroundColor: '#0b0d10',
    autoHideMenuBar: true,
    ...(fs.existsSync(windowIcon) ? { icon: windowIcon } : {}),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  mainWindow.setMenuBarVisibility(false);
  const win = mainWindow;
  if (relaunched) win.showInactive();
  const send = (channel: string, ...args: unknown[]) => {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args);
  };
  // The account login stays in the app: the PTY runs here against the records the daemon owns (read through the forwarded methods).
  const terminals = createClientTerminals({
    call: (m, a) => link.call(m, a),
    startPty, isRunning: ptyIsRunning, stopPty, repaintPty,
    loginShellArgv, accountConfigDir, armLoginWatch, cancelLoginWatch, installLoginBrowserShim,
    hookSocketPath: () => hostSocketPath(),
    closeAccountLogin: (id) => platform.closeAccountLogin(id),
    loginDone: (id) => send('accounts:loginDone', id),
    mkdir: (dir) => fs.promises.mkdir(dir, { recursive: true }),
    openLoginUrl: (id, url, label) => platform.openAccountLoginUrl(id, url, label),
    isClaudeAuthUrl,
    openExternal: (url) => platform.openExternal(url),
    shellName: path.basename(process.env.SHELL || 'bash'),
    pathDelimiter: path.delimiter,
    envPath: process.env.PATH ?? '',
  });
  const focusWindow = { isFocused: () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused(), on: (ev: 'focus' | 'blur', h: () => void) => void (ev === 'focus' ? mainWindow?.on('focus', h) : mainWindow?.on('blur', h)), reveal: () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); } } };
  const showToast = (n: { title: string; body: string }, onClick: () => void) => {
    try {
      const toast = new Notification({ title: n.title, body: n.body, silent: true });
      toast.on('click', onClick);
      toast.show();
    } catch {
      /* notifications unsupported on this platform */
    }
  };
  // ADR 0021: `fleet` is `link` until a Remote machine is configured; what is this computer's own (terminals, profiles, relaunch) stays on `link`
  appMachines?.close();
  appMachines = createAppMachines({
    local: link,
    appVersion: app.getVersion(),
    home: orchestraHome(),
    identity: attachIdentity(orchestraHome()),
    window: { port: focusWindow, toast: showToast },
    onStatus: (all) => mainWindow?.webContents.send(MACHINES_STATUS_CHANNEL, all),
    onRemoved: () => mainWindow?.webContents.reload(),
    log: (m) => log.info(m),
  });
  const fleet = appMachines.link;
  // #846: « Nouvelle version installée » answers about THIS app (vs the daemon's build from the hello); « Relancer » restarts the daemon unit, then relaunches THIS app
  const appLocal: Record<string, (...args: any[]) => unknown> = { appUpdateState: () => appUpdateState(), relaunchInstalled: () => relaunchAppAndDaemon({ updateKind: () => appUpdateState().kind, callDaemon: () => link.call('relaunchInstalled', []), relaunchLocal: relaunchInstalled, log: (m) => log.info(m) }) };
  watchInstalledApp();
  const { forwarded, local } = installForwarders(ipcMain, fleet, METHOD_IPC_CHANNELS, { ...terminals, ...appLocal });
  ipcMain.removeHandler('machines:createScratch');
  ipcMain.handle('machines:createScratch', (_e, machine: string, delegates?: boolean) => fleet.onMachine(machine, 'createScratchWorkspace', [delegates]));
  addHostRequestHandlers({ [WINDOW_RELAUNCH_METHOD]: relaunchThisWindow }); // #1206: the daemon's « Relancer » (phone, CLI)
  log.info(`attached to the daemon: ${forwarded.length} host channel(s) forwarded, ${local.length} terminal channel(s) run in the app`);
  // #1187: the window verbs the daemon forwards (`orchestra profile …`, `panel …`)
  if (frontend) initWindowActions({ ...frontend, commands: windowCommands, login: terminals as unknown as import('./window-actions').LoginActions, accounts: () => link.call('listAccounts', []) as Promise<Array<{ id: string; label?: string }>> });
  // #842: the window's focus + open workspace go to the daemon (its « seen »); the daemon's notifications are shown here and a click goes back through it
  const focusBinding = bindHostdFocusClient(link, focusWindow, showToast);
  ipcMain.removeHandler(METHOD_IPC_CHANNELS.setActiveWorkspace);
  ipcMain.handle(METHOD_IPC_CHANNELS.setActiveWorkspace, (_e, id: string | null) => {
    focusBinding.noteActive(appMachines!.noteActive(id));
    return fleet.call('setActiveWorkspace', [id]);
  });
  // #462: the profils navigateur records are the daemon's — the panel + the service read a mirror of them (refreshed on every (re)attach, kept by the pushes)
  const profiles = createProfilesMirror((m, a) => link.call(m, a));
  bindProfilesMirror(profiles);
  await profiles.refresh().catch((e) => log.warn('browser profiles: could not read the daemon\'s records', e));
  // #1161: the synchro Chrome writes into the profil principal's partition, which lives here. Not awaited: it never holds the window back.
  startChromeSync({ principal: () => effectiveProfileId(undefined, profiles.getProfiles()) }); // no recorded choice = the profil principal (#1160)
  link.onPush((channel, args) => profiles.onPush(channel, args)); // the profiles are this computer's: its own host's records only
  fleet.onPush((channel, args) => {
    // #458: the daemon has no display — it asks THIS app to open a URL / path / login window on its own
    if (channel === HOST_OPEN_CHANNEL) {
      runHostOpen(args, { openUrl: (u) => openUrlExternally(u, 'host-open'), openPath: (p) => openLocal({ kind: 'path', path: p }), openLogin: (id, u, l) => openLocal({ kind: 'account-login', accountId: id, url: u, label: l }), reveal: (p) => openLocal({ kind: 'reveal', path: p }) });
      return;
    }
    if (DAEMON_PUSH_DROPPED.includes(channel)) return;
    // #462: the panels live here, the daemon archives / deletes — a workspace gone from the fleet loses its panel, CDP proxy and agent-browser daemon
    const gone = channel === 'workspace:update' ? ((args[0] as { id?: string; archived?: boolean } | undefined)?.archived ? [(args[0] as { id: string }).id] : []) : channel === 'workspace:removed' ? [args[0] as string] : channel === 'workspaces:removed' ? (args[0] as string[]) : [];
    for (const id of gone) if (typeof id === 'string') destroyPanel(id);
    send(channel, ...args);
  });
  let wasDown = false;
  link.onLink((state) => {
    send(HOST_LINK_CHANNEL, state);
    if (state.state === 'reconnecting') wasDown = true;
    // the daemon is back: everything the window holds is rebuildable from the host, so reload it (agents were running throughout)
    if (state.state === 'attached') void profiles.refresh().catch(() => {});
    if (state.state === 'attached' && wasDown) {
      wasDown = false;
      log.info(`daemon reattached (pid ${state.hostPid}${state.restarted ? ', restarted' : ''}) — reloading the window`);
      if (!win.isDestroyed()) win.webContents.reload();
    }
  });
  // The window is loaded: re-send what is parked in the host (permission / AskUserQuestion) — the attach-time replay lands before any window listens, and a reload wipes it. The renderer de-dupes by requestId.
  const replayParked = () =>
    void fleet.call(PARKED_METHOD, []).then(
      (list) => {
        for (const p of list as Array<{ ch: string; args: unknown[] }>) send(p.ch, ...p.args);
      },
      () => {},
    );
  win.webContents.on('did-finish-load', () => {
    send(HOST_LINK_CHANNEL, link.link());
    send(MACHINES_STATUS_CHANNEL, appMachines!.statuses());
    replayParked();
    setTimeout(replayParked, 1500); // the renderer's store subscribes at module load; a slow first paint gets a second chance
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    void openUrlExternally(url, 'window-open');
    return { action: 'deny' };
  });
  win.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || event.url === 'about:srcdoc') return;
    event.preventDefault();
    log.warn(onBlocNavigationAttempt(event.url, blocFrameInfo(event)));
  });
  win.webContents.on('will-navigate', (event, url) => {
    const current = win.webContents.getURL();
    if (url === current) return;
    if (VITE_DEV_SERVER_URL && url.startsWith(VITE_DEV_SERVER_URL)) return;
    event.preventDefault();
    void openUrlExternally(url, 'will-navigate');
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  installRendererRecovery(win);
  if (VITE_DEV_SERVER_URL) await win.loadURL(VITE_DEV_SERVER_URL);
  else await win.loadFile(path.join(__dirname, '../dist/index.html'));
}

// ---------- The frontend's module-scope registrations (ONCE) ----------
//
// #455: everything below needs a window or a renderer (the panel, profiles, voice, the ipcMain channels). The windowless role never runs it, and it is called exactly once at
// module scope — NOT from the window builder (a second ipcMain.handle THROWS on darwin when `activate` re-creates the window). The host's own channels (the registrar calls)
// stay here until the transport (#457) carries them.
/** #457: the host's ipcMain channels (the METHOD_IPC_CHANNELS table + every host registrar + the two inline bus writes). The app role registers them for its renderer; the daemon role registers the SAME ones with ipcMain captured, then serves them over the attach socket. */
function registerHostChannels(): void {
  recordHostChannels(ipcMain, registerHostChannelsInner); // #904: `/call` reaches the registrars' handlers too (host-method-table.ts)
}
function registerHostChannelsInner(): void {
  // ---------- IPC ----------
  //
  // Every request/response handler lives in the shared table
  // (src/main/api-handlers.ts), keyed by OrchestraAPI member name; here it is
  // wired MECHANICALLY to its historical ipcMain channel, so the renderer and
  // preload are untouched by the extraction.

  for (const [method, channel] of Object.entries(METHOD_IPC_CHANNELS)) {
    const handler = apiHandlers[method as keyof typeof apiHandlers] as (
      ...args: unknown[]
    ) => unknown;
    handle(channel, (_e, ...args) => handler(...args));
  }

  // ── Fleet-bus IPC (#118) — registered ONCE at module top level ───────────────
  //
  // N1 (reviewer, ledger #123): these MUST NOT live in the window builder (createClientWindow), which
  // `app.on('activate')` re-calls when 0 windows exist. On darwin `ipcMain.handle`
  // THROWS on a second registration for the same channel, so a re-registration
  // crashed the app on macOS re-activate. Registering at module scope runs exactly
  // once, and still BEFORE any window / the bus open (module load precedes
  // app.whenReady) — which is what T118.5/D1 require: a down bus must answer
  // `bus:snapshot` with an `available:false` snapshot, never leave it unhandled and
  // blank the pane. The pane's registrar (registerBusPaneIpc) reads getBus()/
  // getLiveSwitches() LAZILY at invoke time, so top-level registration is safe.
  registerBusPaneIpc();
  // #142 — wire the stale-run source so the pane can list workspaces re-parented
  // with --no-restart (store flag `busRunStale`). A LAZY read at snapshot time, so
  // top-level registration is safe (same shape as the counter source seam).
  registerStaleRunSource(listStaleRunWorkspaces);
  // #257 — the fleet Pause UI channels (`pause:*`): ONE read + the three shipped writers, each marked in PAUSE_UI_IPC_CHANNELS. NOT through registerBusPaneIpc() (read-only).
  registerPauseUiIpc();
  registerMemoryBannerIpc(); // #289 — the memory banner's pull channel (ONCE, module scope)
  registerWaveMarksIpc(); // #429 — the Vague endormie marks' pull + Relancer (ONCE, module scope)
  registerAppUpdateIpc(); // « Nouvelle version installée »: pull + relaunch (ONCE, module scope)
  registerClaudeCodeUpdateIpc(); // « Mise à jour disponible » (Claude Code): pull + run + acknowledge (ONCE, module scope)
  registerWatchersIpc(); // #330 — the directory-watcher health pull channel (ONCE, module scope)
  // The switch WRITE, deliberately NOT through registerBusPaneIpc(): that registrar
  // refuses write handlers, so the read-only boundary (T118.4) stays enforced and a
  // settings write cannot be smuggled in as a pane channel. It writes the store
  // ONLY — no run row is touched, which is what makes a mid-wave flip a no-op for
  // runs already in flight (T118.2).
  handle('bus:setSwitches', async (_e, next: Record<string, boolean>) => {
    await setLiveSwitches((next ?? {}) as Record<string, boolean>);
    return getLiveSwitches();
  });

  // #161 — the human's gate RESOLVE, deliberately NOT through registerBusPaneIpc()
  // (that registrar refuses writes): recording the human's ruling is a write, on
  // its own channel like bus:setSwitches. resolveHumanGate() records
  // resolved_by=human and re-wakes the asker via the shared #158 path, then
  // broadcasts the updated open set so the inline row and its « T'attend » row both flip live.
  handle('bus:resolveHumanGate', humanGateResolveHandler);
}

if (ROLE === 'hostd') registerHostChannels();

function registerFrontend(): void {
  const usage = installWindowUsage(ipcMain, METHOD_IPC_CHANNELS, orchestraHome); // #1046 — before every registration below and the forwarders: each window call is counted here, once
  // The embedded browser panel attaches its per-workspace WebContentsView to the
  // main window's content view; give it the same live accessor.
  initBrowserPanels(
    () => mainWindow,
    createBrowserTabsStore({
      file: () => path.join(platform.getUserDataDir(), 'orchestra', 'browser-tabs.json'),
      warn: (m, e) => log.warn(m, e),
    }),
  );

  // Profils navigateur (#400, ADR 0010): the panel's identity resolver + the HUMAN-ONLY profile channels (create / rename /
  // delete / attach). Module scope, ONCE (a second ipcMain.handle THROWS on darwin); the main-window id is read lazily.
  const profilesService = initBrowserProfiles();
  const chromeSyncService = initChromeSyncSettings(); // #1162 — synchro Chrome on/off + sites exclus
  registerWindowCommands({ handle }, windowCommands); // #1187: preferences and command orders, answered by the window

  // Voice dictation (composer mic). Registers its own ipcMain handlers; the
  // feature self-gates on the local STT models existing (voiceAvailable).
  initVoice(() => usage.abandoned('frontend', 'voiceStart'));

  // #462: the app registers ONLY the frontend-only members of the shared table (browser panel, openExternal, getAppVersion, revealLogs, the terminals' first registration …); every host member is
  // forwarded to the daemon by installForwarders (createClientWindow) — the app holds no copy of a host handler.
  for (const [method, channel] of Object.entries(METHOD_IPC_CHANNELS)) {
    if (!isFrontendOnlyMethod(method)) continue;
    const handler = apiHandlers[method as keyof typeof apiHandlers] as (...args: unknown[]) => unknown;
    handle(channel, (_e, ...args) => handler(...args));
  }

  // Bloc HTML navigation (#416): the confirmation is pushed to the app window; only a confirmed id reaches openUrlExternally (the path a link in a reply takes).
  const blocNavGate = createBlocNavigationGate({
    showConfirmation: (req) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(BLOC_NAV_PUSH_CHANNEL, req); },
    clearConfirmation: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(BLOC_NAV_PUSH_CHANNEL, null); },
    open: (req) => void openUrlExternally(req.url, 'bloc-confirm'),
  });
  installBlocNavigationGate(blocNavGate);
  registerBlocNavigationIpc(ipcMain, blocNavGate);
  frontend = { profiles: profilesService, chromeSync: chromeSyncService, bloc: blocNavGate };

  // Frontend-local by design: the native directory picker needs a host window,
  // so it is NOT part of the shared table.
  handle('dialog:pickDir', async () => {
    const res = await dialog.showOpenDialog(getMainWindow(), {
      properties: ['openDirectory'],
      defaultPath: app.getPath('home'), // Electron 43+ otherwise opens in Downloads (#1159)
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

}

if (ROLE === 'app') registerFrontend();

// Special: workspaces:deleteProgress used to be sent to the invoking window
// from the deleteMany handler; the shared table now broadcasts it through the
// platform seam, which reaches this window identically.

// ---------- Lifecycle ----------
// In CLI mode the GUI lifecycle is never wired up — the dynamic import at the
// top of this module handles the command and exits the process.

function shutdownFrontend(): void {
  flushBrowserTabs(); // #393: the debounced tab snapshot must reach disk before the process goes
  flushProfileStorage(); // #400: a profile's cookies are flushed with it, or a sign-in made seconds ago is lost
  stopChromeSync(); // #1161: the panel's change times reach disk
  stopAll();
  void disposeAllEndpoints(); // #395: close each workspace's CDP proxy + its agent-browser daemon
  disposeVoice();
}

function shutdownSubsystems(): void {
  shutdownFrontend();
  hostdBoot?.shutdownHostd(); // the daemon role only: the attach server + every host service (keepers detach). The app role has none.
}

if (!ORCHESTRA_CLI_MODE) {
  // Single-instance guard. Two GUI instances would share the same global event
  // spool dir (~/.orchestra/events) and the same store.json (both keyed off a
  // fixed userData), and each one wipes the events dir on startup and tails
  // every spool. A second launch landing on a live agent's spool resets its
  // `.seq` counter under the first instance's cursor, so the next `stop` arrives
  // with seq=1, is treated as an already-seen duplicate, and is dropped — the
  // status dot then sticks on its last `running`/`idle` value. Refuse to run a
  // second instance: hand our argv to the primary (which focuses its window)
  // and quit before `ready`, so we never open a window or touch shared state.
  //
  // Keyed by userData, so a dev build pointed at a separate userData (and thus a
  // separate events dir) via ORCHESTRA_HOME can still run alongside a packaged
  // app — they take different locks. The CLI path returned above never reaches
  // here; it talks to the running app over the socket and must not take a lock.
  //
  // This is the only backend fence: Orchestra's backend runs exclusively inside
  // the Electron main process, so app-vs-app is the whole hazard space.
  //
  // #455: that fence is now TWO file locks (src/main/host-lock.ts), because Electron's lock would also fence the CLIENT app once a daemon holds it:
  //  - the CLIENT lock — one app window at a time. A second app launch exits and focuses the first (SIGUSR2 to the holder, identity proven by its record).
  //    The windowless role never takes it nor Electron's lock; the app role ALSO keeps Electron's (an older build knows no client lock).
  //  - the HOST lock — ONE record `{pid, startTicks, bootId}` decides host / client / exit (`decideHostRole`). Today an app launch that finds a live host exits
  //    (the client lock already refused a second app); a windowless role that finds a live host exits and never touches the sockets or the store.
  const lockDeps = setHostLockHome(orchestraHome());
  const exitBeforeReady = (why: string): void => {
    log.info(why);
    releaseClientLock(lockDeps);
    app.exit(0);
  };
  const lockFailed = (e: unknown): void => log.warn('host/client lock failed — continuing without it (as before #455)', e);
  if (ozoneRelaunching) {
    // this process already spawned its replacement and is on its way out — it takes no lock the replacement would read as live
  } else if (ROLE === 'app') {
    let gotClient = true;
    try {
      gotClient = acquireClientLock();
    } catch (e) {
      lockFailed(e); // an unwritable home must not stop an app master would have started
    }
    // Electron's own lock stays for the app role ONLY (never the daemon's): a build older than #455 knows no client lock, so this is what still fences a new launch against it.
    if (gotClient && !app.requestSingleInstanceLock()) {
      gotClient = false;
    }
    if (!gotClient) {
      // We lost the race: a primary app already holds the client lock (told to focus its window by SIGUSR2) or Electron's lock (`second-instance`). Exit immediately — `app.exit(0)`,
      // not `app.quit()` — so the lifecycle wiring below never runs and we never reach `ready`, touch the shared store, or wipe the events dir.
      exitBeforeReady('another Orchestra instance is already running — focusing it and exiting');
    } else {
      // #462: the app is only a client. A live host holds the lock → attach; none → start the daemon (unit, else the detached foreground mode) and wait for it to take the lock;
      // nothing startable → no host here, and no fallback that hosts in this process: whenReady shows one line and exits.
      try {
        const d = ensureDaemonForApp({
          appImage: APPIMAGE_PATH,
          lockDeps,
          log: (l) => log.info(l),
          command: APPIMAGE_PATH ? { exec: APPIMAGE_PATH, args: [] } : { exec: process.execPath, args: [app.getAppPath()] },
          expectHostMs: relaunchPlace ? 20_000 : 0,
        });
        if (d.ok) {
          attachAsClient = true;
          ownedDaemon = d.owned ?? null;
          store.setReadOnly('this app is attached to the daemon, which owns store.json'); // #457: before anything can save the never-loaded DEFAULT over the fleet
        } else {
          noDaemonReason = d.why;
          log.error(`no daemon: ${d.why}`);
        }
      } catch (e) {
        noDaemonReason = `the daemon start threw (${e instanceof Error ? e.message : String(e)})`;
        log.error(`no daemon: ${noDaemonReason}`, e);
      }
    }
  } else {
    // The windowless host without its lock could run beside another host (two hosts steal each other's keepers): it exits instead.
    let r: ReturnType<typeof acquireHostRole> | null = null;
    try {
      r = acquireHostRole('hostd', lockDeps);
    } catch (e) {
      log.error('host lock failed — the windowless host will not run without it', e);
    }
    if (!r || r.role !== 'host') exitBeforeReady(r ? `another host is already running (pid ${r.holder?.pid ?? '?'}) — the windowless host exits and touches nothing` : 'no host lock — exiting');
  }
  app.on('quit', () => {
    releaseHostLock(lockDeps);
    releaseClientLock(lockDeps);
  });

  const focusMainWindow = (): void => {
    // A second launch was attempted against this (primary) instance; surface the existing window instead of opening another.
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  };
  setClientFocusHandler(focusMainWindow); // the client lock's SIGUSR2
  app.on('second-instance', focusMainWindow); // Electron's lock's (an older build's launch, and non-Linux)

  // Diagnostics for helper-process deaths (GPU, utility, …). Nothing to
  // recover here — Chromium respawns these itself — but the log line is the
  // only breadcrumb tying a later renderer crash or blank canvas to, say, a
  // GPU process reset that happened seconds earlier.
  app.on('child-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return;
    log.warn(
      `child process gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}${details.name ? ` name=${details.name}` : ''}`,
    );
  });

  app.whenReady().then(async () => {
    initLogger();
    if (keyringDecision) {
      log.info(
        `[secrets] password-store: ${keyringDecision.store ?? 'Chromium default'} — ${keyringDecision.reason}` +
          (keyringDecision.probeMs != null ? ` (probe ${keyringDecision.probeMs} ms)` : '') +
          ` [${keyringDecision.facts}]`,
      );
    }
    try {
      if (ROLE === 'app') {
        // #462: the app hosts nothing. No daemon (none running, none startable) → ONE line, then exit; otherwise attach and show the fleet the daemon holds.
        if (!attachAsClient) {
          const msg = `Orchestra's daemon is not running (${noDaemonReason ?? 'unknown reason'}). Start it with \`orchestra hostd start\`, then reopen the app.`;
          process.stderr.write(`${msg}\n`);
          // ORCHESTRA_NO_AUTOSTART=1 is a rig / CI / headless run: no modal to wait on, the line above and the exit code carry the news
          if (process.env.ORCHESTRA_NO_AUTOSTART !== '1') dialog.showErrorBox('Orchestra', msg);
          releaseClientLock(lockDeps);
          app.exit(1);
          return;
        }
        initBrowserCliHost(); // #395 / #843: the panels live in THIS app — it sweeps agent-browser daemons of an earlier run, owns the CDP seat and answers the daemon's browser calls (bindHostRequestHandlers)
        // #457: attach to the daemon; refused / unreachable → this app can be neither client nor host (the lock is the daemon's): say so and leave.
        try {
          hostdLink = await attachHostdClient({ appVersion: app.getVersion(), ...clientHandshake(app.getVersion(), process.pid, undefined, attachIdentity(orchestraHome())), onUnknownFrame: reverseClientSeam(), onFirstAttachRetry: (err, ms) => log.info(`waiting for the daemon (${Math.round(ms / 1000)} s): ${err.message}`) }); // #846: hello first, nothing forwarded unless the daemon's reply is ok
        } catch (e) {
          const msg = e instanceof HostdLinkError ? e.message : `the daemon does not answer (${e instanceof Error ? e.message : String(e)})`;
          log.warn(`attach to the daemon failed: ${msg}`);
          dialog.showErrorBox('Orchestra', msg);
          releaseClientLock(lockDeps);
          app.exit(0);
          return;
        }
        await createClientWindow(hostdLink);
        log.info('main window ready (client of the daemon)');
        return;
      }
      // The windowless role (ORCHESTRA_ROLE=hostd): the ONLY process that runs the host. Its module is loaded here and nowhere else (grep gate scripts/check-no-app-host.mjs).
      hostdBoot = await import('./hostd');
      await hostdBoot.bootHostd({ attachHandlers: hostdIpc?.handlers ?? null, sealSecrets: keyringDecision?.store === 'gnome-libsecret' });
      log.info('hostd ready (no window)');
    } catch (e) {
      log.error('startup failed', e);
      throw e;
    }
  });

  app.on('window-all-closed', () => {
    log.info('window-all-closed — shutting down');
    setAppQuitting(); // keeper bridges: treat everything from here as detach
    if (!hostdLink) shutdownSubsystems(); // a client never started the host: its quit touches nothing host-side (its link closes at before-quit)
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    // Detach — don't shut down — the structured sessions: mark quitting FIRST
    // so the SDK's exit sweep (win32 stdin.end) and transport closes read as
    // "detach" in the keeper bridge, letting in-flight turns keep running in
    // their detached keepers (keeper-client.ts). Deliberately NO sdkStop here —
    // surviving quit is the feature; shutdownSubsystems stays SDK-free.
    setAppQuitting();
    if (ownedDaemon) {
      try { ownedDaemon.kill('SIGTERM'); } catch { /* already gone */ } // keepers detach on a daemon stop (they outlive it)
      ownedDaemon = null;
    }
    appMachines?.close();
    if (hostdLink) {
      stopAppUpdate();
      hostdLink.close();
      shutdownFrontend();
    } else shutdownSubsystems();
  });

  app.on('activate', () => {
    if (ROLE === 'app' && hostdLink && BrowserWindow.getAllWindows().length === 0) void createClientWindow(hostdLink);
  });
}
