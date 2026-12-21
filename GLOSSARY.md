# Orchestra — fleet coordination

Vocabulary for coordinating parallel Claude agents (a LEAD, an OPS per wave,
workers) over the fleet bus. Terms settled with the user on issue #108
(2026-09-07); this file is a glossary, never a spec.

## Language

### Runs

**Run**:
The unit the bus groups agents by: one coordinator and its members. Every agent
belongs to exactly one run and coordinates at most one. Roles follow position
in the tree, never a flag (settled 2026-11-11).

**Mission**:
The run of a top-level agent, born with it. Its members are workers, OPS, or
both; it may have none.
_Avoid_: parent run, outer run, standalone workspace (every agent has a run)

**Vague** (wave):
The run of an OPS: the agents it spawned. A multi-ticket batch (workers plus a
verifier) is always a vague, never run directly by a LEAD.
_Avoid_: run, sprint, batch

**LEAD**:
A top-level agent: it answers to the human and coordinates its mission.
_Avoid_: coordinator, orchestrator (both ambiguous: an OPS also coordinates)

**OPS**:
An agent that has a parent and has spawned agents of its own: member of its
parent's run, coordinator of its vague.
_Avoid_: ops-agent, wave lead, supervisor, promoted workspace

**Worker**:
An agent with a parent and no agents of its own, doing one task in its own
worktree (implementer, verifier, reviewer, explorer).
_Avoid_: child, sub-agent, impl

### Bus

**Bus**:
The single SQLite database holding every fleet message in total order; the
source of truth for what was said and delivered.
_Avoid_: queue, inbox, channel, ledger (see below)

**Lot** (batch):
The set of unread messages handed to one reader in one relève; at most one
lot per reader awaits its accusé.
_Avoid_: delivery, page, chunk

**Relève** (check):
A reader pulling its pending lot from the bus. CLI verb: `check`.
_Avoid_: poll, fetch, check-in

**Accusé** (ack):
The reader's confirmation that a lot was read; only the reader can give it. CLI verb: `ack`.
_Avoid_: receipt, delivered, confirmation

**Réveil** (wake):
The host-triggered session turn that orders a reader to do a relève; it
carries no content.
_Avoid_: push, bell, notification, ping

**Relance** (nudge):
The host-triggered session turn that tells a member why it must resume: its
reliquats have ended, or its vague is asleep. Unlike a réveil it carries its
reason; unlike an avis de tâche it comes from the host, not the CLI.
Settled with the user 2026-11-11.
_Avoid_: wake-up, reminder, ping, escalation (that goes to a coordinator about someone else)

**Vague endormie** (asleep wave):
A vague that still has unfinished tasks while nothing can wake anyone in it:
no member is active, none waits for an answer, and no process of theirs is
alive. Never a legitimate wait. Settled with the user 2026-11-11.
_Avoid_: stalled, stuck, idle (a member waiting on another is idle and fine)

**Ruling**:
A decision by the human that binds the fleet, recorded on the bus by the LEAD as the resolution of a decision gate. CLI verb: `gate`.
_Avoid_: answer, feedback, verdict

**Ask**:
A question one agent parks on the bus for another and waits on without a running process; answered by a message, never by a timeout. CLI verb: `ask`.
_Avoid_: blocking call, prompt, request

