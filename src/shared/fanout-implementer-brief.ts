// #587 PR B (ledger #591 I6) — the implementer's brief, RENDERED BY CODE from the state: `orchestra fanout start` is its only author, the coordinator adds no free text
// (what it must say goes in the run's decisions, which every brief carries). Pure. Its rules live in the implementer role file (#590).
import { OPEN_POINT_LINE, renderDecisions, renderInterfaces, renderRunChoices, renderSwitchesLine } from './fanout-brief-common.ts';
import { renderInterfaceEntries } from './fanout-plan-schema.ts';
import { ownerCriteriaOf, renderContracts } from './fanout-contracts.ts';
import { renderTicketBranchSection } from './fanout-ticket-branch.ts';
import { renderImplementerTestsSection } from './fanout-criteria-tests.ts';
import { criteriaLines } from './fanout-criteria.ts';
import { criteriaTestsOn, effectiveSpec, type FanoutState } from './fanout-state.ts';
import { FANOUT_IMPLEMENTER_SKILL_PATH } from './fanout-implementer-skill.ts';

/** The implementer's rules (#590, I5): ONE file per role (`fanout-implementer-skill.ts`, installed at `FANOUT_IMPLEMENTER_SKILL_PATH`) — own worktree, the frozen names, the self-gate, the nomination with its `follows` versions, the final report. The brief carries the pointer, never a second copy. */
export const IMPLEMENTER_RULES = [
  'Your rules — your own worktree and branch, the frozen interface names, the self-gate before you report, the nomination with the interface versions you built on, the final report — are in your role file: read it first. Do NOT load the verified-fanout skill: it is the coordinator\'s.',
  `Your role file: ${FANOUT_IMPLEMENTER_SKILL_PATH}`,
].join('\n');

/** #724 — the same pointer for a member of a run the LOOP leads: no coordinator agent, no verified-fanout skill, a loop role file instead. */
export const IMPLEMENTER_RULES_LOOP = [
  'Your rules — your own worktree and branch, the frozen interface names, the self-gate before you nominate, the nomination with the interface versions you built on — are in your role file: read it first.',
  `Your role file: ${FANOUT_IMPLEMENTER_SKILL_PATH}`,
].join('\n');

/** #605 — the agent-side half of decisions 3, 4 and 5, appended ONLY when the Boucle leads the run (`input.loop`, else `state.loopPlan` once #604 freezes it): absent ⇒ the brief is byte-identical to before (pinned by test). */
export const LOOP_BRIEF = [
  '## The loop leads this run (this overrides anything else you were told)',
  '- Start NOW on the frozen interface names above and write code at once: never wait for an upstream to merge. Merges in this run are MERGE COMMITS.',
  '- A question that would wait for a person gets a fixed answer from the loop: take the reversible option unless the spec imposes the action; an irreversible need is code or a script in the PR that you never run, recorded with `orchestra fanout choice <your ticket> --question "<the question>" --taken "irreversible: <what>"`. Record every other choice the same way with `--taken "<the option you took>"` BEFORE you push (every reviewer of the run is shown it). When the option cuts a sentence of your ticket, quote that sentence verbatim with `--narrows "<the sentence>"`: it is shown to your reviewer, who judges the sentence, not your choice (the choice itself blocks nothing and nobody orders you to redo it). Continue. No ticket is ever set aside for caution: do not stop to ask.',
  '- The loop is your ONLY correspondent: you talk to it with `orchestra fanout …` verbs (`nominate`, `status`, `choice`, `open-point`) and never with a raw bus message (refused in a fanout run: [fanout-member-send]). You receive only its addressed orders.',
  '- When your candidate is pushed and self-gated, run `orchestra fanout nominate <your ticket>` AT ONCE: nomination does NOT wait for a CONNECT — merge the CONNECT later, when the loop sends it. The loop reads git for the head, not your words.',
  '- When the loop sends `CONNECT <upstream> <head>`: merge that exact head into your branch with a MERGE COMMIT (`git merge --no-ff <head>`; never rebase, never squash), rebuild on its real names, push, then run `orchestra fanout status <your ticket> connected "<new head sha>"`.',
  `- ${OPEN_POINT_LINE}`,
  '- A wake that says `lot pending`: run the `orchestra check --run <run>` it names, act on the NEW messages, then `orchestra ack <lot-id>` (the id `check` prints) — also when nothing in the lot was new. A lot you do not ack is a lot the host orders again.', // #788 rule 3
].join('\n');

