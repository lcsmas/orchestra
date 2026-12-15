// #588 (I3) — the reviewer's brief, rendered by CODE from the run state: no free text from the coordinator (the coordinator's words reach it only as the run's decisions, `state set --run-decision`).
// Pure and deterministic: the same BriefInput renders the same text (no clock, no random); `briefHash` is its sha256. Rules = the pointer REVIEWER_RULES + the role file (#590).
import { SWITCH_NAMES, type Switches } from './fanout-state.ts';
import { renderReviewerTestsSection } from './fanout-criteria-tests.ts';
import { OPEN_POINT_LINE, briefHash } from './fanout-brief-common.ts'; // the pieces shared with the implementer's brief (#587 PR A): decisions / switches line / interfaces are rendered by `briefInputOf` through them

export { briefHash };

export type BriefKind = 'spawn' | 'wake' | 'replace';
export interface BriefFinding { id: string; severity: string; text: string | null; raisedOn: string | null }
/** What a dependent follows of an upstream's interface: `followed` null = it records none. */
export interface BriefFollow { id: string; current: number; followed: number | null }
export interface BriefInput {
  run: string;
  coordinator: string;
  /** #724 — the run is led by the LOOP: the brief's wording has no coordinator, no ledger, no verified-fanout (briefInputOf: `state.loopPlan`, or the caller's word for a hand-planned loop run). Absent = the wording of a run led by a coordinator agent. */
  loop?: boolean;
  /** #794 — the lines of what the loop proved from the head's CI log before this brief (`renderProvenSection`); empty/absent = nothing read */
  ciProven?: string[];
  ticket: string;
  kind: BriefKind;
  /** The ticket's spec text (captured), else its spec reference, else null. */
  ticketText: string | null;
  ticketRef: string | null;
  target: string;
  head: string;
  base: string | null;
  /** wake only: the head the reviewer last read (the delta is `prevHead..head`). */
  prevHead: string | null;
  branch: string | null;
  pr: number | null;
  /** `renderInterfaces(state, [own, …upstreams])`, `renderDecisions(state)`, `renderSwitchesLine(state)` of fanout-brief-common.ts (computed by `briefInputOf`). */
  interfacesText: string;
  decisionsText: string;
  /** #675 — `renderRunChoices(state, ticket)`: every choice of the run; '' = none recorded (nothing is printed). */
  choicesText?: string;
  /** #675 — the numbered acceptance criteria read from the ticket text (`criteriaLines`): absent / [] = none (nothing is printed, the verdict needs no `criteria`). */
  criteria?: string[];
  /** #680 — `renderContracts(state, ticket)`: the contracts the ticket is part of; '' / absent = none (nothing is printed). */
  contractsText?: string;
  /** #680 — the ids of those contracts: the verdict must answer each. */
  contractIds?: string[];
  /** #676 — `renderPointsForReviewer(state, ticket)`: the open points this reviewer can address ('' / absent = none: nothing is printed). */
  pointsText?: string;
  /** #708 — the choices of THIS ticket that narrow one of its sentences (`n`, the sentence, the option taken): the verdict must answer each; absent / [] = none (nothing is printed). */
  narrowing?: Array<{ n: number; narrows: string; taken: string }>;
  /** #708 (R-A) — `ownerCriteriaOf`: the owners' preserved-behaviour criteria this CONSUMER ticket's approve must answer on the integrated head; absent / [] = none (nothing is printed). */
  ownerCriteria?: Array<{ key: string; owner: string; n: number; text: string }>;
  switchesLine: string;
  /** The upstream interface versions this ticket follows vs the current ones (a STALE one is said). */
  follows: BriefFollow[];
  /** The switch values (the per-switch sentences key on them). */
  switches: Switches;
  /** The upstream heads this ticket was built on (`builtOn`) while they are not merged: the review reads what is above them. */
  builtOn: Array<{ id: string; sha: string }>;
  /** Findings still open on this ticket (wake / replace carry them). */
  openFindings: BriefFinding[];
  /** I5 — path of the reviewer's role file, when one exists. */
  reviewerSkillPath?: string | null;
  /** #930 — the head moved after an APPROVAL and the ticket's own patch changed: `from` = the approved head, `text` = the interdiff of the two own patches (computed by git in the loop). Present = the brief names it and the reviewer reads ONLY it; absent = the whole candidate. */
  interdiff?: { from: string; text: string } | null;
}

/** The reviewer's rules (#590, I5): they live in ONE file per role (`fanout-reviewer-skill.ts`, installed at `FANOUT_REVIEWER_SKILL_PATH`) — what it reports, how it grades, the merge rule, how it records. The brief carries the pointer, never a second copy. A fixed constant. */
export const REVIEWER_RULES = [
  'You are the reviewer of ONE merge candidate. You read; you do not edit, commit, push or merge.',
  'Your rules — what you report, how you grade (BLOCKING / MAJOR / MINOR), the merge rule you work under, how you RECORD your verdict — are in your role file, named below: read it first. Do NOT load the verified-fanout skill: it is the coordinator\'s.',
].join('\n');

