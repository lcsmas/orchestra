// #607 (spec #601 decisions 8 + 9) — the loop's CI step and its optional start check. Pure over the frozen ports of ledger #613:
// every effect goes through `ctx.deps` (forge / fleet / git) and `ctx.update` (the atomic state write); nothing is kept in memory
// between two passes (decision 12): what a pass must remember lives in `TicketState.ci` (`CiRecord`).
//
// stepCi, per open pull request, once its checks have settled:
//   red ─ first time on this head ─ ONE re-run of the red jobs (recorded BEFORE the call: at most once) + the author gets the check name and log in the same pass (#1151)
//         ─ green → listed flaky, the author told to ignore it ─ the same red again → nothing more
//   red again after a fix ─ told once per head ─ the same failure after its fix → ticket parked (cause `ci`)
//   the same check red on ≥2 pull requests of the run, once re-run → the run pauses (`pauseRun`); the pause itself sends nothing.
import { portsOf, repoOfTicket, targetOfTicket } from './fanout-repos.ts';
import { decidingNames, judgeHead } from './fanout-ci-cut.ts';
import crypto from 'node:crypto';
import { parkTicket, StartCheckIdentityError, pausedOf, pauseRun, resumeRun, situationFingerprint, type CiRecord, type FanoutState, type TicketState } from './fanout-state.ts';
import type { FleetPort, ForgeCheck, ForgePort, GitPort } from './fanout-loop-ports.ts';
import type { EventInput } from './fanout-loop-events.ts';

type CheckInfo = ForgeCheck;
type CiState = FanoutState;
type CiTicket = TicketState;

export interface CiOptions {
  /** check names the run pins beside what GitHub requires */
  requiredChecks?: string[];
  /** `--start-check` (decision 9). Off by default. */
  startCheck?: boolean;
  /** Start check: give up when its checks are still pending after this long (default 30 min). */
  startCheckTimeoutMs?: number;
  /** Start check: no check at all after this long = "missing check" (default 2 min). */
  startCheckMissingMs?: number;
  /** Start check polling interval (default 15 s). */
  pollMs?: number;
  /** A re-run's red check whose `jobId` is unchanged is the OLD run; with no job id, wait this long after the re-run before trusting a red (default 60 s, #655: a check with no job id is still re-run). */
  rerunSettleMs?: number;
  /** A re-run whose red is STILL the old run after this long is given up (it is NOT retried: one re-run per ticket): the red then counts as "red again" (default 10 min). */
  rerunExpireMs?: number;
}
/** Branch ops the start check needs and the frozen `GitPort` does not have (reversible default of #607, posted to the ledger's interface log). */
export interface StartProbeGit {
  /** Create `branch` from `base` with ONE empty commit, push it; idempotent (an existing branch answers its head). */
  emptyBranch(branch: string, base: string): Promise<{ head: string }>;
  /** Delete the branch on the remote and locally; a missing branch is fine. */
  deleteBranch(branch: string): Promise<void>;
}
/** The slice of `LoopDeps` these steps read. */
export interface CiDeps {
  run: string;
  now(): string;
  sleep(ms: number): Promise<void>;
  /** the prose line AND its typed event, in the same call (fanout-loop-events.ts) */
  log(line: string, ev: EventInput): void;
  fleet: Pick<FleetPort, 'wake' | 'live'>;
  forge: ForgePort;
  git: GitPort & Partial<StartProbeGit>;
  /** several repositories: each ticket's checks are read on its own */
  repoPorts?: (repo: string) => { forge: ForgePort; git: GitPort };
  options: CiOptions;
}
/** What a step receives (frozen by #607 — ledger interface log): the deps, the state read at the pass start, and the atomic read-modify-write of the state file. */
export interface CiCtx {
  deps: CiDeps;
  state: CiState;
  update(mutate: (s: CiState) => CiState): CiState;
}

export const CI_LOG_MAX = 1500;
/** #655 — a check the forge gives no job id for is still re-run once; its red is trusted only this long after the re-run. */
export const NO_JOB_SETTLE_MS = 60_000;
const settleOf = (o: CiOptions): number => o.rerunSettleMs ?? NO_JOB_SETTLE_MS;
/** #655 — the wait between two re-runs of a paused run's red checks: 2, 5, 10, 20 min, then every 20 min. */
export const PAUSE_BACKOFF_MS = [2, 5, 10, 20].map((m) => m * 60_000);
export const pauseBackoffMs = (tries: number): number => PAUSE_BACKOFF_MS[Math.min(tries, PAUSE_BACKOFF_MS.length - 1)];
export interface CiResult { paused: boolean; reran: string[]; told: string[]; parked: string[]; flaky: string[] }

const OPEN_STATUSES = new Set(['started', 'nominated', 'gated']);
const ciTicketIds = (s: CiState): string[] => Object.keys(s.tickets).sort().filter((id) => { const t = s.tickets[id]; return t.pr !== null && t.head !== null && OPEN_STATUSES.has(t.status) && !t.parked; });

/** `green` = ≥1 check and all green; `red` = a red; `pending` otherwise (no checks yet, or one still running). */
export function ciStatus(checks: CheckInfo[]): 'green' | 'pending' | 'red' {
  if (checks.some((c) => c.status === 'red')) return 'red';
  if (checks.length === 0 || checks.some((c) => c.status === 'pending')) return 'pending';
  return 'green';
}

const freshRecord = (t: CiTicket, head: string): CiRecord => ({ head, rerun: null, told: null, notice: null, reruns: t.ci?.reruns ?? 0, seen: t.ci?.seen ?? [], tells: t.ci?.tells ?? {}, flaky: t.ci?.flaky ?? [], env: [], ...(t.ci?.informed ? { informed: t.ci.informed } : {}) });
/** What makes two reds "the same failure": the check name + its log tail with the numbers / hashes (timings, ports, line numbers, shas) erased. */
export function failureSignature(c: CheckInfo): string {
  const tail = (c.logExtract ?? '').slice(-600).replace(/[0-9a-f]{7,}/gi, 'H').replace(/\d+/g, 'N').replace(/\s+/g, ' ').trim();
  return `ci:${c.name}:${tail ? crypto.createHash('sha256').update(tail).digest('hex').slice(0, 12) : '-'}`;
}
/** Told this many times about the same set of checks and still red: parked whatever the logs say (a noisy log must not loop the run). */
export const CI_TELLS_MAX = 2;
const recordOf = (t: CiTicket, head: string): CiRecord => (t.ci && t.ci.head === head ? t.ci : freshRecord(t, head));
const withCi = (s: CiState, id: string, f: (r: CiRecord) => CiRecord, now: string): CiState => {
  const t = s.tickets[id];
  return { ...s, tickets: { ...s.tickets, [id]: { ...t, ci: f(recordOf(t, t.head as string)), updatedAt: now } } };
};
const uniq = (xs: string[]): string[] => [...new Set(xs)];
/** A red the human already looked at when resuming: the SAME run (same job id; with no job id, until the re-run happens). A fresh red after the re-run counts again. */
const acknowledged = (rc: CiRecord, c: CheckInfo, now: string, settleMs: number): boolean => rc.env.some((e) => e.name === c.name && (c.jobId ? e.job === c.jobId : e.job === null && (rc.rerun === null || Date.parse(now) - Date.parse(rc.rerun.at) < settleMs)));

