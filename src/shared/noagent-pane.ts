// The pane of a NO-AGENT workspace (#612): a dashboard of its fan-out run (journal → ticket rows) above its raw log (Chromium noise hidden, tail only).
// Pure — no fs, no Electron: `src/main/noagent-pane.ts` reads the files and feeds this; the renderer only draws the result. Prototype: variant B « Tableau de bord ».
import { waitingText } from './boucle-wait.ts';

export const NOISE_RE = /ERROR:|^ERR:|Display\.cpp|EGL|viz_main|GPU|gl_display|gl_ozone/;

/** Visible log lines kept (after the noise filter): the pane is a tail, not the log. */
export const LOG_LINES_MAX = 200;
/** Bytes read from the end of the log file per refresh (main side). */
export const LOG_TAIL_BYTES = 128 * 1024;

export interface LogView {
  /** Most recent LAST. */
  lines: string[];
  /** Noise lines dropped inside the window that was read. */
  hidden: number;
  /** The window started mid-file: older lines exist and are not shown. */
  cut: boolean;
}

/** `text` = the tail window of the log. `cut` = the window did not start at byte 0 (its first, partial line is dropped). */
export function filterLog(text: string, cut: boolean, max = LOG_LINES_MAX): LogView {
  let raw = text.split('\n');
  if (cut) raw = raw.slice(1);
  const lines: string[] = [];
  let hidden = 0;
  for (const l of raw) {
    if (!l.trim()) continue;
    if (NOISE_RE.test(l)) hidden++;
    else lines.push(l);
  }
  return { lines: lines.length > max ? lines.slice(lines.length - max) : lines, hidden, cut };
}

/** `2026-12-15T00:14:49.045Z rest` → the HH:MM:SS and the rest; a line with no stamp is all `rest`. */
export function splitStamp(line: string): { t: string; rest: string } {
  const m = /^\d{4}-\d\d-\d\dT(\d\d:\d\d:\d\d)(?:\.\d+)?Z\s+/.exec(line);
  return m ? { t: m[1], rest: line.slice(m[0].length) } : { t: '', rest: line };
}

export type LineTone = 'ok' | 'err' | 'warn' | 'dim' | '';
/** The colour of a log line, from its text only. */
export function lineTone(rest: string): LineTone {
  if (/merged |run over \(exit 0\)|exit 0\b/.test(rest)) return 'ok';
  if (/error|refused|failed|FAIL|parked/i.test(rest)) return 'err';
  if (/^pass \d+ (took|start)|^sleeping|^woken|^\[pass \d+\] (sleeping|woken)/.test(rest)) return 'dim';
  if (/wait start|escalat|stalled/i.test(rest)) return 'warn';
  return '';
}

// ───────────────────────── the run journal → ticket rows ─────────────────────────

export type TicketState = 'planned' | 'started' | 'nominated' | 'merged' | 'parked' | 'dropped';

export interface TicketRow {
  ticket: string;
  state: TicketState;
  /** The loop's own sentence about why the ticket stands there (`state` events). */
  why: string;
  /** Who has the turn, as the loop prints it, ids cut to 8 characters. */
  turn: string;
  /** ISO time the ticket entered this state or this turn. */
  since: string | null;
  pr: number | null;
}

export interface Board {
  rows: Record<string, TicketRow>;
  /** First-seen order (plan order). */
  order: string[];
  /** Highest loop pass seen. */
  passes: number;
  /** `error` events the loop retried (reason `*-retried`) / all `error` events. */
  retried: number;
  errors: number;
  /** The run's own `end` (settled / exit); cleared by the next `pass`. */
  end: { at: string; exit: number | null; merged: number | null; parked: number | null; reason: string; /** the pass the `end` was written in: that pass's own closing `pass` event is not a new pass */ pass?: number | null } | null;
  /** #977 — a Boucle différée: what it waits for (the `deferred` events), until its release. null = never deferred. */
  deferred: { notBefore: string | null; afterClosed: number[]; dateHeld: boolean; open: number[]; released: boolean } | null;
}

