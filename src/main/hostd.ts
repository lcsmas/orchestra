// #456 / ADR 0013 — `ORCHESTRA_ROLE=hostd`: the SAME packaged binary started with no window runs the fleet host (réveil, liveness, Pause, keepers, the socket verbs).
// One host at a time: the daemon takes the host lock (#455's record) or exits; the hooks socket keeps its fixed path, so a keeper's frozen ORCHESTRA_SOCK stays valid.
import fs from 'node:fs';
import { app } from 'electron';
import { probeSocket } from '../shared/socket-probe';
import { decideStartRole } from '../shared/fleet-host';
import { createElectronPlatform } from './platform/electron';
import { initPlatform } from './platform';
import { store } from './store';
import { log } from './logger';
import { startHostServices, stopHostServices } from './host-services';
import { hostBootSweeps, loadHostState, reconcileKeepersAtStartup, startRepoSync } from './host-boot';
import { judgeHostLock, ownHostIdentity, releaseHostLock, takeHostLock } from './host-lock-file';
import { getHookSocketPath, hostSocketPath } from './hooks-server';
import { installAgentCliShim, installAgentGuiLaunchShims, installCliShim } from './cli-shim';
import { installKeeper, setAppQuitting } from './keeper-client';
import { startLoopScan, stopLoopScan } from './loop-scan';
import { startHostSidecars, stopHostSidecars } from './host-sidecars';

/** Exit codes of a daemon that did not become the host: 0 = another host holds the lock (benign, a unit must not restart-loop on it); 78 = fleetHost is 'app'; 3 = the socket bind was refused. */
export const HOSTD_EXIT = { lockHeld: 0, fleetHostApp: 78, socketRefused: 3 } as const;

const SOCKET_BOUND_TIMEOUT_MS = 20_000;

async function socketBound(): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < SOCKET_BOUND_TIMEOUT_MS) {
    if (getHookSocketPath()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/** The daemon's entry. Never returns on a refusal (`app.exit`); on success the process lives until SIGTERM / SIGINT. */
export async function runHostd(): Promise<void> {
  const own = ownHostIdentity();
  const fleetHost = store.readFleetHostSync(); // decision 6: read at start, before the store loads or anything runs
  const { verdict } = await judgeHostLock(own);
  const decision = decideStartRole({ envRole: 'hostd', fleetHost, hostVerdict: verdict });
  log.info(`hostd: fleetHost='${fleetHost}' lock-verdict='${verdict}' → ${decision.role}: ${decision.reason}`);
  if (decision.role !== 'hostd') {
    app.exit(fleetHost !== 'daemon' ? HOSTD_EXIT.fleetHostApp : HOSTD_EXIT.lockHeld);
    return;
  }
  // A host that predates the lock (an app of an older build) holds the socket but wrote no record: never start services beside a live listener.
  if ((await probeSocket(hostSocketPath())) !== 'dead' && fs.existsSync(hostSocketPath())) {
    log.warn(`hostd: ${hostSocketPath()} has a live listener (or cannot be proven stale) — not starting a second host`);
    app.exit(HOSTD_EXIT.socketRefused);
    return;
  }
  if ((await takeHostLock(own)) !== 'taken') {
    log.info('hostd: lost the race for the host lock — another host holds it; exiting');
    app.exit(HOSTD_EXIT.lockHeld);
    return;
  }

  // No window, so nothing "attaches": the events spool drains regardless (#139 claim 6 — with the UI gate the activity froze), notifications stay native.
  initPlatform({ ...createElectronPlatform(() => null), hasAttachedUi: () => true });

  let stopping = false;
  const stop = (why: string): void => {
    if (stopping) return;
    stopping = true;
    log.info(`hostd: ${why} — detaching keepers and stopping`);
    setAppQuitting(); // keeper bridges treat everything from here as detach: a turn in flight keeps running in its keeper
    try { stopLoopScan(); } catch (e) { log.warn('hostd: stopLoopScan failed', e); }
    try { stopHostSidecars(); } catch (e) { log.warn('hostd: stopHostSidecars failed', e); } // before the socket the phone relays through goes away
    try { stopHostServices(); } catch (e) { log.warn('hostd: stopHostServices failed', e); }
    releaseHostLock(own);
    app.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));

  installAgentCliShim();
  installAgentGuiLaunchShims();
  installKeeper();
  await loadHostState();
  startHostServices();
  if (!(await socketBound())) {
    log.error('hostd: the hooks socket did not bind (a live listener holds it, or the bind failed) — not the host; exiting');
    releaseHostLock(own);
    app.exit(HOSTD_EXIT.socketRefused);
    return;
  }
  startHostSidecars('daemon'); // #844: Slack / phone / update strip live with the HOST (an app attached to this daemon must not call this)
  await hostBootSweeps();
  void reconcileKeepersAtStartup();
  startLoopScan();
  installCliShim();
  startRepoSync();
  log.info(`hostd ready (pid ${process.pid}, no window)`);
}
