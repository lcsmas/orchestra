// #614 (spec #601, ledger #613) — the LIVE ForgePort of the Boucle: the pull-request host through `gh` (argv, never a shell), behind an injected runner.
// A MERGE never goes around the shipped `deliver`: production wires `deliver` here, so every refusal of that verb (review verdict, CI, upstream order, acceptance, follow-up) is the loop's refusal. The bare `gh pr merge` below is
// only the fallback of a rig that has no run state; the CLI (src/cli/fanout-run-live.ts) never uses it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CiJobLog, CiReport, ForgeCheck, ForgePort } from './fanout-loop-ports.ts';
import { junitVerdicts, parseJUnit, type JUnitCase } from './junit.ts';
import type { ExecResult } from './fanout-loop-live-git.ts';
import { FanoutStateError } from './fanout-state.ts';
import { readCutByTime, readRequiredChecks } from './fanout-ci-cut.ts';
import { classifyMergeFailure, isMergeConflict, isUserStep, normaliseRollupItem, parseActionsJobUrl, type RollupItem } from './fanout-deliver.ts';

export type Gh = (args: string[]) => Promise<ExecResult>;
export interface MergeAnswer { ok: boolean; reason?: string; detail?: string }

export interface LiveForgeDeps {
  gh: Gh;
  /** `owner/name`; absent = the repository of the working directory. */
  repo?: string;
  /** The merge, through the shipped `deliver` (production). `reason` = deliver's refusal reason (`head-moved`, `ci-red`, `record-missing`, …). */
  deliver?: (i: { n: number; head: string; method: 'merge' | 'squash' | 'rebase' }) => Promise<MergeAnswer>;
  /** Rigs only: merge with a bare `gh pr merge --merge --match-head-commit` (NO review / CI / upstream gate). Without `deliver` AND without this, `merge` refuses to run. */
  bareMerge?: true;
  /** The branch's current head (the git port's `head`): a MERGED pull request is adopted by `openPr` only when it is THIS head's (a reused branch name with an old merged PR gets a new one). */
  branchHead?: (branch: string) => Promise<string | null>;
  /** #929 — the text of the JUnit report files (`*.xml`) inside the artifact `name` of Actions run `run`. Default: `gh run download` into a scratch directory, removed after. A refusal throws (the loop waits, never reads « no report »). Rigs inject their own. */
  fetchReport?: (run: string, name: string) => Promise<string[]>;
  /** Pauses (re-run waits for the run to finish). Default: real timers. */
  sleep?: (ms: number) => Promise<void>;
  /** A re-run needs its Actions run COMPLETED: wait this long for the run's other jobs (default 20 min, polled every 15 s). */
  rerunWaitMs?: number;
  /** Longest log extract kept for a red check (chars). */
  extractChars?: number;
}

