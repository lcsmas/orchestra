import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTurnErrorHost, type TurnErrorEvent } from './turn-error-host.ts';
import { decideEscalation, STALE_AFTER_MS, type MemberLivenessState } from './bus-liveness.ts';
import { ERRORED_REESCALATE_MS, INCIDENT_GAP_MS, RETRY_BACKOFF_MS, isTransientTurnError } from './turn-error-retry.ts';

// #789 — the dummy session: a fake clock + timer queue + a session whose next turn outcomes are scripted. The host is the SHIPPED createTurnErrorHost.
const MALFORMED = 'API Error: API returned an empty or malformed response (HTTP 200) — check for a proxy or gateway intercepting the request. This was the non-streaming retry of streaming request, which failed with: no_events, StreamNoEventsError; 0 stream events received.';
const MIN = 60_000;

function world(opts: { account?: (id: string) => string; coordinator?: string | null } = {}) {
  let now = 1_700_000_000_000;
  const timers: { at: number; fn: () => void; dead: boolean }[] = [];
  const journal: TurnErrorEvent[] = [];
  const sent: { ws: string; text: string }[] = [];
  const rows: { ws: string; to: string; body: string }[] = [];
  const toasts: string[] = [];
  let resendRejects = false;
  const host = createTurnErrorHost({
    now: () => now,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn, dead: false }; timers.push(t); return t; },
    clearTimer: (h) => { (h as { dead: boolean }).dead = true; },
    resend: async (ws, text) => { sent.push({ ws, text }); if (resendRejects) throw new Error('run en pause'); },
    escalate: (ws, body) => { const to = opts.coordinator === undefined ? 'ops' : opts.coordinator; if (to === null) return null; rows.push({ ws, to, body }); return to; },
    accountOf: opts.account ?? (() => 'pool'),
    notify: (_t, body) => toasts.push(body),
    journal: (e) => journal.push(e),
  });
  /** Advance the fake clock, firing due timers in order (and letting a fired resend settle). */
  async function advance(ms: number): Promise<void> {
    const to = now + ms;
    for (;;) {
      const due = timers.filter((t) => !t.dead && t.at <= to).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.dead = true; now = due.at; due.fn();
      await new Promise((r) => setImmediate(r));
    }
    now = to;
  }
  const err = (ws: string, message = MALFORMED, apiErrorStatus: number | null = null, input: string | null = 'do the thing') => host.noteTurnError(ws, { message, apiErrorStatus, input });
  return { host, advance, err, journal, sent, rows, toasts, now: () => now, setResendRejects: (v: boolean) => { resendRejects = v; }, live: () => timers.filter((t) => !t.dead).length };
}
const kinds = (j: TurnErrorEvent[]) => j.map((e) => e.type);

// ── classification
test('R1 classification: malformed 200, 5xx, 529, 408 and a network failure are transient; 429, 4xx, an interrupt and unknown prose are not', () => {
  for (const [status, message] of [[null, MALFORMED], [200, MALFORMED], [500, 'x'], [503, 'x'], [529, 'overloaded'], [408, 'x'], [null, 'API Error: Connection error.'], [null, 'fetch failed ECONNRESET']] as const) {
    assert.equal(isTransientTurnError({ apiErrorStatus: status, message }), true, `${status} ${message.slice(0, 30)}`);
  }
  for (const [status, message] of [[429, 'usage limit'], [400, 'bad request'], [401, 'x'], [404, 'x'], [null, 'agent turn errored (error_during_execution)'], [null, 'some other failure']] as const) {
    assert.equal(isTransientTurnError({ apiErrorStatus: status, message }), false, `${status} ${message.slice(0, 30)}`);
  }
});

// ── rule 1: retried with backoff, same input, a typed event per attempt, recovers
test('R1 a malformed 200 is retried after 30 s with the SAME input, and a clean turn recovers it (no errored, no escalation)', async () => {
  const w = world();
  w.err('ws1');
  assert.equal(w.sent.length, 0, 'nothing is sent before the backoff');
  await w.advance(29_000);
  assert.equal(w.sent.length, 0);
  await w.advance(1_000);
  assert.deepEqual(w.sent, [{ ws: 'ws1', text: 'do the thing' }]);
  w.host.noteTurnOk('ws1');
  assert.deepEqual(kinds(w.journal), ['turn-retry', 'recovered']);
  assert.equal(w.journal[0].attempt, 1);
  assert.equal(w.journal[0].delayMs, 30_000);
  assert.equal(w.host.erroredInfoOf('ws1'), undefined);
  assert.equal(w.rows.length, 0);
  assert.deepEqual(w.host.counters(), { retries: 1, errored: 0, escalations: 0, recovered: 1, incidents: 0 });
});

