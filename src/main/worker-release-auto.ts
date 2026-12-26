// #351 — the automatic Congé: one sweep gives, through #350's giveWorkerRelease, the Congé a launcher forgot. Importable under node --test (store / clock / pause injected); wiring: worker-release-auto-host.ts.
import type { Workspace } from '../shared/types.ts';
import { workerReleaseRefusal, liveDescendants } from '../shared/worker-release.ts';
import { autoWorkerReleaseHold, workerReleaseAnswers, type WorkerReleaseAutoFacts } from '../shared/worker-release-auto.ts';
import type { BusDb } from './bus.ts';
import { openGatesForRecipientAllRuns } from './bus.ts';
import { readReleasedDone } from './bus-liveness.ts';

export interface WorkerReleaseRosterDeps {
  workspaces(): readonly Workspace[];
  getWorkspace(id: string): Workspace | undefined;
  runIdOf(ws: Workspace): string;
}

export interface WorkerReleaseAutoDeps extends WorkerReleaseRosterDeps {
  now(): number;
  delayHours(): number;
  db(): BusDb | null;
  turnStartAt(ws: Workspace): number | null;
  paused(ws: Workspace): boolean;
  /** #612: a no-agent workspace's detached command is alive. */
  commandAlive(ws: Workspace): boolean;
  /** #350's `giveWorkerRelease`. */
  giveWorkerRelease(workspaceId: string, by: 'host'): Promise<{ ok: true } | { ok: false; reason: string }>;
  log(msg: string): void;
}

/** The roster's finished rule, and no `dispatch` from ANY run since: a grandparent's is filed in its own run, and here « finished » archives. */
function doneOf(d: WorkerReleaseRosterDeps, db: BusDb, ws: Workspace): number | null {
  const done = readReleasedDone(db, { reader: ws.id, runId: d.runIdOf(ws) });
  if (!done) return null;
  return db.prepare("SELECT 1 FROM messages WHERE kind = 'dispatch' AND recipient = ? AND sequence > ? LIMIT 1").get(ws.id, done.sequence) ? null : done.at;
}

const activeTurn = (ws: Workspace): boolean => ws.status === 'running' || (ws.sdkPendingPrompts?.length ?? 0) > 0;

// A question or gate the worker opened, in ANY open run: it may since own a run (F2), and a reply is filed in the replier's (F3).
const OPEN_RUN = 'run_id NOT IN (SELECT id FROM runs WHERE closed_at IS NOT NULL)';
const ASKED = `SELECT 1 FROM messages q WHERE q.kind = 'question' AND q.sender = ? AND q.${OPEN_RUN}
  AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.sequence > q.sequence AND r.thread_id = CAST(q.sequence AS TEXT) AND r.sender = q.recipient AND r.recipient = q.sender) LIMIT 1`;
const OPENED = `SELECT 1 FROM decision_gates WHERE asked_by = ? AND resolved_at IS NULL AND ${OPEN_RUN} LIMIT 1`;

function waiting(db: BusDb, ws: Workspace): boolean {
  if (ws.status === 'waiting') return true;
  if (openGatesForRecipientAllRuns(db, ws.id).length > 0) return true;
  if (db.prepare(OPENED).get(ws.id)) return true;
  return !!db.prepare(ASKED).get(ws.id);
}

function unfinishedDescendant(d: WorkerReleaseAutoDeps, db: BusDb, ws: Workspace): boolean {
  return liveDescendants(ws.id, d.workspaces()).some(
    (c) => activeTurn(c) || (c.noAgent ? d.commandAlive(c) : waiting(db, c) || doneOf(d, db, c) === null),
  );
}

/** A pending HOST Congé that « off », a turn, a question or a descendant has overtaken: #350 only holds it, and would archive once its hold drops. */
export function hostWorkerReleaseLapsed(d: WorkerReleaseAutoDeps, db: BusDb, ws: Workspace): boolean {
  if (d.delayHours() <= 0) return true;
  if ((d.turnStartAt(ws) ?? 0) > (ws.conge?.at ?? 0)) return true;
  if (activeTurn(ws)) return true;
  if (waiting(db, ws)) return true;
  return unfinishedDescendant(d, db, ws);
}

function factsOf(d: WorkerReleaseAutoDeps, db: BusDb, ws: Workspace): WorkerReleaseAutoFacts {
  return {
    refusal: workerReleaseRefusal(ws, d.getWorkspace),
    doneAt: doneOf(d, db, ws),
    lastTurnAt: d.turnStartAt(ws),
    active: activeTurn(ws),
    waiting: waiting(db, ws),
    unfinishedDescendant: unfinishedDescendant(d, db, ws),
    paused: d.paused(ws),
    conge: ws.conge,
    congeWithdrawnAt: ws.congeWithdrawnAt,
  };
}

/** One pass. Returns the ids given a Congé. Facts are read one worker at a time, right before its Congé. */
export async function sweepAutoWorkerRelease(d: WorkerReleaseAutoDeps): Promise<string[]> {
  const delay = d.delayHours();
  const db = d.db();
  if (delay <= 0 || !db) return [];
  const given: string[] = [];
  for (const { id } of [...d.workspaces()]) {
    try {
      const ws = d.getWorkspace(id); // re-read: an earlier Congé of this pass may have archived it
      if (!ws || ws.archived || workerReleaseRefusal(ws, d.getWorkspace) !== null) continue;
      if (autoWorkerReleaseHold(factsOf(d, db, ws), delay, d.now()) !== null) continue;
      const r = await d.giveWorkerRelease(id, 'host');
      if (r.ok) {
        given.push(id);
        d.log(`conge: the host released ${id} (finished for ${delay} h, no Congé from its launcher)`);
      } else d.log(`conge: the automatic Congé of ${id} was refused: ${r.reason}`);
    } catch (e) {
      d.log(`conge: the automatic Congé of ${id} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return given;
}

/** `bus status`: the finished, covered workers that hold no Congé yet — host-wide, and those of `runId`. */
export function finishedAwaitingWorkerRelease(d: WorkerReleaseRosterDeps, db: BusDb, runId: string): { total: number; inRun: number } {
  let total = 0;
  let inRun = 0;
  for (const ws of d.workspaces()) {
    if (ws.archived || workerReleaseRefusal(ws, d.getWorkspace) !== null) continue;
    const doneAt = doneOf(d, db, ws);
    if (doneAt === null || workerReleaseAnswers(ws.conge, doneAt, ws.congeWithdrawnAt)) continue;
    total++;
    if (ws.parentId === runId) inRun++; // its launcher's run — a sub-coordinator owns another
  }
  return { total, inRun };
}
