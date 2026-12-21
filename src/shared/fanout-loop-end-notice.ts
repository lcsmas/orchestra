// #1014 — the Avis de fin de boucle: when a Boucle stops for good, the workspace that launched it (its parent, `coordinatorOf(boucle)`, nobody else) gets ONE `status` mail on the bus, filed in the parent's run — the ordinary Réveil delivers it.
// Sent from the HOST at the one point every end goes through (`endRunMembers`), from the dead-loop reaper, from the archive / delete of a running Boucle, and from the CLI for a `fanout run` refused before any loop exists. A pause (exit 4) is no end.
// Once per end: `<run>/end-notice.json` records that this end was told (any outcome); the loop and the CLI clear it when a run starts again, so a relaunch that ends again sends a new one. The journal says what happened (`end-notice`).
import fs from 'node:fs';
import path from 'node:path';
import { appendEvent, eventsFile } from './fanout-loop-events.ts';
import { readDeferred } from './fanout-loop-deferred.ts';
import { readLoopState } from './fanout-loop-side.ts';
import { stateFile } from './fanout-state.ts';

/** How the Boucle ended, as the host knows it. */
export type EndHow =
  | { kind: 'exit'; exit: number | null; reason: string }
  | { kind: 'loop-dead'; reason: string; /** a Boucle différée: nothing of the vague had started */ waiting?: boolean }
  | { kind: 'stopped'; by: 'archived' | 'deleted'; waiting?: boolean }
  | { kind: 'refused'; reason: string };

export type NoticeOutcome = 'sent' | 'no-recipient' | 'already' | 'failed';

export interface EndNoticeDeps {
  home: string;
  now: () => string;
  /** The live workspace that launched the Boucle (its parent); null = none (launched by the human, detached, parent archived / deleted). */
  parentOf: (run: string) => string | null;
  /** One `status` mail from `sender` (the Boucle) to `to`, filed in the recipient's run. Throws when it cannot be sent. */
  post: (i: { to: string; sender: string; body: string }) => void;
  log?: (line: string) => void;
}

