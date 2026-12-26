// Congé (#350, ADR 0018): the ONE path that gives a Congé ({@link giveWorkerRelease}) and the host sweep that carries it out — archive between turns,
// with no descendant in a turn, Reliquats waited under the Veille's rule, a paused run held to its Reprise. A `dispatch` sent after it cancels
// it, or brings the archived worker back. State lives on the workspace record, so a restarted host picks it up.
import { store } from './store.ts';
import { platform } from './platform';
import { scoped } from './logger';
import { getBus, type BusDb } from './bus.ts';
import { archiveWorkspace, unarchiveWorkspace } from './workspaces';
import { sdkHasBackgroundTasks, sdkStopIfLive } from './sdk-delivery';
import { probeKeeper } from './keeper-client';
import { sweepBusWakeNow } from './bus-wake';
import { pauseRefusal } from './pause-gate.ts';
import { noAgentRunner } from './noagent.ts';
import { hibernationAdmissionHeld, hibernationLeftoverPort } from './hibernation.ts';
import { judgeHibernation } from './hibernation-leftovers.ts';
import { idleClockOf, monotonicIdleOf } from './idle-clock.ts';
import { stripControl } from '../shared/resume-brief.ts';
import { workerReleaseRefusal, inTurn, launcherOf, liveDescendants } from '../shared/worker-release.ts';
import type { WorkerRelease, Workspace } from '../shared/types';

const clog = scoped('conge');
const DEFAULT_SWEEP_MS = 5_000;

export type WorkerReleaseResult = { ok: true; conge: WorkerRelease } | { ok: false; reason: string };

const lookup = (id: string): Workspace | undefined => store.getWorkspace(id);
const applying = new Map<string, Promise<void>>();

const maxSequence = (db: BusDb): number => (db.prepare('SELECT COALESCE(MAX(sequence), 0) AS s FROM messages').get() as { s: number }).s;

/** Was a `dispatch` sent to this worker AFTER its Congé? A copy of an older row (a re-parent forwards unread mail) is not one. */
export function dispatchedSince(db: BusDb, ws: Workspace): boolean {
  const seq = ws.congeBusSeq ?? 0;
  return !!db
    .prepare(
      `SELECT 1 FROM messages m WHERE m.kind = 'dispatch' AND m.recipient = ? AND m.sequence > ?
         AND NOT EXISTS (SELECT 1 FROM messages o WHERE o.sequence <= ? AND o.kind = 'dispatch' AND o.recipient = m.recipient
                           AND o.sender = m.sender AND o.created_at = m.created_at AND o.body = m.body)
       LIMIT 1`,
    )
    .get(ws.id, seq, seq);
}

// #351: asks whether a pending HOST Congé has lost its reason; registered by worker-release-auto-host.ts.
let hostLapsed: (ws: Workspace) => boolean = () => false;
export function setHostWorkerReleaseLapsed(check: (ws: Workspace) => boolean): void {
  hostLapsed = check;
}
const lapsed = (ws: Workspace): boolean => ws.conge?.by === 'host' && ws.conge.outcome === 'pending' && hostLapsed(ws);

async function setOutcome(id: string, outcome: WorkerRelease['outcome'], extra: Partial<Workspace> = {}): Promise<void> {
  const ws = store.getWorkspace(id);
  if (!ws?.conge || ws.conge.outcome === outcome) return;
  const updated: Workspace = { ...ws, ...extra, conge: { ...ws.conge, outcome } };
  await store.upsertWorkspace(updated);
  platform.broadcast('workspace:update', updated);
  clog.info(`Congé of ${ws.branch} (${id}) ${outcome}`);
}

