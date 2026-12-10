// #458 — the no-client contract of the host (ADR 0013). Who is attached (the desktop app, the phone, Slack), which requests are
// PARKED (nobody connected to answer), the re-raise of a request parked across a daemon restart, and the ONE place host code
// opens something on a screen (never the daemon's display). Electron-free: every effect is a port wired at boot (index.ts).
import fs from 'node:fs';
import path from 'node:path';
import { platform, orchestraHome } from './platform/index.ts';
import { processKindFromEnv } from '../shared/host-role.ts';

export type ClientKind = 'desktop' | 'phone' | 'slack';

/** What a refusal says when a host action needs a person's screen and none is attached (stories 29, 30). */
export const NO_CLIENT_MESSAGE = 'no Orchestra app is attached — open Orchestra, then run this again';

export interface HostClientsPorts {
  /** The desktop app is attached (a window in the single-process app; the hostd client on the daemon socket, #457). */
  desktopAttached(): boolean;
  /** The phone has a live stream open on the Accès mobile feed. */
  phoneConnected(): boolean;
  /** The Slack process is connected AND an owner is paired (nobody to answer otherwise). */
  slackConnected(): boolean;
  /** Workspaces with an answerable parked RIGHT NOW in the live sessions (agent-sdk). */
  liveParked(): Array<{ wsId: string; requests: number }>;
  /** Reattach a detached keeper session: the CLI redelivers its parked `can_use_tool` on the handshake (docs/spikes/keeper-findings.md S4). */
  reattachSession(wsId: string): Promise<boolean>;
  /** Whether the host holds a live in-memory session for `wsId`. */
  hasSession(wsId: string): boolean;
  /** Whether the member's keeper (and so its CLI, still waiting on the callback) is alive — a record is dropped ONLY when it is not. */
  keeperAlive(wsId: string): Promise<boolean>;
  /** Slack can answer for `wsId` (a fil lié): Slack counts as a client of THAT workspace's requests only. */
  slackReaches(wsId: string): boolean;
  /** Directory of the parked-request record (ORCHESTRA_HOME). */
  home(): string;
  /** Run `fn` on the user's display: only the single-process app ever does (the daemon pushes instead). */
  openLocal(req: OpenRequest): Promise<void>;
  /** Push `req` to the attached desktop client (the daemon's `host:open` push, #457). */
  pushToClient(req: OpenRequest): void;
  /** True when this process is the daemon (ORCHESTRA_ROLE=hostd) — its display is never the user's. */
  isDaemon(): boolean;
  log?(line: string): void;
}

/** Run one open on THIS process's own display (the app, or the single-process host). The attached app binds `runHostOpen`'s deps to this. */
export async function openLocal(req: OpenRequest): Promise<void> {
  if (req.kind === 'external') await platform.openExternal(req.url);
  else if (req.kind === 'path') {
    const err = await platform.openPath(req.path);
    if (err) throw new Error(err);
  } else if (req.kind === 'reveal') platform.showItemInFolder(req.path);
  else platform.openAccountLoginUrl(req.accountId, req.url, req.label);
}

/** The `host:open` frame #457's client understands (`HostOpenRequest`, hostd-methods.ts). */
export function toWireOpen(req: OpenRequest): { kind: 'url' | 'path' | 'reveal' | 'login'; url?: string; path?: string; accountId?: string; label?: string } {
  switch (req.kind) {
    case 'external': return { kind: 'url', url: req.url };
    case 'path': return { kind: 'path', path: req.path };
    case 'reveal': return { kind: 'reveal', path: req.path };
    default: return { kind: 'login', accountId: req.accountId, url: req.url, label: req.label };
  }
}

