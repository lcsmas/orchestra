// #794 (switch `criteriaTests`) — the LOOP reads the CI log of the exact head itself; a reviewer's « outside-ci » / « path-filter » is never trusted. Pure.
// MEASURED (series 15, v413 ON-2 / ON-1, mobile-club/workspace): the reviewers recorded most criterion tests as `ran` + `outside-ci` / `path-filter`; the head's CI had run the file and it PASSED for 55 of 80 criteria (config excludes 0), 51 of 60 maps
// were written after the API job ended. Real gaps: a head with NO run (cause unknown), a job skipped by a path filter on an empty diff.
// Rules: R1 per criterion test FILE the loop reads what a job of the head's CI says (`PASS <file>` / `FAIL <file>`), and a `ci` proof it keeps is its own (job id + line) · R2 a local run (`ran`) stands only where that read agrees:
// outside-ci / path-filter = a job ran the suite and the file is not in its log / a filter kept the suite off; ci-pending = the CI had not finished the file when the reviewer wrote (or still has not); a read that holds the file refuses the claim ·
// R3 a head with NO run is the #775 ci-missing rule's (re-delivery) before any local run · R4 the journal / audit count the proofs by source and the disagreements. The step is `gateCiClaims` (fanout-loop-ci-claims.ts).
import type { CiJobLog } from './fanout-loop-ports.ts';
import type { CriterionTest } from './fanout-state.ts';
import { parseTestRef } from './fanout-criteria-tests.ts';

