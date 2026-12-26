// #1046 — the window's counting, bound to the feature catalogue + store (#1045). Installed in the APP role only: the daemon never counts a forwarded call (#1044, counted once where the act starts).
import { partOf } from '../shared/feature-catalogue.ts';
import { recordAbandon, recordUse } from './feature-store.ts';
import { HOST_REGISTRAR_CHANNELS } from '../shared/host-api-split.ts';
import { channelMembers, createWindowUsage, instrumentIpc, type WindowUsage } from '../shared/window-usage.ts';

/** Install the counter on the app's ipcMain — call BEFORE the first registration. `tableChannels` = METHOD_IPC_CHANNELS, `home` = ORCHESTRA_HOME. */
export function installWindowUsage(ipc: Parameters<typeof instrumentIpc>[0], tableChannels: Readonly<Record<string, string>>, home: () => string): WindowUsage {
  const source = 'human' as const;
  const usage = createWindowUsage({
    partOf,
    // The write is synchronous SQLite: after the call has answered, never before.
    emploi: (x) => void setImmediate(() => recordUse(home(), { ...x, source })),
    abandon: (x) => void setImmediate(() => recordAbandon(home(), { ...x, source })),
  });
  const members = channelMembers(tableChannels, HOST_REGISTRAR_CHANNELS);
  instrumentIpc(ipc, usage, () => members);
  return usage;
}
