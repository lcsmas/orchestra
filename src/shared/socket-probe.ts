// #456 — a socket file is unlinked ONLY after a connect probe says nobody listens. `hooks-server.ts` used to unlink unconditionally before bind,
// so a second host would have deleted the LIVE host's socket (and with it every `ORCHESTRA_SOCK` frozen into a running keeper/CLI).
import net from 'node:net';
import fs from 'node:fs';

/** live = something accepted the connection; dead = ECONNREFUSED / ENOENT (the only two codes that prove nobody listens); unknown = anything else (timeout, EACCES, …). */
export type SocketProbe = 'live' | 'dead' | 'unknown';

export function probeSocket(target: string, timeoutMs = 2000): Promise<SocketProbe> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: SocketProbe, s: net.Socket): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.destroy();
      resolve(v);
    };
    const s = net.createConnection(target);
    const timer = setTimeout(() => done('unknown', s), timeoutMs);
    s.once('connect', () => done('live', s));
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? 'dead' : 'unknown', s));
  });
}

export class SocketInUseError extends Error {
  readonly target: string;
  readonly probe: SocketProbe;
  constructor(target: string, probe: SocketProbe) {
    super(
      probe === 'live'
        ? `another host is listening on ${target} — not unlinking a live socket`
        : `could not prove ${target} is stale (probe: ${probe}) — not unlinking it`,
    );
    this.name = 'SocketInUseError';
    this.target = target;
    this.probe = probe;
  }
}

export interface PrepareSocketDeps {
  probe?: (target: string) => Promise<SocketProbe>;
  unlink?: (target: string) => void;
}

/** Make `target` bindable: nothing there → 'free'; a stale file (probe dead) → unlinked, 'unlinked'; a live listener or an unprovable state → throws, the file untouched. */
export async function prepareSocketForBind(target: string, deps: PrepareSocketDeps = {}): Promise<'free' | 'unlinked'> {
  const probe = deps.probe ?? probeSocket;
  const unlink = deps.unlink ?? ((p: string) => fs.unlinkSync(p));
  const verdict = await probe(target);
  if (verdict === 'live' || verdict === 'unknown') throw new SocketInUseError(target, verdict);
  try {
    unlink(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'free';
    throw e;
  }
  return 'unlinked';
}
