// #788 — the end of a run, on the HOST's side: `endRunMembers` (the host op `end` and the reaper both call it: archive every LIVE member recorded in the run's state — transcript and branch stay — then mark the run ended on the bus) and `reapDeadLoops`
// (a loop that was killed — SIGKILL, a reboot, the app quit — never ran its own release: a run whose loop stopped beating for `LOOP_DEAD_MS` and is neither paused nor ended is ended here, at app start and every 10 min).
import fs from 'node:fs';
import path from 'node:path';
import type { EndedMember, ForgePort } from './fanout-loop-ports.ts';
import { closeRunPrs, type CloseResult } from './fanout-loop-close-prs.ts';
import { appendEvent, eventsFile } from './fanout-loop-events.ts';
import { readBeat, readLoopState, updateLoopState, withLoop } from './fanout-loop-side.ts';
import { pausedOf, stateFile } from './fanout-state.ts';
import { readEndNotice, type EndHow } from './fanout-loop-end-notice.ts';
import { readDeferred } from './fanout-loop-deferred.ts';

export interface EndRunDeps {
  home: string;
  /** exists and not archived */
  isLive: (id: string) => boolean;
  archive: (id: string) => Promise<void>;
  transcriptDirOf?: (id: string) => string | null;
  /** mark the run ended on the bus (the wake sweep reads it); absent = not marked (the members are still archived) */
  closeRun?: (run: string) => void;
  /** #1014 — the Avis de fin de boucle: tell the Boucle's launcher how it ended (once per end; never throws). Absent = nobody is told. */
  notice?: (run: string, how: EndHow) => void;
}

/** Every implementer / reviewer the run's state records, with its role and ticket. */
export function membersOfRun(home: string, run: string): Map<string, { role: 'implementer' | 'reviewer'; ticket: string }> {
  const who = new Map<string, { role: 'implementer' | 'reviewer'; ticket: string }>();
  for (const [ticket, t] of Object.entries(readLoopState(home, run)?.tickets ?? {})) {
    if (t.implementer) who.set(t.implementer, { role: 'implementer', ticket });
    for (const r of [t.review?.reviewer?.id, ...(t.review?.briefs ?? []).map((b) => b.reviewer)]) if (r && !who.has(r)) who.set(r, { role: 'reviewer', ticket });
  }
  return who;
}

/** #788 rule 1 — stop every member of the run (a member the host could not archive is reported STILL LIVE), then close the run on the bus, then tell the Boucle's launcher (#1014, `how`). */
export async function endRunMembers(run: string, deps: EndRunDeps, how?: EndHow): Promise<{ members: EndedMember[]; closed: boolean }> {
  const members: EndedMember[] = [];
  for (const [ws, w] of membersOfRun(deps.home, run)) {
    let archived = false;
    if (deps.isLive(ws)) { try { await deps.archive(ws); archived = true; } catch { /* still live: said in `live` below */ } }
    members.push({ ws, role: w.role, ticket: w.ticket, dir: deps.transcriptDirOf?.(ws) ?? null, archived, live: deps.isLive(ws) });
  }
  let closed = false;
  if (deps.closeRun) { try { deps.closeRun(run); closed = true; } catch { /* the members are archived: nothing can be woken */ } }
  if (how && deps.notice) { try { deps.notice(run, how); } catch { /* an end is never held up by its notice */ } } // #1014: the ONE point every end goes through
  return { members, closed };
}

/** A loop that has not beaten for this long, with no exit and no pause, is dead (the loop beats every pass and every minute). */
export const LOOP_DEAD_MS = 10 * 60_000;
/** How often the host looks (and once at app start). */
export const LOOP_REAP_EVERY_MS = 10 * 60_000;

export interface ReapDeps extends EndRunDeps {
  now: () => number; deadMs?: number; log?: (line: string) => void;
  /** #788 follow-up: the forge of the run's repository (the host's `gh`); the dead loop's open PRs are closed through it. Absent / null = not closed (said in the journal). */
  forgeOf?: (run: string, repo: string | null) => Pick<ForgePort, 'prState' | 'close'> | null;
}
export interface Reaped { run: string; silentMs: number; members: EndedMember[]; closed: boolean; prs?: CloseResult }

