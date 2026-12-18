// #724 — the member side of the star topology: `orchestra fanout nominate <ticket>` and `orchestra fanout status <ticket> <code> [note]`. Each WRITES its fact and PINGS the loop itself (the bus ping is injected: index.ts
// sends it through the real `verbSend`, the same capability / fencing / completion accounting as a raw `orchestra send`), so a fanout member never needs a raw send — the host refuses it ([fanout-member-send]).
import { FanoutStateError, SeatRefusal, readState, resolveFanoutRun, seatRecordsOn, stateFile } from '../shared/fanout-state.ts';
import { isVouched, resolveCaller } from '../shared/fanout-caller.ts';
import { reviewersOf } from '../shared/fanout-record.ts';
import { recordNomination } from '../shared/fanout-nominate.ts';
import { readLoopState, updateLoopState } from '../shared/fanout-loop-side.ts';
import { STATUS_CODES, journalSubagentModelRefused, kindOfCode, type StatusCode } from '../shared/fanout-member.ts';
import { journalFromVerb } from '../shared/fanout-loop-events.ts';
import { homeOf, parseArgs, runOf, type FanoutDeps, type RunResult } from './fanout-state.ts';

/** The bus ping of a member verb: sends `body` as `kind` to the loop coordinator (`to`). `ok: false` = the ping did not land (the fact is written anyway). */
export type MemberPing = (a: { run: string; to: string; kind: 'status' | 'question' | 'worker_done'; body: string }) => Promise<{ ok: boolean; why?: string }>;

export const NOMINATE_USAGE = `usage: orchestra fanout nominate <ticket> [--run <id>]
         (#724) your candidate is READY: it is pushed and you self-gated it. Records the pushed head and the interface versions it builds on, pings the loop and closes your task like a worker_done. It does NOT wait for a CONNECT:
         nominate when the self-gate passes; the loop sends CONNECT <upstream> <head> later, you merge it then. Refusals: [nominate-not-loop] (the run is not led by the loop) [nominate-unknown-ticket] [nominate-closed] [nominate-caller] [nominate-no-head] [nominate-not-pushed].
         Exit 0 nominated · 2 refused · 1 usage.`;
export const STATUS_USAGE = `usage: orchestra fanout status <ticket> <code> [note...] [--run <id>]
         (#724) a progress signal to the loop — the ONLY way a fanout member talks (a raw \`orchestra bus send\` is refused: [fanout-member-send]). code: ${STATUS_CODES.join(' | ')}
         pushed / fixed / connected / synced = a new head is on your branch (the loop reads git, not your words) · progress / blocked = a line for the log · ask = a question (the note IS the question; the loop answers) · done = a reviewer's final report (refused until its verdict is recorded).
         Refusals: [status-caller] [status-code] [status-ticket]. Exit 0 sent · 2 refused · 1 usage.`;

const memberRefusedAsResult = (e: unknown): RunResult | null => (e instanceof SeatRefusal ? { code: 2, stdout: '', stderr: `${e.message}\n` } : e instanceof FanoutStateError ? { code: 1, stdout: '', stderr: `${e.message}\n` } : null);

export async function runMemberVerb(verb: 'nominate' | 'status', args: string[], deps: FanoutDeps, ping: MemberPing): Promise<RunResult> {
  try { return verb === 'nominate' ? await runNominateVerb(args, deps, ping) : await runStatusVerb(args, deps, ping); } catch (e) {
    const r = memberRefusedAsResult(e);
    if (r) return r;
    throw e;
  }
}

const memberGitOut = (deps: FanoutDeps, a: string[]): string | null => { const g = deps.runner('git', a, deps.cwd); return g.code === 0 ? g.stdout.trim() : null; };

