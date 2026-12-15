import { app, BrowserWindow, ipcMain, dialog, Menu, Notification } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { applyLoginEnv } from './login-env';
import { startFanoutLoopReaper } from './fanout-acceptance-wiring.ts';
import { APPIMAGE_PATH } from './app-image';
import { stripProcessLocalEnv } from '../shared/child-env';
import { shouldMuteAudio } from '../shared/audio-mute';
import { processKindFromEnv, type ProcessKind } from '../shared/host-role';
import { setHostSidecarsRole } from './host-sidecars';
import { startDaemonBeforeHosting } from './hostd-autostart';
import { applyCliChromiumQuiet } from '../shared/cli-chromium';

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
  const start = argv[0] === '.' ? 1 : 0;
  return argv[start] === 'cli';
})();

// #455: the role of this process — `hostd` (ORCHESTRA_ROLE=hostd: windowless, runs only the host) or `app` (the window; today also the host).
const ROLE: ProcessKind = processKindFromEnv(process.env);
setHostSidecarsRole(ROLE === 'hostd' ? 'daemon' : 'app'); // #844: `bus-status` says which role hosts the sidecars; the env var is stripped below
// #457 (B2a): the daemon role captures ipcMain so every host channel is served over the attach socket (hostd-host.ts); an app that meets a live daemon is its CLIENT (`hostdLink`, set in whenReady).
const hostdIpc = !ORCHESTRA_CLI_MODE && ROLE === 'hostd' ? captureIpcHandle(ipcMain) : null;
let attachAsClient = false;
let hostdLink: HostdClient | null = null;