export const emptyBoard = (): Board => ({ rows: {}, order: [], passes: 0, retried: 0, errors: 0, end: null, deferred: null });

/** The journal line, as much of it as the board reads (fanout-loop-events.ts `LoopEvent`). */
export interface JournalEvent { kind?: unknown; ts?: unknown; ticket?: unknown; reason?: unknown; [k: string]: unknown }

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** `the implementer f7baa7a0-ab24-… (red: suite)` → `implementer f7baa7a0 (red: suite)`. */
export function shortTurn(t: string): string {
  return t.replace(/^the /, '').replace(/\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '$1').trim();
}
/** The part of a turn that names WHO has it (the parenthesis after it changes without the turn changing hands). */
const turnWho = (t: string): string => t.replace(/\s*\(.*$/, '');

function row(b: Board, id: string, ts: string): TicketRow {
  let r = b.rows[id];
  if (!r) {
    r = { ticket: id, state: 'planned', why: '', turn: '', since: ts || null, pr: null };
    b.rows[id] = r;
    b.order.push(id);
  }
  return r;
}
const COMMAND_STATUS: Record<string, TicketState> = { todo: 'planned', started: 'started', nominated: 'nominated', gated: 'nominated', merged: 'merged', dropped: 'dropped' };
/** merged and dropped are final: nothing the journal says later moves a row out of them. */
const final = (r: TicketRow): boolean => r.state === 'merged' || r.state === 'dropped';
function enter(r: TicketRow, state: TicketState, ts: string): void {
  if (r.state !== state) r.since = ts || r.since;
  r.state = state;
}

/** The loop is gone: nobody has a turn any more (the `turn` of a row says what the loop was waiting for while it ran). */
function settleTurns(b: Board): void {
  for (const r of Object.values(b.rows)) if (r.state === 'planned' || r.state === 'started' || r.state === 'nominated') r.turn = '';
}
/** A journal written before the cascade park was journaled (< 0.5.446): `settled` says `parked: N` and fewer rows fold to parked. « Settled » means every ticket is merged, parked or dropped, so the rows still open are the missing parks — flipped only when the counts add up exactly (never a guess). */
function reconcileSettled(b: Board, ts: string): void {
  const end = b.end;
  if (!end || end.parked === null || end.merged === null) return;
  const rows = Object.values(b.rows);
  const parked = rows.filter((r) => r.state === 'parked').length;
  const merged = rows.filter((r) => r.state === 'merged').length;
  const open = rows.filter((r) => r.state === 'planned' || r.state === 'started' || r.state === 'nominated');
  if (parked >= end.parked || merged !== end.merged || open.length !== end.parked - parked) return;
  for (const r of open) { enter(r, 'parked', ts); r.why = 'parked behind a parked upstream'; r.turn = ''; }
}

/** Fold ONE journal event into the board (mutates it). Unknown kinds and unknown fields are ignored — the journal is read, never trusted to be whole. */
export function foldEvent(b: Board, e: JournalEvent): void {
  const kind = str(e.kind);
  const ts = str(e.ts);
  const id = str(e.ticket);
  switch (kind) {
    case 'plan': {
      if (e.reason === 'state-initialised') { b.rows = {}; b.order = []; b.end = null; }
      if (Array.isArray(e.tickets)) for (const t of e.tickets) if (typeof t === 'string') row(b, t, ts);
      return;
    }
    case 'start':
      if (id) { const r = row(b, id, ts); if (r.state === 'planned' || r.state === 'parked') enter(r, 'started', ts); if (str(e.actor)) r.turn = `implementer ${str(e.actor).slice(0, 8)}`; }
      return;
    case 'state': {
      if (!id) return;
      const r = row(b, id, ts);
      const st = str(e.status);
      if (!final(r) && (st === 'started' || st === 'nominated')) enter(r, st, ts);
      const turn = shortTurn(str(e.turn));
      if (turn && turnWho(turn) !== turnWho(r.turn)) r.since = ts || r.since;
      if (turn) r.turn = turn;
      r.why = str(e.why);
      return;
    }
    case 'nominate':
      if (id) { const r = row(b, id, ts); if (!final(r)) { enter(r, 'nominated', ts); r.why = ''; r.turn = ''; } }
      return;
    case 'pr-open':
      if (id) { const r = row(b, id, ts); const pr = num(e.pr); if (pr !== null) r.pr = pr; if (!final(r)) enter(r, 'nominated', ts); }
      return;
    case 'merge':
      if (id) { const r = row(b, id, ts); const pr = num(e.pr); if (pr !== null) r.pr = pr; enter(r, 'merged', ts); r.why = ''; r.turn = ''; }
      return;
    case 'adopt': // `merged-on-forge` (the loop saw the PR merged) and `merged-outside-the-loop` (reconcile at a start / a restart); `branch-twin` adopts a branch, not a merge
      if (id && (e.reason === 'merged-on-forge' || e.reason === 'merged-outside-the-loop' || e.reason === 'reconcile-verb')) { const r = row(b, id, ts); const pr = num(e.pr); if (pr !== null) r.pr = pr; enter(r, 'merged', ts); r.why = ''; r.turn = ''; }
      return;
    case 'park': // a dependent parked behind its upstream (`cause: upstream`) carries `detail: blocked by <upstream>`
      if (id) { const r = row(b, id, ts); if (!final(r)) { enter(r, 'parked', ts); r.why = str(e.detail) || str(e.reason); r.turn = ''; } }
      return;
    case 'drop': // a ticket that leaves the run holding no commit (never merged)
      if (id) { const r = row(b, id, ts); enter(r, 'dropped', ts); r.why = str(e.reason); r.turn = ''; }
      return;
    case 'unpark':
    case 'reopen':
      if (id && e.reason !== 'refused') { const r = row(b, id, ts); if (r.state === 'parked') { enter(r, 'started', ts); r.why = ''; } } // a refused reopen leaves the ticket to its park
      return;
    case 'command': { // `state set <ticket> --status <s>` typed by a person: the status they wrote (park / unpark have their own events)
      const to = COMMAND_STATUS[str(e.status)];
      if (id && to) { const r = row(b, id, ts); enter(r, to, ts); r.why = ''; r.turn = ''; }
      return;
    }
    case 'deferred': { // #977
      const ph = str(e.phase);
      const nums = (v: unknown): number[] => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []);
      if (ph === 'start') { b.end = null; b.deferred = { notBefore: str(e.notBefore) || null, afterClosed: nums(e.afterClosed), dateHeld: false, open: nums(e.afterClosed), released: false }; }
      else if (b.deferred && ph === 'check') { b.deferred.dateHeld = e.dateHeld === true; b.deferred.open = nums(e.open); }
      else if (b.deferred && ph === 'release') { b.deferred.released = true; b.deferred.open = []; b.deferred.dateHeld = true; }
      return;
    }
    case 'error':
      b.errors++;
      if (/retried$/.test(str(e.reason))) b.retried++;
      return;
    case 'pass': {
      const p = num(e.pass);
      if (p !== null && p > b.passes) b.passes = p;
      if (!(b.end && p !== null && b.end.pass === p)) b.end = null; // the pass that ended the run closes with its own `pass` event, written AFTER `end settled`: the counts stay
      return;
    }
    case 'end': {
      const phase = str(e.phase);
      if (phase === 'settled') { b.end = { at: ts, exit: num(e.exit), merged: num(e.merged), parked: num(e.parked), reason: str(e.reason), pass: num(e.pass) }; reconcileSettled(b, ts); settleTurns(b); }
      else if (phase === 'exit') { b.end = { at: ts, exit: num(e.exit), merged: b.end?.merged ?? null, parked: b.end?.parked ?? null, reason: b.end?.reason || str(e.reason), pass: num(e.pass) }; settleTurns(b); }
      return;
    }
    default:
      return;
  }
}

