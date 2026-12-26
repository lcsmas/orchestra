// #351 — the delay before the host gives a forgotten Congé, a live setting (read at every pass, 0 = off).
import { store } from './store.ts';
import { workerReleaseDelayError, normalizeWorkerReleaseDelayHours } from '../shared/worker-release-auto.ts';

export type SetWorkerReleaseDelayResult = { ok: true; hours: number } | { ok: false; error: string };

export function getWorkerReleaseDelayHours(): number {
  return normalizeWorkerReleaseDelayHours(store.getWorkerReleaseDelayHours());
}

/** Validate then persist; an invalid value writes nothing. */
export async function setCongeDelayHours(next: unknown): Promise<SetWorkerReleaseDelayResult> {
  const error = workerReleaseDelayError(next);
  if (error) return { ok: false, error };
  await store.setCongeDelayHours(next as number);
  return { ok: true, hours: getWorkerReleaseDelayHours() };
}