if (ORCHESTRA_CLI_MODE) {
  applyCliChromiumQuiet(app, process.env); // #932: no GPU init, no Chromium noise on the CLI's stderr — before `ready`
  const argv = process.argv.slice(1);
  const start = argv[0] === '.' ? 1 : 0;
  // Dynamic import so the GUI path never loads the CLI module. runCli() prints
  // and exits the process itself (0 on success, 1 via fail()).
  void import('../cli')
    .then(({ runCli }) => runCli(argv.slice(start + 1)))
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

// Ozone platform selection. Chromium picks its windowing backend BEFORE this
// script runs, so app.commandLine.appendSwitch('ozone-platform'/'ozone-
// platform-hint', …) is too late to move the browser process off XWayland.
// Worse, appendSwitch('ozone-platform', 'wayland') still propagates the flag
// to the GPU/renderer children, which then target a Wayland surface the
// browser never presents — that mismatch was the actual "white screen on
// Wayland" bug (2d6cbdf), not a driver problem; native Wayland renders fine
// here once selected early (verified on Asahi Fedora + sway, Electron 33).
// And staying on XWayland is what makes HiDPI blurry: the compositor upscales
// X11 buffers on scaled outputs.
// The only channel that reaches Chromium early enough from inside the app is
// ELECTRON_OZONE_PLATFORM_HINT in the parent environment — so decide which
// platform we want, and if the hint inherited at launch disagrees, relaunch
// once with the hint exported. The hint value must be the explicit 'wayland',
// not 'auto': 'auto' resolves to x11 when XDG_SESSION_TYPE is unset (e.g. a
// compositor started from a tty). ORCHESTRA_OZONE=x11|wayland overrides.
// This must run BEFORE the shellEnvSync merge below: the user's rc may export
// ELECTRON_OZONE_PLATFORM_HINT (making us think the hint was present at
// launch when Chromium never saw it), and the decision must reflect the real
// launch-time environment, which for GUI launches has no rc additions.
// #455: the windowless role has no window to place: it wants the `headless` platform (#404 F-B1: without it Chromium exits "Failed to initialize Wayland platform"
// with no display). `appendSwitch('ozone-platform')` is too late for the browser process (see above — measured: the daemon still tried Wayland), so the daemon takes the
// SAME early channel as the app: the hint in the launch environment, relaunching itself once when it is missing (a systemd unit or the foreground mode, #460, sets it and never relaunches).
if (!ORCHESTRA_CLI_MODE && process.platform === 'linux') {
  const override = process.env.ORCHESTRA_OZONE;
  const want =
    ROLE === 'hostd'
      ? 'headless'
      : override === 'x11' || override === 'wayland'
        ? override
        : process.env.WAYLAND_DISPLAY
          ? 'wayland'
          : 'x11';
  const hint = process.env.ELECTRON_OZONE_PLATFORM_HINT;
  // x11 is also the no-hint default, so only relaunch to force it when a
  // conflicting hint (e.g. exported from the user's shell rc) would win.
  const needsRelaunch = want === 'x11' ? hint === 'wayland' : hint !== want; // x11 is the no-hint default; wayland / headless must be the hint itself
  if (needsRelaunch && !process.env.ORCHESTRA_OZONE_RELAUNCHED) {
    process.env.ORCHESTRA_OZONE_RELAUNCHED = '1';
    process.env.ELECTRON_OZONE_PLATFORM_HINT = want;
    try {
      if (APPIMAGE_PATH) {
        // app.relaunch() can't be used here: its relauncher is forked from
        // this process and execs only after we exit — by which point the
        // AppImage's FUSE mount is gone and the relauncher dies (verified:
        // the new instance never appears). Spawn the replacement AppImage
        // ourselves while the mount is still alive, then exit. The brief
        // two-instance overlap is safe — we exit before `ready`, so this
        // instance never opened a window or touched the store.
        spawn(APPIMAGE_PATH, [], {
          detached: true,
          stdio: 'ignore',
          env: process.env as NodeJS.ProcessEnv,
        }).unref();
      } else {
        app.relaunch();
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
// INSTALLED AppImage and exits, so the Run tab silently launches the shipped
// binary instead of the user's worktree. One choke point here covers every
// current and future spawn site. `APPIMAGE_PATH` kept the value for the two
// places that legitimately need it (the relaunch above, the CLI shim).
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
import { flushBrowserTabs, flushProfileStorage, initBrowserPanels } from './browser-panel';
import { initBrowserProfiles } from './browser-profiles-host';
import { createBrowserTabsStore } from './browser-tabs-store';
import { selectLinuxPasswordStore } from './linux-keyring';
import { setKeyringSelectionReason } from './secrets';
import { disposeAllEndpoints, initBrowserCliHost } from './browser-cdp-host';
import { initVoice, disposeVoice } from './voice';
import { store } from './store';
import { getBus, send } from './bus';
import { registerBusPaneIpc, registerStaleRunSource } from './bus-pane';
import { registerWatchersIpc } from './watchers-host';
import { registerPauseUiIpc } from './pause-ui-host';
import { setLiveSwitches, getLiveSwitches } from './bus-settings';
import { registerVagueMarksIpc } from './vague-endormie-host';
import { listStaleRunWorkspaces } from './workspaces';
import { stopAll, startPty, isRunning as ptyIsRunning, stopPty, repaintPty, resizePty, readScrollback } from './pty';
import { createClientTerminals } from './hostd-terminals';
import { clientHandshake } from './hostd-handshake-wiring';
import { reverseClientSeam } from './hostd-reverse-wiring';
import { buildScriptEnv, loginShellArgv } from './scripts';
import { accountConfigDir, armLoginWatch, cancelLoginWatch } from './account-usage';
import { installLoginBrowserShim } from './cli-shim';
import { hostSocketPath } from './hooks-server';
import { isClaudeAuthUrl } from '../shared/accounts';
import { setAppQuitting } from './keeper-client';
import { syncAllRepos } from './repo-sync';
import { humanGateResolveHandler } from './human-gates';
import { registerMemoryBannerIpc } from './memory-banner-host';
import { registerAppUpdateIpc, watchInstalledApp, stopAppUpdate, appUpdateState, relaunchInstalled } from './app-update-host';
import { relaunchAppAndDaemon } from './app-relaunch';
import { registerClaudeCodeUpdateIpc } from './claude-code-update-host';
import { apiHandlers, METHOD_IPC_CHANNELS, openUrlExternally } from './api-handlers';
import { probeDependencies } from './deps';
import { noteClientsChanged, openLocal } from './host-clients';
import { hostBootSweeps, hostPostBoot, hostPreBoot, loadHostState, startHostServices, startRepoSync, stopHostServices } from './host-services';
import { acquireClientLock, acquireHostRole, releaseClientLock, releaseHostLock, setClientFocusHandler, setHostLockHome } from './host-lock';
import { decideRoleAtStart, hostdGate, runHostd } from './hostd';
import { PARKED_METHOD } from '../shared/hostd-protocol';
import { attachHostdClient, HostdLinkError, type HostdClient } from './hostd-client';
import { recordHostChannels } from './host-method-table';
import { captureIpcHandle, installForwarders, runHostOpen, DAEMON_PUSH_DROPPED, HOST_LINK_CHANNEL, HOST_OPEN_CHANNEL } from './hostd-methods';
import { startHostdAttachServer, stopHostdAttachServer } from './hostd-host';
import { bindHostdFocusClient, hostdFocusPlatform } from './hostd-focus';
import { initLogger, log, isLevelEnabled } from './logger';
import { onBlocNavigationAttempt, createBlocNavigationGate, installBlocNavigationGate, blocFrameInfo, registerBlocNavigationIpc, BLOC_NAV_PUSH_CHANNEL } from './bloc-html-guard';

let mainWindow: BrowserWindow | null = null;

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

async function createMainWindow() {
  await loadHostState();

  // Drop the default Electron menu (File/Edit/View/Window/Help). We don't ship
  // any custom menu commands; the strip just eats vertical space.
  Menu.setApplicationMenu(null);

  // Window/taskbar icon (Linux WMs read it from the window, not the package).
  // Lives in dist/ (vite copies public/); absent in dev before a first build.
  const windowIcon = path.join(__dirname, '../dist/icon.png');
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Orchestra',
    backgroundColor: '#0b0d10',
    autoHideMenuBar: true,
    ...(fs.existsSync(windowIcon) ? { icon: windowIcon } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.setMenuBarVisibility(false);
  // #458: the desktop client attached — re-raise what was parked across a restart. (A closed window is no longer a client: `canBroadcast` reads it live.)
  mainWindow.webContents.once('did-finish-load', () => noteClientsChanged());

  // The host (#455): the bus, then every fleet mechanism — the SAME list the windowless role runs (src/main/host-services.ts). The window above already exists,
  // so a bus failure can still be shown (`bus:unavailable`) and a session started from it finds the hooks socket bound.
  await startHostServices();

  // NOTE: these two handlers are independent and NOT deduped against each
  // other. A `target="_blank"` click normally routes only through the
  // window-open handler, but any gesture that falls back to a same-frame
  // navigation reaches `will-navigate` as well — and then ONE click opens the
  // URL TWICE. The `origin` tags below exist to make that visible in the log:
  // two `[open-url]` lines for one click means the duplication is here; one
  // line means it is below us (see openUrlExternally's comment).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openUrlExternally(url, 'window-open');
    return { action: 'deny' };
  });

  // Bloc HTML (#415): a sub-frame of the app window is a model-written bloc — it never navigates (UX guard since D5: #416 asks the human first).
  mainWindow.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || event.url === 'about:srcdoc') return;
    event.preventDefault();
    log.warn(onBlocNavigationAttempt(event.url, blocFrameInfo(event)));
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const current = mainWindow?.webContents.getURL() ?? '';
    if (url === current) return;
    if (VITE_DEV_SERVER_URL && url.startsWith(VITE_DEV_SERVER_URL)) return;
    event.preventDefault();
    void openUrlExternally(url, 'will-navigate');
  });

  // Renderer/GPU crash recovery. Two distinct "the window went black" failure
  // modes are handled here, because they log and recover differently:
  //
  //  1. render-process-gone — the renderer PROCESS died (OOM SIGKILL, segfault).
  //     Chromium leaves its white "sad tab" page until the user quits and
  //     relaunches by hand.
  //  2. GPU-process crash — the renderer JS stays ALIVE but every WebGL/canvas
  //     context in the page is lost at once (they all share the one GPU
  //     process), and the compositor can leave a BLACK content surface with the
  //     window chrome still painted. This mode logs NOTHING today: the observed
  //     black-screen reports have no render-process-gone line and no Crashpad
  //     dump, i.e. no process died — a live renderer painting black. A stack of
  //     ~40 mounted xterm WebGL contexts (one per open workspace) is the likely
  //     GPU-process stressor; the pane-mount LRU cap in the renderer bounds that,
  //     and reloading re-establishes the GL contexts here.
  //
  // Everything the renderer holds is rebuildable from main (store hydration, a
  // fresh xterm that repaints via `claude --continue`, live event
  // resubscription), so a reload restores a working UI in place — agents keep
  // running throughout; pty.ts retains undeliverable output while the window
  // can't receive. Guard against a reload loop (reload → same heavy state →
  // crash again): after 3 crash-triggered reloads in 60s, stop and leave the
  // window as-is rather than thrash.
  let recentReloads: number[] = [];
  const guardedReload = (why: string) => {
    const now = Date.now();
    recentReloads = recentReloads.filter((t) => now - t < 60_000);
    recentReloads.push(now);
    if (recentReloads.length > 3) {
      log.error(
        `${why}: reload loop (${recentReloads.length} in 60s) — giving up on auto-reload; restart Orchestra manually`,
      );
      return;
    }
    // Small delay so a system-wide event (OOM killer sweep, GPU reset) settles
    // before we ask Chromium to spin up a fresh renderer / GPU context.
    setTimeout(() => {
      const w = mainWindow;
      if (w && !w.isDestroyed()) {
        log.info(`reloading renderer after ${why}`);
        w.webContents.reload();
      }
    }, 1000);
  };

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') return;
    log.error(
      `renderer process gone: reason=${details.reason} exitCode=${details.exitCode}`,
    );
    guardedReload('renderer crash');
  });

  // GPU-process crash: the renderer survives but its GL contexts are gone, which
  // is the "black content, live window" signature. The deprecated
  // `gpu-process-crashed` event is gone from this Electron's typings, so we key
  // off the app-level `child-process-gone` with type 'GPU'. Reloading the window
  // makes the renderer re-establish its WebGL contexts against the freshly
  // respawned GPU process. (A second, diagnostic-only child-process-gone handler
  // outside createMainWindow logs every helper death; this one recovers.)
  const onGpuGone = (_event: Electron.Event, details: Electron.Details) => {
    if (details.type !== 'GPU' || details.reason === 'clean-exit') return;
    log.error(
      `gpu process gone: reason=${details.reason} exitCode=${details.exitCode} — recovering renderer GL contexts`,
    );
    guardedReload('gpu crash');
  };
  app.on('child-process-gone', onGpuGone);
  mainWindow.on('closed', () => app.off('child-process-gone', onGpuGone));

  // A renderer that is ALIVE but wedged (event loop blocked, or a GPU stall that
  // never surfaces as a crash) paints nothing new — another route to a black
  // window. We can't safely auto-reload here (a reload would discard an
  // in-progress operation), but logging the transition turns a silent "it went
  // black" into a dated, diagnosable event; if `responsive` never follows an
  // `unresponsive`, that IS the black-screen occurrence.
  mainWindow.webContents.on('unresponsive', () => {
    log.error('renderer unresponsive — window may appear black/frozen until it recovers');
  });
  mainWindow.webContents.on('responsive', () => {
    log.info('renderer responsive again');
  });

  await hostBootSweeps(); // before the renderer fetches the list: no ghost rows
  if (VITE_DEV_SERVER_URL) {
    await mainWindow.loadURL(VITE_DEV_SERVER_URL);
  } else {
    await mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  // Agents that were running when Orchestra last exited are NOT relaunched
  // here. Startup used to resume every one of them headlessly, which meant a
  // restart with many live workspaces immediately spawned that many `claude
  // --continue` processes, each reloading a full session. Instead the agent
  // starts the first time the user opens the workspace (its SDK session
  // resumes the stored `sdkSessionId`), so the conversation still picks up
  // where it left off — just on demand.

  startRepoSync(); // base-branch sync, host state; the window's focus below re-triggers it
  mainWindow.on('focus', () => {
    void syncAllRepos().catch((e) => log.warn('syncAllRepos (focus) failed', e));
  });
}

