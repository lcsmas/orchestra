// How long a Boucle took and where its tickets' time went — a pure fold of the run journal (events.jsonl) beside `noagent-pane.ts`'s board. Wall clock: a loop stopped then led again counts its stop.
// Prototype: branch prototype/boucle-duration.

/** `wait` = handed in or held, no reviewer at work (its CI, or the ticket it is behind). `fix` ends when the corrected head is handed in. */
export type TimingPhase = 'impl' | 'wait' | 'review' | 'fix' | 'merge';
export const TIMING_PHASES: readonly TimingPhase[] = ['impl', 'wait', 'review', 'fix', 'merge'];

export interface TimingSegment { phase: TimingPhase; from: string; /** null = still in it */ to: string | null }
/** Where an open ticket stands: the ONE state the pane's label and bar both read (`PHASE_OF`), so they cannot disagree. */
export type Stage = 'coding' | 'waiting' | 'ci' | 'review' | 'fixing' | 'approved';
export const PHASE_OF: Record<Stage, TimingPhase> = { coding: 'impl', waiting: 'wait', ci: 'wait', review: 'review', fixing: 'fix', approved: 'merge' };
export interface TicketTiming {
  start: string;
  /** merged / parked / dropped; null = open */
  end: string | null;
  segments: TimingSegment[];
  stage: Stage;
  /** The tickets awaited (`waiting`; `approved` behind an unmerged upstream). */
  waitsFor: string[];
  /** Head the last reviewer was briefed on / head the implementer was last ordered to move (12 chars, '' = none). */
  briefed: string;
  owed: string;
  /** The newest head the loop read ('' = none): a verdict on an older one starts no correction. */
  head: string;
  /** The head a SYNC was ordered on ('' = none): it is about to be replaced, so its review counts as correction. */
  sync: string;
}
export interface FanoutLoopTiming {
  /** The run's first event; a Boucle différée starts at its release, not when it began to wait. */
  start: string | null;
  /** The journal's newest event: the end of a run that never said one. */
  last: string | null;
  tickets: Record<string, TicketTiming>;
}
/** One earlier Boucle, for comparison. */
export interface PastFanoutLoop { id: string; start: string; ms: number; tickets: number; merged: number }

export const emptyTiming = (): FanoutLoopTiming => ({ start: null, last: null, tickets: {} });

interface Ev { kind?: unknown; ts?: unknown; ticket?: unknown; reason?: unknown; verdict?: unknown; status?: unknown; phase?: unknown; head?: unknown; order?: unknown; role?: unknown; tickets?: unknown }

const txt = (v: unknown): string => (typeof v === 'string' ? v : '');
/** Two cuts (8 / 12 chars) of one head. */
const sameHead = (a: string, b: string): boolean => !!a && !!b && (a.startsWith(b) || b.startsWith(a));
const fresh = (ts: string): TicketTiming => ({ start: ts, end: null, segments: [{ phase: 'impl', from: ts, to: null }], stage: 'coding', waitsFor: [], briefed: '', owed: '', head: '', sync: '' });

const MIN_FIX_MS = 60000;

/** Move an open ticket to `stage`; a new segment only when its phase changes. */
function move(x: TicketTiming | undefined, stage: Stage, ts: string, waitsFor: string[] = []): void {
  if (!x || x.end) return;
  if (stage === 'review' && sameHead(x.sync, x.head)) stage = 'fixing';
  x.stage = stage;
  x.waitsFor = waitsFor;
  const cur = x.segments[x.segments.length - 1];
  const phase = PHASE_OF[stage];
  if (cur.phase === phase) return;
  // no agent corrects, commits and pushes in under a minute: the new head was pushed before the verdict
  if (cur.phase === 'fix' && between(cur.from, ts) < MIN_FIX_MS && x.segments.length > 1) {
    const prev = x.segments[x.segments.length - 2];
    if (prev.phase === phase && prev.to === cur.from) { x.segments.pop(); prev.to = null; } else cur.phase = phase;
    return;
  }
  cur.to = ts;
  x.segments.push({ phase, from: ts, to: null });
}

