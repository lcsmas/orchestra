// #789 — the effectful half of src/shared/turn-error-retry.ts, behind injected collaborators (clock, timers, the resend, the escalation write, the journal) so the dummy
// session and the mutant rig drive the SAME code the app runs. src/main/turn-error-retry.ts instantiates it with the real ones.
import {
  decideErroredEscalation, decideTurnRetry, erroredEscalationBody, foldIncident, incidentBody, isTransientTurnError, type IncidentState,
} from './turn-error-retry.ts';

export type TurnErrorEvent = { type: 'turn-retry' | 'turn-errored' | 'errored-escalation' | 'recovered' | 'gateway-incident' | 'retry-failed'; at: number; ws?: string; [k: string]: unknown };

export interface TurnErrorDeps {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (h: unknown) => void;
  /** Send the same input again as an automatic turn (agent-sdk's sdkSend). Rejects when the session cannot take it (Pause, closed). */
  resend: (wsId: string, text: string) => Promise<unknown>;
  /** Write ONE `escalation` row about `wsId` to its coordinator; returns the coordinator's id, or null when nobody could be told (no coordinator / no bus). */
  escalate: (wsId: string, body: string) => string | null;
  accountOf: (wsId: string) => string;
  /** One toast for the human (the gateway incident). */
  notify: (title: string, body: string) => void;
  journal: (e: TurnErrorEvent) => void;
}

interface Failure {
  input: string; retries: number; timer: unknown | null; message: string; status: number | null; erroredSince: number | null; lastEscalationAt: number | null;
}

export function createTurnErrorHost(deps: TurnErrorDeps) {
  const failures = new Map<string, Failure>();
  const incidents = new Map<string, IncidentState>();
  const retrySending = new Set<string>();
  const counters = { retries: 0, errored: 0, escalations: 0, recovered: 0, incidents: 0 };

  function escalateOne(wsId: string, f: Failure, now: number): void {
    const to = deps.escalate(wsId, erroredEscalationBody(wsId, f.message, f.erroredSince ?? now, now));
    if (to === null) return; // nobody to tell / no bus: lastEscalationAt stays, the next sweep tries again
    f.lastEscalationAt = now;
    counters.escalations++;
    deps.journal({ type: 'errored-escalation', ws: wsId, at: now, to, since: f.erroredSince });
  }

  function onRetryTimer(wsId: string): void {
    const f = failures.get(wsId);
    if (!f) return;
    f.timer = null;
    retrySending.add(wsId);
    let p: Promise<unknown>;
    try { p = deps.resend(wsId, f.input); } catch (e) { p = Promise.reject(e); }
    void p
      .catch((e) => {
        // The session could not take it (Pause, closed): a retry that never started is a retry spent, so the ladder keeps moving.
        deps.journal({ type: 'retry-failed', ws: wsId, at: deps.now(), error: String(e instanceof Error ? e.message : e).slice(0, 200) });
        noteTurnError(wsId, { message: f.message, apiErrorStatus: f.status, input: f.input });
      })
      .finally(() => retrySending.delete(wsId));
  }

  /** A turn ended on an error (`result is_error`). Transient → one ladder step; anything else ends the story of this failure run. */
  function noteTurnError(wsId: string, e: { message: string; apiErrorStatus: number | null; input: string | null }): void {
    const now = deps.now();
    const prior = failures.get(wsId);
    if (!isTransientTurnError(e)) {
      if (prior?.timer) deps.clearTimer(prior.timer);
      failures.delete(wsId);
      return;
    }
    const input = prior?.input || e.input || '';
    const f: Failure = prior ?? { input, retries: 0, timer: null, message: e.message, status: e.apiErrorStatus, erroredSince: null, lastEscalationAt: null };
    f.message = e.message; f.status = e.apiErrorStatus; f.input = input;
    failures.set(wsId, f);
    // Rule 4: every transient error feeds its account's incident; ONE report per incident.
    const account = deps.accountOf(wsId);
    const folded = foldIncident(incidents.get(account), { account, wsId, at: now });
    incidents.set(account, folded.next);
    if (folded.report) {
      counters.incidents++;
      deps.journal({ type: 'gateway-incident', at: now, account, count: folded.next.count, sessions: folded.next.sessions, firstAt: folded.next.firstAt, lastAt: folded.next.lastAt });
      deps.notify('Gateway incident', incidentBody(folded.next));
    }
    if (f.erroredSince !== null) return; // already errored: only a fresh turn (external send / recovery) moves it
    const d = decideTurnRetry(f.retries);
    if (d.kind === 'retry' && input) {
      f.retries = d.attempt;
      counters.retries++;
      deps.journal({ type: 'turn-retry', ws: wsId, at: now, attempt: d.attempt, delayMs: d.delayMs, status: e.apiErrorStatus, message: e.message.slice(0, 200) });
      if (f.timer) deps.clearTimer(f.timer);
      f.timer = deps.setTimer(() => onRetryTimer(wsId), d.delayMs);
      return;
    }
    // The last retry failed (or there is no input to send again): ERRORED, and the coordinator hears at once.
    f.erroredSince = now;
    counters.errored++;
    deps.journal({ type: 'turn-errored', ws: wsId, at: now, retries: f.retries, status: e.apiErrorStatus, message: e.message.slice(0, 200) });
    escalateOne(wsId, f, now);
  }

  /** A turn ended cleanly: the failure run is over. */
  function noteTurnOk(wsId: string): void {
    const f = failures.get(wsId);
    if (!f) return;
    if (f.timer) deps.clearTimer(f.timer);
    failures.delete(wsId);
    counters.recovered++;
    deps.journal({ type: 'recovered', ws: wsId, at: deps.now(), retries: f.retries, wasErrored: f.erroredSince !== null });
  }

  /** Someone other than the retry ladder sent this session a turn (the human, a wake, a peer): it supersedes the pending retry and clears ERRORED — the session
   *  is being driven again; if it errors again the ladder starts over. The ladder's own re-send is told apart by its flag (sdkSend calls this synchronously). */
  function noteExternalSend(wsId: string): void {
    if (retrySending.has(wsId)) return;
    const f = failures.get(wsId);
    if (!f) return;
    if (f.timer) deps.clearTimer(f.timer);
    failures.delete(wsId);
  }

  /** The level-triggered re-escalation: an errored session whose last escalation is 30 min old (or never written) is escalated again. */
  function sweepErroredSessions(): void {
    const now = deps.now();
    for (const [wsId, f] of failures) if (f.erroredSince !== null && decideErroredEscalation(f.lastEscalationAt, now)) escalateOne(wsId, f, now);
  }

  return {
    noteTurnError, noteTurnOk, noteExternalSend, sweepErroredSessions,
    erroredInfoOf: (wsId: string): { since: number; message: string } | undefined => { const f = failures.get(wsId); return f?.erroredSince != null ? { since: f.erroredSince, message: f.message } : undefined; },
    counters: () => ({ ...counters }),
    dispose: () => { for (const f of failures.values()) if (f.timer) deps.clearTimer(f.timer); failures.clear(); incidents.clear(); retrySending.clear(); },
  };
}