/** A red that is still the OLD run: the re-run was made on this head, the check shows the same job id (no id: the settle time has not passed) and the re-run is not given up. */
const staleRed = (rc: CiRecord, c: CheckInfo, deps: CiDeps): boolean => {
  if (c.status !== 'red' || rc.rerun === null) return false;
  const expired = Date.parse(deps.now()) - Date.parse(rc.rerun.at) >= (deps.options.rerunExpireMs ?? 600_000);
  return !expired && ((c.jobId !== undefined && rc.rerun.jobs[c.name] === c.jobId) || (!c.jobId && Date.parse(deps.now()) - Date.parse(rc.rerun.at) < settleOf(deps.options)));
};

/** #655 — a ticket that merges while its re-run is still unjudged (the checks turned green between the CI read and the merge) was flaky all the same: listed for EVERY ticket where a re-run went green. */
export function flakyAtMerge(state: CiState, id: string, now: string): CiState {
  const rc = state.tickets[id]?.ci;
  if (!rc || rc.rerun === null) return state;
  const names = rc.rerun.names.filter((n) => !rc.env.some((e) => e.name === n) && !rc.flaky.includes(n) && !rc.unproven?.some((u) => u.name === n));
  return { ...state, tickets: { ...state.tickets, [id]: { ...state.tickets[id], ci: { ...rc, flaky: uniq([...rc.flaky, ...names]), rerun: null }, updatedAt: now } } };
}

/** The checks that decide on the ticket's target (GitHub's required ones + the run's pinned names); null = nothing declared or unreadable: every check decides. */
export async function requiredFor(deps: Pick<CiDeps, 'forge' | 'git' | 'repoPorts' | 'options'>, state: CiState, id: string): Promise<string[] | null> {
  try { return decidingNames(await portsOf(deps, state, id).forge.requiredChecks?.(targetOfTicket(state, id)), deps.options.requiredChecks); } catch { return null; }
}

/** A red GitHub does not require: said once, as information. */
export function renderCiInfo(pr: number, head: string, target: string, reds: CheckInfo[]): string {
  const blocks = reds.map((c) => `Check: ${c.name}${c.logExtract ? `\n\`\`\`\n${c.logExtract.slice(-CI_LOG_MAX)}\n\`\`\`` : ''}`);
  return [`CI information on your pull request #${pr} (head ${head.slice(0, 8)}): red, and not required on ${target} — it does not block the merge and you owe nothing.`, ...blocks,
    'If it is a real bug of your change, fix it (a push voids an approval). If a required check needs it, that check turns red and you are told.'].join('\n');
}

/** The checks the ticket's head is about to be merged without — written BEFORE the merge call (a crash in between still reports them). */
export function withUnproven(state: CiState, id: string, list: NonNullable<CiRecord['unproven']>, now: string): CiState {
  const t = state.tickets[id];
  if (!t.head || (!list.length && !t.ci?.unproven)) return state;
  return withCi(state, id, (x) => ({ ...x, unproven: list, flaky: x.flaky.filter((n) => !list.some((u) => u.name === n)) }), now);
}

/** The author's message: rendered by code, check name + log extract, nothing else to read. */
export function renderCiMessage(pr: number, head: string, reds: CheckInfo[], noRerun: boolean | 'running' | 'rerunning' = false, flaky: string[] = []): string {
  const blocks = reds.map((c) => `Check: ${c.name}${c.logExtract ? `\n\`\`\`\n${c.logExtract.slice(-CI_LOG_MAX)}\n\`\`\`` : '\n(no log extract available — read the check on the pull request)'}`);
  return [`CI is red on your pull request #${pr} (head ${head.slice(0, 8)})${noRerun === 'running' ? ' (told as soon as this check finished: other checks of the run are still going, and the forge re-runs a run only once it is over — no automatic re-run)' : noRerun === 'rerunning' ? '. One automatic re-run of the red jobs is going on the same head: you are told now so you can start; if it ends green you will be told to ignore this' : noRerun ? ' (no automatic re-run: the forge gave no job id to tell a new run from the old one)' : ' after one automatic re-run'}.`, ...(flaky.length ? [`The earlier red on ${flaky.join(', ')} ended green on that re-run: flaky, ignore it.`] : []), ...blocks, 'Fix it on your branch and push; do not wait for anyone. If the same check is still red after your fix, your ticket is set aside.'].join('\n');
}

/** #1151 — the answer to a red that was sent with its re-run, when the re-run turned it green. */
export function renderCiCleared(pr: number, head: string, flaky: string[], env: string[], stillRed: string[] = []): string {
  return [`CI re-run on your pull request #${pr} (head ${head.slice(0, 8)}):`,
    ...(flaky.length ? [`${flaky.join(', ')} ended green — that red was flaky, ignore it: nothing to fix.`] : []),
    ...(env.length ? [`${env.join(', ')} is green — that red was the environment, not your change: ignore it.`] : []),
    ...(stillRed.length ? [`${stillRed.join(', ')} is still red with the failure you already have.`] : [])].join('\n');
}