/** One line of a `pass` event, the loop's own reading of a ticket (`passSummaryOf`): `T status@head waits <turn state> <who>`. */
function foldPassLine(t: FanoutLoopTiming, line: string, ts: string): void {
  const m = /^(\S+) \S+@(\S+) waits ([a-z-]+)(?: (\S+))?/.exec(line);
  if (!m) return;
  const [, id, head, turn, who] = m;
  // a ticket whose first start was held for memory never journals `start`: the loop's reading that its agent has the turn starts its clock
  const x = t.tickets[id] ?? (turn === 'start' ? undefined : (t.tickets[id] = fresh(ts)));
  if (!x) return;
  if (head !== 'none') x.head = head;
  const ordered = sameHead(x.owed, head);
  switch (turn) {
    case 'implementing': case 'nomination': case 'connect': move(x, 'coding', ts); return;
    case 'connect-wait': move(x, 'waiting', ts, who ? who.split(',') : []); return;
    // a reviewer is at work only once BRIEFED on this head: a corrected head keeps its reviewer while its CI runs
    case 'nominated-read': case 'open-pr': case 'review-spawn': case 'review':
      move(x, turn === 'review' && sameHead(x.briefed, head) ? 'review' : ordered ? 'fixing' : 'ci', ts); return;
    case 'reread': move(x, 'review', ts); return;
    case 'corrections': case 'order': case 'order-replace': case 'ci-red': move(x, 'fixing', ts); return;
    case 'open-point': move(x, ordered ? 'fixing' : 'approved', ts); return;
    case 'upstream': move(x, 'approved', ts, who ? who.split(',') : []); return;
    case 'ci': move(x, 'approved', ts); return;
    default: // `start`: no implementer yet, the stage stands
  }
}

/** Fold ONE journal event (mutates `t`). */
export function foldTiming(t: FanoutLoopTiming, e: Ev): void {
  const ts = typeof e.ts === 'string' && Number.isFinite(Date.parse(e.ts)) ? e.ts : '';
  if (!ts) return;
  if (e.kind === 'plan' && e.reason === 'state-initialised') { t.tickets = {}; t.start = ts; }
  if (e.kind === 'deferred' && e.phase === 'release') t.start = ts;
  t.start ??= ts;
  t.last = ts;
  if (e.kind === 'pass') {
    if (Array.isArray(e.tickets)) for (const line of e.tickets) if (typeof line === 'string') foldPassLine(t, line, ts);
    return;
  }
  const id = txt(e.ticket);
  if (!id) return;
  const x = t.tickets[id];
  const head = txt(e.head);
  const status = txt(e.status);
  const close = (): void => {
    if (!x || x.end) return;
    x.segments[x.segments.length - 1].to = ts;
    x.end = ts;
  };
  switch (e.kind) {
    case 'start': // a respawned implementer journals `start` again: the ticket goes on
      if (!x) t.tickets[id] = fresh(ts);
      return;
    // `implementer-nominated` is the verb's own record: the head may still wait for another ticket, only the loop's reading says so
    case 'nominate': { // the loop journals the SAME head again on every pass while it is reviewed or corrected: only a new one is a hand-in
      const known = !!x && x.stage !== 'coding' && x.stage !== 'waiting' && (sameHead(x.owed, head) || sameHead(x.briefed, head));
      if (e.reason !== 'implementer-nominated' && !known) move(x, 'ci', ts);
      return;
    }
    case 'head': if (x && head && (e.reason === 'new-head' || e.reason === 'connected')) x.head = head; if (e.reason === 'new-head' && (status === 'nominated' || status === 'gated')) move(x, 'ci', ts); return;
    case 'pr-open': if (x && (x.stage === 'coding' || x.stage === 'waiting')) move(x, 'ci', ts); return;
    case 'review-brief': if (x) { x.briefed = head; if (head) x.head = head; } move(x, 'review', ts); return;
    case 'replace': if (e.role === 'reviewer') { if (x && head) x.briefed = head; move(x, 'review', ts); } return;
    case 'reread': move(x, 'review', ts); return;
    case 'record': // changes asked on a head already replaced: the new one is handed in, nobody corrects
      if (e.verdict !== 'approve' && x?.head && head && !sameHead(x.head, head)) move(x, 'ci', ts);
      else move(x, e.verdict === 'approve' ? 'approved' : 'fixing', ts);
      return;
    case 'approval-carried': move(x, 'approved', ts); return;
    case 'order': {
      const order = txt(e.order);
      if (order === 'ci' && e.reason === 'ci-red-rerunning') return; // #1151: sent with the re-run, the ticket still waits on its CI
      if (order === 'connect') move(x, 'coding', ts);
      else if (order === 'corrections' || order === 'ci' || order === 'sync' || order === 'fix' || order === 'point' || order === 'contract' || (order === 'push' && e.reason !== 'empty-head')) {
        if (x && head) x.owed = head;
        if (x && head && order === 'sync') x.sync = head;
        // sent while the reviewer reads or the implementer still codes: that phase goes on, as the loop's next pass says; a SYNC replaces the head under review
        if (x && (x.stage !== 'review' || order === 'sync') && x.stage !== 'coding' && x.stage !== 'waiting') move(x, 'fixing', ts);
      }
      return;
    }
    case 'skip': if (e.reason === 'ci-red-already-told') foldTiming(t, { ...e, kind: 'order', order: 'ci' }); return; // #1151: the re-run confirmed it: now it is a correction
    case 'state': if ((status === 'nominated' || status === 'gated') && x && (x.stage === 'coding' || x.stage === 'waiting')) move(x, 'ci', ts); return;
    case 'adopt': if (e.reason === 'merged-on-forge' || e.reason === 'merged-outside-the-loop' || e.reason === 'reconcile-verb') close(); return;
    case 'command':
      if (status === 'merged' || status === 'dropped') close();
      else if (status === 'nominated' || status === 'gated') move(x, 'ci', ts);
      else if (status === 'started') move(x, 'coding', ts);
      return;
    case 'merge': case 'park': case 'drop': close(); return;
    case 'unpark': case 'reopen': // the parked time stays a hole between two segments
      if (x?.end && e.reason !== 'refused') { x.end = null; x.stage = 'coding'; x.waitsFor = []; x.segments.push({ phase: 'impl', from: ts, to: null }); }
      return;
    default:
  }
}

