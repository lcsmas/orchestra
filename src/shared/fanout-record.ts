// #589 (I4, switch seatRecords=on) — the reviewer RECORDS its verdict and findings; `gate` and `deliver` read nothing else. Pure; the verb is src/cli/fanout-record.ts.
// Every refusal is a FanoutStateError whose message STARTS with its name in brackets. Who the caller is = `resolveCaller` (#588, src/shared/fanout-caller.ts) — this file never judges identity itself.
import { CONTRACT_ANSWERS, CONTRACT_ID, OWNER_CRITERION_KEY, FanoutStateError, SeatRefusal, applyTicketPatchCore, blockingMinors, effectiveSpec, findingClosed, recordChoice, sameContent, seatRecordsOn, criteriaTestsOn, sentenceAccepted, switchesOf, type ContractAnswer, type CriterionTest, type FanoutState, type FindingRecord, type ReviewEntry, type TicketState } from './fanout-state.ts';
import type { FileOnHead } from './fanout-demonstration.ts';
import { criteriaLines, quotesCriterion } from './fanout-criteria.ts';
import { contractFindingId, contractVersion, contractsOf, equivalentEvidenceGap, evidenceReadGap, notMetFragmentGap, ownerCriteriaOf } from './fanout-contracts.ts';
import { settleAddressed } from './fanout-open-point.ts';
import { parseCriterionTests, testAbsentGap, testFindings } from './fanout-criteria-tests.ts';

