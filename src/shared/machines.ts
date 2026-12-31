// A remote machine the app attaches to over SSH (ADR 0021). Pure: no node / electron import.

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
