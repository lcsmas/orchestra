// ADR 0021 — the life of the link to one Remote machine: tunnel, attach, and on any loss both are thrown away and made again (the token changes at each
// start of that host, so the attach client's own reconnect is not enough). Never gives up until `close()`. Pure node.
import { attachHostdClient, type HostdClient } from './hostd-client.ts';
import { clientHandshake } from './hostd-handshake-wiring.ts';
import type { Tunnel } from './machine-tunnel.ts';
import type { Machine, MachineStatus } from '../shared/machines.ts';

export interface MachineLinkDeps {
  openTunnel: (machine: Machine) => Promise<Tunnel>;
  appVersion: string;
  identity: { clientId?: string; since: number };
  /** The attached client, or null while the machine is unreachable. */
  onClient: (client: HostdClient | null) => void;
  onStatus: (status: MachineStatus) => void;
  retryMinMs?: number;
  retryMaxMs?: number;
  /** How often the link says it is alive; the remote host drops it after three missed. */
  heartbeatMs?: number;
}

export function createMachineLink(machine: Machine, deps: MachineLinkDeps): { close(): void } {
  const min = deps.retryMinMs ?? 1000;
  const max = deps.retryMaxMs ?? 30_000;
  let delay = min;
  let closed = false;
  let timer: NodeJS.Timeout | null = null;
  let drop: (() => void) | null = null;

  const status = (s: Omit<MachineStatus, 'name'>): void => deps.onStatus({ name: machine.name, ...s });
  const retry = (error: string): void => {
    if (closed) return;
    status({ state: 'down', error });
    timer = setTimeout(() => void connect(), delay);
    delay = Math.min(max, delay * 2);
  };

  const connect = async (): Promise<void> => {
    if (closed) return;
    status({ state: 'connecting' });
    let tunnel: Tunnel | null = null;
    let client: HostdClient | null = null;
    try {
      tunnel = await deps.openTunnel(machine);
      let version = '';
      const beatMs = deps.heartbeatMs ?? 10_000;
      const hs = clientHandshake(deps.appVersion, process.pid, undefined, { ...deps.identity, beatMs });
      client = await attachHostdClient({
        socketPath: tunnel.socketPath,
        token: tunnel.token,
        appVersion: deps.appVersion,
        heartbeatMs: beatMs,
        ...hs,
        onDaemonBuild: (b) => (version = b ?? version),
        // a Remote machine asks this computer for nothing (its browser, its pages): every request of its host is refused
        onUnknownFrame: (frame, write) => {
          const rq = (frame as { rq?: unknown })?.rq;
          if (typeof rq === 'number') write({ rp: rq, error: 'refused: a remote machine does not drive this computer' });
        },
        firstAttachWindowMs: 5000,
      });
      if (closed) throw new Error('closed');
      const attached = client;
      const t = tunnel;
      let lost = false;
      const lose = (why: string): void => {
        if (lost) return;
        lost = true;
        drop = null;
        attached.close();
        t.close();
        deps.onClient(null);
        retry(why);
      };
      drop = () => {
        lost = true;
        attached.close();
        t.close();
      };
      delay = min;
      attached.onLink((s) => {
        if (s.state !== 'attached') lose(s.state === 'refused' ? s.message : s.state === 'reconnecting' ? s.reason : 'the link closed');
      });
      t.onExit(lose);
      if (lost) return;
      status({ state: 'up', version });
      deps.onClient(attached);
    } catch (e) {
      client?.close();
      tunnel?.close();
      retry(e instanceof Error ? e.message : String(e));
    }
  };

  void connect();
  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      drop?.();
      drop = null;
    },
  };
}
