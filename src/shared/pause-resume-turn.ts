// #756 rule 1 + rule 4 — after a host Reprise, every member whose turn the Pause INTERRUPTED gets ONE resume turn (the gate opening starts nothing: an idle session reads no mail), and the host records each
// Pause it lifted (motive, length, members, interrupted) in the loop's journal — a Pause shorter than a loop pass is never seen by the loop itself. Pure (node --test); the host halves are src/main/pause-resume.ts
// (`releaseMembers` / `sweepResume` / the ended-sink) and src/main/pause-journal.ts (the journal writer).
import { interruptKind } from './resume-brief.ts';
import { PAUSE_HUMAN_BY } from './pause-lifecycle.ts';
import type { EventInput } from './fanout-loop-events.ts';

/** Did a Pause epoch abort this member's turn? The current Bilan's interrupt, or one of an EARLIER epoch it was never released from (the re-Pause found it already idle). */
export const turnWasInterrupted = (interrupts: ReadonlyArray<string | null | undefined>): boolean => interrupts.some((i) => interruptKind(i) === 'aborted');

/** The turn's text: what happened, the instruction, then the member's own Consigne de reprise (its last order stands). */
export function renderResumeTurn(resumeBrief: string): string {
  return [
    'REPRISE — the Pause that interrupted your turn is over and you are released. Resume your task where the interrupt cut it (your last order stands); do not wait for another message.',
    'Your Consigne de reprise (the same text is in your inbox):',
    '---',
    resumeBrief,
  ].join('\n');
}

/** The Pause's motive for the journal, from `runs.paused_by`: `host:memory` → memory, `host:usage_limit` → usage_limit, the human, or a coordinator's own `run pause`. */
export function pauseMotive(by: string | null | undefined): string {
  if (!by) return 'unknown';
  if (by === PAUSE_HUMAN_BY) return 'human';
  return by.startsWith('host:') ? by.slice('host:'.length) || 'host' : 'coordinator';
}

/** One lifted Pause, as the host read it when the roster was fully released. */
export interface PauseEnded { runId: string; pausedAt: number; endedAt: number; by: string | null; mode: string | null; members: number; interrupted: number }

/** The `pause-record` event (host-written, once per lifted Pause). Ids, counts and a duration only. */
export function pauseRecordEvent(p: PauseEnded): EventInput {
  return { kind: 'pause-record', reason: 'host-pause-lifted', by: 'host', motive: pauseMotive(p.by), mode: p.mode ?? 'hard', since: new Date(p.pausedAt).toISOString(), durationMs: Math.max(0, p.endedAt - p.pausedAt), members: p.members, interrupted: p.interrupted };
}
/** The `resume-turn` event (host-written, once per interrupted member): what the host did with the turn it owes. */
export const resumeTurnEvent = (ws: string, outcome: 'sent' | 'held' | 'failed'): EventInput => ({ kind: 'resume-turn', actor: ws, reason: 'interrupted-by-pause', outcome });
