// #455 (spec #448, ADR 0013): which role a starting process plays — host, client or exit — decided by ONE lock record. Pure: no fs, no
// Electron; the file lock that reads/writes the record is src/main/host-lock.ts.

/** The lock record. NEVER a bare pid: a reused pid would make an app the client of nothing (#139 finding 4, #138). */
export interface HostLockRecord {
  pid: number;
  /** /proc/<pid>/stat field 22 — tells a process from a later one that reused its pid. */
  startTicks: number;
  /** The machine boot the record was written in — a record from another boot is stale whatever its pid says. */
  bootId: string;
}

/** The two processes that can run the host start list: `app` (the window, today the only host) and `hostd` (windowless, `ORCHESTRA_ROLE=hostd`). */
export type ProcessKind = 'app' | 'hostd';

export type HostRole = 'host' | 'client' | 'exit';

/** What the lock file held: nothing (`null`), unreadable / partially written (`'torn'`), or a record. */
export type LockRead = HostLockRecord | 'torn' | null;

/** What a liveness probe saw of the lock's pid. `startTicks` null = alive but unreadable (non-Linux): counted as live, never as stale. */
export interface PidProbe {
  alive: boolean;
  startTicks: number | null;
}

export interface OwnIdentity extends HostLockRecord {
  kind: ProcessKind;
}

export interface HostRoleInput {
  lockRecord: LockRead;
  probe: (pid: number) => PidProbe;
  ownIdentity: OwnIdentity;
}

/** Why a lock is (not) held — the reason `decideHostRole` and the client lock both log. */
export type LockState = 'free' | 'torn' | 'other-boot' | 'dead' | 'pid-reused' | 'self' | 'live';

/** The ONE reading of a lock record: free / torn / stale (other boot, dead pid, reused pid) are takeable; `self` and `live` are not. */
export function lockState(lockRecord: LockRead, probe: (pid: number) => PidProbe, own: HostLockRecord): LockState {
  if (lockRecord === null) return 'free';
  if (lockRecord === 'torn') return 'torn';
  if (lockRecord.bootId !== own.bootId) return 'other-boot'; // a pid of another boot says nothing about this one
  if (lockRecord.pid === own.pid && lockRecord.startTicks === own.startTicks) return 'self';
  const seen = probe(lockRecord.pid);
  if (!seen.alive) return 'dead';
  if (seen.startTicks !== null && seen.startTicks !== lockRecord.startTicks) return 'pid-reused';
  return 'live';
}

export function lockIsTakeable(state: LockState): boolean {
  return state !== 'live' && state !== 'self';
}

/** host = this process runs the host start list; client = a live host holds the lock (an app attaches to it); exit = a second host must not run.
 *  The record carries no role, so a live holder is a host for the `hostd` (→ exit) and for the app (→ client; at most one app is then fenced by the client lock). */
export function decideHostRole(input: HostRoleInput): HostRole {
  const state = lockState(input.lockRecord, input.probe, input.ownIdentity);
  if (state === 'self' || lockIsTakeable(state)) return 'host';
  return input.ownIdentity.kind === 'hostd' ? 'exit' : 'client';
}

/** `ORCHESTRA_ROLE=hostd` is the windowless role; anything else is the app. */
export function processKindFromEnv(env: Record<string, string | undefined>): ProcessKind {
  return env.ORCHESTRA_ROLE === 'hostd' ? 'hostd' : 'app';
}

export function serializeLockRecord(r: HostLockRecord): string {
  return `${JSON.stringify({ pid: r.pid, startTicks: r.startTicks, bootId: r.bootId })}\n`;
}

/** Strict: a file that is not exactly a complete record is `'torn'`; an empty / absent file is the caller's `null`. */
export function parseLockRecord(text: string): HostLockRecord | 'torn' {
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    if (
      v && typeof v === 'object' &&
      typeof v.pid === 'number' && Number.isInteger(v.pid) && v.pid > 0 &&
      typeof v.startTicks === 'number' && Number.isInteger(v.startTicks) && v.startTicks >= 0 &&
      typeof v.bootId === 'string' && v.bootId.length > 0
    ) return { pid: v.pid, startTicks: v.startTicks, bootId: v.bootId };
  } catch {
    /* torn */
  }
  return 'torn';
}
