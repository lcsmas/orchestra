// #429: the two delays of the Vague endormie as live settings. Read at every pass of the sweep (never cached), so a change applies without a restart; a write also asks the sweep for a pass at once.
import { store } from './store.ts';
import { normalizeWaveDelays, waveDelaysError, type WaveDelays } from '../shared/wave-human.ts';

export type SetWaveDelaysResult = { ok: true; delays: WaveDelays } | { ok: false; error: string };

let onChanged: () => void = () => {};
/** The host registers « run a sweep now » here (asleep-wave-host.ts). */
export function setWaveDelaysChangedHook(fn: () => void): void {
  onChanged = fn;
}

/** Defaults 10 / 15 min when absent or malformed; a throwing read answers the defaults. */
export function getWaveDelays(): WaveDelays {
  try {
    return normalizeWaveDelays(store.getWaveDelays());
  } catch {
    return normalizeWaveDelays(undefined);
  }
}

/** Validate, persist, and ask the sweep for a pass. An invalid value writes nothing. */
export async function setVagueDelays(next: unknown): Promise<SetWaveDelaysResult> {
  const error = waveDelaysError(next);
  if (error) return { ok: false, error };
  const { asleepMin, humanMin } = next as WaveDelays;
  await store.setVagueDelays({ asleepMin, humanMin });
  try {
    onChanged();
  } catch {
    /* the next 30 s pass reads the new values anyway */
  }
  return { ok: true, delays: getWaveDelays() };
}
