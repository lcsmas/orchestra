// #605 (spec #601, ledger #613) — `orchestra fanout run`: the Boucle. Leads a vague from its plan to its closing report (src/shared/fanout-loop.ts); `--scenario` swaps in the dummy fleet (src/shared/fanout-loop-dummy.ts).
// Exit codes (FROZEN): 0 every ticket merged · 3 the run ended with ≥1 parked ticket · 4 paused (lift it with `orchestra fanout state set --run <id> --resume-run`, then run again) · 2 refusal ([run-…]) · 1 could not run.
import fs from 'node:fs';
import { FanoutStateError, SeatRefusal, assertRunId, stateFile, readState } from '../shared/fanout-state.ts';
import type { LoopOptions } from '../shared/fanout-loop.ts';
import { parseDeadlines } from '../shared/fanout-loop-ladder.ts';
import { parseScenario, runDummyLoop } from '../shared/fanout-loop-dummy.ts';
import { parseAfterClosed, parseNotBefore } from '../shared/fanout-loop-deferred.ts';
import { PlanError, parsePlan, type Plan } from '../shared/fanout-plan.ts';
import { PLAN_REPO } from '../shared/fanout-plan-brief.ts';
import { homeOf, parseArgs, type FanoutDeps, type RunResult } from './fanout-state.ts';
import type { Host } from '../shared/fanout-loop-live-fleet.ts';
import { runLive } from './fanout-run-live.ts';
import { clearEndNotice } from '../shared/fanout-loop-end-notice.ts';

export const RUN_USAGE = `usage: orchestra fanout run [--run <id>] [--tickets a,b,c | --plan <plan.json>] [--repo <owner/name>] [--scenario <scenario.json>] [--no-tree-check] [--start-check] [--minor-policy <legacy|refuse|spec|demonstrated>] [--not-before "<date>"] [--after-closed <issue>[,<issue>]] [--criteria-tests] [--prompt-orders] [--watch-min <n>] [--ci-missing-min <n>] [--deadline <state>=<min>,…]
  With --tickets and no --plan, the plan agent is spawned (the shipped \`fanout plan\`, #625) and its accepted plan awaited before anything starts.
  Leads the vague from its plan to its closing report: starts EVERY implementer at once on the frozen interfaces, reads the run's mail (the only reader), connects a dependent to its upstream when the upstream's reviewer
  approved it, opens the pull requests, wakes the reviewers, and merges — recorded approval on the head + green CI on the head + upstreams merged, in READINESS order — until every ticket is merged or parked.
  seatRecords=on, verifier=off, minorPolicy=demonstrated (the loop's default; \`state init\` is done for its own run when none exists). The loop never types a verdict and never waits for a person: a parked ticket parks its dependents.
  --repo <owner/name> (#821, default: the workspace's \`origin\`): the GitHub repository the run targets — the plan agent's checkout, the plan's paths and the merges. None resolvable and no --repo ⇒ refused [run-repo] before anything is spawned. No \`state init\` is needed first.
  --not-before "<date>" / --after-closed <issue>[,<issue>] (#977): a Boucle DIFFÉRÉE — the Boucle exists from the start and WAITS; the vague (plan agent, members, PRs) does not exist until the date has come (\`2026-12-21 09:07\`, \`2026-12-21T09:07:00+01:00\`; no zone = this computer's time) AND every listed issue of the repository is closed. Both given = both must hold. The conditions are checked every 5 min (the date the moment it is reached), each check is a journal \`deferred\` event, the release too (\`fanout audit\` shows the wait and its length), and the sidebar row of the workspace reads « différée — <what it waits for> ». A kill / restart resumes the SAME wait (the conditions live in the run's directory, \`deferred.json\`: restart with or without the flags; other flags than the held ones = refused [run-deferred-changed]); a released Boucle is never re-waited. Never a shell wait loop around \`fanout run\`.
  --criteria-tests (#749, off by default) starts the run with criteriaTests=on: the implementer brings one executable test per acceptance criterion of its ticket, the reviewer runs them on the head it reviews and records the mapping (no test / a red test = BLOCKING).
  --prompt-orders (#774, off by default) restores #747's prompt path for the loop's orders (a turn started by the host with the order text, the bus as the fallback). OFF = every order is a bus message the member checks and acks, and the loop counts nothing against it until the ack.
  --watch-min <n> (#751 / #771, default 20; 0 = off): the base deadline of the ladder. EVERY non-terminal state has a named actor and a deadline (this × the state's weight; a rebuild or a CI run is heavier): an actor with no sign of life (a running turn, a test process, a bus message, a CI check that moved) for that long is asked where it is (+ what the state names again), then replaced, then the ticket is parked with the state, the actor and its last statement; the loop's / CI's own states go straight to the park, a wait on another ticket is that ticket's clock. Each rung is a typed "ladder" event. An implementer saying "fixed" on an UNCHANGED head makes its reviewer read the same head again (event "reread").
  --deadline <state>=<min>,… (#771): one state's deadline in minutes (states: start, implementing, nominated-read, nomination, connect-wait, connect, open-pr, review-spawn, review, reread, corrections, open-point, upstream, order, order-replace, ci)
  --ci-wait-min <n> (#794, default 20; 0 = no wait; with --criteria-tests): the loop reads the JUnit report(s) of a head's CI BEFORE its reviewer is briefed — the criteria the log proves reach the reviewer as already proven (job + line), and the order waits up to n minutes for a CI that has not finished (or a head with no run, re-delivered by --ci-missing-min) instead of starting a local run.
  --ci-missing-min <n> (#775, default 10; 0 = off): an open MERGEABLE pull request whose head has had NO Actions run for n minutes (a lost webhook) is re-delivered by the loop — the PR is closed and reopened, never an empty commit — once per head per n minutes, at most twice, then the journal says "ci-missing / unrecovered"; a CONFLICTING head is the SYNC order's, not this. A declared GitHub Actions outage (githubstatus, read by the host) is an external pause: no clock runs, no agent is counted.
  An agent's question gets the fixed answer ("take the reversible option unless the spec imposes the action; an irreversible need is a script in the PR, never run, recorded with orchestra fanout choice <ticket> --question "<q>" --taken "irreversible: <what>"") — no ask parks a ticket; the report lists the "irreversible:" choices FIRST.
  Prints the closing report as JSON on stdout (merged, parked {ticket,cause,reason}, irreversible, choices, findingsLeft, flaky, costPerTicket, paused) and a text summary on stderr.
  Exit: 0 every ticket merged · 3 the run ended with at least one parked ticket · 4 paused (lift it with \`orchestra fanout state set --run <id> --resume-run\`, then run again) · 2 refusal ([run-…]) · 1 could not run.
  --scenario <file> runs the DUMMY fleet (scripted agents, git, PR host and CI on a virtual clock) and judges its event log; refused unless ORCHESTRA_FANOUT_DUMMY=1 ([run-scenario-gated]).
  Without --scenario it runs on the LIVE ports as the run's coordinator (a no-agent workspace, #612: \`orchestra workspace spawn --no-agent --run-command "orchestra fanout run …"\`): fleet = the shipped verbs (fanout start|review, check, ack, send) + the host,
  forge = gh (the merge goes through the shipped \`fanout deliver\`, so its refusals are the loop's), git = git. Refused [run-caller] unless the host vouches the caller as the run's coordinator.`;

