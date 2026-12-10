import { app, BrowserWindow, ipcMain, dialog, Menu } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { shellEnvSync } from 'shell-env';
import { startFanoutLoopReaper } from './fanout-acceptance-wiring.ts';
import { APPIMAGE_PATH } from './app-image';
import { stripProcessLocalEnv } from '../shared/child-env';
import { shouldMuteAudio } from '../shared/audio-mute';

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

if (ORCHESTRA_CLI_MODE) {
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
if (!ORCHESTRA_CLI_MODE && process.platform === 'linux') {
  const override = process.env.ORCHESTRA_OZONE;
  const want =
    override === 'x11' || override === 'wayland'
      ? override
      : process.env.WAYLAND_DISPLAY
        ? 'wayland'
        : 'x11';
  const hint = process.env.ELECTRON_OZONE_PLATFORM_HINT;
  // x11 is also the no-hint default, so only relaunch to force it when a
  // conflicting hint (e.g. exported from the user's shell rc) would win.
  const needsRelaunch = want === 'wayland' ? hint !== 'wayland' : hint === 'wayland';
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
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('npm_')) delete process.env[key];
  }
  try {
    Object.assign(process.env, shellEnvSync());
  } catch {
    // shell-env already falls back internally; ignore any unexpected failure.
  }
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
import { reencryptInBackground, setKeyringSelectionReason } from './secrets';
import { disposeAllEndpoints, initBrowserCliHost } from './browser-cdp-host';
import { initVoice, disposeVoice } from './voice';
import { store } from './store';
import { sweepAgentTmpDirs } from './agent-tmpdir';
import { initBus, closeBus, busPath, getBus, send, expireAllOrphanedAsks } from './bus';
import { registerBusPaneIpc, registerStaleRunSource } from './bus-pane';
import { pushWatchersToRenderer, stopAllWatchers } from './watchers';
import { registerWatchersIpc } from './watchers-host';
import { reconcilePauseUi, registerPauseUiIpc, startPauseUiWatcher, stopPauseUiWatcher } from './pause-ui-host';
import { setLiveSwitches, getLiveSwitches } from './bus-settings';
import {
  startBusWake,
  stopBusWake,
  setWakeRoster,
  setWakeRosterEntry,
  setWakeKeeperResident,
  setWakeDeliver,
  setWakeSwitchReader,
  setAskGateSwitchReader,
  readWaitingReaders,
} from './bus-wake';
import { busSwitch } from './bus-runs';
import {
  startBusLiveness,
  stopBusLiveness,
  setLivenessRoster,
  setLivenessWaiting,
  setLivenessReleased,
  readReleasedReaders,
} from './bus-liveness';
import { buildLivenessRoster } from './bus-liveness-roster';
import { configureTurnErrorRetry, startTurnErrorRetry } from './turn-error-retry';
import { coordinatorOf as coordinatorOfWs } from '../shared/run-position';
import { sdkStartAndDeliver } from './sdk-delivery';
import { wakeRosterEntry } from './wake-roster';
import { startRelanceHost, stopRelance } from './relance-host';
import { registerVagueMarksIpc, startVagueEndormieHost, stopVagueEndormie } from './vague-endormie-host';
import { pauseRefusal } from './pause-gate';
import {
  ensureRoot,
  pruneOrphanedWorkspaces,
  resolveWaveRunId,
  listStaleRunWorkspaces,
  startRunsForParentlessWorkspaces,
  startRunsForOwnerWorkspaces,
  reconcileRunClosureAtStart,
} from './workspaces';
import { stopAll } from './pty';
import { startHooksServer, stopHooksServer } from './hooks-server';
import { startAccesMobileHost, stopAccesMobileHost } from './acces-mobile-host';
import { startSlackBotHost, stopSlackBotHost } from './slack-host';
import { installCliShim, installAgentCliShim, installAgentGuiLaunchShims } from './cli-shim';
import {
  installKeeper,
  listLiveKeepers,
  killKeeper,
  probeKeeper,
  setAppQuitting,
  onMemoryKill,
  onMemorySoft,
  drainAllMemNotices,
  sweepScopeNet,
  primeCapStates,
} from './keeper-client';
import { startMemoryNotices } from './memory-notice';
import { sendGated } from './memory-notice-bus';
import { sdkEmitMemNotice, sdkPatchWorkspace } from './agent-sdk';
import { restoreRunningFromKeeper, setTurnStartObserver } from './activity';
import { startPauseTrap, stopPauseTrap } from './pause-trap';
import { buildPauseTrapDeps, makeTurnStartObserver } from './pause-trap-host';
import { startEventsSpool, stopEventsSpool } from './events-spool';
import { setVeilleReliquatPort, startHibernationSweeper, stopHibernationSweeper } from './hibernation.ts';
import { productionVeilleReliquatPort } from './veille-reliquats-host.ts';
import { startLoopScan, stopLoopScan } from './loop-scan';
import { startUsagePolling, stopUsagePolling } from './usage';
import { startAccountUsagePolling, stopAccountUsagePolling } from './account-usage';
import { seedAccountInheritDefaults, syncAllAccountsInheritance } from './account-inherit';
import { closeAllSandboxConnections } from './transport/sandbox-manager';
import { startSandboxAutoBackup } from './sandbox-import';
import { primeLocalSyncStates, syncAllRepos } from './repo-sync';
import { startPromptQueueFlusher, stopPromptQueueFlusher } from './prompt-queue';
import { reconcileParkedCounts, startInboxWatcher, stopInboxWatcher } from './inbox-tray';
import {
  resolveHumanGate,
  startHumanGatesWatcher,
  stopHumanGatesWatcher,
  reconcileHumanGates,
} from './human-gates';
import {
  startSessionWatchdog,
  stopSessionWatchdog,
  setBootWedgeRunResolver,
} from './session-watchdog';
import { reapKeepersNow, startResourceMonitor, stopResourceMonitor } from './resource-monitor';
import { startDockerSweep, stopDockerSweep } from './docker-sweep-host';
import { setMemoryGuardSettingsReader, startMemoryGuard, stopMemoryGuard } from './memory-guard';
import { livenessSilencedByAdmission, startAdmission, stopAdmission } from './admission';
import { startDockerHold, stopDockerHold } from './docker-hold-host';
import { startMemoryPause, stopMemoryPause } from './pause-memory-host';
import { keeperResident } from './admission-wake';
import { startMemoryAlert, stopMemoryAlert } from './memory-alert-host';
import { registerMemoryBannerIpc, startMemoryBanner, stopMemoryBanner } from './memory-banner-host';
import { registerAppUpdateIpc, startAppUpdate, stopAppUpdate } from './app-update-host';
import { registerClaudeCodeUpdateIpc, startClaudeCodeUpdate, stopClaudeCodeUpdate } from './claude-code-update-host';
import { bootFallbackKills } from '../shared/resource-monitor';
import { sweepStaleSelfTuneRuns } from './self-tune';
import { apiHandlers, METHOD_IPC_CHANNELS, openUrlExternally } from './api-handlers';
import { probeDependencies } from './deps';
import { initLogger, log, isLevelEnabled } from './logger';
import { PARKED_METHOD } from '../shared/hostd-protocol';
import { attachHostdClient, defaultAttachSocketPath, hostdSocketPresent, HostdLinkError, type HostdClient } from './hostd-client';
import { captureIpcHandle, installForwarders, runHostOpen, HOST_LINK_CHANNEL, HOST_OPEN_CHANNEL } from './hostd-methods';
import { startHostdAttachServer, stopHostdAttachServer } from './hostd-host';
import { onBlocNavigationAttempt, createBlocNavigationGate, installBlocNavigationGate, blocFrameInfo, registerBlocNavigationIpc, BLOC_NAV_PUSH_CHANNEL } from './bloc-html-guard';

