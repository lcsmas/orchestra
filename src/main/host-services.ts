// #455 (spec #448, ADR 0013): the host's start, split from the window's so a windowless process can run it (as prototype #139 did). Moved VERBATIM from
// src/main/index.ts (`createMainWindow` + the `whenReady` steps + `shutdownSubsystems`); no behaviour change — the app is still the only host. Nothing in this file
// touches a BrowserWindow, `ipcMain` or `dialog`: those are the frontend's (index.ts), and a grep gate in host-split.test.ts keeps it so.
import { startWaitFigures, stopWaitFigures } from './wait-figures.ts';
import { startFeatureMechanisms, stopFeatureMechanisms } from './feature-mechanisms.ts';
import { startFanoutLoopReaper } from './fanout-acceptance-wiring.ts';
import { startMachineWatch, stopMachineWatch } from './machine-watch-host';
import { platform } from './platform';
import { reencryptInBackground } from './secrets';
import { store } from './store';
import { sweepAgentTmpDirs } from './agent-tmpdir';
import { initBus, closeBus, busPath, getBus, send, expireAllOrphanedAsks } from './bus';
import { pushWatchersToRenderer, stopAllWatchers } from './watchers';
import { reconcilePauseUi, startPauseUiWatcher, stopPauseUiWatcher } from './pause-ui-host';
import { startBusWake, stopBusWake, setWakeRoster, setWakeRosterEntry, setWakeKeeperResident, setWakeDeliver, setWakeSwitchReader, setAskGateSwitchReader, readWaitingReaders } from './bus-wake';
import { busSwitch } from './bus-runs';
import { startBusLiveness, stopBusLiveness, setLivenessRoster, setLivenessWaiting, setLivenessReleased, readReleasedReaders } from './bus-liveness';
import { buildLivenessRoster } from './bus-liveness-roster';
import { configureTurnErrorRetry, startTurnErrorRetry } from './turn-error-retry';
import { coordinatorOf as coordinatorOfWs } from '../shared/run-position';
import { sdkStartAndDeliver } from './sdk-delivery';
import { wakeRosterEntry } from './wake-roster';
import { startNudgeHost, stopNudge } from './nudge-host';
import { startAsleepWaveHost, stopAsleepWave } from './asleep-wave-host';
import { startWorkerReleaseAuto, stopWorkerReleaseAuto } from './worker-release-auto-host';
import { pauseRefusal } from './pause-gate';
import { ensureRoot, pruneOrphanedWorkspaces, resolveWaveRunId, startRunsForParentlessWorkspaces, startRunsForOwnerWorkspaces, reconcileRunClosureAtStart } from './workspaces';
import { startHooksServer, stopHooksServer } from './hooks-server';
import { noteSlackTurnsUnseen, slackBotView } from './slack-host';
import { configureHostClients } from './host-clients';
import { linkedThreadKeyOfWorkspace } from './slack-linked-thread';
import { listSlackListenings } from './slack-listening';
import { mobileFeedState } from './acces-mobile-feed';
import { startHostSidecars, stopHostSidecars } from './host-sidecars';
import { installCliShim, installAgentCliShim, installAgentGuiLaunchShims } from './cli-shim';
import { installKeeper, listLiveKeepers, killKeeper, probeKeeper, onMemoryKill, onMemorySoft, drainAllMemNotices, sweepScopeNet, primeCapStates } from './keeper-client';
import { startMemoryNotices } from './memory-notice';
import { sendGated } from './memory-notice-bus';
import { sdkAttachIfDetached, sdkAttachLiveTurn, sdkEmitMemNotice, sdkHasSession, sdkParkedByWorkspace, sdkPatchWorkspace } from './agent-sdk';
import { restoreRunningFromKeeper, setTurnStartObserver } from './activity';
import { startPauseTrap, stopPauseTrap } from './pause-trap';
import { buildPauseTrapDeps, makeTurnStartObserver } from './pause-trap-host';
import { startEventsSpool, stopEventsSpool } from './events-spool';
import { setHibernationLeftoverPort, startHibernationSweeper, stopHibernationSweeper } from './hibernation.ts';
import { startWorkspaceCleanup, stopWorkspaceCleanup } from './workspace-cleanup.ts';
import { productionHibernationLeftoverPort } from './hibernation-leftovers-host.ts';
import { startWorkerReleaseSweeper, stopWorkerReleaseSweeper } from './worker-release.ts';
import { startLoopScan, stopLoopScan } from './loop-scan';
import { startUsagePolling, stopUsagePolling } from './usage';
import { startAccountUsagePolling, stopAccountUsagePolling } from './account-usage';
import { seedAccountInheritDefaults, syncAllAccountsInheritance } from './account-inherit';
import { closeAllSandboxConnections } from './transport/sandbox-manager';
import { startSandboxAutoBackup } from './sandbox-import';
import { primeLocalSyncStates, syncAllRepos } from './repo-sync';
import { startPromptQueueFlusher, stopPromptQueueFlusher } from './prompt-queue';
import { reconcileParkedCounts, startInboxWatcher, stopInboxWatcher } from './inbox-tray';
import { startHumanGatesWatcher, stopHumanGatesWatcher, reconcileHumanGates } from './human-gates';
import { startProductionHumanWaitSources } from './human-wait-host';
import { stopHumanWaitSources, syncHumanWaits } from './human-wait-sources';
import { startWaitJudgeHost, stopWaitJudgeHost } from './wait-judge-host';
import { startSessionWatchdog, stopSessionWatchdog, setBootWedgeRunResolver } from './session-watchdog';
import { reapKeepersNow, startResourceMonitor, stopResourceMonitor } from './resource-monitor';
import { startDockerSweep, stopDockerSweep } from './docker-sweep-host';
import { setMemoryGuardSettingsReader, startMemoryGuard, stopMemoryGuard } from './memory-guard';
import { livenessSilencedByAdmission, startAdmission, stopAdmission } from './admission';
import { startDockerHold, stopDockerHold } from './docker-hold-host';
import { startMemoryPause, stopMemoryPause } from './pause-memory-host';
import { keeperResident } from './admission-wake';
import { startMemoryAlert, stopMemoryAlert } from './memory-alert-host';
import { startMemoryBanner, stopMemoryBanner } from './memory-banner-host';
import { startAppUpdate, stopAppUpdate } from './app-update-host';
import { bootFallbackKills } from '../shared/resource-monitor';
import { METHOD_IPC_CHANNELS } from './api-handlers';
import { log } from './logger';

