// The host-level `fleetHost` setting (#456 owns the choice at boot, #461 owns the DEFAULT): which process holds the fleet lock
// and runs the host mechanisms — the Electron app, or the windowless daemon (ADR 0013). Absent / malformed ⇒ the default.
import { DEFAULT_FLEET_HOST } from './fleet-host-default.ts';

export type FleetHost = 'app' | 'daemon';
export const FLEET_HOSTS: readonly FleetHost[] = ['app', 'daemon'];

export function normalizeFleetHost(raw: unknown): FleetHost {
  return raw === 'app' || raw === 'daemon' ? raw : DEFAULT_FLEET_HOST;
}