/** #724 — the same pointer for a reviewer of a run the LOOP leads. */
export const REVIEWER_RULES_LOOP = [
  'You are the reviewer of ONE merge candidate. You read; you do not edit, commit, push or merge.',
  'Your rules — what you report, how you grade (BLOCKING / MAJOR / MINOR), the merge rule you work under, how you RECORD your verdict — are in your role file, named below: read it first.',
].join('\n');

/** The merge rule the reviewer works under, per `minorPolicy` — the SAME wording as the verified-fanout skill's per-policy variants (verified-fanout-skill.ts, §4); rendered from the policy, never a constant. */
export const MERGE_RULES: Readonly<Record<Switches['minorPolicy'], string>> = {
  spec: 'Merge rule you work under: a review round with 0 BLOCKING, 0 MAJOR and no unsettled spec-sentence MINOR merges on its current gate; every other MINOR is `noted` — no follow-up PR.',
  refuse: 'Merge rule you work under: a review round with 0 BLOCKING and 0 MAJOR merges on its current gate; every MINOR is `noted` — no follow-up PR.',
  legacy: "Merge rule you work under: a review round with 0 BLOCKING and 0 MAJOR merges on its current gate; a MINOR that touches correctness or a ticket promise goes to the candidate's ONE follow-up branch, every other finding is `noted`.",
  demonstrated: 'Merge rule you work under: a review round with 0 BLOCKING, 0 MAJOR and no unsettled demonstrated finding merges on its current gate; a MINOR that touches correctness or a ticket promise goes to the ONE follow-up branch, every other finding is `noted`.',
};

/** One sentence per switch VALUE that changes what the reviewer must do. A switch in any other value adds nothing: no sentence of its own. Keyed `<name>=<value>`. */
export const SWITCH_SENTENCES: Readonly<Record<string, string>> = {
  'acceptance=on': 'Frozen acceptance tests: this run freezes the ticket\'s acceptance tests before the code; check the head still satisfies them and that none was weakened (an amend is a coordinator decision, listed below if any).',
  'minorPolicy=refuse': 'minorPolicy=refuse: a MINOR-only follow-up is refused — report a MINOR only when it breaks the ticket.',
  'minorPolicy=spec': 'minorPolicy=spec: a MINOR that breaks a sentence of the ticket carries `specSentence` — a LITERAL substring of the ticket text (no trim, no case-fold); a process sentence ("write the list in the PR") is `kind: process`.',
  'minorPolicy=demonstrated': 'minorPolicy=demonstrated: for every finding about product behaviour give `input` (the concrete situation), `observed` (what the code does, with a product `file:line`) and `expected` (what the ticket asks, or why the result is wrong for the user) — or say plainly that you cannot; never invent an input you did not trace.',
  'criteriaTests=on': 'criteriaTests=on: every numbered acceptance criterion has an executable test from the implementer; you run each on the head you review and record the criterion → test mapping (section "Tests of the acceptance criteria").',
  'preNominationChecks=on': 'preNominationChecks=on: the candidate carries a passing `orchestra fanout check` record for its tree; do not repeat what it covers, attack what it cannot.',
};

export const switchSentencesOf = (sw: Switches, loop = false): string[] =>
  SWITCH_NAMES.map((n) => SWITCH_SENTENCES[`${n}=${sw[n]}`]).filter((x): x is string => !!x).map((x) => (loop ? x.replace('an amend is a coordinator decision', 'an amend is a decision of the run\'s owner') : x));

const briefShort = (s: string | null): string => (s ? s.slice(0, 12) : 'unknown');
const briefIndent = (s: string): string => s.trimEnd().split('\n').map((l) => `  ${l}`).join('\n'); // the ticket text only; interfaces / decisions use the shared renderers

/** #733 — when a reviewer answers a contract `met-equivalent` (the text a contract's brief section ends with). */
export const MET_EQUIVALENT_GUIDE = [
  'Answer `"met-equivalent"` when the INTENT of the contract is met on this head by another route than its literal sentence (the sentence fixes an order, a place or a name; the code reaches the same end state another way, and it holds for every input the contract covers). Give BOTH:',
  '- `"contractEvidence":{"<id>":"<file:line — what that code does>"}`: the line on THIS head that meets the intent (the record is refused if it is not in the file there);',
  '- `"contractNotMet":{"<id>":"<the part of the sentence the code does not meet, quoted verbatim>"}`: ONE piece of the sentence — not the whole of it.',
  'Answer `unmet` when behaviour is actually missing: some input the contract covers ends in a state the contract forbids. "The sentence says before, the code does it differently" is not enough for `unmet` if the end state is the same; "the code does it differently and one input ends wrong" is not enough for `met-equivalent`. The loop counts every `met-equivalent` and shows it in `fanout audit`; a contract you keep `unmet` on the same tree twice is sent to the plan step, which amends the sentence or confirms it.',
].join('\n');