/** Host state the window never owns: the store, account inheritance, the Orchestra root. Runs BEFORE anything reads a workspace. */
export async function loadHostState(): Promise<void> {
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
}

/** The `whenReady` host steps that must precede any agent session (the renderer can start one the moment the window exists). */
export function hostPreBoot(): void {
  // Agent-facing shim: written to a dir we prepend to every agent session's PATH (see agent-sdk.ts buildSdkEnv), so the CLI the injected skills/hooks call
  // resolves regardless of the user's login PATH or platform. An early agent must not get the PATH entry before the shim file exists.
  installAgentCliShim();
  installAgentGuiLaunchShims(); // agent-started desktop browser must not keep the workspace TMPDIR
  // Keeper runtime: copied OUT of the install dir so a detached session host survives the app (asar / AppImage mount) going away.
  installKeeper();
}

/** THE host start list (#455): every `start*` / `init*` of a mechanism the FLEET needs, called by the app role (after its window exists) and by the windowless role.
 *  Promise<void> so the hooks server is bound before a session starts; callers that ignore the result see the frozen `() => void`. A new `start*` belongs HERE or in a
 *  frontend file, never between — src/main/host-split.test.ts enumerates every call and fails on an unclassified one. */
export async function startHostServices(): Promise<void> {
  // THE BUS OPENS *AFTER* THE WINDOW (the app role creates it first), AND ITS FAILURE NEVER BLOCKS BOOT.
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
  // #1048: count the mécanismes' firings — before any of them can fire.
  startFeatureMechanisms();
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
    startMachineWatch(); // ADR 0021: the end of a linked loop on another machine is told to its parent here
  } catch (e) {
    log.error(`bus: FAILED to open ${busPath()} — the fleet bus is unavailable`, e);
    // Best-effort surface for the renderer; never let the notification itself
    // become the thing that breaks boot.
    try {
      platform.broadcast('bus:unavailable', {
        path: busPath(),
        error: e instanceof Error ? e.message : String(e),
      });
    } catch {
      /* the UI may not be listening yet — the log line above is the record */
    }
  }

  // Hook server must be ready before any agent session starts: its claude inherits
  // ORCHESTRA_SOCK from buildSdkEnv, and that value is
  // read from getHookSocketPath() which only returns non-null after listen().
  // #458: who counts as an attached client (desktop window, phone stream, paired Slack), and what is parked with none of them.
  configureHostClients({
    phoneConnected: () => mobileFeedState().listeners > 0,
    slackConnected: () => {
      const v = slackBotView();
      return v.health.state === 'connected' && !!v.settings.slackUserId;
    },
    liveParked: sdkParkedByWorkspace,
    reattachSession: sdkAttachIfDetached,
    hasSession: sdkHasSession,
    keeperAlive: async (ws) => !!(await probeKeeper(ws))?.running,
    slackReaches: (ws) => !!linkedThreadKeyOfWorkspace(ws) || listSlackListenings(ws).length > 0, // a fil lié, or (#1081) a listening workspace
    log: (l) => log.info(l),
    parkedDropped: syncHumanWaits,
  });
  startProductionHumanWaitSources(); // #1136: before any session or gate read can change the « T'attend » list
  await startHooksServer();
  // The opt-in sidecars (#844): Accès mobile (#334), Bot slack (#813), the Claude Code update monitor — each gated by its own setting, none blocks boot; the host role (app or `hostd`) owns them, not a window.
  startHostSidecars(); // the role is index.ts's, captured at module load (the env var is stripped at startup)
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
  startWaitFigures(); // #1137: count what the judge did
  reconcileHumanGates();
  // #1135 « T'attend » — judge turn ends (off by default) and end a wait when its human writes.
  startWaitJudgeHost();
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
  startNudgeHost();
  // Vague endormie (#428): a vague with unfinished tasks where nothing can wake anyone (nobody active / waiting, no live process, no Pause) for 10 min gets its COORDINATOR one Relance; shown in `orchestra bus-status`.
  startAsleepWaveHost({ heldStart: livenessSilencedByAdmission });
  // Congé (#351): a finished worker whose launcher forgot to release it is released by the host after the delay (default 24 h).
  startWorkerReleaseAuto();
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
  // Stop the agent processes of long-idle workspaces to reclaim their memory;
  // the conversation survives (SDK sdkSessionId) so a
  // hibernated agent restores on the next send/activation.
  // Veille and Reliquats (#326): an idle member with live Reliquats waits the Reliquat delay (Garde mémoire setting), then its Veille stops + lists them. Registered BEFORE the first sweep.
  setHibernationLeftoverPort(productionHibernationLeftoverPort());
  startHibernationSweeper();
  // #352: delete archived, agent-spawned workspaces older than the delay when nothing would be lost (first pass after 5 min, then hourly).
  startWorkspaceCleanup();
  startWorkerReleaseSweeper(); // #350: carries out the Congés in force (a restart picks up the pending ones); after the Reliquat port it waits on
}