test('R1 the backoff is 30 s, 2 min, 10 min — each attempt typed in the journal, each re-sending the first input', async () => {
  const w = world();
  assert.deepEqual([...RETRY_BACKOFF_MS], [30_000, 120_000, 600_000]);
  w.err('ws1', MALFORMED, null, 'the brief');
  for (const [i, ms] of RETRY_BACKOFF_MS.entries()) {
    await w.advance(ms - 1);
    assert.equal(w.sent.length, i, `retry ${i + 1} not before ${ms} ms`);
    await w.advance(1);
    assert.equal(w.sent.length, i + 1);
    w.err('ws1', MALFORMED, null, 'ignored: the retry sends the input kept from the first failure');
  }
  assert.deepEqual(w.sent.map((s) => s.text), ['the brief', 'the brief', 'the brief']);
  assert.deepEqual(w.journal.filter((e) => e.type === 'turn-retry').map((e) => [e.attempt, e.delayMs]), [[1, 30_000], [2, 120_000], [3, 600_000]]);
});

test('R1 a non-transient error (400, usage limit) is never retried and ends the failure run', async () => {
  const w = world();
  w.err('ws1', 'bad request', 400);
  w.err('ws2', 'usage limit', 429);
  await w.advance(RETRY_BACKOFF_MS[2] + 1);
  assert.equal(w.sent.length, 0);
  assert.equal(w.journal.length, 0);
  w.err('ws3'); w.err('ws3', 'bad request', 400); // a transient run turned into a hard refusal: the pending retry is cancelled
  assert.equal(w.live(), 0);
});

test('R1 a retry the session cannot take (a Pause refuses it) is a retry spent: the ladder still ends errored', async () => {
  const w = world();
  w.setResendRejects(true);
  w.err('ws1');
  await w.advance(30_000); await w.advance(120_000); await w.advance(600_000);
  assert.deepEqual(kinds(w.journal), ['turn-retry', 'retry-failed', 'turn-retry', 'retry-failed', 'turn-retry', 'retry-failed', 'turn-errored', 'errored-escalation']);
  assert.ok(w.host.erroredInfoOf('ws1'));
});

// ── rule 2: errored after the last retry, escalated at once then every 30 min
test('R2 after the last retry fails the session is ERRORED and its coordinator is told AT ONCE, naming the error and the time', async () => {
  const w = world();
  w.err('ws1');
  for (const ms of RETRY_BACKOFF_MS) { await w.advance(ms); w.err('ws1'); }
  const since = w.now();
  assert.deepEqual(w.host.erroredInfoOf('ws1')?.since, since);
  assert.equal(w.rows.length, 1);
  assert.equal(w.rows[0].to, 'ops');
  assert.match(w.rows[0].body, /ERRORED since \d\d:\d\d:\d\dZ/);
  assert.match(w.rows[0].body, /empty or malformed response \(HTTP 200\)/);
  assert.equal(kinds(w.journal).at(-2), 'turn-errored');
  assert.equal(kinds(w.journal).at(-1), 'errored-escalation');
  assert.equal(w.sent.length, 3, 'no fourth retry');
});

test('R2 while it lasts the escalation repeats every 30 min (not before), and a clean turn ends it', async () => {
  const w = world();
  w.err('ws1');
  for (const ms of RETRY_BACKOFF_MS) { await w.advance(ms); w.err('ws1'); }
  await w.advance(ERRORED_REESCALATE_MS - 1); w.host.sweepErroredSessions();
  assert.equal(w.rows.length, 1, 'not at 29m59s');
  await w.advance(1); w.host.sweepErroredSessions();
  assert.equal(w.rows.length, 2);
  w.host.sweepErroredSessions();
  assert.equal(w.rows.length, 2, 'once per 30 min, not per sweep');
  await w.advance(ERRORED_REESCALATE_MS); w.host.sweepErroredSessions();
  assert.equal(w.rows.length, 3);
  w.host.noteTurnOk('ws1');
  await w.advance(ERRORED_REESCALATE_MS); w.host.sweepErroredSessions();
  assert.equal(w.rows.length, 3, 'recovered: no more escalations');
  assert.equal(w.host.erroredInfoOf('ws1'), undefined);
});

test('R2 with nobody to tell (no coordinator) the session is still errored and the escalation is retried by the next sweep', async () => {
  const w = world({ coordinator: null });
  w.err('ws1');
  for (const ms of RETRY_BACKOFF_MS) { await w.advance(ms); w.err('ws1'); }
  assert.ok(w.host.erroredInfoOf('ws1'));
  assert.equal(w.host.counters().escalations, 0);
  assert.equal(kinds(w.journal).includes('errored-escalation'), false);
});