export async function stepCi(ctx: CiCtx): Promise<CiResult> {
  const { deps } = ctx;
  let state = ctx.state;
  const res: CiResult = { paused: false, reran: [], told: [], parked: [], flaky: [] };
  if (pausedOf(state)) { res.paused = true; return res; }

  // 1. read every open PR's checks once; a forge error skips THAT ticket for this pass (the next pass retries).
  const rows: Array<{ id: string; pr: number; head: string; checks: CheckInfo[] }> = [];
  for (const id of ciTicketIds(state)) {
    const t = state.tickets[id];
    try { rows.push({ id, pr: t.pr as number, head: t.head as string, checks: await portsOf(deps, state, id).forge.checks(t.pr as number, t.head as string) }); }
    catch (e) { deps.log(`ci: ${id} #${t.pr}: checks unreadable (${(e as Error).message}) — next pass`, { kind: 'error', ticket: id, reason: 'ci-checks-unreadable', pr: t.pr as number, error: (e as Error).message }); }
  }
  // a new head (the author pushed) starts a fresh record, keeping `reruns`, `seen`, `tells` + `flaky`.
  if (rows.some((r) => state.tickets[r.id].ci?.head !== r.head)) {
    state = ctx.update((s) => rows.reduce((acc, r) => (acc.tickets[r.id]?.ci?.head === r.head ? acc : withCi(acc, r.id, (x) => x, deps.now())), s));
  }
  const rec = (id: string, head: string): CiRecord => recordOf(state.tickets[id], head);

  // when GitHub declares required checks, only those decide (fanout-ci-cut.ts): the others leave the reds and the pendings. A time cut that decides has its own rule below (one re-run, then park)
  const cuts = new Map<string, { required: CheckInfo[]; optional: CheckInfo[] }>();
  const optionalReds = new Map<string, CheckInfo[]>();
  for (const r of rows) {
    const required = await requiredFor(deps, state, r.id);
    if (!required) continue;
    // a required check GitHub has not registered yet (an aggregate appears once its `needs:` are over) is pending
    r.checks = [...r.checks, ...required.filter((n) => !r.checks.some((c) => c.name === n)).map((name): CheckInfo => ({ name, status: 'pending' }))];
    const roles = judgeHead(r.checks, required);
    if (!roles.size) continue;
    const optional = r.checks.filter((c) => roles.get(c) === 'optional' && c.status === 'red');
    const cut = { required: r.checks.filter((c) => roles.get(c) === 'required' || roles.get(c) === 'carrier'), optional: optional.filter((c) => c.timedOut) };
    if (cut.required.length || cut.optional.length) cuts.set(r.id, cut);
    optionalReds.set(r.id, optional.filter((c) => !c.timedOut));
    // said only once the cut job's run is over: until then its aggregate may still turn red, and the cut become a required one
    const settled = cut.optional.filter((c) => !r.checks.some((x) => x.status === 'pending' && x.run !== undefined && x.run === c.run));
    r.checks = r.checks.filter((c) => !roles.has(c));
    if (settled.length) deps.log(`ci: ${r.id} #${r.pr}: ${settled.map((c) => c.name).join(', ')} cut by the job time limit and not required on ${targetOfTicket(state, r.id)} — unproven: no re-run, nothing to fix`, { kind: 'skip', ticket: r.id, reason: 'ci-cut-unproven', pr: r.pr, checks: settled.map((c) => c.name) });
  }

  // a red that is not required: its author is told ONCE for the ticket, as information — no re-run, no turn, nothing owed
  for (const r of rows) {
    const ws = state.tickets[r.id].implementer;
    const news = (optionalReds.get(r.id) ?? []).filter((c) => !rec(r.id, r.head).informed?.includes(c.name));
    if (!news.length || !ws || !deps.fleet.live(ws)) continue;
    const names = news.map((c) => c.name).sort();
    try { await deps.fleet.wake(ws, renderCiInfo(r.pr, r.head, targetOfTicket(state, r.id), news)); }
    catch (e) { deps.log(`ci: ${r.id} #${r.pr}: author not reachable (${(e as Error).message}) — next pass`, { kind: 'error', ticket: r.id, reason: 'ci-author-not-reachable', pr: r.pr, actor: ws, error: (e as Error).message }); continue; }
    state = ctx.update((s) => withCi(s, r.id, (x) => ({ ...x, informed: uniq([...(x.informed ?? []), ...names]) }), deps.now()));
    deps.log(`ci: ${r.id} #${r.pr}: ${names.join(', ')} red and not required on ${targetOfTicket(state, r.id)} — the author told for information, nothing waits for it`, { kind: 'skip', ticket: r.id, reason: 'ci-optional-red', pr: r.pr, actor: ws, checks: names });
  }

  // 2. the environment: the same check red on ≥2 pull requests → pause, before any further re-run or message (the message sent with each re-run is already out).
  const checksOf = new Map(rows.map((r) => [r.id, [...r.checks, ...(cuts.get(r.id)?.required ?? [])]]));
  /** While a transitive upstream is neither merged nor settled green, a dependent's red is not its own (a connected stack carries the upstream's fault; a not-yet-connected one lacks its code): no pause count, no re-run spent, no author message. */
  const carried = (id: string): boolean => {
    const seen = new Set<string>();
    const walk = (x: string): boolean => (state.tickets[x]?.dependsOn ?? []).some((u) => {
      if (seen.has(u)) return false;
      seen.add(u);
      const c = checksOf.get(u);
      return (state.tickets[u]?.status !== 'merged' && !(c && ciStatus(c) === 'green')) || walk(u);
    });
    return walk(id);
  };
  const byCheck = new Map<string, Array<{ id: string; pr: number }>>();
  // several repositories: a check is a repository's — `build` red in two repositories is two checks, not one environment
  const scopeOf = (id: string): string => (state.repos ? repoOfTicket(state, id) ?? '' : '');
  const keyOf = (id: string, name: string): string => `${scopeOf(id)}\u0000${name}`;
  for (const r of rows) {
    const rc0 = rec(r.id, r.head);
    // #655: a red is judged only after its ONE re-run — a first red (or the old run still showing) is never the environment yet
    const judged = (c: CheckInfo): boolean => (rc0.rerun !== null && !staleRed(rc0, c, deps)) || (!c.jobId && settleOf(deps.options) === 0);
    for (const c of r.checks) if (c.status === 'red' && judged(c) && !acknowledged(rc0, c, deps.now(), settleOf(deps.options)) && !carried(r.id)) byCheck.set(keyOf(r.id, c.name), [...(byCheck.get(keyOf(r.id, c.name)) ?? []), { id: r.id, pr: r.pr }]);
  }
  const shared = [...byCheck.entries()].filter(([, v]) => v.length >= 2).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  if (shared.length > 0) {
    const [key, hit] = shared[0];
    const [scope, name] = key.split('\u0000');
    const same = shared.filter(([k]) => k.split('\u0000')[0] === scope).map(([k, v]) => [k.split('\u0000')[1], v] as const);
    const prs = hit.map((h) => h.pr).sort((a, b) => a - b);
    const reason = `check "${name}" is red on ${prs.map((n) => `${scope}#${n}`).join(', ')}${same.length > 1 ? ` (also: ${same.slice(1).map(([n]) => `"${n}"`).join(', ')})` : ''} — red again after its re-run: the environment, not a ticket; the run waits and re-runs`;
    state = ctx.update((s) => {
      let n = pauseRun(s, { reason, check: name, prs, ...(scope ? { repo: scope } : {}), auto: { tries: 0, nextAt: new Date(Date.parse(deps.now()) + pauseBackoffMs(0)).toISOString() } }, deps.now());
      // the mark goes to EVERY ticket red on a blamed check — a dependent whose red is only carried too (it never counted toward the pause): whatever turns green later is the environment, not a flaky test
      for (const [cn] of same) for (const r of rows.filter((x) => scopeOf(x.id) === scope)) {
        const c = r.checks.find((x) => x.status === 'red' && x.name === cn);
        if (!c) continue;
        n = withCi(n, r.id, (x) => ({ ...x, env: [...x.env.filter((e) => e.name !== cn), { name: cn, job: c.jobId ?? null, reran: false }] }), deps.now());
      }
      return n;
    });
    deps.log(`ci: PAUSE — ${reason}`, { kind: 'pause', by: 'ci', check: name, prs, ...(scope ? { repo: scope } : {}), reason: 'same-check-red-on-several-prs' });
    res.paused = true;
    return res;
  }

  // how many open PRs show each check red: the SAME check red on several is the environment's business (step 2, after a re-run) — never told early
  const redOn = new Map<string, number>();
  for (const r of rows) for (const n of new Set(r.checks.filter((c) => c.status === 'red').map((c) => c.name))) redOn.set(keyOf(r.id, n), (redOn.get(keyOf(r.id, n)) ?? 0) + 1);

  /** A required check cut by time (or a job cut behind a red required aggregate): nothing for an agent to fix — ONE re-run, then the ticket is set aside. */
  const rerunCut = async (r: { id: string; pr: number; head: string }, rc: CiRecord, required: CheckInfo[]): Promise<void> => {
    const { id } = r;
    const jobs = rc.cut?.jobs ?? {};
    // only the jobs cut by time are recorded; the red aggregate over them is re-run with them and judged by them
    const cutJobs = required.filter((c) => c.timedOut);
    const over = required.filter((c) => !c.timedOut).map((c) => c.name).sort();
    const behind = over.length ? ` (behind the red ${over.join(', ')})` : '';
    const again = cutJobs.filter((c) => c.name in jobs && jobs[c.name] !== (c.jobId ?? c.name));
    if (again.length) {
      const names = again.map((c) => c.name).sort();
      const reason = `CI: required check ${names.map((n) => `"${n}"`).join(', ')}${behind} cut by the job time limit twice on ${r.head.slice(0, 8)} — nothing for an agent to fix: make the job faster or raise its limit`;
      state = ctx.update((s) => parkTicket(s, id, { cause: 'ci', reason }, deps.now()));
      res.parked.push(id);
      deps.log(`ci: ${id} #${r.pr}: parked — ${reason}`, { kind: 'park', ticket: id, reason: 'ci-cut-twice', cause: 'ci', pr: r.pr, checks: names, actor: 'a person' });
      return;
    }
    const fresh = cutJobs.filter((c) => !(c.name in jobs));
    if (!fresh.length) return; // the re-run has not started: the cut run still shows (never a second cut; a CI that stays frozen is the ladder's)
    const cutNames = fresh.map((c) => c.name).sort();
    const names = [...cutNames, ...over].sort();
    state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, cut: { at: deps.now(), jobs: { ...x.cut?.jobs, ...Object.fromEntries(fresh.map((c) => [c.name, c.jobId ?? c.name])) } } }), deps.now())); // recorded BEFORE the call
    try { await portsOf(deps, state, id).forge.rerun(r.pr, names); res.reran.push(id); deps.log(`ci: ${id} #${r.pr}: ${cutNames.join(', ')} cut by the job time limit${behind} — re-run once`, { kind: 'ci-rerun', ticket: id, reason: 'time-limit', pr: r.pr, checks: names }); }
    catch (e) { deps.log(`ci: ${id} #${r.pr}: re-run failed (${(e as Error).message}) — retried next pass`, { kind: 'error', ticket: id, reason: 'ci-rerun-failed', pr: r.pr, error: (e as Error).message }); state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, cut: rc.cut }), deps.now())); }
  };

  // 3. each settled ticket.
  for (const r of rows) {
    const id = r.id;
    const t = state.tickets[id];
    const rc = rec(id, r.head);
    const stale = (c: CheckInfo): boolean => staleRed(rc, c, deps);
    const cut = cuts.get(id);
    const isAside = (n: string): boolean => [...(cut?.required ?? []), ...(cut?.optional ?? []), ...(optionalReds.get(id) ?? [])].some((c) => c.name === n); // a cut or a red that does not decide proves nothing
    const pending = (r.checks.length === 0 && !cut) || r.checks.some((c) => c.status === 'pending' || stale(c));
    // a red aggregate means its run is over: the cut behind it is re-run now, whatever another workflow of the head is still doing
    if (pending && cut?.required.some((c) => !c.timedOut) && !r.checks.some((x) => (x.status === 'pending' || stale(x)) && cut.required.some((c) => c.run === x.run))) await rerunCut(r, rc, cut.required);
    if (pending) { // #823: a COMPLETED red on the current head reaches its author now, not when the whole run is over (813's red typecheck sat untold for 30+ min behind 11 queued jobs) — except where a rule says wait
      const early = r.checks.filter((c) => c.status === 'red' && !stale(c) && !rc.env.some((e) => e.name === c.name) && !rc.flaky.includes(c.name) && (redOn.get(keyOf(r.id, c.name)) ?? 0) < 2);
      if (rc.notice && rc.rerun) continue; // #1151: the author already has this head's red, its re-run decides
      if (early.length === 0 || rc.told || carried(id)) continue;
      const names = early.map((c) => c.name).sort();
      const fp = situationFingerprint({ openFindings: early.map(failureSignature), tree: 'ci' });
      if (rc.seen.includes(fp) || (rc.tells[names.join(',')] ?? 0) >= CI_TELLS_MAX) continue; // the same failure again: the settled path parks it, early or not
      if (!t.implementer) continue;
      try { await deps.fleet.wake(t.implementer, renderCiMessage(r.pr, r.head, early, 'running')); }
      catch (e) { deps.log(`ci: ${id} #${r.pr}: author not reachable (${(e as Error).message}) — next pass`, { kind: 'error', ticket: id, reason: 'ci-author-not-reachable', pr: r.pr, actor: t.implementer, error: (e as Error).message }); continue; }
      state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, told: { at: deps.now(), names }, seen: uniq([...x.seen, fp]), tells: { ...x.tells, [names.join(',')]: (x.tells[names.join(',')] ?? 0) + 1 } }), deps.now()));
      res.told.push(id);
      deps.log(`ci: ${id} #${r.pr}: author told early — ${names.join(', ')} red while other checks are still running`, { kind: 'order', order: 'ci', ticket: id, reason: 'ci-red-early', pr: r.pr, actor: t.implementer, head: r.head.slice(0, 12), checks: names });
      continue;
    }
    const reds = r.checks.filter((c) => c.status === 'red');
    // a settled ticket forgets the environment marks of checks that are no longer red
    if (rc.env.some((e) => !reds.some((c) => c.name === e.name))) state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, env: x.env.filter((e) => reds.some((c) => c.name === e.name)) }), deps.now()));

    if (reds.length === 0 && cut?.required.length) { await rerunCut(r, rc, cut.required); continue; }

    if (reds.length === 0) { // green: what a re-run turned green was flaky (unless the environment was blamed for it)
      const flaky = uniq([...(rc.rerun?.names ?? []), ...Object.keys(rc.cut?.jobs ?? {})]).filter((n) => !rc.env.some((e) => e.name === n) && !rc.flaky.includes(n) && !isAside(n));
      // a green closes the episode: what the author was told no longer counts against a later red on another head
      if (flaky.length > 0 || rc.rerun !== null || rc.seen.length > 0 || Object.keys(rc.tells).length > 0) state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, flaky: uniq([...x.flaky, ...flaky]), rerun: null, seen: [], tells: {} }), deps.now())); // the re-run is judged once
      if (flaky.length > 0) { res.flaky.push(...flaky.map((n) => `${id}:${n}`)); deps.log(`ci: ${id} #${r.pr}: ${flaky.join(', ')} green on the re-run — flaky`, { kind: 'flaky', ticket: id, reason: 'green-on-rerun', pr: r.pr, checks: flaky }); }
      const quiet = (rc.rerun?.names ?? []).filter((n) => !flaky.includes(n) && !isAside(n)); // blamed on the environment (or already listed): said too, or the audit keeps waiting for CI
      if (quiet.length > 0) deps.log(`ci: ${id} #${r.pr}: ${quiet.join(', ')} green on the re-run`, { kind: 'skip', ticket: id, reason: 'ci-rerun-green', pr: r.pr, checks: quiet });
      const notice = rc.notice;
      if (notice) { // #1151: ONE message to ignore the red it was told about; an unreachable author is retried next pass
        const known = Object.keys(notice.sigs).filter((n) => !isAside(n)); // a check now cut by time proved nothing about the red it was told
        const gone = known.filter((n) => rc.flaky.includes(n) || flaky.includes(n)); // not listed flaky = the environment's, also on a retry (its mark is dropped by then)
        const env = known.filter((n) => !gone.includes(n));
        if (known.length && t.implementer === notice.ws && deps.fleet.live(notice.ws)) {
          try { await deps.fleet.wake(notice.ws, renderCiCleared(r.pr, r.head, gone, env)); }
          catch (e) { deps.log(`ci: ${id} #${r.pr}: author not reachable (${(e as Error).message}) — next pass`, { kind: 'error', ticket: id, reason: 'ci-author-not-reachable', pr: r.pr, actor: notice.ws, error: (e as Error).message }); continue; }
          deps.log(`ci: ${id} #${r.pr}: author told to ignore the red on ${[...gone, ...env].join(', ')}`, { kind: 'order', order: 'ci-flaky', ticket: id, reason: 'ci-red-cleared', pr: r.pr, actor: notice.ws, head: r.head.slice(0, 12), checks: [...gone, ...env] });
        }
        state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, notice: null }), deps.now()));
      }
      continue;
    }
    if (rc.told) continue; // the author has the red of THIS head; waiting for a fix
    if (carried(id)) { deps.log(`ci: ${id} #${r.pr}: red on ${reds.map((c) => c.name).join(', ')} while an upstream is not merged nor settled green — not its own, waiting`, { kind: 'skip', ticket: id, reason: 'ci-red-carried-from-upstream', pr: r.pr, checks: reds.map((c) => c.name) }); continue; }
    const own = reds;

    const names = own.map((c) => c.name).sort();
    // The ONE automatic re-run of the TICKET (#655: a red is rerun before any verdict; never again, whatever the head) — recorded first, so a crash can never re-run twice.
    // Without a job id on every red a new run cannot be told from the old one: no re-run path (bounded), the author is told straight away.
    const canTell = own.every((c) => c.jobId) || settleOf(deps.options) > 0;
    // An environment red (marked at a pause) gets ONE more re-run once the run resumed — it never counts against the ticket's own re-run — so a ticket never sits on it without a next step.
    const envOpen = own.filter((c) => rc.env.some((e) => e.name === c.name && !e.reran));
    if (envOpen.length > 0) {
      const en = envOpen.map((c) => c.name).sort();
      const mark = (done: boolean) => (s0: CiState) => withCi(s0, id, (x) => ({ ...x, env: x.env.map((e) => (en.includes(e.name) ? { ...e, reran: done } : e)), ...(done && canTell ? { rerun: { at: deps.now(), names: en, jobs: Object.fromEntries(envOpen.filter((c) => c.jobId).map((c) => [c.name, c.jobId as string])) } } : {}) }), deps.now());
      state = ctx.update(mark(true));
      if (canTell) {
        try { await portsOf(deps, state, id).forge.rerun(r.pr, en); res.reran.push(id); deps.log(`ci: ${id} #${r.pr}: environment re-run ${en.join(', ')}`, { kind: 'ci-rerun', ticket: id, reason: 'environment', pr: r.pr, checks: en }); }
        catch (e) { deps.log(`ci: ${id} #${r.pr}: environment re-run failed (${(e as Error).message}) — retried next pass`, { kind: 'error', ticket: id, reason: 'ci-rerun-failed', pr: r.pr, error: (e as Error).message }); state = ctx.update(mark(false)); }
        continue;
      }
    }
    const envSpent = own.some((c) => rc.env.some((e) => e.name === c.name && e.reran));
    if (rc.reruns === 0 && canTell && !envSpent) {
      const jobs: Record<string, string> = {};
      for (const c of own) if (c.jobId) jobs[c.name] = c.jobId;
      const alsoCut = (cut?.required ?? []).filter((c) => c.timedOut && !(c.name in (rc.cut?.jobs ?? {}))); // a required check cut beside the red: re-run with it, and that is its one re-run
      const rerun = [...names, ...alsoCut.map((c) => c.name), ...(alsoCut.length ? (cut?.required ?? []).filter((c) => !c.timedOut).map((c) => c.name) : [])];
      state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, reruns: x.reruns + 1, rerun: { at: deps.now(), names, jobs }, ...(alsoCut.length ? { cut: { at: deps.now(), jobs: { ...x.cut?.jobs, ...Object.fromEntries(alsoCut.map((c) => [c.name, c.jobId ?? c.name])) } } } : {}) }), deps.now()));
      try { await portsOf(deps, state, id).forge.rerun(r.pr, rerun); res.reran.push(id); deps.log(`ci: ${id} #${r.pr}: re-run ${rerun.join(', ')}`, { kind: 'ci-rerun', ticket: id, reason: 'red-first-time', pr: r.pr, checks: rerun }); }
      catch (e) { deps.log(`ci: ${id} #${r.pr}: re-run failed (${(e as Error).message}) — retried next pass`, { kind: 'error', ticket: id, reason: 'ci-rerun-failed', pr: r.pr, error: (e as Error).message }); state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, reruns: x.reruns - 1, rerun: null, cut: rc.cut }), deps.now())); continue; }
      // #1151: the author hears of the red in the same pass, shared or not (the pause, if any, comes after the re-run). Not a failure it was already told: that one parks once confirmed.
      if (!t.implementer || rc.seen.includes(situationFingerprint({ openFindings: own.map(failureSignature), tree: 'ci' })) || (rc.tells[names.join(',')] ?? 0) >= CI_TELLS_MAX) continue;
      try { await deps.fleet.wake(t.implementer, renderCiMessage(r.pr, r.head, own, 'rerunning')); }
      catch (e) { deps.log(`ci: ${id} #${r.pr}: author not reachable (${(e as Error).message}) — told once the re-run has ended`, { kind: 'error', ticket: id, reason: 'ci-author-not-reachable', pr: r.pr, actor: t.implementer, error: (e as Error).message }); continue; }
      const ws = t.implementer;
      state = ctx.update((s) => withCi(s, id, (x) => ({ ...x, notice: { at: deps.now(), ws, sigs: Object.fromEntries(own.map((c) => [c.name, failureSignature(c)])) } }), deps.now()));
      res.told.push(id);
      deps.log(`ci: ${id} #${r.pr}: author told with the re-run — ${names.join(', ')}`, { kind: 'order', order: 'ci', ticket: id, reason: 'ci-red-rerunning', pr: r.pr, actor: ws, head: r.head.slice(0, 12), checks: names });
      continue;
    }
    if (rc.reruns === 0) deps.log(`ci: ${id} #${r.pr}: no job id from the forge — no automatic re-run, the author is told`, { kind: 'skip', ticket: id, reason: 'ci-no-job-id-no-rerun', pr: r.pr });
    // the environment (a check the run blamed at its pause) is waited out, not told
    const tellReds = own;
    // #1151: the re-run of a red the author already has has ended. The same failure = nothing to send, and it now counts as told (a later head repeating it parks).
    const notice = rc.notice && rc.notice.ws === t.implementer ? rc.notice : null;
    const cleared = notice ? Object.keys(notice.sigs).filter((n) => !isAside(n) && !own.some((c) => c.name === n) && !rc.env.some((e) => e.name === n) && !rc.flaky.includes(n)) : [];
    const listCleared = (s0: CiState): CiState => withCi(s0, id, (x) => ({ ...x, notice: null, flaky: uniq([...x.flaky, ...cleared]) }), deps.now());
    const logCleared = (): void => { if (!cleared.length) return; res.flaky.push(...cleared.map((n) => `${id}:${n}`)); deps.log(`ci: ${id} #${r.pr}: ${cleared.join(', ')} green on the re-run — flaky`, { kind: 'flaky', ticket: id, reason: 'green-on-rerun', pr: r.pr, checks: cleared }); };
    if (notice && own.every((c) => notice.sigs[c.name] === failureSignature(c))) {
      const still = own.map((c) => c.name).sort();
      if (cleared.length && deps.fleet.live(notice.ws)) {
        try { await deps.fleet.wake(notice.ws, renderCiCleared(r.pr, r.head, cleared, [], still)); }
        catch (e) { deps.log(`ci: ${id} #${r.pr}: author not reachable (${(e as Error).message}) — next pass`, { kind: 'error', ticket: id, reason: 'ci-author-not-reachable', pr: r.pr, actor: notice.ws, error: (e as Error).message }); continue; }
        deps.log(`ci: ${id} #${r.pr}: author told to ignore the red on ${cleared.join(', ')}`, { kind: 'order', order: 'ci-flaky', ticket: id, reason: 'ci-red-cleared', pr: r.pr, actor: notice.ws, head: r.head.slice(0, 12), checks: cleared });
      }
      const seenFp = situationFingerprint({ openFindings: own.map(failureSignature), tree: 'ci' });
      state = ctx.update((s) => withCi(listCleared(s), id, (x) => ({ ...x, told: { at: notice.at, names: still }, seen: uniq([...x.seen, seenFp]), tells: { ...x.tells, [still.join(',')]: (x.tells[still.join(',')] ?? 0) + 1 } }), deps.now()));
      logCleared();
      deps.log(`ci: ${id} #${r.pr}: ${still.join(', ')} red again with the failure the author already has — nothing sent`, { kind: 'skip', ticket: id, reason: 'ci-red-already-told', pr: r.pr, head: r.head.slice(0, 12), checks: still });
      continue;
    }

    // red again (after the re-run, or after an earlier fix): same failure as the one the author was told → park; else tell.
    const tellNames = tellReds.map((c) => c.name).sort();
    const fp = situationFingerprint({ openFindings: tellReds.map(failureSignature), tree: 'ci' });
    const key = tellNames.join(',');
    if (rc.seen.includes(fp) || (rc.tells[key] ?? 0) >= CI_TELLS_MAX) {
      const reason = `CI: ${tellNames.join(', ')} still red after the author's fix (the same failure twice)`;
      state = ctx.update((s) => parkTicket(s, id, { cause: 'ci', reason }, deps.now()));
      res.parked.push(id);
      deps.log(`ci: ${id} #${r.pr}: parked — ${reason}`, { kind: 'park', ticket: id, reason: 'ci-same-failure-twice', cause: 'ci', pr: r.pr, checks: tellNames, actor: 'a person' });
      continue;
    }
    if (!t.implementer) { deps.log(`ci: ${id} #${r.pr}: red on ${tellNames.join(', ')} and no recorded author to tell`, { kind: 'skip', ticket: id, reason: 'ci-red-no-author', pr: r.pr, checks: tellNames }); continue; }
    try { await deps.fleet.wake(t.implementer, renderCiMessage(r.pr, r.head, tellReds, rc.reruns === 0, cleared)); }
    catch (e) { deps.log(`ci: ${id} #${r.pr}: author not reachable (${(e as Error).message}) — next pass`, { kind: 'error', ticket: id, reason: 'ci-author-not-reachable', pr: r.pr, actor: t.implementer, error: (e as Error).message }); continue; }
    state = ctx.update((s) => withCi(listCleared(s), id, (x) => ({ ...x, told: { at: deps.now(), names: tellNames }, seen: uniq([...x.seen, fp]), tells: { ...x.tells, [key]: (x.tells[key] ?? 0) + 1 } }), deps.now()));
    logCleared();
    res.told.push(id);
    deps.log(`ci: ${id} #${r.pr}: author told — ${tellNames.join(', ')}`, { kind: 'order', order: 'ci', ticket: id, reason: 'ci-red', pr: r.pr, actor: t.implementer, head: r.head.slice(0, 12), checks: tellNames });
  }
  res.paused = !!pausedOf(state);
  return res;
}

