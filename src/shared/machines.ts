// A remote machine the app attaches to over SSH (ADR 0021). Pure: no node / electron import.
import { compareVersions } from './app-update.ts';

export interface Machine {
  /** Short name shown on every row of that machine. */
  name: string;
  /** What `ssh` is given: `host` or `user@host` (an alias of `~/.ssh/config` works). */
  ssh: string;
  /** `ORCHESTRA_HOME` there, when it is not `~/.orchestra`. */
  home?: string;
}

const NAME_RE = /^[a-z][a-z0-9_-]{0,30}$/;
// no leading `-` (ssh would read it as an option), no space or shell metacharacter
const SSH_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@:%+-]{0,200}$/;
const HOME_RE = /^\/[A-Za-z0-9_./+-]{0,200}$/;

/** Why `m` cannot be a machine, or null. */
export function machineProblem(m: Partial<Machine>): string | null {
  if (typeof m.name !== 'string' || !NAME_RE.test(m.name)) return 'a machine name is 1 to 31 characters: a lower-case letter, then letters, digits, - or _';
  if (typeof m.ssh !== 'string' || !SSH_RE.test(m.ssh)) return 'the ssh destination must be host or user@host (no spaces, no leading dash)';
  if (m.home !== undefined && (typeof m.home !== 'string' || !HOME_RE.test(m.home))) return 'the remote Orchestra home must be an absolute path without spaces';
  return null;
}

// ── repository keys ────────────────────────────────────────────────────────
// Two machines often hold a repository at the same path: in the app, one of a remote machine is `<machine>:<path>`. A local path starts with `/`, so it never reads as one.

export const repoKey = (machine: string, repoPath: string): string => `${machine}:${repoPath}`;

export function parseRepoKey(key: unknown): { machine: string; path: string } | null {
  if (typeof key !== 'string') return null;
  const i = key.indexOf(':/');
  if (i <= 0) return null;
  const machine = key.slice(0, i);
  return NAME_RE.test(machine) ? { machine, path: key.slice(i + 1) } : null;
}

export type MachineLinkState = 'connecting' | 'up' | 'down';

/** What the app knows of one remote machine right now. */
export interface MachineStatus {
  name: string;
  state: MachineLinkState;
  /** Why it is down. */
  error?: string;
  /** The app version its host runs (once attached). */
  version?: string;
}

// ssh's words when nobody is there. A Remote machine that is off (it may stop itself when idle) is a normal state, not a fault.
const NOBODY_THERE = /no route to host|timed out|connection refused|network is unreachable|host is down|ssh failed \(timeout\)|ssh ended|did not (answer|open the link) in time|the daemon went away/i;
export const isMachineOff = (error: string | undefined): boolean => !!error && NOBODY_THERE.test(error);

/** What the window says of a machine, or null when there is nothing to say (up, same version). `version` = this app's. */
export function bannerCopy(m: MachineStatus, version: string): { tone: 'warn' | 'info'; title: string; sub: string } | null {
  if (m.state === 'up') {
    if (!m.version || !version || m.version === version) return null;
    const todo = compareVersions(m.version, version) === 1 ? 'Relancez Orchestra sur cet ordinateur.' : `Mettez-la à jour : orchestra machine update ${m.name}`;
    return { tone: 'info', title: `${m.name} n’a pas la même version`, sub: `${m.name} : v${m.version}, cet ordinateur : v${version}. ${todo}` };
  }
  if (m.state === 'connecting' && !m.error) return { tone: 'info', title: `Connexion à ${m.name}…`, sub: 'Ses espaces apparaissent dès qu’elle répond.' };
  if (isMachineOff(m.error)) return { tone: 'info', title: `${m.name} : machine éteinte ou hors réseau`, sub: 'Ses espaces reviennent dès qu’elle répond ; le travail local continue.' };
  return { tone: 'warn', title: `${m.name} injoignable`, sub: `Le travail local continue ; la vue revient toute seule. ${m.error ?? ''}`.trim() };
}

/** The list the window keeps: a new attempt keeps showing why the last one failed. */
export function nextStatuses(prev: readonly MachineStatus[], next: readonly MachineStatus[]): MachineStatus[] {
  return next.map((m) => {
    const was = prev.find((p) => p.name === m.name);
    return m.state === 'connecting' && !m.error && was?.error ? { ...m, error: was.error } : m;
  });
}

/** The machines that just became reachable (their open conversations are read again). */
export const cameBack = (prev: readonly MachineStatus[], next: readonly MachineStatus[]): string[] =>
  next.filter((m) => m.state === 'up' && prev.some((p) => p.name === m.name && p.state !== 'up')).map((m) => m.name);

/** The sidebar row's class while its machine is unreachable. */
export const machineDownClass = (machines: readonly MachineStatus[], machine: string | undefined): string =>
  machine && machines.find((m) => m.name === machine)?.state !== 'up' ? ' machine-down' : '';

/** Where « + New » creates: the picked machine while it is reachable, else the Local one (''). */
export const newTarget = (machines: readonly MachineStatus[], picked: string): string =>
  machines.find((m) => m.name === picked && m.state === 'up')?.name ?? '';

/** The key a typed path of a Remote machine is registered under, or why it cannot be (a relative one would read as a LOCAL path). */
export const typedRepoKey = (machine: string, dir: string): { key: string } | { problem: string } =>
  dir.startsWith('/') ? { key: repoKey(machine, dir) } : { problem: `Give the absolute path of the repository on ${machine} (it starts with /).` };

/** The CLI a Remote machine's commands go through, as a shell word: the one its host writes at each start (`<ORCHESTRA_HOME>/bin/orchestra`), never
 *  whatever `orchestra` its PATH or `~/.local/bin` holds (a foreign leftover there answered « unknown command »). `home` passed `machineProblem`. */
export const hostCliWord = (home?: string): string => (home ? `'${home}/bin/orchestra'` : '"\${ORCHESTRA_HOME:-$HOME/.orchestra}/bin/orchestra"');

/** A workspace of a Remote machine that was launched (or attached) under a workspace of the Local machine. Kept on the Local machine only. */
export interface MachineChild {
  machine: string;
  childId: string;
  parentId: string;
  /** To name it again (`detach <branch>`). */
  branch?: string;
  at?: number;
  /** The end notice (`machine-watch.ts`): ever seen running / running at the last look, WHICH end was told, looks in a row that found it
   *  stopped with no end on record, and « this is an agent » (no end to look for). */
  seenRunning?: boolean;
  live?: boolean;
  told?: string;
  quiet?: number;
  agent?: boolean;
  /** Deleted or archived over there: its state is no longer asked for (the link stays, it is the family). */
  done?: boolean;
}
