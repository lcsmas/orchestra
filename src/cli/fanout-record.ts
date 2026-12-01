// #589 (I4, switch seatRecords=on) — `orchestra fanout record <ticket> --head <sha> --verdict approve|changes-requested --json <file|->`: the ticket's RECORDED REVIEWER records the verdict
// and each finding of the exact head it read; counts are derived. `gate` / `deliver` read nothing else. Rule = `recordReview` (src/shared/fanout-record.ts); the caller = `resolveCaller` (#588).
import fs from 'node:fs';
import path from 'node:path';
import { FanoutStateError, SeatRefusal, readState, resolveFanoutRun, seatRecordsOn, stateFile, updateState, type FanoutState } from '../shared/fanout-state.ts';
import { isVouched, resolveCaller } from '../shared/fanout-caller.ts';
import { countsThrough, onChoiceDenial, parseRecordJson, recordReview, reviewerDoneRefusal, unfoundedFixes } from '../shared/fanout-record.ts';
import { evidenceCitation } from '../shared/fanout-contracts.ts';
import { journalRecord } from '../shared/fanout-journal.ts';
import { citationsOf, isProductPath } from '../shared/fanout-demonstration.ts';
import { ensureHeadFetched, fileOnHead, fileTextOnHead, homeOf, parseArgs, runOf, treeOfSha, type FanoutDeps, type RunResult } from './fanout-state.ts';