/** One-shot sweeps of host state, before a renderer fetches the list. Best-effort — never blocks startup. */
export async function hostBootSweeps(): Promise<void> {
  // Drop workspaces whose worktree was deleted out-of-band BEFORE the renderer
  // fetches the list, so stale "ghost" rows (a ~12 KB husk, no working actions)
  // never appear. Cheap (one `git worktree list` per repo); guarded against
  // pruning when a repo is merely unmounted. Best-effort — never block startup.
  await pruneOrphanedWorkspaces().catch((e) => log.warn('pruneOrphanedWorkspaces failed', e));
  // Disk TMPDIRs of workspaces that no longer exist (deleted while the app was down). See agent-tmpdir.ts.
  try { sweepAgentTmpDirs(store.workspaces.map((w) => w.id)); } catch (e) { log.warn('sweepAgentTmpDirs failed', e); }

}

/** Base-branch sync (host state; the window's focus event is the frontend's trigger). */
export function startRepoSync(): void {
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
}

/** After the host is up. `sealSecrets`: this process just selected libsecret after an UNLOCKED probe (#389). */
export function hostPostBoot(sealSecrets: boolean): void {
  // Seal plaintext secrets once the platform can encrypt (#389). At startup ONLY when this process just selected libsecret after an UNLOCKED probe:
  // isEncryptionAvailable() fetches the key synchronously and would freeze the main thread on a locked keyring. Every other case is re-attempted when
  // Settings opens (api-handlers getSecretsState).
  if (sealSecrets) reencryptInBackground('startup');
  // Reap keepers whose workspace no longer exists and restore the `running` dot for keeper turns still in flight. MUST run after loadHostState: reaping
  // against an unloaded store reads every workspace as missing and kills every legitimate keeper. Fired without await: probing N keepers is socket round-trips.
  void reconcileKeepersAtStartup();
  // Transcript-based loop reconcile: backfills `loopingSince` for loops whose ScheduleWakeup calls Orchestra never observed live and clears flags for loops that stopped.
  startLoopScan();
  installCliShim();
}

