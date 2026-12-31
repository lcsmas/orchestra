// ADR 0021 — the app's side of the machine list: one link per Remote machine, kept in step with the list the local host holds. Pure node: index.ts gives the ports.
import os from 'node:os';
import path from 'node:path';
import { createFleetLink, type FleetLink } from './fleet-link.ts';
import type { HostdClient } from './hostd-client.ts';
import { createMachineLink, type MachineLinkDeps } from './machine-link.ts';
import { bindHostdFocusClient, type FocusWindowPort } from './hostd-focus.ts';
import { openSshTunnel } from './machine-tunnel.ts';
import { homeHash } from '../shared/host-socket-name.ts';
import type { Machine, MachineChild, MachineStatus } from '../shared/machines.ts';
import type { UiNotification } from './platform/index.ts';

/** The local host's push when its machine list changed. */
export const MACHINES_CONFIG_CHANNEL = 'machines:config';
/** The app's push to its window: every Remote machine's state. */
export const MACHINES_STATUS_CHANNEL = 'machines:status';

export interface AppMachinesDeps {
  local: HostdClient;
  appVersion: string;
  home: string;
  identity: { clientId?: string; since: number };
  /** The window: each machine's host is told its focus and open workspace, and its notifications are shown here, named after it. */
  window?: { port: FocusWindowPort; toast: (n: UiNotification, onClick: () => void) => void };
  onStatus: (all: MachineStatus[]) => void;
  /** A machine was taken off the list: the window remembers removed workspaces for good, so it must start over to show them again if it is re-added. */
  onRemoved?: () => void;
  log?: (m: string) => void;
  /** Tests replace the tunnel. */
  openTunnel?: MachineLinkDeps['openTunnel'];
}

export interface AppMachines {
  /** What the window talks to instead of the local link. */
  link: FleetLink;
  statuses(): MachineStatus[];
  /** The workspace the window shows changed: the one to remember for the LOCAL host (null when it lives on a Remote machine). */
  noteActive(id: string | null): string | null;
  close(): void;
}

export function createAppMachines(deps: AppMachinesDeps): AppMachines {
  const link = createFleetLink(deps.local);
  const dir = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `orchestra-m-${homeHash(deps.home)}`);
  const openTunnel = deps.openTunnel ?? ((m: Machine) => openSshTunnel(m, { dir, ssh: process.env.ORCHESTRA_SSH || undefined }));
  const running = new Map<string, { key: string; close(): void }>();
  const status = new Map<string, MachineStatus>();
  const tell = (): void => deps.onStatus([...status.values()]);

  // one window listener for every machine: a link remade after a cut must not pile listeners on the window
  let active: string | null = null;
  const focus = new Map<string, { report: () => void; binding: { noteActive: (id: string | null) => void } }>(); // per machine
  deps.window?.port.on('focus', () => focus.forEach((f) => f.report()));
  deps.window?.port.on('blur', () => focus.forEach((f) => f.report()));
  const activeOn = (name: string): string | null => (active && link.machineOf(active) === name ? active : null);
  const bindFocus = (name: string, client: HostdClient | null): void => {
    focus.delete(name);
    const w = deps.window;
    if (!client || !w) return;
    let report = (): void => {};
    const binding = bindHostdFocusClient(
      client,
      { isFocused: () => w.port.isFocused(), reveal: () => w.port.reveal(), on: (_ev, h) => void (report = h) },
      (n, onClick) => w.toast({ ...n, title: `${n.title} · ${name}` }, onClick),
    );
    binding.noteActive(activeOn(name));
    binding.resync();
    focus.set(name, { report: () => report(), binding });
  };

  const stop = (name: string): void => {
    running.get(name)?.close();
    running.delete(name);
    status.delete(name);
    bindFocus(name, null);
    link.removeMachine(name);
    deps.onRemoved?.();
  };

  const apply = (machines: Machine[]): void => {
    const wanted = new Map(machines.map((m) => [m.name, JSON.stringify(m)]));
    for (const [name, r] of running) if (wanted.get(name) !== r.key) stop(name);
    for (const m of machines) {
      if (running.has(m.name)) continue;
      let logged = '';
      link.setMachine(m.name, null); // known from now on: its calls are « unreachable », never sent here
      const l = createMachineLink(m, {
        openTunnel,
        appVersion: deps.appVersion,
        // each machine link is its OWN client: under the app's identity, a « machine » that is this computer (or two entries for one host) would evict
        // the link already there, which would take it back, without end
        identity: { ...deps.identity, clientId: `${deps.identity.clientId ?? 'app'}:${m.name}` },
        onClient: (client) => {
          link.setMachine(m.name, client);
          bindFocus(m.name, client);
        },
        onStatus: (s) => {
          status.set(m.name, s);
          // a machine that stays off is retried for hours: log a change, not every attempt
          const said = s.state === 'connecting' ? null : `${s.state} ${s.error ?? ''}`;
          if (said && said !== logged) (logged = said), deps.log?.(`machine ${m.name}: ${s.state}${s.error ? ` (${s.error})` : ''}${s.version ? ` v${s.version}` : ''}`);
          tell();
        },
      });
      running.set(m.name, { key: wanted.get(m.name)!, close: () => l.close() });
    }
    tell();
  };

  // the links first: a machine that connects then shows its rows where they belong. A host older than this app has none
  const reload = (): Promise<void> =>
    deps.local.call('listMachineFamily', []).then((links) => void (Array.isArray(links) && links.length ? link.setFamily(links as MachineChild[]) : links && link.setFamily([])), () => {}).then(() => deps.local.call('listMachines', [])).then(
      (list) => apply((list ?? []) as Machine[]),
      (e) => deps.log?.(`machines: could not read the list (${e instanceof Error ? e.message : String(e)})`), // a host older than this app has none
    );
  deps.local.onPush((channel) => {
    if (channel === MACHINES_CONFIG_CHANNEL) void reload();
  });
  deps.local.onLink((s) => {
    if (s.state === 'attached') void reload();
  });
  void reload();

  return {
    link,
    statuses: () => [...status.values()],
    noteActive(id) {
      active = id;
      for (const [name, f] of focus) f.binding.noteActive(activeOn(name));
      return id && link.machineOf(id) ? null : id;
    },
    close() {
      for (const r of running.values()) r.close();
      running.clear();
    },
  };
}