/** `<run>/end-notice.json`. */
export const endNoticeFile = (home: string, run: string): string => path.join(path.dirname(stateFile(home, run)), 'end-notice.json');
export interface EndNoticeMark { at: string; outcome: 'sent' | 'no-recipient'; to: string | null }
export function readEndNotice(home: string, run: string): EndNoticeMark | null {
  try { const m = JSON.parse(fs.readFileSync(endNoticeFile(home, run), 'utf8')) as Partial<EndNoticeMark>; return typeof m.at === 'string' ? { at: m.at, outcome: m.outcome === 'no-recipient' ? 'no-recipient' : 'sent', to: typeof m.to === 'string' ? m.to : null } : null; } catch { return null; }
}
/** A run starts again: its next end is a new end. Never throws. */
export function clearEndNotice(home: string, run: string): void { try { fs.rmSync(endNoticeFile(home, run), { force: true }); } catch { /* nothing to clear */ } }
function writeEndNotice(home: string, run: string, m: EndNoticeMark): void {
  const file = endNoticeFile(home, run);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(m)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const clip = (s: string, n: number): string => { const x = s.replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };

/** Line 1 — how it ended. */
export function howText(how: EndHow): string {
  switch (how.kind) {
    case 'refused': return `refused before it started (${clip(how.reason, 300)})`;
    case 'stopped': return how.waiting ? `stopped by the human (${how.by}) while still waiting for its conditions — nothing of the vague had started` : `stopped by the human (${how.by}) before the end of the vague`;
    case 'loop-dead': return how.waiting ? `its loop died while waiting for its conditions (${clip(how.reason, 160)}) — nothing of the vague had started` : `its loop died (${clip(how.reason, 160)}) — the host ended the run`;
    case 'exit':
      if (how.exit === 0) return 'every ticket merged';
      if (how.exit === 3) return 'ended with at least one parked ticket';
      if (how.exit === 2) return `refused${how.reason ? ` (${clip(how.reason, 300)})` : ''}`;
      if (how.exit === 1) return `could not run to the end${how.reason ? ` (${clip(how.reason, 300)})` : ''}`;
      return `ended${how.exit === null ? '' : ` (exit ${how.exit})`}${how.reason ? `: ${clip(how.reason, 200)}` : ''}`;
  }
}

/** The three lines of the notice: how it ended · the tickets merged and parked · where the detail is. */
export function noticeBody(run: string, how: EndHow, state: { merged: string[]; parked: Array<{ ticket: string; reason: string }> } | null): string {
  const l1 = `Boucle ${run} ended: ${howText(how)}.`;
  const l2 = !state || (!state.merged.length && !state.parked.length)
    ? (how.kind === 'exit' && how.exit === 0 ? 'Tickets: none recorded.' : 'No ticket merged or parked.')
    : `Merged ${state.merged.length}${state.merged.length ? ` (${state.merged.join(', ')})` : ''} · parked ${state.parked.length}${state.parked.length ? ` (${state.parked.map((p) => `${p.ticket}: ${clip(p.reason, 80)}`).join('; ')})` : ''}.`;
  return `${l1}\n${l2}\nDetail: orchestra fanout audit ${run}`;
}

/** What the run's state says of its tickets (null = no state: nothing started / refused before any). */
export function ticketsOf(home: string, run: string): { merged: string[]; parked: Array<{ ticket: string; reason: string }> } | null {
  let st;
  try { st = readLoopState(home, run); } catch { return null; }
  if (!st) return null;
  const merged: string[] = [], parked: Array<{ ticket: string; reason: string }> = [];
  for (const [id, t] of Object.entries(st.tickets)) { if (t.status === 'merged') merged.push(id); else if (t.status === 'parked') parked.push({ ticket: id, reason: t.parked?.reason ?? '' }); }
  return { merged, parked };
}

/** Tell the launcher this Boucle ended — ONCE per end. Never throws (an end is never held up by its notice). Journals `end-notice` (outcome `sent` / `no-recipient` / `failed`), records the mark so the next call for the same end is `already`. */
export function sendEndNotice(deps: EndNoticeDeps, run: string, how: EndHow): NoticeOutcome {
  try {
    if (readEndNotice(deps.home, run)) return 'already';
    const at = deps.now();
    const to = deps.parentOf(run);
    const journal = (outcome: string, extra: Record<string, string | number | boolean> = {}): void => { try { appendEvent(eventsFile(deps.home, run), { kind: 'end-notice', reason: outcome, outcome, how: how.kind, ...(to ? { to } : {}), ts: at, pass: null, step: 'notice', ...extra }, true); } catch { /* the journal is evidence, not a gate */ } };
    if (!to) {
      writeEndNotice(deps.home, run, { at, outcome: 'no-recipient', to: null });
      journal('no-recipient');
      deps.log?.(`fanout run ${run}: ended (${how.kind}) — no launcher to tell`);
      return 'no-recipient';
    }
    try { deps.post({ to, sender: run, body: noticeBody(run, how, ticketsOf(deps.home, run)) }); } catch (e) {
      journal('failed', { error: e instanceof Error ? e.message : String(e) });
      deps.log?.(`fanout run ${run}: the end notice to ${to} could not be sent (${e instanceof Error ? e.message : String(e)})`);
      return 'failed'; // no mark: the next look at this end (the reaper) tries again
    }
    writeEndNotice(deps.home, run, { at, outcome: 'sent', to });
    journal('sent');
    deps.log?.(`fanout run ${run}: end notice sent to ${to}`);
    return 'sent';
  } catch (e) { deps.log?.(`fanout run ${run}: end notice failed (${e instanceof Error ? e.message : String(e)})`); return 'failed'; }
}

/** The human archived / deleted the workspace of a Boucle (its command is stopped, the loop never runs its own end). Told only when the command was RUNNING — a finished Boucle told its own end, a paused one has none — and only for a run a loop has led (its directory exists). */
export function noticeStopped(deps: EndNoticeDeps, run: string, i: { by: 'archived' | 'deleted'; wasRunning: boolean }): NoticeOutcome | null {
  try {
    if (!i.wasRunning || !fs.existsSync(path.dirname(stateFile(deps.home, run)))) return null;
    const st = readLoopState(deps.home, run);
    if (st?.loop.ended) return null; // the loop ended it and said so
    let waiting = false;
    if (!st) { try { const d = readDeferred(deps.home, run); waiting = !!d && !d.released; } catch { /* unreadable: said as a plain stop */ } }
    return sendEndNotice(deps, run, { kind: 'stopped', by: i.by, ...(waiting ? { waiting: true } : {}) });
  } catch { return null; }
}
