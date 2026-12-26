// Always-on resource monitor + reaper — I/O half (issue #198 T8). Pure half:
// src/shared/resource-monitor.ts; design + gates: docs/codebase-map/resources.md.
// A 60s main-process timer (no window needed): /proc read (no child spawned) →
// reap orphaned keeper trees → append one line to <ORCHESTRA_HOME>/logs/resources.jsonl
// → advisory threshold WARNs. `sampleTick` takes an injectable `deps` so a rig
// (scripts/verify-resource-monitor.mjs) drives the REAL path over a faked /proc + store.

import { mechanismFired } from './feature-watch.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { orchestraHome, platform } from './platform';
import { scoped } from './logger';
import { store } from './store';
import { keeperPidFilePath, keeperSocketPath, listKeeperRoots, readTrackedKeeperPid } from './keeper-client';
import { createDockerApi, readRelayUpstream, type DockerApi } from './docker-api';
import { getBus, send as busSend } from './bus';
import { runIdOf } from '../shared/run-position';
import { realKillDeps } from './pause-kill';
import { BrowserTracker, browserOrphansOf, browserPass, browserStatusText, realClientState, type BrowserPassDeps, type BrowserPassOpts } from './browser-leftovers';
import { AGENT_TMP_REL } from '../shared/home-root-guard';
import { agentTmpName } from '../shared/agent-tmpdir';
import { rootPath as agentTmpRootPath } from './agent-tmpdir';
import type { BrowserLeftoverView } from '../shared/browser-leftovers';
import type { LeftoverReport } from '../shared/pause-leftovers';
import { earliestLiveFleetRunStart, runKnownIn, workspaceKnownIn, type ContainerWindowDeps } from './container-window';
import { getContainerAccounting, realContainerAccountingDeps, refreshContainerAccounting } from './container-accounting';
import { accountingView, type ContainerAccountingView } from '../shared/container-accounting';
import { currentMemberMemory } from './member-memory-host';
import { sampleBrowserTabMemory } from './browser-tab-memory';
import { withAttachedAppProcs } from './browser-tab-source-remote';
import type { BrowserTabMemoryView } from '../shared/browser-tab-memory';
import type { MemberMemoryReport } from '../shared/member-memory';
import { hostPageSize, onPageSizeFallback } from './host-page-size';
import { parseMemUsedBytes } from '../shared/memory-guard';
import {
  computeCpuPcts,
  parseProcStatLine,
  parsePsOutput,
  type ProcSample,
} from '../shared/resources';
import {
  buildResourceLogLine,
  classifySurvivors,
  decideDuplicateReap,
  decideReap,
  decideLeftoverWarnings,
  decideThresholdWarnings,
  firstSampleAt,
  isKeeperCmdline,
  parseKeeperArgv,
  shouldDropBackup,
  shouldRotate,
  verifyReapIdentity,
  type KeeperProc,
  type KeeperRoot,
  type ReapMember,
  type ReapTarget,
  type ResourceLogElectronProc,
  type ResourceLogLine,
} from '../shared/resource-monitor';

const rlog = scoped('resources');
onPageSizeFallback((m) => rlog.warn(m));
const execFileP = promisify(execFile);

export const TICK_MS = 60_000;
/** SIGTERM → SIGKILL grace; mirrors the keeper's own 5 s escalation (session-keeper.md). */
export const REAP_GRACE_MS = 5_000;

export function resourcesLogPath(): string {
  return path.join(orchestraHome(), 'logs', 'resources.jsonl');
}
function resourcesLogBackupPath(): string {
  return `${resourcesLogPath()}.1`;
}

/** Local process table. Kept here (not imported from ./resources) so this always-on
 *  module doesn't drag in the PTY/transport stack. Linux: /proc, NO child spawned. */