let mainWindow: BrowserWindow | null = null;

// #457 (B2a, ADR 0013). The daemon role (ORCHESTRA_ROLE=hostd, #456) runs the SAME registrars as the app, with `ipcMain.handle` captured: every host channel then answers over the attach socket
// (hostd-host.ts) instead of to a window. Installed before the first registration below. The app role is untouched.
const hostdIpc = !ORCHESTRA_CLI_MODE && process.env.ORCHESTRA_ROLE === 'hostd' ? captureIpcHandle(ipcMain) : null;
// The app is a CLIENT of the daemon when its attach socket exists (confirmed by the attach itself in whenReady). A client never takes Electron's single-instance lock: the daemon holds it, and the
// client lock is the attach socket's own (one attached app at a time — a second launch is refused with a message).
const hostdSocket = defaultAttachSocketPath(orchestraHome());
const maybeClient = !ORCHESTRA_CLI_MODE && !hostdIpc && hostdSocketPresent(hostdSocket);
/** The live daemon link when this app runs as a client (set in whenReady); null = the app hosts the fleet itself. */
let hostdLink: HostdClient | null = null;

// The platform seam (src/main/platform/): every subsystem broadcasts, opens
// URLs, reads app paths, etc. through it instead of touching Electron. The
// Electron implementation targets the main window via this live accessor —
// installed at module scope so it is in place before the first store access.
initPlatform(createElectronPlatform(() => mainWindow));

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
  await store.load();
  // Seed default inheritance for any account that has none, then materialize
  // every account's selection into its login dir (symlinks + MCP merge) so an
  // alternate login starts with the user's global config in place. Best-effort:
  // never block startup on it.
  await seedAccountInheritDefaults().catch((err) =>
    log.warn('account-inherit: seeding failed', err),
  );
  void syncAllAccountsInheritance({ caller: 'boot' });
  await ensureRoot();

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

  // THE BUS OPENS *AFTER* THE WINDOW, AND ITS FAILURE NEVER BLOCKS BOOT.
  // The order is deliberate (LEAD ruling D1, ledger #122): an unread subsystem
  // may not brick a working app, so agents/keepers/PTYs stay reachable even
  // with no bus. Do not "fix" this back to a fatal pre-window open.
  // Load-bearing consequence: initBus() now runs alongside a LIVE renderer that
  // can start agent sessions, so the moment a later ticket (#115–#121) makes a
  // subsystem READ the bus, that reader must tolerate `getBus() === null`.
  //
  // Still a real gate, not a best-effort shrug: it CONSTRUCTS a Database
  // (better-sqlite3 defers its native load, so `require()` succeeds under the
  // WRONG ABI and would log a confident false "bus ready" — spike #109's
  // headline trap), and a failure is logged loudly AND broadcast so the UI can
  // show "bus unavailable" (#118 renders it properly).
  //
  // SCOPE: opening the DB is ALL this does. Nothing reads or writes it yet.
  // The pane's READ-ONLY IPC and the switch-write handler are registered at
  // MODULE TOP LEVEL (see the bus-IPC block after the METHOD_IPC_CHANNELS loop),
  // not here. That satisfies the "registered before the open attempt, and
  // unconditionally" requirement (module load precedes any window) AND fixes N1
  // (reviewer, ledger #123): `createMainWindow()` is re-called by
  // `app.on('activate')` when 0 windows exist, and on darwin a second
  // `ipcMain.handle` for an already-registered channel THROWS — a re-registration
  // here crashed the app on macOS re-activate. Top-level registration runs once.
  try {
    const version = initBus();
    log.info(`bus: opened ${busPath()} (schema v${version})`);
    // #187 boot backfill: close asks/gates already orphaned by a workspace
    // deleted before this fix (e.g. the cross-fleet question that re-wakes its
    // recipient every boot). A live workspace's ask is left untouched; a
    // non-workspace asker id (host-…/default/run anchor) is excluded by shape.
    try {
      const db = getBus();
      // `store.loadedFromDisk` GATES this destructive pass: an absent/corrupt
      // store.json falls back to EMPTY defaults, under which EVERY live asker reads
      // "deleted" and the backfill would close alive workspaces' asks/gates (F1).
      // Not a "0 workspaces" proxy — a genuinely-empty store reads the same.
      if (db && !store.loadedFromDisk) {
        log.warn(
          'bus: skipping #187 orphaned-ask backfill — store was not loaded from disk (empty/corrupt fallback); would misread live askers as deleted',
        );
      } else if (db) {
        const r = expireAllOrphanedAsks(db, (id) => !!store.getWorkspace(id), store.loadedFromDisk);
        if (r.questions || r.gates) {
          log.info(
            `bus: expired ${r.questions} orphaned question(s) + ${r.gates} gate(s) from ${r.askers.length} deleted asker(s)`,
          );
        }
      }
    } catch (e) {
      log.warn('bus: orphaned-ask backfill failed', e);
    }
    // #433: a top-level workspace without a run (created before this build) gets its mission BEFORE any
    // session starts; sessions are never restarted — each resolves its run per call (ADR 0008).
    if (store.loadedFromDisk) await startRunsForParentlessWorkspaces().catch((e) => log.warn('bus: top-level run migration failed', e));
    // #434: owners that have a parent (promoted OPS, a plain parent of pre-#434 children) get their vague, parents first.
    if (store.loadedFromDisk) await startRunsForOwnerWorkspaces().catch((e) => log.warn('bus: owner run migration failed', e));
    if (store.loadedFromDisk) try { reconcileRunClosureAtStart(); } catch (e) { log.warn('bus: run closure reconcile failed', e); } // #437
    try { startFanoutLoopReaper(); } catch (e) { log.warn('fanout: the dead-loop reaper did not start', e); } // #788: a loop killed without its own release is ended by the host (at start, then every 10 min)
  } catch (e) {
    log.error(`bus: FAILED to open ${busPath()} — the fleet bus is unavailable`, e);
    // Best-effort surface for the renderer; never let the notification itself
    // become the thing that breaks boot.
    try {
      mainWindow?.webContents.send('bus:unavailable', {
        path: busPath(),
        error: e instanceof Error ? e.message : String(e),
      });
    } catch {
      /* the UI may not be listening yet — the log line above is the record */
    }
  }

  // Hook server must be ready before any agent session starts: its claude inherits
  // ORCHESTRA_SOCK from buildSdkEnv (and the Run/nvim PTYs from their spawn env), and that value is
  // read from getHookSocketPath() which only returns non-null after listen().
  await startHooksServer();
  // Accès mobile (#334, ADR 0006): starts the phone server process only if the human turned it on — needs the socket (just bound) + the store.
  startAccesMobileHost();
  if (hostdIpc) await startHostdAttachServer(hostdIpc.handlers); // #457: the daemon serves its host channels to the attached app
  // Bot slack (#813, ADR 0015): the Slack process only if the human turned it on AND stored both tokens — never blocks boot.
  startSlackBotHost();
  initBrowserCliHost(); // #395: sweeps daemons of an earlier run, follows panel teardown
  // Memory guard (#285): measures MemAvailable (10 s below the Admission threshold, 60 s above), decides, logs every transition,
  // exposes the state to `bus-status` + Settings. Holds nothing yet. Started with the hooks server (store is loaded above) so the
  // first `bus-status` already has a reading; thresholds are read from the store at every sample, so a Settings change is hot.
  setMemoryGuardSettingsReader(() => store.getMemoryGuardSettings());
  startMemoryGuard();
  // Admission (#286): holds the AUTOMATIC starts (spawn / restart) of fleet members while the guard holds Admission and releases them in order when
  // memory recovers (this subscribes to the guard's reopen edge; the queue itself retries every 10 s while it is non-empty).
  startAdmission();
  // #330: push watcher degradations / recoveries to the renderer — subscribed BEFORE the first watch is armed (the events spool below is the first), so a boot-time EMFILE is pushed too.
  pushWatchersToRenderer();
  // Docker relay hold (#321): publish the guard's EFFECTIVE Admission hold for the keepers' relays (a member's container create/start waits while it says held) and tell a waiting member once per episode.
  startDockerHold();
  // Primary activity path: tail the durable per-workspace hook event spools.
  startEventsSpool();
  // Poll the signed-in account's rolling 5h/7d usage windows for the sidebar bars.
  startUsagePolling();
  // Poll each *configured* account's usage for the per-workspace badges.
  startAccountUsagePolling();
  // Deliver usage-limit-parked prompts once their account's window resets.
  startPromptQueueFlusher();
  // Watch ~/.orchestra/inbox so the composer's inbox tray (issue #64) reflects
  // parked peer messages — including drains done by the inbox shell hook, which
  // the main process never initiates and would otherwise never hear about.
  startInboxWatcher();
  // Watch the bus DB directory so human-directed decision gates (#161) surface in
  // the app the moment an agent opens one via `orchestra gate open --to human`
  // (a CLI write that bypasses the main process), and retract when resolved.
  // Reconcile once so a gate opened/resolved via the CLI while the app was closed
  // paints/clears correctly at boot (the DB row is the source of truth).
  startHumanGatesWatcher();
  reconcileHumanGates();
  // #257 — the fleet Pause overview push (rides the same bus-dir watch) + a boot publish: a pause may have landed while the app was down.
  startPauseUiWatcher();
  reconcilePauseUi();
  // Re-derive every workspace's parked-inbox count from disk (#88). The counts
  // are persisted, but the inbox FILES are the source of truth and the shell
  // hook drains them without the main process — including while the app was
  // closed. Without this a workspace whose inbox was drained during a quit
  // would boot showing a queue-stall badge for mail that is no longer parked.
  // Chained, not fire-and-forget beside the watchdog: the watchdog ACTS on
  // parked counts, and starting it before the reconcile lands would let its
  // first tick read counts that are stale in the direction that recycles a
  // healthy workspace. The watchdog's own `observableSince` floor is stamped
  // at start, so gating it behind this also gives it an honest zero.
  void reconcileParkedCounts()
    .catch(() => {})
    .finally(() => {
      // Self-healing session watchdog (#90): recycles a session that has
      // stopped starting turns entirely while work is parked for it, so the
      // wedge #88 badges never needs a human to act on it. Main-side and
      // single-writer by necessity — a renderer-derived check cannot act with
      // no window open, and would act N times with N windows.
      //
      // #197 — wire the wave-run resolver so a boot-wedge escalation names the
      // member's OWN run (its $ORCHESTRA_RUN_ID anchor), the run the coordinator's
      // `orchestra check` reads. Injected for the same strip-types reason as the
      // liveness/wake rosters: `resolveWaveRunId` lives behind the platform seam.
      setBootWedgeRunResolver(resolveWaveRunId);
      startSessionWatchdog();
      // Always-on resource monitor + reaper (#198 T8): samples /proc every 60s
      // into <ORCHESTRA_HOME>/logs/resources.jsonl and reaps a session tree whose
      // workspace was deleted (a leak the delete path leaves behind — #124 D3 is
      // the fix, this is the safety net). Started AFTER store.load() (in
      // createMainWindow) so its reaper — which treats absence-from-store as
      // proof-of-deletion — never runs against an unloaded store; decideReap
      // additionally refuses unless `store.loadedFromDisk`.
      startResourceMonitor();
      startDockerSweep(); // #696: containers of deleted workspaces; after store.load() for the same reason
    });
  // Insights & Improvements: manual-only since 2026-09-30 (no auto-run) —
  // just sweep a run left `running` by a previous session.
  sweepStaleSelfTuneRuns();
  // Periodic fail-safe snapshots of every sandbox-hosted workspace — the
  // container is the only copy of unpushed work, so a dead sandbox must cost
  // at most one backup interval.
  startSandboxAutoBackup();
  // Wake-as-turn (#117): watch the bus for rows addressed to a reader and order
  // that reader to run `orchestra check` — the host never checks FOR an agent
  // and never acks on its behalf. Started AFTER initBus() and deliberately not
  // gated on it succeeding: the sweep tolerates `getBus() === null` (D1) and a
  // bus that opens later is picked up by the next tick. SHIPS OFF — the switch
  // (#118) defaults to false, so out of the box this only COUNTS would-have-woken.
  // The roster is injected, not imported by bus-wake: `store.ts` reaches the
  // platform seam through a directory import that node's strip-types test
  // runner cannot resolve, and importing it there would make the whole wake
  // module untestable under `pnpm run test`.
  setWakeRoster(() => store.workspaces.map(wakeRosterEntry));
  setWakeRosterEntry((id) => {
    const w = store.getWorkspace(id);
    return w ? wakeRosterEntry(w) : null;
  });
  setWakeKeeperResident(keeperResident); // #287 F1: a keeper-resident member's wake only reattaches — never held for memory
  // #134 — wire the per-run switch readers the wake sweep consults. Until now
  // these stayed the shipped default `() => false`, so even a run frozen wake=ON
  // was COUNTED, never fired. Each reads the flag FROZEN ON THE RUN ROW (never
  // the live store — that is the freeze), tolerating `getBus() === null` (D1):
  // an unopened bus reads OFF, the coexistence-safe direction. `busSwitch`
  // returns false for an unknown run/mechanism, so a reader whose run row does
  // not exist is counted, not fired. Wake and askGate flip independently, so
  // they are wired to their OWN mechanisms.
  setWakeSwitchReader((runId) => {
    const db = getBus();
    return db ? busSwitch(db, runId, 'wake') : false;
  });
  setAskGateSwitchReader((runId) => {
    const db = getBus();
    return db ? busSwitch(db, runId, 'ask_gate') : false;
  });
  // `sdkStartAndDeliver` is the cycle-safe seam over sdkWake: it lazy-starts a
  // session (resuming prior context) and delivers the order as that turn.
  setWakeDeliver((wsId, text) => sdkStartAndDeliver(wsId, text));
  startBusWake();
  // Liveness + phase (#120): DERIVE staleness from the app's own activity signals
  // (the status dot's sources) and escalate a silent-with-a-task member to its
  // coordinator. Reuses the hibernation idle clock (`idleClockOf`, fed by
  // `applyAgentEvent`'s `noteActivity` on every lifecycle event incl. tool-call
  // START) — NO new probe. The roster is INJECTED for the same reason as the wake roster:
  // `store.ts` reaches the platform seam through a directory import the
  // strip-types test runner cannot resolve. SHIPS OFF — the `liveness` switch
  // (#118) defaults false, so out of the box this only COUNTS. Tolerates
  // `getBus() === null` (D1): the sweep logs once and returns. #119's asker
  // `waiting` surface is CONSUMED via `setLivenessWaiting` (below) — #119 owns
  // `readWaitingReaders` (the sender/opener parked on an open ask or gate), and
  // #120 subtracts that set, on top of the app-level `waiting` status. The
  // app-level exclusion alone stays coexistence-safe if the bus half ever fails.
  // #252 row 15: the SAME live-tree pause decision the gates use silences a paused run's members.
  // #286: a member whose start is HELD for memory is not silent — it was told "accepted, held"; escalating it as a stall would be the false alarm the HELD marker prevents.
  setLivenessRoster(buildLivenessRoster(store, resolveWaveRunId, (ws) => pauseRefusal(ws, 'auto') !== null || livenessSilencedByAdmission(ws.id)));
  // Wire #119's real asker-`waiting` accessor: readWaitingReaders(db, {reader,
  // runId}[]) → the set of members parked as the OPENER of an unanswered ask or
  // unresolved gate. #120 CONSUMES it verbatim — it never reimplements #119's
  // predicate. The seam type was pre-aligned to this exact signature.
  setLivenessWaiting(readWaitingReaders);
  // #160: exclude a member whose TASK reached done+released (it SENT a
  // `worker_done` AND was not since re-tasked) from staleness — a finished member
  // is idle-and-drained on purpose, so escalating it is the dead-vs-slow trap on
  // the DONE axis (canary-5 F-C5-5, the 5-burst at wave end). This is a POSITIVE
  // task-state marker, NEVER empty-inbox/mail: the true zombie (dispatched, never
  // started, never sent worker_done) is NOT in this set and STILL escalates. The
  // set ORs on top of each member's own `doneAndReleased` (currently unset in the
  // roster — the durable bus signal is authoritative here).
  setLivenessReleased(readReleasedReaders);
  startBusLiveness();
  // #789: a turn a transient API error stopped is retried (30 s / 2 min / 10 min); a session still failing is ERRORED and escalated to its coordinator (at once, then every
  // 30 min); an account failing across sessions is ONE gateway incident (toast). The same coordinator + run the liveness roster uses.
  configureTurnErrorRetry({
    coordinatorOf: (id) => {
      const ws = store.getWorkspace(id);
      const parent = ws ? coordinatorOfWs(ws, (x) => store.getWorkspace(x)) : null;
      return ws && parent && !parent.archived ? { id: parent.id, runId: resolveWaveRunId(ws) } : null;
    },
    accountOf: (id) => store.getWorkspace(id)?.accountId ?? 'default',
    notify: (title, body) => platform.notify({ wsId: store.workspaces.find((w) => !w.archived)?.id ?? '', kind: 'needsInput', title, body }),
  });
  startTurnErrorRetry();
  // Relance (#427): a fleet member idle with an unfinished task is handed ONE turn, naming them, when its Reliquats end (its detached test chain, a script it launched) — the
  // end of a detached process wakes nobody otherwise (the incident of 2026-11-10). Reads the kernel-scope census; delivery = a Réveil's path + Admission.
  startRelanceHost();
  // Vague endormie (#428): a vague with unfinished tasks where nothing can wake anyone (nobody active / waiting, no live process, no Pause) for 10 min gets its COORDINATOR one Relance; shown in `orchestra bus-status`.
  startVagueEndormieHost({ heldStart: livenessSilencedByAdmission });
  // Plafond mémoire (#322): when the cap kills a member's command (or its memory crosses the warning level) the member gets a notice row and its coordinator ONE bus message; then deliver what the
  // keepers recorded while the app was closed (m1) — AFTER the sink is subscribed, BEFORE any session starts. Tolerates `getBus() === null` (the record stays owed and is retried).
  startMemoryNotices(
    {
      getWorkspace: (id) => store.getWorkspace(id),
      patchWorkspace: sdkPatchWorkspace,
      emitLive: sdkEmitMemNotice,
      sendToCoordinator: (m) => {
        const db = getBus();
        if (!db) throw new Error('no bus');
        return sendGated(db, m, log); // the run's `liveness` switch gates the write (review F6); see memory-notice-bus.ts
      },
      resolveRunId: resolveWaveRunId,
      log,
    },
    { onMemoryKill, onMemorySoft },
  );
  drainAllMemNotices((id) => !!store.getWorkspace(id));
  // #343: a scope the backstop emptied while the app was down (keeper and CLI both gone) left no notice file — the kernel log is the record; check each remembered scope that ended, ONCE.
  void sweepScopeNet((id) => !!store.getWorkspace(id));
  primeCapStates(); // #343 gap 2 (review M3): every live keeper's cap state, before the Resources page asks (keepers are unattached after a restart)
  // Fleet PAUSE host trap (#252 D1b, ADR 0003): when a run becomes hard-paused (the CLI writes the
  // bus directly) snapshot every member worktree to a pause ref, write the Bilan de pause, interrupt
  // the turn and kill the tool process trees — never the session or keeper. Drains a pause that
  // landed while the app was down. Inert unless a run's FROZEN `pause` switch is ON and it is paused.
  {
    const pauseTrapDeps = buildPauseTrapDeps();
    setTurnStartObserver(makeTurnStartObserver(pauseTrapDeps));
    startPauseTrap(pauseTrapDeps);
  }
  // Memory Pause (#290): critical memory ⇒ a Pause dure (motive memory) on the `pause`-ON runs, an automatic Reprise above the Admission threshold. Subscribes to the guard FIRST, then reconciles
  // from its snapshot (FI-2.5). AFTER the trap deps above: `buildPauseTrapDeps()` registers the live workspace tree the Reprise's addressee plan and the ancestor walks read — a boot-time reconcile
  // before it would lift on the bus run tree alone and bypass the wake-OFF hold (review m3).
  startMemoryPause();
  // Memory alert (#289): ONE escalation row per memory episode to the LEAD (the coordinator of every root run with a live fleet). Subscribes to the guard FIRST, then reconciles (FI-2.5). After the memory Pause, with the store loaded.
  startMemoryAlert();
  // Memory banner (#289, D5 D-pick3): the state the app's banner shows (Admission held / memory Pause in effect), pushed on change. After the memory Pause: its runs are written on the same guard edge.
  startMemoryBanner();
  // « Nouvelle version installée »: the installed AppImage replaced on disk ⇒ the app (and the phone) say a relaunch picks it up.
  startAppUpdate();
  // « Mise à jour disponible »: a newer Claude Code is published than the one installed ⇒ the sidebar strip says so and can run `claude update`.
  startClaudeCodeUpdate();
  // Stop the agent processes of long-idle workspaces to reclaim their memory;
  // the conversation survives (SDK sdkSessionId) so a
  // hibernated agent restores on the next send/activation.
  // Veille and Reliquats (#326): an idle member with live Reliquats waits the Reliquat delay (Garde mémoire setting), then its Veille stops + lists them. Registered BEFORE the first sweep.
  setVeilleReliquatPort(productionVeilleReliquatPort());
  startHibernationSweeper();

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

  // Drop workspaces whose worktree was deleted out-of-band BEFORE the renderer
  // fetches the list, so stale "ghost" rows (a ~12 KB husk, no working actions)
  // never appear. Cheap (one `git worktree list` per repo); guarded against
  // pruning when a repo is merely unmounted. Best-effort — never block startup.
  await pruneOrphanedWorkspaces().catch((e) => log.warn('pruneOrphanedWorkspaces failed', e));
  // Disk TMPDIRs of workspaces that no longer exist (deleted while the app was down). See agent-tmpdir.ts.
  try { sweepAgentTmpDirs(store.workspaces.map((w) => w.id)); } catch (e) { log.warn('sweepAgentTmpDirs failed', e); }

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

  // Base-branch sync: prime local state immediately (no network) so the
  // sidebar paints with whatever the on-disk refs say, then kick a real
  // fetch in the background. Prime must complete before sync starts —
  // otherwise the prime's late `syncing:false, syncedAt:0` event races
  // ahead of sync completion and clobbers the success state. Subsequent
  // fetches are driven by window focus.
  primeLocalSyncStates()
    .catch((e) => log.warn('primeLocalSyncStates failed', e))
    .then(() => syncAllRepos())
    .catch((e) => log.warn('syncAllRepos failed', e));
  mainWindow.on('focus', () => {
    void syncAllRepos().catch((e) => log.warn('syncAllRepos (focus) failed', e));
  });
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
  const { forwarded, stubbed } = installForwarders(ipcMain, link, METHOD_IPC_CHANNELS);
  log.info(`attached to the daemon: ${forwarded.length} host channel(s) forwarded, ${stubbed.length} terminal channel(s) stubbed`);
  const send = (channel: string, ...args: unknown[]) => {
    if (!win.isDestroyed()) win.webContents.send(channel, ...args);
  };
  link.onPush((channel, args) => {
    // #458: the daemon has no display — it asks THIS app to open a URL / path / login window on its own
    if (channel === HOST_OPEN_CHANNEL) {
      runHostOpen(args, { openUrl: (u) => openUrlExternally(u, 'host-open'), openPath: (p) => platform.openPath(p), openLogin: (id, u, l) => platform.openAccountLoginUrl(id, u, l) });
      return;
    }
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

function getMainWindow(): BrowserWindow {
  if (!mainWindow) throw new Error('main window not ready');
  return mainWindow;
}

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
// Bloc HTML navigation (#416): the confirmation is pushed to the app window; only a confirmed id reaches openUrlExternally (the path a link in a reply takes).
const blocNavGate = createBlocNavigationGate({
  showConfirmation: (req) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(BLOC_NAV_PUSH_CHANNEL, req); },
  clearConfirmation: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(BLOC_NAV_PUSH_CHANNEL, null); },
  open: (req) => void openUrlExternally(req.url, 'bloc-confirm'),
});
installBlocNavigationGate(blocNavGate);
registerBlocNavigationIpc(ipcMain, blocNavGate);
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
handle('bus:resolveHumanGate', async (_e, gateId: number, resolution: string) =>
  resolveHumanGate(Number(gateId), String(resolution ?? '')),
);

