// The pane of a NO-AGENT workspace (#612): a dashboard of its fan-out run (journal → ticket rows) above its raw log (Chromium noise hidden, tail only).
// Pure — no fs, no Electron: `src/main/noagent-pane.ts` reads the files and feeds this; the renderer only draws the result. Prototype: variant B « Tableau de bord ».
import { followUpNames, followUpRoot, shortenTitle } from './space-name.ts';
import { waitingText } from './fanout-loop-wait.ts';
import { emptyStory, foldStory, type Story, type StoryItem } from './fanout-loop-story.ts';
import { emptyTiming, foldTiming, type FanoutLoopTiming, type PastFanoutLoop, type Stage } from './fanout-loop-timing.ts';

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
  /** The closing report `fanout run` printed as ONE JSON line, read out of the log (its line is not in `lines`). null = none in the window, or the loop passed again after it. */
  report?: RunReportView | null;
}

/** One choice an agent took alone, as the closing report lists it. */
export interface RunReportChoice { n: number; ticket: string; question: string; answer: string; pr: number | null; branch: string | null }
/** What the pane draws of the closing report (`fanout-report.ts` `Report`) — only the fields it shows, each checked, since the log is text anyone can write to. */
export interface RunReportView {
  exit: number;
  passes: number | null;
  reason: string;
  merged: string[];
  parked: Array<{ ticket: string; cause: string; reason: string; /** the loop's deadline park, cut into its parts; null = a reason of any other shape (shown whole) */ parts: ParkParts | null }>;
  dropped: string[];
  unfinished: string[];
  /** The choices whose answer starts `irreversible:` (prefix removed): a human still has something to run. */
  irreversible: RunReportChoice[];
  /** The other choices, grouped by ticket in first-seen order. */
  choices: Array<{ ticket: string; pr: number | null; items: RunReportChoice[] }>;
  choiceCount: number;
  /** The log line itself. */
  raw: string;
}

/** The reason of a deadline park (`fanout-loop-ladder.ts`: `silent N min in state « X »: <actor> owes it — <what>; last statement: <statement>`), in parts. */
export interface ParkParts { what: string; actor: string; owes: string; statementBy: string; statement: string }
const PARK_RE = /^(silent \d+ min in state « [^»]+ »): (.+?) owes it — (.+?); last statement: (.*)$/s;
/** Statements cut to this length with no mark by a loop older than 0.5.449. */
const OLD_STATEMENT_CUT = 160;
export function parseParkReason(reason: string): ParkParts | null {
  const m = PARK_RE.exec(reason.trim());
  if (!m) return null;
  const said = /^(\S+) said « (.*) »$/s.exec(m[4]);
  const text = said ? said[2] : m[4];
  return { what: m[1].replace(/^s/, 'S'), actor: m[2], owes: m[3], statementBy: said ? said[1] : '', statement: said && text.length === OLD_STATEMENT_CUT ? `${text}…` : text };
}
/** `940` → `#940` (a forge issue number); any other id (`NMC-7559`, `T1`) as it is. */
export const ticketLabel = (id: string): string => (/^\d+$/.test(id) ? `#${id}` : id);

const IRREVERSIBLE_RE = /^\s*irreversible\s*:\s*/i;
/** The closing report out of ONE log line (`{"exit":…,"passes":…,"report":{…}}`, `cli/fanout-run.ts`); null for any other line. */
export function parseRunReport(line: string): RunReportView | null {
  const raw = line.trim();
  if (!raw.startsWith('{"exit":') || !raw.includes('"report":{')) return null;
  let o: { exit?: unknown; passes?: unknown; reason?: unknown; report?: Record<string, unknown> };
  try { o = JSON.parse(raw); } catch { return null; }
  const r = o.report;
  if (typeof o.exit !== 'number' || !r || typeof r !== 'object' || !Array.isArray(r.merged)) return null;
  const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const s = (v: unknown): string => (typeof v === 'string' ? v : '');
  const objs = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : []);
  const irreversible: RunReportChoice[] = [];
  const choices: RunReportView['choices'] = [];
  let choiceCount = 0;
  for (const c of objs(r.choices)) {
    const item: RunReportChoice = { n: typeof c.n === 'number' ? c.n : 0, ticket: s(c.ticket), question: s(c.question), answer: s(c.answer), pr: typeof c.pr === 'number' ? c.pr : null, branch: s(c.branch) || null };
    if (IRREVERSIBLE_RE.test(item.answer)) { irreversible.push({ ...item, answer: item.answer.replace(IRREVERSIBLE_RE, '') }); continue; }
    choiceCount++;
    let g = choices.find((x) => x.ticket === item.ticket);
    if (!g) { g = { ticket: item.ticket, pr: item.pr, items: [] }; choices.push(g); }
    g.items.push(item);
  }
  return {
    exit: o.exit, passes: typeof o.passes === 'number' ? o.passes : null, reason: s(o.reason),
    merged: strs(r.merged), dropped: strs(r.dropped), unfinished: strs(r.unfinished),
    parked: objs(r.parked).map((p) => ({ ticket: s(p.ticket), cause: s(p.cause), reason: s(p.reason), parts: parseParkReason(s(p.reason)) })),
    irreversible, choices, choiceCount, raw,
  };
}
/** A line the loop prints when it passes: a report read before it belongs to a run that went on. */
const PASS_LINE_RE = /^(?:\d{4}-\d\d-\d\dT\S+\s+)?(?:\[pass \d+\]|pass \d+ start)/;