export type ConclusiveRead = 'ci' | 'ci-red' | 'absent' | 'job-skipped';
/** What the loop read of one test file in the CI of the head: the four conclusive ones, `pending` (a job still runs) and `no-run` (the head has no Actions run at all). */
export type CiRead = ConclusiveRead | 'pending' | 'no-run';
export interface CiReadItem { read: CiRead; job?: string; jobId?: string; line?: string; doneAt?: string }
export interface CiTestLog { runs: number; jobs: CiJobLog[] }

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
/** Jest-style result lines (`PASS src/a.spec.ts (8.29 s)`) of a job log; the log's own path is relative to the package root, the asked file to the repo — a path matches on a whole-segment suffix. Other runners' lines are not read (never a guess). */
export function scanTestLog(text: string, files: string[]): { results: number; files: Record<string, { verdict: 'PASS' | 'FAIL'; line: string }> } {
  const out: Record<string, { verdict: 'PASS' | 'FAIL'; line: string }> = {};
  let results = 0;
  for (const raw of text.split('\n')) {
    const line = raw.replace(ANSI, '');
    const m = /(?:^|[\s\t])(PASS|FAIL)\s+(\S+\.[cm]?[jt]sx?)(?:\s|$)/.exec(line);
    if (!m) continue;
    results++;
    const p = m[2].replace(/^\.\//, '');
    for (const f of files) if (f === p || f.endsWith(`/${p}`)) { if (!out[f] || (m[1] === 'FAIL' && out[f].verdict === 'PASS')) out[f] = { verdict: m[1] as 'PASS' | 'FAIL', line: line.slice(line.indexOf(m[1]), line.indexOf(m[1]) + 300).replace(/\s+/g, ' ').trim() }; }
  }
  return { results, files: out };
}

/** What the CI of the head says of ONE test file: a result line wins (FAIL over PASS), else no run / pending / the suite ran and does not hold it / a filter kept the suite off. */
export function readTestFile(file: string, log: CiTestLog): CiReadItem {
  const hit = (v: 'PASS' | 'FAIL') => log.jobs.find((j) => j.files[file]?.verdict === v);
  const fail = hit('FAIL'), pass = fail ? undefined : hit('PASS');
  const j = fail ?? pass;
  if (j) return { read: fail ? 'ci-red' : 'ci', job: j.name, jobId: j.jobId, line: j.files[file].line, ...(j.doneAt ? { doneAt: j.doneAt } : {}) };
  if (log.runs === 0) return { read: 'no-run' };
  if (log.jobs.some((x) => x.status === 'pending')) return { read: 'pending' };
  if (log.jobs.some((x) => x.results > 0)) return { read: 'absent' }; // a job ran a suite and this file is not in it
  if (log.jobs.some((x) => x.status === 'skipped' || x.skippedSteps > 0 || x.steps === 0)) return { read: 'job-skipped' };
  return { read: 'absent' }; // no job of the head runs a suite at all: the file is outside the CI
}

export interface ReadClaim { k: string; test: string; file: string; claim: string; result?: 'green' | 'red'; why?: string }
/** One claim per criterion that has a test the reviewer proved by `ci` or `ran` (`not-runnable` is already a BLOCKING finding, never an approval). */
export function readClaimsOf(tests: Record<string, CriterionTest> | undefined): ReadClaim[] {
  return Object.entries(tests ?? {}).filter(([, t]) => t.test !== null && t.source !== 'not-runnable').map(([k, t]) => ({ k, test: t.test!, file: parseTestRef(t.test!)?.path ?? '', claim: t.source === 'ci' ? 'ci' : `ran:${t.why ?? 'unstated'}`, ...(t.result ? { result: t.result } : {}), ...(t.why ? { why: t.why } : {}) })).filter((c) => c.file).sort((a, b) => Number(a.k) - Number(b.k));
}

export type Verdict = 'agree' | 'disagree' | 'hold-pending' | 'hold-no-run';
export interface ClaimVerdict { k: string; claim: string; read: CiRead; verdict: Verdict; /** the loop's own proof of a test its read holds (`ci`): the CI job, its id and the result line */ proof?: { job: string; jobId: string; line: string } }
/** The agreement of a claim with the loop's read. `reviewAt` = when the reviewer recorded; `noRunSettled` = the ci-missing rule gave up on this head (or is not in force): a local run is then the only way. */
export function judgeRead(c: ReadClaim, item: CiReadItem, o: { reviewAt: string; noRunSettled: boolean }): ClaimVerdict {
  const v = (verdict: Verdict, proof = false): ClaimVerdict => ({ k: c.k, claim: c.claim, read: item.read, verdict, ...(proof && item.job && item.jobId && item.line ? { proof: { job: item.job, jobId: item.jobId, line: item.line } } : {}) });
  if (c.claim === 'ci') { // the reviewer cites the CI: the log must hold the file, with the same result
    if (item.read === 'ci') return c.result === 'red' ? v('disagree') : v('agree', true);
    if (item.read === 'ci-red') return c.result === 'red' ? v('agree', true) : v('disagree');
    return item.read === 'pending' ? v('hold-pending') : item.read === 'no-run' ? v('hold-no-run') : v('disagree');
  }
  // a local run: CI must NOT have proved the file — except a ci-pending claim made before the job finished
  if (item.read === 'ci' || item.read === 'ci-red') return c.why === 'ci-pending' && item.doneAt && Date.parse(item.doneAt) > Date.parse(o.reviewAt) ? v('agree') : v('disagree');
  if (item.read === 'pending') return c.why === 'ci-pending' ? v('agree') : v('hold-pending');
  if (item.read === 'no-run') return o.noRunSettled ? v('agree') : v('hold-no-run');
  return v('agree'); // absent / job-skipped: the CI did not prove it, a local run is what is left (the label may differ: absent vs filter)
}

/** The sentence the reviewer gets back for a claim the read refuses — with the loop's own proof when the CI holds the file. */
export function renderReadRefusal(i: { ticket: string; head: string; verdicts: ClaimVerdict[]; reads: Record<string, CiReadItem>; claims: ReadClaim[] }): string[] {
  const bad = i.verdicts.filter((x) => x.verdict === 'disagree');
  return bad.map((x) => {
    const c = i.claims.find((y) => y.k === x.k)!, r = i.reads[c.file];
    const what = r.read === 'ci' || r.read === 'ci-red' ? `the CI of this head HOLDS it: job « ${r.job} » (id ${r.jobId}) ${r.read === 'ci' ? 'PASSED' : 'FAILED'} it — « ${r.line} ». Record it as {"test":"${c.test}","result":"${r.read === 'ci' ? 'green' : 'red'}","source":"ci","job":"${r.job}","line":"${(r.line ?? '').replace(/"/g, '\\"')}"} — no local run`
      : r.read === 'absent' ? 'a job of this head ran the suite and the file is not in its log' : r.read === 'job-skipped' ? 'a filter kept the suite off this head' : `the loop read: ${r.read}`;
    return `criterion ${x.k} (${c.test}): you recorded ${x.claim === 'ci' ? '"source":"ci"' : `"source":"ran","why":"${c.why ?? ''}"`} — the loop read the log itself: ${what}.`;
  });
}

// ── before the review order (#794, 2nd round) ── the point is to AVOID the local run, not to refuse it afterwards ────────────────────────────────────
/** The tests the implementer listed in its PR body (`## Criteria tests`, one line `<n>. <path>::<name> — <criterion>`): criterion → `<path>::<name>`. Empty = no such section. */
export function criteriaTestsOfBody(body: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const i = (body ?? '').search(/^#{1,6}\s*Criteria tests\b/mi);
  if (i < 0) return out;
  for (const line of (body as string).slice(i).split('\n').slice(1)) {
    if (/^#{1,6}\s/.test(line)) break;
    const m = /^\s*(?:[-*]\s*)?(\d{1,4})[.)]\s+`?([^\s`]+::.+?)`?\s+(?:—|--|-)\s/.exec(line) ?? /^\s*(?:[-*]\s*)?(\d{1,4})[.)]\s+`?([^\s`]+::[^`]+?)`?\s*$/.exec(line);
    if (m && parseTestRef(m[2].trim()) && !out[m[1]]) out[m[1]] = m[2].trim();
  }
  return out;
}

export interface LoopProof { k: string; test: string; read: 'ci' | 'ci-red'; job: string; jobId: string; line: string }
interface PreSide { loop?: { ciPre?: Record<string, { head: string; criteria: Record<string, string> }>; ciReads?: Record<string, { head: string; reads: Record<string, { read: string; job?: string; jobId?: string; line?: string }> }> } }
/** What the loop proved from the CI log of `head` before the reviewer was briefed (`proven`: the file has a result line — green or red) and what is left for the reviewer to run (`left`: criterion → what the CI said: `absent` / `job-skipped`, or `unread` once the wait is spent). */
export function ciProvenOf(s: PreSide, ticket: string, head: string): { proven: LoopProof[]; left: Array<{ k: string; test: string; read: string }> } {
  const pre = s.loop?.ciPre?.[ticket], reads = s.loop?.ciReads?.[ticket];
  const proven: LoopProof[] = [], left: Array<{ k: string; test: string; read: string }> = [];
  if (!pre || pre.head !== head) return { proven, left };
  for (const [k, test] of Object.entries(pre.criteria).sort((a, b) => Number(a[0]) - Number(b[0]))) {
    const file = parseTestRef(test)?.path ?? '', r = reads && reads.head === head ? reads.reads[file] : undefined;
    if (r && (r.read === 'ci' || r.read === 'ci-red') && r.job && r.jobId && r.line) proven.push({ k, test, read: r.read, job: r.job, jobId: r.jobId, line: r.line });
    else left.push({ k, test, read: r?.read ?? 'unread' });
  }
  return { proven, left };
}

/** The brief's lines for what the loop already proved: the exact record to write, and what is left to run (and why it may). Nothing when the loop proved nothing and read nothing. */
export function renderProvenSection(p: ReturnType<typeof ciProvenOf>): string[] {
  if (!p.proven.length && !p.left.length) return [];
  const rec = (x: LoopProof): string => `{"test":"${x.test}","result":"${x.read === 'ci' ? 'green' : 'red'}","source":"ci","job":"${x.job}","line":"${x.line.replace(/"/g, '\\"')}"}`;
  return [
    ...(p.proven.length ? ['Already proven by the LOOP from the CI log of THIS head (it read the log itself — do NOT run these locally; record each exactly so):'] : []),
    ...p.proven.map((x) => `- criterion ${x.k} (${x.test}): ${x.read === 'ci' ? 'PASSED' : 'FAILED (red = BLOCKING)'} in CI job « ${x.job} » (id ${x.jobId}) — « ${x.line} » → \`${rec(x)}\``),
    ...(p.left.length ? [`Run locally ONLY the criteria the CI log does not prove: ${p.left.map((x) => `${x.k} (${x.read === 'absent' ? 'a job ran the suite and the file is not in it → why outside-ci' : x.read === 'job-skipped' ? 'a filter kept the suite off → why path-filter' : 'the CI of this head was not readable in time → why ci-pending'})`).join('; ')}.`] : ['Every test is proven by CI: no local run, no test stack.']),
  ];
}

/** The brief lines for ticket `ticket` at `head`, from the loop's sidecar (what `fanout review` hands to `renderBriefOf`). */
export const provenLinesOf = (side: PreSide['loop'], ticket: string, head: string): string[] => renderProvenSection(ciProvenOf({ loop: side }, ticket, head));
