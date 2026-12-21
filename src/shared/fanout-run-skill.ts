/**
 * The bundled `orchestra-fanout-run` skill (#811 follow-up): how an agent launches the Boucle (`orchestra fanout run`) on a spec's
 * tickets for the human, in a no-agent workspace — so nobody types it in a terminal. Installed by `genericSkillsFor`
 * (src/main/workspaces.ts) for every worktree except a member of a run the loop leads (a member never launches a vague).
 * Self-contained on purpose: flags and exit codes stay in `orchestra fanout loop-help` (the CLI is their source of truth).
 */

export const FANOUT_RUN_SKILL_NAME = 'orchestra-fanout-run';

export const FANOUT_RUN_SKILL = `---
name: orchestra-fanout-run
description: Launch a vague — \`orchestra fanout run\` on a spec's tickets (a spec issue, or a list of ticket ids), in a workspace with no agent, so the human never opens a terminal. Use when the user asks to launch, start or run a vague, a fanout run, or the tickets of a spec.
---

# Launch a vague — \`orchestra fanout run\`

You **prepare** and **launch**. The loop then leads the vague alone (plan, implementers, reviews, CI, merges) until its closing report. Its flags and exit codes: \`orchestra fanout loop-help\`.

## 1. Tickets

From a spec issue: its open sub-issues (GitHub: \`gh api repos/<owner>/<repo>/issues/<n>/sub_issues\`). Write a GitHub issue as its bare number (\`813\`): an id starts with a letter or a digit, so \`#813\` is refused (\`[plan-bad-ticket-id]\`).

Done when: every ticket id is listed, the spec itself is not among them, and no ticket is closed.

## 2. Preconditions

- Every file the spec and its tickets cite (research note, ADR, glossary section) is on the target branch: \`git ls-tree origin/<target> -- <path>\`. The implementers branch from the target; a file only on your branch is invisible to them.
- \`orchestra fanout plan --tickets <ids> --print\` exits 0. It renders the plan agent's brief and spawns nothing.

Done when: both hold — or you stopped and told the user which one failed and what is missing.

## 3. Launch

\`\`\`sh
orchestra workspace spawn --no-agent --name boucle-<object> --repo <repo path> --base <target> --run-command "orchestra fanout run --tickets <ids> --criteria-tests"
\`\`\`

- Nothing to set up first: the loop creates the run's state itself, with its own switches and the workspace's GitHub repository (its \`origin\`). \`--repo <owner/name>\` only to target another repository; with none resolvable the run is refused before anything is spawned (\`[run-repo]\`).
- \`<ids>\`: comma-separated, no spaces (\`813,814,815\`).
- \`<object>\`: the spec in human words plus its number (\`boucle-slack-bot-812\`). Always \`boucle-\`, never \`ops-\`: a Boucle is not an agent, and an OPS is (the spawn refuses \`ops-\` with \`--no-agent\`).
- \`--criteria-tests\` when the tickets carry \`- [ ]\` acceptance criteria (each criterion gets an executable test its reviewer runs); drop it otherwise.
- A launch that must WAIT (a date, a ticket to close first) uses \`--not-before "<date>"\` (\`"2026-12-21 09:07"\`, this computer's time) and/or \`--after-closed <issue>[,<issue>]\` in the same \`--run-command\`: the Boucle exists from the start, waits (sidebar row « différée — … »), journals each check, and starts the vague when every condition holds; a restart resumes the same wait. **Never** a shell wait loop (\`while …; sleep\`) around \`orchestra fanout run\`: the app cannot see it wait.
- Other flags only when the user asked for them.

The no-agent workspace is the run's coordinator: the host refuses \`fanout run\` from any other caller (\`[run-caller]\`).

Done when: spawn printed the new workspace — its id is the run id.

## 4. Report

Two lines to the user: the workspace name and run id; how to follow it (its sidebar row, \`orchestra fanout audit <run>\`). Then end your turn: the loop alone reads the run's mail, so you do not wait on it and do not message its members. When the Boucle stops, the host tells you (§ 5).

## 5. The Avis de fin de boucle

When the Boucle stops for good — everything merged, tickets parked, refused (before or after it started), crashed, or stopped by the human — the host sends you ONE \`status\` mail from the Boucle, and wakes you for it like any mail: three lines (how it ended · the tickets merged and parked · \`orchestra fanout audit <run>\`). A pause is no end: no mail. A Boucle whose loop was killed still sends it, up to 20 minutes late (the host's reaper notices).

On receipt: read \`orchestra fanout audit <run>\`, give the human a short report (what merged, what parked and why, what is theirs to decide), then stop. You relaunch nothing, touch no parked ticket and message no member unless the human asks.

Done when: the human has the report and you have ended your turn.
`;