const FINDING_ID = /^[A-Za-z0-9][A-Za-z0-9._#:-]{0,63}$/;
const CTRL = /[\x00-\x08\x0b-\x1f\x7f]/;
const sameSha = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
const recordRefuse = (name: string, msg: string): never => { throw new SeatRefusal(name, msg); };

/** The command a reviewer ends with — printed by every refusal that sends it here. */
export const recordCommand = (ticket: string, head: string): string => `orchestra fanout record ${ticket} --head ${head} --verdict approve|changes-requested --json <file|->`;

// ── the --json of `fanout record` ──────────────────────────────────────────────────────────────────────────────
export interface RecordInput { findings: Record<string, Record<string, unknown>>; fixed: string[]; /** #675 — `{"<n>":"met|unmet"}` per numbered acceptance criterion of the ticket text */ criteria?: Record<string, 'met' | 'unmet'>; /** #680 — `{"<contract id>":"met|unmet|met-equivalent"}` for every contract the ticket is part of, + the evidence line of a consumer's `met` (#733: of every `met-equivalent`, with `contractNotMet` = the verbatim part of the sentence the code does not meet) */ contracts?: Record<string, ContractAnswer>; contractEvidence?: Record<string, string>; contractNotMet?: Record<string, string>; /** #676 — open points (numbers) the approved head addresses; only the reviewer of the `about` ticket (or its follow-up) */ addressed?: number[];
  /** #708 — `{"<choice n>":"met|<finding id>"}`: one verdict per `narrows` choice of the ticket; an approve answers every one */ choices?: Record<string, string>;
  /** #708 (R-A) — `{"<owner>#<n>":"met|unmet"}`: the owner tickets' preserved-behaviour criteria a consumer's approve answers on the integrated head */ ownerCriteria?: Record<string, 'met' | 'unmet'>;
  /** #749 (criteriaTests=on) — `{"<n>":{"test":"<path>::<name>","result":"green|red"}}` per numbered criterion: the test the reviewer found and what its run on the head said (`{"test":null}` = none) */ tests?: Record<string, CriterionTest> }
const INPUT_FINDING_KEYS = new Set(['severity', 'evidence', 'text', 'demonstration', 'report', 'specSentence', 'kind', 'action']);

/** `{"findings":{"<id>":{severity, evidence, text, demonstration?, report?, specSentence?, kind?}},"fixed":["<id>",…],"addressed":[<open point n>,…]}` — shape only; the finding rules (severity, report, specSentence, demonstration) are the state's own, applied by `recordReview`. */
export function parseRecordJson(text: string): RecordInput {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return recordRefuse('record-json', 'the --json is not valid JSON'); }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return recordRefuse('record-json', 'the --json must be {"findings":{<id>:{…}},"fixed":[<id>,…]}');
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'findings' && k !== 'fixed' && k !== 'criteria' && k !== 'contracts' && k !== 'contractEvidence' && k !== 'contractNotMet' && k !== 'addressed' && k !== 'choices' && k !== 'ownerCriteria' && k !== 'tests') recordRefuse('record-json', `unknown key "${k}" (only findings, fixed, criteria, contracts, contractEvidence, contractNotMet, addressed, choices and ownerCriteria)`);
  const findings: RecordInput['findings'] = {};
  if (o.findings !== undefined) {
    if (typeof o.findings !== 'object' || o.findings === null || Array.isArray(o.findings)) recordRefuse('record-json', '"findings" must be an object {<id>: {severity, evidence, text, …}}');
    for (const [id, f] of Object.entries(o.findings as Record<string, unknown>)) {
      if (!FINDING_ID.test(id)) recordRefuse('record-json', `unsafe finding id ${JSON.stringify(id)}`);
      if (typeof f !== 'object' || f === null || Array.isArray(f)) recordRefuse('record-json', `finding ${id} must be an object {severity, evidence, text, …}`);
      const rec = f as Record<string, unknown>;
      for (const k of Object.keys(rec)) if (!INPUT_FINDING_KEYS.has(k)) recordRefuse('record-json', `finding ${id}: unknown field "${k}" (${[...INPUT_FINDING_KEYS].join(', ')})`);
      if (rec.evidence !== 'measured' && rec.evidence !== 'argued') recordRefuse('record-json', `finding ${id}: evidence must be "measured" or "argued" — a finding says how it was established`);
      if (rec.action !== 'fix' && rec.action !== 'later') recordRefuse('finding-action', `finding ${id}: no "action" — say what the finding asks for: "fix" (the ticket goes back to its implementer, whatever the severity) or "later" (a follow-up). Add "action":"fix|later" to ${id}`);
      if (typeof rec.text !== 'string' || !rec.text.trim() || rec.text.length > 2000 || CTRL.test(rec.text)) recordRefuse('record-json', `finding ${id}: text must be the finding in printable words (non-empty, at most 2000 characters)`);
      findings[id] = rec;
    }
  }
  let fixed: string[] = [];
  if (o.fixed !== undefined) {
    if (!Array.isArray(o.fixed) || o.fixed.some((d) => typeof d !== 'string' || !FINDING_ID.test(d))) recordRefuse('record-json', '"fixed" must be an array of finding ids');
    fixed = [...new Set(o.fixed as string[])];
  }
  let criteria: RecordInput['criteria'];
  if (o.criteria !== undefined) {
    if (typeof o.criteria !== 'object' || o.criteria === null || Array.isArray(o.criteria)) recordRefuse('record-json', '"criteria" must be {"<n>":"met|unmet"} — one entry per numbered acceptance criterion of the brief');
    criteria = {};
    for (const [k, v] of Object.entries(o.criteria as Record<string, unknown>)) {
      if (!/^[1-9][0-9]{0,3}$/.test(k) || (v !== 'met' && v !== 'unmet')) recordRefuse('record-json', `"criteria" entry ${JSON.stringify(k)}: ${JSON.stringify(v)} — the key is a criterion number, the value "met" or "unmet"`);
      criteria[k] = v as 'met' | 'unmet';
    }
  }
  let addressed: number[] | undefined;
  if (o.addressed !== undefined) {
    if (!Array.isArray(o.addressed) || o.addressed.length === 0 || o.addressed.some((n) => !Number.isInteger(n) || (n as number) < 1)) recordRefuse('record-json', '"addressed" must be a non-empty array of open point numbers (orchestra fanout open-point numbers each point)');
    addressed = [...new Set(o.addressed as number[])];
  }
  let choices: RecordInput['choices'];
  if (o.choices !== undefined) {
    if (typeof o.choices !== 'object' || o.choices === null || Array.isArray(o.choices)) recordRefuse('record-json', '"choices" must be {"<choice n>":"met|<finding id>"} — one entry per choice of this ticket that narrows one of its sentences');
    choices = {};
    for (const [k, v] of Object.entries(o.choices as Record<string, unknown>)) {
      if (!/^[1-9][0-9]{0,3}$/.test(k) || typeof v !== 'string' || (v !== 'met' && !FINDING_ID.test(v))) recordRefuse('record-json', `"choices" entry ${JSON.stringify(k)}: ${JSON.stringify(v)} — the key is a choice number, the value "met" or the id of the finding of THIS record that says the choice cuts its sentence`);
      choices[k] = v as string;
    }
  }
  let contracts: RecordInput['contracts'];
  if (o.contracts !== undefined) {
    if (typeof o.contracts !== 'object' || o.contracts === null || Array.isArray(o.contracts)) recordRefuse('record-json', '"contracts" must be {"<contract id>":"met|unmet|met-equivalent"} — one entry per contract of the brief');
    contracts = {};
    for (const [k, v] of Object.entries(o.contracts as Record<string, unknown>)) {
      if (!CONTRACT_ID.test(k) || !(CONTRACT_ANSWERS as readonly unknown[]).includes(v)) recordRefuse('record-json', `"contracts" entry ${JSON.stringify(k)}: ${JSON.stringify(v)} — the key is a contract id, the value "met", "unmet" or "met-equivalent" (the intent is met another way: evidence + the part of the sentence not met)`);
      contracts[k] = v as ContractAnswer;
    }
  }
  let contractEvidence: RecordInput['contractEvidence'];
  if (o.contractEvidence !== undefined) {
    if (typeof o.contractEvidence !== 'object' || o.contractEvidence === null || Array.isArray(o.contractEvidence)) recordRefuse('record-json', '"contractEvidence" must be {"<contract id>":"<one line: where the code reaches the owner\'s behaviour>"}');
    contractEvidence = {};
    for (const [k, v] of Object.entries(o.contractEvidence as Record<string, unknown>)) {
      if (!CONTRACT_ID.test(k) || typeof v !== 'string' || !v.trim() || v.length > 500 || /[\x00-\x1f\x7f]/.test(v)) recordRefuse('record-json', `"contractEvidence" entry ${JSON.stringify(k)} must be one printable line (non-empty, at most 500 characters)`);
      contractEvidence[k] = (v as string).trim();
    }
  }
  let contractNotMet: RecordInput['contractNotMet'];
  if (o.contractNotMet !== undefined) {
    if (typeof o.contractNotMet !== 'object' || o.contractNotMet === null || Array.isArray(o.contractNotMet)) recordRefuse('record-json', '"contractNotMet" must be {"<contract id>":"<the part of the contract sentence the code does not meet, quoted verbatim>"}');
    contractNotMet = {};
    for (const [k, v] of Object.entries(o.contractNotMet as Record<string, unknown>)) {
      if (!CONTRACT_ID.test(k) || typeof v !== 'string' || !v.trim() || v.length > 500 || /[\x00-\x1f\x7f]/.test(v)) recordRefuse('record-json', `"contractNotMet" entry ${JSON.stringify(k)} must be one printable line (non-empty, at most 500 characters)`);
      contractNotMet[k] = (v as string).trim();
    }
  }
  let ownerCriteria: RecordInput['ownerCriteria'];
  if (o.ownerCriteria !== undefined) {
    if (typeof o.ownerCriteria !== 'object' || o.ownerCriteria === null || Array.isArray(o.ownerCriteria)) recordRefuse('record-json', '"ownerCriteria" must be {"<owner>#<n>":"met|unmet"} — one entry per owner criterion of the brief');
    ownerCriteria = {};
    for (const [k, v] of Object.entries(o.ownerCriteria as Record<string, unknown>)) {
      if (!OWNER_CRITERION_KEY.test(k) || (v !== 'met' && v !== 'unmet')) recordRefuse('record-json', `"ownerCriteria" entry ${JSON.stringify(k)}: ${JSON.stringify(v)} — the key is <owner ticket>#<criterion number>, the value "met" or "unmet"`);
      ownerCriteria[k] = v as 'met' | 'unmet';
    }
  }
  const tests = o.tests !== undefined ? parseCriterionTests(o.tests, (m) => recordRefuse('record-json', m)) : undefined;
  return { findings, fixed, ...(tests ? { tests } : {}), ...(criteria ? { criteria } : {}), ...(contracts ? { contracts } : {}), ...(contractEvidence ? { contractEvidence } : {}), ...(contractNotMet ? { contractNotMet } : {}), ...(addressed ? { addressed } : {}), ...(choices ? { choices } : {}), ...(ownerCriteria ? { ownerCriteria } : {}) };
}

