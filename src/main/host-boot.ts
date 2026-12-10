// #456 — the host's boot steps that need a LOADED store, shared by the app role (index.ts) and the windowless daemon (hostd.ts).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startFanoutLoopReaper } from './fanout-acceptance-wiring.ts';
import { APPIMAGE_PATH } from './app-image';
import { stripProcessLocalEnv } from '../shared/child-env';
import { shouldMuteAudio } from '../shared/audio-mute';
import { initPlatform, platform } from './platform';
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
import { onBlocNavigationAttempt, createBlocNavigationGate, installBlocNavigationGate, blocFrameInfo, registerBlocNavigationIpc, BLOC_NAV_PUSH_CHANNEL } from './bloc-html-guard';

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
export async function reconcileKeepersAtStartup(): Promise<void> {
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

/** The store + account state every host role loads before its services start (the app role does it inside createMainWindow, the daemon in runHostd). */
export async function loadHostState(): Promise<void> {
  await store.load();
  await seedAccountInheritDefaults().catch((err) => log.warn('account-inherit: seeding failed', err));
  void syncAllAccountsInheritance({ caller: 'boot' });
  await ensureRoot();
}

/** Drop workspaces whose worktree vanished + disk TMPDIRs of deleted workspaces — before any client reads the list. Best-effort. */
export async function hostBootSweeps(): Promise<void> {
  await pruneOrphanedWorkspaces().catch((e) => log.warn('pruneOrphanedWorkspaces failed', e));
  try { sweepAgentTmpDirs(store.workspaces.map((w) => w.id)); } catch (e) { log.warn('sweepAgentTmpDirs failed', e); }
}

/** Base-branch sync: prime from the on-disk refs (no network), then one real fetch in the background. */
export function startRepoSync(): void {
  primeLocalSyncStates()
    .catch((e) => log.warn('primeLocalSyncStates failed', e))
    .then(() => syncAllRepos())
    .catch((e) => log.warn('syncAllRepos failed', e));
}