/** Give `workspaceId` a Congé from `by` (its launcher, or 'host'). A repeat reports the one in force. Carried out at once when nothing holds it. */
export async function giveWorkerRelease(workspaceId: string, by: string): Promise<WorkerReleaseResult> {
  const ws = store.getWorkspace(workspaceId);
  const db = getBus();
  const held = ws?.conge;
  // a launcher's release over the host's pending one is its own: the host may take its Congé back, never the launcher's
  const takeover = held?.by === 'host' && held.outcome === 'pending' && by !== 'host';
  if (ws && held && !takeover && ((held.outcome === 'archived' && ws.archived) || held.outcome === 'pending')) {
    // a dispatch the sweep has not read yet already cancelled it: this is a new Congé, not a repeat
    if (!db || !dispatchedSince(db, ws)) return { ok: true, conge: held };
  }
  const why = workerReleaseRefusal(ws, lookup);
  if (why || !ws) return { ok: false, reason: why ?? 'unknown workspace' };
  if (!db) return { ok: false, reason: 'the fleet bus is unavailable — no Congé: a later dispatch could not be seen' };
  const conge: WorkerRelease = { by, at: Date.now(), outcome: 'pending' };
  const updated: Workspace = { ...ws, conge, congeBusSeq: maxSequence(db) };
  await store.upsertWorkspace(updated);
  platform.broadcast('workspace:update', updated);
  clog.info(`Congé given to ${ws.branch} (${ws.id}) by ${by}`);
  await applyWorkerRelease(ws.id).catch((e) => clog.warn(`Congé of ${ws.id} not carried out yet`, e));
  return { ok: true, conge: store.getWorkspace(ws.id)?.conge ?? conge };
}

/** `orchestra workspace release`: the LAUNCHER's Congé. An agent that calls is recorded as the releaser; a human's shell or window has no id, so the worker's launcher is. */
export function releaseByCaller(workspaceId: string, caller: string): Promise<WorkerReleaseResult> {
  const ws = store.getWorkspace(workspaceId);
  return giveWorkerRelease(workspaceId, caller || (ws && launcherOf(ws, lookup)?.id) || 'host');
}

/** The `/call` override of `releaseWorkspace` (the plain handler gets no caller). */
export async function workerReleaseCallOverride(ctx: { callerWs: string; method: string; target: string | null }): Promise<{ ok: true; result: unknown } | { ok: false; error: string } | null> {
  if (ctx.method !== 'releaseWorkspace' || !ctx.target) return null;
  const r = await releaseByCaller(ctx.target, ctx.callerWs);
  return r.ok ? { ok: true, result: r.conge } : { ok: false, error: r.reason };
}

/** A dispatch sent after the Congé: cancel it; an archived worker comes back ALONE and the Réveil delivers. */
async function cancelByDispatch(ws: Workspace): Promise<void> {
  if (ws.conge?.outcome === 'archived' && ws.archived) {
    if (pauseRefusal(ws, 'auto') !== null) return; // a Pause freezes it: after the Reprise
    clog.info(`dispatch to the released ${ws.branch} (${ws.id}): unarchiving it`);
    await unarchiveWorkspace(ws.id, { alone: true });
    await sweepBusWakeNow();
    return;
  }
  await setOutcome(ws.id, 'cancelled');
}

async function keeperInTurn(id: string): Promise<boolean> {
  const p = await probeKeeper(id);
  return !!p?.running && p.everStarted !== false && !!p.turnInFlight;
}

/** What holds the Congé, or null. */
async function holdOf(id: string): Promise<string | null> {
  const ws = store.getWorkspace(id);
  if (!ws) return 'gone';
  // the archive covers the subtree: each member is judged, descendants included
  for (const w of [ws, ...liveDescendants(id, store.workspaces)]) {
    if (pauseRefusal(w, 'auto') !== null) return 'run paused';
    if (inTurn(w)) return `${w.id} is in a turn`;
    if (w.noAgent && noAgentRunner().running(w.id)) return `${w.id}'s command is running`;
    if (await keeperInTurn(w.id)) return `${w.id} is in a turn (keeper)`;
    // the Veille never stops a member over a live background task: neither does a Congé
    if (sdkHasBackgroundTasks(w.id)) return `${w.id} has a background task running`;
  }
  return null;
}

/** Still nothing new since the checks? Synchronous: asked right before anything irreversible. */
function stillFree(id: string): boolean {
  const ws = store.getWorkspace(id);
  const db = getBus();
  if (!ws || !db || ws.archived || ws.conge?.outcome !== 'pending' || dispatchedSince(db, ws) || lapsed(ws)) return false;
  return [ws, ...liveDescendants(id, store.workspaces)].every((w) => !inTurn(w) && pauseRefusal(w, 'auto') === null);
}

/** The Veille's Reliquat rule, verbatim (`judgeHibernation`): counted, waited for the Reliquat delay, then stopped and told. True = none left to wait for.
 *  `root` = the worker the Congé names; `id` = it, or a descendant the archive covers. */
