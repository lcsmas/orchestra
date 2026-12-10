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

const TERMINALS_NOT_ATTACHED = 'Terminals (Run script, nvim, account login) run in the app, and are not available while it is attached to the daemon yet.';

/** Members that start an interactive PTY: the PTY would live in the app but its worktree / account state is the daemon's, so while attached they answer a clear message (a later ticket moves the PTY stream). */
export const TERMINAL_STUBS: Readonly<Record<string, (...args: any[]) => unknown>> = {
  runScriptStart: () => Promise.reject(new Error(TERMINALS_NOT_ATTACHED)),
  runScriptStop: () => Promise.resolve(),
  runScriptScrollback: () => Promise.resolve(''),
  runScriptStatus: () => Promise.resolve(false),
  nvimStart: () => Promise.reject(new Error(TERMINALS_NOT_ATTACHED)),
  accountLoginStart: () => Promise.reject(new Error(TERMINALS_NOT_ATTACHED)),
  accountLoginStop: () => Promise.resolve(),
  accountLoginOpenUrl: () => Promise.reject(new Error(TERMINALS_NOT_ATTACHED)),
};

type ClientLike = { call: (method: string, args: unknown[]) => Promise<unknown> };
type IpcRegister = { removeHandler: (channel: string) => void; handle: (channel: string, fn: (event: any, ...args: any[]) => unknown) => void };

/** Make every host channel of THIS app forward to the daemon: the handlers index.ts registered for the in-app host are replaced; terminals get their stub. Returns the channels now forwarded. */
export function installForwarders(ipc: IpcRegister, client: ClientLike, tableChannels: Readonly<Record<string, string>>): { forwarded: string[]; stubbed: string[] } {
  const ch = hostChannelOf(tableChannels);
  const forwarded: string[] = [];
  for (const [member, channel] of Object.entries(ch)) {
    ipc.removeHandler(channel);
    ipc.handle(channel, (_e, ...args) => client.call(member, args));
    forwarded.push(channel);
  }
  const stubbed: string[] = [];
  for (const [member, stub] of Object.entries(TERMINAL_STUBS)) {
    const channel = tableChannels[member];
    if (!channel) continue;
    ipc.removeHandler(channel);
    ipc.handle(channel, (_e, ...args) => stub(...args));
    stubbed.push(channel);
  }
  return { forwarded, stubbed };
}

// ── #458 open point: `host:open` — the daemon asks the attached desktop to open something on ITS display ────────────
export const HOST_OPEN_CHANNEL = 'host:open';
export interface HostOpenRequest { kind: 'url' | 'path' | 'login'; url?: string; path?: string; accountId?: string; label?: string }
export interface HostOpenDeps {
  openUrl: (url: string) => void | Promise<unknown>;
  openPath: (p: string) => void | Promise<unknown>;
  openLogin: (accountId: string, url: string, label?: string) => void;
}

/** Run one `host:open` push on the client's own display. Returns false for a frame it does not understand (nothing is opened). #458's `host-clients.ts openLocal` replaces `deps` at its CONNECT. */
export function runHostOpen(args: unknown[], deps: HostOpenDeps): boolean {
  const r = args[0] as Partial<HostOpenRequest> | undefined;
  if (!r || typeof r !== 'object') return false;
  if (r.kind === 'url' && typeof r.url === 'string') return void deps.openUrl(r.url), true;
  if (r.kind === 'path' && typeof r.path === 'string') return void deps.openPath(r.path), true;
  if (r.kind === 'login' && typeof r.accountId === 'string' && typeof r.url === 'string') return deps.openLogin(r.accountId, r.url, r.label), true;
  return false;
}
