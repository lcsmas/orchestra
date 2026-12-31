// ADR 0021 — one app, several hosts. A `HostdClient` over the Local machine's link plus one per Remote machine: it sends each call to the machine that
// owns what the call names, joins the lists, and passes on only what a Remote machine is allowed to say. Pure node.
// With no machine ever set, every call and push goes through the local link untouched.
//
// THE TRUST RULE: a Remote machine speaks only about what it owns. An id the Local machine holds stays local whatever a Remote one says; a Remote one's
// rows, pushes and keys naming an id that is not its own are dropped; a path it names is never opened on this computer.
import { HostdLinkError, type HostdClient } from './hostd-client.ts';
import { PARKED_METHOD } from '../shared/hostd-protocol.ts';
import { GATE_SPAN, RESULT_KIND, ROUTES, gateId, gateOwner, tagRepo, tagWorkspace } from '../shared/machine-routes.ts';
import { parseRepoKey, repoKey } from '../shared/machines.ts';
import type { RepoEntry, Workspace } from '../shared/types.ts';
import type { MachineChild } from '../shared/machines.ts';

export interface FleetLink extends HostdClient {
  /** A machine appears, comes back (`client`) or goes unreachable (`null`: what it last showed stays). */
  setMachine(name: string, client: HostdClient | null): void;
  /** A machine is taken out of the list: what it showed disappears. */
  removeMachine(name: string): void;
  machineOf(workspaceId: string): string | undefined;
  /** A call that names its machine itself (nothing in its arguments would): what it answers is tagged like any other. */
  onMachine(machine: string, method: string, args: unknown[]): Promise<unknown>;
  /** The links of this computer: which Remote rows sit under which of its workspaces. */
  setFamily(links: MachineChild[]): void;
}