/** The brief. Sections in a fixed order; an absent optional part prints nothing (never "none" for a switch). */
export function renderReviewerBrief(i: BriefInput): string {
  const out: string[] = [];
  const kindLine = i.kind === 'spawn' ? 'You are a NEW reviewer for this ticket.'
    : i.kind === 'wake' ? `You are the SAME reviewer, woken because the ticket has a new head: read the delta ${briefShort(i.prevHead)}..${briefShort(i.head)} first, then re-check your open findings below.`
    : 'You REPLACE the earlier reviewer of this ticket (it is gone): read the whole candidate; the findings it left open are below.';
  out.push(`# Review brief — ticket ${i.ticket} (run ${i.run})`, '', i.interdiff ? `The ticket's head moved after an approval and its own patch changed: read the INTERDIFF below — not the whole candidate.${i.kind === 'spawn' ? '' : ' Then re-check your open findings.'}` : kindLine, '');
  out.push('## Candidate',
    `ticket: ${i.ticket}`,
    `branch: ${i.branch ?? 'unknown'}${i.pr ? ` (PR #${i.pr})` : ''}`,
    `target: ${i.target}`,
    `head: ${i.head}`,
    `base: ${i.base ?? 'unknown (merge-base not computed)'}${i.builtOn.length ? ' (the head this ticket was built on)' : ''}`,
    ...i.builtOn.map((b) => `built on: ${b.id}@${b.sha} (read only what is ABOVE it: its diff is the upstream's)`),
    ...(i.kind === 'wake' && i.prevHead ? [`previous head: ${i.prevHead}`] : []),
    i.loop ? `loop: ${i.coordinator} (your only correspondent)` : `coordinator: ${i.coordinator} (report to it)`, '');
  if (i.interdiff) out.push('## Interdiff — read THIS, not the whole candidate',
    `An earlier review APPROVED this ticket's own patch at ${briefShort(i.interdiff.from)}; the head above is a later one whose own patch is not the same. The loop (git, never an agent) compared the two: \`<\` = a changed line the approved patch had and this head lacks, \`>\` = a changed line only this head has.`,
    'The rest of the patch stays approved — do NOT read it again. Judge the lines below against the ticket, the criteria and the contracts, then record your verdict on THIS head (your record names the head you read).', '```', i.interdiff.text, '```', '');
  out.push('## Ticket text', i.ticketText ? briefIndent(i.ticketText) : i.ticketRef ? `(no text captured; spec reference: ${i.ticketRef})` : '(no spec recorded for this ticket)', '');
  const criteria = i.criteria ?? [];
  if (criteria.length) out.push('## Acceptance criteria', ...criteria.map((c, k) => `${k + 1}. ${c}`), '', `Your verdict MUST answer each one: \`"criteria":{${criteria.map((_, k) => `"${k + 1}":"met|unmet"`).join(',')}}\` in your record. \`unmet\` = the head does not do it, for the input you traced: it becomes a BLOCKING finding. A criterion a recorded choice narrows is judged against the TICKET's sentence, not the choice.`, '');
  if (i.switches.criteriaTests === 'on') out.push(...renderReviewerTestsSection(criteria, i.head, i.ciProven ?? []), ...(criteria.length ? [''] : [])); // #749: the criteria's tests (nothing printed when the switch is off or the ticket has no numbered criterion)
  const kept = i.ownerCriteria ?? [];
  if (kept.length) out.push('## Owner criteria this ticket must not break (behaviour the owner KEEPS)', ...kept.map((c) => `- ${c.key}. ${c.text}`), '', `Your approve MUST answer each one: \`"ownerCriteria":{${kept.map((c) => `"${c.key}":"met|unmet"`).join(',')}}\`, judged on THIS head — the integrated one, with the owner's code in it — for the input you traced. \`unmet\` = the head changes that behaviour: it becomes a BLOCKING finding.`, '');
  const narrowing = i.narrowing ?? [];
  if (narrowing.length) out.push('## Choices of this ticket that narrow its text', ...narrowing.map((c) => `- choice ${c.n} took « ${c.taken.replace(/\s+/g, ' ').slice(0, 300)} » and narrows « ${c.narrows.replace(/\s+/g, ' ')} »`), '', `Your approve MUST answer each one: \`"choices":{${narrowing.map((c) => `"${c.n}":"met|<finding id>"`).join(',')}}\`, judged on this head against the TICKET's sentence (never against the choice). \`met\` = the head does the sentence as written for every input it covers. Otherwise name the finding of your record that says it does not (it is not exempted by \`--on-choice\`).`, '');
  out.push('## Frozen interfaces', i.interfacesText);
  const contractIds = i.contractIds ?? [];
  if (i.contractsText) out.push('', '## Contracts of the run', i.contractsText, '', `Your verdict MUST answer each one: \`"contracts":{${contractIds.map((c) => `"${c}":"met|unmet|met-equivalent"`).join(',')}}\`, judged on this head, for the input you traced. \`unmet\` = the head does not provide / reach it: it becomes a BLOCKING finding. A CONSUMER\'s \`met\` also names where its code reaches the owner\'s behaviour: \`"contractEvidence":{"<id>":"<file:line>"}\` — where a contract names what the consumer must read (\`a consumer's code must read it: …\` above), the cited line ±3 must hold one of those symbols or the record is refused.`,
    '', MET_EQUIVALENT_GUIDE);
  for (const f of i.follows) out.push(f.followed === null ? `- ${f.id}: this ticket records no followed version (current v${f.current})` : f.followed === f.current ? `- ${f.id}: followed v${f.followed} = current` : `- ${f.id}: this ticket follows v${f.followed} but the current is v${f.current}: STALE`);
  out.push('', '## Run decisions', i.decisionsText, ...(i.choicesText ? ['', '## Choices of the run', i.choicesText] : []), '');
  out.push('## Switches in force', i.switchesLine);
  const sentences = switchSentencesOf(i.switches, i.loop);
  for (const s of sentences) out.push(`- ${s}`);
  out.push('');
  if (i.kind !== 'spawn') {
    out.push('## Open findings carried over');
    if (i.openFindings.length === 0) out.push('(none open)');
    for (const f of i.openFindings) out.push(`- ${f.id} [${f.severity}]${f.raisedOn ? ` raised on ${briefShort(f.raisedOn)}` : ''}${f.text ? `: ${f.text}` : ''}`);
    out.push('');
  }
  if (i.pointsText) out.push(i.pointsText, '');
  out.push('## Rules', i.loop ? REVIEWER_RULES_LOOP : REVIEWER_RULES, MERGE_RULES[i.switches.minorPolicy], OPEN_POINT_LINE, '');
  if (i.reviewerSkillPath) out.push(`Your role file: ${i.reviewerSkillPath}`, '');
  out.push('## How to end',
    `Record your verdict and EVERY finding with ONE command — gate and deliver read nothing else (a verdict written in prose or typed by anyone else is not read):`,
    `  orchestra fanout record ${i.ticket} --run ${i.run} --head ${i.head} --verdict approve|changes-requested --json <file|->`,
    `  json = {"findings":{"<id>":{"severity":"BLOCKING|MAJOR|MINOR","evidence":"measured|argued","text":"<the finding>","action":"fix|later","specSentence"?:"<verbatim spec text>","kind"?:"code|process","report"?:{…},"demonstration"?:{…}}},"fixed":["<id of an open finding you raised on an earlier head and have now read FIXED on this head>"]${criteria.length ? ',"criteria":{"1":"met|unmet",…}' : ''}${criteria.length && i.switches.criteriaTests === 'on' ? ',"tests":{"1":{"test":"<path>::<name>","result":"green|red"},…}' : ''}${contractIds.length ? ',"contracts":{"<id>":"met|unmet",…},"contractEvidence"?:{"<id>":"<file:line>"}' : ''}${kept.length ? ',"ownerCriteria":{"<owner>#<n>":"met|unmet",…}' : ''}${narrowing.length ? ',"choices":{"<n>":"met|<finding id>",…}' : ''}}`,
    'Every finding says what it asks for: `"action":"fix"` = the ticket goes back to its implementer (any severity, a MINOR too — it blocks your approve), `"action":"later"` = a follow-up; a finding with no action is refused.',
    'Counts are derived from the findings you list; approve is refused while a BLOCKING / MAJOR finding is open, changes-requested needs one. A finding you do not list does not exist for the merge.',
    `Then end with: orchestra fanout status ${i.ticket} done --run ${i.run} "<one line>" (it sends your worker_done to ${i.loop ? 'the loop' : i.coordinator}) — it is refused until your verdict for ${briefShort(i.head)} is recorded. The loop is your only correspondent: no raw bus message (refused in a fanout run: [fanout-member-send]).`,
    `Review this head only; if the ticket moves, ${i.loop ? 'the loop' : 'the coordinator'} wakes you with the delta.`);
  return `${out.join('\n')}\n`;
}

