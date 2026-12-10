// #456 — `fleetHost`: WHICH host runs the fleet (the app's main process, or the windowless daemon). A Settings value, default in fleet-host-default.ts (#461); read at start by BOTH roles (ADR 0013 decision 6). It is a host choice, so it is NOT a frozen per-run `run_flags` switch.
import type { HostRole } from './host-role.ts';
import { DEFAULT_FLEET_HOST as DEFAULT } from './fleet-host-default.ts';

export type FleetHost = 'app' | 'daemon';

/** The ONE line #461 flips lives in fleet-host-default.ts (its own file, its own commit). */
export const DEFAULT_FLEET_HOST: FleetHost = DEFAULT;

export const FLEET_HOSTS: readonly FleetHost[] = ['app', 'daemon'];

/** An explicit 'app' | 'daemon' always wins (the rollback is writing 'app'); anything else — absent, hand-edited, future — reads the default. */
export function normalizeFleetHost(raw: unknown): FleetHost {
  return raw === 'daemon' || raw === 'app' ? raw : DEFAULT_FLEET_HOST;
}

/** What this process does after the start decision. `hostd` = the windowless daemon (runs the host services, no window). */
export type StartRole = 'host' | 'hostd' | 'client' | 'exit';

export interface StartRoleInput {
  /** `process.env.ORCHESTRA_ROLE` — 'hostd' = the process was started as the daemon. */
  envRole: string | undefined;
  fleetHost: FleetHost;
  /** `decideHostRole` over the ONE lock record — the verdict if THIS process asked to be the host. */
  hostVerdict: HostRole;
}

export interface StartRoleDecision {
  role: StartRole;
  reason: string;
}

/**
 * The role at start, from the Settings value + the lock verdict. Pure.
 *  - daemon process: runs only when fleetHost = 'daemon' AND the lock says host; else exits (never a window, never a second host).
 *  - app process, fleetHost = 'app': today's behaviour — host when the lock says host, a client when a host (a daemon left running) holds it.
 *  - app process, fleetHost = 'daemon': never takes the host seat from a live daemon (client); with NO daemon alive it falls back to hosting
 *    itself and says so — a fleet with no coordinator is worse than the in-app one (the unit that starts the daemon is another ticket).
 */
export function decideStartRole(input: StartRoleInput): StartRoleDecision {
  const { envRole, fleetHost, hostVerdict } = input;
  if (envRole === 'hostd') {
    if (fleetHost !== 'daemon') return { role: 'exit', reason: "ORCHESTRA_ROLE=hostd but the Settings value fleetHost is 'app' — the app is the host" };
    if (hostVerdict === 'host') return { role: 'hostd', reason: "fleetHost='daemon' and the host lock is free — this daemon is the host" };
    return { role: 'exit', reason: `another host holds the lock (verdict ${hostVerdict}) — a second host never runs` };
  }
  if (hostVerdict === 'exit') return { role: 'exit', reason: 'the host lock says exit' };
  if (hostVerdict === 'client') return { role: 'client', reason: `a live host holds the lock (fleetHost='${fleetHost}')` };
  if (fleetHost === 'daemon') return { role: 'host', reason: "fleetHost='daemon' but no daemon holds the lock — the app hosts until one starts" };
  return { role: 'host', reason: "fleetHost='app' — the app is the host" };
}
