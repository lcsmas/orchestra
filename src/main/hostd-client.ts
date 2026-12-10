// #457 (B2a, ADR 0013) — the app's side of the daemon transport (frozen v1: `attachHostdClient`). One NDJSON socket, `call(method, args)` for a host method, `onPush` for the host's pushes,
// reconnect on its own with a backoff when the daemon restarts. Pure node (no electron import).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  HOSTD_ATTACH_SOCKET_NAME,
  HOSTD_ATTACH_TOKEN_NAME,
  HOSTD_LINE_MAX,
  HOSTD_PROTOCOL,
  createLineReader,
  encodeLine,
  type HostLinkState,
  type HostMsg,
} from '../shared/hostd-protocol.ts';

export type { HostLinkState };

export interface HostdClient {
  /** Call an OrchestraAPI member on the daemon. Rejects at once (never hangs) while the link is down. */
  call(method: string, args: unknown[]): Promise<unknown>;
  onPush(cb: (channel: string, args: unknown[]) => void): () => void;
  onLink(cb: (s: HostLinkState) => void): () => void;
  link(): HostLinkState;
  close(): void;
}

export class HostdLinkError extends Error {
  readonly reason: 'down' | 'refused' | 'too-large' | 'closed';
  constructor(message: string, reason: 'down' | 'refused' | 'too-large' | 'closed') {
    super(message);
    this.name = 'HostdLinkError';
    this.reason = reason;
  }
}

export interface AttachOpts {
  socketPath?: string;
  appVersion?: string;
  /** reconnect backoff (ms): first delay and cap. */
  retryMinMs?: number;
  retryMaxMs?: number;
  lineMax?: number;
  /** how long one attach attempt may take before it counts as down. */
  attachTimeoutMs?: number;
  /** The app's pid as the lock sees it (default process.pid): the same pid reconnecting replaces its stale socket, another pid is refused. Overridable for tests. */
  pid?: number;
  /** The attach token (default: read from `<home>/hostd-attach.token`). */
  token?: string;
  /** #846 build/protocol handshake seam: the FIRST line of every (re)connect (default: the built-in hello). */
  helloLine?: () => string;
  /** Judge the daemon's reply to the first line. `ok:false` = no host call is ever forwarded; `message` is surfaced to the window. */
  checkReply?: (line: string) => { ok: true; build?: string; hostPid?: number } | { ok: false; message: string };
  /** The daemon's build once a hello passed; null on disconnect (feeds the update strip). */
  onDaemonBuild?: (build: string | null) => void;
  /** #843 reverse-call seam: a daemon frame this client does not know (`{rq,method,payload}`) goes here with a writer back to the daemon (→ `answerHostRequest`). */
  onUnknownFrame?: (frame: unknown, write: (frame: unknown) => void) => void;
}

