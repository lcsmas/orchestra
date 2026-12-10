// #457 (B2a, ADR 0013) — the daemon-side wiring: serve the captured host handlers to the attached app over the attach socket, fan the host's pushes out to it, and re-raise parked requests on every attach.
// The pure transport is hostd-server.ts; the method table is hostd-methods.ts. `startHostdAttachServer` is called by the daemon's host start (#456's `startHostServices`), never by the in-app host.
import { onBroadcast, orchestraHome, platform } from './platform';
import { scoped } from './logger';
import { store } from './store';
import { sdkLiveAnswerables } from './agent-sdk';
import { METHOD_IPC_CHANNELS } from './api-handlers';
import { defaultAttachSocketPath } from './hostd-client';
import { createAttachServer, type AttachServer } from './hostd-server';
import { buildHostMethods, missingHostMethods } from './hostd-methods';

const hlog = scoped('hostd');
let server: AttachServer | null = null;

/** Requests parked in the host (permission / AskUserQuestion / dialogs / elicitations): re-pushed as `agent:event` so a (re)attached app shows their cards again — the renderer fold de-dupes by requestId. */
export function parkedPushes(): Array<{ ch: string; args: unknown[] }> {
  const out: Array<{ ch: string; args: unknown[] }> = [];
  for (const w of store.workspaces) {
    for (const ev of sdkLiveAnswerables(w.id) ?? []) out.push({ ch: 'agent:event', args: [w.id, ev] });
  }
  return out;
}

export async function startHostdAttachServer(captured: ReadonlyMap<string, (event: any, ...args: any[]) => unknown>): Promise<AttachServer> {
  if (server) return server;
  const missing = missingHostMethods(captured, METHOD_IPC_CHANNELS);
  if (missing.length) hlog.warn(`hostd: ${missing.length} host method(s) have no registered handler: ${missing.join(', ')}`);
  server = await createAttachServer({
    socketPath: defaultAttachSocketPath(orchestraHome()),
    methods: buildHostMethods(captured, METHOD_IPC_CHANNELS),
    hostVersion: platform.getAppVersion(),
    parked: parkedPushes,
    subscribe: onBroadcast,
    log: (m) => hlog.info(m),
  });
  return server;
}

export async function stopHostdAttachServer(): Promise<void> {
  const s = server;
  server = null;
  await s?.close();
}
