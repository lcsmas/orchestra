// A CI job cut by its time limit (`cancelled` + the « exceeded the maximum execution time » annotation) proves nothing about the code. What it costs depends on what GitHub
// REQUIRES on the target branch (rulesets + branch protection): required → one re-run then park; not required → unproven, the merge goes on. No list of checks lives in Orchestra.
// Nothing declared, or unreadable → a cut check is a red like any other: a badly set up repository never gets more permissive.

export type CutGh = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

const TIME_LIMIT = /exceeded the maximum execution time/i;
/** The answers that will not change by asking again (no access, no such thing). Any other failure is transient. */
const PERMANENT = /HTTP 40[34]|Not Found|Resource not accessible/i;

/** Was job `jobId` (an Actions job id = its check-run id), concluded `conclusion`, cut by its time limit? `cancelled` alone is also `concurrency` or a human: only the annotation proves the limit.
 *  true / false = read; null = no proof either way yet (no annotation, or no access); THROWS on a transient failure (the caller asks again). */
export async function readCutByTime(gh: CutGh, repo: string | undefined, jobId: string, conclusion: string): Promise<boolean | null> {
  const c = conclusion.toUpperCase();
  if (c === 'TIMED_OUT') return true;
  if (c !== 'CANCELLED') return false;
  const r = await gh(['api', `repos/${repo ?? '{owner}/{repo}'}/check-runs/${jobId}/annotations?per_page=100`]);
  if (r.code !== 0) {
    if (PERMANENT.test(r.stderr)) return null;
    throw new Error(`annotations of job ${jobId} unreadable: ${r.stderr.trim().slice(0, 200)}`);
  }
  try {
    const list = JSON.parse(r.stdout) as Array<{ message?: string }>;
    if (!list.length) return null;
    return list.some((a) => TIME_LIMIT.test(a.message ?? ''));
  } catch { return null; }
}

/** The status check names GitHub requires on `branch`: rulesets AND classic branch protection. [] = none declared. null = could not tell (either read failed, or a
 *  « required workflows » rule whose check names cannot be listed). */
export async function readRequiredChecks(gh: CutGh, repo: string | undefined, branch: string): Promise<string[] | null> {
  const base = `repos/${repo ?? '{owner}/{repo}'}`;
  const read = async (path: string): Promise<unknown> => {
    let r = await gh(['api', path]);
    if (r.code !== 0 && !PERMANENT.test(r.stderr)) r = await gh(['api', path]); // one blip must not turn a cut into an order to an agent
    if (r.code !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout);
  };
  try {
    const names = new Set<string>();
    for (let page = 1; ; page++) {
      const rules = await read(`${base}/rules/branches/${encodeURIComponent(branch)}?per_page=100&page=${page}`) as Array<{ type?: string; parameters?: { required_status_checks?: Array<{ context?: string }> } }>;
      if (!Array.isArray(rules)) return null;
      for (const rule of rules) {
        if (rule.type === 'workflows') return null;
        if (rule.type !== 'required_status_checks') continue;
        const list = rule.parameters?.required_status_checks;
        if (!Array.isArray(list)) return null;
        for (const c of list) if (c.context) names.add(c.context);
      }
      if (rules.length < 100) break;
    }
    // the branch itself carries the classic protection's summary, readable without admin rights (the `/protection` route answers 404 to a non-admin)
    const b = await read(`${base}/branches/${encodeURIComponent(branch)}`) as { protected?: boolean; protection?: { required_status_checks?: { enforcement_level?: string; contexts?: string[]; checks?: Array<{ context?: string }> } } };
    if (typeof b.protected !== 'boolean' || (b.protected && !b.protection)) return null;
    const rs = b.protection?.required_status_checks;
    if (rs && rs.enforcement_level !== 'off') {
      for (const c of rs.contexts ?? []) names.add(c);
      for (const c of rs.checks ?? []) if (c.context) names.add(c.context);
    }
    return [...names].sort();
  } catch { return null; }
}

/** What the rule says of one check: null = not a time cut, or GitHub declares nothing to judge it by (then it is an ordinary red). */
export function cutKindOf(check: { name: string; timedOut?: boolean }, required: readonly string[] | null | undefined): 'required' | 'optional' | null {
  if (!check.timedOut || !required || required.length === 0) return null;
  return required.includes(check.name) ? 'required' : 'optional';
}

export interface CutCheck { name: string; timedOut?: boolean; /** the Actions run of the job (absent = unknown) */ run?: string; startedAt?: string; /** when it ended */ at?: string }

/** What each RED check of one head is to the rule (absent = an ordinary red). A job cut behind a required aggregate (`needs:`) is not required by name: it counts
 *  as `required`, and the aggregate as its `carrier`, when every other red of the same workflow run is a required check that STARTED once the cuts had ended. */
export function cutKinds<T extends CutCheck>(reds: readonly T[], required: readonly string[] | null | undefined): Map<T, 'required' | 'optional' | 'carrier'> {
  const out = new Map<T, 'required' | 'optional' | 'carrier'>();
  for (const c of reds) {
    const k = cutKindOf(c, required);
    if (k) out.set(c, k);
  }
  if (!required?.length) return out;
  for (const run of new Set(reds.filter((c) => c.timedOut && c.run).map((c) => c.run))) {
    const cuts = reds.filter((c) => c.run === run && c.timedOut);
    const rest = reds.filter((c) => c.run === run && !c.timedOut);
    // GitHub starts a job after the ones it `needs:` have ended: a red that started earlier cannot be the cut's aggregate (an unread time is NaN: never a carrier)
    if (!rest.length || !rest.every((c) => required.includes(c.name) && cuts.every((x) => Date.parse(c.startedAt ?? '') >= Date.parse(x.at ?? '')))) continue;
    for (const x of cuts) out.set(x, 'required');
    for (const x of rest) out.set(x, 'carrier');
  }
  return out;
}

/** What decides a merge when GitHub declares required checks: those, plus the names the run pins. null = nothing declared or unreadable: every check decides. */
export function decidingNames(githubRequired: readonly string[] | null | undefined, pinned: readonly string[] = []): string[] | null {
  return githubRequired?.length ? [...new Set([...githubRequired, ...pinned])] : null;
}

export interface HeadCheck extends CutCheck { status: 'pending' | 'green' | 'red' }

/** THE reading of a head's checks (CI step, ladder, delivery, reviewer). Absent from the map = the check decides, judged as always. `optional` = not required: it
 *  never blocks and is never anyone's turn. `required` / `carrier` = a time cut's roles (`cutKinds`). */
export function judgeHead<T extends HeadCheck>(checks: readonly T[], required: readonly string[] | null | undefined): Map<T, 'required' | 'optional' | 'carrier'> {
  const reds = checks.filter((c) => c.status === 'red');
  const out = cutKinds(reds, required);
  if (!required?.length) return out;
  for (const c of checks) {
    if (c.status === 'green' || out.has(c) || required.includes(c.name)) continue;
    // a red that ended before a red required check of its run started is one that check `needs:`: it decides with it
    const behind = c.status === 'red' && !!c.run && reds.some((r) => required.includes(r.name) && r.run === c.run && Date.parse(r.startedAt ?? '') >= Date.parse(c.at ?? ''));
    if (!behind) out.set(c, 'optional');
  }
  return out;
}