test('R2 a turn sent by someone else (the human, a wake) cancels the pending retry and clears ERRORED; its own failure starts the ladder over', async () => {
  const w = world();
  w.err('ws1');
  w.host.noteExternalSend('ws1');
  await w.advance(RETRY_BACKOFF_MS[0] + 1);
  assert.equal(w.sent.length, 0, 'the human took over: no retry on top of their turn');
  w.err('ws1'); for (const ms of RETRY_BACKOFF_MS) { await w.advance(ms); w.err('ws1'); }
  assert.ok(w.host.erroredInfoOf('ws1'));
  w.host.noteExternalSend('ws1');
  assert.equal(w.host.erroredInfoOf('ws1'), undefined);
});

// ── rule 3: liveness treats an errored session as silent
const base = (over: Partial<MemberLivenessState> = {}): MemberLivenessState => ({
  reader: 'child', coordinator: 'ops', hasTask: true, lastActivityAt: 0, appStartedAt: 0, running: false, waiting: false, doneAndReleased: false, ...over,
});
test('R3 an ERRORED member escalates even though its dot reads `running` (the 29 h case) — and the same member NOT errored is skipped as running', () => {
  const now = 100 * MIN;
  assert.equal(decideEscalation(base({ running: true, lastActivityAt: now - 40 * MIN }), undefined, now, true).kind, 'skip', 'control: running + no in-flight call = alive');
  const a = decideEscalation(base({ running: true, lastActivityAt: now - 40 * MIN, erroredSince: now - 40 * MIN }), undefined, now, true);
  assert.equal(a.kind, 'escalate');
});
test('R3 the silence of an errored member is counted from the ERROR, not from an activity stamp the error itself refreshed; fresh until STALE_AFTER_MS', () => {
  const now = 100 * MIN;
  const s = (since: number) => decideEscalation(base({ lastActivityAt: now, erroredSince: since }), undefined, now, true);
  assert.deepEqual([s(now - STALE_AFTER_MS).kind, s(now - STALE_AFTER_MS - 1).kind], ['skip', 'escalate']);
});
test('R3 an errored member is not masked by a working fleet beside it; one escalation per silence; held / done-released / no-coordinator still silence it', () => {
  const now = 100 * MIN;
  const e = base({ erroredSince: now - 30 * MIN, lastActivityAt: now, fleetActive: true });
  assert.equal(decideEscalation(e, undefined, now, true).kind, 'escalate');
  assert.equal(decideEscalation(e, { escalatedAtActivity: now, fired: true }, now, true).kind, 'skip');
  assert.equal(decideEscalation({ ...e, held: true }, undefined, now, true).kind, 'skip');
  assert.equal(decideEscalation({ ...e, doneAndReleased: true }, undefined, now, true).kind, 'skip');
  assert.equal(decideEscalation({ ...e, coordinator: null }, undefined, now, true).kind, 'skip');
  assert.equal(decideEscalation(base({ lastActivityAt: now, fleetActive: true }), undefined, now, true).kind, 'skip', 'control: not errored + fleet active = skipped');
});

// ── rule 4: a gateway incident, reported once
test('R4 the same account failing in two sessions is ONE gateway incident: the account, the count, the first and last time — not per session, not per error', async () => {
  const w = world();
  w.err('a');
  assert.equal(w.toasts.length, 0, 'one session failing is its own errored row, not a gateway');
  const first = w.now();
  await w.advance(2 * MIN); w.err('b');
  assert.equal(w.toasts.length, 1);
  await w.advance(3 * MIN); w.err('a'); w.err('b'); w.err('c');
  assert.equal(w.toasts.length, 1, 'reported once');
  const inc = w.journal.filter((e) => e.type === 'gateway-incident');
  assert.equal(inc.length, 1);
  assert.deepEqual([inc[0].account, inc[0].count, inc[0].firstAt, inc[0].lastAt], ['pool', 2, first, first + 2 * MIN]);
  assert.match(w.toasts[0], /account pool: 2 transient API errors across 2 sessions, first \d\d:\d\d:\d\dZ, last \d\d:\d\d:\d\dZ/);
});
test('R4 other accounts are other incidents; a quiet gap longer than 30 min opens a NEW incident (reported again)', async () => {
  const w = world({ account: (id) => (id.startsWith('x') ? 'x-acct' : 'pool') });
  w.err('a'); w.err('x1');
  assert.equal(w.toasts.length, 0, 'one session per account');
  w.err('b');
  assert.equal(w.toasts.length, 1);
  await w.advance(INCIDENT_GAP_MS + 1); w.err('c'); w.err('d');
  assert.equal(w.toasts.length, 2, 'a new incident after the gap');
  assert.equal(w.host.counters().incidents, 2);
});
