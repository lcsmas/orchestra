// The events of the verbs that act OUTSIDE the loop's own passes — `fanout record`, `open-point`, `choice`, `state set` — built from the state before / after, so the live CLI and the dummy world journal the same line for the same act.
// Each is appended to the run's events.jsonl (best effort: the verb never fails on the journal). No text of a finding, a point or a brief: ids, severities, actions, counts.
import { head12, journalFromVerb, type EventInput } from './fanout-loop-events.ts';
import { countsThrough, unfoundedFixes, type RecordInput } from './fanout-record.ts';
import { testsCounts } from './fanout-criteria-tests.ts';
import { criteriaLines } from './fanout-criteria.ts';
import { criteriaTestsOn, effectiveSpec } from './fanout-state.ts';
import { openPointsOf } from './fanout-open-point.ts';
import type { FanoutState, ReviewEntry } from './fanout-state.ts';
import { cascadeEvents } from './fanout-cascade-events.ts';

const answers = (o: Record<string, string> | undefined): string[] | undefined => (o && Object.keys(o).length ? Object.entries(o).map(([k, v]) => `${k}=${v}`) : undefined);

/** `record`: the verdict and everything it carried — findings `id:SEVERITY:action`, the rule-3 downgrades (`id:ARGUED>MINOR`), the answers to the criteria / contracts / "as today" owner criteria / narrowing choices, the open points it addressed, the counts still open. */
export function recordEvent(next: FanoutState, ticket: string, input: RecordInput): EventInput {
  const t = next.tickets[ticket];
  const rv = t.reviews![t.reviews!.length - 1];
  const c = countsThrough(t, rv.n);
  const down = unfoundedFixes(input.findings);
  const crit = answers(rv.criteria), cont = answers(rv.contracts), own = answers(rv.ownerCriteria), ch = answers(rv.choices);
  return {
    kind: 'record', ticket, head: head12(rv.head), verdict: rv.verdict, actor: rv.reviewer, reason: 'recorded', review: rv.n,
    findings: rv.findings.map((id) => `${id}:${t.findings[id]?.severity ?? '?'}:${t.findings[id]?.action ?? 'none'}`),
    closed: rv.closed, blocking: c.blocking, major: c.major, minor: c.minor,
    ...(down.length ? { downgraded: down.map((id) => `${id}:${String(input.findings[id]?.severity ?? '?')}>MINOR`) } : {}),
    ...(crit ? { criteria: crit } : {}), ...(cont ? { contracts: cont } : {}), ...(own ? { ownerCriteria: own } : {}), ...(ch ? { choices: ch } : {}),
    ...(input.addressed?.length ? { addressed: input.addressed } : {}),
  };
}

/** #749 (criteriaTests=on) — the verdict's tests as two typed events: `criteria-map` (what each criterion's test is: `<n>=<path>::<name>` / `<n>=none`, the counts, the verdict) and `criteria-run` (what the reviewer's run on the head said: `<n>=green|red`, no run for a criterion with no test). Nothing when the switch is off or the ticket has no numbered criterion. */
function criteriaTestBase(next: FanoutState, ticket: string): { rv: ReviewEntry; n: number; c: ReturnType<typeof testsCounts>; ks: string[]; base: Pick<EventInput, 'ticket' | 'head' | 'verdict' | 'actor' | 'review'> } | null {
  const t = next.tickets[ticket];
  const rv = t.reviews?.[t.reviews.length - 1];
  if (!rv || !criteriaTestsOn(next)) return null;
  const n = criteriaLines(effectiveSpec(next, t).specText).length;
  if (!n) return null;
  return { rv, n, c: testsCounts(rv.tests, n), ks: Array.from({ length: n }, (_, k) => String(k + 1)), base: { ticket, head: head12(rv.head), verdict: rv.verdict, actor: rv.reviewer, review: rv.n } };
}
export function criteriaMapEvent(next: FanoutState, ticket: string): EventInput[] {
  const x = criteriaTestBase(next, ticket);
  return x ? [{ kind: 'criteria-map', ...x.base, reason: 'mapped', criteriaCount: x.n, withTest: x.c.withTest, none: x.c.none, ran: x.c.ran, ci: x.c.ci, notRunnable: x.c.notRunnable, ...(x.c.ran > 0 ? { ranWhy: Object.entries(x.c.ranWhy).map(([why, n]) => `${why}=${n}`) } : {}), tests: x.ks.map((k) => `${k}=${x.rv.tests?.[k]?.test ?? 'none'}`), ...(x.c.ci + x.c.notRunnable > 0 ? { sources: x.ks.filter((k) => x.rv.tests?.[k]?.source === 'ci' || x.rv.tests?.[k]?.source === 'not-runnable').map((k) => `${k}=${x.rv.tests![k].source}`) } : {}) }] : [];
}
export function criteriaRunEvent(next: FanoutState, ticket: string): EventInput[] {
  const x = criteriaTestBase(next, ticket);
  return x ? [{ kind: 'criteria-run', ...x.base, reason: 'run', green: x.c.green, red: x.c.red, runs: x.ks.filter((k) => x.rv.tests?.[k]?.test && x.rv.tests[k].source !== 'not-runnable').map((k) => `${k}=${x.rv.tests![k].result}`) }] : [];
}

