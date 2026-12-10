// #455 (spec #448, ADR 0013): the two file locks of the host split. Electron-free on purpose (the tests drive it from real node processes).
//  - HOST lock  `<home>/host.lock`: ONE record `{pid, startTicks, bootId}` decides host / client / exit (`decideHostRole`, src/shared/host-role.ts).
//  - CLIENT lock `<home>/client.lock`: one app window at a time (decision 2 of #448). A second app launch exits and focuses the first (SIGUSR2 to the
//    holder, whose identity the record proves) — Electron's own `requestSingleInstanceLock` is NOT taken on posix: the daemon would hold it and fence the client app.
//    The host role never reads the client lock.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decideHostRole,
  lockIsTakeable,
  lockState,
  parseLockRecord,
  serializeLockRecord,
  type HostLockRecord,
  type HostRole,
  type LockRead,
  type LockState,
  type PidProbe,
  type ProcessKind,
} from '../shared/host-role.ts';
import { parseProcStartTicks } from '../shared/noagent.ts';

export const FOCUS_SIGNAL: NodeJS.Signals = 'SIGUSR2';

/** Everything the locks touch outside the lock files — injectable, so a test runs the real code against a scratch home and a fake pid table. */
export interface HostLockDeps {
  home: string;
  pid: number;
  platform: NodeJS.Platform;
  readStat(pid: number): string | null;
  bootId(): string;
  kill(pid: number, signal: NodeJS.Signals | 0): void;
  log(line: string): void;
}

export function defaultHostLockDeps(home: string): HostLockDeps {
  return {
    home,
    pid: process.pid,
    platform: process.platform,
    readStat: (pid) => {
      try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return null; }
    },
    bootId: () => {
      // Linux: the kernel's boot id. Elsewhere there is no stable one (uptime jitters by a second between two processes): a constant — no record is ever read as another boot there.
      try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || 'unknown'; } catch { return 'unknown'; }
    },
    kill: (pid, sig) => process.kill(pid, sig),
    log: () => {},
  };
}

export const hostLockPath = (home: string): string => path.join(home, 'host.lock');
export const clientLockPath = (home: string): string => path.join(home, 'client.lock');

export function ownRecord(deps: HostLockDeps): HostLockRecord {
  return { pid: deps.pid, startTicks: ticksOf(deps, deps.pid) ?? 0, bootId: deps.bootId() };
}

function ticksOf(deps: HostLockDeps, pid: number): number | null {
  const stat = deps.readStat(pid);
  return stat === null ? null : parseProcStartTicks(stat);
}

/** Linux: the pid's /proc entry says everything (a zombie reads as gone). Elsewhere: a signal-0 probe, start time unknown (never counted stale). */
export function probePid(deps: HostLockDeps): (pid: number) => PidProbe {
  return (pid) => {
    if (deps.platform === 'linux') {
      const stat = deps.readStat(pid);
      if (stat === null) return { alive: false, startTicks: null };
      const t = parseProcStartTicks(stat);
      return t === null ? { alive: false, startTicks: null } : { alive: true, startTicks: t };
    }
    try {
      deps.kill(pid, 0);
      return { alive: true, startTicks: null };
    } catch (e) {
      return { alive: (e as NodeJS.ErrnoException).code === 'EPERM', startTicks: null };
    }
  };
}

function readLock(file: string): LockRead {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return 'torn'; // unreadable (EACCES, EISDIR…) — never read as free: the takeover below proves it can write before it decides
  }
  return text.trim() === '' ? 'torn' : parseLockRecord(text);
}

export interface LockAttempt {
  /** We hold the lock now. */
  acquired: boolean;
  state: LockState;
  holder: HostLockRecord | null;
}

const TAKEOVER_STALE_MS = 10_000;
const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** The takers' mutex: a directory next to the lock (mkdir is atomic). Only a taker (free / stale lock) ever holds it, never a reader; a holder that died is cleared after TAKEOVER_STALE_MS. */
function withTakeover<T>(file: string, deps: HostLockDeps, fn: () => T): T {
  const mutex = `${file}.takeover`;
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(mutex);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let age = 0;
      try { age = Date.now() - fs.statSync(mutex).mtimeMs; } catch { continue; /* released meanwhile */ }
      if (age > TAKEOVER_STALE_MS) { fs.rmSync(mutex, { recursive: true, force: true }); deps.log(`lock ${path.basename(file)}: cleared a stale takeover mutex`); continue; }
      if (i > 400) throw new Error(`lock ${path.basename(file)}: takeover mutex busy`);
      sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(mutex, { recursive: true, force: true });
  }
}

/** Write our record into `file` iff the lock is free or stale. A live holder is read WITHOUT the mutex and never touched; a takeover (free / torn / stale) runs under the takers'
 *  mutex — re-read, re-judge, remove the stale file, publish with `link()` (exclusive) — so two takers cannot both win and nothing is ever moved aside and put back. */
