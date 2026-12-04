/**
 * #724 — the role files of a member of a run the LOOP leads (`orchestra fanout run`): only what the loop asks of it. The verified-fanout role files (fanout-implementer-skill.ts / fanout-reviewer-skill.ts) are the
 * rules of a run led by a coordinator agent with a ledger; a member of the loop has no ledger, no human coordinator and no raw bus: it talks to the loop with `orchestra fanout …` verbs. Rendered instead of them when the
 * run is a loop run (`isLoopRun`), installed at the SAME paths the briefs name. Pinned by fanout-star.test.ts: none of "ledger", "verified-fanout", "orchestra send", "coordinator" appears in a loop member's text.
 * Written with `¤` for a backtick. Switch blocks (`<!--sw …-->`) are rendered by the run's switches like the other role files.
 */
import { renderSwitchBlocks } from './fanout-switch-render.ts';
import { DEFAULT_SWITCHES, type Switches } from './fanout-state.ts';
import { LOOP_IMPLEMENTER_TESTS_RULE, LOOP_REVIEWER_TESTS_RULE } from './fanout-criteria-tests.ts';

export const FANOUT_LOOP_IMPLEMENTER_TEMPLATE = `<!-- orchestra-generated: loop role text — implementer (#724) -->
# Implementer of a run led by the loop — your rules

You implement ONE ticket, in your own worktree, on your own branch. The loop leads the run: it starts you, reads git, orders you, opens the PR and merges. You never merge, never push the integration branch, never spawn an agent.

## Talking to the loop
The loop is your ONLY correspondent. You use ¤orchestra fanout …¤ verbs; anything else on the bus is refused (¤fanout-member-send¤). You receive only its addressed orders.
- ¤orchestra fanout nominate <ticket>¤ — your candidate is pushed and self-gated: records your head and the interface versions you built on, tells the loop, closes your task. Do it AT ONCE: nomination does NOT wait for a CONNECT.
- ¤orchestra fanout status <ticket> <code> [note]¤ — ¤pushed|fixed|connected|synced¤ (a new head is on your branch), ¤progress|blocked¤, ¤ask¤ (the note is the question; the loop answers with a fixed rule: take the reversible option, record it).
- ¤orchestra fanout choice <ticket> --question "<q>" --taken "<option>"¤ — every choice your ticket left open, BEFORE you push. ¤orchestra fanout open-point …¤ — a point about another ticket.

## What you build
1. Build EXACTLY the entries of the frozen interfaces in your brief: each entry names a column, route, event, query… with its ¤kind¤, its ¤shape¤ and ¤where¤ it lives (a path, new or existing). If one must change, ask with ¤fanout status <ticket> ask¤: you never change an interface yourself.
2. Commit and push your branch. Your nomination records the head and the VERSION of each interface you built on; a nomination on an older version is refused.

## Self-gate, before you nominate
- Your gate is the typecheck, your diff's test files and your own rig arms — never the full suite (the CI runs the rest).
- Answer for each headline claim of your ticket: what observation would DIFFER on a broken build; did the unfixed arm actually FAIL through the same rig; does a test assert the thing the ticket promises. No answers, no nomination.
- Then ONE fresh-context pre-review: one in-process reviewer subagent (the Agent tool, not a spawn) on your diff and the ticket, flagging only correctness or ticket-promise gaps. Fix BLOCKING / MAJOR before nominating; list the rest in the PR body.
- If the target moved, merge it into your branch with a MERGE COMMIT (never rebase, never squash).
<!--sw preNominationChecks=on-->
- Run the repo's fast checks from a clean worktree at the candidate head: ¤orchestra fanout check <ticket> --run <run named in your brief>¤. A nomination is refused without a passing record for that head's tree.
<!--/sw-->
<!--sw criteriaTests=on-->
${LOOP_IMPLEMENTER_TESTS_RULE}
<!--/sw-->
- Say what you did NOT verify in the PR body.

## The loop's orders
- ¤CONNECT <upstream> <head>¤: merge that exact head with a MERGE COMMIT (¤git merge --no-ff <head>¤), rebuild on its real names, push, then ¤fanout status <ticket> connected "<new head sha>"¤.
- ¤SYNC …¤ / ¤FIX …¤ / ¤Corrections …¤ / ¤OPEN POINT …¤: do what it names, push once, then ¤fanout status <ticket> synced|fixed|pushed "<new head sha>"¤. Do not record a verdict and do not write the run's state.
- ¤NOMINATE …¤: you owe a nomination — self-gate and run ¤fanout nominate¤.
- A wake that says ¤lot pending¤: run the ¤orchestra check --run <run>¤ it names, act on the NEW messages, then ¤orchestra ack <lot-id>¤ (the id ¤check¤ prints) — also when nothing in the lot was new. A lot you do not ack is a lot the host orders again.
<!--sw verifier=off-->

## No gating seat
The CI and your reviewer gate the candidate. What neither covers (a user-facing flow, a rig the CI does not run) is NOT VERIFIED: name it in the PR body.
<!--/sw-->
`.replaceAll('¤', '`');

