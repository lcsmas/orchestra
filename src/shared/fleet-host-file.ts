// #456 — `fleetHost` straight from a store.json file: SYNC, before the store loads (the role is decided at start). Unreadable / absent / unknown → DEFAULT_FLEET_HOST.
import fs from 'node:fs';
import { normalizeFleetHost, type FleetHost } from './fleet-host.ts';

export function readFleetHostFromFile(file: string): FleetHost {
  try {
    return normalizeFleetHost((JSON.parse(fs.readFileSync(file, 'utf8')) as { fleetHost?: unknown }).fleetHost);
  } catch {
    return normalizeFleetHost(undefined);
  }
}
