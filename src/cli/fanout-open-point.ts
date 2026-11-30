// #676 — `orchestra fanout open-point <ticket> --about <other ticket> --text "<the point>"`: a point your ticket leaves OPEN about ANOTHER ticket, written as run state instead of a prose line nobody reads.
// It blocks BOTH tickets (`gate` / `deliver` / the loop: [open-point-unsettled]) until it settles. `--decide <n>=<reason>` closes one by a recorded decision (the loop's fixed rule, or the coordinator's). Rules = src/shared/fanout-open-point.ts.
import { FanoutStateError, SeatRefusal, readState, seatRecordsOn, stateFile, updateState } from '../shared/fanout-state.ts';
import { isVouched, resolveCaller } from '../shared/fanout-caller.ts';
import { answerRecheck, decideOpenPoint, recordOpenPoint } from '../shared/fanout-open-point.ts';
import { assertDecideCaller } from '../shared/fanout-record.ts';
import { journalFromVerb } from '../shared/fanout-loop-events.ts';
import { homeOf, parseArgs, runOf, type FanoutDeps, type RunResult } from './fanout-state.ts';

export const OPEN_POINT_USAGE = `usage: orchestra fanout open-point <ticket> --about <other ticket> --text "<the point>" [--at <sha>] [--run <id>]
       orchestra fanout open-point --decide <n>=<reason> [--run <id>]
       orchestra fanout open-point --recheck <n>=still|gone [--run <id>]
         (#744) the loop asked you to re-run a point you raised about a ticket that has MERGED since (you tested an older head): \`gone\` = it no longer reproduces, the point is withdrawn (listed in the report); \`still\` = it does, a follow-up ticket is opened. Only your ticket's own implementer answers.
         (#676) a point your ticket leaves open ABOUT another ticket — something that ticket must do for yours to be complete. Write it HERE, never in prose: the loop reads it, orders the other ticket's implementer (or, when that
         ticket is already merged, opens a follow-up ticket for it), and \`gate\` / \`deliver\` refuse BOTH tickets ([open-point-unsettled]) until it settles: the reviewer of the other ticket approves a NEW head with the point listed
         in \`fanout record\` "addressed", or it is decided (--decide, listed in the closing report; the coordinator's, or the loop's fixed rule after two unanswered orders).
         --at <sha> (#744) = the head of the other ticket you TESTED; without it the head you were built on is used. A point about a head the other ticket has moved past is refused at once ([open-point-stale]: it names the head you tested and the current one) — re-verify on the current head, raise it again only if it still fails there.
         Under seatRecords=on only <ticket>'s own implementer or recorded reviewer, from its live session (the host vouches), raises it; --decide is the run's coordinator's. The same point twice keeps one number.
         Refusals: [open-point-unknown-ticket] [open-point-self] [open-point-closed] [open-point-bad] [point-text-empty] (under 6 words, or under 15 words with no file path / contract id / criterion number / quoted sentence of the target ticket) [open-point-caller] · --decide: [open-point-unknown] [open-point-reason-blank] [decide-caller].
         Exit 0 recorded (prints "open point <n>") · 2 refused · 1 usage / unreadable.`;

export function runOpenPoint(args: string[], deps: FanoutDeps): RunResult {
  try { return openPoint(args, deps); } catch (e) {
    if (e instanceof SeatRefusal) return { code: 2, stdout: '', stderr: `${e.message}\n` };
    if (e instanceof FanoutStateError) return { code: 1, stdout: '', stderr: `${e.message}\n` };
    throw e;
  }
}

