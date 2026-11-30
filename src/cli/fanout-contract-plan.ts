// #733 — `orchestra fanout contract-plan`: the plan step re-run for ONE contract (a contract point).
//   contract-plan --point <n> [--run <id>] [--timeout <min>] [--print]   the COORDINATOR (the loop): spawns the single-use agent (explo-cplan-<run8><n>) and returns when it has answered
//   contract-plan submit <file|-> --run <id> --point <n>                   the PLAN AGENT: checks its answer ({"decision":"amend","reason","contract":{must,trigger,scope?}} | {"decision":"confirm","reason"}) and records it on the point
// Exits as `fanout plan`: 0 answered · 2 refused (`[contract-plan-…]` first) · 1 usage / no answer in time.
import fs from 'node:fs';
import { FanoutStateError, SeatRefusal, assertRunId, readState, stateFile } from '../shared/fanout-state.ts';
import { contractPlanRequest, renderContractPlanBrief } from '../shared/fanout-contract-point.ts';
import { submitContractAnswer } from '../shared/fanout-contract-plan-host.ts';
import { homeOf, parseArgs, runOf, type FanoutDeps, type RunResult } from './fanout-state.ts';

export const CONTRACT_PLAN_USAGE = `usage: orchestra fanout contract-plan --point <n> [--run <id>] [--repo <owner/name>] [--timeout <min>] [--print]
       orchestra fanout contract-plan submit <file|-> --run <id> --point <n>
  A contract point (#733) opens when a consumer's reviewer holds the SAME contract finding on the SAME tree twice (\`orchestra fanout open-point\` lists it as "contract c… held…"). The loop runs this verb for it: one single-use agent
  (explo-cplan-<run8><n>, explorer role) reads the contract, the reviewer's evidence and the consumer's code and answers ONE of: {"decision":"amend","reason":"…","contract":{"must":"<new sentence>","trigger":{…},"scope"?:"…"}} (the
  text moves to version n+1; the consumer pushes a new head and its reviewer answers the new version) | {"decision":"confirm","reason":"…"} (the text stands; the consumer changes its code). --print renders the agent's brief and spawns nothing.
  Refused (exit 2, [name] …): [contract-plan-caller] · [contract-plan-point] · [contract-plan-closed] · [contract-plan-release-open] · [plan-bad-json]/[plan-bad-shape]-style lines for the answer itself (path, rule, value received).`;

export interface ContractPlanOpts { sleep?: (ms: number) => Promise<void>; nowMs?: () => number; pollMs?: number; recheckMs?: number }
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const failFrom = (res: Record<string, unknown>): never => {
  const msg = String(res.error ?? 'the host refused');
  if (msg.startsWith('[')) throw new SeatRefusal(msg.slice(1, msg.indexOf(']')), msg.slice(msg.indexOf(']') + 2));
  throw new FanoutStateError(msg);
};

