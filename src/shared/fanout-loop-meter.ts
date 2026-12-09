// #823 — what a pass costs on the wire: wraps the exec seam (`Exec`, argv, never a shell) and counts + times every `gh` and `git` process. Durations are SUMMED over concurrent calls (a prefetch of 7 PRs reads 7 × its latency), the pass's own wall time is on the same line.
import type { Exec } from './fanout-loop-live-git.ts';
import type { CallMeter, CallStats } from './fanout-loop-pass.ts';

export function meterExec(exec: Exec): { exec: Exec; meter: CallMeter } {
  let stats: CallStats = { gh: { n: 0, ms: 0 }, git: { n: 0, ms: 0 } };
  const wrapped: Exec = async (cmd, args, opts) => {
    const t0 = Date.now();
    try { return await exec(cmd, args, opts); } finally {
      const k = cmd === 'gh' ? stats.gh : cmd === 'git' ? stats.git : null;
      if (k) { k.n++; k.ms += Date.now() - t0; }
    }
  };
  return { exec: wrapped, meter: { reset() { stats = { gh: { n: 0, ms: 0 }, git: { n: 0, ms: 0 } }; }, snapshot() { return { gh: { ...stats.gh }, git: { ...stats.git } }; } } };
}
