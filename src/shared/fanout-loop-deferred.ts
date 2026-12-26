// #977 — the Boucle DIFFÉRÉE: `fanout run --not-before <date> --after-closed <issue,…>` waits for its conditions BEFORE the vague exists (no plan agent, no member, no PR), journals each check, and starts the vague when every one holds.
// The conditions live in the run directory (`<run>/deferred.json`, next to state.json — the state does not exist yet while it waits): a killed loop restarted with or without the flags resumes the SAME wait; a release is recorded, never re-waited.
import fs from 'node:fs';
import path from 'node:path';
import { SeatRefusal, stateFile } from './fanout-state.ts';
import { appendEvent, eventsFile } from './fanout-loop-events.ts';
import type { ForgePort } from './fanout-loop-ports.ts';

/** How often the conditions are read (the date is acted on the moment it is reached, not at the next check). */
export const DEFER_CHECK_MS = 5 * 60_000;

export interface Deferral { notBefore: string | null; afterClosed: number[]; since: string; released?: string }

export const deferredFile = (home: string, run: string): string => path.join(path.dirname(stateFile(home, run)), 'deferred.json');

export function readDeferred(home: string, run: string): Deferral | null {
  let raw: string;
  try { raw = fs.readFileSync(deferredFile(home, run), 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
  try {
    const o = JSON.parse(raw) as Partial<Deferral>;
    if (typeof o.since !== 'string' || !Array.isArray(o.afterClosed) || (o.notBefore !== null && typeof o.notBefore !== 'string')) throw new Error('shape');
    return { notBefore: o.notBefore ?? null, afterClosed: o.afterClosed.map(Number), since: o.since, ...(typeof o.released === 'string' ? { released: o.released } : {}) };
  } catch { throw new SeatRefusal('run-deferred-unreadable', `${deferredFile(home, run)} is not a readable deferral: refusing to start a vague on conditions it cannot read`); }
}
export function writeDeferred(home: string, run: string, d: Deferral): void {
  const file = deferredFile(home, run);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(d, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** `--not-before`: `YYYY-MM-DD[ T]HH:MM[:SS][Z|±hh:mm]` → the UTC ISO instant. No zone = the computer's local time (a date alone = local midnight). */
export function parseNotBefore(s: string): string {
  const v = s.trim();
  const bad = (): never => { throw new SeatRefusal('run-not-before', `--not-before must be a date like "2026-12-21 09:07" or "2026-12-21T09:07:00+01:00" (no zone = this computer's time), got ${JSON.stringify(s.slice(0, 60))}`); };
  if (!DATE_RE.test(v)) return bad();
  const t = Date.parse(v.replace(' ', 'T'));
  return Number.isFinite(t) ? new Date(t).toISOString() : bad();
}
/** `--after-closed`: `965` / `#965,#966` → the sorted, de-duplicated issue numbers of the run's repository. */
export function parseAfterClosed(s: string): number[] {
  const parts = s.split(',').map((x) => x.trim().replace(/^#/, ''));
  if (!parts.length || parts.some((p) => !/^[1-9]\d*$/.test(p))) throw new SeatRefusal('run-after-closed', `--after-closed must be issue numbers of this repository, e.g. 965 or #965,#966 (got ${JSON.stringify(s.slice(0, 60))})`);
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

export { shortDate, waitingText } from './fanout-loop-wait.ts';
import { waitingText } from './fanout-loop-wait.ts';

export interface DeferralInput { home: string; run: string; notBefore?: string; afterClosed?: number[]; now: () => string; log: (line: string) => void }
/** The conditions this start holds: the run's own saved ones (a restart), else the flags' (saved now), else none. A restart with DIFFERENT flags is refused — conditions are never silently replaced. */
export function resolveDeferral(i: DeferralInput, waveExists: boolean): { d: Deferral; resumed: boolean } | null {
  const asked = { notBefore: i.notBefore ?? null, afterClosed: [...new Set(i.afterClosed ?? [])].sort((a, b) => a - b) };
  const hasAsk = asked.notBefore !== null || asked.afterClosed.length > 0;
  const saved = readDeferred(i.home, i.run);
  if (saved) {
    if (hasAsk && (saved.notBefore !== asked.notBefore || saved.afterClosed.join(',') !== asked.afterClosed.join(','))) {
      throw new SeatRefusal('run-deferred-changed', `run ${i.run} already holds ${waitingText(saved, { dateHeld: false, open: saved.afterClosed }) || 'conditions'} (since ${saved.since}): the flags name other conditions — drop them to resume that wait, or use a fresh run`);
    }
    return { d: saved, resumed: true };
  }
  if (!hasAsk) return null;
  if (waveExists) { i.log(`--not-before / --after-closed ignored: the vague of run ${i.run} already exists (it was started without a wait)`); return null; }
  const d: Deferral = { ...asked, since: i.now() };
  writeDeferred(i.home, i.run, d);
  return { d, resumed: false };
}

/** Hold until every condition holds. Journals `deferred` start / check (each) / release. Never touches the fleet or the git port: nothing of the vague exists while this runs. */
export async function awaitDeferral(i: { home: string; run: string; d: Deferral; resumed: boolean; forge: ForgePort; now: () => string; sleep: (ms: number) => Promise<void>; log: (line: string) => void; checkMs?: number }): Promise<void> {
  const { d } = i;
  const file = eventsFile(i.home, i.run);
  if (d.afterClosed.length && !i.forge.issueState) throw new SeatRefusal('run-after-closed', 'this forge cannot read an issue: --after-closed would never be met, so the run does not start');
  const conditions = waitingText(d, { dateHeld: false, open: d.afterClosed }) || 'none';
  try { appendEvent(file, { kind: 'deferred', ts: i.now(), pass: null, step: 'deferred', phase: 'start', reason: i.resumed ? 'resumed' : 'conditions', ...(d.notBefore ? { notBefore: d.notBefore } : {}), afterClosed: d.afterClosed, since: d.since, resumed: i.resumed }, true); } catch { /* the journal is evidence, not a gate */ }
  i.log(`deferred: ${i.resumed ? 'resuming the wait' : 'waiting'} for ${conditions} (checked every ${Math.round((i.checkMs ?? DEFER_CHECK_MS) / 60_000)} min; nothing of the vague starts before)`);
  for (;;) {
    const nowMs = Date.parse(i.now());
    const dateHeld = d.notBefore === null || nowMs >= Date.parse(d.notBefore);
    const open: number[] = [], unreadable: number[] = [];
    for (const n of d.afterClosed) {
      let st: 'open' | 'closed' | null = null;
      try { st = await i.forge.issueState!(n); } catch { st = null; }
      if (st === null) unreadable.push(n);
      if (st !== 'closed') open.push(n);
    }
    if (dateHeld && open.length === 0) {
      const waitedMs = Math.max(0, nowMs - Date.parse(d.since));
      try { appendEvent(file, { kind: 'deferred', ts: i.now(), pass: null, step: 'deferred', phase: 'release', reason: 'conditions-held', waitedMs, since: d.since }, true); } catch { /* the journal is evidence, not a gate */ }
      writeDeferred(i.home, i.run, { ...d, released: i.now() });
      i.log(`deferred: every condition holds after ${Math.round(waitedMs / 60_000)} min — the vague starts`);
      return;
    }
    const waiting = waitingText(d, { dateHeld, open });
    try { appendEvent(file, { kind: 'deferred', ts: i.now(), pass: null, step: 'deferred', phase: 'check', reason: 'waiting', dateHeld, open, ...(unreadable.length ? { unreadable } : {}), waiting }, true); } catch { /* the journal is evidence, not a gate */ }
    i.log(`deferred: still waiting for ${waiting}`);
    const untilDate = !dateHeld && d.notBefore ? Math.max(0, Date.parse(d.notBefore) - nowMs) : Infinity;
    await i.sleep(Math.max(1000, Math.min(i.checkMs ?? DEFER_CHECK_MS, untilDate)));
  }
}
