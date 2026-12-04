// #789 — the real collaborators of src/shared/turn-error-host.ts: the bus escalation row to the coordinator, the typed journal `<ORCHESTRA_HOME>/turn-errors.jsonl`
// (`turn-retry` / `turn-errored` / `errored-escalation` / `recovered` / `gateway-incident`), the 60 s re-escalation sweep. index.ts supplies the store-backed ones, agent-sdk the resend.

import fs from 'node:fs';
import path from 'node:path';
import { getBus, send } from './bus.ts';
import { log } from './logger.ts';
import { orchestraHome } from './platform/index.ts';
import { createTurnErrorHost, type TurnErrorDeps } from '../shared/turn-error-host.ts';

export interface TurnErrorWiring {
  resend: TurnErrorDeps['resend'];
  /** Who hears about `wsId` (its live coordinator) and in which bus run; null = nobody. */
  coordinatorOf: (wsId: string) => { id: string; runId: string } | null;
  accountOf: TurnErrorDeps['accountOf'];
  notify: TurnErrorDeps['notify'];
}
const wiring: TurnErrorWiring = { resend: async () => { throw new Error('turn-error-retry: no resender wired'); }, coordinatorOf: () => null, accountOf: () => 'default', notify: () => {} };
/** Wire the store/platform-backed collaborators (index.ts) and the resend (agent-sdk). Partial: unspecified ones keep their value. */
export function configureTurnErrorRetry(w: Partial<TurnErrorWiring>): void { Object.assign(wiring, w); }

const host = createTurnErrorHost({
  now: () => Date.now(),
  setTimer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  resend: (id, text) => wiring.resend(id, text),
  accountOf: (id) => wiring.accountOf(id),
  notify: (title, body) => { log.warn(`turn-error-retry: ${title}: ${body}`); wiring.notify(title, body); },
  escalate: (wsId, body) => {
    const co = wiring.coordinatorOf(wsId);
    const db = getBus();
    if (!co || !db) return null;
    try { send(db, { runId: co.runId, sender: wsId, recipient: co.id, kind: 'escalation', body }); } catch (e) { log.warn(`turn-error-retry: escalation write failed for ${wsId}`, e); return null; }
    return co.id;
  },
  journal: (e) => {
    try { fs.appendFileSync(path.join(orchestraHome(), 'turn-errors.jsonl'), JSON.stringify(e) + '\n'); } catch (err) { log.warn('turn-error-retry: journal write failed', err); }
  },
});

export const noteTurnError = host.noteTurnError;
export const noteTurnOk = host.noteTurnOk;
export const noteExternalSend = host.noteExternalSend;
export const sweepErroredSessions = host.sweepErroredSessions;
export const erroredInfoOf = host.erroredInfoOf;
export const erroredSinceOf = (wsId: string): number | undefined => host.erroredInfoOf(wsId)?.since;
export const turnErrorCounters = host.counters;

let sweepTimer: ReturnType<typeof setInterval> | null = null;
/** Start the 60 s re-escalation sweep (idempotent, unref'd). */
export function startTurnErrorRetry(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => sweepErroredSessions(), 60_000);
  sweepTimer.unref();
}
