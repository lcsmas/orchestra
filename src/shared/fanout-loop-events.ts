// The Boucle's typed event journal: ONE JSON line per decision in `<fanout dir>/<run>/events.jsonl` (next to state.json), append-only. The prose log stays as it is; every site that writes a log line passes its event in the SAME call
// (`ctx.did(line, ev)` / `ctx.note(line, ev)` — the type refuses a call without one, and fanout-loop-events.test.ts enumerates the sites). No secrets, no prompt text: ids, heads (12), codes and short reasons only.
import fs from 'node:fs';
import path from 'node:path';
import { stateFile } from './fanout-state.ts';

export const EVENT_KINDS = [
  'plan', 'start', 'order', 'wake', 'wake-outcome', 'reorder', 'escalate', 'ladder', 'reread', 'replace', 'review-brief', 'record', 'criteria', 'criteria-map', 'criteria-run', 'criteria-ci', 'containers', 'approval-held', 'approval-carried',
  'point-open', 'point-settle', 'point-decide', 'contract-point', 'follow-up', 'recheck', 'drop', 'hold', 'release-hold', 'deadlock-break',
  'deliver-refused', 'merge', 'adopt', 'pause', 'lift', 'park', 'unpark', 'reopen', 'pr-open', 'head', 'nominate',
  'mail', 'answer', 'choice', 'idle', 'idle-read', 'deliver', 'working', 'delivery-wait', 'receipt', 'refusal', 'subagent-model-refused', 'ci-rerun', 'ci-missing', 'flaky', 'start-check', 'stall-wait-start', 'stall-wait-end', 'deferred', 'pass', 'skip', 'error', 'diverge', 'state', 'end', 'command',
] as const;
/** #756 — the kinds the HOST writes into the journal (the Reprise: `pause-record` per lifted Pause, `resume-turn` per member it restarted; #1014: `end-notice` per Avis de fin de boucle): not emitted by a loop step, so outside the loop-site enumeration. */
export const HOST_EVENT_KINDS = ['pause-record', 'resume-turn', 'end-notice'] as const;
export type EventKind = (typeof EVENT_KINDS)[number] | (typeof HOST_EVENT_KINDS)[number];
export type EventValue = string | number | boolean | null | string[] | number[];
/** The fields every reader may rely on, plus any short scalar the kind needs (`count`, `n`, `by`, `code`…). */
export interface EventFields {
  ticket?: string; head?: string; upstream?: string; point?: number | string; rule?: string; actor?: string;
  /** what kind of order: connect | sync | fix | rebase | point | corrections | ci | strict */
  order?: string;
  verdict?: string;
  reason: string;
  [k: string]: EventValue | undefined;
}
export type EventInput = EventFields & { kind: EventKind };
export interface LoopEvent extends EventInput { ts: string; pass: number | null; step: string }

/** A field with one of these names would carry a prompt or a secret: dropped whatever the caller passes. */
export const FORBIDDEN_FIELDS: readonly string[] = ['prompt', 'text', 'body', 'brief', 'message', 'token', 'secret', 'env', 'password', 'key'];
export const EVENT_STR_MAX = 240;
const SECRET = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._~+/=-]{8,}|AKIA[0-9A-Z]{12,})/g;
const clean = (s: string, max = EVENT_STR_MAX): string => { const x = s.replace(SECRET, '[redacted]').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim(); return x.length > max ? `${x.slice(0, max - 1)}…` : x; };
export const head12 = (h: string | null | undefined): string | undefined => (h ? h.slice(0, 12) : undefined);

/** What goes on the line: forbidden fields dropped, strings cleaned and cut, `head` at 12 chars, undefined removed. */
export function sanitizeEvent(e: LoopEvent): LoopEvent {
  const out: Record<string, EventValue> = {};
  for (const [k, v] of Object.entries(e)) {
    if (v === undefined || FORBIDDEN_FIELDS.includes(k)) continue;
    if (typeof v === 'string') out[k] = k === 'head' ? clean(v, 99).slice(0, 12) : clean(v);
    else if (Array.isArray(v)) out[k] = (v as Array<string | number>).slice(0, 40).map((x) => (typeof x === 'string' ? clean(x, 80) : x)) as string[] | number[];
    else out[k] = v;
  }
  return out as unknown as LoopEvent;
}

/** `<fanout dir>/<run>/events.jsonl`. */
export const eventsFile = (home: string, run: string): string => path.join(path.dirname(stateFile(home, run)), 'events.jsonl');

/** Append ONE line (O_APPEND: a single write, so two writers — the loop and a `fanout record` — never interleave inside a line). Returns the line written. */
export function appendEvent(file: string, e: LoopEvent, sync = false): string {
  const line = `${JSON.stringify(sanitizeEvent(e))}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a', 0o600);
  try { fs.writeSync(fd, line); if (sync) fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return line;
}
/** The pass boundary: what the loop wrote this pass is on the disk. */
export function syncEvents(file: string): void {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return; }
  try { fs.fsyncSync(fd); } catch { /* a read-only fd refuses fsync on some filesystems: the writes themselves were whole lines */ } finally { fs.closeSync(fd); }
}

/** Best effort from a verb (`fanout record`, `open-point`, `choice`, `state set`): the verb's own result never depends on the journal. */
export function journalFromVerb(home: string, run: string, step: string, e: EventInput, now: string): void {
  try { appendEvent(eventsFile(home, run), { ...e, ts: now, pass: null, step }, true); } catch { /* the journal is evidence, not a gate */ }
}

/** Read the journal back: every well-formed line, in file order; `bad` counts the lines that do not parse (a torn last line after a kill). */
export function readEvents(file: string): { events: LoopEvent[]; bad: number } {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { events: [], bad: 0 }; throw e; }
  const events: LoopEvent[] = [];
  let bad = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { const o = JSON.parse(line) as LoopEvent; if (o && typeof o === 'object' && typeof o.kind === 'string' && typeof o.ts === 'string') events.push(o); else bad++; } catch { bad++; }
  }
  return { events, bad };
}

/** Marks a log-only site whose decision is journaled by ANOTHER call of the same pass (said in a comment next to it): the enumeration test lists every use. */
export const DUP: unique symbol = Symbol('journaled-elsewhere');
export type EventOrDup = EventInput | typeof DUP;