const runReportText = (r: { merged: string[]; parked: Array<{ ticket: string; cause: string; reason: string }>; choices: unknown[]; irreversible?: Array<{ ticket: string; question: string; answer: string }>; moves: { reconnects: { total: number } | null; extraReviewRounds: { total: number } } }): string =>
  `${(r.irreversible ?? []).length ? `IRREVERSIBLE (run by hand): ${(r.irreversible ?? []).map((c) => `${c.ticket} ${c.answer}`).join(' | ')}\n` : ''}merged ${r.merged.length}${r.merged.length ? ` (${r.merged.join(', ')})` : ''} · parked ${r.parked.length}${r.parked.map((p) => ` ${p.ticket} [${p.cause}] ${p.reason}`).join(';')} · choices ${r.choices.length} · re-connects ${r.moves.reconnects?.total ?? 'not measured'} · extra review rounds ${r.moves.extraReviewRounds.total}\n`; // #649: the per-ticket counts are in the JSON report (`moves`)

/** #1014 — a launch refused before any loop exists leaves no state and no run for the host to end: the command tells its launcher itself (the host op `notice`, the refusal's text; the host vouches the caller and sends it once per end). Never throws. */
async function tellRefusal(args: string[], deps: FanoutDeps, host: Host | undefined, e: Error): Promise<void> {
  const caller = (deps.vouchedCaller ?? '').trim();
  if (!host || !caller || args.includes('--scenario')) return;
  try { await host({ op: 'notice', run: caller, from: caller, key: deps.env.ORCHESTRA_SESSION_KEY?.trim() || undefined, reason: e.message.slice(0, 300) }); } catch { /* the refusal itself is the exit; a lost notice never changes it */ }
}

