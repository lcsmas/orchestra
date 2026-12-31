<!-- GENERATED from src/shared/glossary.ts by `node scripts/check-glossary.mjs --write`. Do not edit. -->
# Orchestra — glossary

One word per concept, the same in the code, the CLI and the docs (ADR 0020). The French line is
what the human says, and the word the app shows when it speaks French; never an identifier. This file is a glossary, never a spec.

## Language

### Runs

**Run**:
The unit the bus groups agents by: one coordinator and its members. Every agent belongs to
exactly one run and coordinates at most one. Roles follow position in the tree, never a
flag (settled 2026-11-11).
_Code_: `src/shared/run-position.ts#runIdOf`

**Mission**:
The run of a top-level agent, born with it. Its members are workers, OPS, or both; it may
have none.
_Avoid_: parent run, outer run, standalone workspace (every agent has a run)

**Wave**:
The run of an OPS: the agents it spawned. A multi-ticket batch (workers plus a verifier)
is always a wave, never run directly by a LEAD.
_Avoid_: run, sprint, batch
_French_: Vague

**LEAD**:
A top-level agent: it answers to the human and coordinates its mission.
_Avoid_: coordinator (ambiguous: an OPS also coordinates), orchestrator (never a role, see
**Scratch session**)
_Code_: `src/shared/run-position.ts#roleOf`

**OPS**:
An agent that has a parent and has spawned agents of its own: member of its parent's run,
coordinator of its wave.
_Avoid_: ops-agent, wave lead, supervisor, promoted workspace
_Code_: `src/shared/run-position.ts#roleOf`

**Worker**:
An agent with a parent and no agents of its own, doing one task in its own worktree
(implementer, verifier, reviewer, explorer).
_Avoid_: child, sub-agent, impl
_Code_: `src/shared/run-position.ts#roleOf`

### Bus

**Bus**:
The single SQLite database holding every fleet message in total order; the source of truth
for what was said and delivered.
_Avoid_: queue, inbox, channel, ledger (see below)
_Code_: `src/main/bus.ts#send`

**Batch**:
The set of unread messages handed to one reader in one check; at most one batch per reader
awaits its ack.
_Avoid_: delivery, page, chunk
_French_: Lot
_Code_: `src/main/bus.ts#BusBatch`

**Check**:
A reader pulling its pending batch from the bus. CLI verb: `check`.
_Avoid_: poll, fetch, check-in
_French_: Relève
_Code_: `src/main/bus.ts#check`

**Ack**:
The reader's confirmation that a batch was read; only the reader can give it. CLI verb:
`ack`.
_Avoid_: receipt, delivered, confirmation
_French_: Accusé
_Code_: `src/main/bus.ts#ack`

**Wake**:
The host-triggered session turn that orders a reader to do a check; it carries no content.
_Avoid_: push, bell, notification, ping
_French_: Réveil
_Code_: `src/shared/bus-wake.ts#decideWake`

**Nudge**:
The host-triggered session turn that tells a member why it must resume: its leftovers have
ended, or its wave is asleep. Unlike a wake it carries its reason; unlike a task notice it
comes from the host, not the CLI. Settled with the user 2026-11-11.
_Avoid_: wake-up, reminder, ping, escalation (that goes to a coordinator about someone
else)
_French_: Relance
_Code_: `src/shared/nudge.ts#buildNudge`

**Asleep wave**:
A wave that still has unfinished tasks while nothing can wake anyone in it: no member is
active, none waits for an answer, and no process of theirs is alive. Never a legitimate
wait. Settled with the user 2026-11-11.
_Avoid_: stalled, stuck, idle (a member waiting on another is idle and fine)
_French_: Vague endormie
_Code_: `src/main/asleep-wave.ts#asleepWaves`

**Ruling**:
A decision by the human that binds the fleet, recorded on the bus by the LEAD as the
resolution of a decision gate. CLI verb: `gate`.
_Avoid_: answer, feedback, verdict
_Code_: `src/main/bus.ts#resolveGate`