async function sampleProcTable(): Promise<ProcSample[]> {
  if (process.platform === 'linux') {
    const out: ProcSample[] = [];
    let names: string[];
    try {
      names = fs.readdirSync('/proc');
    } catch {
      return out;
    }
    const pageSize = hostPageSize();
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const p = parseProcStatLine(fs.readFileSync(`/proc/${name}/stat`, 'utf8'), pageSize);
        if (p) out.push(p);
      } catch {
        /* process exited mid-scan — skip */
      }
    }
    return out;
  }
  try {
    const { stdout } = await execFileP('ps', ['-axo', 'pid=,ppid=,rss=,pcpu=,comm=']);
    return parsePsOutput(stdout);
  } catch {
    return [];
  }
}

// ─── Injectable platform seam (real defaults; a rig overrides them) ───────────

export interface ResourceMonitorDeps {
  now(): number;
  procTable(): Promise<ProcSample[]>;
  keeperRoots(): KeeperRoot[];
  /** Every process whose argv is a keeper daemon of THIS home (/proc scan) — finds duplicates a pid file hides. */
  keeperProcs(): KeeperProc[];
  /** The pid-file keeper of a workspace iff alive, read FRESH (kill-time tracked-keeper re-check). */
  trackedKeeperPid(wsId: string): number | null;
  /** Workspace ids present in the store, read FRESH each call (kill-time read). */
  liveWorkspaceIds(): Set<string>;
  statusFor(wsId: string): string | null;
  /** True once the store parsed a real store.json off disk. */
  storeLoadedFromDisk(): boolean;
  electronProcs(): ResourceLogElectronProc[];
  cpuCores(): number;
  memTotalBytes(): number;
  memUsedBytes(): number | null;
  appendLine(line: ResourceLogLine): void;
  /** Fresh single-pid /proc/<pid>/stat read; null = gone/unreadable/non-Linux. */
  readProcStat(pid: number): ProcSample | null;
  /** /proc/<pid>/cmdline argv; null = gone/unreadable/non-Linux. */
  readCmdline(pid: number): string[] | null;
  /** Deliver a signal; false when it wasn't delivered (ESRCH, EPERM). */
  signal(pid: number, sig: 'SIGTERM' | 'SIGKILL'): boolean;
  sleep(ms: number): Promise<void>;
  warn(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  /** #293: refresh the container accounting (ONE stats pass, none without an attributed container). Optional: a deps object without it measures no containers
   *  (every existing rig); the PRODUCTION timer installs it (`productionDeps`). */
  refreshContainers?(): Promise<void>;
  /** #293: the accounting to put on the line (the last refresh's). */
  containerView?(): ContainerAccountingView | null;
  /** #293: how long a tick waits for the container pass (default {@link CONTAINER_PASS_BUDGET_MS}); a rig shortens it to drive the overrun path. */
  containerBudgetMs?: number;
  /** #328: each member's memory read from its kernel scope + live Reliquats (FI-1). Optional like the container dep: a deps object without it writes no `members` block (every existing rig);
   *  only `productionDeps()` installs it, so a rig calling `sampleTick()` never reads the host's cgroups. */
  memberMemory?(): MemberMemoryReport | null;
  /** #394: each workspace's browser-tab renderer memory, measured against the tick's own process table. Optional like the container dep: only `productionDeps()` installs it, so a rig calling `sampleTick()` reads no panel. */
  browserTabs?(table: ProcSample[]): BrowserTabMemoryView | undefined;
  /** #331: the browser-Reliquat bridge (orphaned headless browsers attributable to a workspace). OPTIONAL like the containers: only `productionDeps()` installs it, so a rig calling
   *  `sampleTick()` with `defaultDeps` never touches a browser; a browser rig installs its own deps (scratch agent-tmp, short window) and drives the REAL pass. */
  browser?: { deps: BrowserPassDeps; tracker: BrowserTracker; notifyOwner(wsId: string, text: string): void };
}

/** total − MemAvailable from /proc/meminfo; null when unreadable — never a fabricated figure. */
export function readMemUsedBytes(): number | null {
  if (process.platform !== 'linux') {
    const free = os.freemem();
    const total = os.totalmem();
    return Number.isFinite(free) && Number.isFinite(total) ? total - free : null;
  }
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    return parseMemUsedBytes(text); // the same parsers the memory guard reads (#285); pinned by shared/memory-guard.test.ts
  } catch {
    return null;
  }
}

