// #788 rule 4 — what the members of a run did AFTER its end: the tokens and the turns of each recorded member (its transcript directory, named by the host at the release) past the instant the loop released them. The rule makes it 0.
// PURE over file texts (the verb reads the disk): a transcript row carries an ISO `timestamp`; a turn = a real prompt row (not a tool result); tokens = the usage of each assistant message, once per `message.id`.
import fs from 'node:fs';
import { transcriptFilesIn } from './fanout-report.ts';

export interface EndedRecord { at: string; exit: number; members: Array<{ ws: string; role: string; ticket: string | null; dir: string | null; live: boolean }> }
export interface AfterEnd {
  at: string; members: number;
  /** members the host reported still live after the release (the rule makes it none) */
  stillLive: string[];
  tokens: number; turns: number;
  byMember: Record<string, { tokens: number; turns: number }>;
  /** members whose transcripts could not be read (no directory named, or none found): unmeasured is never 0 */
  unmeasured: string[];
}

const posNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** One transcript text → the tokens and turns it holds past `afterMs`. `seen` keeps one entry per assistant `message.id` across files (a resumed session copies history into a new file). */
export function afterEndOfText(jsonl: string, afterMs: number, seen: Map<string, number>): { tokens: number; turns: number } {
  let tokens = 0, turns = 0;
  for (const raw of jsonl.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let e: { type?: unknown; timestamp?: unknown; isSidechain?: unknown; message?: { id?: unknown; content?: unknown; usage?: Record<string, unknown> } };
    try { e = JSON.parse(line); } catch { continue; }
    const at = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
    if (!Number.isFinite(at) || at <= afterMs) continue;
    if (e.type === 'assistant' && e.message?.usage) {
      const u = e.message.usage;
      const n = posNum(u.input_tokens) + posNum(u.output_tokens) + posNum(u.cache_read_input_tokens) + posNum(u.cache_creation_input_tokens);
      const key = typeof e.message.id === 'string' ? e.message.id : `anon-${seen.size}`;
      const prev = seen.get(key) ?? 0;
      if (n > prev) { tokens += n - prev; seen.set(key, n); }
    } else if (e.type === 'user' && e.isSidechain !== true) {
      const c = e.message?.content;
      const prompt = typeof c === 'string' ? c.trim().length > 0 : Array.isArray(c) && c.some((b) => (b as { type?: unknown })?.type === 'text');
      if (prompt) turns++;
    }
  }
  return { tokens, turns };
}

export interface AfterEndReaders { files: (dir: string) => string[]; read: (file: string) => string }
export const diskReaders: AfterEndReaders = { files: transcriptFilesIn, read: (f) => fs.readFileSync(f, 'utf8') };

/** The after-end count of a run, from loop.json's `ended`. */
export function afterEndOf(ended: EndedRecord, readers: AfterEndReaders = diskReaders): AfterEnd {
  const afterMs = Date.parse(ended.at);
  const out: AfterEnd = { at: ended.at, members: ended.members.length, stillLive: ended.members.filter((m) => m.live).map((m) => m.ws), tokens: 0, turns: 0, byMember: {}, unmeasured: [] };
  for (const m of ended.members) {
    let files: string[] = [];
    try { files = m.dir ? readers.files(m.dir) : []; } catch { files = []; }
    if (!files.length) { out.unmeasured.push(m.ws); continue; }
    const seen = new Map<string, number>();
    const t = { tokens: 0, turns: 0 };
    let readable = 0;
    for (const f of files) {
      let text: string;
      try { text = readers.read(f); } catch { continue; }
      readable++;
      const r = afterEndOfText(text, afterMs, seen);
      t.tokens += r.tokens; t.turns += r.turns;
    }
    if (!readable) { out.unmeasured.push(m.ws); continue; }
    out.byMember[m.ws] = t; out.tokens += t.tokens; out.turns += t.turns;
  }
  return out;
}