/** Fold the journal text (whole lines only). Returns how many lines did not parse. */
export function foldJournal(b: Board, text: string): number {
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as JournalEvent;
      if (o && typeof o === 'object' && typeof o.kind === 'string') foldEvent(b, o);
      else bad++;
    } catch { bad++; }
  }
  return bad;
}

/** `tickets[].title` of `plan-accepted.json` (run dir). Absent / unreadable → no titles. */
export function parsePlanTitles(text: string): Record<string, string> {
  try {
    const p = JSON.parse(text) as { tickets?: Array<{ id?: unknown; title?: unknown }> };
    const out: Record<string, string> = {};
    for (const t of Array.isArray(p.tickets) ? p.tickets : []) if (typeof t?.id === 'string' && typeof t.title === 'string') out[t.id] = t.title;
    return out;
  } catch { return {}; }
}

export interface BoardRow extends TicketRow { title: string }
export interface BoardView {
  rows: BoardRow[];
  total: number;
  merged: number;
  inReview: number;
  inProgress: number;
  parked: number;
  retried: number;
  errors: number;
  passes: number;
  end: Board['end'];
}

const ORDER: Record<TicketState, number> = { started: 0, nominated: 1, planned: 2, parked: 3, merged: 4, dropped: 5 };

/** The dashboard: rows sorted by what needs looking at (in progress, in review, planned, parked, merged), stable inside a state, with the tiles' counts. */
export function boardView(b: Board, titles: Record<string, string>): BoardView {
  const rows = b.order.map((id, i) => ({ r: { ...b.rows[id], title: titles[id] ?? '' }, i })).sort((a, c) => ORDER[a.r.state] - ORDER[c.r.state] || a.i - c.i).map((x) => x.r);
  const n = (s: TicketState): number => rows.filter((r) => r.state === s).length;
  return { rows, total: rows.length, merged: n('merged'), inReview: n('nominated'), inProgress: n('started'), parked: n('parked'), retried: b.retried, errors: b.errors, passes: b.passes, end: b.end };
}