async function runNominateVerb(args: string[], deps: FanoutDeps, ping: MemberPing): Promise<RunResult> {
  if (args[0] === '--help' || args[0] === '-h') return { code: 0, stdout: `${NOMINATE_USAGE}\n`, stderr: '' };
  const p = parseArgs(args, ['--run'], []);
  const [ticket, ...extra] = p.pos;
  if (!ticket || extra.length) throw new FanoutStateError(NOMINATE_USAGE);
  const r = runOf(p, deps, 'use');
  if (!deps.isLoopRun?.(r.run)) throw new SeatRefusal('nominate-not-loop', `run ${r.run} is not led by the loop (its coordinator is not a no-agent workspace): there is no loop to nominate to — report through your own coordinator`);
  const home = homeOf(deps.env);
  const file = stateFile(home, r.run);
  const cur = readLoopState(home, r.run);
  if (!cur) throw new FanoutStateError(`no state at ${file} — pass --run <the coordinator's run id>`);
  const branch = cur.tickets[ticket]?.branch ?? memberGitOut(deps, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = memberGitOut(deps, ['rev-parse', 'HEAD']) ?? '';
  const caller = resolveCaller(cur, deps.env, deps.identity); // the host's answer for THIS call (#588)
  recordNomination(cur, ticket, { head, callerId: caller.id, callerVouched: isVouched(caller), now: deps.now() }); // judged BEFORE git is asked anything else: a refusal never reads the remote
  const ls = branch ? deps.runner('git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], deps.cwd) : null;
  const remote = ls && ls.code === 0 ? ls.stdout.trim().split(/\s+/)[0] : '';
  if (!branch || remote !== head) throw new SeatRefusal('nominate-not-pushed', `${ticket}: your head ${head.slice(0, 12)} is not what origin has for ${branch ?? 'your branch'} (${remote ? remote.slice(0, 12) : 'not pushed'}) — push it, then nominate`);
  let verdict = '';
  updateLoopState(home, r.run, (s) => { const out = recordNomination(s!, ticket, { head, callerId: caller.id, callerVouched: isVouched(caller), now: deps.now() }); verdict = Object.entries(out.loop.nominated?.[ticket]?.follows ?? {}).map(([u, v]) => `${u}=${v}`).join(','); return out; });
  journalFromVerb(home, r.run, 'cli:nominate', { kind: 'nominate', ticket, reason: 'implementer-nominated', head: head.slice(0, 12), actor: caller.id ?? 'unknown', ...(verdict ? { follows: verdict } : {}) }, deps.now());
  const pinged = await ping({ run: r.run, to: r.run, kind: 'worker_done', body: `${ticket}: nominated ${branch} at ${head}${verdict ? ` (follows ${verdict})` : ''}` });
  return { code: 0, stdout: `${ticket}: nominated ${head.slice(0, 12)}${verdict ? ` — builds on ${verdict}` : ''}; the loop is told${pinged.ok ? ' and your task is closed' : ` (the ping did not land: ${pinged.why ?? 'unknown'} — the record is written, the loop reads it)`}. CONNECT, if any, comes later.\n`, stderr: r.note };
}

async function runStatusVerb(args: string[], deps: FanoutDeps, ping: MemberPing): Promise<RunResult> {
  if (args[0] === '--help' || args[0] === '-h') return { code: 0, stdout: `${STATUS_USAGE}\n`, stderr: '' };
  const p = parseArgs(args, ['--run'], []);
  const [ticket, code, ...note] = p.pos;
  if (!ticket || !code) throw new FanoutStateError(STATUS_USAGE);
  if (!(STATUS_CODES as readonly string[]).includes(code)) throw new SeatRefusal('status-code', `unknown code ${JSON.stringify(code)} (one of: ${STATUS_CODES.join(', ')})`);
  const r = runOf(p, deps, 'use');
  const home = homeOf(deps.env);
  const cur = readState(stateFile(home, r.run));
  if (!cur) throw new FanoutStateError(`no state at ${stateFile(home, r.run)} — pass --run <the coordinator's run id>`);
  const t = cur.tickets[ticket];
  if (!t) throw new SeatRefusal('status-ticket', `${ticket} is not in the state of run ${r.run} (tickets: ${Object.keys(cur.tickets).join(', ') || 'none'})`);
  const caller = resolveCaller(cur, deps.env, deps.identity);
  if (seatRecordsOn(cur)) {
    if (!isVouched(caller)) throw new SeatRefusal('status-caller', `the host could not vouch for ${caller.id ?? 'this session'}: ${caller.proof}`);
    if (caller.id !== t.implementer && !reviewersOf(t).has(caller.id ?? '') && caller.id !== (t.accept?.acceptor?.id ?? null)) throw new SeatRefusal('status-caller', `only ${ticket}'s implementer (${t.implementer ?? 'none recorded'}), its reviewer or its test writer sends its status; you are ${caller.id ?? 'not identified'}`);
  }
  const text = note.join(' ').trim();
  if (code === 'ask' && !text) throw new FanoutStateError(`${STATUS_USAGE}\n(code ask needs the question as its note)`);
  const sent = await ping({ run: r.run, to: r.run, kind: kindOfCode(code as StatusCode), body: code === 'ask' ? text : `${ticket}: ${code}${text ? ` — ${text}` : ''}` });
  if (!sent.ok) return { code: 1, stdout: '', stderr: `${ticket}: the loop was NOT told: ${sent.why ?? 'unknown'}\n${r.note}` };
  return { code: 0, stdout: `${ticket}: ${code} sent to the loop\n`, stderr: r.note };
}

export const SUBAGENT_MODEL_REFUSED_USAGE = `usage: orchestra fanout subagent-model-refused --asked <model> [--allowed <model>] [--run <id>]
         (#728) called by the member's Agent/Task hook when it denied a subagent started on another model than the run's: writes the typed event \`subagent-model-refused\` in the run's journal (\`fanout audit\` counts it).
         Writes nothing outside a run led by the loop. Exit 0 · 1 usage.`;

/** The hook's journal call (#728). Never fails the hook: outside a loop run it is a silent no-op. */
export function runSubagentModelRefusedVerb(args: string[], deps: FanoutDeps): RunResult {
  if (args[0] === '--help' || args[0] === '-h') return { code: 0, stdout: `${SUBAGENT_MODEL_REFUSED_USAGE}\n`, stderr: '' };
  try {
    const p = parseArgs(args, ['--run', '--asked', '--allowed'], []);
    const asked = (p.vals['--asked'] ?? '').trim();
    if (!asked || p.pos.length) throw new FanoutStateError(SUBAGENT_MODEL_REFUSED_USAGE);
    const r = runOf(p, deps, 'use');
    if (!deps.isLoopRun?.(r.run)) return { code: 0, stdout: '', stderr: '' };
    const actor = (deps.env.ORCHESTRA_WS_ID || deps.env.ORCHESTRA_WS_ID_IDENTITY || '').trim() || 'unidentified';
    journalSubagentModelRefused(homeOf(deps.env), r.run, { actor, asked, allowed: (p.vals['--allowed'] ?? '').trim() }, deps.now());
    return { code: 0, stdout: '', stderr: '' };
  } catch (e) {
    if (e instanceof FanoutStateError) return { code: 1, stdout: '', stderr: `${e.message}\n` };
    throw e;
  }
}
