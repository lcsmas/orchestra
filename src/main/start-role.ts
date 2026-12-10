// #456 — the APP role's start decision: the Settings value `fleetHost` + the host lock decide whether this app is the host, steps aside for a live daemon, or exits.
// (The daemon role decides in `runHostd`, from the same two inputs through the same pure `decideStartRole`.)
import { decideStartRole, type StartRoleDecision } from '../shared/fleet-host';
import { store } from './store';
import { log } from './logger';
import { judgeHostLock, ownHostIdentity, takeHostLock } from './host-lock-file';
import { hostSocketPath } from './hooks-server';
import { probeSocket } from '../shared/socket-probe';

/** Read `fleetHost` (sync, before the store loads) + the lock verdict; when the app is the host, take the lock so no daemon starts beside it. A lock that cannot be WRITTEN never blocks the app (today's behaviour). */
export async function resolveAppStartRole(): Promise<StartRoleDecision & { fleetHost: string }> {
  const fleetHost = store.readFleetHostSync();
  try {
    const own = ownHostIdentity();
    const { verdict } = await judgeHostLock(own);
    let decision = decideStartRole({ envRole: undefined, fleetHost, hostVerdict: verdict });
    // A host that predates the lock record (an older build) holds the socket: never run the bus passes beside a live listener.
    if (decision.role === 'host' && (await probeSocket(hostSocketPath())) === 'live') decision = { role: 'client', reason: 'a live listener already holds the host socket' };
    if (decision.role === 'host' && (await takeHostLock(own)) !== 'taken') decision = { role: 'client', reason: 'lost the race for the host lock — another host holds it' };
    log.info(`start-role: fleetHost='${fleetHost}' lock-verdict='${verdict}' → ${decision.role}: ${decision.reason}`);
    return { ...decision, fleetHost };
  } catch (e) {
    log.warn('start-role: the host lock could not be read or written — hosting as the app always did', e);
    return { role: 'host', reason: 'lock unavailable', fleetHost };
  }
}
