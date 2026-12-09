// #823 — the loop's pass clock and its nap. (1) every pass says what it cost and which step cost most: `pass N took Xs (slowest: <step> Ys)`; (2) the sleep between two passes ends EARLY when something new reached the run
// (a message for the coordinator, a journal record of a member): the next pass starts within seconds, the `pollMs` sleep stays the fallback. Pure over `sleep` / `signal` / a clock, so a test drives both with a fake clock and a fake bus.

/** What the loop asks of the world to know that something NEW arrived. `mark()` is called at the START of each pass (what is already there at that point is the pass's to read); `changed()` answers while the loop naps: null = nothing new since the mark, else a TOKEN that CHANGES whenever more arrives (the burst settle compares two tokens). */
export interface LoopSignal {
  mark(): Promise<void>;
  changed(): Promise<string | null>;
  /** epoch ms at which the OLDEST thing that arrived after the mark landed (a bus message's `created_at`, a member record's `ts`); null = unknown. Read right after `changed()` answered: the audit's mail → pass delay. */
  since?(): number | null;
}

/** The nap's constants: it looks every `checkMs`, lets a burst land for at most `burstMs` after the first sign (one pass reads the whole lot), and never sleeps past `pollMs`. */
export const NAP_CHECK_MS = 1_000;
export const NAP_BURST_MS = 3_000;

export type NapEnd = { by: 'poll' } | { by: 'signal'; afterMs: number; token: string } | { by: 'broken'; error: string };

/**
 * Sleep up to `pollMs`, in `checkMs` slices, ending at the first sign of something new once a burst has settled. No signal = ONE `sleep(pollMs)`, exactly the old cadence. A signal that throws never ends the loop: the rest of the nap is the plain sleep.
 * Time is counted in the slices ASKED for (never read off the clock): a fake clock that does not move cannot make this spin.
 */
export async function nap(i: { sleep(ms: number): Promise<void>; signal?: LoopSignal; pollMs: number; checkMs?: number; burstMs?: number }): Promise<NapEnd> {
  if (!i.signal) { await i.sleep(i.pollMs); return { by: 'poll' }; }
  const check = Math.max(1, i.checkMs ?? NAP_CHECK_MS), burst = i.burstMs ?? NAP_BURST_MS;
  let slept = 0;
  const peek = async (): Promise<string | null | Error> => { try { return await i.signal!.changed(); } catch (e) { return e instanceof Error ? e : new Error(String(e)); } };
  while (slept < i.pollMs) {
    const slice = Math.min(check, i.pollMs - slept);
    await i.sleep(slice); slept += slice;
    let t = await peek();
    if (t instanceof Error) { if (slept < i.pollMs) await i.sleep(i.pollMs - slept); return { by: 'broken', error: t.message }; }
    if (t === null) continue;
    const first = slept; // a burst: wait while more keeps arriving, up to `burstMs`, then ONE pass reads it all
    for (let waited = 0; waited < burst && slept < i.pollMs; ) {
      const s2 = Math.min(check, burst - waited, i.pollMs - slept);
      await i.sleep(s2); slept += s2; waited += s2;
      const t2 = await peek();
      if (t2 instanceof Error) break;
      if (t2 === t) break; // nothing more since the last look: the burst is over
      t = t2 ?? t;
    }
    return { by: 'signal', afterMs: first, token: t };
  }
  return { by: 'poll' };
}

/** What a pass cost on the wire: `gh` and `git` processes, counted and timed (summed over concurrent calls) by the exec seam (`fanout-loop-meter.ts`). */
export interface CallStats { gh: { n: number; ms: number }; git: { n: number; ms: number } }
/** The meter the loop reads: `reset()` at the start of a pass, `snapshot()` at its end. */
export interface CallMeter { reset(): void; snapshot(): CallStats }

/** One pass's clock: `step(name, ms)` per step, `line(n)` = the line the log carries. Durations come from the loop's own `now()` (a fake clock gives exact numbers). */
export class PassTimer {
  readonly steps: Array<{ step: string; ms: number }> = [];
  readonly startMs: number;
  constructor(startMs: number) { this.startMs = startMs; } // no parameter property: the test runner strips types only
  step(step: string, ms: number): void { this.steps.push({ step, ms }); }
  slowest(): { step: string; ms: number } | null { return this.steps.reduce<{ step: string; ms: number } | null>((a, s) => (!a || s.ms > a.ms ? s : a), null); }
  /** #823: `pass N took Xs — gh K calls Ys, git K calls Ys, slowest: <step> Ys` (no meter wired = `gh/git not metered`) */
  line(pass: number, endMs: number, calls?: CallStats | null): string {
    const s = this.slowest();
    const c = calls ? `gh ${calls.gh.n} call${calls.gh.n === 1 ? '' : 's'} ${secs(calls.gh.ms)}, git ${calls.git.n} call${calls.git.n === 1 ? '' : 's'} ${secs(calls.git.ms)}` : 'gh/git not metered';
    return `pass ${pass} took ${secs(endMs - this.startMs)} — ${c}, slowest: ${s ? `${s.step} ${secs(s.ms)}` : 'none'}`;
  }
}
const secs = (ms: number): string => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