function openPoint(args: string[], deps: FanoutDeps): RunResult {
  if (args[0] === '--help' || args[0] === '-h') return { code: 0, stdout: `${OPEN_POINT_USAGE}\n`, stderr: '' };
  const p = parseArgs(args, ['--run', '--about', '--text', '--decide', '--recheck', '--at'], []);
  const [ticket, ...extra] = p.pos;
  const r = runOf(p, deps, 'use');
  const file = stateFile(homeOf(deps.env), r.run);
  if (!readState(file)) throw new FanoutStateError(`no state at ${file} — pass --run <the coordinator's run id>`);
  if (p.vals['--recheck'] !== undefined) {
    if (ticket || extra.length || p.vals['--about'] !== undefined || p.vals['--text'] !== undefined || p.vals['--decide'] !== undefined) throw new FanoutStateError(OPEN_POINT_USAGE);
    const m = /^([1-9][0-9]*)=(still|gone)$/.exec(p.vals['--recheck']);
    if (!m) throw new FanoutStateError('--recheck expects <n>=still|gone');
    let by: string | null = null;
    updateState(file, (s) => {
      if (!s) throw new FanoutStateError(`no state at ${file}`);
      const caller = resolveCaller(s, deps.env, deps.identity);
      by = caller.id;
      return answerRecheck(s, Number(m[1]), { answer: m[2] as 'still' | 'gone', callerId: caller.id, callerVouched: isVouched(caller), now: deps.now() });
    });
    journalFromVerb(homeOf(deps.env), r.run, 'cli:open-point', { kind: 'recheck', point: Number(m[1]), reason: m[2] === 'gone' ? 'gone' : 'still', ...(by ? { actor: by } : {}) }, deps.now());
    return { code: 0, stdout: m[2] === 'gone' ? `open point ${m[1]}: withdrawn — it no longer reproduces on the merged head\n` : `open point ${m[1]}: still reproduces — the loop opens the follow-up ticket\n`, stderr: r.note };
  }
  if (p.vals['--decide'] !== undefined) {
    if (ticket || extra.length || p.vals['--about'] !== undefined || p.vals['--text'] !== undefined) throw new FanoutStateError(OPEN_POINT_USAGE);
    const m = /^([1-9][0-9]*)=([\s\S]+)$/.exec(p.vals['--decide']);
    if (!m) throw new FanoutStateError('--decide expects <n>=<reason> (the reason is written in the closing report)');
    let by = '';
    updateState(file, (s) => {
      if (!s) throw new FanoutStateError(`no state at ${file}`);
      const caller = resolveCaller(s, deps.env, deps.identity);
      if (seatRecordsOn(s)) assertDecideCaller(s, caller); // the coordinator's, proven by the host (as `state set --decide`)
      by = caller.id ?? 'unidentified';
      return decideOpenPoint(s, Number(m[1]), { by, text: m[2], now: deps.now() });
    });
    journalFromVerb(homeOf(deps.env), r.run, 'cli:open-point', { kind: 'point-decide', point: Number(m[1]), rule: 'coordinator', actor: by, reason: 'decided-by-coordinator' }, deps.now());
    return { code: 0, stdout: `open point ${m[1]}: decided — listed in the closing report\n`, stderr: r.note };
  }
  if (!ticket || extra.length || p.vals['--about'] === undefined || p.vals['--text'] === undefined) throw new FanoutStateError(OPEN_POINT_USAGE);
  let n = 0;
  let fresh = true;
  let by: string | null = null;
  updateState(file, (s) => {
    if (!s) throw new FanoutStateError(`no state at ${file}`);
    const caller = resolveCaller(s, deps.env, deps.identity); // the host's answer for THIS call, never the env alone (#588)
    by = caller.id;
    const out = recordOpenPoint(s, ticket, { about: p.vals['--about'], text: p.vals['--text'], callerId: caller.id, callerVouched: isVouched(caller), ...(p.vals['--at'] !== undefined ? { at: p.vals['--at'] } : {}), now: deps.now() });
    n = out.point.id;
    fresh = out.fresh;
    return out.state;
  });
  if (fresh) journalFromVerb(homeOf(deps.env), r.run, 'cli:open-point', { kind: 'point-open', point: n, ticket: p.vals['--about'], from: ticket, ...(by ? { actor: by } : {}), ...(p.vals['--at'] ? { tested: p.vals['--at'].slice(0, 12) } : {}), reason: 'raised' }, deps.now());
  return { code: 0, stdout: `${ticket}: open point ${n} ${fresh ? 'recorded' : 'already recorded'} about ${p.vals['--about']} — ${ticket} and ${p.vals['--about']} are blocked until it settles\n`, stderr: r.note };
}