export async function runContractPlan(args: string[], deps: FanoutDeps, host: (body: Record<string, unknown>) => Promise<Record<string, unknown>>, opts: ContractPlanOpts = {}): Promise<RunResult> {
  try {
    if (args.includes('--help') || args.includes('-h')) return { code: 0, stdout: `${CONTRACT_PLAN_USAGE}\n`, stderr: '' };
    if (args[0] === 'submit') return submit(args.slice(1), deps);
    const p = parseArgs(args, ['--run', '--point', '--timeout', '--repo'], ['--print']);
    if (p.pos.length) throw new FanoutStateError(`unexpected argument ${p.pos[0]} (fanout contract-plan takes --point, --run, --repo, --timeout, --print; the plan agent uses \`contract-plan submit\`)`);
    const n = Number(p.vals['--point']);
    if (!Number.isInteger(n) || n < 1) throw new FanoutStateError(`--point <n> is required (the number of the contract point)\n${CONTRACT_PLAN_USAGE}`);
    const r = runOf(p, deps, 'use');
    const file = stateFile(homeOf(deps.env), r.run);
    const state = readState(file);
    if (!state) throw new FanoutStateError(`no fanout state for run ${r.run}`);
    const point = (state.openPoints ?? []).find((x) => x.id === n);
    if (!point?.contract) throw new SeatRefusal('contract-plan-point', `run ${r.run} has no contract point ${n} (its contract points: ${(state.openPoints ?? []).filter((x) => x.contract).map((x) => x.id).join(', ') || 'none'})`);
    if (p.bools.has('--print')) return { code: 0, stdout: `${renderContractPlanBrief(contractPlanRequest(state, n))}\n`, stderr: r.note };
    const caller = (deps.vouchedCaller ?? '').trim();
    if (!caller || caller !== r.run) throw new SeatRefusal('contract-plan-caller', `only the run's coordinator (${r.run}) asks for a contract's plan step${caller ? `, not ${caller}` : ' — the host could not vouch this session (is Orchestra running, and is this the live session of the workspace?)'}`);
    const timeoutMin = p.vals['--timeout'] === undefined ? 45 : Number(p.vals['--timeout']);
    if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) throw new FanoutStateError('--timeout must be a number of minutes > 0');
    const sleep = opts.sleep ?? realSleep, nowMs = opts.nowMs ?? Date.now, pollMs = opts.pollMs ?? 2_000, recheckMs = opts.recheckMs ?? 45_000;
    const release = async (): Promise<string> => { try { const x = await host({ op: 'contract-plan-release', run: r.run, point: n, from: caller, key: deps.env.ORCHESTRA_SESSION_KEY?.trim() || undefined }); return x.ok && x.released ? `plan agent ${String(x.released)} released\n` : ''; } catch { return ''; } };
    const ask = async (): Promise<Record<string, unknown>> => {
      const res = await host({ op: 'contract-plan', run: r.run, point: n, from: caller, key: deps.env.ORCHESTRA_SESSION_KEY?.trim() || undefined, ...(p.vals['--repo'] ? { repo: p.vals['--repo'] } : {}) });
      return res.ok ? res : failFrom(res);
    };
    const first = await ask();
    let note = `${r.note}contract plan agent ${String(first.name)} ${first.action === 'adopt' ? 'already running' : first.action === 'in-flight' ? 'starting' : first.action === 'accepted' ? 'already answered' : `started (${String(first.id)})`}\n`;
    const answered = (): RunResult | null => {
      const x = (readState(file)?.openPoints ?? []).find((y) => y.id === n);
      return x?.contract?.answer ? { code: 0, stdout: `${JSON.stringify({ contractPlan: 'answered', point: n, decision: x.contract.answer.decision })}\n`, stderr: note } : null;
    };
    const start = nowMs();
    let lastAsk = start;
    for (;;) {
      const a = answered();
      if (a) { a.stderr += await release(); return a; }
      if (nowMs() - start > timeoutMin * 60_000) return { code: 1, stdout: '', stderr: `${note}no answer for contract point ${n} after ${timeoutMin} min — nothing was recorded (run \`orchestra fanout contract-plan --point ${n}\` again: a live agent is adopted, never duplicated)\n` };
      if (nowMs() - lastAsk >= recheckMs) { lastAsk = nowMs(); const x = await ask(); if (x.action === 'respawn') note += `the contract plan agent died: replaced by ${String(x.id)}\n`; }
      await sleep(pollMs);
    }
  } catch (e) {
    if (e instanceof SeatRefusal) return { code: 2, stdout: '', stderr: `${e.message}\n` };
    if (e instanceof FanoutStateError) return { code: 1, stdout: '', stderr: `${e.message}\n` };
    throw e;
  }
}

function submit(args: string[], deps: FanoutDeps): RunResult {
  const p = parseArgs(args, ['--run', '--point'], []);
  if (p.pos.length !== 1) throw new FanoutStateError(`an answer file (or -) is required, and nothing else positional\n${CONTRACT_PLAN_USAGE}`);
  const run = p.vals['--run']?.trim();
  if (!run) throw new FanoutStateError('--run <id> is required (the run named in your brief: your own workspace id is not the run)');
  assertRunId(run);
  const n = Number(p.vals['--point']);
  if (!Number.isInteger(n) || n < 1) throw new FanoutStateError('--point <n> is required (named in your brief)');
  let text: string;
  try { text = p.pos[0] === '-' ? deps.readStdin() : fs.readFileSync(p.pos[0], 'utf8'); } catch (e) { throw new FanoutStateError(`cannot read the answer file ${p.pos[0]}: ${e instanceof Error ? e.message : String(e)}`); }
  const caller = (deps.vouchedCaller ?? '').trim() || null; // the HOST-vouched id, null = nobody
  const r = submitContractAnswer({ home: homeOf(deps.env), run, point: n, text, caller, now: deps.now() });
  if (r.kind === 'accepted') return { code: 0, stdout: `answer accepted (${r.decision}) — you are done: end your session.\n`, stderr: '' };
  return { code: 2, stdout: '', stderr: `answer refused (${r.reasons.length} reason${r.reasons.length === 1 ? '' : 's'}) — fix ONLY the lines below and submit again:\n${r.reasons.map((x) => `  ${x.path}: ${x.rule}`).join('\n')}\n` };
}