export const RECORD_USAGE = `usage: orchestra fanout record <ticket> --head <sha> --verdict approve|changes-requested --json <file|-> [--on-choice <finding>=<n>[,<finding>=<n>]] [--run <id>]
         (#589, switch seatRecords=on) the ticket's RECORDED REVIEWER records its verdict and its findings for the exact head it read — the only source of a review verdict: \`fanout gate\` and
         \`fanout deliver\` read nothing else (\`deliver --review-verdict\`, \`--no-review-gate\`, the coordinator's \`state set --finding\` / \`--finding-json\` / \`--settle\` are refused: [typed-verdict], [ungated-merge], [finding-source]).
         The --json: {"findings":{"<id>":{"severity":"BLOCKING|MAJOR|MINOR","evidence":"measured|argued","text":"<the finding>","action":"fix|later","demonstration"?:{…},"report"?:{…},"action":"fix|later","specSentence"?:"<verbatim spec text>","kind"?:"code|process"}},
                      "fixed":["<id of an open finding you raised on an earlier head and have now read fixed on THIS head>",…],
                      "criteria"?:{"1":"met|unmet",…}}   (#675: when the ticket text has numbered acceptance criteria — the brief lists them — an approve answers EVERY one ([criteria-missing]); an "unmet" one is recorded as a BLOCKING finding \`criterion-<n>\`; [criteria-unknown] [criteria-finding-clash]. The severity / report / specSentence / demonstration rules are those of \`state set --finding-json\`)
         "action":"fix|later" (Rule 3, MANDATORY on every finding): \`fix\` = the ticket goes back to its implementer, whatever the severity (a MINOR with \`fix\` blocks your approve and is sent in the corrections batch); \`later\` = a follow-up. A finding with none is refused: [finding-action] (names the finding). (#708) A \`fix\` needs \`"evidence":"measured"\` or a \`file:line\` in its text: otherwise, at ANY severity, it is recorded as a MINOR \`later\` that holds nothing (exit 0, a note names it, the original severity stays in its text). A \`process\` finding is exempt.
         "choices"?:{"<n>":"met|<finding id>"} (#708): one verdict per choice of THIS ticket that narrows one of its sentences (an ANNOTATION: the brief lists them, nothing is opened or ordered) — an approve answers EVERY one ([choices-missing]); \`met\` = the head does the sentence as written; a finding id = the finding of THIS record that says it does not (it blocks by its own severity). [choices-unknown] [choices-finding-unknown].
         "ownerCriteria"?:{"<owner>#<n>":"met|unmet",…} (#708): for a CONSUMER of a contract, the owner tickets' "as today / unchanged / still" criteria listed in the brief — an approve answers EVERY one, judged on the integrated head ([owner-criteria-missing] [owner-criteria-unknown]); "unmet" is recorded as a BLOCKING finding \`kept-<owner>#<n>\`.
         "contracts"?:{"<id>":"met|unmet|met-equivalent",…}, "contractEvidence"?:{"<id>":"<file:line>"}, "contractNotMet"?:{"<id>":"<verbatim part of the sentence>"} (#680): when the ticket is the OWNER or a CONSUMER of a contract of the plan (the brief lists them) an approve answers EVERY one ([contracts-missing]); "unmet" is recorded as a BLOCKING finding \`contract-<id>\`; a CONSUMER's "met" needs its evidence line ([contracts-evidence-missing]); when the contract names what the consumer must read (trigger.read), the cited line ±3 must match it ([contracts-evidence-read]); "met-equivalent" (#733) = the intent is met another way: it needs "contractEvidence" (a file:line that EXISTS on the head you read, [contracts-equivalent-evidence]) and "contractNotMet" (a verbatim, not whole, part of the sentence, [contracts-equivalent-not-met]); counted in \`fanout audit\`; [contracts-not-met-unused] [contracts-unknown] [contracts-finding-clash].
         "addressed":[<n>,…] (#676): open points (\`orchestra fanout open-point\`, listed in your brief) that THIS approved head addresses — only the reviewer of the \`about\` ticket (or its follow-up), only on a NEW head, only with approve: [addressed-not-approved] [addressed-unknown] [addressed-wrong-ticket] [addressed-same-head].
         --on-choice (#641): a finding of THIS record whose subject is the ticket's recorded choice n (\`orchestra fanout choice\`) — it is listed in the closing report and never blocks the merge. A finding that the code does not do what the choice says is a normal finding: do not pass it here. (#675) It does NOT exempt a finding whose accepted specSentence is the sentence the choice \`--narrows\`, nor — for a choice that declared none — a specSentence quoting an acceptance criterion: that finding keeps its severity (a note says so).
         Counts (BLOCKING / MAJOR / MINOR) are DERIVED from the open findings, never typed. approve is refused while a BLOCKING / MAJOR (or a blocking MINOR under this run's minorPolicy) finding is open; changes-requested needs one.
         Refusals (each starts with its name): [record-off] [record-wrong-ticket] (no recorded reviewer on the ticket) [record-not-reviewer] (you are not the ticket's recorded reviewer: coordinator, implementer, another ticket's reviewer)
         [on-choice-finding] [on-choice-unknown] (--on-choice names a finding not in this record / a choice the ticket has not recorded) [record-head-mismatch] (--head is not the head you were briefed on) [record-final] (#672: you already recorded a verdict on this head — it is final; raise the new finding on the next head) [record-verdict] [record-json] [finding-exists] [fixed-not-open] [fixed-same-head] [fixed-by-non-reviewer] [approve-open-finding] [changes-no-finding].
         Your worker_done is refused ([record-missing]) until the verdict of your head is recorded. The coordinator's way of NOT fixing a finding: \`state set <ticket> --decide <finding>=<reason>\` (the coordinator only, vouched by the host: [decide-caller]; a reason is required: [decision-reason-blank]; listed by \`fanout closeout\`). \`state set --verdict approve|changes-requested\` is refused too ([typed-verdict]).
         A reviewer has no run of its own: --run defaults to your coordinator's run (as for \`state show\`). Exit 0 recorded · 2 refused · 1 usage / unreadable.`;

export function runRecord(args: string[], deps: FanoutDeps): RunResult {
  try { return record(args, deps); } catch (e) {
    if (e instanceof SeatRefusal) return { code: 2, stdout: '', stderr: `${e.message}\n` };
    if (e instanceof FanoutStateError) return { code: 1, stdout: '', stderr: `${e.message}\n` };
    throw e;
  }
}

