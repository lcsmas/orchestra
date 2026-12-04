// #789 — a turn stopped by a TRANSIENT API error is retried by the host; a session still failing after the last retry is ERRORED and escalated;
// an account failing across sessions is ONE gateway incident. Pure policy — the effects live in src/main/turn-error-retry.ts.

/** The backoff before retry 1, 2, 3 (30 s, 2 min, 10 min). A 4th error is final. */
export const RETRY_BACKOFF_MS: readonly number[] = [30_000, 120_000, 600_000];
/** An errored session re-escalates to its coordinator this often while it lasts (the first one is at once). */
export const ERRORED_REESCALATE_MS = 30 * 60_000;
/** Errors of one account closer than this belong to the same incident. */
export const INCIDENT_GAP_MS = 30 * 60_000;
/** An incident needs this many DISTINCT sessions (one session failing is its own errored row, not a gateway). */
export const INCIDENT_MIN_SESSIONS = 2;

/** Transient = worth the same input again: a 5xx, 408, 529, a malformed/empty 200, a network failure. Never a 429 (the usage-limit path),
 *  a 4xx (the request itself is refused) or an interrupt. Read from the HTTP status first; the prose only decides when the status is absent or 200. */
export function isTransientTurnError(e: { apiErrorStatus: number | null | undefined; message: string }): boolean {
  const s = e.apiErrorStatus;
  if (typeof s === 'number' && s !== 200 && s !== 0) return s >= 500 || s === 408;
  return /empty or malformed response|API Error: (?:Connection error|Request timed out|Unable to connect)|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)\b|fetch failed|socket hang up|network error|StreamNoEventsError|overloaded_error|Internal server error/i.test(e.message);
}

export type RetryDecision =
  | { kind: 'retry'; attempt: number; delayMs: number }
  | { kind: 'exhausted'; attempts: number };

/** `retriesDone` = retries already sent for this failure run (0 on the first error). */
export function decideTurnRetry(retriesDone: number): RetryDecision {
  if (retriesDone < RETRY_BACKOFF_MS.length) return { kind: 'retry', attempt: retriesDone + 1, delayMs: RETRY_BACKOFF_MS[retriesDone] };
  return { kind: 'exhausted', attempts: retriesDone };
}

/** Escalate an errored session now? `last` = when the previous escalation of THIS errored run was written (null = none yet). */
export function decideErroredEscalation(last: number | null, now: number): boolean {
  return last === null || now - last >= ERRORED_REESCALATE_MS;
}

const hhmm = (t: number): string => new Date(t).toISOString().slice(11, 19) + 'Z';
const mins = (ms: number): number => Math.max(0, Math.floor(ms / 60_000));

/** The escalation body: names the error and the time. */
export function erroredEscalationBody(reader: string, message: string, since: number, now: number): string {
  const one = message.replace(/\s+/g, ' ').slice(0, 240);
  return `Member ${reader} is ERRORED since ${hhmm(since)} (${mins(now - since)}m): its turn failed on an API error and ${RETRY_BACKOFF_MS.length} retries did not recover it — "${one}". It makes no turn until it is restarted or told something.`;
}

export interface IncidentState {
  account: string;
  sessions: string[];
  count: number;
  firstAt: number;
  lastAt: number;
  reported: boolean;
}

/** Fold one transient error into its account's incident. `report` is true exactly once per incident, when it first spans INCIDENT_MIN_SESSIONS sessions. */
export function foldIncident(prev: IncidentState | undefined, e: { account: string; wsId: string; at: number }): { next: IncidentState; report: boolean } {
  const cont = prev && e.at - prev.lastAt <= INCIDENT_GAP_MS ? prev : undefined;
  const next: IncidentState = cont
    ? { ...cont, sessions: cont.sessions.includes(e.wsId) ? cont.sessions : [...cont.sessions, e.wsId], count: cont.count + 1, lastAt: e.at }
    : { account: e.account, sessions: [e.wsId], count: 1, firstAt: e.at, lastAt: e.at, reported: false };
  const report = !next.reported && next.sessions.length >= INCIDENT_MIN_SESSIONS;
  return { next: report ? { ...next, reported: true } : next, report };
}

export function incidentBody(i: IncidentState): string {
  return `Gateway incident on account ${i.account}: ${i.count} transient API errors across ${i.sessions.length} sessions, first ${hhmm(i.firstAt)}, last ${hhmm(i.lastAt)}.`;
}
