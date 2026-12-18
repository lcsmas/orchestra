// #457 (B2a, ADR 0013) — the daemon-side wiring: serve the captured host handlers to the attached app over the attach socket, fan the host's pushes out to it, and re-raise parked requests on every attach.
// The pure transport is hostd-server.ts; the method table is hostd-methods.ts. `startHostdAttachServer` is called by the daemon's host start (#456's `startHostServices`), never by the in-app host.
import { onBroadcast, orchestraHome, platform } from './platform';
import { scoped } from './logger';
import { store } from './store';
import { sdkLiveAnswerables } from './agent-sdk';
import { METHOD_IPC_CHANNELS } from './api-handlers';
import { defaultAttachSocketPath } from './hostd-client';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOSTD_ATTACH_TOKEN_NAME } from '../shared/hostd-protocol';
import { createAttachServer, type AttachServer } from './hostd-server';
import { buildHostMethods, missingHostMethods } from './hostd-methods';
import { serverHandshake } from './hostd-handshake-wiring';
import { reverseServerSeams } from './hostd-reverse-wiring';
import { bindDaemonLink } from './host-clients';
import { focusHostMethods, withFocusSeams } from './hostd-focus';
import { profilesHostMethods } from './hostd-profiles';
import { appTerminalsHostMethods, clearAppTerminals } from './hostd-app-terminals';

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

/** #462: the records of the profils navigateur the attached app's service reads and writes (the panels live in the app). */
const profileDaemonDeps = {
  read: () => ({ profiles: store.getBrowserProfiles(), workspaces: store.workspaces.map((w) => ({ id: w.id, browserProfileId: w.browserProfileId })) }),
  write: (next: Parameters<typeof store.setBrowserProfiles>[0]) => store.setBrowserProfiles(next),
  setWorkspace: async (wsId: string, profileId: string | undefined) => {
    const ws = store.getWorkspace(wsId);
    if (!ws) return;
    const updated = { ...ws, browserProfileId: profileId }; // `undefined`, not a deleted key: the renderer MERGES a workspace:update
    await store.upsertWorkspace(updated);
    platform.broadcast('workspace:update', updated);
  },
};

export async function startHostdAttachServer(captured: ReadonlyMap<string, (event: any, ...args: any[]) => unknown>): Promise<AttachServer> {
  if (server) return server;
  const missing = missingHostMethods(captured, METHOD_IPC_CHANNELS);
  if (missing.length) hlog.warn(`hostd: ${missing.length} host method(s) have no registered handler: ${missing.join(', ')}`);
  // a fresh token per daemon start in a 0600 file: the socket accepts nobody who cannot read it (Node has no peer-credential read on a unix socket)
  const tokenFile = path.join(orchestraHome(), HOSTD_ATTACH_TOKEN_NAME);
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(orchestraHome(), { recursive: true });
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  fs.chmodSync(tokenFile, 0o600);
  // #458: the attached app IS the desktop client — `desktopAttached` reads the link, its attach / detach edge re-raises what was parked across a restart
  const focusSeams = withFocusSeams({ ...reverseServerSeams() }); // #843 reverse calls + #842 focus
  const link = bindDaemonLink(() => server?.clientCount() ?? 0);
  server = await createAttachServer({
    token,
    socketPath: defaultAttachSocketPath(orchestraHome()),
    methods: new Map([...buildHostMethods(captured, METHOD_IPC_CHANNELS), ...focusHostMethods(), ...profilesHostMethods(profileDaemonDeps), ...appTerminalsHostMethods()]), // #842: setFocus / notificationClick are daemon-only calls (no OrchestraAPI member)
    hostVersion: platform.getAppVersion(),
    answerHello: serverHandshake(platform.getAppVersion()), // #846: build + protocol judged on the first line
    ...focusSeams, // #843: host → app requests ride the attach socket; #842: the client's focus + the notification replay; #458: the attach edge feeds noteClientsChanged
    onAttach: (write) => { focusSeams.onAttach(write); link.onAttach(); },
    onDetach: () => { focusSeams.onDetach(); link.onDetach(); clearAppTerminals(); },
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
  try {
    fs.unlinkSync(path.join(orchestraHome(), HOSTD_ATTACH_TOKEN_NAME));
  } catch {
    /* gone */
  }
}