/** #977 — the Boucle's phase on its workspace's row: `deferred` (waits for its conditions) / `running` (N/M merged) / `done` (the journal said its end) / `stopped` (the process is gone, no end said). */
export interface BouclePhase { kind: 'deferred' | 'running' | 'done' | 'stopped'; text: string }

/** The phase, read from the run's JOURNAL (the folded board) + whether the command process lives. null = no journal = no Boucle: the row stays what it is today. The log and the process record never decide it. */
export function bouclePhase(b: Board | null, running: boolean, o: { utc?: boolean } = {}): BouclePhase | null {
  if (!b) return null;
  if (b.end) return { kind: 'done', text: `terminée — ${b.end.exit !== null && b.end.exit !== 0 ? `exit ${b.end.exit}: ` : ''}${b.end.reason.slice(0, 90) || 'terminée'}` };
  if (!running) return { kind: 'stopped', text: 'arrêtée' };
  const d = b.deferred;
  if (d && !d.released) return { kind: 'deferred', text: `différée — ${waitingText(d, { dateHeld: d.dateHeld, open: d.open }, o) || 'conditions'}` };
  const total = b.order.length;
  const merged = b.order.filter((id) => b.rows[id].state === 'merged').length;
  return { kind: 'running', text: total > 0 ? `en cours — ${merged}/${total} fusionnés` : 'en cours — démarrage' };
}

/** What the pane gets per refresh (the host answers `noAgentPane`). */
export interface NoAgentPaneData {
  /** The detached command is the same live process. */
  running: boolean;
  command: string | null;
  startedAt: string | null;
  pid: number | null;
  /** The host's clock when this was read (relative times never use the renderer's). */
  now: string;
  log: LogView;
  /** Present when the workspace owns a fan-out run (its journal exists). */
  board: BoardView | null;
  /** #977 — the Boucle's phase for the sidebar row (null = no journal: a plain script). */
  phase: BouclePhase | null;
}

/** `5 s` / `12 min` / `3 h 07` / `2 d` between two ISO times (≥ 0). */
export function ago(fromIso: string | null, nowIso: string): string {
  if (!fromIso) return '';
  const s = Math.max(0, (Date.parse(nowIso) - Date.parse(fromIso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  if (s < 172800) return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
  return `${Math.floor(s / 86400)} d`;
}
