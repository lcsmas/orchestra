// #456 — the host lock FILE: one record `{pid, startTicks, bootId}` (#455's HostLockRecord) decides which process is the host.
// I/O only (ports injected so a test drives it on a scratch dir); the verdict is `decideHostRole` (#455). Taking is atomic (link of a private temp file — EEXIST = held); a stale record is replaced
// under a short-lived `.takeover` guard so two starters cannot both judge it stale and both win.
import fs from 'node:fs';
import path from 'node:path';
import { decideHostRole, type HostLockRecord, type HostRoleVerdict } from './host-role.ts';
import { parseProcStatLine } from './resources.ts';
import { probeSocket } from './socket-probe.ts';

export interface HostLockPorts {
  /** Where the record lives (inside the orchestra home). */
  lockPath: () => string;
  /** The fixed host socket — probed only when the record is torn (nothing says who wrote it). */
  socketPath: () => string;
}

export function startTicksOfPid(pid: number): number | null {
  try {
    return parseProcStatLine(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'), 0)?.startTicks ?? null;
  } catch {
    return null;
  }
}

function currentBootId(): string {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    return 'unknown-boot';
  }
}

/** Who THIS process is, for the lock: pid + its /proc start time + the boot (a record from another boot never reads as alive). */
export function ownHostIdentity(): HostLockRecord {
  return { pid: process.pid, startTicks: startTicksOfPid(process.pid) ?? 0, bootId: currentBootId() };
}

export function createHostLock(ports: HostLockPorts) {
  function readHostLockRecord(): HostLockRecord | null | 'torn' {
    let raw: string;
    try {
      raw = fs.readFileSync(ports.lockPath(), 'utf8');
    } catch {
      return null;
    }
    try {
      const r = JSON.parse(raw) as Partial<HostLockRecord>;
      if (Number.isInteger(r.pid) && Number.isFinite(r.startTicks) && typeof r.bootId === 'string' && r.bootId) return { pid: r.pid as number, startTicks: r.startTicks as number, bootId: r.bootId };
    } catch {
      /* torn */
    }
    return 'torn';
  }

  /** The #455 verdict for THIS process over the record on disk + what the machine says now (the pid's start time, whether the host socket answers). */
  async function judgeHostLock(own: HostLockRecord = ownHostIdentity()): Promise<{ verdict: HostRoleVerdict; record: HostLockRecord | null | 'torn' }> {
    const record = readHostLockRecord();
    const socketAnswers = record === 'torn' ? (await probeSocket(ports.socketPath())) === 'live' : false;
    const startTicksOfPidNow = record && record !== 'torn' ? startTicksOfPid(record.pid) : null;
    return { verdict: decideHostRole({ lockRecord: record, probe: { startTicksOfPid: startTicksOfPidNow, socketAnswers }, ownIdentity: own }), record };
  }

  const sameRecord = (a: HostLockRecord | null | 'torn', b: HostLockRecord | null | 'torn'): boolean =>
    a === b || (!!a && !!b && a !== 'torn' && b !== 'torn' && a.pid === b.pid && a.startTicks === b.startTicks && a.bootId === b.bootId);

  const GUARD_STALE_MS = 10_000;

  /** Take the host lock. 'taken' = this process holds it; 'held' = another live host does (or a takeover is in flight) — the caller exits. */
  async function takeHostLock(own: HostLockRecord = ownHostIdentity()): Promise<'taken' | 'held'> {
    const lock = ports.lockPath();
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const tmp = `${lock}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(own), { mode: 0o600 });
    try {
      try {
        fs.linkSync(tmp, lock); // atomic: EEXIST when anyone holds the name
        return 'taken';
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      const { verdict, record } = await judgeHostLock(own);
      if (verdict !== 'host') return 'held';
      // The record is stale (dead pid, reused pid, another boot, torn with no listener). Replace it — but only one starter at a time.
      const guard = `${lock}.takeover`;
      try {
        fs.closeSync(fs.openSync(guard, 'wx'));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        let age = 0;
        try {
          age = Date.now() - fs.statSync(guard).mtimeMs;
        } catch {
          /* gone */
        }
        if (age < GUARD_STALE_MS) return 'held'; // another starter is replacing it right now
        fs.rmSync(guard, { force: true });
        try {
          fs.closeSync(fs.openSync(guard, 'wx'));
        } catch {
          return 'held';
        }
      }
      try {
        if (!sameRecord(readHostLockRecord(), record)) return 'held'; // moved under us: someone else already took it
        fs.renameSync(tmp, lock); // atomic replace of the stale record
        return 'taken';
      } finally {
        fs.rmSync(guard, { force: true });
      }
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** Release the lock — only a record that is still OURS is removed (a daemon that lost the seat never deletes the winner's record). */
  function releaseHostLock(own: HostLockRecord = ownHostIdentity()): void {
    try {
      if (sameRecord(readHostLockRecord(), own)) fs.unlinkSync(ports.lockPath());
    } catch {
      /* gone */
    }
  }

  return { readHostLockRecord, judgeHostLock, takeHostLock, releaseHostLock };
}
