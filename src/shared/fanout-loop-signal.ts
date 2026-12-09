// #823 — the live wake signal of the Boucle: « did something arrive for this run since the pass began? » = (a) a bus message addressed to the coordinator (`mailSeq` — the highest sequence for the reader, read-only), (b) a record a MEMBER journaled
// (`fanout record` / `open-point` / `choice` / `state set` append to `<run>/events.jsonl` with `pass: null`; the loop's own lines carry a pass number and never count). The token changes whenever more arrives, so the nap can let a burst settle.
import fs from 'node:fs';
import type { LoopSignal } from './fanout-loop-pass.ts';

export interface LoopSignalDeps {
  /** highest bus sequence of a message for the coordinator in its run (0 = none); a throw = unreadable */
  mailSeq(): number | Promise<number>;
  /** `<fanout dir>/<run>/events.jsonl` */
  journalFile: string;
}

/** How many lines of `text` are a member's record (`"pass":null`); an unfinished last line (a write in flight) is not counted yet. */
export function memberRecordsIn(text: string): number {
  let n = 0;
  const lines = text.split('\n');
  if (!text.endsWith('\n')) lines.pop();
  for (const l of lines) { if (!l.includes('"pass":null')) continue; try { if ((JSON.parse(l) as { pass?: unknown }).pass === null) n++; } catch { /* not a record */ } }
  return n;
}

export function createLoopSignal(d: LoopSignalDeps): LoopSignal {
  let mail = 0, size = 0;
  const sizeNow = (): number => { try { return fs.statSync(d.journalFile).size; } catch { return 0; } };
  const tail = (from: number): string => { try { const fd = fs.openSync(d.journalFile, 'r'); try { const len = fs.fstatSync(fd).size - from; if (len <= 0) return ''; const b = Buffer.alloc(Math.min(len, 1 << 20)); fs.readSync(fd, b, 0, b.length, from); return b.toString('utf8'); } finally { fs.closeSync(fd); } } catch { return ''; } };
  return {
    async mark() { mail = await d.mailSeq(); size = sizeNow(); },
    async changed() {
      const m = await d.mailSeq();
      const now = sizeNow();
      const records = now > size ? memberRecordsIn(tail(size)) : 0;
      const parts: string[] = [];
      if (m > mail) parts.push(`new mail (#${m})`);
      if (records > 0) parts.push(`${records} record${records > 1 ? 's' : ''} of a member`);
      return parts.length ? parts.join(' + ') : null;
    },
  };
}