/** Defaults: the desktop is attached while the platform can push; the phone / Slack / sessions are wired by index.ts at boot. */
const defaultPorts: HostClientsPorts = {
  desktopAttached: () => platform.canBroadcast(),
  phoneConnected: () => false,
  slackConnected: () => false,
  liveParked: () => [],
  reattachSession: async () => false,
  hasSession: () => false,
  keeperAlive: async () => false,
  slackReaches: () => true,
  home: () => orchestraHome(),
  openLocal: (req) => openLocal(req),
  pushToClient: (req) => platform.broadcast('host:open', toWireOpen(req)),
  isDaemon: () => processKindFromEnv(process.env) === 'hostd', // #455's role module
};
let ports: HostClientsPorts = defaultPorts;
/** Wire the real sources (boot) or a test's fakes; absent entries keep the default. `null` restores every default. */
export function configureHostClients(p: Partial<HostClientsPorts> | null): void {
  ports = p ? { ...ports, ...p } : defaultPorts;
  lastConnected = new Set();
}
function P(): HostClientsPorts {
  return ports;
}

/** The clients attached right now. A permission request is « parked » exactly when this is empty. */
export function connectedClientKinds(): ClientKind[] {
  const p = P();
  const out: ClientKind[] = [];
  if (p.desktopAttached()) out.push('desktop');
  if (p.phoneConnected()) out.push('phone');
  if (p.slackConnected()) out.push('slack');
  return out;
}

export interface ParkedView {
  wsId: string;
  requests: number;
}

/** What a `bus-status` / sidebar reader sees: the requests the agents wait on with NO client connected to answer them.
 *  Empty while ANY client (desktop, phone, Slack) is connected — the request then « goes to it » and is only `waiting` (criterion 2).
 *  A request Slack cannot reach is not hidden by that: see `slackUnreachable`. */
export function parkedRequests(): ParkedView[] {
  if (connectedClientKinds().length > 0) return [];
  // a request that outlived the host (the CLI still waits on it) is parked too, until a client reattaches and it is re-raised
  const live = P().liveParked().filter((r) => r.requests > 0);
  const across = parkedAcrossRestart().filter((ws) => !live.some((r) => r.wsId === ws)).map((wsId) => ({ wsId, requests: 1 }));
  return [...live, ...across];
}

/** Slack is the ONLY client and a request waits in a workspace with no fil lié: connected, but Slack cannot show it — a separate fact from « parked ». */
export function slackUnreachable(): ParkedView[] {
  const kinds = connectedClientKinds();
  if (kinds.length !== 1 || kinds[0] !== 'slack') return [];
  return P().liveParked().filter((r) => r.requests > 0 && !P().slackReaches(r.wsId));
}

// ── The record that survives a daemon restart ───────────────────────────────
// The in-memory `pending` map dies with the host; the CLI (kept alive by its keeper) still waits on the callback. Which
// workspaces had a request parked is therefore written down, so a client that attaches later can have each one reattached.

type ParkedRecord = Map<string, Set<string>>;