function tryAcquire(file: string, deps: HostLockDeps): LockAttempt {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const own = ownRecord(deps);
  const probe = probePid(deps);
  const judge = (): { read: LockRead; state: LockState } => {
    const read = readLock(file);
    return { read, state: lockState(read, probe, own) };
  };
  const first = judge();
  if (first.state === 'self') return { acquired: true, state: first.state, holder: first.read as HostLockRecord };
  if (!lockIsTakeable(first.state)) return { acquired: false, state: first.state, holder: first.read as HostLockRecord };
  return withTakeover(file, deps, () => {
    const { read, state } = judge(); // re-judged under the mutex: another taker may have won since the first read
    if (state === 'self') return { acquired: true, state, holder: read as HostLockRecord };
    if (!lockIsTakeable(state)) return { acquired: false, state, holder: read as HostLockRecord };
    if (read !== null) fs.rmSync(file, { force: true });
    const tmp = `${file}.${deps.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, serializeLockRecord(own));
      fs.linkSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    deps.log(`lock ${path.basename(file)}: acquired (was ${state})`);
    return { acquired: true, state, holder: own };
  });
}

export interface HostRoleResult {
  role: HostRole;
  state: LockState;
  holder: HostLockRecord | null;
}

/** The ONE role decision of a starting process (c1 of the run): read the host lock, decide, and — only for `host` — hold it. */
export function acquireHostRole(kind: ProcessKind, deps: HostLockDeps): HostRoleResult {
  const file = hostLockPath(deps.home);
  const own = ownRecord(deps);
  const decided = decideHostRole({ lockRecord: readLock(file), probe: probePid(deps), ownIdentity: { ...own, kind } });
  if (decided !== 'host') {
    const holder = readLock(file);
    return { role: decided, state: lockState(holder, probePid(deps), own), holder: typeof holder === 'object' && holder ? holder : null };
  }
  const r = tryAcquire(file, deps);
  if (r.acquired) return { role: 'host', state: r.state, holder: r.holder };
  return { role: kind === 'hostd' ? 'exit' : 'client', state: r.state, holder: r.holder };
}

/** Release the host lock if (and only if) it is ours. */
export function releaseHostLock(deps: HostLockDeps): void {
  releaseIfOurs(hostLockPath(deps.home), deps);
}

function releaseIfOurs(file: string, deps: HostLockDeps): void {
  const read = readLock(file);
  if (read && read !== 'torn' && read.pid === deps.pid && read.bootId === deps.bootId()) fs.rmSync(file, { force: true });
}

export interface ClientLockResult {
  acquired: boolean;
  /** The first window's pid, signalled to focus when the lock was refused. */
  focused: number | null;
}

/** The app-side client lock: one app window/client at a time. On refusal the holder (identity proven by the record) gets the focus signal. Not the host's business. */
export function acquireClientLockWith(deps: HostLockDeps): ClientLockResult {
  const r = tryAcquire(clientLockPath(deps.home), deps);
  if (r.acquired) return { acquired: true, focused: null };
  const holder = r.holder;
  if (holder && r.state === 'live') {
    try {
      deps.kill(holder.pid, FOCUS_SIGNAL);
      return { acquired: false, focused: holder.pid };
    } catch {
      /* the holder vanished between the probe and the signal: it is not focusable */
    }
  }
  return { acquired: false, focused: null };
}

export function releaseClientLock(deps: HostLockDeps): void {
  releaseIfOurs(clientLockPath(deps.home), deps);
}

// ── The app's wiring (index.ts) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

let focusHandler: (() => void) | null = null;
let installedDeps: HostLockDeps | null = null;

/** index.ts gives the window its focus routine; the signal handler (installed once the client lock is ours) calls it. */
export function setClientFocusHandler(fn: () => void): void {
  focusHandler = fn;
}

/** `() => boolean` (frozen v1): true = this process is THE app client; false = another app window holds the lock and has been told to focus — the caller exits. */
export function acquireClientLock(deps: HostLockDeps = installedDeps ?? defaultHostLockDeps(process.env.ORCHESTRA_HOME || path.join(os.homedir(), '.orchestra'))): boolean {
  installedDeps = deps;
  // The handler is in place BEFORE the record is published: a second launch signalling in the gap must focus us, not take SIGUSR2's default (terminate).
  const onFocus = (): void => focusHandler?.();
  if (deps.platform !== 'win32') process.on(FOCUS_SIGNAL, onFocus);
  let acquired = false;
  try {
    acquired = acquireClientLockWith(deps).acquired;
  } finally {
    if (!acquired && deps.platform !== 'win32') process.removeListener(FOCUS_SIGNAL, onFocus);
  }
  return acquired;
}

export function setHostLockHome(home: string): HostLockDeps {
  installedDeps = defaultHostLockDeps(home);
  return installedDeps;
}

export function currentHostLockDeps(): HostLockDeps {
  return installedDeps ?? defaultHostLockDeps(process.env.ORCHESTRA_HOME || path.join(os.homedir(), '.orchestra'));
}