export async function runFanoutRun(args: string[], deps: FanoutDeps, host?: Host): Promise<RunResult> {
  try {
    if (args.includes('--help') || args.includes('-h')) return { code: 0, stdout: `${RUN_USAGE}\n`, stderr: '' };
    if (host && deps.vouchedCaller?.trim() && !args.includes('--scenario')) clearEndNotice(homeOf(deps.env), deps.vouchedCaller.trim()); // #1014: this launch is a new run — its end is a new end to tell
    const p = parseArgs(args, ['--run', '--tickets', '--plan', '--scenario', '--minor-policy', '--watch-min', '--ci-missing-min', '--ci-wait-min', '--deadline', '--repo', '--not-before', '--after-closed'], ['--start-check', '--no-tree-check', '--criteria-tests', '--prompt-orders']);
    if (p.pos.length) throw new FanoutStateError(`unexpected argument ${p.pos[0]} (fanout run takes only flags; orchestra fanout run --help)`);
    if (p.vals['--tickets'] !== undefined && p.vals['--plan'] !== undefined) throw new SeatRefusal('run-plan-ambiguous', 'pass --tickets OR --plan, not both');
    const minor = p.vals['--minor-policy'] ?? 'demonstrated';
    if (!['legacy', 'refuse', 'spec', 'demonstrated'].includes(minor)) throw new SeatRefusal('run-minor-policy', `--minor-policy must be legacy|refuse|spec|demonstrated (got ${JSON.stringify(minor)})`);
    const watchMin = p.vals['--watch-min'];
    if (watchMin !== undefined && !/^\d+$/.test(watchMin)) throw new SeatRefusal('run-watch-min', `--watch-min must be a whole number of minutes, 0 = off (got ${JSON.stringify(watchMin)})`);
    const ciMissingMin = p.vals['--ci-missing-min'];
    if (ciMissingMin !== undefined && !/^\d+$/.test(ciMissingMin)) throw new SeatRefusal('run-ci-missing-min', `--ci-missing-min must be a whole number of minutes, 0 = off (got ${JSON.stringify(ciMissingMin)})`);
    const ciWaitMin = p.vals['--ci-wait-min'];
    if (ciWaitMin !== undefined && !/^\d+$/.test(ciWaitMin)) throw new SeatRefusal('run-ci-wait-min', `--ci-wait-min must be a whole number of minutes, 0 = no wait (got ${JSON.stringify(ciWaitMin)})`);
    const repoFlag = p.vals['--repo'];
    if (repoFlag !== undefined && !PLAN_REPO.test(repoFlag)) throw new SeatRefusal('run-repo', `--repo must be owner/name (got ${JSON.stringify(repoFlag.slice(0, 60))})`);
    const notBefore = p.vals['--not-before'] !== undefined ? parseNotBefore(p.vals['--not-before']) : undefined; // #977: [run-not-before] / [run-after-closed] before anything is spawned
    const afterClosed = p.vals['--after-closed'] !== undefined ? parseAfterClosed(p.vals['--after-closed']) : undefined;
    let deadlinesMin: LoopOptions['deadlinesMin'];
    if (p.vals['--deadline'] !== undefined) { try { deadlinesMin = parseDeadlines(p.vals['--deadline']); } catch (e) { throw new SeatRefusal('run-deadline', e instanceof Error ? e.message : String(e)); } }
    let plan: Plan | null = null;
    if (p.vals['--plan'] !== undefined) {
      if (!p.bools.has('--no-tree-check')) throw new SeatRefusal('plan-tree-missing', `${p.vals['--plan']}: a plan file has no base tree to check its paths against — pass --no-tree-check to go without on purpose (said in the log and the journal), or use --tickets (the plan agent reads the target repository and its plan is checked against it)`);
      let parsed: unknown;
      try { parsed = JSON.parse(fs.readFileSync(p.vals['--plan'], 'utf8')); } catch (e) { throw new SeatRefusal('run-plan-bad-json', `${p.vals['--plan']}: ${e instanceof Error ? e.message : String(e)}`); }
      try { plan = parsePlan(parsed); } catch (e) { if (e instanceof PlanError) throw new SeatRefusal('run-plan-invalid', `${p.vals['--plan']} is not a plan (#723: interfaces are objects, the strict schema):\n${e.reasons.map((r) => `[${r.code}] ${r.detail}`).join('\n')}`); throw e; } // the SHAPE pass of the plan check (the meaning that needs no tree runs when the plan is applied); the text form of an interface is no plan any more
    }
    const tickets = p.vals['--tickets'] ? p.vals['--tickets'].split(',').map((x) => x.trim()).filter(Boolean) : null;
    const options: Partial<LoopOptions> = { minorPolicy: minor as LoopOptions['minorPolicy'], startCheck: p.bools.has('--start-check'), ...(p.bools.has('--criteria-tests') ? { criteriaTests: true } : {}), ...(p.bools.has('--prompt-orders') ? { promptOrders: true } : {}), ...(watchMin !== undefined ? { watchMs: Number(watchMin) * 60_000 } : {}), ...(deadlinesMin ? { deadlinesMin } : {}), ...(ciWaitMin !== undefined ? { ciWaitMs: Number(ciWaitMin) * 60_000 } : {}), ...(ciMissingMin !== undefined ? { ciMissingMs: Number(ciMissingMin) * 60_000 } : {}), ...(plan ? { plan } : {}), ...(tickets ? { tickets } : {}), ...(repoFlag !== undefined ? { repo: repoFlag } : {}), ...(notBefore ? { notBefore } : {}), ...(afterClosed ? { afterClosed } : {}), ...(p.bools.has('--no-tree-check') ? { noTreeCheck: true } : {}) };

    if (p.vals['--scenario'] === undefined) { // #614: the loop on the LIVE ports, as the run's coordinator (a no-agent workspace, #612) — every effect through a shipped verb or the host
      if (!host) throw new FanoutStateError('[run-live-ports] the host route is not reachable from here (fanout run needs the running app)');
      const caller = (deps.vouchedCaller ?? '').trim();
      const run = assertRunId(p.vals['--run'] ?? caller);
      if (!caller || caller !== run) throw new SeatRefusal('run-caller', `only the run's coordinator (${run}) leads it${caller ? `, not ${caller}` : ' — the host could not vouch this session (is Orchestra running, and is this the live session of the workspace? an ORCHESTRA_WS_ID in the env is not proof)'}`);
      const log: string[] = [];
      const result = await runLive({ home: homeOf(deps.env), run, caller, env: deps.env, cwd: deps.cwd, options, host, ...(deps.mailSeq ? { mailSeq: deps.mailSeq, ...(deps.mailSince ? { mailSince: deps.mailSince } : {}) } : {}), log: (l) => { log.push(l); process.stderr.write(`${l}\n`); } });
      const out = { exit: result.exit, passes: result.passes, ...(result.reason ? { reason: result.reason } : {}), report: result.report };
      return { code: result.exit, stdout: `${JSON.stringify(out)}\n`, stderr: runReportText(result.report) };
    }
    if (deps.env.ORCHESTRA_FANOUT_DUMMY !== '1') throw new SeatRefusal('run-scenario-gated', '--scenario swaps in the dummy fleet and is refused unless ORCHESTRA_FANOUT_DUMMY=1: it never touches a real workspace, branch or pull request');
    let scenario;
    try { scenario = parseScenario(JSON.parse(fs.readFileSync(p.vals['--scenario'], 'utf8'))); } catch (e) { if (e instanceof FanoutStateError) throw new SeatRefusal('run-scenario-bad', e.message); throw new SeatRefusal('run-scenario-bad', `${p.vals['--scenario']}: ${e instanceof Error ? e.message : String(e)}`); }
    const run = assertRunId(p.vals['--run'] ?? scenario.run ?? 'dummy-run');
    const home = homeOf(deps.env);
    if (readState(stateFile(home, run))) throw new SeatRefusal('run-dummy-state-exists', `run ${run} already has a state under ${home}: the dummy world is rebuilt from the scenario, so it needs a fresh run (--run <other id>)`);
    const d = await runDummyLoop({ home, run, scenario, options });
    const { result } = d;
    const out = { exit: result.exit, passes: result.passes, ...(result.reason ? { reason: result.reason } : {}), report: result.report, dummy: { run, events: d.world.events.length, violations: d.violations } };
    return { code: result.exit, stdout: `${JSON.stringify(out)}\n`, stderr: `${d.log.join('\n')}\n${runReportText(result.report)}${d.violations.length ? `JUDGE: ${d.violations.length} violation(s): ${d.violations.map((v) => v.rule).join(', ')}\n` : 'JUDGE: clean\n'}` };
  } catch (e) {
    if (e instanceof SeatRefusal) { await tellRefusal(args, deps, host, e); return { code: 2, stdout: '', stderr: `${e.message}\n` }; }
    if (e instanceof FanoutStateError) { await tellRefusal(args, deps, host, e); return { code: 1, stdout: '', stderr: `${e.message}\n` }; }
    throw e;
  }
}
