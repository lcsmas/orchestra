// #604 (ledger #613 FROZEN v1) — `orchestra fanout plan`: the plan step of the Boucle.
//   plan --tickets <id,id,…> [--run <id>] [--print] [--timeout <min>]   the COORDINATOR: spawns the single-use plan agent (host op), returns when a plan is accepted
//   plan submit <file|-> --run <id>                                       the PLAN AGENT: checks the plan, answers synchronously with the reasons (up to 3 correction rounds, #720)
// Exits as the other fanout verbs: 0 accepted · 2 refused (`[plan-…]` first; `[plan-refused-final]` = the run does not start) · 1 usage / could not run.
import fs from 'node:fs';
import { TICKET_ID } from '../shared/fanout-plan.ts';
import { FanoutStateError, SeatRefusal, assertRunId, newState, readState, seatRecordsOn, stateFile, updateState } from '../shared/fanout-state.ts';
import type { Exec } from '../shared/fanout-loop-live-git.ts';
import { realExec, resolveRunTarget } from './fanout-run-live.ts';
import { PLAN_CORRECTION_ROUNDS, acceptedNormalised, checkStoredPlan, normalisedText, submitPlan, submitText } from '../shared/fanout-plan-host.ts';
import { resolveBase } from '../shared/fanout-plan-tree.ts';
import { PLAN_REPO, renderPlanBrief } from '../shared/fanout-plan-brief.ts';
import { homeOf, parseArgs, runOf, type FanoutDeps, type RunResult } from './fanout-state.ts';

export const PLAN_USAGE = `usage: orchestra fanout plan --tickets <id,id,…> [--run <id>] [--repo <owner/name>] [--also-repos <owner/name,…>] [--no-tree-check] [--print] [--timeout <min>]
       orchestra fanout plan submit <file|-> --run <id>
       orchestra fanout plan check <file|run> --base <sha> [--dir <checkout>]
  check (#741): replay the two passes (shape, then meaning against the tree at --base) on a stored plan — a plan file, or a run id (its accepted plan, archived as plan-accepted.json next to state.json). Exit 0 = passes, 2 = refused (every reason listed, JSON path first), 1 = could not run. --dir = a checkout of the target repository (default: the current directory). Records nothing.
  A fresh run needs no \`state init\` (#626): the state is created with the switches \`fanout run\` uses (seatRecords=on, minorPolicy=demonstrated, verifier=off; --repo <owner/name> optional, the target = origin/HEAD, else the GitHub default branch).
  seatRecords=on, coordinator only: spawns ONE single-use agent (explo-plan-<run8>, explorer role) whose brief is rendered by code from the ticket ids (no flag takes text), and returns when its plan is accepted:
  prints {"plan":"accepted","hash","attempts","tickets"} (exit 0). --print renders the brief and spawns nothing. --timeout (default 45, minutes) = how long to wait for the plan.
  The plan agent submits with \`plan submit\`: the CLI checks the file and answers at once, in two passes (#723). SHAPE: ONE strict schema — the JSON Schema is in the agent's brief (\`plan --tickets … --print\`): {version, tickets[{id,title,spec,specText,dependsOn}], interfaces{<depended-on ticket>: [{name, kind: <field|column|event|function|route|query|mutation>, shape: <free text>, where: {path, new}}]}, contracts[{id,owner,must,consumers,trigger{kind:state,name,read[<symbol>]} | {kind:event,name,emitters[{path,line}]}, scope?}], noSharedBehaviour["A-B"]}; a key beyond it is refused, the old one-line text form is not read. MEANING: tickets (each once, no unknown, dependsOn known, no cycle), interfaces (owner known, a name once per owner, every depended-on ticket has one), where (new:false → the path is in the base tree = git ls-tree of the base commit; new:true → it is not, its directory is, or another new entry creates it; one ticket creates a new path), contracts (owner / consumers known, each consumer downstream of the owner, a state trigger names what it reads, an emitter's path is in the tree and its line inside the file); every dependency pair shares a contract or is declared in noSharedBehaviour.
  Refused (exit 2, [name] …): [plan-bad-json] · [plan-bad-shape] · [plan-free-text] · [plan-spec-text-missing] · [plan-spec-text-short] · [plan-ticket-missing] · [plan-ticket-unknown] · [plan-duplicate-ticket] · [plan-bad-dependency] · [plan-cycle] · [plan-interface-missing] · [plan-interface-bad-name] · [plan-interface-duplicate-name] · [plan-interface-no-kind] · [plan-interface-no-shape] · [plan-interface-no-where] · [plan-where-missing] · [plan-where-exists] · [plan-where-no-dir] · [plan-where-conflict] · [plan-contract-empty] · [plan-contract-no-trigger] · [plan-contract-no-emitters] · [plan-contract-no-read] · [plan-contract-unknown-ticket] · [plan-contract-self] · [plan-contract-duplicate] · [plan-contract-consumer-upstream] · [plan-contract-emitter-missing] · [plan-contract-emitter-line] · [plan-contract-missing] · [plan-no-shared-bad]
  — a refusal lists only what is still wrong (shape errors first, then meaning; each with its JSON path, the rule and the value received) and gives the agent another submission, up to ${PLAN_CORRECTION_ROUNDS} correction rounds; a refusal after the last is [plan-refused-final] (it was [plan-refused-twice]): loopPlan is NOT set, the verb exits 2, the run does not start.
  The only value still read tolerantly is a ticket id written in another case (\`nmc-6145\` for \`NMC-6145\`): the canonical form is recorded, said in the run's log and journaled as a \`plan\` event. The accepted plan's \`plan-accepted\` event records the base commit(s) the paths were checked against.
  A plan is checked against a base tree: the host checks out the target repository (the run's repo / --repo / --also-repos) before the agent is spawned; with none, the verb is refused [plan-tree-missing] — unless you go without on purpose, \`--no-tree-check\` (said in the verb's output, the journal \`plan-tree-unchecked\` event and the accepted answer).
  Other refusals: [plan-tree-missing] · [plan-bad-repo] · [plan-checkout-failed] · [plan-caller] · [plan-not-requested] · [plan-closed] · [plan-tickets-changed] · [plan-agent-dead] · [plan-after-spawn] · [plan-after-decision] · [plan-bad-ticket-id] · [plan-apply-failed] · [seat-records-off]. After an accepted plan \`state set --run-decision\` is refused [decision-after-plan].`;