type Row = RollupItem & { completedAt?: string; startedAt?: string };
const PR_STATES: Record<string, 'open' | 'merged' | 'closed'> = { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed' };

export class ForgeGhError extends FanoutStateError {}

export function createLiveForge(deps: LiveForgeDeps): ForgePort & { /** the red-check runs a re-run would touch (rig/diagnostics) */ failedRuns(n: number, names: string[]): Promise<string[]> } {
  const repoArgs = deps.repo ? ['--repo', deps.repo] : [];
  const gh = async (args: string[]): Promise<string> => {
    const r = await deps.gh(args);
    if (r.code !== 0) throw new ForgeGhError(`gh ${args.slice(0, 2).join(' ')} failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    return r.stdout;
  };
  const json = async <T>(args: string[]): Promise<T> => { const o = await gh(args); try { return JSON.parse(o) as T; } catch { throw new ForgeGhError(`gh ${args.slice(0, 2).join(' ')}: not JSON: ${o.slice(0, 120)}`); } };
  const extractChars = deps.extractChars ?? 2000;

  // #823 — a pass reads one pull request from many steps (reconcile, ci, deliver, the pre-read): ONE `gh pr view` per PR per pass (state + head + mergeable + checks), forgotten at `beginPass()` and by any write to that PR. Off until a pass is announced: a caller with no pass reads every time, as in #614.
  type Snap = { state: string; headRefOid: string; mergeable?: string; statusCheckRollup?: Row[] };
  let scoped = false;
  let snaps = new Map<number, Promise<Snap>>();
  let memos = new Map<string, Promise<unknown>>();
  const view = (n: number, fresh = false): Promise<Snap> => {
    const have = scoped && !fresh ? snaps.get(n) : undefined;
    if (have) return have;
    const p = json<Snap>(['pr', 'view', String(n), '--json', 'state,headRefOid,mergeable,statusCheckRollup', ...repoArgs]);
    if (scoped) { snaps.set(n, p); p.catch(() => { if (snaps.get(n) === p) snaps.delete(n); }); } // a failed read is not kept
    return p;
  };
  /** one `gh run list` / log read per key per pass (a write to any PR forgets them: its head may have moved) */
  const once = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    if (!scoped) return read();
    const have = memos.get(key);
    if (have) return have as Promise<T>;
    const p = read();
    memos.set(key, p);
    p.catch(() => { if (memos.get(key) === p) memos.delete(key); });
    return p;
  };
  const runsOf = (head: string): Promise<Array<{ databaseId: number }>> => once(`runs:${head}`, () => json<Array<{ databaseId: number }>>(['run', 'list', '--commit', head, '--json', 'databaseId', '--limit', '20', ...repoArgs])); // the Actions runs of a head: one list per pass
  const reports = new Map<string, JUnitCase[] | null>(); // #929: run/artifact id → the testcases of that (immutable) JUnit artifact; null = it holds no JUnit report
  const JUNIT_NAME = /junit|xunit|test[-_ ]?results?/i; // an artifact is read as a test report only when its name says so
  const fetchReport = deps.fetchReport ?? (async (run: string, name: string): Promise<string[]> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fanout-junit-'));
    try {
      await gh(['run', 'download', run, '-n', name, '-D', dir, ...repoArgs]);
      const out: string[] = [];
      const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.xml$/i.test(e.name)) out.push(fs.readFileSync(f, 'utf8')); } };
      walk(dir);
      return out;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const hasRuns = new Map<string, number>(); // head → how many Actions runs it was seen with (> 0 only)
  const ciLogs = new Map<string, { sig: string; value: { runs: number; jobs: CiJobLog[]; reports: CiReport[] } }>(); // head+files → the logs read while every job was finished, with the rollup they were read under
  /** #929 — the JUnit reports an Actions run published (an artifact is immutable: read once, kept), with what each says of `files`. A listing or download that fails is an error — the loop waits, it never reads « no report » from a failure. */
  async function reportsOf(runId: string, files: string[]): Promise<CiReport[]> {
    const reps: CiReport[] = [];
    const listed = (await json<{ artifacts?: Array<{ id: number; name: string; expired?: boolean; created_at?: string }> }>(['api', `repos/${deps.repo ?? '{owner}/{repo}'}/actions/runs/${runId}/artifacts?per_page=100`])).artifacts ?? [];
    for (const art of listed) {
      if (art.expired || !JUNIT_NAME.test(art.name)) continue;
      const rk = `${runId}/${art.id}`;
      let cases = reports.get(rk);
      if (cases === undefined) {
        const all: JUnitCase[] = []; let any = false;
        for (const text of await fetchReport(runId, art.name)) { const c = parseJUnit(text); if (c) { any = true; all.push(...c); } }
        cases = any ? all : null;
        if (reports.size >= 60) reports.delete(reports.keys().next().value as string);
        reports.set(rk, cases);
      }
      if (cases) reps.push({ name: art.name, id: String(art.id), run: runId, ...(art.created_at ? { at: art.created_at } : {}), cases: cases.length, files: junitVerdicts(cases, files) });
    }
    return reps;
  }

  const wrote = (n: number): void => { snaps.delete(n); memos = new Map(); ciLogs.clear(); };

  async function rowsOf(n: number, head: string): Promise<Row[]> {
    const v = await view(n);
    if (!(v.headRefOid.startsWith(head) || head.startsWith(v.headRefOid))) return []; // the PR moved: these checks belong to another head
    return v.statusCheckRollup ?? [];
  }
  const nameOf = (r: Row): string => r.name ?? r.context ?? 'unnamed-check';
  const statusOf = (r: Row): ForgeCheck['status'] => { const s = normaliseRollupItem(r, () => null).state; return s === 'pending' ? 'pending' : s === 'failure' ? 'red' : 'green'; }; // neutral / skipped = not red
  const jobIdOf = (r: Row): string | undefined => {
    const j = parseActionsJobUrl(r.detailsUrl ?? r.targetUrl);
    if (j?.job) return j.job; // a re-run of a job is a NEW job id
    const stamp = r.startedAt ?? r.completedAt;
    return j ? `${j.run}@${stamp ?? ''}` : stamp ? `${nameOf(r)}@${stamp}` : undefined;
  };

  /** Review 614 BLOCKING-1: a green Actions job carries the count of USER steps that succeeded (`gh run view --json jobs`): the loop's `decideDelivery` refuses a green that proves nothing ran. An external status has no steps to count (undefined: refused too).
   *  The jobs of a run are read ONCE (the promise is shared by the N jobs asked at once); a job the cached list does not hold (a re-run made new jobs of the same run) re-reads it. */
  type JobRow = { databaseId?: number; name?: string; status?: string; conclusion?: string; completedAt?: string; steps?: Array<{ name?: string; conclusion?: string }> };
  const runJobs = new Map<string, Promise<JobRow[]>>();
  const jobsOf = (run: string, fresh = false): Promise<JobRow[]> => {
    const have = runJobs.get(run);
    if (have && !fresh) return have;
    const p = json<{ jobs?: JobRow[] }>(['run', 'view', run, '--json', 'jobs', ...repoArgs]).then((x) => x.jobs ?? []);
    runJobs.set(run, p);
    p.catch(() => { if (runJobs.get(run) === p) runJobs.delete(run); }); // a failure is not cached
    return p;
  };
  async function stepsOf(r: Row): Promise<number | undefined> {
    if (normaliseRollupItem(r, () => null).state !== 'success') return undefined;
    const j = parseActionsJobUrl(r.detailsUrl ?? r.targetUrl);
    if (!j || j.job === null) return undefined; // a check linked to a whole run (no job): its steps cannot be told — refused, never summed over the run's jobs
    const count = (jobs: JobRow[]): number | null => { const mine = jobs.filter((x) => String(x.databaseId) === j.job); return mine.length ? mine.reduce((a2, x) => a2 + (x.steps ?? []).filter((st) => (st.conclusion ?? '').toLowerCase() === 'success' && isUserStep(st.name)).length, 0) : null; };
    let n = count(await jobsOf(j.run));
    if (!n) n = count(await jobsOf(j.run, true)); // unknown job (a re-run made it) or 0 steps (the cached list was read while it was still running): read again once
    if (n === null) throw new ForgeGhError(`gh run view ${j.run}: job ${j.job} not found`); // fail closed: never "no steps to worry about"
    return n;
  }

  const extracts = new Map<string, string>(); // #823: the failed log of a COMPLETED red job never changes (a re-run makes a new job id): read once, kept for the run's life (bounded)
  const noLog = new Map<string, number>(); // #823: `gh run view --log-failed` of a run still going has no log (it exits 1): asked again only when the number of unfinished jobs of the PR changed
  async function logExtract(r: Row, unfinished: number): Promise<string | undefined> {
    const j = parseActionsJobUrl(r.detailsUrl ?? r.targetUrl);
    if (!j) return undefined;
    const key = j.job ? `${j.run}/${j.job}` : null;
    const kept = key ? extracts.get(key) : undefined;
    if (kept !== undefined) return kept;
    if (key && noLog.get(key) === unfinished) return undefined;
    try {
      const out = await gh(['run', 'view', j.run, ...(j.job ? ['--job', j.job] : []), '--log-failed', ...repoArgs]);
      const text = out.trim();
      const got = text ? text.slice(-extractChars) : undefined;
      if (key && got !== undefined) { if (extracts.size >= 200) extracts.delete(extracts.keys().next().value as string); extracts.set(key, got); }
      else if (key) { if (noLog.size >= 200) noLog.delete(noLog.keys().next().value as string); noLog.set(key, unfinished); }
      return got;
    } catch { // an unreadable log never hides the red; `gh` refuses (exit 1) while the run is still going — asked again when a job of the PR finishes — and any other failure is asked again next pass
      if (key && unfinished > 0) { if (noLog.size >= 200) noLog.delete(noLog.keys().next().value as string); noLog.set(key, unfinished); }
      return undefined;
    }
  }

  const cuts = new Map<string, boolean>(); // job id → was it cut by its time limit (a finished job never changes; « no proof yet » is not kept)
  async function timedOut(r: Row): Promise<boolean> {
    const job = parseActionsJobUrl(r.detailsUrl ?? r.targetUrl)?.job;
    if (!job) return false;
    const kept = cuts.get(job);
    if (kept !== undefined) return kept;
    const got = await readCutByTime(deps.gh, deps.repo, job, r.conclusion ?? '');
    if (got !== null) { if (cuts.size >= 200) cuts.delete(cuts.keys().next().value as string); cuts.set(job, got); }
    return got === true;
  }

  async function failedRuns(n: number, names: string[]): Promise<string[]> {
    const v = await view(n);
    const runs = new Set<string>();
    for (const r of v.statusCheckRollup ?? []) { if (names.includes(nameOf(r)) && statusOf(r) === 'red') { const j = parseActionsJobUrl(r.detailsUrl ?? r.targetUrl); if (j) runs.add(j.run); } }
    return [...runs];
  }

  return {
    failedRuns,
    beginPass() { scoped = true; snaps = new Map(); memos = new Map(); },
    prefetch(ns) { for (const n of ns) void view(n).catch(() => { /* the step that needs it reads again and says why */ }); }, // #823: the pass's pull requests are read at once, not one step after the other
    async openPr({ branch, base, title }) {
      type Row = { number: number; state: string; headRefOid?: string };
      const list = async (): Promise<Row[]> => json(['pr', 'list', '--head', branch, '--base', base, '--state', 'all', '--json', 'number,state,headRefOid', '--limit', '20', ...repoArgs]);
      const tip = deps.branchHead ? await deps.branchHead(branch) : null;
      const pick = (rows: Row[]): number | null => (rows.find((r) => r.state === 'OPEN') ?? rows.find((r) => r.state === 'MERGED' && (!deps.branchHead || (tip !== null && r.headRefOid === tip))))?.number ?? null;
      const have = pick(await list());
      if (have !== null) return { n: have };
      const r = await deps.gh(['pr', 'create', '--head', branch, '--base', base, '--title', title, '--body', `Opened by \`orchestra fanout run\` for branch \`${branch}\`.`, ...repoArgs]);
      if (r.code !== 0) {
        const again = pick(await list()); // lost a race with a second opener: adopt its PR, never open two
        if (again !== null) return { n: again };
        throw new ForgeGhError(`gh pr create failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
      }
      const m = /\/pull\/(\d+)\s*$/.exec(r.stdout.trim());
      if (!m) throw new ForgeGhError(`gh pr create: no pull request number in ${JSON.stringify(r.stdout.trim().slice(0, 120))}`);
      return { n: Number(m[1]) };
    },

    async prState(n) {
      let v = await view(n);
      if (v.state === 'OPEN' && (v.mergeable ?? 'UNKNOWN') === 'UNKNOWN') v = await view(n, true); // GitHub computes mergeability lazily: ask once more (the loop reads again next pass)
      const state = PR_STATES[v.state];
      if (!state) throw new ForgeGhError(`gh pr view ${n}: unknown state ${JSON.stringify(v.state)}`);
      return { state, head: v.headRefOid, mergeable: v.mergeable === 'MERGEABLE' || v.mergeable === 'CONFLICTING' ? v.mergeable : 'UNKNOWN' };
    },

    async checks(n, head) { // #823: the loop asks twice per pass (ci, deliver): one read
      return once(`checks:${n}:${head}`, async () => {
      const rows = (await rowsOf(n, head)).filter((r) => normaliseRollupItem(r, () => null).state !== 'neutral'); // a skipped / neutral job is neither green nor red: `deliver` ignores it, so does the loop
      const unfinished = rows.filter((r) => statusOf(r) === 'pending').length;
      return Promise.all(rows.map(async (r): Promise<ForgeCheck> => {
        const status = statusOf(r);
        const jobId = jobIdOf(r);
        const at = r.completedAt && !r.completedAt.startsWith('0001') ? r.completedAt : undefined;
        const extract = status === 'red' ? await logExtract(r, unfinished) : undefined;
        const cut = status === 'red' && await timedOut(r);
        const steps = status === 'green' ? await stepsOf(r) : undefined;
        const run = parseActionsJobUrl(r.detailsUrl ?? r.targetUrl)?.run;
        const startedAt = r.startedAt && !r.startedAt.startsWith('0001') ? r.startedAt : undefined;
        return { name: nameOf(r), status, ...(jobId ? { jobId } : {}), ...(steps !== undefined ? { steps } : {}), ...(extract ? { logExtract: extract } : {}), ...(at ? { at } : {}), ...(cut ? { timedOut: true as const } : {}), ...(run ? { run } : {}), ...(startedAt ? { startedAt } : {}) };
      }));
      });
    },

    requiredChecks: (branch) => once(`required:${branch}`, () => readRequiredChecks(deps.gh, deps.repo, branch)),

    async rerun(n, names) {
      const runs = await failedRuns(n, names);
      if (!runs.length) throw new ForgeGhError(`no re-runnable Actions job behind ${names.join(', ') || '(no check)'} on #${n} (an external status has no run to re-run)`);
      // GitHub re-runs a run only once it is COMPLETED: the red job's siblings may still be going — wait for them (bounded), never re-run into a refusal that would end the loop
      const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      for (let waited = 0; ; waited += 15_000) {
        const v = await view(n, true);
        const inRed = (r: Row): boolean => { const j = parseActionsJobUrl(r.detailsUrl ?? r.targetUrl); return !!j && runs.includes(j.run); }; // only the red run's own jobs: a required external status stuck EXPECTED is not a sibling
        if (!(v.statusCheckRollup ?? []).some((r) => inRed(r) && statusOf(r) === 'pending')) break;
        if (waited >= (deps.rerunWaitMs ?? 20 * 60_000)) throw new ForgeGhError(`#${n}: the Actions run is still in progress after ${Math.round(waited / 60_000)} min — it cannot be re-run yet`);
        await sleep(15_000);
      }
      wrote(n);
      for (const run of runs) await gh(['run', 'rerun', run, '--failed', ...repoArgs]); // the red jobs only
    },

    async merge(n, matchHead, method) {
      wrote(n);
      if (deps.deliver) return deps.deliver({ n, head: matchHead, method });
      if (!deps.bareMerge) throw new ForgeGhError('the live forge has no `deliver` wired: a merge is never done around it (rigs pass bareMerge: true)');
      const r = await deps.gh(['pr', 'merge', String(n), `--${method}`, '--match-head-commit', matchHead, ...repoArgs]);
      if (r.code === 0) return { ok: true };
      return { ok: false, reason: classifyMergeFailure(r.stderr) === 'head-moved' ? 'head-moved' : isMergeConflict(r.stderr) ? 'merge-conflict' : 'gh-failed', detail: r.stderr.trim().slice(0, 300) };
    },

    async close(n, comment) {
      const v = await json<{ state: string }>(['pr', 'view', String(n), '--json', 'state', ...repoArgs]);
      if (v.state !== 'OPEN') return; // closing a merged / closed PR is a no-op, never an error
      wrote(n);
      await gh(['pr', 'close', String(n), ...(comment ? ['--comment', comment] : []), ...repoArgs]); // never `--delete-branch`: the branch stays
    },

    async reopen(n) {
      const v = await json<{ state: string }>(['pr', 'view', String(n), '--json', 'state', ...repoArgs]);
      if (v.state !== 'CLOSED') return; // open / merged: nothing to reopen
      wrote(n);
      await gh(['pr', 'reopen', String(n), ...repoArgs]);
    },

    /** #775 — the Actions runs GitHub holds for this head (any workflow, any state): `gh run list --commit`. A head the PR has moved off is not the one asked about: unknown. */
    async actionsRuns(n, head) {
      const v = await view(n);
      if (!(v.headRefOid.startsWith(head) || head.startsWith(v.headRefOid))) return null;
      const known = hasRuns.get(v.headRefOid);
      if (known) return known; // a head that has runs keeps them: the rule only fires on ZERO
      const k = Math.min(5, (await runsOf(v.headRefOid)).length); // the count is capped as it was when the list was (--limit 5)
      if (k > 0) { if (hasRuns.size >= 200) hasRuns.delete(hasRuns.keys().next().value as string); hasRuns.set(v.headRefOid, k); }
      return k;
    },

    /** #794 — the PR body (the implementer's `## Criteria tests` names the test files before any review). */
    /** #977 — the state of an issue of the run's repository (`gh issue view`); an unreadable answer is null, never « closed ». */
    async issueState(n) { try { const v = await json<{ state?: string }>(['issue', 'view', String(n), '--json', 'state', ...repoArgs]); return v.state === 'CLOSED' ? 'closed' : v.state === 'OPEN' ? 'open' : null; } catch { return null; } },
    async prBody(n) { return (await json<{ body?: string }>(['pr', 'view', String(n), '--json', 'body', ...repoArgs])).body ?? ''; },

    /** #794 / #929 — the Actions of EXACTLY this head: its jobs' states and the JUnit reports its runs published as artifacts, with what they say of each asked test file (`gh run list --commit`, `gh run view --json jobs`, `gh api …/artifacts`, `gh run download`). The console log is never read. A head the PR has moved off is unknown; a report that cannot be fetched is an error (the loop waits, never reads « absent »). */
    async ciTestLog(n, head, files) {
      const v = await view(n);
      if (!(v.headRefOid.startsWith(head) || head.startsWith(v.headRefOid))) { return null; }
      // #823: what the Actions logs say of a head whose every job is FINISHED does not change while the rollup is the same (a re-run changes a job's status and times): read once, kept until the rollup moves
      const rows = v.statusCheckRollup ?? [];
      const sig = rows.map((r) => `${nameOf(r)}|${r.status ?? r.state ?? ''}|${r.conclusion ?? ''}|${r.startedAt ?? ''}|${r.completedAt ?? ''}`).join(';');
      const ckey = `${v.headRefOid}:${[...files].sort().join(',')}`;
      const done = rows.length > 0 && rows.every((r) => statusOf(r) !== 'pending');
      const kept = ciLogs.get(ckey);
      if (done && kept && kept.sig === sig) return kept.value;
      const value = await once(`ci:${ckey}`, async () => {
      const runs = await runsOf(v.headRefOid);
      const out: CiJobLog[] = [], reps: CiReport[] = [];
      for (const run of runs) {
        const runId = String(run.databaseId);
        for (const j of await jobsOf(runId, true)) {
          const done = (j.status ?? 'completed').toLowerCase() === 'completed', concl = (j.conclusion ?? '').toLowerCase();
          const status: CiJobLog['status'] = !done ? 'pending' : concl === 'skipped' ? 'skipped' : concl === 'success' || concl === 'neutral' ? 'green' : 'red';
          out.push({ name: j.name ?? 'unnamed-job', jobId: String(j.databaseId ?? ''), status, ...(j.completedAt && !j.completedAt.startsWith('0001') ? { doneAt: j.completedAt } : {}) });
        }
        reps.push(...await reportsOf(runId, files)); // #929
      }
      return { runs: runs.length, jobs: out, reports: reps };
      });
      if (done) { if (ciLogs.size >= 50) ciLogs.delete(ciLogs.keys().next().value as string); ciLogs.set(ckey, { sig, value }); }
      return value;
    },

    /** #929 — does the target's CI publish a JUnit report? Read where the CI actually runs: the latest finished runs of the pull requests INTO the target (a `pull_request`-only workflow, like Orchestra's, never runs on the target itself), then the target's own latest runs. `reports` = the usable reports of the first run that holds any (0 = none of the runs seen publishes one). */
    async targetCiReport(branch) {
      const finished = async (args: string[]): Promise<number[]> => (await json<Array<{ databaseId: number; status?: string }>>(['run', 'list', ...args, '--json', 'databaseId,status', ...repoArgs])).filter((r) => (r.status ?? 'completed').toLowerCase() === 'completed').map((r) => r.databaseId);
      let seen = 0;
      const prs = await json<Array<{ headRefOid: string }>>(['pr', 'list', '--base', branch, '--state', 'all', '--limit', '6', '--json', 'headRefOid', ...repoArgs]);
      for (const pr of prs) for (const run of await finished(['--commit', pr.headRefOid, '--limit', '3'])) { seen++; const reps = await reportsOf(String(run), []); if (reps.some((r) => r.cases > 0)) return { runs: seen, reports: reps.length }; }
      for (const run of await finished(['--branch', branch, '--limit', '10'])) { seen++; const reps = await reportsOf(String(run), []); if (reps.some((r) => r.cases > 0)) return { runs: seen, reports: reps.length }; }
      return { runs: seen, reports: 0 };
    },

    /** #775 — dispatch the head's workflows again with NO new sha: close + reopen the PR (the workflow's `pull_request` listens to `reopened`). A reopen that fails is tried once more at once — a PR left closed is the next pass's `reopenClosed`, never the end of the ticket. */
    async redeliver(n, head) {
      const v = await view(n, true);
      if (v.state !== 'OPEN') throw new ForgeGhError(`#${n} is ${v.state.toLowerCase()}: nothing to re-deliver`);
      if (!(v.headRefOid.startsWith(head) || head.startsWith(v.headRefOid))) throw new ForgeGhError(`#${n} moved off ${head.slice(0, 12)}: nothing to re-deliver`);
      wrote(n);
      await gh(['pr', 'close', String(n), ...repoArgs]);
      try { await gh(['pr', 'reopen', String(n), ...repoArgs]); } catch { await gh(['pr', 'reopen', String(n), ...repoArgs]); }
      return { via: 'reopen' as const };
    },
  };
}