// ─── The bounded log (≤7 d / ≤50 MB) — review F4 ─────────────────────────────

/** In-memory first-sample times of the two files, read from disk once (lazily). */
const logState: { loaded: boolean; activeStartedAt: number | null; backupStartedAt: number | null } = {
  loaded: false,
  activeStartedAt: null,
  backupStartedAt: null,
};

function readFirstSampleAt(file: string): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(256 * 1024);
    return firstSampleAt(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* fine */
      }
    }
  }
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** Append one line; rotate/prune by SAMPLE age + size first. Best-effort — never throws. */
export function appendResourceLogLine(line: ResourceLogLine): void {
  const file = resourcesLogPath();
  const backup = resourcesLogBackupPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!logState.loaded) {
      logState.activeStartedAt = fileSize(file) > 0 ? readFirstSampleAt(file) : null;
      logState.backupStartedAt = fileSize(backup) > 0 ? readFirstSampleAt(backup) : null;
      logState.loaded = true;
    }
    let size = fileSize(file);
    if (shouldRotate(size, logState.activeStartedAt, line.at)) {
      fs.renameSync(file, backup);
      logState.backupStartedAt = logState.activeStartedAt;
      logState.activeStartedAt = null;
      size = 0;
    }
    if (fileSize(backup) > 0 && shouldDropBackup(logState.backupStartedAt, line.at)) {
      fs.unlinkSync(backup);
      logState.backupStartedAt = null;
    }
    if (size === 0) logState.activeStartedAt = line.at;
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`);
  } catch (e) {
    rlog.swallow('resources.jsonl append', e);
  }
}

/** Linux /proc argv scan for keeper daemons of this home; other platforms → [] (reap needs /proc anyway). */
function scanKeeperProcs(): KeeperProc[] {
  if (process.platform !== 'linux') return [];
  const out: KeeperProc[] = [];
  let names: string[];
  try {
    names = fs.readdirSync('/proc');
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const argv = fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').filter((a) => a.length > 0);
      const ws = parseKeeperArgv(argv, keeperPidFilePath);
      if (ws) out.push({ pid: Number(name), workspaceId: ws });
    } catch {
      /* exited mid-scan / not readable */
    }
  }
  return out;
}

const defaultDeps: ResourceMonitorDeps = {
  now: () => Date.now(),
  procTable: () => sampleProcTable(),
  keeperRoots: () => listKeeperRoots(),
  keeperProcs: () => scanKeeperProcs(),
  trackedKeeperPid: (wsId) => readTrackedKeeperPid(wsId),
  liveWorkspaceIds: () => new Set(store.workspaces.map((w) => w.id)),
  statusFor: (wsId) => store.getWorkspace(wsId)?.status ?? null,
  storeLoadedFromDisk: () => store.loadedFromDisk,
  electronProcs: () =>
    withAttachedAppProcs(platform.getAppMetrics()).map((m) => ({
      type: m.type,
      pid: m.pid,
      cpuPct: m.cpuPct,
      rssBytes: m.memBytes,
    })),
  cpuCores: () => os.cpus().length || 1,
  memTotalBytes: () => os.totalmem(),
  memUsedBytes: () => readMemUsedBytes(),
  appendLine: appendResourceLogLine,
  readProcStat: (pid) => {
    if (process.platform !== 'linux') return null;
    try {
      return parseProcStatLine(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'), hostPageSize());
    } catch {
      return null;
    }
  },
  readCmdline: (pid) => {
    if (process.platform !== 'linux') return null;
    try {
      return fs
        .readFileSync(`/proc/${pid}/cmdline`, 'utf8')
        .split('\0')
        .filter((s) => s.length > 0);
    } catch {
      return null;
    }
  },
  signal: (pid, sig) => {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  warn: (message, meta) => rlog.warn(message, meta),
  info: (message, meta) => rlog.info(message, meta),
};

// CPU% is a jiffy delta between two samples: the monitor keeps its OWN baseline
// (independent of the Resources page's). The first tick reads 0%; the second is real.
let prevTicks = new Map<number, number>();
let prevAt = 0;

function readFresh(d: ResourceMonitorDeps, pids: number[]): Map<number, ProcSample | null> {
  return new Map(pids.map((pid) => [pid, d.readProcStat(pid)]));
}

/**
 * Reap orphaned trees, identity-safe (review F1). Phase 1 re-verifies each tree
 * against FRESH /proc reads + re-reads the store, then SIGTERMs leaf-first; ONE
 * grace; phase 2 SIGKILLs only survivors still the same (pid, start-time).
 * Residual: a pid can still be reused in the microseconds between the read and
 * the signal (no pidfd in Node) — vs the ~60 s stale window before this fix.
 */
async function reapTargets(d: ResourceMonitorDeps, targets: ReapTarget[]): Promise<Set<string>> {
  const reaped = new Set<string>();
  const armed: Array<{ target: ReapTarget; sent: ReapMember[] }> = [];
  for (const target of targets) {
    const ws = target.workspaceId;
    const kind = target.kind ?? 'orphan';
    const check = verifyReapIdentity(
      target,
      readFresh(d, target.pids),
      d.readCmdline(target.keeperPid),
    );
    if (check.treeRefusal) {
      d.warn(`resources: reap WITHHELD for workspace ${ws} — ${check.treeRefusal}`);
      continue;
    }
    for (const w of check.withheld) {
      d.warn(`resources: reap skipped pid ${w.pid} of workspace ${ws} — ${w.reason}`);
    }
    if (check.signalable.length === 0) continue;
    if (!d.storeLoadedFromDisk() || (kind !== 'duplicate' && d.liveWorkspaceIds().has(ws))) {
      d.warn(`resources: reap ABORTED for workspace ${ws} — present in the store at kill time`);
      continue;
    }
    if (kind === 'duplicate') {
      // #203: a duplicate is only a duplicate while the tracked keeper is STILL the same live keeper
      // (not for an absent workspace: there the tracked one is reaped too, possibly just before this).
      const tracked = target.trackedPid ?? null;
      const now = d.trackedKeeperPid(ws);
      const trackedOk =
        now === tracked &&
        now !== target.keeperPid &&
        (tracked === null ||
          (d.readProcStat(tracked) !== null && isKeeperCmdline(d.readCmdline(tracked), ws)));
      if (!trackedOk) {
        d.warn(`resources: reap ABORTED for workspace ${ws} — tracked keeper changed since classification (was ${tracked}, now ${now})`);
        continue;
      }
    }
    const members = check.signalable.map((m) => `${m.comm}(${m.pid})`).join(', ');
    const why =
      kind === 'duplicate'
        ? `reaping duplicate keeper tree for workspace ${ws} (tracked keeper pid ${target.trackedPid} kept; identity verified)`
        : kind === 'orphan-untracked'
          ? `reaping untracked orphan keeper tree for workspace ${ws} (absent from store; identity verified)`
          : `reaping orphaned session tree for workspace ${ws} (absent from store; identity verified)`;
    d.warn(`resources: ${why} — keeper pid ${target.keeperPid}, ${check.signalable.length} process(es): ${members}`);
    const sent = check.signalable.filter((m) => d.signal(m.pid, 'SIGTERM'));
    if (sent.length > 0) {
      reaped.add(ws);
      mechanismFired('restarts'); // #1048: one per keeper tree reaped
      armed.push({ target, sent });
    }
  }
  if (armed.length === 0) return reaped;
  await d.sleep(REAP_GRACE_MS);
  for (const { target, sent } of armed) {
    const s = classifySurvivors(sent, readFresh(d, sent.map((m) => m.pid)));
    const killed = s.kill.filter((m) => d.signal(m.pid, 'SIGKILL')).length;
    d.warn(
      `resources: reaped workspace ${target.workspaceId} keeper pid ${target.keeperPid} — SIGTERM ${sent.length}, exited within grace ` +
        `${s.gone.length}, SIGKILL ${killed}` +
        (s.reused.length ? `, pid reused (left alone) ${s.reused.join(',')}` : ''),
    );
  }
  return reaped;
}

/** Classify (orphans by pid file + duplicates by argv scan) then reap, identity-safe. Shared by the
 *  60 s tick and the boot pass so both apply the same store guard and log lines. */
async function reapPass(
  d: ResourceMonitorDeps,
  table: ProcSample[],
  keeperRoots: KeeperRoot[],
  liveWorkspaceIds: Set<string>,
): Promise<Set<string>> {
  const loaded = d.storeLoadedFromDisk();
  const reap = decideReap(keeperRoots, table, liveWorkspaceIds, loaded);
  const dup = decideDuplicateReap(keeperRoots, d.keeperProcs(), table, liveWorkspaceIds, loaded);
  if (reap.refusedStoreNotLoaded && keeperRoots.length > 0) {
    d.info(
      `resources: reap skipped — store not loaded from disk; ` +
        `${keeperRoots.length} keeper tree(s) left untouched (absence-from-store is not proof of deletion)`,
    );
  }
  for (const r of [...reap.refused, ...dup.refused]) {
    d.warn(`resources: reap WITHHELD for workspace ${r.workspaceId} — ${r.reason}`);
  }
  return reapTargets(d, [...reap.targets, ...dup.targets]);
}

/** Boot pass (#203): the same reap the 60 s tick runs, right after the store loads. */
export async function reapKeepersNow(d: ResourceMonitorDeps = defaultDeps): Promise<Set<string>> {
  return reapPass(d, await d.procTable(), d.keeperRoots(), d.liveWorkspaceIds());
}

/** The real (non-faked) deps — a rig overrides only the store/clock seams it needs. */
export function realResourceMonitorDeps(): ResourceMonitorDeps {
  return { ...defaultDeps };
}

/** A hung daemon must not delay the tick (and its log line): the container pass gets this long, then the tick uses the last result. */
export const CONTAINER_PASS_BUDGET_MS = 15_000;

/** The bus + store the container-accounting predicates read (FI-3 v1.3: `container-window.ts`, the SAME "live fleet run" as the LEAD selection / memory Pause). */
export const windowDeps: ContainerWindowDeps = {
  getBus,
  getWorkspace: (id) => store.getWorkspace(id),
  listWorkspaces: () => store.workspaces,
  storeReady: () => store.loadedFromDisk,
};
export const earliestLiveRunStartMs = (): number | null => earliestLiveFleetRunStart(windowDeps);

/** Daemons live members' relays are pinned to (their keepers publish the upstream they froze at spawn); clients are memoised per socket. */
const memberApis = new Map<string, DockerApi>();
export function memberPinnedApis(): DockerApi[] {
  const out: DockerApi[] = [];
  for (const r of listKeeperRoots()) {
    const up = readRelayUpstream(keeperSocketPath(r.workspaceId));
    if (!up) continue;
    let api = memberApis.get(up);
    if (!api) memberApis.set(up, (api = createDockerApi({ socketPath: up })));
    out.push(api);
  }
  return out;
}

/** The deps the PRODUCTION timer runs: the real defaults plus the container accounting (kept out of `defaultDeps` so a rig calling `sampleTick()` never hits the host's Docker). */
export function productionDeps(): ResourceMonitorDeps {
  const cad = {
    ...realContainerAccountingDeps(earliestLiveRunStartMs),
    extraApis: memberPinnedApis,
    workspaceKnown: workspaceKnownIn(windowDeps),
    runKnown: runKnownIn(windowDeps),
  };
  return {
    ...defaultDeps,
    refreshContainers: async () => {
      await refreshContainerAccounting(cad);
    },
    containerView: () => accountingView(getContainerAccounting()),
    memberMemory: () => currentMemberMemory({ fresh: true }),
    browserTabs: (table) => sampleBrowserTabMemory(table, undefined, (m, e) => rlog.warn(m, e)),
    browser: productionBrowserBridge(),
  };
}

// ─── #331 browser Reliquats: the production bridge (the 60 s tick AND every Pause dure share ONE tracker, so the per-workspace counter counts both) ────────

let bridge: { deps: BrowserPassDeps; tracker: BrowserTracker; notifyOwner(wsId: string, text: string): void } | null = null;

/** The production browser-Reliquat deps: real /proc, the store's workspaces, `~/.orchestra/agent-tmp`, the bus for the owner's status. Created once. */
export function productionBrowserBridge(): NonNullable<ResourceMonitorDeps['browser']> {
  if (bridge) return bridge;
  const kill = realKillDeps();
  bridge = {
    tracker: new BrowserTracker(),
    deps: {
      now: defaultDeps.now,
      agentTmpRoot: () => path.join(os.homedir(), AGENT_TMP_REL),
      diskTmp: () => {
        const root = agentTmpRootPath();
        return root ? { root, wsIdOfName: (name) => (store.loadedFromDisk ? store.workspaces.find((w) => agentTmpName(w.id) === name)?.id ?? null : null) } : null;
      },
      workspaceKnown: (id) => store.loadedFromDisk && !!store.getWorkspace(id), // an unloaded store attributes nothing: absence-from-store is no proof (#187)
      readProcStat: defaultDeps.readProcStat,
      readCmdline: defaultDeps.readCmdline,
      readExe: (pid) => { try { return fs.readlinkSync(`/proc/${pid}/exe`); } catch { return null; } },
      clientState: (pid) => realClientState(pid),
      startMs: kill.startMs,
      signal: defaultDeps.signal,
      sleep: defaultDeps.sleep,
      warn: defaultDeps.warn,
      info: defaultDeps.info,
    },
    notifyOwner: (wsId, text) => {
      const db = getBus();
      const ws = store.getWorkspace(wsId);
      if (!db || !ws) return;
      busSend(db, { runId: runIdOf(ws, (id) => store.getWorkspace(id)), sender: 'host', kind: 'status', recipient: wsId, body: text });
    },
  };
  return bridge;
}

/** The Resources page's counter: browsers stopped per workspace since the app started (the monitor tick + the Pause dure). */
export function getBrowserLeftoverView(): BrowserLeftoverView {
  return productionBrowserBridge().tracker.view();
}

/**
 * A Pause dure of ONE member: stop its browser Reliquats (the idle window does not apply — a frozen member drives nothing; a live client still protects), through a FRESH
 * process table. Returns the Bilan-shaped report, or null when the member has none worth recording (its Bilan row then stays byte-identical).
 */
export async function stopBrowserLeftoversOf(wsId: string, opts: Pick<BrowserPassOpts, 'stillWanted' | 'stillWantedAfterSignal' | 'onProgress' | 'humanWindows' | 'ignoreWindow'> = {}, b: NonNullable<ResourceMonitorDeps['browser']> = productionBrowserBridge(), table?: () => Promise<ProcSample[]>): Promise<LeftoverReport | null> {
  const r = await browserPass(b.deps, b.tracker, await (table ? table() : sampleProcTable()), { onlyWs: wsId, ignoreWindow: true, ...opts });
  for (const e of r.errors) b.deps.warn(`resources: browser pass (Pause dure of ${wsId}) — ${e}`);
  return r.report;
}

/** One /proc scan serves every member censused in the same Veille pass (a census is read-only; the STOP re-reads its own table). */
let censusTable: { at: number; rows: Promise<ProcSample[]> } | null = null;
function censusProcTable(ttlMs = 3_000): Promise<ProcSample[]> {
  const now = Date.now();
  if (!censusTable || now - censusTable.at > ttlMs) censusTable = { at: now, rows: sampleProcTable() };
  return censusTable.rows;
}

/**
 * The orphaned headless browsers of ONE member alive right now (#326: the Veille census of a member with no tracked scope) — read-only, through the SAME selection as the pass
 * (`browserOrphansOf`), a FRESH process table. `'unknown'` = the table could not be read. A browser a pass would only SPARE (a client is connected) still counts: it is live.
 */
export async function countBrowserLeftoversOf(wsId: string, b: NonNullable<ResourceMonitorDeps['browser']> = productionBrowserBridge(), table?: () => Promise<ProcSample[]>): Promise<number | 'unknown'> {
  try {
    // only what a pass with the idle window ignored would STOP: a browser a client is connected to (or whose clients cannot be read) is spared by it, so it must not delay a Veille for nothing
    return browserOrphansOf(b.deps, await (table ? table() : censusProcTable()), wsId).filter((o) => o.client === 'no').length;
  } catch (e) {
    b.deps.warn(`resources: browser Reliquat census of ${wsId} failed — ${e instanceof Error ? e.message : String(e)}`);
    return 'unknown';
  }
}

async function withBudget(p: Promise<unknown>, ms: number): Promise<'done' | 'budget'> {
  let timer: NodeJS.Timeout | undefined;
  const budget = new Promise<'budget'>((resolve) => {
    timer = setTimeout(() => resolve('budget'), ms);
  });
  try {
    return await Promise.race([p.then(() => 'done' as const), budget]);
  } finally {
    clearTimeout(timer);
  }
}

/** #328: the scope reading for this line; a failing read leaves the line without it (and one WARN), never fails the tick. */
function readMembers(d: ResourceMonitorDeps): MemberMemoryReport | undefined {
  if (!d.memberMemory) return undefined;
  try {
    return d.memberMemory() ?? undefined;
  } catch (e) {
    d.warn('resources: member scope read failed — this line carries no member figures', e);
    return undefined;
  }
}

/** #394: the tab attribution for this line; a throwing dep leaves the line without it (and one WARN), never fails the tick. */
function readBrowserTabs(d: ResourceMonitorDeps, table: ProcSample[]): BrowserTabMemoryView | undefined {
  if (!d.browserTabs) return undefined;
  try {
    return d.browserTabs(table);
  } catch (e) {
    d.warn('resources: browser tab memory read failed — this line carries no browser figure', e);
    return undefined;
  }
}

/** One sample + detect + reap + log cycle (what the 60s timer runs). */
export async function sampleTick(d: ResourceMonitorDeps = defaultDeps): Promise<ResourceLogLine> {
  const now = d.now();
  const table = await d.procTable();
  const cpuPcts = computeCpuPcts(table, prevTicks, prevAt === 0 ? 0 : now - prevAt);
  prevTicks = new Map(table.filter((p) => p.cpuPct === null).map((p) => [p.pid, p.cpuTicks]));
  prevAt = now;

  const keeperRoots = d.keeperRoots();
  const liveWorkspaceIds = d.liveWorkspaceIds();
  const reapedWorkspaceIds = await reapPass(d, table, keeperRoots, liveWorkspaceIds);

  // #331: orphaned headless browsers attributable to a workspace (pipe: at once; port: after N min with no client) — a bridge until the member scope (#320) is ON.
  if (d.browser) {
    try {
      const r = await browserPass(d.browser.deps, d.browser.tracker, table);
      for (const e of r.errors) d.warn(`resources: browser pass — ${e}`);
      const byWs = new Map<string, typeof r.stopped>();
      for (const s of r.stopped) byWs.set(s.wsId, [...(byWs.get(s.wsId) ?? []), s]);
      if (r.stopped.length > 0) mechanismFired('restarts'); // #1048: one per cleanup pass that stopped browsers
      for (const [ws, list] of byWs) {
        try {
          d.browser.notifyOwner(ws, browserStatusText(list)); // ONE bus status per owning member per pass
        } catch (e) {
          d.warn(`resources: could not tell workspace ${ws} about its ${list.length} stopped browser(s)`, e);
        }
      }
    } catch (e) {
      d.warn('resources: browser pass failed', e);
    }
  }

  // #293: container memory — ONE Docker pass per tick (none when no attributed container exists), bounded so a hung daemon cannot delay this line.
  if (d.refreshContainers) {
    try {
      const budgetMs = d.containerBudgetMs ?? CONTAINER_PASS_BUDGET_MS;
      if ((await withBudget(d.refreshContainers(), budgetMs)) === 'budget') {
        d.warn(`resources: container accounting pass exceeded ${budgetMs / 1000} s — this line carries the last result`);
      }
    } catch (e) {
      d.warn('resources: container accounting pass failed', e);
    }
  }

  // Electron CPU from the monitor's own jiffy deltas: app.getAppMetrics() shares one
  // process-wide cursor with the Resources page, so its percent is garbage when both poll (F3).
  const electron = d.electronProcs().map((e) => ({ ...e, cpuPct: cpuPcts.get(e.pid) ?? 0 }));
  const line = buildResourceLogLine(
    {
      at: now,
      pageSize: hostPageSize(),
      cpuCores: d.cpuCores(),
      memTotalBytes: d.memTotalBytes(),
      memUsedBytes: d.memUsedBytes(),
      table,
      cpuPcts,
      keeperRoots,
      liveWorkspaceIds,
      electron,
      reapedWorkspaceIds,
      containers: d.containerView?.() ?? undefined,
      members: readMembers(d),
      browserTabs: readBrowserTabs(d, table),
    },
    d.statusFor,
  );
  d.appendLine(line);

  for (const w of [...decideThresholdWarnings(line.sessions, electron), ...decideLeftoverWarnings(line.members)]) {
    const val = w.kind.endsWith('rss')
      ? `${(w.value / (1024 * 1024)).toFixed(0)} MB`
      : `${w.value.toFixed(0)}% cpu`;
    if (w.kind === 'reliquat-rss') d.warn(`resources: reliquat-rss over threshold — workspace ${w.subject}: ${w.count} live Reliquat${w.count === 1 ? '' : 's'} hold ${val} RSS outside its process tree (advisory, not killed)`);
    else d.warn(`resources: ${w.kind} over threshold — ${w.subject} (pid ${w.pid}) at ${val} (advisory, not killed)`);
  }
  return line;
}

let timer: NodeJS.Timeout | null = null;

/** Start the always-on monitor (idempotent). */
export function startResourceMonitor(): void {
  if (timer) return;
  resetState();
  const deps = productionDeps();
  timer = setInterval(() => {
    void sampleTick(deps).catch((e) => rlog.swallow('resource-monitor tick', e));
  }, TICK_MS);
  if (timer.unref) timer.unref();
  // #293: the first container pass now, not one tick later — an alert in the first minute must not read "not sampled yet" (single-flight: it cannot overlap the first tick)
  if (deps.refreshContainers) void withBudget(deps.refreshContainers(), CONTAINER_PASS_BUDGET_MS).catch((e) => rlog.swallow('resource-monitor first container pass', e));
  rlog.info('resource-monitor: started (issue #198 T8) — sampling /proc every 60s');
}

export function stopResourceMonitor(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  resetState();
}

function resetState(): void {
  prevTicks = new Map();
  prevAt = 0;
  logState.loaded = false;
  logState.activeStartedAt = null;
  logState.backupStartedAt = null;
}

/** Test seam: reset the CPU baseline and the log-state cache. */
export const __resetResourceMonitorForTest = resetState;