export interface PlanLoopOpts {
  /** Real-time pacing (tests hand a fake clock). */
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  pollMs?: number;
  /** How often the host is asked again (a dead agent is replaced once). */
  recheckMs?: number;
  /** #626 — git / gh for the target of a state this verb initialises (default: the real ones, run in `deps.cwd`). */
  exec?: Exec;
}
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const failFrom = (res: Record<string, unknown>): never => {
  const msg = String(res.error ?? 'the host refused');
  if (msg.startsWith('[')) throw new SeatRefusal(msg.slice(1, msg.indexOf(']')), msg.slice(msg.indexOf(']') + 2));
  throw new FanoutStateError(msg);
};

export async function runPlan(args: string[], deps: FanoutDeps, host: (body: Record<string, unknown>) => Promise<Record<string, unknown>>, opts: PlanLoopOpts = {}): Promise<RunResult> {
  try {
    if (args.includes('--help') || args.includes('-h')) return { code: 0, stdout: `${PLAN_USAGE}\n`, stderr: '' };
    if (args[0] === 'submit') return submit(args.slice(1), deps);
    if (args[0] === 'check') return check(args.slice(1), deps);
    const p = parseArgs(args, ['--run', '--tickets', '--timeout', '--repo', '--also-repos'], ['--print', '--no-tree-check']);
    if (p.pos.length) throw new FanoutStateError(`unexpected argument ${p.pos[0]} (fanout plan takes --tickets, --run, --repo, --also-repos, --print, --timeout; the plan agent uses \`plan submit\`)`);
    const tickets = [...new Set((p.vals['--tickets'] ?? '').split(',').map((t) => t.trim()).filter(Boolean))];
    if (!tickets.length) throw new FanoutStateError(`--tickets <id,id,…> is required\n${PLAN_USAGE}`);
    const badId = tickets.find((t) => !TICKET_ID.test(t));
    if (badId !== undefined) throw new SeatRefusal('plan-bad-ticket-id', `${JSON.stringify(badId.slice(0, 40))} is not a ticket id (letters, digits, . _ # : -, at most 64): the plan agent's brief is rendered from ids, never from text`);
    const alsoRepos = [...new Set((p.vals['--also-repos'] ?? '').split(',').map((t) => t.trim()).filter(Boolean))]; // #682: the other repositories the run's tickets target (the run's own `--repo` is read from the state)
    const badRepo = alsoRepos.find((t) => !PLAN_REPO.test(t));
    if (badRepo !== undefined) throw new SeatRefusal('plan-bad-repo', `${JSON.stringify(badRepo.slice(0, 60))} is not a repository (owner/name)`);
    const r = runOf(p, deps, 'use');
    if (p.bools.has('--print')) return { code: 0, stdout: `${renderPlanBrief(tickets, { run: r.run, checkouts: [...new Set([...(p.vals['--repo'] ? [p.vals['--repo']] : []), ...alsoRepos])].map((repo) => ({ repo, path: `<checkout of ${repo}, made when the agent is spawned>` })) })}\n`, stderr: r.note };
    const file = stateFile(homeOf(deps.env), r.run);
    let state = readState(file);
    let preNote = r.note;
    if (!state) { // #626: the state `fanout run` would init (seatRecords=on, minorPolicy=demonstrated, verifier=off) — the documented order plan → run starts from nothing
      const c0 = (deps.vouchedCaller ?? '').trim();
      if (!c0 || c0 !== r.run) throw new SeatRefusal('plan-caller', `only the run's coordinator (${r.run}) asks for its plan${c0 ? `, not ${c0}` : ' — the host could not vouch this session (is Orchestra running, and is this the live session of the workspace?)'}`);
      const target = await resolveRunTarget(opts.exec ?? realExec, deps.cwd, p.vals['--repo'] ?? null);
      updateState(file, (cur) => cur ?? newState(r.run, { target, repo: p.vals['--repo'] ?? null, switches: { seatRecords: 'on', minorPolicy: 'demonstrated', verifier: 'off' }, now: deps.now() }));
      state = readState(file)!;
      preNote += `state initialised for run ${r.run} (target ${target}, seatRecords=on, verifier=off)\n`;
    }
    if (!seatRecordsOn(state)) throw new SeatRefusal('seat-records-off', `run ${r.run} has seatRecords=off: the plan step is a seatRecords rule (state init --switch seatRecords=on)`);
    const caller = (deps.vouchedCaller ?? '').trim(); // the HOST-vouched id (index.ts), never the bare env
    if (!caller || caller !== r.run) throw new SeatRefusal('plan-caller', `only the run's coordinator (${r.run}) asks for its plan${caller ? `, not ${caller}` : ' — the host could not vouch this session (is Orchestra running, and is this the live session of the workspace?)'}`);
    const release = async (): Promise<string> => { // #629: the plan agent has nothing left to do — the host archives it (best effort: a refusal is said, never fatal)
      try { const x = await host({ op: 'plan-release', run: r.run, from: caller, key: deps.env.ORCHESTRA_SESSION_KEY?.trim() || undefined }); return x.ok ? (x.released ? `plan agent ${String(x.released)} released\n` : '') : `plan agent not released: ${String(x.error ?? 'the host refused')}\n`; } catch (e) { return `plan agent not released: ${e instanceof Error ? e.message : String(e)}\n`; }
    };
    const normNote = (): string => normalisedText(acceptedNormalised(homeOf(deps.env), r.run)); // #720: the prose line of what the check read tolerantly
    if (state.loopPlan) return accepted(state, preNote + normNote() + await release());
    if (state.decisions?.length) throw new SeatRefusal('plan-after-decision', `run ${r.run} already holds ${state.decisions.length} run decision(s): they ride in every brief verbatim — no plan agent is spawned (start from a state with none)`);
    const timeoutMin = p.vals['--timeout'] === undefined ? 45 : Number(p.vals['--timeout']);
    if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) throw new FanoutStateError('--timeout must be a number of minutes > 0');
    const sleep = opts.sleep ?? realSleep, nowMs = opts.nowMs ?? Date.now, pollMs = opts.pollMs ?? 2_000, recheckMs = opts.recheckMs ?? 45_000;
    const ask = async (): Promise<Record<string, unknown>> => {
      const res = await host({ op: 'plan', run: r.run, from: caller, key: deps.env.ORCHESTRA_SESSION_KEY?.trim() || undefined, tickets, ...(alsoRepos.length ? { repos: alsoRepos } : {}), ...(p.bools.has('--no-tree-check') ? { noTreeCheck: true } : {}) });
      return res.ok ? res : failFrom(res);
    };
    const first = await ask();
    let note = `${preNote}${p.bools.has('--no-tree-check') ? 'tree checks OFF (--no-tree-check): the plan\'s paths and emitter lines are NOT checked against a base tree\n' : ''}plan agent ${String(first.name)} ${first.action === 'adopt' ? 'already running' : first.action === 'in-flight' ? 'starting' : first.action === 'accepted' ? '(plan already accepted)' : 'spawned'}${first.id ? ` (${String(first.id)})` : ''}\n`;
    const start = nowMs();
    let lastAsk = start;
    for (;;) {
      const st = readState(file);
      if (st?.loopPlan) return accepted(st, note + normNote() + await release());
      if (st?.planRefusal) return { code: 2, stdout: '', stderr: `${note}[${st.planRefusal.code}] the plan step ended without a plan (loopPlan not set) — the run does not start: ${st.planRefusal.detail}\n` }; // the state remembers it, whatever happened to the record
      if (nowMs() - start > timeoutMin * 60_000) return { code: 1, stdout: '', stderr: `${note}no accepted plan after ${timeoutMin} min — nothing was recorded (run \`orchestra fanout plan --tickets …\` again: a live agent is adopted, never duplicated)\n` };
      if (nowMs() - lastAsk >= recheckMs) { // a dead plan agent is replaced ONCE; a second death is [plan-agent-dead]
        lastAsk = nowMs();
        const a = await ask();
        if (a.action === 'respawn') note += `the plan agent died: replaced by ${String(a.id)}\n`;
      }
      await sleep(pollMs);
    }
  } catch (e) {
    if (e instanceof SeatRefusal) return { code: 2, stdout: '', stderr: `${e.message}\n` };
    if (e instanceof FanoutStateError) return { code: 1, stdout: '', stderr: `${e.message}\n` };
    throw e;
  }
}