/** #788 rule (killed loop) — end every run whose loop died: a beat exists (a loop led it), it is older than `deadMs`, the loop did not exit on purpose (`paused`), the run is not already ended and its state is not paused. Journal `end` / `release` (reason `loop-dead`), `loop.json` `ended` (the audit counts what the members did after it). Idempotent: the `ended` mark makes the next look skip it. */
export async function reapDeadLoops(deps: ReapDeps): Promise<Reaped[]> {
  const out: Reaped[] = [];
  const root = path.dirname(path.dirname(stateFile(deps.home, 'x')));
  let runs: string[] = [];
  try { runs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return out; }
  for (const run of runs) {
    try {
      const beat = readBeat(deps.home, run);
      if (!beat || beat.paused) continue;
      const st = readLoopState(deps.home, run);
      if (!st) { // #1014: a Boucle différée killed while it waited has a beat and a `deferred.json` but no state yet — told once (the mark), nothing to release, the bus run left open (a relaunch has no `begin` to reopen it)
        const silent = deps.now() - Date.parse(beat.at);
        const d = silent < (deps.deadMs ?? LOOP_DEAD_MS) ? null : readDeferred(deps.home, run);
        if (!d || d.released || readEndNotice(deps.home, run)) continue;
        const r0 = await endRunMembers(run, { ...deps, closeRun: undefined }, { kind: 'loop-dead', reason: `no beat for ${Math.round(silent / 60_000)} min`, waiting: true });
        deps.log?.(`fanout run ${run}: its loop stopped beating ${Math.round(silent / 60_000)} min ago while it waited for its conditions — run ended`);
        out.push({ run, silentMs: silent, ...r0 });
        continue;
      }
      if (!st || st.loop.ended || pausedOf(st)) continue;
      const silentMs = deps.now() - Date.parse(beat.at);
      if (!(silentMs >= (deps.deadMs ?? LOOP_DEAD_MS))) continue;
      const r = await endRunMembers(run, deps, { kind: 'loop-dead', reason: `no beat for ${Math.round(silentMs / 60_000)} min` });
      const at = new Date(deps.now()).toISOString();
      const left = r.members.filter((m) => m.live).map((m) => m.ws);
      try { appendEvent(eventsFile(deps.home, run), { kind: 'end', phase: 'release', reason: `loop-dead: no beat for ${Math.round(silentMs / 60_000)} min`, exit: -1, members: r.members.length, released: r.members.filter((m) => m.archived).map((m) => m.ws), left, ts: at, pass: null, step: 'reaper' }, true); } catch { /* the journal is evidence, not a gate */ }
      updateLoopState(deps.home, run, (cur) => withLoop(cur!, { ...cur!.loop, ended: { at, exit: -1, members: r.members.map((m) => ({ ws: m.ws, role: m.role, ticket: m.ticket, dir: m.dir, live: m.live })) } }));
      deps.log?.(`fanout run ${run}: its loop stopped beating ${Math.round(silentMs / 60_000)} min ago — run ended, ${r.members.filter((m) => m.archived).length} member(s) released${left.length ? `, STILL LIVE: ${left.join(', ')}` : ''}`);
      const forge = deps.forgeOf?.(run, st.repo ?? null) ?? null; // #788 follow-up: the dead loop's unmerged PRs are closed too (comment names the run + `loop-dead`; branches stay)
      let prs: CloseResult | undefined;
      if (forge) {
        prs = await closeRunPrs({ home: deps.home, run, at, forge, step: 'reaper' }, -1, `loop-dead: no beat for ${Math.round(silentMs / 60_000)} min`);
        if (prs.closed.length || prs.failed.length) deps.log?.(`fanout run ${run}: ${prs.closed.length} open PR(s) closed, branches kept${prs.failed.length ? `; COULD NOT CLOSE ${prs.failed.map((f) => `#${f.n}`).join(', ')}` : ''}`);
      }
      out.push({ run, silentMs, ...r, ...(prs ? { prs } : {}) });
    } catch (e) { deps.log?.(`fanout run ${run}: the reaper could not look at it (${e instanceof Error ? e.message : String(e)})`); }
  }
  return out;
}
