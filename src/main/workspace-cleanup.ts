// #352 (spec #349) — seven days after an agent-spawned workspace was archived, the host deletes it through `deleteWorkspace`
// if nothing would be lost (workspace-loss.ts). One at a time. Kept ⇒ the reason on the record, checked again the next day.
// The branch + head of each repo outlive the delete in <ORCHESTRA_HOME>/workspace-cleanup.jsonl.
import { appendFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { store } from './store.ts';
import { getBus } from './bus.ts';
import { dispatchedSince } from './worker-release.ts';
import { pauseRefusal } from './pause-gate.ts';
import { orchestraHome } from './platform/index.ts';
import { log } from './logger.ts';
import { deleteWorkspace } from './workspaces.ts';
import { checkWorkspaceLoss, git, type RepoRecord } from './workspace-loss.ts';
import { isAgentSpawned } from '../shared/worker-release.ts';
import { isScratchLike, type Workspace } from '../shared/types.ts';
import {
  awaitingRecheck, cleanupDelayError, DAY_MS, DEFAULT_CLEANUP_DELAY_DAYS, formatCleanupReport, normalizeCleanupDelayDays, type CleanupRow,
} from '../shared/workspace-cleanup.ts';

export const cleanupRecordPath = (): string => path.join(orchestraHome(), 'workspace-cleanup.jsonl');

export function getCleanupDelayDays(): number {
  return normalizeCleanupDelayDays(store.getCleanupDelayDays());
}

export async function setCleanupDelayDays(next: unknown): Promise<{ ok: true; days: number } | { ok: false; error: string }> {
  const error = cleanupDelayError(next);
  if (error) return { ok: false, error };
  await store.setCleanupDelayDays(next as number);
  return { ok: true, days: getCleanupDelayDays() };
}

/** Archived, spawned by an agent, with a directory on this machine. Never one the human created. */
function isCandidate(ws: Workspace): boolean {
  return !!ws.archived && ws.host?.kind !== 'sandbox' && isAgentSpawned(ws);
}

const candidates = (): Workspace[] => store.workspaces.filter(isCandidate).sort((a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0));

/** Why this candidate is not deleted now, before any git is run; null = check it. */
function notNow(ws: Workspace, delayDays: number, now: number): string | null {
  if (ws.archivedAt === undefined) return 'no archive date on the record';
  if (now - ws.archivedAt < delayDays * DAY_MS) return `not due: archived less than ${delayDays} days ago`;
  if (pauseRefusal(ws, 'auto') !== null) return 'its run is paused';
  return null;
}

/** The check, plus the one loss git cannot see: another workspace working in this directory. */
async function check(ws: Workspace): Promise<{ lost: string[]; repos: RepoRecord[] }> {
  const dir = path.resolve(ws.worktreePath);
  const sharing = store.workspaces.filter((w) => w.id !== ws.id && !!w.worktreePath && (path.resolve(w.worktreePath) === dir || path.resolve(w.worktreePath).startsWith(dir + path.sep)));
  const found = await checkWorkspaceLoss(ws.worktreePath, { noRepo: isScratchLike(ws) });
  return { lost: [...sharing.map((w) => `the directory is also used by workspace ${w.id.slice(0, 8)}`), ...found.lost], repos: found.repos };
}

async function record(line: Record<string, unknown>): Promise<void> {
  const file = cleanupRecordPath();
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(line)}\n`);
}

/** Write the reason on the CURRENT record (never over an unarchive that landed meanwhile). */
async function keep(id: string, archivedAt: number, reasons: string[], now: number): Promise<void> {
  const fresh = store.getWorkspace(id);
  if (!fresh?.archived || fresh.archivedAt !== archivedAt) return;
  await store.upsertWorkspace({ ...fresh, cleanupBlocked: { at: now, reasons } });
  log.info(`cleanup: kept ${fresh.branch} (${id}) — ${reasons.join('; ')}`);
}

/** A nested worktree went with the directory: take its entry out of the source repository (never a blanket prune). */
async function unregister(root: string, repos: RepoRecord[]): Promise<void> {
  for (const r of repos) {
    const dir = path.join(root, r.path);
    if (r.kind !== 'worktree' || !existsSync(r.commonDir) || existsSync(dir)) continue;
    try {
      const registered = (await git(r.commonDir, ['worktree', 'list', '--porcelain'])).split('\n').includes(`worktree ${dir}`);
      if (registered) await git(r.commonDir, ['worktree', 'remove', '--force', dir]);
    } catch (e) {
      log.warn(`cleanup: could not unregister the worktree ${dir} from ${r.commonDir}`, e);
    }
  }
}

async function cleanOne(id: string, delayDays: number, clock: () => number): Promise<CleanupRow['verdict']> {
  const ws = store.getWorkspace(id);
  if (!ws || !isCandidate(ws) || notNow(ws, delayDays, clock()) !== null) return 'keep';
  const archivedAt = ws.archivedAt as number;
  if (awaitingRecheck(ws.cleanupBlocked?.at, archivedAt, clock())) return 'keep';

  /** Still the same archive, not paused? A sentence when not. Read at every step: an unarchive wins. */
  const withdrawn = (): string | null => {
    const w = store.getWorkspace(id);
    if (!w || !w.archived || w.archivedAt !== archivedAt) return 'unarchived during the sweep';
    const db = getBus();
    if (w.conge?.outcome === 'archived' && db && dispatchedSince(db, w)) return 'a dispatch is bringing it back'; // #350 unarchives it on its next pass
    return pauseRefusal(w, 'auto') !== null ? 'paused during the sweep' : null;
  };

  const first = await check(ws);
  if (withdrawn()) return 'keep';
  if (first.lost.length) {
    await keep(id, archivedAt, first.lost, clock());
    return 'keep';
  }

  let repos = first.repos;
  let blocked: string[] = [];
  const root = path.resolve(ws.worktreePath);
  try {
    await deleteWorkspace(id, {
      // The check at the instant of deletion: once the agent's processes are stopped, and again after the repo's archive script.
      guard: async (phase) => {
        const again = await check(ws);
        blocked = again.lost;
        repos = again.repos;
        if (phase === 'removing' && !blocked.length) await record({ at: clock(), event: 'deleting', id, name: ws.name, branch: ws.branch, worktreePath: ws.worktreePath, repoPath: ws.repoPath, repos });
        return withdrawn() ?? (blocked.length ? blocked.join('; ') : null); // read LAST: nothing awaits between this and the removal
      },
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    log.info(`cleanup: ${ws.branch} (${id}) not deleted — ${reason}`);
    await keep(id, archivedAt, blocked.length ? blocked : [`the delete failed: ${reason}`], clock());
    return 'keep';
  }
  await unregister(root, repos);
  await record({ at: clock(), event: 'deleted', id });
  log.info(`cleanup: deleted ${ws.branch} (${id}), archived ${Math.floor((clock() - archivedAt) / DAY_MS)} days`);
  return 'deleted';
}

let sweeping = false;

/** One pass: every due candidate, one at a time. Returns the deleted ids. */
export async function runCleanupSweep(clock: () => number = Date.now): Promise<string[]> {
  const delayDays = getCleanupDelayDays();
  // No bus = a Pause cannot be read; a store that did not load would name no other user of a directory.
  if (sweeping || delayDays === 0 || !getBus() || !store.loadedFromDisk) return [];
  sweeping = true;
  const deleted: string[] = [];
  try {
    for (const { id } of candidates()) {
      try {
        if ((await cleanOne(id, delayDays, clock)) === 'deleted') deleted.push(id);
      } catch (e) {
        log.warn(`cleanup: ${id} skipped`, e);
      }
    }
  } finally {
    sweeping = false;
  }
  return deleted;
}

/** The dry run: what a sweep would delete and what it keeps, with the reason. Writes nothing. */
export async function cleanupRows(now: number = Date.now()): Promise<CleanupRow[]> {
  const delayDays = getCleanupDelayDays() || DEFAULT_CLEANUP_DELAY_DAYS;
  const rows: CleanupRow[] = [];
  for (const ws of candidates()) {
    const early = notNow(ws, delayDays, now);
    const reasons = early !== null ? [early] : (await check(ws)).lost;
    rows.push({ id: ws.id, name: ws.name, branch: ws.branch, archivedDays: ws.archivedAt === undefined ? null : Math.floor((now - ws.archivedAt) / DAY_MS), verdict: reasons.length ? 'keep' : 'delete', reasons });
  }
  return rows;
}

export async function cleanupReport(now: number = Date.now()): Promise<string> {
  return formatCleanupReport(await cleanupRows(now), getCleanupDelayDays());
}

const FIRST_SWEEP_MS = 5 * 60_000;
const SWEEP_EVERY_MS = 60 * 60_000;
let timers: NodeJS.Timeout[] = [];

export function startWorkspaceCleanup(): void {
  stopWorkspaceCleanup();
  const tick = (): void => void runCleanupSweep().catch((e) => log.warn('cleanup: sweep failed', e));
  timers = [setTimeout(tick, FIRST_SWEEP_MS), setInterval(tick, SWEEP_EVERY_MS)];
  for (const t of timers) t.unref?.();
}

export function stopWorkspaceCleanup(): void {
  for (const t of timers) clearTimeout(t);
  timers = [];
}