function recordPath(): string {
  return path.join(P().home(), 'parked-requests.json');
}
function readRecord(): ParkedRecord {
  try {
    const raw = JSON.parse(fs.readFileSync(recordPath(), 'utf8')) as { [wsId: string]: unknown };
    const m: ParkedRecord = new Map();
    for (const [ws, ids] of Object.entries(raw)) if (Array.isArray(ids)) m.set(ws, new Set(ids.filter((i): i is string => typeof i === 'string')));
    return m;
  } catch {
    return new Map(); // absent / corrupt → nothing to re-raise
  }
}
function writeRecord(m: ParkedRecord): void {
  const p = recordPath();
  try {
    if (m.size === 0) {
      fs.rmSync(p, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const obj: { [ws: string]: string[] } = {};
    for (const [ws, ids] of m) obj[ws] = [...ids];
    fs.writeFileSync(`${p}.tmp`, JSON.stringify(obj));
    fs.renameSync(`${p}.tmp`, p);
  } catch (e) {
    P().log?.(`host-clients: parked record not written: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** A request is parked in `wsId`'s live session (agent-sdk `canUseTool`). Never throws: a missing record only costs the re-raise. */
export function noteParked(wsId: string, requestId: string): void {
  const m = readRecord();
  (m.get(wsId) ?? m.set(wsId, new Set()).get(wsId)!).add(requestId);
  writeRecord(m);
}

/** The request settled (answered, interrupted, turn end): forget it. */
export function noteSettled(wsId: string, requestId: string): void {
    const m = readRecord();
  const ids = m.get(wsId);
  if (!ids?.delete(requestId)) return;
  if (ids.size === 0) m.delete(wsId);
  writeRecord(m);
}

/** Workspaces whose request was parked before this process started and is not live in a session here yet. */
export function parkedAcrossRestart(): string[] {
  const p = P();
  return [...readRecord().keys()].filter((ws) => !p.hasSession(ws));
}

/** Re-raise every request parked across a restart, now that `client` is attached: reattach the keeper session, whose CLI
 *  redelivers the pending `can_use_tool` through the SAME `canUseTool` — so it is parked again, answerable from every surface,
 *  and nothing is denied. A workspace with no keeper left has no CLI waiting: its stale record is dropped. */
const reraising = new Set<string>();
export async function reraiseParkedRequestsAsync(client: ClientKind): Promise<string[]> {
  const p = P();
  const raised: string[] = [];
  for (const wsId of parkedAcrossRestart()) {
    if (reraising.has(wsId)) continue; // two clients attaching at once: ONE reattach per workspace
    reraising.add(wsId);
    try {
      let ok = false;
      try {
        ok = await p.reattachSession(wsId);
      } catch (e) {
        p.log?.(`host-clients: reattach ${wsId} failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (ok) {
        raised.push(wsId);
      } else if (!p.hasSession(wsId) && !(await p.keeperAlive(wsId).catch(() => true))) {
        const m = readRecord();
        m.delete(wsId);
        writeRecord(m); // the keeper is gone: no CLI waits for an answer. A live keeper whose reattach failed keeps its record (retried at the next edge)
      }
    } finally {
      reraising.delete(wsId);
    }
  }
  if (raised.length) p.log?.(`host-clients: ${client} attached — ${raised.length} parked request(s) re-raised (${raised.join(', ')})`);
  return raised;
}

/** Frozen interface (c4): re-raise the requests parked across a daemon restart when a client reattaches. */
export function reraiseParkedRequests(client: ClientKind): void {
  void reraiseParkedRequestsAsync(client).catch((e) => ports.log?.(`host-clients: re-raise failed: ${e instanceof Error ? e.message : String(e)}`));
}

let lastConnected = new Set<ClientKind>();
/** A client may have (re)connected: call from each client's connect edge. The first time a kind goes from absent to attached it
 *  re-raises what was parked across a restart. Idempotent while the kind stays attached. */
export function noteClientsChanged(): void {
  const now = new Set(connectedClientKinds());
  for (const k of now) if (!lastConnected.has(k)) reraiseParkedRequests(k);
  lastConnected = now;
}


/** The daemon's attach link IS the desktop client: bind `desktopAttached` to it and call `noteClientsChanged` on its attach / detach edge
 *  (deferred one tick: the server flips its holder before it calls onAttach, and clears it before onDetach). */
export function bindDaemonLink(clientCount: () => number): { onAttach: () => void; onDetach: () => void } {
  configureHostClients({ desktopAttached: () => clientCount() > 0 });
  const edge = (): void => void setImmediate(noteClientsChanged);
  return { onAttach: edge, onDetach: edge };
}

// ── Opening something on a screen ───────────────────────────────────────────
export type OpenRequest =
  | { kind: 'external'; url: string }
  | { kind: 'path'; path: string }
  | { kind: 'reveal'; path: string }
  | { kind: 'account-login'; accountId: string; url: string; label?: string };

export type OpenOutcome = { ok: true; via: 'local' | 'pushed' } | { ok: false; error: string };

/** The ONE way host code opens a URL / file / folder / login window. In the single-process app the display IS the user's: run it.
 *  In the daemon it is never run there — pushed to the attached desktop client, or refused with « open Orchestra ». */
export async function openOnClient(req: OpenRequest): Promise<OpenOutcome> {
  const p = P();
  if (!p.isDaemon()) {
    await p.openLocal(req);
    return { ok: true, via: 'local' };
  }
  if (!p.desktopAttached()) return { ok: false, error: NO_CLIENT_MESSAGE };
  p.pushToClient(req);
  return { ok: true, via: 'pushed' };
}

/** A host action that needs the desktop app (account login, the agent browser): the refusal text, or null when it can run. */
export function requireDesktopClient(): string | null {
  return connectedClientKinds().includes('desktop') ? null : NO_CLIENT_MESSAGE;
}
