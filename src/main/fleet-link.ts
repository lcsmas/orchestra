// ADR 0021 — one app, several hosts. A `HostdClient` over the Local machine's link plus one per Remote machine: it sends each call to the machine that
// owns what the call names, joins the lists, and passes on only the pushes a Remote machine is allowed. Pure node.
// With no machine ever set, every call and push goes through the local link untouched.
import { HostdLinkError, type HostdClient } from './hostd-client.ts';
import { PARKED_METHOD } from '../shared/hostd-protocol.ts';
import { RESULT_KIND, ROUTES, gateId, gateOwner, tagRepo, tagWorkspace } from '../shared/machine-routes.ts';
import { parseRepoKey } from '../shared/machines.ts';
import type { RepoEntry, Workspace } from '../shared/types.ts';

export interface FleetLink extends HostdClient {
  /** A machine appears, comes back (`client`) or goes unreachable (`null`: what it last showed stays). */
  setMachine(name: string, client: HostdClient | null): void;
  /** A machine is taken out of the list: what it showed disappears. */
  removeMachine(name: string): void;
  machineOf(workspaceId: string): string | undefined;
}

interface Remote {
  name: string;
  /** Stable while the app runs; numbers this machine's gate ids. */
  slot: number;
  client: HostdClient | null;
  unpush: (() => void) | null;
  /** Its last answer per merged method, already tagged. */
  cache: Map<string, any>;
}

/** The pushes that replace a whole list in the window: each is re-made from every machine's last value. */
const SNAPSHOTS: ReadonlyArray<{ channel: string; method: string; read: (payload: any) => unknown; write: (value: any) => unknown }> = [
  { channel: 'repos:update', method: 'listRepos', read: (p) => p, write: (v) => v },
  { channel: 'accounts:workspaceAccounts', method: 'getWorkspaceAccounts', read: (p) => p, write: (v) => v },
  { channel: 'human-waits:update', method: 'listHumanWaits', read: (p) => p?.waits ?? [], write: (v) => ({ waits: v }) },
  { channel: 'human-gates:update', method: 'busHumanGates', read: (p) => p, write: (v) => v },
  { channel: 'vague:update', method: 'vagueMarks', read: (p) => p, write: (v) => v },
  { channel: 'pause:update', method: 'pauseOverview', read: (p) => p, write: (v) => v },
];

/** What else a Remote machine may push, as is (all keyed by workspace id). Every other channel of a Remote machine is DROPPED:
 *  it never opens anything, signs in, or drives a browser on this computer. */
const REMOTE_PASS: ReadonlySet<string> = new Set([
  'agent:event', 'agent:tool', 'agent:context', 'agent:finished', 'agent:needs-input', 'inbox:update', 'workspace:focus', 'workspaces:deleteProgress',
]);

