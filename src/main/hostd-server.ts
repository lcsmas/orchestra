// #457 (B2a, ADR 0013) — the daemon's side of the transport: one NDJSON Unix socket, ONE attached client at a time (decision 2 — a second attach is refused with a message naming the holder).
// Pure node (no electron / platform import): src/main/hostd-host.ts wires it to the real handler table + `platform.broadcast`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { thrownIsRefusal } from '../shared/feature-report.ts';
import {
  HOSTD_HELLO_TIMEOUT_MS,
  HOSTD_LINE_MAX,
  HOSTD_PROTOCOL,
  createLineReader,
  encodeLine,
  decodeLine,
  reqIdOfPrefix,
  type ClientMsg,
  type HostMsg,
  PARKED_METHOD,
  HOSTD_BEATS_MISSED,
  isSameClient,
  type AttachPeer,
} from '../shared/hostd-protocol.ts';

/** What a host method answers with: a registrar handler `(event, ...args)` captured off ipcMain, or an api-handlers entry wrapped the same way. */
export type HostMethod = (event: { hostd: true }, ...args: any[]) => unknown;

export interface AttachServerOpts {
  socketPath: string;
  /** OrchestraAPI member → handler. A member absent here is answered « no host method » (a frontend-only member never gets in). */
  methods: ReadonlyMap<string, HostMethod>;
  hostPid?: number;
  hostVersion: string;
  /** Pushes to re-raise right after a client attaches (requests parked in the host: permission / AskUserQuestion). Read at attach time, so a reattach sees the CURRENT set. */
  parked?: () => Array<{ ch: string; args: unknown[] }>;
  /** The host's own push tap: `onBroadcast`. Returns the untap. */
  subscribe: (tap: (channel: string, args: unknown[]) => void) => () => void;
  log?: (m: string) => void;
  lineMax?: number;
  /** #846 handshake seam: answer the FIRST line of a connection (the reply line is written as is; `ok:false` ends the connection). Default: the built-in hello / helloAck. */
  /** The attach token (see HOSTD_ATTACH_TOKEN_NAME): every hello must carry it, or the connection is refused before anything is served. */
  token?: string;
  answerHello?: (line: string) => { ok: boolean; reply: string; pid?: number; build?: string; clientId?: string; since?: number; beatMs?: number };
  /** #843 reverse-call seam: any client line that is not a `req` (e.g. `{rp}` replies) goes here with a writer to that client. */
  onClientFrame?: (frame: unknown, write: (frame: unknown) => void) => void;
  /** The attached client's socket closed (or was replaced): `detach()` of the reverse-call link. */
  onDetach?: () => void;
  /** A client attached: the writer the host uses to send it frames of its own (reverse calls `{rq}`). */
  onAttach?: (write: (frame: unknown) => void) => void;
}

export interface AttachServer {
  readonly socketPath: string;
  clientCount(): number;
  /** The attached app and the build its hello named (#1206), or null. */
  client(): { build: string | null } | null;
  /** Push one message to the attached client (no client = dropped; the client re-pulls on attach). */
  push(ch: string, args: unknown[]): void;
  close(): Promise<void>;
}

/** Is a live listener on this socket? ECONNREFUSED / ENOENT = stale or none; anything that connects = alive. */
export function probeSocket(socketPath: string, timeoutMs = 1000): Promise<'alive' | 'stale' | 'none'> {
  return new Promise((resolve) => {
    const s = net.createConnection(socketPath);
    const done = (r: 'alive' | 'stale' | 'none') => {
      s.destroy();
      resolve(r);
    };
    const t = setTimeout(() => done('stale'), timeoutMs);
    s.once('connect', () => {
      clearTimeout(t);
      done('alive');
    });
    s.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(t);
      done(e.code === 'ENOENT' ? 'none' : 'stale');
    });
  });
}

