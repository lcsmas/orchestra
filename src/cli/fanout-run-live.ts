// #614 (spec #601, ledger #613) — `orchestra fanout run` WITHOUT `--scenario`: the loop on the LIVE ports (src/shared/fanout-loop-live-*.ts). Everything that touches the world goes through a shipped verb or the host:
// fleet = the built CLI (`fanout start|review`, `check`, `ack`, `send`) + the host's `live` / `transcripts` ops; forge = `gh`, the MERGE through the shipped `deliver` (every refusal of that verb is the loop's); git = `git`.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createLiveFleet, type Cli, type Host } from '../shared/fanout-loop-live-fleet.ts';
import { createLiveForge, type MergeAnswer } from '../shared/fanout-loop-live-forge.ts';
import { createLiveGit, type Exec, type ExecResult } from '../shared/fanout-loop-live-git.ts';
import { createGithubStatus } from '../shared/fanout-loop-live-status.ts';
import { DEFAULT_OPTIONS, runLoop, type LoopDeps, type LoopOptions, type LoopResult } from '../shared/fanout-loop.ts';
import { tokensOfFiles, transcriptFilesIn, workspacesOfTicket } from '../shared/fanout-report.ts';
import { FanoutStateError, SeatRefusal, readState, stateFile, type FanoutState } from '../shared/fanout-state.ts';
import { deliver, realDeps, recordedStateFor, upstreamsFromState, verifierSwitchFromState, type DeliverDeps } from './fanout-deliver.ts';
import { meterExec } from '../shared/fanout-loop-meter.ts';
import { createLoopSignal } from '../shared/fanout-loop-signal.ts';
import { eventsFile } from '../shared/fanout-loop-events.ts';
import { PLAN_REPO } from '../shared/fanout-plan-brief.ts';
import { acceptanceFromState } from './fanout-acceptance.ts';
import { followUpFromState } from './fanout-followup.ts';

/** `execFile` behind the {@link Exec} seam: argv, never a shell; a missing binary is a result, not a throw. */
export const realExec: Exec = (cmd, args, opts) => new Promise<ExecResult>((resolve) => {
  execFile(cmd, args, { cwd: opts?.cwd, maxBuffer: 32 * 1024 * 1024, timeout: 15 * 60_000, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
    const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
    resolve({ code, stdout: String(stdout), stderr: err && (err as { code?: unknown }).code === 'ENOENT' ? `${cmd}: command not found` : String(stderr) });
  });
});