function record(args: string[], deps: FanoutDeps): RunResult {
  if (args[0] === '--help' || args[0] === '-h') return { code: 0, stdout: `${RECORD_USAGE}\n`, stderr: '' };
  const p = parseArgs(args, ['--run', '--head', '--verdict', '--json', '--on-choice'], []);
  const [ticket, ...extra] = p.pos;
  if (!ticket || extra.length || p.vals['--head'] === undefined || p.vals['--verdict'] === undefined || p.vals['--json'] === undefined) throw new FanoutStateError(RECORD_USAGE);
  const r = runOf(p, deps, 'use');
  const file = stateFile(homeOf(deps.env), r.run);
  const cur = readState(file);
  if (!cur) throw new FanoutStateError(`no state at ${file} — pass --run <the coordinator's run id>`);
  if (!seatRecordsOn(cur)) return recordReviewOffRefusal(cur.run, r.note);
  let text: string;
  if (p.vals['--json'] === '-') text = deps.readStdin();
  else {
    try { text = fs.readFileSync(path.resolve(deps.cwd, p.vals['--json']), 'utf8'); } catch (e) { throw new FanoutStateError(`cannot read the --json file ${p.vals['--json']}: ${(e as Error).message}`); }
  }
  const input = parseRecordJson(text);
  const head = p.vals['--head'];
  const repo = cur.repo ?? null;
  // git / gh reads happen HERE, before the state lock (a slow gh inside it lets a second writer break the lock)
  ensureHeadFetched(deps.runner, head, cur.tickets[ticket]?.branch ?? null, deps.cwd); // #676: a head nobody fetched reads as "<file> does not exist on head" (4/4 demonstrations refused) — fetch it before the tree and the demonstration files are read
  const tree = /^[0-9a-f]{7,40}$/.test(head) ? treeOfSha(deps.runner, head, deps.cwd, repo) : null;
  const known = new Map<string, boolean | null>();
  for (const f of Object.values(input.findings)) {
    const obs = (f.demonstration as { observed?: unknown } | undefined)?.observed;
    if (/^[0-9a-f]{7,40}$/.test(head) && typeof obs === 'string') for (const c of citationsOf(obs)) if (isProductPath(c.path) && !known.has(c.path)) known.set(c.path, fileOnHead(deps.runner, head, c.path, deps.cwd, repo));
  }
  const texts = new Map<string, string | null>(); // #708 (R-B): the files a contract's evidence cites, read before the lock
  if (/^[0-9a-f]{7,40}$/.test(head)) for (const ev of Object.values(input.contractEvidence ?? {})) { const c = evidenceCitation(ev); if (c && !texts.has(c.path)) texts.set(c.path, fileTextOnHead(deps.runner, head, c.path, deps.cwd)); }
  if (/^[0-9a-f]{7,40}$/.test(head)) for (const t of Object.values(input.tests ?? {})) { const f = t.test?.split('::')[0]; if (f && !texts.has(f)) texts.set(f, fileTextOnHead(deps.runner, head, f, deps.cwd)); } // #749: the test files a verdict names, read on the head it ran them on
  const caller = resolveCaller(cur, deps.env, deps.identity); // #588: the host's answer for THIS call, never the env alone
  const onChoice = parseOnChoice(p.vals['--on-choice']);
  let prevState: FanoutState | null = null;
  const next = updateState(file, (s) => {
    if (!s) throw new FanoutStateError(`no state at ${file}`);
    prevState = s;
    return recordReview(s, ticket, { head, verdict: p.vals['--verdict'], input, callerId: caller.id, callerVouched: isVouched(caller), tree, now: deps.now(), fileOnHead: (h, f) => (known.has(f) ? known.get(f)! : null), textOnHead: (f) => texts.get(f) ?? null, ...(onChoice ? { onChoice } : {}) });
  });
  journalRecord(homeOf(deps.env), r.run, prevState!, next, ticket, input, deps.now()); // the run's events.jsonl: verdict, findings, downgrades, answers — best effort
  const t = next.tickets[ticket];
  const rv = t.reviews![t.reviews!.length - 1];
  const c = countsThrough(t, rv.n);
  const denied = Object.entries(onChoice ?? {}).flatMap(([id, n]) => {
    if (t.findings[id]?.onChoice !== undefined) return [];
    const why = onChoiceDenial(next, ticket, input.findings[id] ?? {}, (next.choices ?? []).find((c) => c.n === n) ?? { n });
    return [`note: --on-choice ${id}=${n} NOT applied (#675): ${why ?? 'see the record'} — ${id} keeps its severity (${t.findings[id]?.severity ?? '?'}) (the exemption does not apply)\n`];
  });
  const later = unfoundedFixes(input.findings).map((id) => `note: ${id} (${String(input.findings[id].severity)}) is recorded as a MINOR "later", not "fix" (#708): its evidence is "argued" and its text cites no file:line — a fix needs a measured finding or a cited file:line; it holds nothing (the original severity is kept in its text)\n`);
  const note = later.join('') + denied.join('') + (tree ? '' : `note: the tree of ${head.slice(0, 8)} is unreadable (not fetched? gh?): this verdict stays keyed on the sha, not the content\n`);
  return { code: 0, stdout: `${ticket}: review ${rv.n} recorded by ${rv.reviewer} on ${rv.head.slice(0, 12)}: ${rv.verdict} — ${c.blocking} BLOCKING / ${c.major} MAJOR / ${c.minor} MINOR open${c.open.length ? ` (${c.open.join(', ')})` : ''}; raised ${rv.findings.length}, closed ${rv.closed.length}\n`, stderr: r.note + note };
}

