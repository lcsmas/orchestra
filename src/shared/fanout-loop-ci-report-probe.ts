// #929 — at run start (switch `criteriaTests`) the loop reads the target branch's latest CI runs ONCE: no JUnit artifact on any of them = the CI publishes nothing the loop can read, so no criterion can be proven by CI —
// one journal event + one warning line say so, and the run still starts (the reviewers then prove the criteria by local runs). The same line heads the closing report when a criterion read `no-report` (fanout-report.ts).
import type { LoopCtx } from './fanout-loop.ts';
import { withLoop } from './fanout-loop-side.ts';
import { criteriaTestsOn } from './fanout-state.ts';
import { NO_REPORT_LINE } from './junit.ts';

export async function stepCiReportProbe(ctx: LoopCtx): Promise<void> {
  const { deps } = ctx;
  if (!criteriaTestsOn(ctx.st()) || !deps.forge.targetCiReport || ctx.st().loop.ciProbe) return;
  const target = deps.options.target;
  let reports: number | null = null;
  try { reports = (await deps.forge.targetCiReport(target))?.reports ?? null; } catch (e) { ctx.note(`CI report probe: the latest CI runs of ${target} cannot be read (${(e instanceof Error ? e.message : String(e)).slice(0, 120)}) — the run starts, criteria are read per head`, { kind: 'criteria-ci', reason: 'probe-unreadable', branch: target }); }
  ctx.update((x) => withLoop(x, { ...x.loop, ciProbe: { at: deps.now(), reports } })); // once per run, whatever it read (a relaunch does not say it again)
  if (reports === 0) ctx.note(`WARNING: ${NO_REPORT_LINE} (no JUnit artifact on the latest CI runs of ${target})`, { kind: 'criteria-ci', reason: 'no-report-at-start', branch: target });
}
