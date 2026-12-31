// #457 (B2a, ADR 0013) — the wire of the daemon transport: ONE NDJSON socket, ONE client at a time. Pure (no node/electron import) so the framing is testable.
//
//   app → daemon   {"t":"hello","protocol":1,"pid":N,"appVersion":"…","hostPid":N|null}       first line, within HELLO_TIMEOUT_MS
//   daemon → app   {"t":"helloAck","protocol":1,"hostPid":N,"hostVersion":"…"}  | {"t":"refused","reason":"client-attached"|"protocol","message":"…","holderPid":N}
//   app → daemon   {"t":"req","id":N,"m":"<OrchestraAPI member>","args":[…]}     (`t` then `id` FIRST: an over-cap line is answered by id before it is parsed)
//   daemon → app   {"t":"res","id":N,"ok":true,"result":…} | {"t":"res","id":N,"ok":false,"error":"…"}
//   daemon → app   {"t":"push","ch":"<channel>","args":[…]}                        every `platform.broadcast` of the host, same channel names as ever

export const HOSTD_PROTOCOL = 1;
/** Transport-level request (not an OrchestraAPI member): the requests parked in the host right now, as `{ch, args}` pushes. */
export const PARKED_METHOD = 'hostd.parked';
export const HOSTD_ATTACH_SOCKET_NAME = 'hostd-attach.sock';
/** The 0600 file next to the socket holding the daemon's attach token (a fresh random value per daemon start): whoever can read it is the owner. */
export const HOSTD_ATTACH_TOKEN_NAME = 'hostd-attach.token';
export const HOSTD_HELLO_TIMEOUT_MS = 5000;
/** A client that announced a heartbeat is gone after this many beats with nothing received. */
export const HOSTD_BEATS_MISSED = 3;
/** A composer send carries a base64 PDF/image (a 32 MB PDF is ~43 MB of base64): one line may be this long, never more — an over-cap line is REFUSED by id, never buffered without bound. */
export const HOSTD_LINE_MAX = 96 * 1_048_576;

export interface HelloMsg { t: 'hello'; protocol: number; pid: number; appVersion: string; hostPid: number | null; token?: string; clientId?: string; since?: number; beatMs?: number }

/** Who an attached client is: `clientId` names the INSTALL (same across restarts), `since` the start of this process. A pid names neither on another machine. */
export interface AttachPeer { pid: number; clientId?: string; since?: number }

/** May `next` take the client lock over from `held`? Only the same app again: its own reconnect, or its restart while the daemon still holds the half-open
 *  old link. An OLDER process of the same install never takes it back (no ping-pong). With no identity on either side, the pid decides as before. */
export function isSameClient(held: AttachPeer, next: AttachPeer): boolean {
  if (held.clientId && next.clientId) return held.clientId === next.clientId && (next.since ?? 0) >= (held.since ?? 0);
  return next.pid !== 0 && held.pid === next.pid;
}
export interface HelloAckMsg { t: 'helloAck'; protocol: number; hostPid: number; hostVersion: string }
export interface RefusedMsg { t: 'refused'; reason: 'client-attached' | 'protocol' | 'not-hello' | 'auth'; message: string; holderPid?: number }
/** Sent every `beatMs` by a client that announced it in its hello (a link to a Remote machine): the daemon drops one that falls silent. */
export interface PingMsg { t: 'ping' }
export interface ReqMsg { t: 'req'; id: number; m: string; args: unknown[] }
export interface ResOk { t: 'res'; id: number; ok: true; result: unknown }
export interface ResErr { t: 'res'; id: number; ok: false; error: string; failed?: boolean }
export interface PushMsg { t: 'push'; ch: string; args: unknown[] }
export type ClientMsg = HelloMsg | ReqMsg | PingMsg;
export type HostMsg = HelloAckMsg | RefusedMsg | ResOk | ResErr | PushMsg;

/** The state of the app's link to the daemon — pushed to the renderer on `hostd:link` (OrchestraAPI.onHostLink). */
export type HostLinkState =
  /** attached to the daemon; `restarted` = the daemon is a different process than the one we were attached to before. */
  | { state: 'attached'; restarted: boolean; hostPid: number; hostVersion: string }
  /** the daemon went away; the client keeps trying. */
  | { state: 'reconnecting'; reason: string }
  /** another app holds the (single) client lock — retrying would be pointless. */
  | { state: 'refused'; reason: string; message: string }
  | { state: 'closed' };