/** `text` = the tail window of the log. `cut` = the window did not start at byte 0 (its first, partial line is dropped). */
export function filterLog(text: string, cut: boolean, max = LOG_LINES_MAX): LogView {
  let raw = text.split('\n');
  if (cut) raw = raw.slice(1);
  const lines: string[] = [];
  let hidden = 0;
  let report: RunReportView | null = null;
  for (const l of raw) {
    if (!l.trim()) continue;
    const r = parseRunReport(l); // before the noise filter: a report quotes anything (`GPU`, `ERROR:` in an answer)
    if (r) { report = r; continue; }
    if (NOISE_RE.test(l)) { hidden++; continue; }
    if (report && PASS_LINE_RE.test(l)) report = null;
    lines.push(l);
  }
  return { lines: lines.length > max ? lines.slice(lines.length - max) : lines, hidden, cut, report };
}

/** `2026-12-15T00:14:49.045Z rest` → the reader's local HH:MM:SS (the clock of the rest of the pane) and the rest; a line with no stamp is all `rest`. */
export function splitStamp(line: string): { t: string; rest: string } {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s+/.exec(line);
  return m ? { t: new Date(m[1]).toLocaleTimeString('en-GB'), rest: line.slice(m[0].length) } : { t: '', rest: line };
}

export type LineTone = 'ok' | 'err' | 'warn' | 'dim' | '';
/** The colour of a log line, from its text only. */
export function lineTone(rest: string): LineTone {
  if (/^pass \d+ state /.test(rest)) return 'dim'; // repeated every pass; its « 2 merged or parked » is a count, not news
  if (/merged |run over \(exit 0\)|exit 0\b/.test(rest)) return 'ok';
  if (/error|refused|failed|FAIL|parked/i.test(rest.replace(/\b(?:0 parked|parked:? 0)\b/gi, ''))) return 'err'; // « 0 parked » is the good news
  if (/^pass \d+ (took|start)|^sleeping|^woken|^\[pass \d+\] (sleeping|woken)/.test(rest)) return 'dim';
  if (/wait start|escalat|stalled/i.test(rest)) return 'warn';
  return '';
}

// ───────────────────────── the run journal → ticket rows ─────────────────────────

/** An open ticket's state IS its timeline stage (`fanout-loop-timing.ts`). */
export type TicketState = 'planned' | Stage | 'merged' | 'parked' | 'dropped';

const STATE_TEXT: Record<TicketState, [label: string, awaited: string]> = {
  planned: ['planned', 'not started yet'],
  coding: ['coding', 'the implementer writes'],
  waiting: ['waiting', 'another ticket must go first'],
  ci: ['CI running', 'code handed in, tests running, no reviewer yet'],
  review: ['in review', 'a reviewer is at work'],
  fixing: ['fixing', 'the implementer corrects'],
  approved: ['approved', 'waiting to merge'],
  merged: ['merged', 'done'],
  parked: ['parked', 'a person decides what happens next'],
  dropped: ['dropped', 'left the run without a change'],
};
/** The chip of a row. A daemon older than this window may answer a state not listed: shown as it is. */
export function stateText(state: TicketState, waitsFor: string[] = []): { label: string; awaited: string } {
  const [label, awaited] = STATE_TEXT[state] ?? [state, ''];
  const on = waitsFor.map(ticketLabel).join(', ');
  if (!on) return { label, awaited };
  return state === 'waiting' ? { label: `waiting for ${on}`, awaited } : { label: `${label}, after ${on}`, awaited: `${on} merges first` };
}

export interface TicketRow {
  ticket: string;
  state: TicketState;
  /** The loop's own sentence about why the ticket stands there (`state` events). */
  why: string;
  /** Who has the turn, as the loop prints it, ids cut to 8 characters. */
  turn: string;
  /** The tickets this one is behind (`waiting` / `approved`). */
  waitsFor: string[];
  /** Loop pass of the `state` event that wrote `why` / `turn`. */
  notePass: number | null;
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
  /** When each ticket entered each phase (`fanout-loop-timing.ts`). */
  timing: FanoutLoopTiming;
  /** What happened, in sentences (`fanout-loop-story.ts`). */
  story: Story;
}