/** The points that were open before and are settled after (a `record --addressed` on an approved head): one `point-settle` each. */
export function settledPointEvents(prev: FanoutState, next: FanoutState, actor: string): EventInput[] {
  const was = new Set(openPointsOf(prev).filter((p) => p.status === 'open').map((p) => p.id));
  return openPointsOf(next).filter((p) => was.has(p.id) && p.status !== 'open').map((p) => ({ kind: 'point-settle' as const, point: p.id, ticket: p.about, actor, reason: 'addressed-on-approved-head', from: p.from }));
}

/** The whole journal of one `record`: the record, then the points it settled. Called by the CLI after the state is written, and by the dummy reviewer. */
export function journalRecord(home: string, run: string, prev: FanoutState, next: FanoutState, ticket: string, input: RecordInput, now: string, step = 'cli:record'): void {
  const rv = next.tickets[ticket].reviews!.slice(-1)[0];
  journalFromVerb(home, run, step, recordEvent(next, ticket, input), now);
  for (const e of criteriaMapEvent(next, ticket)) journalFromVerb(home, run, step, e, now);
  for (const e of criteriaRunEvent(next, ticket)) journalFromVerb(home, run, step, e, now);
  for (const e of settledPointEvents(prev, next, rv.reviewer)) journalFromVerb(home, run, step, e, now);
}

/** `state set <ticket> …`: what a person (or the coordinator) typed into the state by hand — the park / unpark as their own kinds, every other key as ONE `command` naming the keys (never the values, but a status and the ids of decided / settled findings). */
export function journalStateSet(home: string, run: string, ticket: string, patch: Record<string, unknown>, actor: string | null, now: string, moved?: { before: FanoutState | null; after: FanoutState }): void {
  const by = actor ?? 'unidentified';
  const park = patch.park as { cause?: string; reason?: string } | undefined;
  if (park) journalFromVerb(home, run, 'cli:state-set', { kind: 'park', ticket, by: 'command', actor: by, cause: String(park.cause ?? '?'), reason: 'manual-park', ...(park.reason ? { detail: park.reason } : {}) }, now);
  if (patch.unpark) journalFromVerb(home, run, 'cli:state-set', { kind: 'unpark', ticket, by: 'command', actor: by, reason: 'manual-unpark' }, now);
  if (moved) for (const e of cascadeEvents(moved.before, moved.after, { releases: true })) journalFromVerb(home, run, 'cli:state-set', e, now); // the dependents a park / unpark moved with it
  const keys = Object.keys(patch).filter((k) => k !== 'park' && k !== 'unpark');
  if (!keys.length) return;
  const ids = (k: string): string[] | undefined => (patch[k] && typeof patch[k] === 'object' ? Object.keys(patch[k] as object) : undefined);
  journalFromVerb(home, run, 'cli:state-set', {
    kind: 'command', ticket, actor: by, reason: 'state-set', keys,
    ...(typeof patch.status === 'string' ? { status: patch.status } : {}),
    ...(ids('decide') ? { decided: ids('decide') } : {}), ...(ids('settle') ? { settled: ids('settle') } : {}),
  }, now);
}
/** `state set --pause` / `--resume-run`: the person's pause and its lifting. */
export function journalRunPause(home: string, run: string, what: 'pause' | 'resume', actor: string | null, now: string, detail?: { reason?: string; check?: string | null; prs?: number[]; wasPaused?: boolean }): void {
  if (what === 'resume' && detail?.wasPaused === false) return; // nothing was lifted
  journalFromVerb(home, run, 'cli:state-set', what === 'pause'
    ? { kind: 'pause', by: 'human', actor: actor ?? 'unidentified', reason: 'manual-pause', ...(detail?.reason ? { detail: detail.reason } : {}), ...(detail?.check ? { check: detail.check } : {}), ...(detail?.prs?.length ? { prs: detail.prs } : {}) }
    : { kind: 'lift', by: 'human', actor: actor ?? 'unidentified', reason: 'manual-resume' }, now);
}

/** `state reconcile` (the verb) wrote reality back: a ticket it found merged is adopted, one it moved between started / nominated says so, the dependents it released are told (`cascadeEvents`) — the loop's own reconcile journals the same moves. */
export function journalReconcileVerb(home: string, run: string, before: FanoutState, after: FanoutState, now: string): void {
  for (const [id, t] of Object.entries(after.tickets)) {
    const was = before.tickets[id]?.status;
    if (was === t.status) continue;
    if (t.status === 'merged') journalFromVerb(home, run, 'cli:reconcile', { kind: 'adopt', ticket: id, reason: 'reconcile-verb', ...(t.pr ? { pr: t.pr } : {}) }, now);
    else if (t.status === 'started' || t.status === 'nominated') journalFromVerb(home, run, 'cli:reconcile', { kind: 'state', ticket: id, reason: 'reconcile-verb', status: t.status }, now);
  }
  for (const e of cascadeEvents(before, after, { releases: true })) journalFromVerb(home, run, 'cli:reconcile', e, now);
}
