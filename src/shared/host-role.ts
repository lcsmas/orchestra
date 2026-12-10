// STAND-IN for #455 (interface v1: `decideHostRole`, `HostLockRecord`) — replaced by #455's file at CONNECT (take THEIRS on conflict).
// Only the frozen names + shapes live here so #456 compiles and its tests run before #455 merges.

/** The ONE lock record that decides host / client / exit — never a bare pid (a reused pid or another boot must not read as alive). */
export interface HostLockRecord {
  pid: number;
  startTicks: number;
  bootId: string;
}

export type HostRoleVerdict = 'host' | 'client' | 'exit';

export interface HostRoleInput {
  /** The record on disk: null = no lock file, 'torn' = unreadable / partial. */
  lockRecord: HostLockRecord | null | 'torn';
  /** What the machine says NOW: the start ticks of `lockRecord.pid` (null = no such process) and whether the host socket answers. */
  probe: { startTicksOfPid: number | null; socketAnswers: boolean };
  ownIdentity: HostLockRecord;
}

export function decideHostRole(input: HostRoleInput): HostRoleVerdict {
  const { lockRecord, probe, ownIdentity } = input;
  if (lockRecord === null) return 'host';
  if (lockRecord === 'torn') return probe.socketAnswers ? 'client' : 'host';
  if (lockRecord.bootId !== ownIdentity.bootId) return 'host';
  if (lockRecord.pid === ownIdentity.pid && lockRecord.startTicks === ownIdentity.startTicks) return 'host';
  if (probe.startTicksOfPid === null || probe.startTicksOfPid !== lockRecord.startTicks) return 'host';
  return 'client';
}