const ms = (iso: string): number => Date.parse(iso);

/** The end of the run on the clock: the end the journal said, else now while it runs, else its newest event. */
export function timingEnd(t: FanoutLoopTiming, o: { endedAt: string | null; running: boolean; now: string }): string | null {
  return o.endedAt ?? (o.running ? o.now : t.last);
}

/** Milliseconds from one time to another, never negative. */
export const between = (from: string, to: string): number => Math.max(0, ms(to) - ms(from));

/** Share of all the tickets' time spent in each phase (0–1, all 0 when no ticket started). */
export function phaseShares(t: FanoutLoopTiming, end: string): Record<TimingPhase, number> {
  const sum: Record<TimingPhase, number> = { impl: 0, wait: 0, review: 0, fix: 0, merge: 0 };
  for (const x of Object.values(t.tickets)) for (const s of x.segments) sum[s.phase] += between(s.from, s.to ?? end);
  const all = TIMING_PHASES.reduce((n, p) => n + sum[p], 0);
  if (all > 0) for (const p of TIMING_PHASES) sum[p] /= all;
  return sum;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2;
}

/** Axis marks in minutes from 0: at most 7, on a round step, none so close to the right edge that its label would leave the axis. */
export function axisTicks(spanMs: number, fromMs = 0): number[] {
  const min = spanMs / 60000, first = fromMs / 60000;
  const step = [1, 5, 10, 15, 30, 60, 120, 240, 480, 1440].find((m) => min / m <= 7) ?? Math.ceil(min / 7 / 1440) * 1440;
  const out = fromMs > 0 ? [] : [0];
  for (let m = fromMs > 0 ? Math.ceil(first / step) * step : step; m < first + min * 0.94; m += step) out.push(m);
  return out;
}

/** The part of the run's clock the timeline shows, in ms from its start; null = all of it (and it follows a running Boucle). */
export type TimeWindow = { from: number; to: number } | null;
const MIN_WINDOW_MS = 2 * 60000;

/** Zoom by `factor` (> 1 = closer) keeping the time at `at` (0–1 across the axis) in place; back to null once everything fits. */
export function zoomWindow(w: TimeWindow, span: number, factor: number, at: number): TimeWindow {
  const from = w?.from ?? 0, len = (w?.to ?? span) - from;
  const next = Math.max(Math.min(MIN_WINDOW_MS, span), len / factor);
  if (next >= span) return null;
  return panWindow({ from: from + at * (len - next), to: from + at * (len - next) + next }, span, 0);
}

/** Slide the window by `by` ms, held inside the run. */
export function panWindow(w: TimeWindow, span: number, by: number): TimeWindow {
  if (!w) return null;
  const len = w.to - w.from;
  const from = Math.max(0, Math.min(span - len, w.from + by));
  return { from, to: from + len };
}

/** `40 s` / `12 min` / `2 h 39` / `1 d 03 h`. */
export function took(msValue: number): string {
  const s = Math.max(0, Math.round(msValue / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h} h ${String(m % 60).padStart(2, '0')}` : `${Math.floor(h / 24)} d ${String(h % 24).padStart(2, '0')} h`;
}
