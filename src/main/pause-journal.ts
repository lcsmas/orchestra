// #756 rule 1 + 4 — the host's half of the Boucle's journal for a Pause: one `pause-record` per LIFTED Pause (motive, length, members, interrupted) and one `resume-turn` per member the Reprise restarted. Written only into the
// journal of a loop run (its `state.json` exists); best effort — the journal is evidence, never a gate on the Reprise. Electron-free (node --test).
import fs from 'node:fs';
import { journalFromVerb } from '../shared/fanout-loop-events.ts';
import { stateFile } from '../shared/fanout-state.ts';
import { pauseRecordEvent, resumeTurnEvent, type PauseEnded } from '../shared/pause-resume-turn.ts';

const isLoopRun = (home: string, run: string): boolean => { try { return fs.existsSync(stateFile(home, run)); } catch { return false; } };

export function journalPauseEnded(home: string, p: PauseEnded, now = new Date().toISOString()): void {
  if (isLoopRun(home, p.runId)) journalFromVerb(home, p.runId, 'host:reprise', pauseRecordEvent(p), now);
}
export function journalResumeTurn(home: string, run: string, ws: string, outcome: 'sent' | 'held' | 'failed', now = new Date().toISOString()): void {
  if (isLoopRun(home, run)) journalFromVerb(home, run, 'host:reprise', resumeTurnEvent(ws, outcome), now);
}