// Frontend-local by design: the native directory picker needs a host window,
// so it is NOT part of the shared table.
handle('dialog:pickDir', async () => {
  const res = await dialog.showOpenDialog(getMainWindow(), {
    properties: ['openDirectory'],
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  return res.filePaths[0];
});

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

/** Startup keeper reconcile. Two jobs, one `listLiveKeepers()` walk:
 *  - Reap keepers whose workspace no longer exists in the store (deleted while
 *    their turn outlived a previous app run) and duplicate keepers of a live
 *    workspace — `reapKeepersNow`, the same pass the 60 s monitor runs (#203).
 *  - For live keepers whose workspace DOES exist, probe (read-only — a probe
 *    frame never claims the client slot or attaches, so lazy reattach stays
 *    lazy) and, when a turn is genuinely in flight, restore the `running` dot
 *    that store.load() unconditionally floored to `idle`. Without this a
 *    working detached agent shows a quiet grey/green row until the user
 *    happens to open it. `turnInFlight` (not mere liveness) is the gate: a
 *    keeper LINGERING after its turn must stay `idle`. Best-effort throughout. */
async function reconcileKeepersAtStartup(): Promise<void> {
  try {
    for (const wsId of listLiveKeepers()) {
      // Absent-from-store keepers are reaped below by reapKeepersNow (store-loaded guard, identity
      // re-verified, one log line per kill); non-Linux (no /proc start-time) falls back to killKeeper.
      if (!store.getWorkspace(wsId)) continue;
      try {
        const probe = await probeKeeper(wsId);
        // `everStarted === false` = CLI wedged in session INIT (see KeeperProbe)
        // — not a turn the user is waiting on; leave it idle.
        if (probe?.running && probe.everStarted !== false && probe.turnInFlight) {
          restoreRunningFromKeeper(wsId);
        }
      } catch (e) {
        log.warn(`keeper status probe failed for ${wsId}`, e);
      }
    }
  } catch (e) {
    log.warn('startup keeper reconcile failed', e);
  }
  await reapKeepersNow().catch((e) => log.warn('startup keeper reap failed', e));
  const liveIds = new Set(store.workspaces.map((w) => w.id));
  for (const wsId of bootFallbackKills(process.platform, listLiveKeepers(), liveIds, store.loadedFromDisk)) {
    void killKeeper(wsId, 'boot-orphan (no /proc identity)');
  }
}

function shutdownSubsystems(): void {
  flushBrowserTabs(); // #393: the debounced tab snapshot must reach disk before the process goes
  flushProfileStorage(); // #400: a profile's cookies are flushed with it, or a sign-in made seconds ago is lost
  stopAll();
  stopAllWatchers(); // #330: cancels every pending watcher retry (each subsystem's own stop below is then a no-op for its watch)
  stopLoopScan();
  stopEventsSpool();
  stopSlackBotHost();
  stopAccesMobileHost(); // before the socket it relays to goes away
  stopHooksServer();
  void stopHostdAttachServer();
  void disposeAllEndpoints(); // #395: close each workspace's CDP proxy + its agent-browser daemon
  stopUsagePolling();
  stopAccountUsagePolling();
  stopPromptQueueFlusher();
  stopInboxWatcher();
  stopHumanGatesWatcher();
  stopPauseUiWatcher();
  stopSessionWatchdog();
  stopResourceMonitor();
  stopDockerSweep();
  stopAdmission();
  stopDockerHold();
  stopMemoryBanner();
  stopAppUpdate();
  stopClaudeCodeUpdate();
  stopMemoryAlert();
  stopMemoryPause();
  stopMemoryGuard();
  stopHibernationSweeper();
  closeAllSandboxConnections();
  disposeVoice();
  // Before closeBus(): the sweep reads the bus connection, so stopping it after
  // the close would leave a timer able to fire against a closed handle.
  stopBusWake();
  // Same reason as stopBusWake: the liveness sweep reads the bus connection, so
  // stop its timer before closeBus() so it can never fire against a closed handle.
  stopBusLiveness();
  stopRelance();
  stopVagueEndormie();
  stopPauseTrap();
  // Last: a clean close checkpoints the WAL back into the main file and
  // truncates it to 0 (spike #109 arm 3 measured ~600 KB left behind by a
  // crash). Committed rows survive either way — WAL recovery reads them on the
  // next open — so this is hygiene, not durability.
  closeBus();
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
  if (!maybeClient && !app.requestSingleInstanceLock()) {
    // We lost the race: a primary instance already holds the lock and will get
    // our launch via its `second-instance` handler (focusing its window). Exit
    // immediately — `app.exit(0)`, not `app.quit()` — so the lifecycle wiring
    // below never runs and we never reach `ready`, touch the shared store, or
    // wipe the events dir. Mirrors the ozone-relaunch bail above.
    log.info('another Orchestra instance is already running — focusing it and exiting');
    app.exit(0);
  }

  app.on('second-instance', () => {
    // A second launch was attempted against this (primary) instance; surface
    // the existing window instead of opening another.
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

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
    if (maybeClient) {
      // #457: a daemon may be serving the fleet. Attach (the client lock is the daemon's: ONE app at a time); no daemon behind a stale socket file → this app is the host, as ever.
      try {
        hostdLink = await attachHostdClient({ appVersion: app.getVersion() });
      } catch (e) {
        if (e instanceof HostdLinkError && e.reason === 'refused') {
          log.warn(`attach to the daemon refused: ${e.message}`);
          dialog.showErrorBox('Orchestra', e.message);
          app.exit(0);
          return;
        }
        log.info(`no daemon behind ${hostdSocket} (${e instanceof Error ? e.message : String(e)}) — this app is the host`);
        if (!app.requestSingleInstanceLock()) {
          log.info('another Orchestra instance is already running — exiting');
          app.exit(0);
          return;
        }
      }
    }
    if (hostdLink) {
      try {
        await createClientWindow(hostdLink);
        log.info('main window ready (client of the daemon)');
      } catch (e) {
        log.error('client startup failed', e);
        throw e;
      }
      return;
    }
    try {
      // Dependency probing spawns subshells; don't make the user wait at a
      // blank screen for it. Run it concurrently with window creation — the
      // only thing it does is pop a warning dialog when a tool is missing,
      // which is fine to surface a beat after the window opens.
      void checkDependencies().catch((e) => log.warn('checkDependencies failed', e));
      // Agent-facing shim: written to a dir we prepend to every agent session's
      // PATH (see agent-sdk.ts buildSdkEnv), so the CLI the injected skills/hooks call
      // resolves regardless of the user's login PATH or platform. MUST run
      // before createMainWindow(), after which the renderer can start agent
      // sessions at any moment — otherwise an early agent could get the PATH
      // entry before the shim file exists and fall through to the raw
      // binary (which launches the GUI on a bare `orchestra <subcmd>`).
      installAgentCliShim();
      installAgentGuiLaunchShims(); // agent-started desktop browser must not keep the workspace TMPDIR
      // Keeper runtime: copied OUT of the install dir so a detached session
      // host survives the app (asar / AppImage mount) going away. Before the
      // window for the same reason as the CLI shim — an early structured send
      // must find the runtime in place.
      installKeeper();
      await createMainWindow();
      // Seal plaintext secrets once the platform can encrypt (#389). At startup ONLY when this process just selected
      // libsecret after an UNLOCKED probe: isEncryptionAvailable() fetches the key synchronously and would freeze the main
      // thread on a locked keyring (a recognised desktop's own choice is never probed). Every other case is re-attempted when
      // Settings opens (api-handlers getSecretsState) — after the window, so a slow keyring never delays it.
      if (keyringDecision?.store === 'gnome-libsecret') reencryptInBackground('startup');
      // Reap keepers whose workspace no longer exists (deleted while the app
      // was closed) and restore the `running` dot for keeper turns still in
      // flight — everything else stays lazily attachable; also prunes
      // stale pid/sock files for dead keepers as a side effect. MUST run after
      // createMainWindow: store.load() happens in there, and reaping against
      // an unloaded store reads every workspace as missing and kills every
      // legitimate keeper (caught by verify-keeper-detach.mjs). Fired without
      // await: probing N keepers is socket round-trips that must not delay
      // "main window ready".
      void reconcileKeepersAtStartup();
      // Transcript-based loop reconcile: backfills `loopingSince` for loops
      // whose ScheduleWakeup calls Orchestra never observed live (CC-daemon
      // -hosted iterations, loops predating the flag, ticks while the app was
      // closed) and clears flags for loops that stopped/died meanwhile.
      startLoopScan();
      installCliShim();
      log.info('main window ready');
    } catch (e) {
      log.error('startup failed', e);
      throw e;
    }
  });

  app.on('window-all-closed', () => {
    log.info('window-all-closed — shutting down');
    setAppQuitting(); // keeper bridges: treat everything from here as detach
    if (!hostdLink) shutdownSubsystems(); // (the client's link closes at before-quit: macOS `activate` reopens a window on it) a client never started the host: its quit touches nothing host-side (it would unlink the DAEMON's hooks socket)
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    // Detach — don't shut down — the structured sessions: mark quitting FIRST
    // so the SDK's exit sweep (win32 stdin.end) and transport closes read as
    // "detach" in the keeper bridge, letting in-flight turns keep running in
    // their detached keepers (keeper-client.ts). Deliberately NO sdkStop here —
    // surviving quit is the feature; shutdownSubsystems stays SDK-free.
    setAppQuitting();
    if (hostdLink) hostdLink.close();
    else shutdownSubsystems();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void (hostdLink ? createClientWindow(hostdLink) : createMainWindow());
  });
}
