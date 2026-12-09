// #823 — the live wake signal of the Boucle: « did something arrive for this run since the pass began? » = (a) a bus message addressed to the coordinator (`mailSeq` — the highest sequence for the reader, read-only), (b) a record a MEMBER journaled
// (`fanout record` / `open-point` / `choice` / `state set` append to `<run>/events.jsonl` with `pass: null`; the loop's own lines carry a pass number and never count). The token changes whenever more arrives, so the nap can let a burst settle.
import fs from 'node:fs';
import type { LoopSignal } from './fanout-loop-pass.ts';

export interface LoopSignalDeps {
  /** highest bus sequence of a message for the coordinator in its run (0 = none); a throw = unreadable */
  mailSeq(): number | Promise<number>;
  /** epoch ms at which the oldest message ABOVE `seq` landed (the bus's `created_at`); null = none / unknown */
  mailSince?(seq: number): number | null | Promise<number | null>;
  /** `<fanout dir>/<run>/events.jsonl` */
  journalFile: string;
}

/** The member records in `text` (`"pass":null` lines), with the time of the first; an unfinished last line (a write in flight) is not counted yet. */
export function memberRecordsOf(text: string): { n: number; firstAt: number | null } {
  let n = 0, firstAt: number | null = null;
  const lines = text.split('\n');
  if (!text.endsWith('\n')) lines.pop();
  for (const l of lines) {
    if (!l.includes('"pass":null')) continue;
    try { const e = JSON.parse(l) as { pass?: unknown; ts?: unknown }; if (e.pass === null) { n++; const t = typeof e.ts === 'string' ? Date.parse(e.ts) : NaN; if (firstAt === null && Number.isFinite(t)) firstAt = t; } } catch { /* not a record */ }
  }
  return { n, firstAt };
}
export const memberRecordsIn = (text: string): number => memberRecordsOf(text).n;

export function createLoopSignal(d: LoopSignalDeps): LoopSignal {
  let mail = 0, size = 0, firstAt: number | null = null;
  const sizeNow = (): number => { try { return fs.statSync(d.journalFile).size; } catch { return 0; } };
  const tail = (from: number): string => { try { const fd = fs.openSync(d.journalFile, 'r'); try { const len = fs.fstatSync(fd).size - from; if (len <= 0) return ''; const b = Buffer.alloc(Math.min(len, 1 << 20)); fs.readSync(fd, b, 0, b.length, from); return b.toString('utf8'); } finally { fs.closeSync(fd); } } catch { return ''; } };
  return {
    async mark() { mail = await d.mailSeq(); size = sizeNow(); firstAt = null; },
    async changed() {
      const m = await d.mailSeq();
      const now = sizeNow();
      const rec = now > size ? memberRecordsOf(tail(size)) : { n: 0, firstAt: null };
      const parts: string[] = [];
      const times: number[] = [];
      if (m > mail) { parts.push(`mail #${m}`); const t = await d.mailSince?.(mail); if (typeof t === 'number') times.push(t); }
      if (rec.n > 0) { parts.push(`${rec.n} record${rec.n > 1 ? 's' : ''} of a member`); if (rec.firstAt !== null) times.push(rec.firstAt); }
      firstAt = times.length ? Math.min(...times) : null;
      return parts.length ? parts.join(' + ') : null;
    },
    since() { return firstAt; },
  };
}