/** Startup keeper reconcile. Two jobs, one `listLiveKeepers()` walk:
 *  - Reap keepers whose workspace no longer exists in the store (deleted while
 *    their turn outlived a previous app run) and duplicate keepers of a live
 *    workspace — `reapKeepersNow`, the same pass the 60 s monitor runs (#203).
 *  - For live keepers whose workspace DOES exist, probe (read-only) and, when a
 *    turn is in flight, restore the `running` dot that store.load()
 *    unconditionally floored to `idle`.
 *  - #1238: a keeper with a turn in flight, or keeping the end of one, is
 *    ATTACHED now: its turn end reaches everyone who waits for it. A keeper
 *    lingering after a turn that was seen stays unattached (lazy). */
async function reconcileKeepersAtStartup(): Promise<void> {
  /** Workspaces whose turn (running, or ended unseen) reaches this host. */
  const seenAgain = new Set<string>();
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
        if (probe?.running && probe.everStarted !== false && (probe.turnInFlight || probe.missedResults)) seenAgain.add(wsId);
        void sdkAttachLiveTurn(wsId).catch((e) => log.warn(`attach at start failed for ${wsId}`, e));
      } catch (e) {
        log.warn(`keeper status probe failed for ${wsId}`, e);
      }
    }
  } catch (e) {
    log.warn('startup keeper reconcile failed', e);
  }
  try {
    noteSlackTurnsUnseen(seenAgain);
  } catch (e) {
    log.warn('slack: the replies owed by unseen turns were not told', e);
  }
  await reapKeepersNow().catch((e) => log.warn('startup keeper reap failed', e));
  const liveIds = new Set(store.workspaces.map((w) => w.id));
  for (const wsId of bootFallbackKills(process.platform, listLiveKeepers(), liveIds, store.loadedFromDisk)) {
    void killKeeper(wsId, 'boot-orphan (no /proc identity)');
  }
}

/** Every host subsystem's stop, in start order reversed where it matters. The frontend's own flushes (tabs, PTYs, voice, CDP endpoints) are in index.ts. */
export function stopHostServices(): void {
  stopAllWatchers(); // #330: cancels every pending watcher retry (each subsystem's own stop below is then a no-op for its watch)
  stopLoopScan();
  stopEventsSpool();
  stopHostSidecars(); // Slack, the phone (before the socket it relays to goes away), the update monitor
  stopHooksServer();
  stopUsagePolling();
  stopAccountUsagePolling();
  stopPromptQueueFlusher();
  stopInboxWatcher();
  stopHumanGatesWatcher();
  stopHumanWaitSources();
  stopWaitJudgeHost();
  stopWaitFigures();
  stopPauseUiWatcher();
  stopSessionWatchdog();
  stopResourceMonitor();
  stopMachineWatch();
  stopDockerSweep();
  stopAdmission();
  stopDockerHold();
  stopMemoryBanner();
  stopAppUpdate();
  stopMemoryAlert();
  stopMemoryPause();
  stopMemoryGuard();
  stopHibernationSweeper();
  stopWorkspaceCleanup();
  stopWorkerReleaseSweeper();
  closeAllSandboxConnections();
  // Before closeBus(): the sweep reads the bus connection, so stopping it after
  // the close would leave a timer able to fire against a closed handle.
  stopBusWake();
  // Same reason as stopBusWake: the liveness sweep reads the bus connection, so
  // stop its timer before closeBus() so it can never fire against a closed handle.
  stopBusLiveness();
  stopNudge();
  stopFeatureMechanisms();
  stopAsleepWave();
  stopWorkerReleaseAuto();
  stopPauseTrap();
  // Last: a clean close checkpoints the WAL back into the main file and
  // truncates it to 0 (spike #109 arm 3 measured ~600 KB left behind by a
  // crash). Committed rows survive either way — WAL recovery reads them on the
  // next open — so this is hygiene, not durability.
  closeBus();
}