export async function createAttachServer(opts: AttachServerOpts): Promise<AttachServer> {
  const log = opts.log ?? (() => {});
  const lineMax = opts.lineMax ?? HOSTD_LINE_MAX;
  const hostPid = opts.hostPid ?? process.pid;
  // Never unlink a live listener's socket (a second daemon must not steal it): unlink only after a failed probe.
  const state = await probeSocket(opts.socketPath);
  if (state === 'alive') throw new Error(`hostd attach socket ${opts.socketPath} is served by a live process`);
  if (state === 'stale') {
    try {
      fs.unlinkSync(opts.socketPath);
    } catch {
      /* gone */
    }
  }

  const tokenOk = (t: unknown): boolean => {
    if (typeof t !== 'string' || !opts.token || t.length !== opts.token.length) return false;
    return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(opts.token));
  };
  let attached: (AttachPeer & { sock: net.Socket; build: string | null }) | null = null;
  const write = (sock: net.Socket, m: HostMsg): void => {
    if (sock.destroyed) return;
    try {
      sock.write(encodeLine(m));
    } catch (e) {
      // an unserializable result (circular, BigInt) must settle the request, not leave it hanging
      if (m.t === 'res') {
        try {
          sock.write(encodeLine({ t: 'res', id: m.id, ok: false, error: `result not serializable: ${e instanceof Error ? e.message : String(e)}` }));
        } catch {
          /* the client went away */
        }
      }
    }
    // a client that stopped reading must not grow the daemon without bound
    if (sock.writableLength > 4 * lineMax) sock.destroy();
  };

  const rawWrite = (sock: net.Socket) => (frame: unknown): void => {
    if (!sock.destroyed) sock.write(`${JSON.stringify(frame)}\n`);
  };
  const untap = opts.subscribe((ch, args) => {
    if (attached) write(attached.sock, { t: 'push', ch, args });
  });

  const socks = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    socks.add(sock);
    sock.once('close', () => socks.delete(sock));
    let helloDone = false;
    let mine = false;
    const helloTimer = setTimeout(() => {
      if (!helloDone) sock.destroy();
    }, HOSTD_HELLO_TIMEOUT_MS);
    sock.on('error', () => {});
    // A link over SSH dies without a word: a client that announced a heartbeat and falls silent is dropped, so nothing is sent into the void.
    let lastHeard = Date.now();
    let beatTimer: NodeJS.Timeout | null = null;
    const watchBeat = (beatMs: unknown): void => {
      if (typeof beatMs !== 'number' || !(beatMs > 0)) return;
      const every = Math.min(60_000, Math.max(20, beatMs));
      let checked = Date.now();
      lastHeard = checked;
      beatTimer = setInterval(() => {
        const now = Date.now();
        const stalled = now - checked > 2 * every; // THIS process was not running: what arrived meanwhile is not read yet
        checked = now;
        if (stalled || now - lastHeard <= HOSTD_BEATS_MISSED * every) return;
        log(`hostd: client silent for ${now - lastHeard} ms — dropped`);
        sock.destroy();
      }, every);
    };
    sock.on('close', () => {
      if (beatTimer) clearInterval(beatTimer);
      clearTimeout(helloTimer);
      if (mine && attached?.sock === sock) {
        attached = null;
        opts.onDetach?.();
        log(`hostd: client detached`);
      }
    });

    const handleReq = (m: Extract<ClientMsg, { t: 'req' }>): void => {
      if (!mine || attached?.sock !== sock) {
        write(sock, { t: 'res', id: m.id, ok: false, error: 'not the attached client' });
        return;
      }
      if (m.m === PARKED_METHOD) {
        // the app asks again once its window has loaded: what is parked in the host RIGHT NOW (the attach-time replay lands before any window listens)
        write(sock, { t: 'res', id: m.id, ok: true, result: opts.parked?.() ?? [] });
        return;
      }
      const h = opts.methods.get(m.m);
      if (!h) {
        write(sock, { t: 'res', id: m.id, ok: false, error: `no host method: ${m.m}` });
        return;
      }
      void Promise.resolve()
        .then(() => h({ hostd: true }, ...(Array.isArray(m.args) ? m.args : [])))
        .then(
          (result) => write(sock, { t: 'res', id: m.id, ok: true, result: result === undefined ? null : result }),
          // #1046: `failed` carries the refused / broke verdict — the client rebuilds a bare Error from the message alone.
          (e: unknown) => write(sock, { t: 'res', id: m.id, ok: false, error: e instanceof Error ? e.message : String(e), failed: (e as { failed?: unknown } | null)?.failed === true || !thrownIsRefusal(e) }),
        );
    };

    const reader = createLineReader({
      max: lineMax,
      onOverflow: (prefix, bytes) => {
        const id = reqIdOfPrefix(prefix);
        log(`hostd: refused a ${bytes}-byte line (cap ${lineMax})`);
        if (id !== null) write(sock, { t: 'res', id, ok: false, error: `request too large for the daemon link (${bytes} bytes, cap ${lineMax})` });
      },
      onLine: (line) => {
        if (!helloDone && opts.answerHello) {
          helloDone = true;
          clearTimeout(helloTimer);
          if (opts.token) {
            let tok: unknown;
            try {
              tok = (JSON.parse(line) as { token?: unknown }).token;
            } catch {
              tok = undefined;
            }
            if (!tokenOk(tok)) {
              write(sock, { t: 'refused', reason: 'auth', message: 'the attach token is missing or wrong — only the daemon\'s owner can attach' });
              sock.end();
              return;
            }
          }
          const r = opts.answerHello(line);
          if (!r.ok) {
            sock.write(`${r.reply}\n`);
            sock.end();
            return;
          }
          const peer: AttachPeer = { pid: r.pid ?? 0, clientId: r.clientId, since: r.since };
          if (attached && !attached.sock.destroyed && isSameClient(attached, peer)) {
            const old = attached.sock;
            attached = null;
            opts.onDetach?.();
            old.destroy();
          }
          if (attached && !attached.sock.destroyed) {
            write(sock, { t: 'refused', reason: 'client-attached', holderPid: attached.pid, message: `another Orchestra window (pid ${attached.pid}) is already attached to the daemon — close it first` });
            sock.end();
            return;
          }
          attached = { sock, ...peer, build: r.build ?? null };
          opts.onAttach?.(rawWrite(sock));
          mine = true;
          watchBeat(r.beatMs);
          sock.write(`${r.reply}\n`);
          try {
            for (const p of opts.parked?.() ?? []) write(sock, { t: 'push', ch: p.ch, args: p.args });
          } catch (e) {
            log(`hostd: parked replay failed: ${e instanceof Error ? e.message : String(e)}`);
          }
          return;
        }
        let m: ClientMsg;
        try {
          m = decodeLine<ClientMsg>(line);
        } catch {
          return;
        }
        if (!helloDone) {
          if (m.t !== 'hello') {
            write(sock, { t: 'refused', reason: 'not-hello', message: 'the first line must be a hello' });
            sock.end();
            return;
          }
          helloDone = true;
          clearTimeout(helloTimer);
          if (opts.token && !tokenOk(m.token)) {
            write(sock, { t: 'refused', reason: 'auth', message: 'the attach token is missing or wrong — only the daemon\'s owner can attach' });
            sock.end();
            return;
          }
          if (m.protocol !== HOSTD_PROTOCOL) {
            write(sock, { t: 'refused', reason: 'protocol', message: `daemon speaks protocol ${HOSTD_PROTOCOL}, this app ${m.protocol} — update the older of the two` });
            sock.end();
            return;
          }
          const peer: AttachPeer = { pid: m.pid, clientId: m.clientId, since: m.since };
          if (attached && !attached.sock.destroyed && isSameClient(attached, peer)) {
            // the SAME app again (its old socket is half-open on our side): the newest attach replaces it; another app is still refused
            const old = attached.sock;
            attached = null;
            opts.onDetach?.();
            old.destroy();
          }
          if (attached && !attached.sock.destroyed) {
            write(sock, { t: 'refused', reason: 'client-attached', holderPid: attached.pid, message: `another Orchestra window (pid ${attached.pid}) is already attached to the daemon — close it first` });
            sock.end();
            return;
          }
          attached = { sock, ...peer, build: m.appVersion || null };
          opts.onAttach?.(rawWrite(sock));
          mine = true;
          watchBeat(m.beatMs);
          write(sock, { t: 'helloAck', protocol: HOSTD_PROTOCOL, hostPid, hostVersion: opts.hostVersion });
          log(`hostd: client attached (pid ${m.pid})`);
          // re-raise what is parked in the host, once, right behind the ack
          try {
            for (const p of opts.parked?.() ?? []) write(sock, { t: 'push', ch: p.ch, args: p.args });
          } catch (e) {
            log(`hostd: parked replay failed: ${e instanceof Error ? e.message : String(e)}`);
          }
          return;
        }
        if (m.t === 'req') handleReq(m);
        else if (m.t === 'ping') return;
        else if (mine && attached?.sock === sock) opts.onClientFrame?.(m, rawWrite(sock));
      },
    });
    sock.on('data', (chunk) => {
      lastHeard = Date.now();
      reader.push(chunk);
    });
  });

  await new Promise<void>((resolve, reject) => {
    // created under umask 077: the socket is never world-reachable, not even for the instant before the chmod
    const oldMask = process.umask(0o077);
    server.once('error', (e) => {
      process.umask(oldMask);
      reject(e);
    });
    server.listen(opts.socketPath, () => {
      process.umask(oldMask);
      server.removeAllListeners('error');
      try {
        fs.chmodSync(opts.socketPath, 0o600);
      } catch {
        /* best effort */
      }
      resolve();
    });
  });
  log(`hostd: attach socket ${opts.socketPath}`);

  return {
    socketPath: opts.socketPath,
    clientCount: () => (attached && !attached.sock.destroyed ? 1 : 0),
    client: () => (attached && !attached.sock.destroyed ? { build: attached.build } : null),
    push(ch, args) {
      if (attached) write(attached.sock, { t: 'push', ch, args });
    },
    close() {
      untap();
      for (const s of socks) s.destroy();
      attached = null;
      return new Promise<void>((resolve) => {
        server.close(() => {
          try {
            fs.unlinkSync(opts.socketPath);
          } catch {
            /* gone */
          }
          resolve();
        });
      });
    },
  };
}
