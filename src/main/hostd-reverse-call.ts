// Host → client request/response (#843, ADR 0013): the daemon asks the ONE attached app something only the app can answer (its
// browser panel) and waits for the reply. Electron-free; the transport owner (hostd) hands this module a `write` per attached
// link and feeds it the client's reply frames. Frames ride the same NDJSON line as the client→host calls, told apart by key:
// `{rq, method, payload}` host→client, `{rp, result|error}` client→host (the client→host call frames are `{id, method, args}`).

export interface ClientRequestFrame { rq: number; method: string; payload: unknown }
export interface ClientReplyFrame { rp: number; result?: unknown; error?: string }

export type ClientCallFailure = 'no-client' | 'timeout' | 'detached' | 'client-error';

/** What a failed host→client call throws: `code` says which of the four ways, `message` is safe to show an agent. */
export class ClientCallError extends Error {
  readonly code: ClientCallFailure;
  constructor(code: ClientCallFailure, message: string) {
    super(message);
    this.name = 'ClientCallError';
    this.code = code;
  }
}

/** The one sentence an agent reads when no app is attached (story 29): it names what to do. */
export const OPEN_ORCHESTRA_MESSAGE = 'no Orchestra app is attached to the host — open Orchestra (the app window), then retry';

interface Link {
  write(frame: ClientRequestFrame): void;
  pending: Map<number, { resolve(v: unknown): void; reject(e: ClientCallError): void; timer: ReturnType<typeof setTimeout> }>;
}

let current: Link | null = null;
let seq = 0;
const listeners = new Set<(attached: boolean) => void>();

export interface ClientLinkHandle {
  /** Feed a frame read from the client; true = it was a reply to a host request (consumed), false = not ours. */
  deliver(frame: unknown): boolean;
  /** The client is gone: every call in flight fails `detached`. Idempotent; a link that was already replaced changes nothing. */
  detach(): void;
}

const fire = (attached: boolean): void => {
  for (const l of [...listeners]) {
    try {
      l(attached);
    } catch {
      /* a listener never breaks the transport */
    }
  }
};
/** The ATTACH edge is deferred: a listener that asks the app at once must not write ahead of the hello reply the transport sends right after `attachClientLink` (the app reads its first line as the handshake). Detach is immediate; an attach already gone by then is not announced. */
function emit(attached: boolean): void {
  if (!attached) return fire(false);
  setImmediate(() => {
    if (current) fire(true);
  });
}

function failAll(link: Link, why: string): void {
  for (const [id, p] of [...link.pending]) {
    clearTimeout(p.timer);
    link.pending.delete(id);
    p.reject(new ClientCallError('detached', why));
  }
}

/**
 * The transport registers its attached client. ONE provider: a newer attach replaces the older link (a reconnect can arrive before
 * the host sees the old socket close), failing the older link's calls in flight as `detached`.
 */
export function attachClientLink(write: (frame: ClientRequestFrame) => void): ClientLinkHandle {
  const link: Link = { write, pending: new Map() };
  const old = current;
  current = link;
  if (old) failAll(old, 'the Orchestra app that was asked detached before it answered — open Orchestra and retry');
  emit(true);
  return {
    deliver(frame) {
      if (!frame || typeof frame !== 'object' || typeof (frame as ClientReplyFrame).rp !== 'number') return false;
      const f = frame as ClientReplyFrame;
      const p = link.pending.get(f.rp);
      if (!p) return true; // a late reply (timed out / detached): consumed, never delivered twice
      clearTimeout(p.timer);
      link.pending.delete(f.rp);
      if (typeof f.error === 'string') p.reject(new ClientCallError('client-error', f.error));
      else p.resolve(f.result === undefined ? null : f.result);
      return true;
    },
    detach() {
      failAll(link, 'the Orchestra app detached before it answered — open Orchestra and retry');
      if (current === link) {
        current = null;
        emit(false);
      }
    },
  };
}

export const clientAttached = (): boolean => current !== null;

/** Watch the provider come and go (the browser tab-memory source follows it). Returns the unsubscribe. */
export function onClientLinkChange(cb: (attached: boolean) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/**
 * Ask the attached app and wait: resolves with its result; rejects with a {@link ClientCallError} — `no-client` (nobody attached:
 * the message names « open Orchestra »), `timeout`, `detached` (the app went away mid-call) or `client-error` (its handler threw).
 */
export function requestClient(method: string, payload: unknown, opts: { timeoutMs: number }): Promise<unknown> {
  const link = current;
  if (!link) return Promise.reject(new ClientCallError('no-client', OPEN_ORCHESTRA_MESSAGE));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      link.pending.delete(id);
      reject(new ClientCallError('timeout', `the Orchestra app did not answer ${method} within ${opts.timeoutMs < 1000 ? `${opts.timeoutMs} ms` : `${Math.round(opts.timeoutMs / 1000)} s`} — if the app is frozen, restart it, then open Orchestra and retry`));
    }, opts.timeoutMs);
    timer.unref?.();
    link.pending.set(id, { resolve, reject, timer });
    try {
      link.write({ rq: id, method, payload });
    } catch (e) {
      clearTimeout(timer);
      link.pending.delete(id);
      reject(new ClientCallError('detached', `the Orchestra app cannot be reached (${e instanceof Error ? e.message : String(e)}) — open Orchestra and retry`));
    }
  });
}

// ── client side: the app answers what the host asks ────────────────────────────────────────────

export type HostRequestHandlers = Record<string, (payload: unknown) => unknown | Promise<unknown>>;

/** The app's half: a `{rq}` frame read from the host is answered through `write`; true = it was a host request (consumed). */
export function answerHostRequest(frame: unknown, handlers: HostRequestHandlers, write: (frame: ClientReplyFrame) => void): boolean {
  if (!frame || typeof frame !== 'object' || typeof (frame as ClientRequestFrame).rq !== 'number') return false;
  const f = frame as ClientRequestFrame;
  const h = typeof f.method === 'string' && Object.hasOwn(handlers, f.method) ? handlers[f.method] : undefined;
  if (!h) {
    write({ rp: f.rq, error: `the app has no handler for ${String(f.method)}` });
    return true;
  }
  void Promise.resolve()
    .then(() => h(f.payload))
    .then(
      (result) => write({ rp: f.rq, result: result === undefined ? null : result }),
      (e: unknown) => write({ rp: f.rq, error: e instanceof Error ? e.message : String(e) }),
    );
  return true;
}