/** The windowless role's boot (`ORCHESTRA_ROLE=hostd`, #455): the host and nothing else — the same list the app role runs around its window. */
async function bootWindowless(): Promise<void> {
  await runHostd({
    // #457: the daemon serves its host channels to the attached app once the hooks socket is ours
    afterSocketBound: async () => {
      if (hostdIpc) await startHostdAttachServer(hostdIpc.handlers);
    },
  }); // #456: preflight + the same host list + socket-bound wait (src/main/hostd.ts)
}

function getMainWindow(): BrowserWindow {
  if (!mainWindow) throw new Error('main window not ready');
  return mainWindow;
}

/** #457 — the window of an app attached to the daemon: no store, no host service. Host channels forward over the link, host pushes land on the same channels, the link state rides `hostd:link`. */
async function createClientWindow(link: HostdClient): Promise<void> {
  Menu.setApplicationMenu(null);
  const windowIcon = path.join(__dirname, '../dist/icon.png');
  mainWindow = new BrowserWindow({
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
  const send = (channel: string, ...args: unknown[]) => {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args);
  };
  // Run script / nvim / account login stay in the app: the PTY runs here against the records the daemon owns (read through the forwarded methods).
  const terminals = createClientTerminals({
    call: (m, a) => link.call(m, a),
    startPty, isRunning: ptyIsRunning, stopPty, repaintPty, resizePty, readScrollback,
    buildScriptEnv, loginShellArgv, accountConfigDir, armLoginWatch, cancelLoginWatch, installLoginBrowserShim,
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
  // #846: « Nouvelle version installée » answers about THIS app (vs the daemon's build from the hello); « Relancer » restarts the daemon unit, then relaunches THIS app
  const appLocal: Record<string, (...args: any[]) => unknown> = { appUpdateState: () => appUpdateState(), relaunchInstalled: () => relaunchAppAndDaemon({ updateKind: () => appUpdateState().kind, callDaemon: () => link.call('relaunchInstalled', []), relaunchLocal: relaunchInstalled, log: (m) => log.info(m) }) };
  watchInstalledApp();
  const { forwarded, local } = installForwarders(ipcMain, link, METHOD_IPC_CHANNELS, { ...terminals, ...appLocal });
  log.info(`attached to the daemon: ${forwarded.length} host channel(s) forwarded, ${local.length} terminal channel(s) run in the app`);
  // #842: the window's focus + open workspace go to the daemon (its « seen »); the daemon's notifications are shown here and a click goes back through it
  const focusBinding = bindHostdFocusClient(
    link,
    { isFocused: () => !win.isDestroyed() && win.isFocused(), on: (ev, h) => void (ev === 'focus' ? win.on('focus', h) : win.on('blur', h)), reveal: () => { if (!win.isDestroyed()) { win.show(); win.focus(); } } },
    (n, onClick) => {
      try {
        const toast = new Notification({ title: n.title, body: n.body, silent: true });
        toast.on('click', onClick);
        toast.show();
      } catch {
        /* notifications unsupported on this platform */
      }
    },
  );
  ipcMain.removeHandler(METHOD_IPC_CHANNELS.setActiveWorkspace);
  ipcMain.handle(METHOD_IPC_CHANNELS.setActiveWorkspace, (_e, id: string | null) => {
    focusBinding.noteActive(id);
    return link.call('setActiveWorkspace', [id]);
  });
  link.onPush((channel, args) => {
    // #458: the daemon has no display — it asks THIS app to open a URL / path / login window on its own
    if (channel === HOST_OPEN_CHANNEL) {
      runHostOpen(args, { openUrl: (u) => openUrlExternally(u, 'host-open'), openPath: (p) => openLocal({ kind: 'path', path: p }), openLogin: (id, u, l) => openLocal({ kind: 'account-login', accountId: id, url: u, label: l }), reveal: (p) => openLocal({ kind: 'reveal', path: p }) });
      return;
    }
    if (DAEMON_PUSH_DROPPED.includes(channel)) return;
    send(channel, ...args);
  });
  let wasDown = false;
  link.onLink((state) => {
    send(HOST_LINK_CHANNEL, state);
    if (state.state === 'reconnecting') wasDown = true;
    // the daemon is back: everything the window holds is rebuildable from the host, so reload it (agents were running throughout)
    if (state.state === 'attached' && wasDown) {
      wasDown = false;
      log.info(`daemon reattached (pid ${state.hostPid}${state.restarted ? ', restarted' : ''}) — reloading the window`);
      if (!win.isDestroyed()) win.webContents.reload();
    }
  });
  // The window is loaded: re-send what is parked in the host (permission / AskUserQuestion) — the attach-time replay lands before any window listens, and a reload wipes it. The renderer de-dupes by requestId.
  const replayParked = () =>
    void link.call(PARKED_METHOD, []).then(
      (list) => {
        for (const p of list as Array<{ ch: string; args: unknown[] }>) send(p.ch, ...p.args);
      },
      () => {},
    );
  win.webContents.on('did-finish-load', () => {
    send(HOST_LINK_CHANNEL, link.link());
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
  if (VITE_DEV_SERVER_URL) await win.loadURL(VITE_DEV_SERVER_URL);
  else await win.loadFile(path.join(__dirname, '../dist/index.html'));
}

// ---------- The frontend's module-scope registrations (ONCE) ----------
//
// #455: everything below needs a window or a renderer (the panel, profiles, voice, the ipcMain channels). The windowless role never runs it, and it is called exactly once at
// module scope — NOT from createMainWindow (a second ipcMain.handle THROWS on darwin when `activate` re-creates the window). The host's own channels (the registrar calls)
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
  // N1 (reviewer, ledger #123): these MUST NOT live in createMainWindow(), which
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
  registerVagueMarksIpc(); // #429 — the Vague endormie marks' pull + Relancer (ONCE, module scope)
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
  // broadcasts the updated open set so surface A and surface B both flip live.
  handle('bus:resolveHumanGate', humanGateResolveHandler);
}

if (ROLE === 'hostd') registerHostChannels();

function registerFrontend(): void {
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
  initBrowserProfiles(() => mainWindow?.webContents.id ?? null);

  // Voice dictation (composer mic). Registers its own ipcMain handlers; the
  // feature self-gates on the local STT models existing (voiceAvailable).
  initVoice();

  registerHostChannels();
  // Bloc HTML navigation (#416): the confirmation is pushed to the app window; only a confirmed id reaches openUrlExternally (the path a link in a reply takes).
  const blocNavGate = createBlocNavigationGate({
    showConfirmation: (req) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(BLOC_NAV_PUSH_CHANNEL, req); },
    clearConfirmation: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(BLOC_NAV_PUSH_CHANNEL, null); },
    open: (req) => void openUrlExternally(req.url, 'bloc-confirm'),
  });
  installBlocNavigationGate(blocNavGate);
  registerBlocNavigationIpc(ipcMain, blocNavGate);

  // Frontend-local by design: the native directory picker needs a host window,
  // so it is NOT part of the shared table.
  handle('dialog:pickDir', async () => {
    const res = await dialog.showOpenDialog(getMainWindow(), {
      properties: ['openDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  });

}

if (ROLE === 'app') registerFrontend();

// Special: workspaces:deleteProgress used to be sent to the invoking window
// from the deleteMany handler; the shared table now broadcasts it through the
// platform seam, which reaches this window identically.

// ---------- Dependency Check ----------

async function checkDependencies(): Promise<void> {
  // Feeds the Electron-native startup warning dialog.
  const status = await probeDependencies();
  if (status.messages.length > 0) {
    await dialog
      .showMessageBox({
        type: 'warning',
        title: 'Missing Dependencies',
        message: 'Orchestra requires the following tools:',
        detail: status.messages.join('\n\n'),
        buttons: ['Continue Anyway', 'Quit'],
        defaultId: 1,
      })
      .then(({ response }) => {
        if (response === 1) {
          app.quit();
        }
      });
  }
}

// ---------- Lifecycle ----------
// In CLI mode the GUI lifecycle is never wired up — the dynamic import at the
// top of this module handles the command and exits the process.

function shutdownFrontend(): void {
  flushBrowserTabs(); // #393: the debounced tab snapshot must reach disk before the process goes
  flushProfileStorage(); // #400: a profile's cookies are flushed with it, or a sign-in made seconds ago is lost
  stopAll();
  void disposeAllEndpoints(); // #395: close each workspace's CDP proxy + its agent-browser daemon
  disposeVoice();
}

function shutdownSubsystems(): void {
  shutdownFrontend();
  void stopHostdAttachServer();
  stopHostServices();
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
      try {
        // #461: fleetHost 'daemon' and no live host → start the daemon first (it takes the lock), so the line below reads « client »
        startDaemonBeforeHosting({ fleetHost: store.readFleetHostSync(), appImage: APPIMAGE_PATH, lockDeps, log: (l) => log.info(l) });
      } catch (e) {
        log.warn('daemon autostart threw — the app hosts', e);
      }
      try {
        const r = acquireHostRole('app', lockDeps);
        decideRoleAtStart(undefined, r.role); // #456: fleetHost + the lock verdict, logged (the app steps aside for a live daemon, hosts itself otherwise)
        if (r.role === 'client') {
          // A live host that is not this window (a daemon): this app is its CLIENT (#457) — it attaches in whenReady and hosts nothing.
          attachAsClient = true;
          store.setReadOnly('this app is attached to the daemon, which owns store.json'); // #457: before anything can save the never-loaded DEFAULT over the fleet
          log.info(`a host is already running (pid ${r.holder?.pid ?? '?'}) — this app attaches to it as a client`);
        } else if (r.role === 'exit') {
          exitBeforeReady('the host lock refused this app — exiting');
        }
      } catch (e) {
        lockFailed(e);
      }
    }
  } else {
    // The windowless host without its lock could run beside another host (two hosts steal each other's keepers): it exits instead.
    let r: ReturnType<typeof acquireHostRole> | null = null;
    try {
      const refused = hostdGate(); // #456: fleetHost='app' ⇒ this daemon never runs (exit 78), before it touches the lock
      if (refused !== null) { releaseClientLock(lockDeps); app.exit(refused); }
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
      // #395 / #843: the panels live in THIS app whichever host it has — it sweeps agent-browser daemons of an earlier run, owns the CDP seat and answers the daemon's browser calls (bindHostRequestHandlers)
      if (ROLE === 'app') initBrowserCliHost();
      // Dependency probing spawns subshells; don't make the user wait at a blank screen for it. Frontend only (it pops a native dialog).
      if (ROLE === 'app' && attachAsClient) {
        // #457: attach to the daemon; refused / unreachable → this app can be neither client nor host (the lock is the daemon's): say so and leave.
        try {
          hostdLink = await attachHostdClient({ appVersion: app.getVersion(), ...clientHandshake(app.getVersion()), onUnknownFrame: reverseClientSeam(), onFirstAttachRetry: (err, ms) => log.info(`waiting for the daemon (${Math.round(ms / 1000)} s): ${err.message}`) }); // #846: hello first, nothing forwarded unless the daemon's reply is ok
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
      if (ROLE === 'app') void checkDependencies().catch((e) => log.warn('checkDependencies failed', e));
      // The host's pre-window steps (CLI shim, keeper runtime): an early agent session must find them in place.
      hostPreBoot();
      if (ROLE === 'app') await createMainWindow();
      else await bootWindowless();
      // The host's post-boot steps: seal secrets, reconcile keepers, loop scan, CLI shim. After the store is loaded (loadHostState).
      hostPostBoot(keyringDecision?.store === 'gnome-libsecret');
      log.info(ROLE === 'app' ? 'main window ready' : 'hostd ready (no window)');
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
    if (hostdLink) {
      stopAppUpdate();
      hostdLink.close();
      shutdownFrontend();
    } else shutdownSubsystems();
  });

  app.on('activate', () => {
    if (ROLE === 'app' && BrowserWindow.getAllWindows().length === 0) void (hostdLink ? createClientWindow(hostdLink) : createMainWindow());
  });
}