/** #627 — the branch the run merges into when none was given: `origin/HEAD` if the clone has it, else the forge's default branch (`gh repo view`), else what `git ls-remote --symref origin HEAD` says. Never guessed: no answer = `[run-target]`. */
export async function resolveRunTarget(exec: Exec, cwd: string, repo: string | null): Promise<string> {
  const local = await exec('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd });
  if (local.code === 0 && local.stdout.trim()) return local.stdout.trim().replace(/^origin\//, '');
  const gh = await exec('gh', ['repo', 'view', ...(repo ? [repo] : []), '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'], { cwd });
  if (gh.code === 0 && /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(gh.stdout.trim())) return gh.stdout.trim();
  const ls = await exec('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { cwd });
  const m = ls.code === 0 ? /^ref:\s+refs\/heads\/(\S+)\s+HEAD\s*$/m.exec(ls.stdout) : null;
  if (m) return m[1];
  throw new SeatRefusal('run-target', 'cannot tell the default branch of this repository (no refs/remotes/origin/HEAD, `gh repo view` and `git ls-remote --symref origin HEAD` gave nothing): `git remote set-head origin -a` first — the loop never guesses the branch it merges into');
}

/** #821 — `owner/name` of a GitHub remote url (https / ssh / scp-like, `.git` or not); null for any other host or shape. */
export function repoOfRemoteUrl(url: string): string | null {
  const m = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  const repo = m ? `${m[1]}/${m[2]}` : null;
  return repo && PLAN_REPO.test(repo) ? repo : null;
}

/** #821 — the repository the run targets: `--repo`, else the workspace's `origin`. None = `[run-repo]` naming `--repo`, before anything is spawned (the plan is checked against this repo's tree: without it `[plan-tree-missing]`). */
export async function resolveRunRepo(exec: Exec, cwd: string, flag: string | null): Promise<string> {
  if (flag !== null) {
    if (!PLAN_REPO.test(flag)) throw new SeatRefusal('run-repo', `--repo must be owner/name (got ${JSON.stringify(flag.slice(0, 60))})`);
    return flag;
  }
  const r = await exec('git', ['remote', 'get-url', 'origin'], { cwd });
  const repo = r.code === 0 ? repoOfRemoteUrl(r.stdout) : null;
  if (!repo) throw new SeatRefusal('run-repo', `cannot tell which GitHub repository this workspace targets (\`git remote get-url origin\` gave ${r.code === 0 ? JSON.stringify(r.stdout.trim().slice(0, 80)) : 'nothing'}): pass --repo <owner/name>`);
  return repo;
}

export interface LiveRunInput {
  home: string;
  run: string;
  /** The host-vouched caller: must be the run's own coordinator (`fanout start` accepts no one else). */
  caller: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  options: Partial<LoopOptions>;
  host: Host;
  log: (line: string) => void;
  /** The bundle to re-execute for the shipped verbs (default: this process's own script). */
  cliJs?: string;
  exec?: Exec;
  /** #775 — the forge's status read (default: the public githubstatus API); a rig injects a fake */
  githubStatus?: () => Promise<import('../shared/fanout-loop-ports.ts').ForgeStatus>;
  /** #823 — the highest bus sequence of a message for the coordinator (index.ts reads the bus read-only): with it, new mail or a member's journal record ends the poll sleep. Absent = the plain `pollMs` sleep. */
  mailSeq?: () => number | Promise<number>;
  /** #823 — when the oldest message above a sequence landed (epoch ms) */
  mailSince?: (seq: number) => number | null;
  /** #823 — each pass's clock (a rig reads it) */
  onPass?: LoopDeps['onPass'];
}

/** `deliver`'s readers of the run state, bound to the LOOP's home (never to whatever ORCHESTRA_HOME the process happens to carry): the same state the loop is leading. */
export function deliverDepsFor(home: string): DeliverDeps {
  const env: NodeJS.ProcessEnv = { ...process.env, ORCHESTRA_HOME: home };
  return { ...realDeps(), upstreams: (o) => upstreamsFromState(o, env), acceptance: (o) => acceptanceFromState(o, env), followUp: (o) => followUpFromState(o, env), verifierSwitch: (o) => verifierSwitchFromState(o, env), recorded: (o) => recordedStateFor(o, env) };
}

/** The merge, through the shipped `deliver`: its verdict (recorded approval, CI, upstream order, acceptance, follow-up) is the loop's — nothing here merges around it. */
export function mergeThroughDeliver(i: { home: string; run: string; log: (l: string) => void; deps?: Partial<DeliverDeps> }): (x: { n: number; head: string; method: 'merge' | 'squash' | 'rebase' }) => Promise<MergeAnswer> {
  return async ({ n, head, method }) => {
    const s = readState(stateFile(i.home, i.run));
    const entry = Object.entries(s?.tickets ?? {}).find(([, t]) => t.pr === n);
    if (!s || !entry || !entry[1].branch) return { ok: false, reason: 'no-ticket', detail: `no ticket of run ${i.run} has pull request #${n}` };
    const [ticket, t] = entry;
    const d = { ...deliverDepsFor(i.home), ...i.deps, log: i.log };
    // deliver finds its pull request by BRANCH: refuse before it can merge a different one than the loop tracks (a closed #n and a second open PR on the branch)
    const seen = await d.gh(['pr', 'view', String(n), '--json', 'state', ...(s.repo ? ['--repo', s.repo] : [])]);
    let state = '';
    try { state = String((JSON.parse(seen.stdout) as { state?: unknown }).state ?? ''); } catch { /* unreadable */ }
    if (seen.code !== 0 || state !== 'OPEN') return { ok: false, reason: 'pr-not-open', detail: `pull request #${n} is ${state || 'unreadable'} (${seen.stderr.trim().slice(0, 160)}): deliver would pick another pull request of ${t.branch}` };
    const out = await deliver({ branch: t.branch!, into: s.target, ticket, strategy: method, timeoutMs: 15 * 60_000, intervalMs: 20_000, noChecksGraceMs: 120_000, requireChecks: [], run: i.run, ...(s.repo ? { repo: s.repo } : {}), verifiedHead: head }, d);
    const r = out.result;
    if (r.pr !== undefined && r.pr !== n) return { ok: false, reason: 'pr-mismatch', detail: `deliver acted on pull request #${r.pr} for branch ${t.branch}, the loop tracks #${n}` }; // deliver finds its PR by branch: never report another PR's merge as this one's
    if (out.exit === 0 && (r.verdict === 'merged' || r.verdict === 'already-merged')) return { ok: true };
    return { ok: false, reason: String(r.reason ?? r.verdict), ...(r.detail ? { detail: r.detail } : {}) };
  };
}

/** `FleetPort.costOf` of the live run (#601 story 21): the tokens of every workspace that worked on the ticket (#608 `workspacesOfTicket`), read from the transcript directories the HOST names (op `transcripts`) with #608's `transcriptFilesIn` + `tokensOfFiles`. null = unmeasured, never 0. */
export function liveCostOf(i: { run: string; caller: string; key?: string; host: Host; readState: () => FanoutState | null }): (ticket: string) => Promise<{ tokens: number } | null> {
  return async (ticket) => {
    const t = i.readState()?.tickets[ticket];
    const ids = t ? workspacesOfTicket(t) : [];
    if (!ids.length) return null;
    const r = await i.host({ op: 'transcripts', run: i.run, from: i.caller, key: i.key, ids });
    const dirs = (r.ok && r.dirs && typeof r.dirs === 'object' ? r.dirs : {}) as Record<string, string | null>;
    const c = tokensOfFiles(Object.values(dirs).flatMap((d) => (d && fs.existsSync(d) ? transcriptFilesIn(d) : [])));
    return c ? { tokens: c.tokens } : null;
  };
}

/** #625 — the planner port, live: the shipped `fanout plan --tickets … --run <id>` (it spawns the plan agent and waits for an accepted plan); its exit 1 `no accepted plan after N min` is asked again (a live agent is adopted, never duplicated), a refusal ([plan-…], exit 2) ends the run. */
export function livePlanner(i: { cli: Cli; run: string; log: (l: string) => void; attempts?: number; noTreeCheck?: boolean; repo?: string | null }): (tickets: string[]) => Promise<void> {
  return async (tickets) => {
    for (let k = 0; k < (i.attempts ?? 6); k++) {
      const r = await i.cli(['fanout', 'plan', '--tickets', tickets.join(','), '--run', i.run, ...(i.repo ? ['--repo', i.repo] : []), ...(i.noTreeCheck ? ['--no-tree-check'] : [])]);
      if (r.stderr.trim()) i.log(r.stderr.trim());
      if (r.code === 0) return;
      const text = (r.stderr || r.stdout).trim();
      const m = /^\[([a-z0-9-]+)\]\s*([\s\S]*)/m.exec(text); // a note line may come first
      if (r.code === 2 && m) throw new SeatRefusal(m[1], m[2].trim());
      if (!/no accepted plan/.test(text)) throw new FanoutStateError(`orchestra fanout plan failed (exit ${r.code}): ${text.slice(0, 400)}`);
    }
    throw new FanoutStateError(`no accepted plan after ${i.attempts ?? 6} asks of \`fanout plan\``);
  };
}

/** #733 — the contract planner port, live: the shipped `fanout contract-plan --point <n>` (it spawns the single-use agent and waits for its answer, which its `submit` leaves on the point — the loop reads it there, hence `undefined`). An exit 1 `no answer` / a refusal throws: the loop counts the ask and asks again (a live agent is adopted, never duplicated). */
export function liveContractPlanner(i: { cli: Cli; run: string; log: (l: string) => void }): (req: { point: number }) => Promise<unknown> {
  return async (req) => {
    const r = await i.cli(['fanout', 'contract-plan', '--point', String(req.point), '--run', i.run]);
    if (r.stderr.trim()) i.log(r.stderr.trim());
    if (r.code === 0) return undefined;
    const text = (r.stderr || r.stdout).trim();
    const m = /^\[([a-z0-9-]+)\]\s*([\s\S]*)/m.exec(text);
    if (r.code === 2 && m) throw new SeatRefusal(m[1], m[2].trim());
    throw new FanoutStateError(`orchestra fanout contract-plan failed (exit ${r.code}): ${text.slice(0, 400)}`);
  };
}

export async function runLive(i: LiveRunInput): Promise<LoopResult> {
  const metered = meterExec(i.exec ?? realExec); // #823: every gh / git process of a pass is counted and timed (the end line, the `pass` event)
  const exec = metered.exec;
  const cliJs = i.cliJs ?? process.argv[1];
  const cli: Cli = (args) => exec(process.execPath, [cliJs, ...args], { cwd: i.cwd });
  const git = createLiveGit({ git: (args) => exec('git', args, { cwd: i.cwd }) });
  const existing = readState(stateFile(i.home, i.run));
  if (existing?.repo && i.options.repo && existing.repo !== i.options.repo) throw new SeatRefusal('run-repo', `run ${i.run} already targets ${existing.repo}: --repo ${i.options.repo} would name another (drop --repo, or use a fresh run)`);
  const repo = existing?.repo ?? await resolveRunRepo(exec, i.cwd, i.options.repo ?? null); // #821: before any verb, host call or state write — nothing is spawned without a repository
  const target = existing?.target ?? i.options.target ?? await resolveRunTarget(exec, i.cwd, repo);
  const readNow = () => readState(stateFile(i.home, i.run));
  const forge = createLiveForge({ gh: (args) => exec('gh', args, { cwd: i.cwd }), branchHead: (b) => git.head(b), repo, deliver: mergeThroughDeliver({ home: i.home, run: i.run, log: i.log }) });
  const key = i.env.ORCHESTRA_SESSION_KEY?.trim() || undefined;
  const fleet = await createLiveFleet({
    run: i.run, caller: i.caller, cli, host: i.host, readState: readNow, key, promptOrders: i.options.promptOrders === true, // #774 rule 5: the prompt path is a switch, default OFF
    costOf: liveCostOf({ run: i.run, caller: i.caller, key, host: i.host, readState: readNow }),
  });
  const result = await runLoop({
    home: i.home, run: i.run, caller: i.caller, fleet, forge, git,
    now: () => new Date().toISOString(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: i.log,
    options: { ...DEFAULT_OPTIONS, ...i.options, target, repo }, // #821: the state the loop creates carries the repository
    planner: livePlanner({ cli, run: i.run, log: i.log, noTreeCheck: i.options.noTreeCheck, repo }),
    contractPlanner: liveContractPlanner({ cli, run: i.run, log: i.log }),
    calls: metered.meter,
    ...(i.onPass ? { onPass: i.onPass } : {}),
    ...(i.mailSeq ? { signal: createLoopSignal({ mailSeq: i.mailSeq, ...(i.mailSince ? { mailSince: i.mailSince } : {}), journalFile: eventsFile(i.home, i.run) }) } : {}), // #823
    githubStatus: i.githubStatus ?? createGithubStatus(), // #775: the HOST reads githubstatus (an outage of Actions is an external pause, not a stall)
  });
  return result;
}