function accepted(state: NonNullable<ReturnType<typeof readState>>, note: string): RunResult {
  const lp = state.loopPlan!;
  return { code: 0, stdout: `${JSON.stringify({ plan: 'accepted', hash: lp.hash, attempts: lp.attempts, tickets: state.plan?.tickets.length ?? 0 })}\n`, stderr: note };
}

function submit(args: string[], deps: FanoutDeps): RunResult {
  const p = parseArgs(args, ['--run'], []);
  if (p.pos.length !== 1) throw new FanoutStateError(`a plan file (or -) is required, and nothing else positional\n${PLAN_USAGE}`);
  const run = p.vals['--run']?.trim();
  if (!run) throw new FanoutStateError('--run <id> is required (the run named in your brief: your own workspace id is not the run)');
  assertRunId(run);
  let text: string;
  try { text = p.pos[0] === '-' ? deps.readStdin() : fs.readFileSync(p.pos[0], 'utf8'); } catch (e) { throw new FanoutStateError(`cannot read the plan file ${p.pos[0]}: ${e instanceof Error ? e.message : String(e)}`); }
  const caller = (deps.vouchedCaller ?? '').trim() || null; // the HOST-vouched id, null = nobody
  const res = submitText(submitPlan({ home: homeOf(deps.env), run, text, caller, now: deps.now() }));
  return res;
}

function check(args: string[], deps: FanoutDeps): RunResult {
  const p = parseArgs(args, ['--base', '--dir'], []);
  if (p.pos.length !== 1) throw new FanoutStateError(`a plan file or a run id is required, and nothing else positional\n${PLAN_USAGE}`);
  const rev = p.vals['--base']?.trim();
  if (!rev) throw new FanoutStateError(`--base <sha> is required: the commit whose tree the plan's paths and emitter lines are checked against\n${PLAN_USAGE}`);
  const base = resolveBase(p.vals['--dir']?.trim() || deps.cwd, rev);
  const r = checkStoredPlan({ home: homeOf(deps.env), target: p.pos[0], base });
  const at = `${base.sha.slice(0, 12)}`;
  if (r.ok) return { code: 0, stdout: `plan ok (${r.tickets} tickets, ${r.hash?.slice(0, 12)}; ${r.source}; paths checked against ${at})\n`, stderr: '' };
  return { code: 2, stdout: '', stderr: `plan refused (${r.reasons.length} reason${r.reasons.length === 1 ? '' : 's'}; ${r.source}; checked against ${at}):\n${r.reasons.map((x) => `[${x.code}] ${x.detail}`).join('\n')}\n` };
}