// ── #655: a pause never ends the run ───────────────────────────────────────────────────────────────────────────
export interface PauseWatchResult { lifted: boolean; reran: number[]; waitedMs: number }
/**
 * An automatic (environment) pause keeps the loop alive: no order to authors; at each due time (2, 5, 10, 20 min, then every 20) the red
 * checks the pause blamed are re-run; the first green one lifts the pause by itself, and the wait goes to `state.waited` (the report says how long).
 * A pause set by hand has no `auto` record: nothing here touches it (exit 4, `--resume-run`).
 */
export async function stepPauseWatch(ctx: CiCtx): Promise<PauseWatchResult> {
  const { deps } = ctx;
  const out: PauseWatchResult = { lifted: false, reran: [], waitedMs: 0 };
  const pause = pausedOf(ctx.state);
  if (!pause?.auto) return out;
  const auto = pause.auto;
  const mine = (c: CheckInfo): boolean => pause.check === null || c.name === pause.check;
  const rows: Array<{ id: string; pr: number; checks: CheckInfo[] }> = [];
  for (const id of ciTicketIds(ctx.state)) {
    const t = ctx.state.tickets[id];
    if (pause.repo && repoOfTicket(ctx.state, id) !== pause.repo) continue; // the paused repository's pull requests only: the numbers repeat across repositories
    if (pause.prs.length && !pause.prs.includes(t.pr as number)) continue;
    try { rows.push({ id, pr: t.pr as number, checks: (await portsOf(deps, ctx.state, id).forge.checks(t.pr as number, t.head as string)).filter(mine) }); }
    catch (e) { deps.log(`pause: #${t.pr} checks unreadable (${(e as Error).message}) — next pass`, { kind: 'error', ticket: id, reason: 'pause-checks-unreadable', pr: t.pr as number, error: (e as Error).message }); }
  }
  const now = deps.now();
  const waitedMs = Date.parse(now) - Date.parse(pause.at);
  if (rows.some((r) => r.checks.some((c) => c.status === 'green'))) { // the first green re-run: the environment is back
    ctx.update((s) => {
      const p = pausedOf(s);
      if (!p?.auto) return s;
      const lifted = resumeRun(s, now);
      return { ...lifted, waited: [...(lifted.waited ?? []), { at: p.at, until: now, ms: waitedMs, check: p.check, prs: p.prs, reruns: p.auto.tries }] };
    });
    deps.log(`pause: lifted by itself after ${Math.round(waitedMs / 60_000)} min and ${auto.tries} re-run(s) — check ${pause.check ?? '(any)'} is green`, { kind: 'lift', by: 'ci', reason: 'check-green-again', waitedMs, reruns: auto.tries, ...(pause.check ? { check: pause.check } : {}) });
    return { lifted: true, reran: [], waitedMs };
  }
  if (Date.parse(now) < Date.parse(auto.nextAt)) return out;
  if (rows.some((r) => r.checks.some((c) => c.status === 'pending'))) return out; // a re-run is going: its result is read next pass
  const tries = auto.tries + 1;
  const nextAt = new Date(Date.parse(now) + pauseBackoffMs(tries)).toISOString();
  ctx.update((s) => { const p = pausedOf(s); return p?.auto ? { ...s, pause: { ...p, auto: { tries, nextAt } }, updatedAt: now } : s; }); // recorded BEFORE the calls
  for (const r of rows) {
    const reds = r.checks.filter((c) => c.status === 'red').map((c) => c.name).sort();
    if (!reds.length) continue;
    try { await portsOf(deps, ctx.state, r.id).forge.rerun(r.pr, reds); out.reran.push(r.pr); deps.log(`pause: #${r.pr} re-run ${reds.join(', ')} (try ${tries}, next in ${Math.round(pauseBackoffMs(tries) / 60_000)} min)`, { kind: 'ci-rerun', ticket: r.id, reason: 'pause-backoff', pr: r.pr, checks: reds, tries }); }
    catch (e) { deps.log(`pause: #${r.pr} re-run failed (${(e as Error).message}) — next try in ${Math.round(pauseBackoffMs(tries) / 60_000)} min`, { kind: 'error', ticket: r.id, reason: 'pause-rerun-failed', pr: r.pr, error: (e as Error).message }); }
  }
  out.waitedMs = waitedMs;
  return out;
}

