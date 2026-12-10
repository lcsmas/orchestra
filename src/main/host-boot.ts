// #456 — the host's boot steps that need a LOADED store, shared by the app role (index.ts) and the windowless daemon (hostd.ts).
import { platform } from './platform';
import { store } from './store';
import { sweepAgentTmpDirs } from './agent-tmpdir';
import { ensureRoot, pruneOrphanedWorkspaces } from './workspaces';
import { listLiveKeepers, killKeeper, probeKeeper } from './keeper-client';
import { restoreRunningFromKeeper } from './activity';
import { seedAccountInheritDefaults, syncAllAccountsInheritance } from './account-inherit';
import { primeLocalSyncStates, syncAllRepos } from './repo-sync';
import { reapKeepersNow } from './resource-monitor';
import { bootFallbackKills } from '../shared/resource-monitor';
import { log } from './logger';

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