export const emptyBoard = (): Board => ({ rows: {}, order: [], passes: 0, retried: 0, errors: 0, end: null, deferred: null, timing: emptyTiming(), story: emptyStory() });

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
    r = { ticket: id, state: 'planned', why: '', turn: '', waitsFor: [], notePass: null, since: ts || null, pr: null };
    b.rows[id] = r;
    b.order.push(id);
  }
  return r;
}
const COMMAND_STATUS: Record<string, TicketState> = { todo: 'planned', started: 'coding', nominated: 'ci', gated: 'ci', merged: 'merged', dropped: 'dropped' };
/** merged and dropped are final: nothing the journal says later moves a row out of them. */
const final = (r: TicketRow): boolean => r.state === 'merged' || r.state === 'dropped';
function enter(r: TicketRow, state: TicketState, ts: string): void {
  if (r.state !== state) r.since = ts || r.since;
  r.state = state;
  if (state !== 'waiting' && state !== 'approved') r.waitsFor = [];
}
const OPEN_STAGES: readonly TicketState[] = ['coding', 'waiting', 'ci', 'review', 'fixing', 'approved'];
const open = (r: TicketRow): boolean => r.state === 'planned' || OPEN_STAGES.includes(r.state);
/** Give every open row the stage the timeline reads for it; a `why` / `turn` written in an earlier pass described the stage it left. */
function syncStages(b: Board, ts: string, pass: number | null): void {
  for (const r of Object.values(b.rows)) {
    const x = b.timing.tickets[r.ticket];
    if (!x || x.end || !OPEN_STAGES.includes(r.state)) continue;
    if (r.state !== x.stage && (pass === null || r.notePass !== pass)) { r.turn = ''; r.why = ''; }
    enter(r, x.stage, ts);
    r.waitsFor = x.waitsFor;
  }
}

/** The loop is gone: nobody has a turn any more (the `turn` of a row says what the loop was waiting for while it ran). */
function settleTurns(b: Board): void {
  for (const r of Object.values(b.rows)) if (open(r)) r.turn = '';
}
/** A journal written before the cascade park was journaled (< 0.5.446): `settled` says `parked: N` and fewer rows fold to parked. « Settled » means every ticket is merged, parked or dropped, so the rows still open are the missing parks — flipped only when the counts add up exactly (never a guess). */
function reconcileSettled(b: Board, ts: string): void {
  const end = b.end;
  if (!end || end.parked === null || end.merged === null) return;
  const rows = Object.values(b.rows);
  const parked = rows.filter((r) => r.state === 'parked').length;
  const merged = rows.filter((r) => r.state === 'merged').length;
  const left = rows.filter(open);
  if (parked >= end.parked || merged !== end.merged || left.length !== end.parked - parked) return;
  for (const r of left) { enter(r, 'parked', ts); r.why = 'parked behind a parked upstream'; r.turn = ''; }
}