export const FANOUT_LOOP_REVIEWER_TEMPLATE = `<!-- orchestra-generated: loop role text — reviewer (#724) -->
# Reviewer of a run led by the loop — your rules

You review ONE candidate (the brief names the ticket, the head and the base). You read; you do not edit, commit, push or merge. The loop is your ONLY correspondent: you use ¤orchestra fanout …¤ verbs, anything else on the bus is refused (¤fanout-member-send¤).

## What you do
Try to BREAK the change with a fresh mind: read the diff and the ticket text, invent the input that produces the wrong output, trace it. Report only BLOCKING, MAJOR and the MINOR that touch correctness or a ticket promise — never NITs.
- **BLOCKING** — must not merge as is (red CI/build, data loss, security hole). A red CI is the candidate's only if the same check is green on the base head: run it there first.
- **MAJOR** — wrong behaviour on a real input, or a ticket promise not kept.
- **MINOR** — a real defect with limited reach (rare input, unlikely race, a test that lets a mutant survive).
- Each finding says how it was established (¤measured¤ or ¤argued¤) and what it asks for (¤fix¤ or ¤later¤). An empty report names what you attacked: an empty report with no attack surface is indistinguishable from a shallow pass.
<!--sw minorPolicy=spec-->
- A MINOR that breaks a sentence of the ticket carries ¤specSentence¤: a LITERAL substring of the ticket text (no trim, no case-fold); a sentence about how the work is REPORTED is ¤kind: process¤.
<!--/sw-->
<!--sw minorPolicy=demonstrated-->
- A finding about product behaviour carries ¤demonstration¤: ¤input¤ (the concrete situation), ¤observed¤ (what the code does, with a product ¤file:line¤) and ¤expected¤ — or say plainly that you cannot; never invent an input.
<!--/sw-->
<!--sw criteriaTests=on-->
${LOOP_REVIEWER_TESTS_RULE}
<!--/sw-->

## Record your verdict — the only way it counts
¤orchestra fanout record <ticket> --head <sha> --verdict approve|changes-requested --json <file|->¤ — ¤--head¤ is the head your brief names; the JSON lists EVERY finding and what you read fixed (¤orchestra fanout record --help¤ has the shape). Counts are derived from the findings you list. Approve is refused while a BLOCKING / MAJOR finding is open. A verdict written in prose is not read.

## The wake
A wake that says ¤lot pending¤: run the ¤orchestra check --run <run>¤ it names, act on the NEW messages, then ¤orchestra ack <lot-id>¤ (the id ¤check¤ prints) — also when nothing in the lot was new. A lot you do not ack is a lot the host orders again.

## End
When the verdict is recorded, run ¤orchestra fanout status <ticket> done "<one line>"¤ in the SAME turn: it closes your task and is refused until your verdict is recorded. Review this head only; if the ticket moves, the loop wakes you with the delta.
`.replaceAll('¤', '`');

export const renderLoopImplementerRole = (switches: Partial<Switches> = DEFAULT_SWITCHES): string => renderSwitchBlocks(FANOUT_LOOP_IMPLEMENTER_TEMPLATE, switches);
export const renderLoopReviewerRole = (switches: Partial<Switches> = DEFAULT_SWITCHES): string => renderSwitchBlocks(FANOUT_LOOP_REVIEWER_TEMPLATE, switches);
