// #612 — what the pane of a no-agent workspace shows: reads `<home>/noagent/<id>.log` (a bounded TAIL) and, when the workspace owns a fan-out run, its journal `<home>/fanout/<id>/events.jsonl`
// (read INCREMENTALLY: only the bytes appended since the last refresh are folded) + the ticket titles of `plan-accepted.json`. Files only — never GitHub. Parsing: shared/noagent-pane.ts.
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertRunId } from '../shared/fanout-state.ts';
import { LOG_TAIL_BYTES, boardView, fanoutLoopPhase, emptyBoard, filterLog, foldJournal, parsePlanNames, parsePlanTitles, type Board, type LogView, type NoAgentPaneData } from '../shared/noagent-pane.ts';
import { between, type PastFanoutLoop } from '../shared/fanout-loop-timing.ts';
import { followUpNames } from '../shared/space-name.ts';
import type { NoAgentRecord } from '../shared/noagent.ts';

/** A journal bigger than this is folded from its last JOURNAL_MAX bytes (a 3k-line run is ~0.6 MB; this is a runaway guard, not a window the pane expects to hit). */
export const JOURNAL_MAX = 16 * 1024 * 1024;

/** Earlier Boucles the pane compares with, and how long that list is kept (each new one is a whole journal to read). */
export const PAST_MAX = 14;
export const PAST_TTL_MS = 60_000;

interface JournalCache { file: string; offset: number; board: Board; titlesMtime: number; titles: Record<string, string>; names: Record<string, string> }

const statOrNull = (f: string) => fs.stat(f).catch(() => null);

/** The last `bytes` of `file` (or all of it when smaller) and whether it was cut. */
export async function readTail(file: string, bytes = LOG_TAIL_BYTES): Promise<{ text: string; cut: boolean } | null> {
  let fh: fs.FileHandle;
  try { fh = await fs.open(file, 'r'); } catch { return null; }
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    return { text: buf.toString('utf8', 0, bytesRead), cut: start > 0 };
  } finally { await fh.close(); }
}

/** A FINISHED run that merged something, in one line; null = nothing to compare with (running, stopped with no end, nothing merged, unreadable). */
async function summarize(file: string, id: string): Promise<PastFanoutLoop | null> {
  const b = emptyBoard();
  foldJournal(b, await fs.readFile(file, 'utf8'));
  const merged = b.order.filter((t) => b.rows[t].state === 'merged').length;
  if (!b.end || !b.timing.start || merged === 0) return null;
  return { id, start: b.timing.start, ms: between(b.timing.start, b.end.at), tickets: b.order.length, merged };
}

export interface NoAgentPaneReader {
  /** `phaseOnly` (#977, the sidebar's poll): the journal's phase and board, no log read. */
  read(id: string, rec: NoAgentRecord | null, running: boolean, opts?: { phaseOnly?: boolean }): Promise<NoAgentPaneData>;
}

export function createNoAgentPaneReader(home: string, now: () => Date = () => new Date()): NoAgentPaneReader {
  const journals = new Map<string, JournalCache>();
  const summaries = new Map<string, { size: number; mtime: number; run: PastFanoutLoop | null }>(); // a journal that did not move is never read twice
  let past: { at: number; runs: PastFanoutLoop[] } | null = null;

  async function allPast(): Promise<PastFanoutLoop[]> {
    const at = now().getTime();
    if (past && at - past.at < PAST_TTL_MS) return past.runs;
    const root = path.join(home, 'fanout');
    const runs: PastFanoutLoop[] = [];
    for (const id of await fs.readdir(root).catch(() => [] as string[])) {
      const file = path.join(root, id, 'events.jsonl');
      const st = await statOrNull(file);
      if (!st || st.size > JOURNAL_MAX) continue;
      let s = summaries.get(id);
      if (!s || s.size !== st.size || s.mtime !== st.mtimeMs) {
        s = { size: st.size, mtime: st.mtimeMs, run: await summarize(file, id).catch(() => null) };
        summaries.set(id, s);
      }
      if (s.run) runs.push(s.run);
    }
    runs.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    past = { at, runs };
    return runs;
  }

  async function board(id: string, running: boolean): Promise<Pick<NoAgentPaneData, 'board' | 'phase'>> {
    const dir = path.join(home, 'fanout', assertRunId(id));
    const file = path.join(dir, 'events.jsonl');
    const st = await statOrNull(file);
    if (!st || st.size === 0) { journals.delete(id); return { board: null, phase: null }; }
    let c = journals.get(id);
    if (!c || c.file !== file || st.size < c.offset) { c = { file, offset: 0, board: emptyBoard(), titlesMtime: -1, titles: {}, names: {} }; journals.set(id, c); }
    if (st.size > c.offset) {
      const fh = await fs.open(file, 'r');
      try {
        let from = c.offset;
        if (st.size - from > JOURNAL_MAX) from = st.size - JOURNAL_MAX;
        const buf = Buffer.alloc(st.size - from);
        const { bytesRead } = await fh.read(buf, 0, buf.length, from);
        let text = buf.toString('utf8', 0, bytesRead);
        const skipFirst = from > c.offset && from > 0; // jumped into the middle of a line
        const lastNl = text.lastIndexOf('\n');
        // only whole lines are folded; a line the loop is still writing waits for the next refresh
        const whole = lastNl < 0 ? '' : text.slice(0, lastNl + 1);
        const consumed = Buffer.byteLength(whole, 'utf8');
        text = skipFirst ? whole.slice(whole.indexOf('\n') + 1) : whole;
        foldJournal(c.board, text);
        c.offset = from + consumed;
      } finally { await fh.close(); }
    }
    const plan = await statOrNull(path.join(dir, 'plan-accepted.json'));
    if (plan && plan.mtimeMs !== c.titlesMtime) {
      c.titlesMtime = plan.mtimeMs;
      const text = await fs.readFile(path.join(dir, 'plan-accepted.json'), 'utf8').catch(() => '');
      c.titles = parsePlanTitles(text);
      c.names = parsePlanNames(text);
    }
    return { board: boardView(c.board, c.titles), phase: fanoutLoopPhase(c.board, running) }; // #977: the phase is the JOURNAL's + the process's, nothing else
  }

  return {
    async read(id, rec, running, opts) {
      const t = opts?.phaseOnly ? null : await readTail(path.join(home, 'noagent', `${id}.log`));
      const log: LogView = t ? filterLog(t.text, t.cut) : { lines: [], hidden: 0, cut: false };
      let b: Pick<NoAgentPaneData, 'board' | 'phase'> = { board: null, phase: null };
      try {
        b = await board(id, running);
        const c = journals.get(id);
        if (b.board && c && !opts?.phaseOnly) { b.board.story = c.board.story.items; b.board.names = { ...followUpNames(c.board.order, c.names), ...c.names }; }
        const start = b.board?.timing?.start;
        if (b.board && start && !opts?.phaseOnly) b.board.past = (await allPast()).filter((r) => r.id !== id && Date.parse(r.start) < Date.parse(start)).slice(-PAST_MAX);
      } catch { /* an unreadable journal leaves the plain-script view */ }
      return { running, command: rec?.command ?? null, startedAt: rec?.startedAt ?? null, pid: rec?.pid ?? null, now: now().toISOString(), log, ...b };
    },
  };
}