/** Fold ONE journal event into the board (mutates it). Unknown kinds and unknown fields are ignored — the journal is read, never trusted to be whole. */
export function foldEvent(b: Board, e: JournalEvent): void {
  foldTiming(b.timing, e);
  foldStory(b.story, e);
  foldRow(b, e);
  syncStages(b, str(e.ts), num(e.pass));
}
function foldRow(b: Board, e: JournalEvent): void {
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
      if (id) { const r = row(b, id, ts); if (r.state === 'planned' || r.state === 'parked') enter(r, 'coding', ts); if (str(e.actor)) r.turn = `implementer ${str(e.actor).slice(0, 8)}`; }
      return;
    case 'state': {
      if (!id) return;
      const r = row(b, id, ts);
      const st = str(e.status);
      if (r.state === 'planned' && (st === 'started' || st === 'nominated')) enter(r, st === 'nominated' ? 'ci' : 'coding', ts);
      r.notePass = num(e.pass);
      const turn = shortTurn(str(e.turn));
      if (turn && turnWho(turn) !== turnWho(r.turn)) r.since = ts || r.since;
      if (turn) r.turn = turn;
      r.why = str(e.why);
      return;
    }
    case 'nominate':
      if (id) { const r = row(b, id, ts); if (r.state === 'planned') enter(r, 'coding', ts); }
      return;
    case 'pr-open':
      if (id) { const r = row(b, id, ts); const pr = num(e.pr); if (pr !== null) r.pr = pr; if (!final(r) && r.state === 'planned') enter(r, 'ci', ts); }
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
      if (id && e.reason !== 'refused') { const r = row(b, id, ts); if (r.state === 'parked') { enter(r, 'coding', ts); r.why = ''; } } // a refused reopen leaves the ticket to its park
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
      // a ticket whose first start was held for memory journals no `start`: the pass line that gives its agent the turn opens its row
      if (Array.isArray(e.tickets)) for (const l of e.tickets) {
        const m = typeof l === 'string' ? /^(\S+) \S+ waits ([a-z-]+)/.exec(l) : null;
        if (m && m[2] !== 'start' && b.rows[m[1]]?.state === 'planned') enter(b.rows[m[1]], 'coding', ts);
      }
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

/** The short names of an accepted plan (ticket id → the name the sidebar reads): the plan's own `name`, else its title cut to one line. */
export function parsePlanNames(text: string): Record<string, string> {
  try {
    const p = JSON.parse(text) as { tickets?: Array<{ id?: unknown; name?: unknown; title?: unknown }> };
    const out: Record<string, string> = {};
    for (const t of Array.isArray(p.tickets) ? p.tickets : []) {
      const name = typeof t?.name === 'string' ? t.name : typeof t?.title === 'string' ? shortenTitle(t.title) : '';
      if (typeof t?.id === 'string' && name) out[t.id] = name;
    }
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
  /** Absent = answered by a daemon older than these states. */
  ci?: number;
  waiting?: number;
  parked: number;
  retried: number;
  errors: number;
  passes: number;
  end: Board['end'];
  /** Absent = answered by a daemon older than the timeline. */
  timing?: FanoutLoopTiming;
  /** The finished Boucles that started before this one, oldest first (host side only). */
  past?: PastFanoutLoop[];
  /** What happened, oldest first, and the tickets' short names (host side only, not in the sidebar's poll). Absent = answered by a daemon older than the story. */
  story?: StoryItem[];
  names?: Record<string, string>;
}

const ORDER: Record<TicketState, number> = { coding: 0, fixing: 1, review: 2, ci: 3, approved: 4, waiting: 5, planned: 6, parked: 7, merged: 8, dropped: 9 };

/** The dashboard: rows sorted by what needs looking at (ORDER), stable inside a state, with the tiles' counts. */
export function boardView(b: Board, titles: Record<string, string>): BoardView {
  const fixes = followUpNames(b.order, titles);
  const rows = b.order.map((id, i) => ({ r: { ...b.rows[id], title: titles[id] ?? fixes[id] ?? '' }, i })).sort((a, c) => ORDER[a.r.state] - ORDER[c.r.state] || a.i - c.i).map((x) => x.r);
  const n = (s: TicketState): number => rows.filter((r) => r.state === s).length;
  return { rows, total: rows.length, merged: n('merged'), inReview: n('review'), inProgress: n('coding') + n('fixing'), ci: n('ci'), waiting: n('waiting'), parked: n('parked'), retried: b.retried, errors: b.errors, passes: b.passes, end: b.end, timing: b.timing };
}

/** #977 — the Boucle's phase on its workspace's row: `deferred` (waits for its conditions) / `running` (N/M merged) / `done` (the journal said its end) / `stopped` (the process is gone, no end said). */
export interface FanoutLoopPhase { kind: 'deferred' | 'running' | 'done' | 'stopped'; text: string; /** the tickets already merged: the sidebar folds their rows into one line */ merged?: string[] }

/** The phase, read from the run's JOURNAL (the folded board) + whether the command process lives. null = no journal = no Boucle: the row stays what it is today. The log and the process record never decide it. */
export function fanoutLoopPhase(b: Board | null, running: boolean, o: { utc?: boolean } = {}): FanoutLoopPhase | null {
  if (!b) return null;
  const ids = b.order.filter((id) => b.rows[id].state === 'merged');
  const merged = ids.length ? { merged: ids } : {}; // kept past the end: a paused or killed Boucle's merged rows stay folded
  if (b.end) return { kind: 'done', ...merged, text: `terminée — ${b.end.exit !== null && b.end.exit !== 0 ? `exit ${b.end.exit}: ` : ''}${b.end.reason.slice(0, 90) || 'terminée'}` };
  if (!running) return { kind: 'stopped', ...merged, text: 'arrêtée' };
  const d = b.deferred;
  if (d && !d.released) return { kind: 'deferred', text: `différée — ${waitingText(d, { dateHeld: d.dateHeld, open: d.open }, o) || 'conditions'}` };
  // The plan's own tickets, then the follow-ups the loop opened on merged ones: a total that grows on its own reads as a mistake.
  const count = (list: string[]): string => `${list.filter((id) => ids.includes(id)).length}/${list.length}`;
  const planned = b.order.filter((id) => !followUpRoot(id));
  const fixes = b.order.filter((id) => followUpRoot(id));
  return { kind: 'running', ...merged, text: b.order.length > 0 ? `en cours — ${count(planned)} fusionnés${fixes.length ? ` · corrections ${count(fixes)}` : ''}` : 'en cours — démarrage' };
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
  phase: FanoutLoopPhase | null;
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