export function createFleetLink(local: HostdClient, opts: { mergeTimeoutMs?: number } = {}): FleetLink {
  const mergeTimeout = opts.mergeTimeoutMs ?? 4000;
  const remotes = new Map<string, Remote>();
  const owners = new Map<string, string>(); // workspace id → machine
  const waitOwners = new Map<string, string>();
  const localCache = new Map<string, any>();
  const pushCbs = new Set<(c: string, a: unknown[]) => void>();
  let merged = false; // sticky: once a machine exists, local snapshots keep going through the join (their revision must never go back)
  let nextSlot = 1;
  const revs = { pauseOverview: 0, vagueMarks: 0 };

  const emit = (channel: string, args: unknown[]): void => {
    for (const cb of [...pushCbs]) {
      try {
        cb(channel, args);
      } catch {
        /* a push listener must not break the link */
      }
    }
  };

  const reachable = (m: Remote | undefined): HostdClient | null => (m?.client && m.client.link().state === 'attached' ? m.client : null);
  const clientOf = (name: string): HostdClient => {
    const c = reachable(remotes.get(name));
    if (!c) throw new HostdLinkError(`the machine « ${name} » is unreachable`, 'down');
    return c;
  };

  const tagValue = (method: string, m: Remote, raw: any): any => {
    switch (method) {
      case 'listRepos':
        return (raw as RepoEntry[]).map((r) => tagRepo(m.name, r));
      case 'listRepoSyncStates':
        return (raw as Array<{ repoPath: string }>).map((s) => ({ ...s, repoPath: `${m.name}:${s.repoPath}` }));
      case 'listWorkspaces':
        for (const w of raw as Workspace[]) owners.set(w.id, m.name);
        return (raw as Workspace[]).map((w) => tagWorkspace(m.name, w));
      case 'listHumanWaits':
        for (const w of raw as Array<{ id: string }>) waitOwners.set(w.id, m.name);
        return raw;
      case 'busHumanGates':
        return { gates: ((raw?.gates ?? []) as Array<{ id: number }>).map((g) => ({ ...g, id: gateId(m.slot, g.id) })) };
      default:
        return raw;
    }
  };

  /** Join the local value and every machine's (`parts[0]` = local). */
  const join = (method: string, parts: any[]): any => {
    const [mine, ...others] = parts;
    const present = others.filter((p) => p !== undefined);
    switch (method) {
      case 'getWorkspaceAccounts':
        return Object.assign({}, mine, ...present);
      case 'getWorktreeSizes':
        return { ...mine, sizes: Object.assign({}, mine?.sizes, ...present.map((p) => p.sizes)) };
      case 'busHumanGates': {
        const gates = [mine, ...present].flatMap((p) => p?.gates ?? []);
        return { gates: gates.sort((a, b) => a.openedAt - b.openedAt || a.id - b.id) };
      }
      case 'vagueMarks':
        revs.vagueMarks = Math.max(revs.vagueMarks + 1, mine?.rev ?? 0);
        return { rev: revs.vagueMarks, marks: [mine, ...present].flatMap((p) => p?.marks ?? []) };
      case 'pauseOverview':
        revs.pauseOverview = Math.max(revs.pauseOverview + 1, mine?.rev ?? 0);
        return {
          ...mine,
          rev: revs.pauseOverview,
          runs: [mine, ...present].flatMap((p) => p?.runs ?? []),
          controls: Object.assign({}, mine?.controls, ...present.map((p) => p.controls)),
          byWorkspace: Object.assign({}, mine?.byWorkspace, ...present.map((p) => p.byWorkspace)),
        };
      default:
        return [mine ?? [], ...present].flat();
    }
  };

  const joinCached = (method: string): any => join(method, [localCache.get(method), ...[...remotes.values()].map((m) => m.cache.get(method))]);

  const withTimeout = <T>(p: Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new HostdLinkError('the machine did not answer in time', 'down')), mergeTimeout);
      p.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      );
    });

  /** One machine's answer to a merged method, cached; its last one when it cannot answer (never blocks the local list). */
  const pull = async (m: Remote, method: string, args: unknown[]): Promise<any> => {
    const c = reachable(m);
    if (!c) return m.cache.get(method);
    try {
      const value = tagValue(method, m, await withTimeout(c.call(method, args)));
      m.cache.set(method, value);
      return value;
    } catch {
      return m.cache.get(method);
    }
  };

  const merge = async (method: string, args: unknown[]): Promise<unknown> => {
    const [mine, ...others] = await Promise.all([local.call(method, args), ...[...remotes.values()].map((m) => pull(m, method, args))]);
    localCache.set(method, mine);
    return join(method, [mine, ...others]);
  };

  const tagResult = (method: string, m: Remote, result: any): any => {
    const kind = RESULT_KIND[method];
    if (!kind || !result || typeof result !== 'object') return result;
    if (kind === 'repo') return tagRepo(m.name, result);
    owners.set(result.id, m.name);
    return tagWorkspace(m.name, result);
  };

  const onRemote = async (name: string, method: string, args: unknown[]): Promise<unknown> => {
    const c = clientOf(name);
    return tagResult(method, remotes.get(name)!, await c.call(method, args));
  };

  const replaced = (args: unknown[], i: number, v: unknown): unknown[] => args.map((a, j) => (j === i ? v : a));

  const call = async (method: string, args: unknown[]): Promise<unknown> => {
    if (method === PARKED_METHOD) {
      const lists = await Promise.all([local.call(method, args), ...[...remotes.values()].map((m) => (reachable(m) ? withTimeout(m.client!.call(method, args)).catch(() => []) : []))]);
      return (lists as unknown[][]).flat();
    }
    const route = ROUTES.get(method) ?? { kind: 'local' as const };
    switch (route.kind) {
      case 'local':
        return local.call(method, args);
      case 'merge':
        return merge(method, args);
      case 'workspace': {
        const name = owners.get(args[route.arg] as string);
        if (method === 'setWorkspaceParent' && args[1] != null && owners.get(args[1] as string) !== name) {
          throw new Error('a workspace and its parent live on the same machine');
        }
        return name ? onRemote(name, method, args) : local.call(method, args);
      }
      case 'repo': {
        const key = parseRepoKey(args[route.arg]);
        return key ? onRemote(key.machine, method, replaced(args, route.arg, key.path)) : local.call(method, args);
      }
      case 'create': {
        const input = args[0] as { repoPath?: string; parentId?: string };
        const key = parseRepoKey(input?.repoPath);
        if (input?.parentId && owners.get(input.parentId) !== key?.machine) throw new Error('a workspace and its parent live on the same machine');
        return key ? onRemote(key.machine, method, [{ ...input, repoPath: key.path }, ...args.slice(1)]) : local.call(method, args);
      }
      case 'gate': {
        const { slot, id } = gateOwner(args[0] as number);
        if (slot === 0) return local.call(method, args);
        const m = [...remotes.values()].find((r) => r.slot === slot);
        return onRemote(m?.name ?? '?', method, replaced(args, 0, id));
      }
      case 'wait': {
        const name = waitOwners.get(args[0] as string);
        return name ? onRemote(name, method, args) : local.call(method, args);
      }
      case 'active': {
        const id = args[0] as string | null;
        const name = id ? owners.get(id) : undefined;
        for (const m of remotes.values()) reachable(m)?.call(method, [m.name === name ? id : null]).catch(() => {});
        return local.call(method, [name ? null : id]);
      }
      case 'split': {
        const groups = new Map<string, unknown[]>(); // '' = local
        for (const item of args[0] as string[]) {
          const key = route.of === 'repos' ? parseRepoKey(item) : null;
          const name = route.of === 'repos' ? (key?.machine ?? '') : (owners.get(item) ?? '');
          (groups.get(name) ?? groups.set(name, []).get(name)!).push(key ? key.path : item);
        }
        const done = await Promise.all([...groups].map(async ([name, list]) => [name, await (name ? onRemote(name, method, replaced(args, 0, list)) : local.call(method, replaced(args, 0, list)))] as const));
        return (done.find(([name]) => name === '') ?? done[0])?.[1];
      }
    }
  };

  const forget = (ids: string[]): void => {
    for (const id of ids) owners.delete(id);
  };

  const onRemotePush = (m: Remote, channel: string, args: unknown[]): void => {
    const snap = SNAPSHOTS.find((s) => s.channel === channel);
    if (snap) {
      m.cache.set(snap.method, tagValue(snap.method, m, snap.read(args[0])));
      emit(channel, [snap.write(joinCached(snap.method))]);
      return;
    }
    const list = (m.cache.get('listWorkspaces') ?? []) as Workspace[];
    if (channel === 'workspace:update') {
      const w = tagWorkspace(m.name, args[0] as Workspace);
      owners.set(w.id, m.name);
      m.cache.set('listWorkspaces', list.some((x) => x.id === w.id) ? list.map((x) => (x.id === w.id ? { ...x, ...w } : x)) : [...list, w]);
      emit(channel, [w]);
      return;
    }
    if (channel === 'workspace:removed' || channel === 'workspaces:removed') {
      const ids = channel === 'workspace:removed' ? [args[0] as string] : (args[0] as string[]);
      m.cache.set('listWorkspaces', list.filter((x) => !ids.includes(x.id)));
      emit(channel, args);
      forget(ids);
      return;
    }
    if (channel === 'repo:syncState') {
      const s = args[0] as { repoPath: string };
      emit(channel, [{ ...s, repoPath: `${m.name}:${s.repoPath}` }]);
      return;
    }
    if (REMOTE_PASS.has(channel)) emit(channel, args);
  };

  /** A machine (re)attached: read what it holds and tell the window, repositories before the workspaces filed under them. */
  const refresh = async (m: Remote): Promise<void> => {
    const before = new Set(((m.cache.get('listWorkspaces') ?? []) as Workspace[]).map((w) => w.id));
    for (const s of SNAPSHOTS) if (!localCache.has(s.method)) localCache.set(s.method, await local.call(s.method, []).catch(() => undefined));
    for (const s of SNAPSHOTS) {
      await pull(m, s.method, []);
      if (remotes.get(m.name) === m) emit(s.channel, [s.write(joinCached(s.method))]);
    }
    const sync = (await pull(m, 'listRepoSyncStates', [])) as unknown[] | undefined;
    const list = ((await pull(m, 'listWorkspaces', [])) ?? []) as Workspace[];
    if (remotes.get(m.name) !== m) return;
    const gone = [...before].filter((id) => !list.some((w) => w.id === id));
    if (gone.length) {
      emit('workspaces:removed', [gone]);
      forget(gone);
    }
    for (const w of list) emit('workspace:update', [w]);
    for (const s of sync ?? []) emit('repo:syncState', [s]);
  };

  local.onPush((channel, args) => {
    const snap = merged ? SNAPSHOTS.find((s) => s.channel === channel) : undefined;
    if (!snap) return emit(channel, args);
    localCache.set(snap.method, snap.read(args[0]));
    emit(channel, [snap.write(joinCached(snap.method))]);
  });

  return {
    call: (method, args) => (merged ? call(method, args) : local.call(method, args)),
    onPush(cb) {
      pushCbs.add(cb);
      return () => pushCbs.delete(cb);
    },
    onLink: (cb) => local.onLink(cb),
    link: () => local.link(),
    close: () => local.close(),
    machineOf: (id) => owners.get(id),
    setMachine(name, client) {
      merged = true;
      const m = remotes.get(name) ?? { name, slot: nextSlot++, client: null, unpush: null, cache: new Map() };
      remotes.set(name, m);
      m.unpush?.();
      m.client = client;
      m.unpush = client ? client.onPush((channel, args) => onRemotePush(m, channel, args)) : null;
      if (client) void refresh(m).catch(() => {});
    },
    removeMachine(name) {
      const m = remotes.get(name);
      if (!m) return;
      m.unpush?.();
      remotes.delete(name);
      const ids = [...owners].filter(([, n]) => n === name).map(([id]) => id);
      if (ids.length) emit('workspaces:removed', [ids]);
      forget(ids);
      for (const s of SNAPSHOTS) if (localCache.has(s.method)) emit(s.channel, [s.write(joinCached(s.method))]);
    },
  };
}