/** `--on-choice F1=2,F2=2` → {F1: 2, F2: 2}. */
function parseOnChoice(v: string | undefined): Record<string, number> | undefined {
  if (v === undefined) return undefined;
  const out: Record<string, number> = {};
  for (const part of v.split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._#:-]{0,63})=([1-9][0-9]*)$/.exec(part);
    if (!m) throw new FanoutStateError(`--on-choice expects <finding>=<n>[,<finding>=<n>] (got ${JSON.stringify(part)})`);
    out[m[1]] = Number(m[2]);
  }
  if (!Object.keys(out).length) throw new FanoutStateError('--on-choice expects <finding>=<n>[,<finding>=<n>]');
  return out;
}

function recordReviewOffRefusal(run: string, note: string): RunResult {
  return { code: 2, stdout: '', stderr: `${note}[record-off] seatRecords is off for run ${run} — nothing is recorded; the verdict file (deliver --review-verdict) stays the way\n` };
}

/** #589 (seatRecords=on) — the fanout state of the run a completion is filed in names its sender as a recorded reviewer with no verdict on its head: the refusal text (it prints the command). Reads the state file; unreadable / absent / switch off = null (never blocks a worker_done it cannot judge). */
export function fanoutCompletionRefusal(sender: string, runId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const state = readState(stateFile(homeOf(env), runId));
    return state ? reviewerDoneRefusal(state, sender) : null;
  } catch { return null; }
}

/** `state set … --decide|--json|--status merged` on a run whose seatRecords is ON: index.ts then asks the host who the caller is (a decision is the coordinator's, vouched). Reads the state only; false for anything it cannot read. */
export function stateSetNeedsHost(args: string[], env: NodeJS.ProcessEnv): boolean {
  const mergedFlag = args.some((a, i) => a === '--status' && args[i + 1] === 'merged'); // #612: `--status merged` is the run owner's (a --json patch is already covered above)
  if (args[0] !== 'state' || args[1] !== 'set' || !(args.includes('--decide') || args.includes('--json') || mergedFlag)) return false;
  const i = args.indexOf('--run');
  try {
    const { run } = resolveFanoutRun(i >= 0 ? args[i + 1] : undefined, env);
    return !!run && seatRecordsOn(readState(stateFile(homeOf(env), run)));
  } catch { return false; }
}