interface Remote {
  name: string;
  /** Stable while the app runs; numbers this machine's gate ids. */
  slot: number;
  client: HostdClient | null;
  unpush: (() => void) | null;
  /** Its last answer per merged method, tagged; ownership is applied when it is joined. */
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

/** Pushes whose first argument is a workspace id: passed on only for a workspace of that machine. Every channel not handled below is DROPPED:
 *  a Remote machine never opens anything, signs in, or drives a window or a browser on this computer. */
const BY_WORKSPACE: ReadonlySet<string> = new Set(['agent:event', 'agent:tool', 'agent:context', 'agent:finished', 'agent:needs-input', 'workspace:focus']);
const PAUSE_WRITES: ReadonlySet<string> = new Set(['pausePause', 'pauseResume', 'pauseRelease']);

/** Every path the window offers to open — an `outputFile` property, or an `<output-file>` tag in a task notice's text — keyed by its machine, so it is
 *  never opened here. Unchanged values are returned as they are. */
function keyPaths(machine: string, v: any, depth = 0): any {
  if (typeof v === 'string') return v.includes('<output-file>') ? v.replaceAll('<output-file>', `<output-file>${machine}:`) : v;
  if (!v || typeof v !== 'object' || depth > 32) return v;
  let out: any = v;
  for (const k of Object.keys(v)) {
    const was = v[k];
    const now = k === 'outputFile' && typeof was === 'string' ? repoKey(machine, was) : keyPaths(machine, was, depth + 1);
    if (now === was) continue;
    if (out === v) out = Array.isArray(v) ? [...v] : { ...v };
    out[k] = now;
  }
  return out;
}

export function createFleetLink(local: HostdClient, opts: { mergeTimeoutMs?: number } = {}): FleetLink {
  const mergeTimeout = opts.mergeTimeoutMs ?? 4000;
  const remotes = new Map<string, Remote>();
  const localIds = new Set<string>(); // what the Local machine holds: never a Remote one's
  const localLive = new Set<string>(); // of those, the ones not archived: only they can show a Remote child
  const family = new Map<string, MachineChild>(); // by `machine childId`
  const everLinked = new Set<string>(); // their rows say `parentId` even when it is none, so the window forgets an old one
  let localKnown = false; // until the local list is read, no Remote machine can claim an id
  const localWaits = new Set<string>();
  const owners = new Map<string, string>(); // id of a Remote machine → machine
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

  // ── who owns what ──
  const ownerOf = (id: unknown): string | undefined => (typeof id === 'string' && !localIds.has(id) ? owners.get(id) : undefined);
  const owned = (name: string, id: unknown): boolean => ownerOf(id) === name;
  const claim = (name: string, id: unknown): boolean => {
    if (!localKnown || typeof id !== 'string' || !id || localIds.has(id)) return false;
    const held = owners.get(id);
    if (held && held !== name) return false;
    owners.set(id, name);
    return true;
  };
  const release = (ids: string[]): void => {
    for (const id of ids) owners.delete(id);
  };
  const learnLocal = (ids: string[]): void => {
    for (const id of ids) localIds.add(id);
    release(ids);
  };
  // ── the family: a Remote row under a workspace of this computer ──
  const familyKey = (name: string, id: string): string => `${name} ${id}`;
  /** A Remote row as the window shows it: under its linked local parent while that one is live, else where its own machine puts it. It can never
   *  put itself under a local row: a `parentId` it sends that names one is dropped. */
  const present = (name: string, w: Workspace): Workspace => {
    const key = familyKey(name, w.id);
    const link = family.get(key);
    // a parent it names may only be its own: never a local row, never another machine's
    const parentId = link && localLive.has(link.parentId) ? link.parentId : w.parentId && !localIds.has(w.parentId) && (owners.get(w.parentId) ?? name) === name ? w.parentId : undefined;
    return parentId === w.parentId && !everLinked.has(key) ? w : { ...w, parentId };
  };
  const reemit = (keys: Iterable<string>): void => {
    for (const key of keys) {
      const [name, id] = key.split(' ');
      const w = ((remotes.get(name)?.cache.get('listWorkspaces') ?? []) as Workspace[]).find((x) => x.id === id);
      if (w && owned(name, id)) emit('workspace:update', [present(name, w)]);
    }
  };
  /** A local workspace appeared, was archived or left: the rows linked under it move. */
  const liveness = (id: string, live: boolean): void => {
    if (localLive.has(id) === live) return;
    if (live) localLive.add(id);
    else localLive.delete(id);
    reemit([...family].filter(([, l]) => l.parentId === id).map(([key]) => key));
  };
  const setFamily = (links: MachineChild[]): void => {
    const next = new Map(links.map((l) => [familyKey(l.machine, l.childId), l]));
    const changed = [...new Set([...family.keys(), ...next.keys()])].filter((key) => family.get(key)?.parentId !== next.get(key)?.parentId);
    family.clear();
    for (const [key, l] of next) {
      family.set(key, l);
      everLinked.add(key);
    }
    reemit(changed);
  };

  /** Read what names local ids out of a local answer. */
  const observeLocal = (method: string, value: any): void => {
    if (method === 'listWorkspaces' && Array.isArray(value)) {
      localKnown = true;
      learnLocal(value.map((w: Workspace) => w.id));
      const live = new Set(value.filter((w: Workspace) => !w.archived).map((w: Workspace) => w.id));
      for (const id of [...localLive]) if (!live.has(id)) liveness(id, false);
      for (const id of live) liveness(id as string, true);
    }
    if (method === 'listHumanWaits' && Array.isArray(value)) for (const w of value) localWaits.add(w.id);
  };

  const reachable = (m: Remote | undefined): HostdClient | null => (m?.client && m.client.link().state === 'attached' ? m.client : null);
  const clientOf = (name: string): HostdClient => {
    const c = reachable(remotes.get(name));
    if (!c) throw new HostdLinkError(`the machine « ${name} » is unreachable`, 'down');
    return c;
  };

  // ── a Remote machine's answers ──
  const tagValue = (method: string, m: Remote, raw: any): any => {
    if (raw == null) return undefined; // a host that does not know the method: nothing of its own to add
    switch (method) {
      case 'listRepos':
        return (raw as RepoEntry[]).map((r) => tagRepo(m.name, r));
      case 'listRepoSyncStates':
        return (raw as Array<{ repoPath: string }>).map((s) => ({ ...s, repoPath: repoKey(m.name, s.repoPath) }));
      case 'listWorkspaces':
        return (raw as Workspace[]).map((w) => tagWorkspace(m.name, w));
      case 'busHumanGates':
        // an id outside [1, GATE_SPAN) would fold onto a local gate
        return { gates: ((raw.gates ?? []) as Array<{ id: number }>).filter((g) => Number.isSafeInteger(g.id) && g.id >= 1 && g.id < GATE_SPAN).map((g) => ({ ...g, id: gateId(m.slot, g.id) })) };
      default:
        return raw;
    }
  };

  /** A Remote machine's part of a list, cut down to what it owns. */
  const sift = (method: string, name: string, v: any): any => {
    if (v == null) return v;
    const mine = <T>(record: Record<string, T> | undefined): Record<string, T> => Object.fromEntries(Object.entries(record ?? {}).filter(([id]) => owned(name, id)));
    switch (method) {
      case 'listWorkspaces':
        return (v as Workspace[]).filter((w) => claim(name, w.id)).map((w) => present(name, w));
      case 'getWorkspaceAccounts':
        return mine(v);
      case 'getWorktreeSizes':
        return { ...v, sizes: mine(v.sizes) };
      case 'listHumanWaits':
        return (v as Array<{ id: string; workspaceId: string }>).filter((w) => {
          if (localWaits.has(w.id) || !owned(name, w.workspaceId)) return false;
          waitOwners.set(w.id, name);
          return true;
        });
      case 'busHumanGates':
        return { gates: (v.gates as Array<{ askedByWorkspaceId?: string | null }>).map((g) => (g.askedByWorkspaceId && !owned(name, g.askedByWorkspaceId) ? { ...g, askedByWorkspaceId: null } : g)) };
      case 'vagueMarks':
        return { ...v, marks: (v.marks ?? []).filter((x: any) => owned(name, x.coordinatorId) && claim(name, x.runId)).map((x: any) => ({ ...x, memberIds: (x.memberIds ?? []).filter((id: string) => owned(name, id)) })) };
      case 'pauseOverview':
        return { ...v, runs: (v.runs ?? []).filter((r: any) => claim(name, r.carrierRunId)), controls: mine(v.controls), byWorkspace: mine(v.byWorkspace) };
      default:
        return v;
    }
  };

  /** Join the local value and every machine's. */
  const join = (method: string, mine: any): any => {
    const part = (m: Remote): any => {
      try {
        return sift(method, m.name, m.cache.get(method));
      } catch {
        return undefined; // a malformed answer of a machine costs its own rows, never the local ones
      }
    };
    const others = [...remotes.values()].map(part).filter((p) => p != null);
    switch (method) {
      case 'getWorkspaceAccounts':
        return Object.assign({}, mine, ...others);
      case 'getWorktreeSizes':
        return { ...mine, sizes: Object.assign({}, mine?.sizes, ...others.map((p) => p.sizes)) };
      case 'busHumanGates': {
        const gates = [mine, ...others].flatMap((p) => p?.gates ?? []);
        return { gates: gates.sort((a, b) => a.openedAt - b.openedAt || a.id - b.id) };
      }
      case 'vagueMarks':
        revs.vagueMarks = Math.max(revs.vagueMarks + 1, mine?.rev ?? 0);
        return { rev: revs.vagueMarks, marks: [mine, ...others].flatMap((p) => p?.marks ?? []) };
      case 'pauseOverview':
        revs.pauseOverview = Math.max(revs.pauseOverview + 1, mine?.rev ?? 0);
        return {
          ...mine,
          rev: revs.pauseOverview,
          runs: [mine, ...others].flatMap((p) => p?.runs ?? []),
          controls: Object.assign({}, mine?.controls, ...others.map((p) => p.controls)),
          byWorkspace: Object.assign({}, mine?.byWorkspace, ...others.map((p) => p.byWorkspace)),
        };
      default:
        return [mine ?? [], ...others].flat();
    }
  };

  const joinCached = (method: string): any => join(method, localCache.get(method));

  const withTimeout = <T>(p: Promise<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new HostdLinkError('the machine did not answer in time', 'down')), mergeTimeout);
      p.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      );
    });

  /** One machine's answer to a merged method, cached; its last one stays when it cannot answer (never blocks the local list). */
  const pull = async (m: Remote, method: string, args: unknown[]): Promise<void> => {
    const c = reachable(m);
    if (!c) return;
    try {
      m.cache.set(method, tagValue(method, m, await withTimeout(c.call(method, args))));
    } catch {
      /* the last answer stays */
    }
  };

  const merge = async (method: string, args: unknown[]): Promise<unknown> => {
    const [mine] = await Promise.all([local.call(method, args), ...[...remotes.values()].map((m) => pull(m, method, args))]);
    observeLocal(method, mine);
    localCache.set(method, mine);
    return join(method, mine);
  };

  const onRemote = async (name: string, method: string, args: unknown[]): Promise<any> => {
    const c = clientOf(name);
    const result: any = keyPaths(name, await c.call(method, args));
    const kind = RESULT_KIND[method];
    if (!kind || !result || typeof result !== 'object') return result;
    if (kind === 'repo') return tagRepo(name, result);
    if (!claim(name, result.id)) throw new Error(`the machine « ${name} » answered with a workspace that is not its own`);
    return present(name, tagWorkspace(name, result));
  };

  /** A Pause write answers with the whole overview of ITS machine: the window gets the joined one. */
  const rejoined = (result: any, name: string | undefined): any => {
    if (!result?.overview) return result;
    if (name) remotes.get(name)?.cache.set('pauseOverview', result.overview);
    else localCache.set('pauseOverview', result.overview);
    return { ...result, overview: joinCached('pauseOverview') };
  };

  const replaced = (args: unknown[], i: number, v: unknown): unknown[] => args.map((a, j) => (j === i ? v : a));

  /** The requests parked on a machine — only those of its own agents: the window would act on any channel named there. */
  const parkedOf = async (m: Remote): Promise<Array<{ ch: string; args: unknown[] }>> => {
    const c = reachable(m);
    const list = c ? ((await withTimeout(c.call(PARKED_METHOD, [])).catch(() => [])) as Array<{ ch: string; args: unknown[] }>) : [];
    return (Array.isArray(list) ? list : []).filter((p) => p?.ch === 'agent:event' && owned(m.name, p.args?.[0])).map((p) => ({ ch: p.ch, args: [p.args[0], keyPaths(m.name, p.args[1])] }));
  };

  /** `setWorkspaceParent` between two machines is a link HERE, never a write over there. Returns undefined when it is an ordinary call. */
  const reparentAcross = async (args: unknown[]): Promise<{ row: Workspace | undefined } | undefined> => {
    const [child, parent] = args as [string, string | null];
    const name = ownerOf(child);
    if (!name) {
      if (parent && ownerOf(parent)) throw new Error('a local workspace cannot sit under a workspace of another machine');
      return undefined;
    }
    const linked = family.get(familyKey(name, child));
    const underLocal = !!parent && localIds.has(parent);
    if (!underLocal && !(parent === null && linked)) {
      if (parent && ownerOf(parent) !== name) throw new Error('a workspace sits under one of its own machine, or of this computer');
      if (linked) setFamily((await local.call('setMachineParent', [name, child, null])) as MachineChild[]); // it moves over there: the link here would hide that
      return undefined;
    }
    const row = ((remotes.get(name)?.cache.get('listWorkspaces') ?? []) as Workspace[]).find((w) => w.id === child);
    setFamily((await local.call('setMachineParent', [name, child, parent, row?.branch])) as MachineChild[]);
    return { row: row && present(name, row) };
  };

  const call = async (method: string, args: unknown[]): Promise<unknown> => {
    if (method === 'setWorkspaceParent') {
      const across = await reparentAcross(args);
      if (across) return across.row;
    }
    if (method === PARKED_METHOD) {
      const [mine, ...others] = (await Promise.all([local.call(method, args), ...[...remotes.values()].map(parkedOf)])) as unknown[][];
      return [...(mine ?? []), ...others.flat()];
    }
    const route = ROUTES.get(method) ?? { kind: 'local' as const };
    switch (route.kind) {
      case 'local':
        return local.call(method, args);
      case 'merge':
        return merge(method, args);
      case 'path':
        // a local file is an absolute path; anything else names a file over there (`<machine>:…`): nothing here to open
        return String(args[route.arg]).startsWith('/') ? local.call(method, args) : false;
      case 'workspace': {
        const name = ownerOf(args[route.arg]);
        const result = await (name ? onRemote(name, method, args) : local.call(method, args));
        return PAUSE_WRITES.has(method) ? rejoined(result, name) : result;
      }
      case 'repo': {
        const key = parseRepoKey(args[route.arg]);
        return key ? onRemote(key.machine, method, replaced(args, route.arg, key.path)) : local.call(method, args);
      }
      case 'create': {
        const input = args[0] as { repoPath?: string; parentId?: string };
        const key = parseRepoKey(input?.repoPath);
        if (input?.parentId && ownerOf(input.parentId) !== key?.machine) throw new Error('a workspace and its parent live on the same machine');
        return key ? onRemote(key.machine, method, [{ ...input, repoPath: key.path }, ...args.slice(1)]) : local.call(method, args);
      }
      case 'gate': {
        const { slot, id } = gateOwner(args[0] as number);
        if (slot === 0) return local.call(method, args);
        const m = [...remotes.values()].find((r) => r.slot === slot);
        const result = await onRemote(m?.name ?? '?', method, replaced(args, 0, id));
        return result && typeof result === 'object' && 'gateId' in result ? { ...result, gateId: args[0] } : result;
      }
      case 'wait': {
        const id = args[0] as string;
        const name = localWaits.has(id) ? undefined : waitOwners.get(id);
        return name ? onRemote(name, method, args) : local.call(method, args);
      }
      case 'active': {
        const id = args[0] as string | null;
        const name = ownerOf(id);
        for (const m of remotes.values()) reachable(m)?.call(method, [m.name === name ? id : null]).catch(() => {});
        return local.call(method, [name ? null : id]);
      }
      case 'split': {
        const groups = new Map<string, unknown[]>(); // '' = local
        for (const item of args[0] as string[]) {
          const key = route.of === 'repos' ? parseRepoKey(item) : null;
          const name = route.of === 'repos' ? (key?.machine ?? '') : (ownerOf(item) ?? '');
          (groups.get(name) ?? groups.set(name, []).get(name)!).push(key ? key.path : item);
        }
        // a reorder skips an unreachable machine (its rows keep their order there); a delete fails for it, out loud
        const reorder = method.startsWith('reorder');
        const sent = [...groups].filter(([name]) => !name || !reorder || reachable(remotes.get(name)));
        const done = await Promise.all(sent.map(async ([name, list]) => [name, await (name ? onRemote(name, method, replaced(args, 0, list)) : local.call(method, replaced(args, 0, list)))] as const));
        return (done.find(([name]) => name === '') ?? done[0])?.[1];
      }
    }
  };

  const onRemotePush = (m: Remote, channel: string, args: unknown[]): void => {
    const snap = SNAPSHOTS.find((s) => s.channel === channel);
    if (snap) {
      m.cache.set(snap.method, tagValue(snap.method, m, snap.read(args[0])));
      if (localCache.get(snap.method) != null) emit(channel, [snap.write(joinCached(snap.method))]);
      return;
    }
    const list = (m.cache.get('listWorkspaces') ?? []) as Workspace[];
    if (channel === 'workspace:update') {
      const w = tagWorkspace(m.name, args[0] as Workspace);
      if (!claim(m.name, w?.id)) return;
      m.cache.set('listWorkspaces', list.some((x) => x.id === w.id) ? list.map((x) => (x.id === w.id ? { ...x, ...w } : x)) : [...list, w]);
      emit(channel, [present(m.name, w)]);
    } else if (channel === 'workspace:removed' || channel === 'workspaces:removed') {
      const ids = (channel === 'workspace:removed' ? [args[0]] : ((args[0] ?? []) as unknown[])).filter((id): id is string => owned(m.name, id));
      if (!ids.length) return;
      m.cache.set('listWorkspaces', list.filter((x) => !ids.includes(x.id)));
      emit(channel, [channel === 'workspace:removed' ? ids[0] : ids]);
      release(ids);
    } else if (channel === 'repo:syncState') {
      const s = args[0] as { repoPath: string };
      emit(channel, [{ ...s, repoPath: repoKey(m.name, s.repoPath) }]);
    } else if (channel === 'inbox:update') {
      if (owned(m.name, (args[0] as { workspaceId?: string })?.workspaceId)) emit(channel, args);
    } else if (channel === 'workspaces:deleteProgress') {
      emit(channel, args);
    } else if (BY_WORKSPACE.has(channel) && owned(m.name, args[0])) {
      emit(channel, keyPaths(m.name, args));
    }
  };

  /** A machine (re)attached: read what it holds and tell the window, repositories before the workspaces filed under them. */
  const refresh = async (m: Remote): Promise<void> => {
    const current = (): boolean => remotes.get(m.name) === m;
    // the local ids first: without them nothing says what this machine may claim
    if (!localKnown) observeLocal('listWorkspaces', await local.call('listWorkspaces', []));
    for (const s of SNAPSHOTS) {
      if (localCache.has(s.method)) continue;
      const v = await local.call(s.method, []).catch(() => undefined);
      observeLocal(s.method, v);
      localCache.set(s.method, v);
    }
    const before = new Set(((m.cache.get('listWorkspaces') ?? []) as Workspace[]).map((w) => w.id));
    await pull(m, 'listWorkspaces', []);
    const list = sift('listWorkspaces', m.name, m.cache.get('listWorkspaces') ?? []) as Workspace[];
    const announce = async (s: (typeof SNAPSHOTS)[number]): Promise<void> => {
      await pull(m, s.method, []);
      if (current() && localCache.get(s.method) != null) emit(s.channel, [s.write(joinCached(s.method))]);
    };
    const [repos, ...rest] = SNAPSHOTS;
    await announce(repos);
    if (!current()) return;
    const gone = [...before].filter((id) => !list.some((w) => w.id === id) && owned(m.name, id));
    if (gone.length) {
      emit('workspaces:removed', [gone]);
      release(gone);
    }
    for (const w of list) emit('workspace:update', [w]);
    // what waits for an answer over there: a replay sent before these workspaces were claimed was dropped
    for (const p of await parkedOf(m)) if (current()) emit(p.ch, p.args);
    for (const s of rest) await announce(s);
    await pull(m, 'listRepoSyncStates', []);
    if (current()) for (const s of (m.cache.get('listRepoSyncStates') ?? []) as unknown[]) emit('repo:syncState', [s]);
  };

  local.onPush((channel, args) => {
    if (!merged) return emit(channel, args);
    if (channel === 'workspace:update') {
      const w = args[0] as { id: string; archived?: boolean };
      learnLocal([w.id]);
      emit(channel, args); // the parent first, then the rows that move under or away from it
      return liveness(w.id, !w.archived);
    }
    if (channel === 'workspace:removed' || channel === 'workspaces:removed') {
      emit(channel, args);
      for (const id of channel === 'workspace:removed' ? [args[0] as string] : (args[0] as string[])) {
        localIds.delete(id);
        liveness(id, false);
      }
      return;
    }
    const snap = SNAPSHOTS.find((s) => s.channel === channel);
    if (!snap) return emit(channel, args);
    const value = snap.read(args[0]);
    observeLocal(snap.method, value);
    localCache.set(snap.method, value);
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
    machineOf: (id) => ownerOf(id),
    onMachine: onRemote,
    setFamily,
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
      release(ids);
      for (const s of SNAPSHOTS) if (localCache.get(s.method) != null) emit(s.channel, [s.write(joinCached(s.method))]);
    },
  };
}