export interface ImplementerBriefInput {
  /** #605 — the Boucle leads this run: append {@link LOOP_BRIEF}. Absent = read `state.loopPlan` (#604's marker). */
  loop?: boolean;
  state: FanoutState;
  ticket: string;
  /** Respawn only: the dead implementer's branch and the head its work reached (the new agent continues from it). */
  continueFrom?: { branch: string; head: string | null };
  /** #599 — the run's target lives in ANOTHER repository than this worktree's: the brief says so (the worktree is cut from this repository's default branch; no branch of the target's name exists here). */
  crossRepo?: { targetRepo: string; defaultBranch: string | null };
  /** #683 — the loop already created this branch in the target repo (cross-repo only): the brief says how to check it out. Absent = the brief is byte-identical to before. */
  ticketBranch?: string;
}

/** The brief: the ticket, the interface it provides, the interfaces it builds on, the branch base, the run's decisions, the switches, the rules. Deterministic. */
export function renderImplementerBrief(input: ImplementerBriefInput): string {
  const { state, ticket } = input;
  const t = state.tickets[ticket];
  if (!t) throw new Error(`renderImplementerBrief: ticket ${ticket} is not in the state`);
  const own = t.iface;
  const loop = input.loop ?? !!(state as { loopPlan?: unknown }).loopPlan; // #724: the loop's wording has no coordinator, no ledger, no verified-fanout
  const lines: string[] = [
    loop ? `You are the implementer of ticket ${ticket} in run ${state.run}, led by the loop.` : `You are the implementer of ticket ${ticket} in run ${state.run} (your coordinator: ${state.run}).`,
    '',
    `## Ticket ${ticket}`,
    t.spec ? `Spec: ${t.spec}` : 'Spec: none registered.',
    ...(t.specText ? ['', t.specText.trim()] : []),
    t.dependsOn.length ? `Depends on: ${t.dependsOn.join(', ')}.` : 'Depends on: nothing.',
    '',
    '## Branch',
    ...(input.continueFrom
      ? [`Continue the work of the agent that died: you are ON its branch ${input.continueFrom.branch}${input.continueFrom.head ? ` (last recorded head ${input.continueFrom.head.slice(0, 12)})` : ''}, same name, same PR. Read \`git log\` first; if the branch holds none of that work (it was deleted and recreated), say so with \`orchestra fanout status ${ticket} blocked\` before redoing it.`]
      : input.crossRepo ? [`Branch base: your worktree is cut from ${input.crossRepo.defaultBranch ?? 'the default branch'} of THIS repository, not from the run's target.`] : [`Branch base: origin/${state.target}${state.repo ? ` of ${state.repo}` : ''}.`]),
    ...(input.crossRepo ? [`Run target: branch ${state.target} of ${input.crossRepo.targetRepo} — another repository than your worktree's; no branch of that name exists here, and your work lands there through the loop.`] : []),
    ...(input.crossRepo && input.ticketBranch ? renderTicketBranchSection({ branch: input.ticketBranch, targetRepo: input.crossRepo.targetRepo, target: state.target }) : []),
    '',
    '## Interfaces',
    own ? `Interface you PROVIDE (frozen, v${own.version}):\n${renderInterfaceEntries(own.entries)}` : 'Interface you provide: none (no other ticket depends on yours).',
    '',
    renderInterfaces(state, t.dependsOn),
    ...(renderContracts(state, ticket) ? ['', '## Contracts of the run', renderContracts(state, ticket)] : []),
    ...(ownerCriteriaOf(state, ticket).length ? ['', '## Behaviour an owner ticket keeps (your reviewer checks each on the integrated head: do not change it)', ...ownerCriteriaOf(state, ticket).map((c) => `- ${c.key}. ${c.text}`)] : []),
    ...(criteriaTestsOn(state) ? (() => { const sec = renderImplementerTestsSection(criteriaLines(effectiveSpec(state, t).specText)); return sec.length ? ['', ...sec] : []; })() : []), // #749: only when the switch is on and the ticket text has numbered criteria
    '',
    renderDecisions(state),
    ...(renderRunChoices(state) ? ['', '## Choices of the run', renderRunChoices(state)] : []),
    '',
    renderSwitchesLine(state),
    '',
    '## Rules',
    loop ? IMPLEMENTER_RULES_LOOP : IMPLEMENTER_RULES,
    ...(loop ? ['', LOOP_BRIEF] : []),
  ];
  return lines.join('\n');
}