// ── decision 9: the optional start check ───────────────────────────────────────────────────────────────────────
export type StartCheckCode = 'start-check-red' | 'start-check-missing' | 'start-check-timeout' | 'start-check-unsupported' | 'start-check-identity';
export type StartCheckResult = { ok: true; skipped?: 'off' | 'already-started'; /** #654: red, then green on the one re-run */ flaky?: string[] } | { ok: false; code: StartCheckCode; detail: string; checks: string[] };

/** The probe branch of a run (one per run: a restarted loop adopts it, never opens a second). */
export const startCheckBranch = (run: string): string => `orchestra-start-check-${run.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 8) || 'run'}`;

/**
 * Off by default. On: an EMPTY pull request into the target, its checks awaited, then closed + its branch deleted (whatever the outcome).
 * A red or MISSING check refuses the start (the loop exits 2 `[run-<code>]`, nothing was launched). Skipped once a ticket has started.
 */
export async function stepStartCheck(ctx: CiCtx): Promise<StartCheckResult> {
  const { deps } = ctx;
  if (!deps.options.startCheck) return { ok: true, skipped: 'off' };
  if (Object.values(ctx.state.tickets).some((t) => t.status !== 'todo' || t.start !== undefined)) return { ok: true, skipped: 'already-started' };
  const { emptyBranch, deleteBranch } = deps.git;
  if (!emptyBranch || !deleteBranch) return { ok: false, code: 'start-check-unsupported', detail: 'the git port cannot create + delete the probe branch (GitPort.emptyBranch / deleteBranch)', checks: [] };
  const branch = startCheckBranch(deps.run);
  const base = ctx.state.target;
  let required: string[] | null = null;
  try { required = decidingNames(await deps.forge.requiredChecks?.(base), deps.options.requiredChecks); } catch { /* unreadable: every check decides */ }
  const poll = deps.options.pollMs ?? 15_000;
  const timeout = deps.options.startCheckTimeoutMs ?? 30 * 60_000;
  const missingAfter = deps.options.startCheckMissingMs ?? 120_000;
  let pr: number | null = null;
  try {
    let head: string;
    try { ({ head } = await emptyBranch.call(deps.git, branch, base)); }
    catch (e) { if (e instanceof StartCheckIdentityError) return { ok: false, code: 'start-check-identity', detail: e.message, checks: [] }; throw e; }
    pr = (await deps.forge.openPr({ branch, base, title: `start-check: empty pull request of run ${deps.run} — do not merge` })).n;
    deps.log(`start-check: #${pr} (${branch} → ${base}) opened, waiting for its checks`, { kind: 'start-check', reason: 'opened', pr, branch });
    let waited = 0;
    let lastError: string | null = null;
    // #654: a red is re-run ONCE before it refuses the start; the old run still showing is waited out (same job id; no id: the settle time)
    let rerun: { names: string[]; at: number; jobs: Record<string, string> } | null = null;
    for (;;) {
      let checks: CheckInfo[] = [];
      try { checks = await deps.forge.checks(pr, head); lastError = null; } catch (e) { lastError = (e as Error).message; deps.log(`start-check: checks unreadable (${lastError})`, { kind: 'error', reason: 'start-check-checks-unreadable', error: lastError }); }
      const roles = judgeHead(checks, required);
      const deciding = checks.filter((c) => roles.get(c) !== 'optional');
      const red = deciding.filter((c) => c.status === 'red');
      const stale = (c: CheckInfo): boolean => rerun !== null && waited - rerun.at < (deps.options.rerunExpireMs ?? 600_000) && ((c.jobId !== undefined && rerun.jobs[c.name] === c.jobId) || (!c.jobId && waited - rerun.at < settleOf(deps.options)));
      if (red.length > 0 && red.every(stale)) { await deps.sleep(poll); waited += poll; continue; }
      if (red.length > 0 && rerun === null) {
        const names = red.map((c) => c.name).sort();
        const jobs: Record<string, string> = {};
        for (const c of red) if (c.jobId) jobs[c.name] = c.jobId;
        rerun = { names, at: waited, jobs };
        try { await deps.forge.rerun(pr, names); deps.log(`start-check: #${pr} red on ${names.join(', ')} — re-run once before any verdict`, { kind: 'start-check', reason: 'red-rerun', pr, checks: names }); await deps.sleep(poll); waited += poll; continue; }
        catch (e) { deps.log(`start-check: re-run failed (${(e as Error).message}) — the red stands`, { kind: 'error', reason: 'start-check-rerun-failed', error: (e as Error).message }); }
      }
      if (red.length > 0) return { ok: false, code: 'start-check-red', detail: `check ${red.map((c) => `"${c.name}"`).join(', ')} is red on the empty pull request #${pr} into ${base}${red[0].logExtract ? `\n${red[0].logExtract.slice(-500)}` : ''}`, checks: red.map((c) => c.name) };
      if (deciding.length > 0 && deciding.every((c) => c.status === 'green') && (required ?? []).every((n) => checks.some((c) => c.name === n))) return rerun ? { ok: true, flaky: rerun.names } : { ok: true };
      if (checks.length === 0 && waited >= missingAfter) return { ok: false, code: 'start-check-missing', detail: `no check ran on the empty pull request #${pr} into ${base} after ${Math.round(waited / 1000)} s${lastError ? ` — the forge could not be read: ${lastError}` : ''}`, checks: [] };
      if (waited >= timeout) return { ok: false, code: 'start-check-timeout', detail: `checks still pending on #${pr} after ${Math.round(waited / 1000)} s: ${checks.filter((c) => c.status === 'pending').map((c) => c.name).join(', ')}${lastError ? ` — last forge error: ${lastError}` : ''}`, checks: checks.filter((c) => c.status === 'pending').map((c) => c.name) };
      await deps.sleep(poll);
      waited += poll;
    }
  } finally { // the PR and its branch are removed whatever happened (a kill mid-check leaves them: the next start adopts the same branch)
    if (pr !== null) { try { await deps.forge.close(pr); } catch (e) { deps.log(`start-check: closing #${pr} failed (${(e as Error).message})`, { kind: 'error', reason: 'start-check-close-failed', pr, error: (e as Error).message }); } }
    try { await deleteBranch.call(deps.git, branch); } catch (e) { deps.log(`start-check: deleting ${branch} failed (${(e as Error).message})`, { kind: 'error', reason: 'start-check-delete-failed', branch, error: (e as Error).message }); }
  }
}
