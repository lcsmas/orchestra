// Slack bot (#817): the time the last demande slack ARRIVED, kept in a one-number file so Settings can tell a lost mention from a
// broken setup. Electron-free (dir injected) so node --test drives the real file ops, like acces-mobile-token.ts.

import fs from 'node:fs';
import path from 'node:path';

export function lastDemandeFileIn(dir: string): string {
  return path.join(dir, 'last-demande.json');
}

/** ms epoch of the last demande, or null when none was recorded (or the file is unreadable / malformed). */
export function readLastDemandeIn(dir: string): number | null {
  try {
    const v = (JSON.parse(fs.readFileSync(lastDemandeFileIn(dir), 'utf8')) as { at?: unknown }).at;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

/** Record a demande's arrival (atomic tmp + rename). Never throws: a full disk must not fail the demande it only annotates. */
export function recordLastDemandeIn(dir: string, at: number): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.last-demande.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ at }) + '\n');
    fs.renameSync(tmp, lastDemandeFileIn(dir));
  } catch {
    /* annotation only */
  }
}
