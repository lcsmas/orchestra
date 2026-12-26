// #351 — the host covers a launcher that forgets the Congé: the reminder line, the delay setting, and the automatic Congé's decision. Pure; the sweep is main/worker-release-auto.ts.
import type { Workspace } from './types.ts';
import { workerReleaseRefusal } from './worker-release.ts';

export const DEFAULT_WORKER_RELEASE_DELAY_HOURS = 24;
export const MAX_WORKER_RELEASE_DELAY_HOURS = 8760;

export function workerReleaseDelayError(v: unknown): string | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_WORKER_RELEASE_DELAY_HOURS
    ? null
    : `the Congé delay is a number of hours from 0 (off) to ${MAX_WORKER_RELEASE_DELAY_HOURS}`;
}

/** Absent / malformed ⇒ 24. 0 = off. */
export function normalizeWorkerReleaseDelayHours(v: unknown): number {
  return workerReleaseDelayError(v) === null ? (v as number) : DEFAULT_WORKER_RELEASE_DELAY_HOURS;
}

/** The line a launcher reads under its worker's `worker_done` (null = none). Rendered by `bus check`, so it starts no turn. */
export function workerReleaseReminder(i: {
  reader: string;
  kind: string;
  sender: string;
  lookup: (id: string) => Workspace | undefined;
}): string | null {
  if (i.kind !== 'worker_done') return null;
  const ws = i.lookup(i.sender);
  if (!ws || ws.parentId !== i.reader || ws.archived || ws.conge?.outcome === 'pending') return null;
  if (workerReleaseRefusal(ws, i.lookup) !== null) return null;
  return `Finished worker: release it (\`orchestra workspace release ${ws.id}\`) or give it more work (\`orchestra bus send --type dispatch --to ${ws.id} "<task>"\`).`;
}

/** A Congé already answers this `worker_done`: pending, or given since (one automatic Congé per report — a human's unarchive is not undone).
 *  One the host took back (`withdrawnAt` = its `at`) answers nothing. */
export function workerReleaseAnswers(conge: Workspace['conge'], doneAt: number, withdrawnAt?: number): boolean {
  return !!conge && conge.at !== withdrawnAt && (conge.outcome === 'pending' || conge.at >= doneAt);
}

export interface WorkerReleaseAutoFacts {
  /** workerReleaseRefusal's answer: non-null = not covered. */
  refusal: string | null;
  /** When its last `worker_done` was sent, by the liveness roster's finished rule; null = not finished. */
  doneAt: number | null;
  /** The last turn START of the worker (whoever started it), null = none known. */
  lastTurnAt: number | null;
  /** A turn is running or queued. */
  active: boolean;
  /** An open question or gate. */
  waiting: boolean;
  unfinishedDescendant: boolean;
  paused: boolean;
  conge: Workspace['conge'];
  congeWithdrawnAt?: number;
}

export type WorkerReleaseHold = 'off' | 'not-covered' | 'not-finished' | 'given' | 'too-soon' | 'turn' | 'question' | 'descendant' | 'pause';

/** null = the host gives the Congé now. A later turn restarts the delay. */
export function autoWorkerReleaseHold(f: WorkerReleaseAutoFacts, delayHours: number, now: number): WorkerReleaseHold | null {
  if (delayHours <= 0) return 'off';
  if (f.refusal !== null) return 'not-covered';
  if (f.doneAt === null) return 'not-finished';
  if (workerReleaseAnswers(f.conge, f.doneAt, f.congeWithdrawnAt)) return 'given';
  if (f.active) return 'turn';
  if (f.waiting) return 'question';
  if (f.unfinishedDescendant) return 'descendant';
  if (f.paused) return 'pause';
  if (now - Math.max(f.doneAt, f.lastTurnAt ?? 0) < delayHours * 3_600_000) return 'too-soon';
  return null;
}