**Session key**:
The secret a session gets in its env at each fresh start (`ORCHESTRA_SESSION_KEY`); with its workspace id it lets the CLI ask the host,
on every bus call, which run it is in now — so a promotion shows at the next call. Only the live session's key is answered; the host keeps its hash.
_Avoid_: token (a capability token is a different thing, #129), password

**Digest**:
An OPS's synthesis of a vague's state for the LEAD (and the human).
_Avoid_: report, status update, recap

**Ledger**:
The human-readable projection of a mission or vague built from the bus;
not a source of truth.
_Avoid_: issue, ticket (the GitHub-issue form is one rendering of it)

### Pause

**Pause**:
A run and all its descendant runs frozen by the host: no réveil, no new turn,
no liveness escalation, until a Reprise. Has two modes that end in the same
state. The whole fleet is paused by pausing each root run.
_Avoid_: hold (today: liveness-only silence, now one effect of a Pause), stop, freeze

**Pause humaine** (human Pause):
A Pause, Reprise or Libération done from the app's own controls (⏸ / ▶ / Libérer):
the actor is the human, recorded « humain » in `paused_by` / `released_by`, the
Consigne and `orchestra run status` — above every coordinator, so the
coordinator rule does not apply (a CLI caller never gets that exemption). A
worker row has no such control: its ⏸ explains and links to its orchestrator.
_Avoid_: manual pause as the human's `--as <coordinator>` (the old stand-in)

**Pause douce** (soft pause):
A Pause where each member finishes its running command, saves its own work,
then stops; turns into a Pause dure when it overruns its deadline.
_Avoid_: graceful stop

**Accusé de pause** (pause accusé):
In a Pause douce, a member's confirmation that its running command is finished
and its work committed and pushed (`orchestra run confirm pause`); the host
confirms for a member with no turn running, and the trap for a straggler it took.
Counted "N/M en pause" — the Pause douce ends (escalates) when all N confirmed or at the deadline.
_Avoid_: ack (a bus `ack` closes a mail lot, a different thing)

**Pause dure** (hard pause):
A Pause the host imposes at once: it snapshots every worktree to a pause ref,
records what was running, interrupts the turn, kills the tool process
trees and stops (never removes) the containers attributed to its members —
never the session itself, which stays resumable. The Reprise restarts exactly
the containers it stopped.
_Avoid_: kill, sigkill, abort

**Bilan de pause** (pause record):
What the host recorded for each member when the Pause took effect: what it
was doing, its snapshot ref, whether its tree was dirty, which commands it
killed, which containers it stopped.
_Avoid_: pause report, state dump

**Pause automatique** (auto Pause):
A Pause dure the host imposes on its own, for one of two motives: a structured
member stops on its account's usage limit (`runs.pause_auto` = who and which
account), lifted by an automatic Reprise once the accounts those members are
pinned to have quota again — at the reset, on a fresh usage reading, after an
account switch or a re-login; or the host's available memory falls below the
critical threshold, lifted once it is back above the Admission threshold.
A manual Pause is never lifted this way.
_Avoid_: auto-resume (that is the per-session usage-limit nudge, #74)

**Reprise** (resume):
Lifting a Pause top-down: the host releases coordinators first, each OPS
re-dispatches its members with a Consigne de reprise; nobody restarts on their own.
_Avoid_: unpause, restart, relaunch

**Consigne de reprise** (resume brief):
The message an OPS sends one member at a Reprise, built from the member's
Bilan de pause. Killed commands are listed, never re-run automatically.
_Avoid_: resume nudge (that is the generic usage-limit auto-resume text)

**Libération** (release):
During a Reprise, the act that lets one member start again: the host releases
the coordinators; a coordinator releases its workers with `orchestra run release`,
which also sends each its Consigne de reprise. A member not yet released stays blocked.
_Avoid_: unblock, wake (a release opens the gate; it does not start anything)

**Reprise accusé** (resume acknowledgement):
A member's confirmation (`orchestra run confirm reprise`) that it read its Consigne
and is back on its feet. Tracking only — it gates nothing; `bus-status` shows "N/M repris".

### Memory

**Veille** (hibernation):
The host stops one idle member's process to free memory; its conversation is
kept and it comes back on its next input or réveil. Targets one member, is
triggered by idleness, and blocks nothing — unlike a Pause.
_Avoid_: pause, sleep, stop

**Admission**:
The host's decision to let a fleet member's process start (spawn, réveil from
Veille, restart). Held while available memory is below the Admission threshold;
held starts wait and go out coordinators first, one at a time, once memory is
back. Applies to every fleet member whatever its run's switches; a human action
(typing into a pane, a click) is never held, and a turn of an already-running
member is not a start.
_Avoid_: queue, throttle, quota

**Conteneur attribué** (attributed container):
A container the host itself stamped, at creation, with the workspace and run
that created it — the stamp on the container is the truth of who owns it.
_Avoid_: tagged container, managed container

**Plafond mémoire** (memory cap):
The most memory one fleet member's TOOLS may use, enforced by the kernel — the Bash
commands its session runs and everything the CLI starts through its shell prefix (MCP
servers and hooks included), with all they spawn, tests and scripts too. Since Q9 (LEAD
D-Q12) the session itself — the keeper and the CLI process — sits outside the limited
cgroup, under a looser backstop on the whole member scope (hard level + room). Above the
soft level the member and its coordinator are warned; above the hard level the kernel
kills one of those processes, not the session (below the backstop). When keeper + CLI
alone outgrow the room the backstop leaves, the kernel can take the session: that
**backstop kill** is reported on its own (not as a tool kill) and `bus-status` shows
how close the keeper and the CLI are to that room. A human's own
sessions have no Plafond mémoire.
Containers are outside it: they wait for Admission instead.
_Avoid_: quota, limit, budget (the session budget suite is a different thing)

**Reliquat** (leftover):
A process a member launched that outlived its session or left its process tree
(a detached rig browser, a background server, a double-forked daemon). It still
belongs to that member: counted in its memory, stopped by a Pause dure (listed in
the Bilan de pause), stopped when the member is stopped or deleted. A container is
not a Reliquat.
_Avoid_: orphan (the reaper's term), zombie, leak

### Quality

**Nomination**:
A worker's claim that a named branch ref is ready to be gated for merge.
_Avoid_: submission, done report, PR

**Candidate**:
The frozen ref a nomination names; every stage judges exactly this ref.
_Avoid_: branch, tip (both move)

**Stage**:
One quality check a candidate passes through: pre-review, verifier gate,
adversarial review, or post-merge use.
_Avoid_: gate (only the verifier's stage), check

**Escaped defect**:
A defect found after its candidate merged, attributed to the ticket or merge
that introduced it.
_Avoid_: regression, bug (too broad)

### Boucle

**Boucle** (loop):
The process `orchestra fanout run` that leads a vague ticket by ticket, in code,
with no model reading its own history. It keeps nothing in memory between two
steps: the run's state file is the truth, so killing and relaunching it loses
nothing. Settled with the user 2026-11-20.
_Avoid_: coordinator, orchestrator (a Boucle is not an agent; both are ambiguous)

**Workspace sans agent** (no-agent workspace):
A workspace where the host runs a shell command instead of a Claude session,
detached from the window and started again by the host after a restart. When its
command is a Boucle, its id is the run id and its name starts with `boucle-`.
Settled with the user 2026-12-18.
_Avoid_: ops (an OPS is an agent), job, daemon

**Boucle différée** (deferred loop):
A Boucle started with conditions (a date, tickets closed) that waits until they
hold before it starts its vague: until then there is no run, no plan and no
agent. Its row shows the phase `différée` and what it waits for. Settled with the
user 2026-12-18.
_Avoid_: vague différée (the vague does not exist yet), job, timer, cron

**Avis de fin de boucle** (loop end notice):
The mail the agent that launched a Boucle receives when it stops for good:
everything merged, tickets parked, refused before starting, crashed, or stopped
by the human. It says how the Boucle ended and which tickets merged or parked.
A pause is not an end and sends none; a Boucle the human launched has no agent
to tell. Settled with the user 2026-12-21.
_Avoid_: relance, worker_done

**Exception**:
A point where the Boucle cannot go on by rule, so it calls the Gestionnaire.
Never ends in a question to a human.
_Avoid_: error, escalation (that goes to a coordinator about someone else)

**Gestionnaire** (handler):
The single-use worker with a fresh, small context that the Boucle spawns for one
Exception; it answers with a decision the Boucle validates and applies.
_Avoid_: arbiter, coordinator, orchestrator

**Parqué** (parked):
A ticket the run leaves aside with a reason. Final for that run and never a wait:
the run ends without it, and its dependents are parked too. Not `dropped`
(abandoned for good). A later run can take it back after a human `override`.
_Avoid_: bloqué (that is the state of a dependent of a parked ticket), en attente, dropped

**Round de correction** (fix round):
One cycle of review then fix on the same ticket.
_Avoid_: iteration, retry

**Défaut à relire** (default to review):
A reversible decision the Gestionnaire applied in place of a human, written with
its reason and how to undo it, and listed in the run's closing report.
_Avoid_: assumption, guess

### Workspaces

**Agent view**:
The pane that shows a workspace's agent session (messages, tool cards, diffs,
permission prompts) rendered from the Claude Agent SDK. The only way to see or
drive an agent; its tab is labelled "Agent".
_Avoid_: Raw, Terminal (classic), TUI, PTY agent, Structured view

**Terminal**:
An embedded shell pane that is not an agent: the Run script, the nvim file
pane, or an account login. It never shows an agent session.
_Avoid_: Raw, PTY (an implementation detail)

**Spawned agent**:
A workspace created by an agent through `orchestra workspace spawn`. A workspace created
by a human click is not a spawned agent, even when the click goes through the
same spawn path (e.g. spawning from a pinned Linear ticket), nor one the human
launches from the accès mobile.
_Avoid_: child (only meaningful under an orchestrator), worker (a fleet role)

**Nom d'espace** (workspace name):
The name a human reads to recognise a workspace. A spawned agent's name is
given by the agent that spawned it, never by itself; any other workspace names
itself. A human rename overrides both, for good. Shape for a spawned agent:
its **rôle**, then the object in the human's own words, then the ticket.
_Avoid_: branch name (an implementation detail), label, title

**Rôle** (role):
What a spawned agent is there to do, the first word of its name: `ops`,
`impl`, `verif`, `review`, `explo` (research, spike), or `scribe` (mechanical steps: ledger writes, polling; Haiku).
_Avoid_: kind, type

**Default model**:
The model a new workspace is pinned to when nobody names one. There are two:
the *workspace default model* (human-created workspaces) and the *spawned-agent
default model*. It is copied onto the workspace at creation, so changing it
never moves an existing workspace. An explicit pick always wins.
_Avoid_: account default (that is Claude Code's own fallback, one of the choices)

**Default effort**:
The reasoning effort a new workspace is pinned to (`Workspace.sdkEffort`) when
nobody names one — same two kinds as the default model (human-created / spawned
agent), same freeze-at-creation rule. *Model default* pins nothing (the model's
own effort). Unlike the model, a workspace with no pinned effort never follows
the setting later.

### Agent view

**Tâche de fond** (background task):
Work an agent starts and does not wait for — a sub-agent, a backgrounded
shell command, or a Monitor. It outlives the turn that started it.
_Avoid_: job, background process

**Avis de tâche** (task notice):
The message the Claude Code CLI injects into a session when a tâche de fond
finishes, fails, is found orphaned after a restart, or (Monitor) emits an
event. It starts a turn by itself. Not a réveil: a réveil comes from the
fleet bus and carries no content; an avis de tâche comes from the CLI and
reports on one task.
_Avoid_: notification (blurs it with a réveil), alert

**Bloc HTML** (HTML block):
A part of a reply that the model writes as HTML and that the conversation
shows rendered, isolated from the app, at the place where it was written. The
reply around it stays prose; an HTML code sample shown as source is not a bloc
HTML. Settled with the user 2026-11-10.
_Avoid_: artifact (a document apart from the conversation), widget, canvas

### Browser

**Profil navigateur** (browser profile):
A named, persistent browser identity (cookies, storage, sign-ins) that the
human creates and attaches to a workspace's browser panel on purpose. It
survives app restarts and workspace deletion; several workspaces may share one.
Settled with the user 2026-10-25 (Orca port grilling).
_Avoid_: profil / profile alone (collides with Compte), session

**Navigation éphémère** (ephemeral browsing):
The default state of a workspace's browser panel when no profil navigateur is
attached: scratch storage of its own, gone when the app quits or the workspace
is deleted.
_Avoid_: incognito, private mode

### Accès mobile

**Accès mobile** (mobile access):
The opt-in surface that lets the human's phone list the workspaces, read their
conversations and send them a message, from outside the app's window. Off by
default; reaches only the human (tailnet identity + token).
_Avoid_: remote (that is the Docker sandbox), mobile app, API

**En attente** (waiting):
A workspace whose agent is blocked on the human's answer (an AskUserQuestion,
a needs-input notice) — the yellow dot. Distinct from **non lu**.
_Avoid_: idle, finished, blocked (a held run is something else)

**Non lu** (unread):
A workspace whose turn finished while the human was not looking — the bell.
Looking at its conversation, on the desktop or through the accès mobile,
clears it and resolves an en attente workspace to idle.
_Avoid_: waiting (that is en attente), new

### Accounts

**Compte** (account):
A named place Orchestra can run agents under: its own configuration, history
and sign-in, independent of the other Comptes. The claude.ai identity signed in
to it is not fixed: signing in again with another identity keeps the Compte and
changes who it bills. UI says "Compte", code says `Account`. Every workspace
runs under an explicit Compte: there is no default account. Settled with the
user 2026-09-30 (map #243, spec #358).
_Avoid_: profil / profile (collides with the isolated browser profile used
during sign-in), login (that is the act, not the thing)

**Connexion** (sign-in):
A Compte's signed-in session with claude.ai. It has an end date fixed when the
human signs in (refreshing never extends it); when it ends or is revoked, the
human must sign in again. The only auth state the UI ever shows.
_Avoid_: token (internal, renewed silently; its expiry is never a problem to show), login

**Configuration source**:
The `~/.claude` directory as the place every Compte inherits skills, MCP
servers and settings from. It is not a Compte: no agent runs under it, and any
sign-in it holds is ignored.
_Avoid_: default account, default login, global account

### Claude Code

**Claude Code**:
The Anthropic program every agent session runs on. Orchestra does not ship it:
it uses the one installed on the machine, the same for every Compte. Settled
with the user 2026-11-10.
_Avoid_: CLI on its own (that is the `orchestra` CLI), the claude binary

**Mise à jour disponible** (available update):
A version of Claude Code is published that is newer than the one installed on
the machine: a step is left for the human (install it). Never said of
Orchestra itself — a replaced Orchestra is a *nouvelle version installée*,
where the only step left is to relaunch.
_Avoid_: nouvelle version (ambiguous between the two), outdated session (a
session still running an older Claude Code than the installed one is a
different thing)

### Slack

**Bot Slack** (Slack bot):
One person's Slack app, tied to that person's Orchestra on their own computer.
It acts only for its owner: a mention by anyone else runs nothing. Settled with
the user 2026-12-09 (#811).
_Avoid_: connector (Orca's word for its cloud service), integration, Slack app
on its own (the Slack-side object, not the Orchestra concept)

**Demande Slack** (Slack request):
A mention of the bot slack in a channel or thread, or a direct message to it,
written by its owner. It starts or continues the work of one fil lié. A message
by anyone else in that thread is context, never a demande.
_Avoid_: task, command, prompt (the prompt is what the agent receives from it)

**Fil lié** (linked thread):
A Slack thread, or a direct-message conversation, linked to exactly one
workspace: the first demande slack creates the workspace, every later one in the
same thread continues it. The workspace is an ordinary top-level one with its
mission.
_Avoid_: session (a workspace outlives its sessions), Slack workspace (that is
Slack's own word for a team)