async function leftoversSettled(root: string, id: string): Promise<boolean> {
  const ws = store.getWorkspace(id);
  if (!ws) return false;
  const now = Date.now();
  const verdict = await judgeHibernation(
    // only the Reliquat part of the Veille applies here: what holds a Congé is judged by holdOf
    { ...ws, status: 'idle', autoUnread: false, loopingSince: undefined, sdkPendingPrompts: undefined },
    {
      now,
      lastActivityAt: Math.min(idleClockOf(ws), now - 1),
      isActive: false,
      hasLiveSdk: true,
      hasLiveBackgroundTask: false,
      thresholdMs: 1,
      monotonicIdleMs: Math.max(1, monotonicIdleOf(id)),
      admissionHeld: hibernationAdmissionHeld(),
      leftoverDelayMs: store.getMemoryGuardSettings().reliquatWaitMin * 60_000,
    },
    {
      port: hibernationLeftoverPort(),
      strip: stripControl,
      stillWanted: () => stillFree(root),
      info: (m) => clog.info(m),
      warn: (m, e) => clog.warn(m, e),
    },
  );
  return verdict.hibernate;
}

async function step(id: string): Promise<void> {
  const db = getBus();
  const ws = store.getWorkspace(id);
  const conge = ws?.conge;
  if (!db || !ws || !conge || conge.outcome === 'cancelled') return;
  if (dispatchedSince(db, ws)) return cancelByDispatch(ws);
  // outcome `archived` on a live record, or `pending` on an archived one: another hand moved it
  if (conge.outcome === 'archived' ? !ws.archived : ws.archived) return setOutcome(id, 'cancelled');
  if (conge.outcome !== 'pending') return;
  if (lapsed(ws)) return setOutcome(id, 'cancelled', { congeWithdrawnAt: conge.at });
  const hold = await holdOf(id);
  if (hold) return void clog.debug(`Congé of ${id} waits: ${hold}`);
  let settled = true;
  // a sandbox member has no local process: nothing to wait for (and the Veille never judges it)
  for (const w of [ws, ...liveDescendants(id, store.workspaces)]) if (!w.host && !(await leftoversSettled(id, w.id))) settled = false;
  if (!settled || !stillFree(id)) return;
  // archiveWorkspace leaves an unscoped member's session alone (api-handlers stops it first): do the same for the whole subtree
  for (const w of [ws, ...liveDescendants(id, store.workspaces)]) {
    await sdkStopIfLive(w.id).catch((e) => clog.warn(`session stop failed for ${w.id}`, e));
  }
  if (!stillFree(id)) return; // the stops take seconds: a dispatch, a turn or a Pause may have arrived
  await archiveWorkspace(id, { byWorkerRelease: { busSeq: () => maxSequence(db) } });
  clog.info(`${ws.branch} (${id}) archived on the Congé of ${conge.by}`);
}

/** One pass at a time per worker; a second caller waits for the pass in flight (so a release answers with what that pass did). */
function applyWorkerRelease(id: string): Promise<void> {
  let pass = applying.get(id);
  if (!pass) applying.set(id, (pass = step(id).finally(() => applying.delete(id))));
  return pass;
}

/** One pass over every Congé in force. */
export async function sweepWorkerReleases(): Promise<void> {
  const db = getBus();
  if (!db) return;
  const inForce = store.workspaces.filter((w) => w.conge && w.conge.outcome !== 'cancelled');
  if (!inForce.length) return;
  // ONE scan: an applied Congé is only looked at again when a dispatch landed above its mark (there can be hundreds).
  const last = new Map(
    (db.prepare(`SELECT recipient, MAX(sequence) AS s FROM messages WHERE kind = 'dispatch' AND recipient IS NOT NULL GROUP BY recipient`).all() as Array<{ recipient: string; s: number }>).map((r) => [r.recipient, r.s]),
  );
  for (const w of inForce) {
    if (w.conge?.outcome === 'archived' && w.archived && !((last.get(w.id) ?? 0) > (w.congeBusSeq ?? 0))) continue;
    await applyWorkerRelease(w.id).catch((e) => clog.warn(`Congé of ${w.id} failed this pass`, e));
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Host start: a Congé left pending by an earlier host is carried out on the first pass. */
export function startWorkerReleaseSweeper(): void {
  if (timer) return;
  const ms = Number(process.env.ORCHESTRA_CONGE_SWEEP_MS) || DEFAULT_SWEEP_MS;
  timer = setInterval(() => void sweepWorkerReleases().catch((e) => clog.warn('sweep failed', e)), ms);
  timer.unref?.();
}

export function stopWorkerReleaseSweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