// ── #708 rank 5 — a `fix` needs ground
/** A `file:line` in free text (`src/a/b.ts:42`, `x.py:3-9`). */
export const FILE_LINE = /(?:^|[\s"'`(\[,])[\w@./\-\[\]]+\.[A-Za-z0-9]{1,8}:[1-9][0-9]*/;
/** The ids of the findings whose `action: fix` has no ground: not `measured`, and the text cites no `file:line`. They are recorded as a MINOR `later` (any severity: it holds nothing). A `process` finding is about the PR text, not code: never downgraded. */
export const unfoundedFixes = (findings: RecordInput['findings']): string[] => Object.entries(findings).filter(([, f]) => f.action === 'fix' && f.evidence !== 'measured' && f.kind !== 'process' && !FILE_LINE.test(String(f.text ?? ''))).map(([id]) => id);

// ── derived counts ─────────────────────────────────────────────────────────────────────────────────────────────
export interface ReviewCounts { blocking: number; major: number; minor: number; /** ids of the findings still open, in recorded order */ open: string[] }
/** The reviewers of a ticket: the recorded one, the ones its briefs went to, the ones that recorded. */
export function reviewersOf(t: TicketState): Set<string> {
  const out = new Set<string>();
  if (t.review?.reviewer?.id) out.add(t.review.reviewer.id);
  for (const b of t.review?.briefs ?? []) if (b.reviewer) out.add(b.reviewer);
  for (const r of t.reviews ?? []) out.add(r.reviewer);
  return out;
}
/** Counts as of review number `n` (every review up to it): raised − closed by a reviewer − decided. A finding the coordinator never typed cannot be in here. */
export function countsThrough(t: TicketState, n: number): ReviewCounts {
  const raised: string[] = [];
  const closed = new Set<string>();
  for (const r of (t.reviews ?? []).filter((x) => x.n <= n)) { for (const id of r.findings) if (!raised.includes(id)) raised.push(id); for (const id of r.closed) closed.add(id); }
  const open = raised.filter((id) => t.findings[id] && !closed.has(id) && !t.findings[id].decision && t.findings[id].onChoice === undefined); // #641 on-choice never blocks; as of review n: only a reviewer's "fixed" up to it closes (a later one must not rewrite what an earlier verdict said); a decision always closes
  const sev = (s: string): number => open.filter((id) => t.findings[id].severity === s).length;
  return { blocking: sev('BLOCKING'), major: sev('MAJOR'), minor: sev('MINOR'), open };
}
/** The frozen name of I4: the counts the verdict of `head` carries, DERIVED from the findings (never stored typed). `head` = the latest review on it (sha); none ⇒ every review. */
export function reviewCounts(t: TicketState, head?: string | null): ReviewCounts {
  const rs = t.reviews ?? [];
  const at = head ? [...rs].reverse().find((r) => sameSha(r.head, head)) : undefined;
  return countsThrough(t, at ? at.n : rs.length);
}
/** The latest review that speaks about this CONTENT: same sha, or the same git tree (a rebase keeps the verdict, #512). */
export function reviewOn(t: TicketState, head: string, tree?: string | null): ReviewEntry | null {
  return [...(t.reviews ?? [])].reverse().find((r) => sameContent(r.head, r.tree, head, tree)) ?? null;
}
/** #930 — the approval `from` (a recorded approve) carried to `head`: a NEW entry on the head, the same answers and findings, no new finding and none closed — the counts through it are `from`'s. The loop calls it only when git says the ticket's own patch did not change. */
export function carryApproval(state: FanoutState, ticketId: string, o: { from: ReviewEntry; head: string; tree: string | null; now: string }): FanoutState {
  const t = state.tickets[ticketId];
  const { n: _n, head: _h, tree: _t, findings: _f, closed: _c, at: _a, carriedFrom: _p, ...answers } = o.from;
  const entry: ReviewEntry = { ...answers, n: (t.reviews?.length ?? 0) + 1, head: o.head, tree: o.tree, findings: [], closed: [], at: o.now, carriedFrom: o.from.head };
  return { ...state, tickets: { ...state.tickets, [ticketId]: { ...t, reviews: [...(t.reviews ?? []), entry], ...(t.head && sameSha(o.head, t.head) ? { verdict: 'approve' as const } : {}), updatedAt: o.now } }, updatedAt: o.now };
}
/** #751 — a RE-READ of `head` is open: the latest `reread` brief on it is not older than the latest review that read it. Its reviewer may record AGAIN on this head and close a finding raised on it (what it re-reads — the PR body, its title — is not in the head). */
export function rereadOpen(t: TicketState, head: string): boolean {
  const re = (t.review?.briefs ?? []).filter((b) => b.kind === 'reread' && sameSha(b.head, head)).at(-1);
  if (!re) return false;
  const last = (t.reviews ?? []).filter((r) => sameSha(r.head, head)).at(-1);
  return !last || Date.parse(re.at) >= Date.parse(last.at);
}
/** The head the recorded reviewer was told to read: its latest brief, else the review's head, else the ticket's. */
export function reviewHeadOf(t: TicketState): string | null {
  const b = t.review?.briefs ?? [];
  return b.length ? b[b.length - 1].head : t.review?.head ?? t.head ?? null;
}

// ── the record ─────────────────────────────────────────────────────────────────────────────────────────────────
export interface RecordArgs {
  head: string;
  verdict: string;
  input: RecordInput;
  /** `resolveCaller(state, env, identity).id` — null = the caller could not be named. */
  callerId: string | null;
  /** `isVouched(resolveCaller(…))` — the HOST verified {id, session key} (#588): an id read from the env alone is forgeable and records nothing. Absent = not vouched. */
  callerVouched?: boolean;
  tree: string | null;
  now: string;
  fileOnHead?: FileOnHead;
  /** #708 (R-B) — the text of `path` on the head the reviewer read (`git show <head>:<path>`); null = unreadable. Absent = nothing can be read: a contract with `trigger.read` then refuses the evidence. */
  textOnHead?: (path: string) => string | null;
  /** #641 — `--on-choice <finding>=<n>`: findings raised in THIS record whose subject is the ticket's recorded choice n (they never block the merge). */
  onChoice?: Record<string, number>;
}

/** #675 — why `--on-choice` does NOT exempt this finding (null = it does): its accepted `specSentence` is the sentence the choice narrows, or the choice declared none and the finding quotes an acceptance criterion. */
export function onChoiceDenial(state: FanoutState, ticketId: string, finding: Record<string, unknown>, choice: { n: number; narrows?: string }): string | null {
  const t = state.tickets[ticketId];
  const sentence = typeof finding.specSentence === 'string' ? finding.specSentence.replace(/\r\n/g, '\n') : null;
  const spec = effectiveSpec(state, t);
  if (sentence === null || !sentenceAccepted({ specText: spec.specText }, { severity: 'MINOR', specSentence: sentence })) return null; // no accepted quote of the ticket: nothing to hold the choice against
  if (choice.narrows !== undefined) {
    const n = choice.narrows.trim();
    return n && (sentence.includes(n) || n.includes(sentence.trim())) ? `its specSentence is the sentence choice ${choice.n} narrows` : null;
  }
  return quotesCriterion(sentence, criteriaLines(spec.specText)) ? `choice ${choice.n} declared nothing it narrows and the finding quotes an acceptance criterion` : null;
}

/** `orchestra fanout record <ticket>`: the recorded reviewer's verdict + findings on the exact head it read. Pure: returns the new state or throws a named refusal. */
export function recordReview(state: FanoutState, ticketId: string, a: RecordArgs): FanoutState {
  if (!seatRecordsOn(state)) return recordRefuse('record-off', `seatRecords is off for run ${state.run} — nothing is recorded; the coordinator's verdict file (deliver --review-verdict) stays the way`);
  const t = state.tickets[ticketId];
  const reviewer = t?.review?.reviewer?.id ?? null;
  if (!t || !reviewer) {
    return recordRefuse('record-wrong-ticket', `${ticketId} ${t ? 'has no recorded reviewer' : 'is not in the state of run ' + state.run} (tickets with a reviewer: ${Object.entries(state.tickets).filter(([, x]) => x.review?.reviewer?.id).map(([k]) => k).join(', ') || 'none'}) — a verdict is recorded on the ticket its reviewer was spawned for (\`orchestra fanout review <ticket>\`)`);
  }
  if (a.callerId === null || a.callerId !== reviewer || a.callerVouched !== true) {
    if (a.callerId === reviewer && a.callerVouched !== true) return recordRefuse('record-not-reviewer', `the host could not vouch that you are ${t.review!.reviewer!.name} (${reviewer}): an id read from the environment is forgeable, so it records nothing — run this from the reviewer's own session (is Orchestra running, and is this its live session?)`);
    return recordRefuse('record-not-reviewer', `only ${ticketId}'s recorded reviewer (${t.review!.reviewer!.name}, ${reviewer}) records its verdict — you are ${a.callerId ?? 'not identified'}${state.tickets[ticketId] && Object.entries(state.tickets).some(([k, x]) => k !== ticketId && x.review?.reviewer?.id === a.callerId) ? ', the recorded reviewer of another ticket' : ''}. A verdict typed by anyone else is not read by gate or deliver`);
  }
  const expected = reviewHeadOf(t);
  if (!expected) return recordRefuse('record-head-mismatch', `${ticketId} has no head the reviewer was briefed on — nothing to record against`);
  if (!/^[0-9a-f]{7,40}$/.test(a.head) || !sameSha(expected, a.head)) {
    return recordRefuse('record-head-mismatch', `--head ${a.head.slice(0, 12)} is not the head you were briefed to read (${expected.slice(0, 12)}): a verdict speaks about the exact head it read — read ${expected.slice(0, 12)} (or ask the coordinator to wake you on the new head: \`orchestra fanout review ${ticketId}\`), then record`);
  }
  const head = expected.length >= a.head.length ? expected : a.head; // the longer of the two spellings of one sha
  const criteria = criteriaLines(effectiveSpec(state, t).specText);
  // #672: a record on a head is FINAL — a second one by the same reviewer on the same head (approve then changes-requested) would leave the loop holding an approval the reviewer retracts
  const prior = (t.reviews ?? []).find((r) => r.reviewer === reviewer && sameSha(r.head, head));
  if (prior && !rereadOpen(t, head)) return recordRefuse('record-final', `you already recorded review ${prior.n} (${prior.verdict}) on ${head.slice(0, 12)}: a verdict on a head is final — raise the new finding on the next head (ask the coordinator to wake you on it: \`orchestra fanout review ${ticketId}\`)`);
  if (a.verdict !== 'approve' && a.verdict !== 'changes-requested') return recordRefuse('record-verdict', `--verdict must be approve or changes-requested (got ${JSON.stringify(a.verdict)}) — the counts are derived from your findings, not typed`);

  // #675 — the numbered acceptance criteria of the ticket text: an approve answers every one; an `unmet` one is a BLOCKING finding (`criterion-<n>`), made here so no reviewer can leave it out
  const answers = a.input.criteria ?? {};
  for (const k of Object.keys(answers)) if (Number(k) > criteria.length) recordRefuse('criteria-unknown', `"criteria" names ${k}, but the ticket text has ${criteria.length} numbered criteri${criteria.length === 1 ? 'on' : 'a'}${criteria.length ? ` (1..${criteria.length})` : ''}`);
  if (criteria.length && a.verdict === 'approve') {
    const missing = criteria.map((_, k) => String(k + 1)).filter((k) => answers[k] === undefined);
    if (missing.length) recordRefuse('criteria-missing', `approve without an answer for criterion ${missing.join(', ')} of ${criteria.length}: add "criteria":{${criteria.map((_, k) => `"${k + 1}":"met|unmet"`).join(',')}} to the --json — judged on the head, for the input you traced, against the TICKET's sentence (not a recorded choice)`);
  }
  // #749 (criteriaTests=on) — a test per numbered criterion: the mapping and the reviewer's run on THIS head. A criterion with no test, or a red one, is a BLOCKING finding made below; an approve answers every criterion and cannot stand on one
  const tests = a.input.tests;
  if (tests !== undefined && !criteriaTestsOn(state)) recordRefuse('criteria-tests-off', `"tests" is a criteriaTests rule and run ${state.run} has criteriaTests=off: drop it from the --json`);
  if (criteriaTestsOn(state)) {
    for (const k of Object.keys(tests ?? {})) if (Number(k) > criteria.length) recordRefuse('criteria-tests-unknown', `"tests" names ${k}, but the ticket text has ${criteria.length} numbered criteri${criteria.length === 1 ? 'on' : 'a'}${criteria.length ? ` (1..${criteria.length})` : ''}`);
    if (criteria.length && a.verdict === 'approve') {
      const missing = criteria.map((_, k) => String(k + 1)).filter((k) => tests?.[k] === undefined);
      if (missing.length) recordRefuse('criteria-tests-missing', `approve without the test of criterion ${missing.join(', ')} of ${criteria.length}: add "tests":{${criteria.map((_, k) => `"${k + 1}":{"test":"<path>::<name>","result":"green|red"}`).join(',')}} to the --json — the test the implementer named for each criterion, RUN by you on this head ({"test":null} when it brought none: that is a BLOCKING finding)`);
    }
    for (const [k, t] of Object.entries(tests ?? {})) {
      const gap = t.test === null ? null : testAbsentGap(t.test, a.textOnHead);
      if (gap) recordRefuse('criteria-tests-absent', `"tests" ${k}: ${gap} — name a test that is ON the head you ran it on (${head.slice(0, 12)})`);
    }
  }
  // #680 — the contracts of the plan the ticket is part of: an approve answers every one; `unmet` is a BLOCKING finding (`contract-<id>`); a consumer's `met` names where its code reaches the owner's behaviour
  const mine = contractsOf(state, ticketId);
  const cAnswers = a.input.contracts ?? {};
  for (const k of Object.keys(cAnswers)) if (!mine.some((x) => x.c.id === k)) recordRefuse('contracts-unknown', `"contracts" names ${k}, which is not a contract ${ticketId} is part of (${mine.map((x) => x.c.id).join(', ') || 'none'})`);
  if (mine.length && a.verdict === 'approve') {
    const missing = mine.map((x) => x.c.id).filter((id) => cAnswers[id] === undefined);
    if (missing.length) recordRefuse('contracts-missing', `approve without an answer for contract ${missing.join(', ')}: add "contracts":{${mine.map((x) => `"${x.c.id}":"met|unmet|met-equivalent"`).join(',')}} to the --json — judged on this head, against the contract's sentence (${mine.filter((x) => missing.includes(x.c.id)).map((x) => `${x.c.id}: ${x.c.must}`).join(' | ').slice(0, 400)})`);
  }
  for (const x of mine) if (x.role === 'consumer' && cAnswers[x.c.id] === 'met' && !(a.input.contractEvidence?.[x.c.id])) recordRefuse('contracts-evidence-missing', `contract ${x.c.id}: ${ticketId} is a CONSUMER — a "met" names where its code reaches ${x.c.owner}'s behaviour: add "contractEvidence":{"${x.c.id}":"<file:line>"}`);
  for (const x of mine) { // #708 (R-B): a contract that names what the consumer must READ (`trigger.read`) is only `met` on a line that reads it
    const read = x.c.trigger?.read, ev = a.input.contractEvidence?.[x.c.id];
    if (x.role !== 'consumer' || cAnswers[x.c.id] !== 'met' || !read?.length || !ev) continue;
    const gap = evidenceReadGap(read, ev, a.textOnHead);
    if (gap) recordRefuse('contracts-evidence-read', `contract ${x.c.id}: your evidence for ${ticketId} does not show it reading what the contract names (trigger.read ${read.join(' | ')}): ${gap}`);
  }
  for (const k of Object.keys(a.input.contractEvidence ?? {})) if (!mine.some((x) => x.c.id === k)) recordRefuse('contracts-unknown', `"contractEvidence" names ${k}, which is not a contract ${ticketId} is part of`);
  // #733 — `met-equivalent`: the intent is met another way. Only with evidence the code can check: the file:line that meets it (it must exist on the head the reviewer read) and the part of the literal sentence that is NOT met (a verbatim fragment of it)
  for (const k of Object.keys(a.input.contractNotMet ?? {})) if (cAnswers[k] !== 'met-equivalent') recordRefuse('contracts-not-met-unused', `"contractNotMet" names ${k}, whose answer is ${cAnswers[k] ? JSON.stringify(cAnswers[k]) : 'not given'}: it goes with "met-equivalent" only`);
  for (const x of mine) {
    if (cAnswers[x.c.id] !== 'met-equivalent') continue;
    const ev = a.input.contractEvidence?.[x.c.id], nm = a.input.contractNotMet?.[x.c.id];
    if (!ev) recordRefuse('contracts-equivalent-evidence', `contract ${x.c.id}: "met-equivalent" names the file:line where the intent is met another way: add "contractEvidence":{"${x.c.id}":"<file:line — what it does>"}`);
    const evGap = equivalentEvidenceGap(ev!, a.textOnHead);
    if (evGap) recordRefuse('contracts-equivalent-evidence', `contract ${x.c.id}: your "met-equivalent" evidence for ${ticketId} does not hold on the head you read: ${evGap}`);
    if (!nm) recordRefuse('contracts-equivalent-not-met', `contract ${x.c.id}: "met-equivalent" says WHICH part of the literal sentence the code does not meet: add "contractNotMet":{"${x.c.id}":"<that part, quoted from « ${x.c.must.slice(0, 160)} »>"}`);
    const nmGap = notMetFragmentGap(x.c.must, nm!);
    if (nmGap) recordRefuse('contracts-equivalent-not-met', `contract ${x.c.id}: "contractNotMet" ${nmGap}`);
  }
  // #708 (R-A) — the preserved-behaviour criteria of the OWNER tickets this ticket consumes: an approve answers each, on the head the reviewer read (the integrated one); `unmet` is a BLOCKING finding
  const kept = ownerCriteriaOf(state, ticketId);
  const oAnswers = a.input.ownerCriteria ?? {};
  for (const k of Object.keys(oAnswers)) if (!kept.some((x) => x.key === k)) recordRefuse('owner-criteria-unknown', `"ownerCriteria" names ${k}, which is not an owner criterion of ${ticketId}'s brief (${kept.map((x) => x.key).join(', ') || 'none'})`);
  if (kept.length && a.verdict === 'approve') {
    const missing = kept.filter((x) => oAnswers[x.key] === undefined);
    if (missing.length) recordRefuse('owner-criteria-missing', `approve without an answer for owner criterion ${missing.map((x) => x.key).join(', ')}: add "ownerCriteria":{${kept.map((x) => `"${x.key}":"met|unmet"`).join(',')}} to the --json — judged on THIS head (the integrated one), behaviour the owner promised to keep (${missing.map((x) => `${x.key}: ${x.text.slice(0, 100)}`).join(' | ').slice(0, 400)})`);
  }
  // a `narrows` choice of the ticket is an annotation judged against the TICKET's sentence: an approve answers each one (`met`, or the finding of this record that says it cuts the sentence)
  const narrowing = choicesOfTicket(state, ticketId).filter((c) => c.narrows !== undefined);
  const chAnswers = a.input.choices ?? {};
  for (const k of Object.keys(chAnswers)) if (!narrowing.some((c) => String(c.n) === k)) recordRefuse('choices-unknown', `"choices" names ${k}, which is not a choice of ${ticketId} that narrows a sentence of its ticket (${narrowing.map((c) => c.n).join(', ') || 'none'})`);
  if (narrowing.length && a.verdict === 'approve') {
    const missing = narrowing.map((c) => String(c.n)).filter((k) => chAnswers[k] === undefined);
    if (missing.length) recordRefuse('choices-missing', `approve without a verdict for choice ${missing.join(', ')} of ${ticketId}, which narrows its ticket: add "choices":{${narrowing.map((c) => `"${c.n}":"met|<finding id>"`).join(',')}} to the --json — \`met\` = the head does the ticket's sentence as written (« ${narrowing.filter((c) => missing.includes(String(c.n))).map((c) => c.narrows!.replace(/\s+/g, ' ').slice(0, 120)).join(' » | « ')} »), or the id of the finding of this record that says it does not`);
  }
  const fin: Record<string, Record<string, unknown>> = { ...a.input.findings };
  const unfounded = unfoundedFixes(a.input.findings);
  for (const id of unfounded) { const { specSentence: _s, demonstration: _d, ...f } = fin[id]; fin[id] = { ...f, severity: 'MINOR', action: 'later', text: `[argued ${String(f.severity)}, no file:line: recorded as a MINOR "later", it holds nothing] ${String(f.text)}`.slice(0, 2000) }; } // #708 rank 5: an unverified premise neither sends the ticket back NOR holds the approve, whatever its severity (the CLI says so; the original severity stays in the text)
  for (const [k, v] of Object.entries(chAnswers)) if (v !== 'met' && !fin[v]) recordRefuse('choices-finding-unknown', `"choices" ${k}: ${v} is not a finding of this record (raised now: ${Object.keys(fin).join(', ') || 'none'}) — name the finding that says choice ${k} cuts its sentence, or answer "met"`);
  for (const [k, v] of Object.entries(cAnswers)) {
    if (v !== 'unmet') continue;
    const c = mine.find((x) => x.c.id === k)!.c, id = contractFindingId(c);
    if (fin[id]) recordRefuse('contracts-finding-clash', `finding ${id} is the finding code makes for the unmet contract ${k}: drop yours (or rename it) — it is recorded BLOCKING from your "contracts"`);
    fin[id] = { severity: 'BLOCKING', evidence: 'argued', action: 'fix', text: `contract ${k} is unmet on this head: ${c.owner} must — ${c.must}` };
  }
  for (const [k, v] of Object.entries(oAnswers)) {
    if (v !== 'unmet') continue;
    const x = kept.find((y) => y.key === k)!, id = `kept-${x.owner.slice(0, 40)}#${x.n}`;
    if (fin[id]) recordRefuse('criteria-finding-clash', `finding ${id} is the finding code makes for an unmet owner criterion ${k}: drop yours (or rename it) — it is recorded BLOCKING from your "ownerCriteria"`);
    fin[id] = { severity: 'BLOCKING', evidence: 'argued', action: 'fix', text: `${x.owner}'s criterion ${x.n} (behaviour it keeps) is unmet on this head, the integrated one: ${x.text}` };
  }
  for (const [id, f] of Object.entries(testFindings(tests ?? {}, criteria))) { // #749: a criterion with no test / a red test — made here so no reviewer can leave it out
    if (fin[id]) recordRefuse('criteria-finding-clash', `finding ${id} is the finding code makes for a criterion with no test / a red test: drop yours (or rename it) — it is recorded BLOCKING from your "tests"`);
    fin[id] = f;
  }
  for (const [k, v] of Object.entries(answers)) {
    if (v !== 'unmet') continue;
    const id = `criterion-${k}`;
    if (fin[id]) recordRefuse('criteria-finding-clash', `finding ${id} is the finding code makes for an unmet criterion ${k}: drop yours (or rename it) — it is recorded BLOCKING from your "criteria"`);
    fin[id] = { severity: 'BLOCKING', evidence: 'argued', action: 'fix', text: `acceptance criterion ${k} is unmet on this head: ${criteria[Number(k) - 1]}` };
  }

  // findings: new ids only; `fixed` ids must be open findings that a reviewer of this ticket raised, on ANOTHER head than this one
  const ids = Object.keys(fin);
  for (const id of ids) if (t.findings[id]) recordRefuse('finding-exists', `finding ${id} is already recorded on ${ticketId} (${t.findings[id].severity}): a recorded finding is not rewritten — close it with "fixed" on a later head, or give the new problem a new id`);
  const reviewers = reviewersOf(t);
  for (const id of a.input.fixed) {
    const f = t.findings[id];
    if (!f) recordRefuse('fixed-not-open', `"fixed" names ${id}, which is not recorded on ${ticketId} (recorded: ${Object.keys(t.findings).join(', ') || 'none'})`);
    if (findingClosed(f) || (t.reviews ?? []).some((r) => r.closed.includes(id))) recordRefuse('fixed-not-open', `"fixed" names ${id}, which is already closed (${f.settled ? 'settled' : f.decision ? 'decided: ' + f.decision.text.slice(0, 80) : 'fixed'})`);
    if (!f.by || !reviewers.has(f.by)) recordRefuse('fixed-by-non-reviewer', `${id} was not raised by a reviewer of ${ticketId} (by: ${f.by ?? 'nobody — typed state'}): only a reviewer's own finding is closed by a reviewer's record; the coordinator's way is \`state set ${ticketId} --decide ${id}=<reason>\` (listed by \`fanout closeout\`)`);
    if (f.raisedOn && sameSha(f.raisedOn, head) && !rereadOpen(t, head)) recordRefuse('fixed-same-head', `${id} was raised on ${head.slice(0, 12)}, the head you are recording: "fixed" is a later head that you READ with the fix in it`);
  }

  // the reviewer's findings go through the state's own transition (severity / report / specSentence / demonstration rules), as the head THEY read
  const patch: Record<string, unknown> = {};
  if (ids.length) patch.findings = Object.fromEntries(ids.map((id) => [id, { ...fin[id], by: a.callerId, raisedOn: head }]));
  for (const [id, n] of Object.entries(a.onChoice ?? {})) {
    if (!ids.includes(id)) recordRefuse('on-choice-finding', `--on-choice names ${id}, which is not a finding of this record (raised now: ${ids.join(', ') || 'none'})`);
    if (!(state.choices ?? []).some((c) => c.n === n && c.ticket === ticketId)) recordRefuse('on-choice-unknown', `--on-choice ${id}=${n}: ${ticketId} has no recorded choice ${n} (its choices: ${choicesOfTicket(state, ticketId).map((c) => c.n).join(', ') || 'none'})`);
    const choice = (state.choices ?? []).find((c) => c.n === n)!;
    if (onChoiceDenial(state, ticketId, fin[id], choice) !== null) continue; // #675: the finding keeps its severity (the CLI says so)
    (patch.findings as Record<string, Record<string, unknown>>)[id].onChoice = n;
  }
  if (a.input.fixed.length) patch.settle = Object.fromEntries(a.input.fixed.map((id) => [id, t.findings[id].kind === 'process' ? { how: 'pr-body', ref: `read by the reviewer on ${head}` } : { how: 'fixed', ref: head }]));
  let next = state;
  if (ids.length || a.input.fixed.length) {
    const view: FanoutState = { ...state, tickets: { ...state.tickets, [ticketId]: { ...t, head } } }; // demonstrations are classified against the head the reviewer read
    next = applyTicketPatchCore(view, ticketId, patch, a.now, { fileOnHead: a.fileOnHead });
    next = { ...next, tickets: { ...next.tickets, [ticketId]: { ...next.tickets[ticketId], head: t.head } } };
  }
  const nt0 = next.tickets[ticketId];
  const findings: Record<string, FindingRecord> = { ...nt0.findings };
  for (const id of a.input.fixed) findings[id] = { ...findings[id], fixedBy: { by: a.callerId, head, at: a.now } };
  const entry: ReviewEntry = { n: (t.reviews?.length ?? 0) + 1, reviewer, head, tree: a.tree, verdict: a.verdict, findings: ids, closed: a.input.fixed, at: a.now, ...(a.input.criteria ? { criteria: a.input.criteria } : {}), ...(a.input.contracts ? { contracts: a.input.contracts } : {}), ...(a.input.contractEvidence ? { contractEvidence: a.input.contractEvidence } : {}), ...(a.input.contractNotMet ? { contractNotMet: a.input.contractNotMet } : {}), ...(Object.keys(cAnswers).length ? { contractVersions: Object.fromEntries(Object.keys(cAnswers).map((k) => [k, contractVersion(mine.find((x) => x.c.id === k)!.c)])) } : {}), ...(a.input.choices ? { choices: a.input.choices } : {}), ...(a.input.ownerCriteria ? { ownerCriteria: a.input.ownerCriteria } : {}), ...(a.input.tests ? { tests: a.input.tests } : {}) };
  const nt: TicketState = { ...nt0, findings, reviews: [...(t.reviews ?? []), entry], ...(t.head && sameSha(head, t.head) ? { verdict: a.verdict } : {}), updatedAt: a.now };
  const out: FanoutState = { ...next, tickets: { ...next.tickets, [ticketId]: nt }, updatedAt: a.now };

  // approve = nothing BLOCKING / MAJOR (nor, under minorPolicy spec|demonstrated, a blocking MINOR) is left open; changes-requested says what
  const c = countsThrough(nt, entry.n);
  const heldIds = [...new Set([...c.open.filter((id) => nt.findings[id].severity !== 'MINOR'), ...blockingMinors(out, ticketId).filter((id) => c.open.includes(id))])];
  if (a.verdict === 'approve' && heldIds.length) recordRefuse('approve-open-finding', `approve with ${heldIds.length} open finding(s) that block the merge (${heldIds.map((id) => `${id} ${nt.findings[id].severity}`).join(', ')}) — record changes-requested, or close them with "fixed" if you read their fix on this head (policy: minorPolicy=${switchesOf(state).minorPolicy})`);
  if (a.verdict === 'changes-requested' && heldIds.length === 0) recordRefuse('changes-no-finding', 'changes-requested with no open BLOCKING / MAJOR finding (nor a blocking MINOR under this run\'s minorPolicy): list the finding that stops the merge in "findings", or record approve' + (unfounded.length ? ` (${unfounded.join(', ')} ${unfounded.length === 1 ? 'was' : 'were'} argued with no file:line, so recorded as a MINOR "later" that holds nothing: measure it or cite its file:line)` : ''));
  return a.input.addressed?.length ? settleAddressed(out, ticketId, a.input.addressed, { head, tree: a.tree, verdict: a.verdict, by: a.callerId!, now: a.now }) : out; // #676: the approved head addresses these open points
}

// ── #641 — the implementer's choice: a run decision of ITS ticket, recorded before it pushes ─────────────────────
export const choicesOfTicket = (state: FanoutState, ticket: string) => (state.choices ?? []).filter((c) => c.ticket === ticket);

/** `orchestra fanout choice <ticket> --question <q> --taken <option>`: the ticket's implementer records the reversible option it took. The rule is fixed (reversible-default): no coordinator, no ruling afterwards.
 *  Under seatRecords=on only the ticket's own implementer, vouched by the host, may; the choice is numbered run-wide (`--on-choice` cites that number). */
export function recordImplementerChoice(state: FanoutState, ticketId: string, a: { question: string; taken: string; narrows?: string; callerId: string | null; callerVouched?: boolean; now: string }): FanoutState {
  const t = state.tickets[ticketId];
  if (!t) return recordRefuse('choice-unknown-ticket', `${ticketId} is not in the state of run ${state.run} (tickets: ${Object.keys(state.tickets).join(', ') || 'none'})`);
  if (t.status === 'merged' || t.status === 'dropped') return recordRefuse('choice-closed', `${ticketId} is ${t.status}: a choice is recorded before the push, while the ticket is open`);
  if (seatRecordsOn(state)) {
    if (a.callerVouched !== true) return recordRefuse('choice-caller', `the host could not vouch for ${a.callerId ?? 'this session'}: only ${ticketId}'s implementer, from its live session, records its choice`);
    if (!t.implementer || a.callerId !== t.implementer) return recordRefuse('choice-caller', `only ${ticketId}'s implementer (${t.implementer ?? 'none recorded'}) records its choice; you are ${a.callerId ?? 'not identified'}`);
  }
  if (a.narrows !== undefined) { // #675: the sentence it cuts is the TICKET's, verbatim — the same literal check as a finding's specSentence
    const spec = effectiveSpec(state, t).specText;
    if (spec === null) return recordRefuse('choice-narrows-no-text', `${ticketId} has no captured ticket text: --narrows cannot be checked (the plan's specText, or \`state set ${ticketId} --spec-text <file|->\`, records it)`);
    if (!spec.includes(a.narrows.replace(/\r\n/g, '\n'))) return recordRefuse('choice-narrows-not-in-text', `--narrows is not a literal substring of ${ticketId}'s ticket text (no trim, no case-fold): quote the sentence verbatim`);
  }
  return recordChoice(state, { ticket: ticketId, question: a.question, rule: 'reversible-default', answer: a.taken, ...(a.narrows !== undefined ? { narrows: a.narrows } : {}) }, a.now); // rank 4: `narrows` is an ANNOTATION the reviewer must answer — it opens no point and orders nothing
}

// ── what gate and deliver read ─────────────────────────────────────────────────────────────────────────────────
export interface RecordedVerdict { round: number; blocking: number; major: number; minor: number; head: string; reviewer: string; verdict: ReviewEntry['verdict']; open: string[] }
export type RecordedRead = { ok: true; recorded: RecordedVerdict } | { ok: false; reason: 'record-missing'; detail: string };
/** The verdict of `ticket` on this content, from the recorded reviews only. No review on it ⇒ `record-missing` naming the reviewer to wake / replace. The counts are the OPEN findings (a decided / closed one is not counted): what blocks is what they say, not the word the reviewer recorded. */
export function recordedVerdictOf(state: FanoutState, ticketId: string, head: string, tree?: string | null): RecordedRead {
  const t = state.tickets[ticketId];
  if (!t) return { ok: false, reason: 'record-missing', detail: `${ticketId} is not in the state of run ${state.run}` };
  const r = reviewOn(t, head, tree);
  if (!r) {
    const who = t.review?.reviewer;
    const has = (t.reviews ?? []).length;
    return { ok: false, reason: 'record-missing', detail: who?.id
      ? `[record-missing] ${ticketId}: no recorded verdict on ${head.slice(0, 12)}${has ? ` (recorded: ${(t.reviews ?? []).map((x) => x.head.slice(0, 8)).join(', ')})` : ''} — reviewer ${who.name} (${who.id}) has not recorded it: wake it (\`orchestra fanout review ${ticketId}\`; it is replaced there when it is dead or deleted) — its worker_done is refused until it records. A verdict typed by the coordinator is not read`
      : `[record-missing] ${ticketId}: no reviewer is recorded and no verdict is recorded on ${head.slice(0, 12)} — spawn it: \`orchestra fanout review ${ticketId}\`` };
  }
  const c = countsThrough(t, r.n);
  const recorded: RecordedVerdict = { round: r.n, blocking: c.blocking, major: c.major, minor: c.minor, head: sameSha(r.head, head) ? head : r.head, reviewer: r.reviewer, verdict: r.verdict, open: c.open };
  return { ok: true, recorded };
}

/** The bus-side refusal: a recorded reviewer's `worker_done` is refused until its head's verdict is recorded. null = nothing to refuse (switch off, not a reviewer, recorded). */
export function reviewerDoneRefusal(state: FanoutState, senderId: string): string | null {
  if (!seatRecordsOn(state) || !senderId) return null;
  for (const [id, t] of Object.entries(state.tickets)) {
    if (t.review?.reviewer?.id !== senderId || t.status === 'merged' || t.status === 'dropped') continue;
    const head = reviewHeadOf(t);
    if (!head || (t.reviews ?? []).some((r) => r.reviewer === senderId && sameSha(r.head, head))) continue;
    return `[record-missing] orchestra bus send: worker_done refused — you are the reviewer of ${id} and no verdict of yours is recorded on ${head.slice(0, 12)}. run: ${recordCommand(id, head)}\nthen send worker_done again. Nothing was sent.`;
  }
  return null;
}

/** `resume`: every reviewer that has not recorded its head's verdict (alive or dead — the coordinator cannot tell from the state), with the one verb that wakes or replaces it. */
export function unrecordedReviewers(state: FanoutState): Array<{ ticket: string; reviewer: string; name: string; head: string; line: string }> {
  if (!seatRecordsOn(state)) return [];
  const out: Array<{ ticket: string; reviewer: string; name: string; head: string; line: string }> = [];
  for (const [id, t] of Object.entries(state.tickets)) {
    const r = t.review?.reviewer;
    if (!r?.id || t.status === 'merged' || t.status === 'dropped') continue;
    const head = reviewHeadOf(t);
    if (!head || (t.reviews ?? []).some((x) => x.reviewer === r.id && sameSha(x.head, head))) continue;
    out.push({ ticket: id, reviewer: r.id, name: r.name, head, line: `${id}: reviewer ${r.name} (${r.id}) has recorded no verdict on ${head.slice(0, 12)} — wake it, or replace it if it died: \`orchestra fanout review ${id}\` (its worker_done is refused until it records; no verdict is typed instead)` });
  }
  return out;
}

/** `state set --decide` under seatRecords=on is the COORDINATOR's, proven by the host (an implementer / another agent cannot lift a reviewer's finding; a forged `by` in a --json patch is overwritten with the vouched id). */
export function assertDecideCaller(state: FanoutState, caller: { id: string | null; role: string; proof: string }): void {
  if (caller.role !== 'coordinator') recordRefuse('decide-caller', `only the run's coordinator (${state.run}) records "not fixed" with a reason (\`state set <ticket> --decide <finding>=<reason>\`); the caller is ${caller.id ?? 'unidentified'} (${caller.role})`);
  if (caller.proof !== 'host-vouched') recordRefuse('decide-caller', `the host did not vouch for ${caller.id}: ${caller.proof} — run it from the coordinator's own live session (a forged ORCHESTRA_WS_ID proves nothing)`);
}