/** Paths of the object keys whose value is `undefined` — JSON drops them, but a broadcast like `{...ws, autoUnread: undefined}` means CLEAR to the renderer's merge. */
function undefinedPaths(v: unknown, path: (string | number)[] = [], out: (string | number)[][] = [], depth = 0): (string | number)[][] {
  if (v === null || typeof v !== 'object' || depth > 32) return out;
  if (Array.isArray(v)) v.forEach((x, i) => undefinedPaths(x, [...path, i], out, depth + 1));
  else for (const [k, x] of Object.entries(v)) (x === undefined ? out.push([...path, k]) : undefinedPaths(x, [...path, k], out, depth + 1));
  return out;
}

/** One frame as a line. Explicit-`undefined` keys ride in `u` (a peer that ignores `u` reads the plain JSON, as before). */
export const encodeLine = (m: ClientMsg | HostMsg): string => {
  const u = undefinedPaths(m);
  return `${JSON.stringify(u.length ? { ...m, u } : m)}\n`;
};

/** Parse a frame line and put back the `undefined` keys `encodeLine` listed in `u`. Throws on bad JSON, like JSON.parse. */
export function decodeLine<T>(line: string): T {
  const m = JSON.parse(line) as Record<string, unknown>;
  const u = m.u;
  if (!Array.isArray(u)) return m as T;
  delete m.u;
  for (const path of u) {
    if (!Array.isArray(path) || path.length === 0 || path.includes('__proto__')) continue;
    let o: unknown = m;
    for (const k of path.slice(0, -1)) o = o !== null && typeof o === 'object' ? (o as Record<string | number, unknown>)[k as string] : undefined;
    const last = path[path.length - 1];
    if (o !== null && typeof o === 'object' && !Array.isArray(o) && typeof last === 'string') (o as Record<string, unknown>)[last] = undefined;
  }
  return m as T;
}

/** The id of an over-cap request line, read from its first bytes (`{"t":"req","id":N,…`) — null when it is not a request. */
export function reqIdOfPrefix(prefix: string): number | null {
  const m = /^\{"t":"req","id":(\d+),/.exec(prefix);
  return m ? Number(m[1]) : null;
}

export interface LineReader {
  /** Feed one chunk of the stream. */
  push(chunk: Buffer | string): void;
}

/**
 * Split a byte stream into lines. A line longer than `max` bytes is never buffered: its first 256 bytes go to `onOverflow` ONCE, its remainder is skipped to the next newline and the stream goes on.
 * Chunks of one line are kept as a list and joined once, so a 40 MB line is not re-copied per chunk.
 */
export function createLineReader(opts: { max: number; onLine: (line: string) => void; onOverflow: (prefix: string, bytes: number) => void }): LineReader {
  let parts: Buffer[] = [];
  let len = 0;
  let skipping = false;
  let skipped = 0;
  let prefix = '';
  const flushLine = () => {
    const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts, len);
    parts = [];
    len = 0;
    opts.onLine(whole.toString('utf8'));
  };
  return {
    push(chunk) {
      let buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      while (buf.length) {
        const nl = buf.indexOf(0x0a);
        const seg = nl < 0 ? buf : buf.subarray(0, nl);
        if (skipping) {
          skipped += seg.length;
        } else if (len + seg.length > opts.max) {
          // overflow: remember the head of the line for its id, drop what is buffered
          const head = parts.length ? Buffer.concat([...parts, seg]) : seg;
          prefix = head.subarray(0, 256).toString('utf8');
          skipping = true;
          skipped = len + seg.length;
          parts = [];
          len = 0;
        } else if (seg.length) {
          parts.push(seg);
          len += seg.length;
        }
        if (nl < 0) break;
        // newline: the line ends here
        if (skipping) {
          opts.onOverflow(prefix, skipped);
          skipping = false;
          skipped = 0;
          prefix = '';
        } else if (len) flushLine();
        buf = buf.subarray(nl + 1);
      }
    },
  };
}
