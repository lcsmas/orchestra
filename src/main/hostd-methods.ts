// #457 (B2a) — the host method table of the daemon transport. Pure: no electron, no platform. The daemon runs the SAME registrars as the app (bus-pane, pause-ui-host, … and the METHOD_IPC_CHANNELS loop of
// index.ts) with `ipcMain.handle` captured by `captureIpcHandle`, so every host channel answers through the transport with the exact handler the in-app host would have run.
import { HOST_API_METHODS, HOST_REGISTRAR_CHANNELS } from '../shared/host-api-split.ts';
import type { HostMethod } from './hostd-server.ts';

type IpcLike = { handle: (channel: string, fn: (event: any, ...args: any[]) => unknown) => void };

/** Replace `ipc.handle` with a recorder: every registration lands in the returned map instead of on Electron's ipcMain. Returns the map and a restore function. */
export function captureIpcHandle(ipc: IpcLike): { handlers: Map<string, (event: any, ...args: any[]) => unknown>; restore: () => void } {
  const handlers = new Map<string, (event: any, ...args: any[]) => unknown>();
  const original = ipc.handle;
  ipc.handle = (channel, fn) => {
    handlers.set(channel, fn);
  };
  return { handlers, restore: () => void (ipc.handle = original) };
}

/** member → ipcMain channel for every host member (the table's channel, or the registrar's). */
export function hostChannelOf(tableChannels: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of HOST_API_METHODS) {
    const ch = tableChannels[m] ?? HOST_REGISTRAR_CHANNELS[m];
    if (ch) out[m] = ch;
  }
  return out;
}

/** The members of HOST_API_METHODS the capture did not receive a handler for (or that have no channel at all): the daemon would answer them « no host method ». */
export function missingHostMethods(captured: ReadonlyMap<string, unknown>, tableChannels: Readonly<Record<string, string>>): string[] {
  const ch = hostChannelOf(tableChannels);
  return HOST_API_METHODS.filter((m) => !ch[m] || !captured.has(ch[m]));
}

/** OrchestraAPI member → handler, for the members forwarded to the daemon. Never contains a frontend-only member. */
export function buildHostMethods(captured: ReadonlyMap<string, (event: any, ...args: any[]) => unknown>, tableChannels: Readonly<Record<string, string>>): Map<string, HostMethod> {
  const ch = hostChannelOf(tableChannels);
  const out = new Map<string, HostMethod>();
  for (const m of HOST_API_METHODS) {
    const h = ch[m] ? captured.get(ch[m]) : undefined;
    if (h) out.set(m, h as HostMethod);
  }
  return out;
}

// ── the client side ────────────────────────────────────────────────────────────────────────────────────
/** The ipcMain channel the app pushes its link state on (OrchestraAPI.onHostLink). */
export const HOST_LINK_CHANNEL = 'hostd:link';

type ClientLike = { call: (method: string, args: unknown[]) => Promise<unknown> };
type IpcRegister = { removeHandler: (channel: string) => void; handle: (channel: string, fn: (event: any, ...args: any[]) => unknown) => void };

/** Make every host channel of THIS app forward to the daemon: the handlers index.ts registered for the in-app host are replaced; the interactive terminals (`terminals`, hostd-terminals.ts) run in the app and replace the table's handlers. Returns the channels now forwarded / bound to the app's terminals. */
export function installForwarders(ipc: IpcRegister, client: ClientLike, tableChannels: Readonly<Record<string, string>>, terminals: Readonly<Record<string, (...args: any[]) => unknown>>): { forwarded: string[]; local: string[] } {
  const ch = hostChannelOf(tableChannels);
  const forwarded: string[] = [];
  for (const [member, channel] of Object.entries(ch)) {
    ipc.removeHandler(channel);
    ipc.handle(channel, (_e, ...args) => client.call(member, args));
    forwarded.push(channel);
  }
  const local: string[] = [];
  for (const [member, run] of Object.entries(terminals)) {
    const channel = tableChannels[member];
    if (!channel) continue;
    ipc.removeHandler(channel);
    ipc.handle(channel, (_e, ...args) => run(...args));
    local.push(channel);
  }
  return { forwarded, local };
}

// ── #846: the update strip + « Relancer » answer about the APP, so they never ride the transport ────────────────
/** Host members an attached app answers ITSELF (its own AppImage vs the daemon's build, its own relaunch): forwarding them would run « Relancer » in the daemon = a unit restart, the app untouched. */
export const APP_LOCAL_HOST_MEMBERS: readonly string[] = ['appUpdateState', 'relaunchInstalled'];
/** The daemon's own strip push: the attached window shows the app's strip (app-update-host, against the daemon's build), not the daemon's. */
export const DAEMON_PUSH_DROPPED: readonly string[] = ['appUpdate:update'];

// ── #458 open point: `host:open` — the daemon asks the attached desktop to open something on ITS display ────────────
export const HOST_OPEN_CHANNEL = 'host:open';
export interface HostOpenRequest { kind: 'url' | 'path' | 'reveal' | 'login'; url?: string; path?: string; accountId?: string; label?: string }
export interface HostOpenDeps {
  openUrl: (url: string) => void | Promise<unknown>;
  openPath: (p: string) => void | Promise<unknown>;
  openLogin: (accountId: string, url: string, label?: string) => void;
  /** #458: show a file in the file manager (`reveal`). */
  reveal: (p: string) => void | Promise<unknown>;
}

/** Run one `host:open` push on the client's own display. Returns false for a frame it does not understand (nothing is opened). The app binds `deps` to `host-clients.ts` `openLocal` (#458). */
export function runHostOpen(args: unknown[], deps: HostOpenDeps): boolean {
  const r = args[0] as Partial<HostOpenRequest> | undefined;
  if (!r || typeof r !== 'object') return false;
  if (r.kind === 'url' && typeof r.url === 'string') return void deps.openUrl(r.url), true;
  if (r.kind === 'path' && typeof r.path === 'string') return void deps.openPath(r.path), true;
  if (r.kind === 'reveal' && typeof r.path === 'string') return void deps.reveal(r.path), true;
  if (r.kind === 'login' && typeof r.accountId === 'string' && typeof r.url === 'string') return deps.openLogin(r.accountId, r.url, r.label), true;
  return false;
}