**Ask**:
A question one agent parks on the bus for another and waits on without a running process;
answered by a message, never by a timeout. CLI verb: `ask`.
_Avoid_: blocking call, prompt, request

**Session key**:
The secret a session gets in its env at each fresh start (`ORCHESTRA_SESSION_KEY`); with
its workspace id it lets the CLI ask the host, on every bus call, which run it is in now —
so a change of position in the tree shows at the next call. Only the live session's key is
answered; the host keeps its hash.
_Avoid_: token (a capability token is a different thing, #129), password
_Code_: `src/main/session-identity-host.ts#sessionKeys`

**Digest**:
An OPS's synthesis of a wave's state for the LEAD (and the human).
_Avoid_: report, status update, recap

**Ledger**:
The human-readable projection of a mission or wave built from the bus; not a source of
truth.
_Avoid_: issue, ticket (the GitHub-issue form is one rendering of it)

### Machines

**Machine**:
A computer that runs its own Orchestra host and its own workspaces. A workspace belongs to
one machine, and a run with all its members lives on one machine (settled with the user
2026-12-31, ADR 0021).
_Avoid_: node, server, VPS, sandbox
_French_: Machine
_Code_: `src/shared/machines.ts#Machine`

**Host**:
The one windowless process of a machine that runs its fleet. One machine, one host.
_Avoid_: host for the computer (that is a Machine)
_French_: Hôte
_Code_: `src/shared/host-role.ts#decideHostRole`

**Local machine**:
The machine where the app window is open.
_Avoid_: the laptop, this computer (in identifiers)

**Remote machine**:
Any other machine the app is attached to, over SSH.
_Avoid_: sandbox, VPS, node
_Code_: `src/main/machine-link.ts#createMachineLink`

### Pause

**Pause**:
A run and all its descendant runs frozen by the host: no wake, no new turn, no liveness
escalation, until a resume. Has two modes that end in the same state. A Pause covers one
machine: its fleet is paused by pausing each of its root runs; pausing every machine is a
separate control (settled with the user 2026-12-31).
_Avoid_: hold (today: liveness-only silence, now one effect of a Pause), stop, freeze
_Code_: `src/main/bus-pause.ts#activePauseFor`

**Human Pause**:
A Pause, resume or pause release, done from the app's own controls (⏸ / ▶ / Libérer): the
actor is the human, recorded « humain » in `paused_by` / `released_by`, the resume brief
and `orchestra run status` — above every coordinator, so the coordinator rule does not
apply (a CLI caller never gets that exemption). A worker row has no such control: its ⏸
explains and links to its coordinator.
_Avoid_: manual pause as the human's `--as <coordinator>` (the old stand-in)
_French_: Pause humaine

**Soft pause**:
A Pause where each member finishes its running command, saves its own work, then stops;
turns into a hard pause when it overruns its deadline.
_Avoid_: graceful stop
_French_: Pause douce

**Pause ack**:
In a soft pause, a member's confirmation that its running command is finished and its work
committed and pushed (`orchestra run confirm pause`); the host confirms for a member with
no turn running, and the trap for a straggler it took. Counted "N/M en pause" — the soft
pause ends (escalates) when all N confirmed or at the deadline.
_Avoid_: ack (a bus `ack` closes a mail batch, a different thing)
_French_: Accusé de pause

**Hard pause**:
A Pause the host imposes at once: it snapshots every worktree to a pause ref, records what
was running, interrupts the turn, kills the tool process trees and stops (never removes)
the containers attributed to its members — never the session itself, which stays
resumable. The resume restarts exactly the containers it stopped.
_Avoid_: kill, sigkill, abort
_French_: Pause dure

**Pause record**:
What the host recorded for each member when the Pause took effect: what it was doing, its
snapshot ref, whether its tree was dirty, which commands it killed, which containers it
stopped.
_Avoid_: pause report, state dump
_French_: Bilan de pause
_Code_: `src/main/bus-pause-records.ts#PauseRecordRow`

**Auto Pause**:
A hard pause the host imposes on its own, for one of two motives: a member stops on its
account's usage limit (`runs.pause_auto` = who and which account), lifted by an automatic
resume once the accounts those members are pinned to have quota again — at the reset, on a
fresh usage reading, after an account switch or a re-login; or the host's available memory
falls below the critical threshold, lifted once it is back above the Admission threshold.
A manual Pause is never lifted this way.
_Avoid_: auto-resume (that is the per-session usage-limit message, #74)
_French_: Pause automatique

**Resume**:
Lifting a Pause top-down: the host releases coordinators first, each OPS re-dispatches its
members with a resume brief; nobody restarts on their own.
_Avoid_: unpause, restart, relaunch
_French_: Reprise
_Code_: `src/main/bus-pause.ts#beginResume`

**Resume brief**:
The message an OPS sends one member at a resume, built from the member's pause record.
Killed commands are listed, never re-run automatically.
_Avoid_: resume message (that is the generic usage-limit auto-resume text)
_French_: Consigne de reprise
_Code_: `src/shared/pause-lifecycle.ts#ResumeBrief`

**Pause release**:
During a resume, the act that lets one member start again: the host releases the
coordinators; a coordinator releases its workers with `orchestra run release`, which also
sends each its resume brief. A member not yet released stays blocked.
_Avoid_: unblock, wake (a release opens the gate; it does not start anything)
_French_: Libération
_Code_: `src/main/pause-resume.ts#releaseMembers`

**Resume ack**:
A member's confirmation (`orchestra run confirm reprise`) that it read its resume brief
and is back on its feet. Tracking only — it gates nothing; `orchestra bus status` shows
"N/M repris".
_French_: Reprise accusé
_Code_: `src/main/pause-resume.ts#confirmResume`

### Memory

**Hibernation**:
The host stops one idle member's process to free memory; its conversation is kept and it
comes back on its next input or wake. Targets one member, is triggered by idleness, and
blocks nothing — unlike a Pause.
_Avoid_: pause, sleep, stop
_French_: Veille

**Worker release**:
The launcher's statement that its spawned worker is done: the host archives the worker
once it is between turns. A later `dispatch` cancels it, or brings the archived worker
back. Unlike a hibernation, the member does not come back by itself on a wake; unlike an
archive, it never interrupts a turn.
_Avoid_: release alone (see **Pause release**), kill, delete
_French_: Congé
_Code_: `src/main/worker-release.ts#giveWorkerRelease`

**Admission**:
The host's decision to let a fleet member's process start (spawn, wake from hibernation,
restart). Held while available memory is below the Admission threshold; held starts wait
and go out coordinators first, one at a time, once memory is back. Applies to every fleet
member whatever its run's switches; a human action (typing into a pane, a click) is never
held, and a turn of an already-running member is not a start.
_Avoid_: queue, throttle, quota

**Attributed container**:
A container the host itself stamped, at creation, with the workspace and run that created
it — the stamp on the container is the truth of who owns it.
_Avoid_: tagged container, managed container
_French_: Conteneur attribué
_Code_: `src/shared/container-accounting.ts#AttributedContainer`

**Memory cap**:
The most memory one fleet member's TOOLS may use, enforced by the kernel — the Bash
commands its session runs and everything the CLI starts through its shell prefix (MCP
servers and hooks included), with all they spawn, tests and scripts too. Since Q9 (LEAD
D-Q12) the session itself — the keeper and the CLI process — sits outside the limited
cgroup, under a looser backstop on the whole member scope (hard level + room). Above the
soft level the member and its coordinator are warned; above the hard level the kernel
kills one of those processes, not the session (below the backstop). When keeper + CLI
alone outgrow the room the backstop leaves, the kernel can take the session: that
**backstop kill** is reported on its own (not as a tool kill) and `orchestra bus status`
shows how close the keeper and the CLI are to that room. A human's own sessions have no
memory cap. Containers are outside it: they wait for Admission instead.
_Avoid_: quota, limit, budget (the session budget suite is a different thing)
_French_: Plafond mémoire
_Code_: `src/shared/memory-scope.ts#decideMemoryCap`

**Leftover**:
A process a member launched that outlived its session or left its process tree (a detached
rig browser, a background server, a double-forked daemon). It still belongs to that
member: counted in its memory, stopped by a hard pause (listed in the pause record),
stopped when the member is stopped or deleted. A container is not a leftover.
_Avoid_: orphan (the reaper's term), zombie, leak
_French_: Reliquat
_Code_: `src/shared/pause-leftovers.ts#judgeLeftover`

### Quality

**Nomination**:
A worker's claim that a named branch ref is ready to be gated for merge.
_Avoid_: submission, done report, PR
_Code_: `src/shared/fanout-nominate.ts#Nomination`

**Candidate**:
The frozen ref a nomination names; every stage judges exactly this ref.
_Avoid_: branch, tip (both move)

**Stage**:
One quality check a candidate passes through: pre-review, verifier gate, adversarial
review, or post-merge use.
_Avoid_: gate (only the verifier's stage), check

**Escaped defect**:
A defect found after its candidate merged, attributed to the ticket or merge that
introduced it.
_Avoid_: regression, bug (too broad)

### Fanout loop

**Fanout loop**:
The process `orchestra fanout run` that leads a wave ticket by ticket, in code, with no
model reading its own history. It keeps nothing in memory between two steps: the run's
state file is the truth, so killing and relaunching it loses nothing. Settled with the
user 2026-11-20.
_Avoid_: coordinator, orchestrator
_French_: Boucle

**No-agent workspace**:
A workspace where the host runs a shell command instead of a Claude session, detached from
the window and started again by the host after a restart. When its command is a fanout
loop, its id is the run id and its name starts with `boucle-`. Settled with the user
2026-12-18.
_Avoid_: ops (an OPS is an agent), job, daemon
_French_: Workspace sans agent
_Code_: `src/main/noagent-runner.ts#createNoAgentRunner`

**Deferred fanout loop**:
A fanout loop started with conditions (a date, tickets closed) that waits until they hold
before it starts its wave: until then there is no run, no plan and no agent. Its row shows
the phase `différée` and what it waits for. Settled with the user 2026-12-18.
_Avoid_: deferred wave (the wave does not exist yet), job, timer, cron
_French_: Boucle différée
_Code_: `src/shared/fanout-loop-deferred.ts#readDeferred`

**Fanout loop end notice**:
The mail the agent that launched a fanout loop receives when it stops for good: everything
merged, tickets parked, refused before starting, crashed, or stopped by the human. It says
how the fanout loop ended and which tickets merged or parked. A pause is not an end and
sends none; a fanout loop the human launched has no agent to tell. Settled with the user
2026-12-21.
_Avoid_: nudge, worker_done
_French_: Avis de fin de boucle
_Code_: `src/shared/fanout-loop-end-notice.ts#endNoticeFile`

**Exception**:
A point where the fanout loop cannot go on by rule, so it calls the handler. Never ends in
a question to a human.
_Avoid_: error, escalation (that goes to a coordinator about someone else)

**Handler**:
Not built yet (#530). The single-use worker with a fresh, small context that the fanout
loop spawns for one Exception; it answers with a decision the fanout loop validates and
applies.
_Avoid_: arbiter, coordinator, orchestrator
_French_: Gestionnaire

**Parked**:
A ticket the run leaves aside with a reason. Final for that run and never a wait (a
permission request held for the human is **waiting**, not parked): the run ends without
it, and its dependents are parked too. Not `dropped` (abandoned for good). A later run can
take it back after a human `override`.
_Avoid_: blocked (that is the state of a dependent of a parked ticket), waiting, dropped
_French_: Parqué
_Code_: `src/shared/fanout-report.ts#isParked`

**Fix round**:
One cycle of review then fix on the same ticket.
_Avoid_: iteration, retry
_French_: Round de correction

**Default to review**:
A reversible decision the handler applied in place of a human, written with its reason and
how to undo it, and listed in the run's closing report.
_Avoid_: assumption, guess
_French_: Défaut à relire

### Workspaces

**Agent view**:
The pane that shows a workspace's agent session (messages, tool cards, diffs, permission
prompts) rendered from the Claude Agent SDK. The only way to see or drive an agent, and
the only view of a workspace.
_Avoid_: structured view, Raw, Terminal (classic), TUI, PTY agent
_Code_: `src/renderer/components/AgentView.tsx#AgentView`

**Terminal**:
An embedded shell that is not an agent: only the account login. It never shows an agent
session.
_Avoid_: Raw, PTY (an implementation detail)

**Scratch session**:
A top-level workspace born without a repo. It may be started with the brief to delegate
its work to agents it spawns; that is an option of the session, not a kind of agent.
Settled with the user 2026-12-26.
_Avoid_: orchestrator
_Code_: `src/main/workspaces.ts#createScratchWorkspace`

**Spawned agent**:
A workspace created by an agent through `orchestra workspace spawn`. A workspace created
by a human click is not a spawned agent, even when the click goes through the same spawn
path (e.g. spawning from a pinned Linear ticket), nor one the human launches from the
mobile access.
_Avoid_: child (only meaningful under a coordinator), worker (a fleet role)

**Workspace name**:
The name a human reads to recognise a workspace: a few words in the human's own language,
written once and never changed when the work drifts. It is not the branch, which can move
without it. A spawned agent's name is given by the agent that spawned it, never by itself;
any other workspace names itself. Only the human changes it afterwards, directly or by
asking the agent, and that choice is final. A spawned agent's **role** and ticket are read
beside its name, not in it. Settled with the user 2026-12-23.
_Avoid_: branch name (a separate thing), label, title
_French_: Nom d'espace
_Code_: `src/renderer/components/SpaceName.tsx#SpaceName`

**Role**:
What a spawned agent is there to do, given by its spawner and fixed for its life. The
human reads it as a verb: `ops` pilote, `impl` code, `review` relit, `verif` vérifie,
`accept` teste (writes the acceptance tests), `explo` explore (research, spike), `scribe`
note (mechanical steps: ledger writes, polling). The agent that cuts a wave into tickets
is an `explo` read as « planifie ». A fanout loop is read as « boucle » in the same place,
though it is not an agent and has no role.
_Avoid_: kind, type
_French_: Rôle

**Role family**:
The question a role answers for the human: organise (planifie, pilote, boucle), code,
contrôle (relit, vérifie, teste), explore. `scribe` belongs to none. Settled with the user
2026-12-23.
_Avoid_: category, group, stage (a quality check)
_French_: Famille de rôles

**Default model**:
The model a new workspace is pinned to when nobody names one. There are two: the
*workspace default model* (human-created workspaces) and the *spawned-agent default
model*. It is copied onto the workspace at creation, so changing it never moves an
existing workspace. An explicit pick always wins.
_Avoid_: account default (that is Claude Code's own fallback, one of the choices)
_Code_: `src/shared/model-defaults.ts#ModelDefaults`

**Default effort**:
The reasoning effort a new workspace is pinned to (`Workspace.sdkEffort`) when nobody
names one — same two kinds as the default model (human-created / spawned agent), same
freeze-at-creation rule. *Model default* pins nothing (the model's own effort). Unlike the
model, a workspace with no pinned effort never follows the setting later.
_Code_: `src/shared/effort-defaults.ts#EffortDefaults`

### Agent view

**In-flight message**:
A message sent to an agent during its turn that the agent reads in that same turn, once
its running tools have finished; nothing is interrupted.
_Avoid_: interruption, steering, urgent message
_French_: Message en vol

**Background task**:
Work an agent starts and does not wait for — a sub-agent, a backgrounded shell command, or
a Monitor. It outlives the turn that started it.
_Avoid_: job, background process
_French_: Tâche de fond

**Task notice**:
The message the Claude Code CLI injects into a session when a background task finishes,
fails, is found orphaned after a restart, or (Monitor) emits an event. It starts a turn by
itself. Not a wake: a wake comes from the fleet bus and carries no content; a task notice
comes from the CLI and reports on one task.
_Avoid_: notification (blurs it with a wake), alert
_French_: Avis de tâche

**HTML block**:
A part of a reply that the model writes as HTML and that the conversation shows rendered,
isolated from the app, at the place where it was written. The reply around it stays prose;
an HTML code sample shown as source is not an HTML block. Settled with the user
2026-11-10.
_Avoid_: artifact (a document apart from the conversation), widget, canvas
_French_: Bloc HTML

### Browser

**Browser profile**:
A named, persistent browser identity (cookies, storage, sign-ins) shared by the browser
panels that carry it. It survives app restarts and workspace deletion.
_Avoid_: profile alone (collides with account), session
_French_: Profil navigateur
_Code_: `src/shared/types.ts#BrowserProfile`

**Main browser profile**:
The one browser profile every workspace carries unless the human puts it in ephemeral
browsing, agents spawned by agents included. It follows the sign-ins of the human's own
Chrome.
_Avoid_: default profile, shared profile
_French_: Profil principal
_Code_: `src/shared/browser-profile.ts#adoptMainProfile`

**Chrome sync**:
The continuous one-way copy of the sign-ins of the human's own Chrome into the main
browser profile. Nothing ever goes back to Chrome.
_Avoid_: import (that is a one-off), session sharing
_French_: Synchro Chrome

**Excluded site**:
A site the human keeps out of the Chrome sync; the main browser profile holds its own
sign-in there.
_Avoid_: blocked site, blacklist
_French_: Site exclu

**Assisted sign-in**:
Orchestra signing a page in from 1Password when an agent asks: the human approves, the
page is filled, and the agent is never handed the secret.
_Avoid_: autofill, sign-in alone (that is an account's session)
_French_: Connexion assistée
_Code_: `src/main/signin-host.ts#signIn`

**Ephemeral browsing**:
The state of a workspace's browser panel the human took off the main browser profile:
scratch storage of its own, gone when the app quits or the workspace is deleted.
_Avoid_: incognito, private mode
_French_: Navigation éphémère
_Code_: `src/shared/browser-profile.ts#EPHEMERAL_CHOICE`

### Mobile access

**Mobile access**:
The opt-in surface that lets the human's phone list the workspaces, read their
conversations and send them a message, from outside the app's window. Off by default;
reaches only the human (tailnet identity + token).
_Avoid_: remote (that is the Docker sandbox), mobile app, API
_French_: Accès mobile

**Waiting**:
A workspace whose agent cannot go on without the human — a question, a validation or an
action only the human can do — however it asks: a formal question, a permission request,
or plain words at the end of its turn. An optional offer after finished work is not one.
Reading it does not end it: the human's answer, the agent going on without needing it, or
« rien à faire » does. Distinct from **unread**.
_Avoid_: idle, finished, blocked (a held run is something else)
_French_: T'attend
_Code_: `src/shared/human-waits.ts#HumanWait`

**Unread**:
A workspace whose turn finished while the human was not looking — the bell. Looking at the
conversation clears it, and never ends a **waiting**.
_Avoid_: waiting (the agent needs the human), new
_French_: Non lu
_Code_: `src/main/activity.ts#markAutoUnread`

### Accounts

**Account**:
A named place Orchestra can run agents under: its own configuration, history and sign-in,
independent of the other accounts. The claude.ai identity signed in to it is not fixed:
signing in again with another identity keeps the account and changes who it bills. A
workspace runs under the account of its repo, or for a scratch session under the one the
human flagged as default for them; it is pinned at creation. Settled with the user
2026-09-30 (map #243, spec #358).
_Avoid_: profile (collides with the isolated browser profile used during sign-in), login
(that is the act, not the thing)
_French_: Compte
_Code_: `src/shared/accounts.ts#Account`

**Sign-in**:
An account's signed-in session with claude.ai. It has an end date fixed when the human
signs in (refreshing never extends it); when it ends or is revoked, the human must sign in
again. The only auth state the UI ever shows.
_Avoid_: token (internal, renewed silently; its expiry is never a problem to show), login
_French_: Connexion

**Configuration source**:
The `~/.claude` directory as the place every account inherits skills, MCP servers and
settings from. It is not an account: no agent runs under it, and any sign-in it holds is
ignored.
_Avoid_: default account, default login, global account

### Claude Code

**Claude Code**:
The Anthropic program every agent session runs on. Orchestra does not ship it: it uses the
one installed on the machine, the same for every account. Settled with the user
2026-11-10.
_Avoid_: CLI on its own (that is the `orchestra` CLI), the claude binary

**Available update**:
A version of Claude Code is published that is newer than the one installed on the machine:
a step is left for the human (install it). Never said of Orchestra itself — a replaced
Orchestra is a new version *installed*, where the only step left is to relaunch.
_Avoid_: new version (ambiguous between the two), outdated session (a session still
running an older Claude Code than the installed one is a different thing)
_French_: Mise à jour disponible

### Slack

**Slack bot**:
One person's Slack app, tied to that person's Orchestra on their own computer. It acts
only for its owner: a mention by anyone else runs nothing. Settled with the user
2026-12-09 (#811).
_Avoid_: connector (Orca's word for its cloud service), integration, Slack app on its own
(the Slack-side object, not the Orchestra concept)
_French_: Bot Slack

**Slack request**:
A mention of the Slack bot in a channel or thread, or a direct message to it, written by
its owner. It starts or continues the work of one linked thread. A message by anyone else
in that thread is information, never a request.
_Avoid_: task, command, prompt (the prompt is what the agent receives from it)
_French_: Demande Slack
_Code_: `src/main/slack-linked-thread.ts#PendingSlackRequest`

**Linked thread**:
A Slack thread, in a channel or in the direct messages with the bot, linked to exactly one
workspace: the first Slack request creates the workspace, every later one in the same
thread continues it. A direct message written outside a thread opens a new one (settled
with the user 2026-12-23). The workspace is an ordinary top-level one with its mission.
_Avoid_: session (a workspace outlives its sessions), Slack workspace (that is Slack's own
word for a team)
_French_: Fil lié
_Code_: `src/main/slack-linked-thread.ts#LinkedThread`

**Slack listening**:
An existing workspace waiting for messages in one Slack thread or channel; each one wakes
it. It awaits named people or bots, whose direct messages to the owner then count too, or
everyone in one thread, bots included. A Slack request in a channel opens the second kind
on its linked thread; it also hears what the people of that thread write in the channel
itself, for 48 h after the thread's last message. The owner's own messages never wake it.
What anyone else writes is information for the mission the owner gave, never an order. It
outlives the first answer. Settled with the user 2026-12-23, everyone in a thread
2026-12-30.
_Avoid_: linked thread (the thread itself, where the owner gives the orders; the listening
brings what the others write there), monitor, watcher
_French_: Écoute Slack
_Code_: `src/shared/slack-listening.ts#SlackListening`

### Feature report

**Feature**:
Something Orchestra does that its owner can name and could remove as one block. The calls,
commands and buttons that make it up are its *parts*.
_Avoid_: part used for the whole, module (a code unit, not what the owner removes)

**Use**:
One deliberate act that calls on a feature: a gesture by the human or a command by an
agent. Reading counts when asked for; a refresh the app does alone never does.
_Avoid_: usage (that word is the Claude quota: `orchestra app usage`, `orchestra account
usage`)
_French_: Emploi
_Code_: `src/main/feature-store.ts#recordUse`

**Mechanism**:
A feature the host triggers by itself. It has firings and effects, no uses.
_Avoid_: automation, background feature
_French_: Mécanisme
_Code_: `src/main/feature-watch.ts#armMechanism`

**Safety net**:
A mechanism for a rare bad case. Never firing says nothing against it.
_French_: Filet de sécurité