/** The daemon's attach token, read from its 0600 file (null when absent/unreadable → the daemon is then refusing us or is not there). */
export function readAttachToken(home: string): string | null {
  try {
    return fs.readFileSync(path.join(home, HOSTD_ATTACH_TOKEN_NAME), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export function defaultAttachSocketPath(home: string): string {
  return path.join(home, HOSTD_ATTACH_SOCKET_NAME);
}

/** Sync, at boot: is something at the attach socket path? (A cheap hint — `attachHostdClient` is the real answer; a stale file makes the attach fail and the app runs as the host.) */
export function hostdSocketPresent(socketPath: string): boolean {
  try {
    return fs.statSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

/** Attach to the daemon (default socket: `<ORCHESTRA_HOME|~/.orchestra>/hostd-attach.sock`). Resolves once the FIRST attach is acknowledged; rejects with `HostdLinkError('refused')` when another app holds the client lock,
 *  or with the connect error when no daemon answers (the caller then runs as the host itself). After that the client reconnects alone, forever, until `close()`. */
export async function attachHostdClient(opts: AttachOpts = {}): Promise<HostdClient> {
  const socketPath = opts.socketPath ?? defaultAttachSocketPath(process.env.ORCHESTRA_HOME || path.join(process.env.HOME ?? '.', '.orchestra'));
  const tokenOf = (): string | undefined => opts.token ?? readAttachToken(path.dirname(socketPath)) ?? undefined;
  const retryMin = opts.retryMinMs ?? 250;
  const retryMax = opts.retryMaxMs ?? 2000;
  const lineMax = opts.lineMax ?? HOSTD_LINE_MAX;
  const attachTimeout = opts.attachTimeoutMs ?? 8000;

  let sock: net.Socket | null = null;
  let link: HostLinkState = { state: 'reconnecting', reason: 'attaching' };
  let closed = false;
  let lastHostPid: number | null = null;
  let seq = 0;
  let retryTimer: NodeJS.Timeout | null = null;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const pushCbs = new Set<(c: string, a: unknown[]) => void>();
  const linkCbs = new Set<(s: HostLinkState) => void>();

  const setLink = (s: HostLinkState): void => {
    link = s;
    for (const cb of [...linkCbs]) {
      try {
        cb(s);
      } catch {
        /* a listener must not break the link */
      }
    }
  };
  const failPending = (err: Error): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  /** One attach attempt: resolves with the ack, rejects with the connect error / the refusal. */
  const attachOnce = (): Promise<{ s: net.Socket; hostPid: number; hostVersion: string }> =>
    new Promise((resolve, reject) => {
      const s = net.createConnection(socketPath);
      let acked = false;
      const timer = setTimeout(() => {
        s.destroy();
        reject(new HostdLinkError('the daemon did not answer the attach in time', 'down'));
      }, attachTimeout);
      const reader = createLineReader({
        max: lineMax,
        onOverflow: (prefix) => {
          // an over-cap reply: settle its request by id instead of leaving it hanging
          const id = /^\{"t":"res","id":(\d+),/.exec(prefix)?.[1];
          const p = id ? pending.get(Number(id)) : undefined;
          if (p) {
            pending.delete(Number(id));
            p.reject(new HostdLinkError('the daemon reply is too large for the daemon link', 'too-large'));
          }
        },
        onLine: (line) => {
          if (!acked && opts.checkReply) {
            // a transport-level refusal (client lock, token, protocol) is honoured whatever the injected checker thinks of the line
            let refusal: string | null = null;
            try {
              const f = JSON.parse(line) as { t?: string; message?: string };
              if (f.t === 'refused') refusal = f.message ?? 'refused by the daemon';
            } catch {
              /* not JSON: the injected checker judges it */
            }
            const d = refusal !== null ? ({ ok: false, message: refusal } as const) : opts.checkReply(line);
            clearTimeout(timer);
            if (!d.ok) {
              s.destroy();
              reject(new HostdLinkError(d.message, 'refused'));
              return;
            }
            acked = true;
            opts.onDaemonBuild?.(d.build ?? null);
            resolve({ s, hostPid: d.hostPid ?? 0, hostVersion: d.build ?? '' });
            return;
          }
          let m: HostMsg;
          try {
            m = JSON.parse(line) as HostMsg;
          } catch {
            return;
          }
          if (acked && !['res', 'push'].includes((m as { t?: string }).t ?? '')) {
            opts.onUnknownFrame?.(m, (f) => {
              if (!s.destroyed) s.write(`${JSON.stringify(f)}\n`);
            });
            return;
          }
          if (!acked) {
            if (m.t === 'helloAck') {
              acked = true;
              clearTimeout(timer);
              resolve({ s, hostPid: m.hostPid, hostVersion: m.hostVersion });
            } else if (m.t === 'refused') {
              clearTimeout(timer);
              s.destroy();
              reject(new HostdLinkError(m.message, 'refused'));
            }
            return;
          }
          if (m.t === 'res') {
            const p = pending.get(m.id);
            if (!p) return;
            pending.delete(m.id);
            if (m.ok) p.resolve(m.result);
            else p.reject(new Error(m.error));
          } else if (m.t === 'push') {
            for (const cb of [...pushCbs]) {
              try {
                cb(m.ch, m.args);
              } catch {
                /* a push listener must not break the link */
              }
            }
          }
        },
      });
      s.on('data', (c) => reader.push(c));
      s.once('connect', () => {
        const token = tokenOf();
        if (opts.helloLine) {
          // the injected hello (#846) gets the token merged in: the daemon checks it on the first line whatever the line is
          let line = opts.helloLine();
          try {
            if (token) line = JSON.stringify({ ...(JSON.parse(line) as object), token });
          } catch {
            /* not JSON: sent as is */
          }
          s.write(`${line}\n`);
        } else {
          s.write(encodeLine({ t: 'hello', protocol: HOSTD_PROTOCOL, pid: opts.pid ?? process.pid, appVersion: opts.appVersion ?? '', hostPid: lastHostPid, ...(token ? { token } : {}) }));
        }
      });
      s.on('error', (e) => {
        clearTimeout(timer);
        if (!acked) reject(e);
      });
      s.on('close', () => {
        clearTimeout(timer);
        if (acked) onLost(s);
        else reject(new HostdLinkError('the daemon closed the attach', 'down'));
      });
    });

  const onLost = (s: net.Socket): void => {
    if (sock !== s) return;
    sock = null;
    opts.onDaemonBuild?.(null);
    failPending(new HostdLinkError('the daemon went away — reconnecting', 'down'));
    if (closed) return;
    setLink({ state: 'reconnecting', reason: 'the daemon went away' });
    scheduleRetry(retryMin);
  };

  const scheduleRetry = (delay: number): void => {
    if (closed) return;
    retryTimer = setTimeout(async () => {
      retryTimer = null;
      if (closed) return;
      try {
        const a = await attachOnce();
        if (closed) {
          a.s.destroy();
          return;
        }
        sock = a.s;
        const restarted = lastHostPid !== null && lastHostPid !== a.hostPid;
        lastHostPid = a.hostPid;
        setLink({ state: 'attached', restarted, hostPid: a.hostPid, hostVersion: a.hostVersion });
      } catch (e) {
        if (e instanceof HostdLinkError && e.reason === 'refused') {
          setLink({ state: 'refused', reason: 'client-attached', message: e.message });
          return; // another app owns the daemon now: stop retrying
        }
        scheduleRetry(Math.min(retryMax, delay * 2));
      }
    }, delay);
  };

  // first attach: the caller learns synchronously whether there is a daemon to attach to
  const first = await attachOnce();
  sock = first.s;
  lastHostPid = first.hostPid;
  setLink({ state: 'attached', restarted: false, hostPid: first.hostPid, hostVersion: first.hostVersion });

  return {
    call(method, args) {
      if (closed) return Promise.reject(new HostdLinkError('the daemon link is closed', 'closed'));
      const s = sock;
      if (!s || link.state !== 'attached') return Promise.reject(new HostdLinkError('the daemon is not reachable (reconnecting)', 'down'));
      const id = ++seq;
      const line = encodeLine({ t: 'req', id, m: method, args });
      if (Buffer.byteLength(line) > lineMax) return Promise.reject(new HostdLinkError(`the request is too large for the daemon link (${Buffer.byteLength(line)} bytes, cap ${lineMax})`, 'too-large'));
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        s.write(line, (err) => {
          if (err && pending.delete(id)) reject(new HostdLinkError('the daemon went away — reconnecting', 'down'));
        });
      });
    },
    onPush(cb) {
      pushCbs.add(cb);
      return () => pushCbs.delete(cb);
    },
    onLink(cb) {
      linkCbs.add(cb);
      return () => linkCbs.delete(cb);
    },
    link: () => link,
    close() {
      closed = true;
      opts.onDaemonBuild?.(null);
      if (retryTimer) clearTimeout(retryTimer);
      sock?.destroy();
      sock = null;
      failPending(new HostdLinkError('the daemon link is closed', 'closed'));
      setLink({ state: 'closed' });
    },
  };
}
