# Structured agent view (SDK-driven)

The `structured` agent tab renders a live Claude Code session from the **TypeScript
Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`) as native React UI — streaming
markdown, collapsible tool cards, real diffs, native permission dialogs, a cost/token
turn footer — instead of scraping the terminal. Opt-in alongside the terminal (phases
1–5); slated to become the default agent surface in Phase 6. See
`docs/adr/0001-sdk-structured-agent-view.md` for the decision and
`docs/plans/sdk-structured-agent-view.md` for the phased plan. Design-system/CSS
reference is the sibling doc `agent-view-design.md`.

## Which `claude` runs

`resolveClaudeBinary` (`src/main/claude-binary.ts`) walks the session env's PATH and the
result is passed as `pathToClaudeCodeExecutable`. The packaged app ships no SDK binary
(pruned in `package.json` `build.files`), so a local session with no `claude` on PATH
throws a clear "not found on PATH" error at start (rendered as the agent pane's ERROR
row); dev falls back to the SDK's own binary from `node_modules`.

## Data path

```
main:  @anthropic-ai/claude-agent-sdk query()   src/main/agent-sdk.ts
         │  yields SDKMessage / stream_event
         ▼
       normalizeSdkMessage() (pure)             src/shared/agent-events.ts
         │  → AgentEvent[]  (discriminated union on `type`, {seq,at} per event)
         ▼
       platform.broadcast('agent:event', wsId, event)   platform seam
         │  → the Electron window
         ▼
preload: window.orchestra.onAgentEvent(cb)       src/preload/index.ts
         ▼
renderer store: agentSessions[wsId] = foldEvent(prev, event)   src/renderer/store.ts
         │  via a RAF-batched queue (agent-event-queue.ts): one foldEvents/setState per frame
         ▼
       <AgentView workspaceId>              src/renderer/components/AgentView.tsx
         → virtualized message list of typed components (components/agent/*)
```

**Bash mode (`!command`, parity with Claude Code).** Typing a leading `!` in the
composer switches it into **bash mode** (a purple `bash` chip leads the input, the
send button reads "Run"). On submit the command runs LOCALLY in the workspace's
worktree — never the model — via **`agentSdkRunBash(wsId, command)`** →
`sdkRunBash` (agent-sdk.ts): it `spawn`s `$SHELL -l -c <cmd>` in `ws.worktreePath`
with the session env, captures stdout+stderr (capped at `BASH_OUTPUT_CAP` 30k),
and emits an **`AgentLocalCommandEvent`** (`type:'local-command'`, `{commandId,
command, running, output?, exitCode?}`) — one `running:true` start (spinner row)
then a completion — folded into ONE `local-command` `RenderMessage` keyed by
`bash:<commandId>` (`LocalCommandCard.tsx`). The command+output are ALSO queued on
`session.pendingLocalContext` and prepended to the NEXT real `sdkSend` as a
`<local-command-stdout>` block, so the agent sees what the user ran (CC's
mechanism). A bash run never starts a model turn — the fold leaves `running`/
`turnStartedAt` untouched and no status event is derived from it, so
the status dot doesn't move. Sandbox workspaces surface a "not available" notice
(bash runs on the local machine; the sandbox worktree lives in a remote container).

**Rewind a message (parity with Claude Code's double-Esc restore).** Hovering a
user bubble reveals a **Rewind** control (`components/agent/RewindControl.tsx`,
`.av-rewind*`) — a ghost action row hanging below the bubble's bottom-right edge
(`.av-message-actions`, chosen from five mocked placements; the bubble reserves
the row's height so revealing it never reflows) — that undoes that turn: its file edits are restored AND the
conversation is truncated back to before it, with the message's text returned to
the composer for **edit-and-retry**. Three SDK primitives back it, and the
measured semantics are recorded in `docs/spikes/rewind-sdk-findings.md`:

The confirmation panel (`.av-rewind-pop`) is **portalled to `<body>`** with fixed
positioning anchored to the trigger (`RewindControl.tsx`), flipping above the
trigger when there is no room below. It has to be portalled: the bubble lives
inside `.av-message-list`, the `overflow:auto` scroller, so an in-flow panel is
clipped at the scroller's edge and then overpainted by `.av-composer` (a later
sibling) — neither of which a z-index inside the list can beat. The portal root
carries `av-view` (where the `--av-*` palette is declared) plus the live
`data-agent-theme`, because an earlier `<body>` portal without that scope
resolved its background to `rgba(0,0,0,0)`. `.av-rewind-portal` must therefore
also force `display: block !important`, since `.av-view:not(.active)` is
`display:none` and the wrapper is deliberately not `.active`.

- **`options.enableFileCheckpointing: true`** (set in `ensureSession`) makes the
  CLI snapshot tracked files per user message. Checkpoints only cover edits made
  AFTER it is on, so pre-feature sessions rewind the CONVERSATION only — surfaced
  as `filesError` rather than silently implying a full restore. Incompatible with
  the SDK's `sessionStore` option (Orchestra uses none).
- **`query.rewindFiles(userMessageId, {dryRun})`** restores the files. It is a
  CONTROL REQUEST, so it needs the transport OPEN — `sdkRewind` therefore runs it
  on a LIVE query FIRST and only then sets `session.cleared` + `sdkStop`
  (calling it after teardown throws `ProcessTransport is not ready for writing`).
  The checkpoints live on disk and survive a stop, so a hibernated session is
  WOKEN for it (`wakeForRewind`, preview and confirm alike) instead of skipping
  the restore. The `dryRun` backs the popover's "Restores N files (+x/−y)" line.
- **`options.resumeSessionAt: <uuid>`** keeps the chain up to and INCLUDING that
  entry. The cut is therefore the undone prompt's **`parentUuid`** read off the
  transcript (`rewindCutFromTranscript`) — the previous turn's LAST entry, reply
  included. The old cut at the previous user PROMPT dropped that prompt's reply:
  the model got the old prompt merged with the new one (15/15 real rewinds,
  2026-10-15). Null parent ⇒ first turn ⇒ `sdkSessionId: ''`, fresh session.
  The cut is persisted as **`ws.sdkRewindCut`** (survives a restart) and consumed
  once by the next `ensureSession`, only when it actually resumes.
- **The file is never truncated**: the next prompt forks off the cut, leaving
  the undone turns as a dead branch. The backfill hides it
  (`rewoundUuids`: a typed prompt whose parent — or that parent's first child —
  is a typed prompt; parallel tool results and post-kill resumes are left alone;
  the `hook_*` attachments a resume writes between the cut and the new prompt are
  walked over, #1213 — without that the dead branch came back after the next send),
  and hides everything after a still-parked `sdkRewindCut`.
- **In-flight messages in history (#1213)** — a message read DURING a turn is an
  `attachment` line `queued_command` (send uuid in `source_uuid`), not a `user`
  line; several that arrived too late are MERGED into one `user` line
  (`mergedSendUuids`, `uuid` = the last one's). `transcriptToEvents` emits one
  `user-message` per message with `sourceUuids`, at the point it was read; only an
  opening message gets a `rewindId` (a merged line: the first bubble), so no
  Rewind / resume-from-here on the others, and a rewind of the opener drops them.
  Merged BLOCK content splits at each text block; merged STRING content is split
  from the `queue-operation` `enqueue` texts, in order, gaps allowed (a waiting
  message taken back leaves its `enqueue` line; the `dequeue`s name nothing) —
  else one bubble, never read as one agent's (the reply footer would cut the rest). Task-notification
  `queued_command`s render nothing. `sourceUuids` also dedupes the live/history
  merge (`mergeHistoryIntoLive`) and marks a prompt read (`unreadPrompts`). A
  `now` message is recorded by the CLI as an ordinary `user` line (CLI 2.1.355).
  Fixture `src/shared/fixtures/inflight-transcript.jsonl`, regenerated by
  `scripts/session-budget/capture-inflight.mjs`; tests
  `src/main/inflight-history.test.ts` + rig `pnpm run test:inflight-history`
  (rewind + crash recovery over the real CLI, also past the 4 MB tail, mutant arms).
  An ARRAY prompt (messages joined into one send) shows one bubble per text
  block, images with the text they precede; any line holding several messages has
  ONE rewind target (its first bubble). Fixture
  `inflight-joined-transcript.jsonl` (`capture-inflight.mjs --joined`: array
  prompt + messages kept across an interrupt). Limit: an image-only message
  inside a merged line cannot be told apart (its image joins the next bubble).
- **Teardown waits for the old CLI** (`killKeeperIf` after `sdkStop`): a graceful
  stop exits on the keeper's clock, and a send right after attached to that
  dying, uncut CLI and lost its prompt (~5% at immediate send).
- **Rig: `pnpm run test:rewind`** (`scripts/session-budget/rewind.mjs`, real
  keeper + CLI vs the fake API): clauses `context` (what the model received),
  `files`, `history`, `handoff` (keeper log), arms hot / slow-exit / cold, and a
  must-FAIL mutant per fix; `--race N` measures the lost-prompt rate.

**The rewind target is a uuid Orchestra MINTS ITSELF.** `SDKUserMessage.uuid` is
an optional *input* the CLI persists verbatim to the transcript, so `sdkSend`
generates one per turn (`randomUUID()`) and rides it on the `user-message` echo as
**`rewindId`** → `RenderMessage.rewindId`. This is the only way to know the id
synchronously: the SDK never echoes user messages back, and no output message
carries a back-reference, so there is NO stream path to a CLI-assigned uuid (and
reading it off disk would race). `agent-transcript.ts` also recovers the
envelope's `uuid` (camelCase on disk vs snake_case on the wire), so a REOPENED
workspace can rewind its history too. A message with no id — externally-originated
turns, pre-feature history — simply renders no affordance.

**Resume from here — fork into a NEW workspace (#18).** The same hover action
row carries a second, **non-destructive** control
(`components/agent/ForkControl.tsx`, `.av-fork*`): it copies the conversation up
to the previous complete exchange into a **brand-new Orchestra workspace** with
its own worktree, and leaves the current workspace **intact and still running**.
Parallel workspaces are Orchestra's native model for branching, so a fork IS a
workspace. Deliberately **not** disabled mid-turn — unlike rewind it stops,
truncates and mutates nothing, so there is no teardown to race.

- **The cut is INCLUSIVE, and the target is the PREDECESSOR.** `forkSession`
  copies up to and INCLUDING the targeted message, so forking at the resumed-from
  message's own `rewindId` would copy that user turn WITHOUT its reply — and the
  fork then answers that dangling turn as its first act (measured). `forkTargetId`
  (`shared/fork-session.ts`, unit- + mutation-tested) owns that off-by-one. Note
  only USER messages carry a `rewindId`, so the cut always lands on one and the
  fork always ends on an UNANSWERED prompt which the resumed fork re-answers —
  it never ends on a complete exchange. And
  `canForkFrom` hides the affordance on the FIRST turn, where the slice would be
  empty and the SDK rejects it outright.
- **`sdkFork(wsId, upToMessageId, title?)`** (`main/agent-sdk.ts`) pins the
  source workspace's account config dir (the SDK reads
  `process.env.CLAUDE_CONFIG_DIR` — same constraint as `listSessions`), forks,
  then `createWorkspace`s with `baseBranch` = the ORIGINAL workspace's current
  branch, and seeds the new workspace's `sdkSessionId` with the fork so opening
  its structured view resumes the branched conversation.
- **The fork file lands in the SOURCE project dir, so `sdkFork` RELOCATES it**
  into the fork workspace's own project dir (`transcriptDir(forkedPinned)`).
  `--resume <uuid>` searches all project directories and would have found it
  either way — but **`sdkHistory` does not use `--resume`**: it reads
  `transcriptDir(ws)/<sdkSessionId>.jsonl`, keyed on `ws.worktreePath`, so
  without the move both its lookups miss and the fork opens **blank and
  silently** (an empty backfill is not an error). The move also stops the fork
  becoming the NEWEST session in the SOURCE's dir, which would hijack the
  source's own `claude --continue`. Compute the destination from a record that
  already carries the inherited `accountId` — `transcriptDir` falls back to
  `~/.claude` without one.
- **Two DECLARED v1 gaps, stated in the affordance copy and the docs, never
  silently:** the fork starts with **no file-checkpoint/undo history** (inherent
  to `forkSession`; the new git worktree is the safety net instead), and the
  **conversation/file skew** — the conversation truncates at the fork point while
  the worktree is cut from the branch's CURRENT tip, and specifically from the
  last **commit** on it, so uncommitted and untracked work is not carried
  either. v1 makes no attempt to reconstruct historical file state. Uuids are
  REMAPPED by the fork, but that costs nothing: `agent-transcript.ts` mints
  `rewindId` from whatever uuid a user line carries, remapped or not.

Measured semantics, controls and the surviving-mutant report:
`docs/spikes/fork-session-findings.md`.

The fold's **`session/rewind`** case drops the target and everything after it
(`slice(0, cut)`), settles live turn state so the pane can't wedge on "Working…",
and clears `pendingPermissions` (their `canUseTool` promises died with the
session). An UNKNOWN id is a **no-op, never a wipe** — a stale or duplicate event
must not clear a transcript it doesn't match. The renderer passes the wiring by
**context** (`agent/rewind-context.ts`), not props, because the bubble sits below
several memo boundaries kept deliberately render-free on the streaming hot path.

**Reverse path (user → agent):** `window.orchestra.agentSdk*` invoke handlers call into
the live `query` object in main — `agentSdkSend(wsId, text, images?)`, `agentSdkRunBash(wsId, command)`, `agentSdkInterrupt(wsId)`,
`agentSdkRewind(wsId, rewindId, prevRewindId?)`, `agentSdkRewindPreview(wsId, rewindId)`,
`agentSdkFork(wsId, upToMessageId, title?)`,
`agentSdkPermissionReply(wsId, requestId, reply)`, `agentSdkSetModel`,
`agentSdkSetEffort`, `agentSdkSetFastMode`, `agentSdkSetPermissionMode`, `agentSdkSetRemoteControl(wsId, enabled)`. A send REFUSED by main
(rejected `agentSdkSend`: session start failed, sandbox paused #226) RESTORES the typed text + attached images into the
composer (`AgentView.tsx` `submit`), only when the composer is still empty — main emits the error row either way. Multi-turn uses the
**streaming-input pattern**: one long-lived `query()` per session fed by an async-generator
prompt (each follow-up turn gated on the prior `result`), so the subprocess stays warm and
`canUseTool` fires in-loop.

**The CLI drives the same path (#896, CLI 2/10, ADR 0016).** The `agent` noun is `AGENT_REGISTRY_ENTRIES` (`src/shared/cli-registry-agent.ts`, spread into `CLI_REGISTRY`): one entry per
`agentSdk*` method, `args[0]` is the target workspace (filled by the route) — `send` is `agentSdkSend` with the composer's `'human'` origin, `compact` is `agentSdkCompact` (the literal `/compact [focus]`
through the same send, `queued` when a turn runs; absorbs #259), `queue-list` / `tasks-list` are the new reads `agentSdkQueueList` / `agentSdkTaskList` (`sdkQueueList` / `sdkBackgroundTaskList`, `agent-sdk.ts`),
`queue-add|drop|flush` the usage-limit queue (`queuePrompt` / `removeQueuedPrompt` / `flushQueuedPrompts`). Writes carry `writes: true` (the /call route journals them). `agentSdkPermissionReply` / `agentSdkAnswerableReply` are #897's. Rig `pnpm run test:cli-agent`
(`scripts/e2e-cli-agent.sh`, arms `send_history` `interrupt_rewind` `queue` `settings` `compact` `journal_json`: the built CLI → the real `/call` route → `apiHandlers` + `agent-sdk.ts` over a stub CLI).

**Turn-gate release (issue #90 root-cause).** `consume()` opens the gate for the
next turn via the shared `releaseTurnGate(session)` helper — called from the
`result` branch (normal turn end) AND the `conversation_reset` branch. A
`conversation_reset` (from `/clear`, plan-mode exit, or the CLI's "loop
detected" reset) abandons the in-flight turn: its `result` belongs to the
now-defunct conversation and never arrives, so without an explicit release the
gate would strand forever on a still-live session (the #90 wedge signature). The
cause-agnostic layer-2 progress watchdog (`session-watchdog.ts`) remains the
backstop for any other stranding shape; the `conversation_reset` release just
recovers the one provable case immediately. Rig:
`scripts/wedge90-rigs/upstream-cause.mjs` enumerates the wedge CLASS (which SDK
messages abandon a turn without a `result`, WEDGE vs SELF-RECOVER).

**Another turn's `result` does not release it (#1078).** A turn the CLI starts itself (task notification, cron) ends on its own `result`, naming no sent message
(`user_message_uuid(s)`, measured on claude 2.1.355); with a turn already handed over behind it, `consume()` keeps the gate and that turn's pending copy
(`resultEndsAnotherTurn`, `shared/session-wedge.ts`; `sdkCliTurn` reads true for it). A queued message folded into the CLI turn is named, so it releases.
A prompt the interrupt cancels inside the CLI (`cancelled` on the receipt, Escape or Pause) gets no `result` at all: `releaseCancelledTurn` releases its gate and drops its pending copy.

**Remote Control (parity with Claude Code's `/remote-control`).** The structured
view carries a Remote Control toggle in the deck bar
(`components/agent/RemoteControl.tsx`) that connects the session to Anthropic's
relay so it can be driven from `claude.ai/code` or the Claude mobile app —
Orchestra's parity with the CC app's in-session toggle. `sdkSetRemoteControl(wsId,
enabled)` (agent-sdk.ts) calls the SDK query object's **`enableRemoteControl(enabled,
name?)`** — an internal control-request method present on the concrete `Query`
(sdk.mjs) but NOT in the public `Query` d.ts, so it's typed locally
(`QueryWithRemoteControl`). On enable the worker opens the bridge and returns
`{ session_url, connect_url, environment_id }` (the `claude.ai/code/<id>` link);
disable resolves empty. The manager emits a **`session/remote-control`** event
carrying the full `RemoteControlState` (`{active, sessionUrl?, connectUrl?,
environmentId?, error?, pending?}`, shared/types.ts), folded into
`AgentSession.remoteControl` (full-state replace, so a replay reconstructs the
toggle). Failures (org policy, rollout-not-enabled, network) surface as
`state.error` rather than silently staying off. The account's
`remoteControlAtStartup` setting may auto-enable it at session start, so the
toggle can read active without a user click (verified e2e: full disable→re-enable
round-trip against the live relay flips `active` and mints a fresh `session_url`).

**MCP tracking + management (`/mcp`, Option-D design).** MCP servers surface in
two places. (1) **Transcript notices — for USER ACTIONS ONLY** (`notice` kinds
`mcp`/`mcp-error`, `.av-notice-mcp*` — the interrupt-divider treatment, dot
color = state): the outcomes of toggle / reconnect / authenticate, emitted by
the `sdkMcp*` ops. The init normalize branch CAPTURES `mcp_servers` (with
`toolCount` derived from the init `tools` list by `mcp__<name>__` prefix —
`mcpServerFromInit`, agent-events.ts) but deliberately emits NO notices: the
CLI re-emits `system/init` at the start of EVERY request, so per-init notices
re-announced the whole server list each turn (user-rejected noise; regression
guard in agent-events.test.ts). Notice text comes from the shared pure
`describeMcpServer` (`disabled` → null). (2) **The `/mcp` manager popover**
(`components/agent/McpPopover.tsx`, `.av-mcp*`): SUBMITTING `/mcp` in the
composer is intercepted Orchestra-side like `/clear` (never sent to the model)
and opens a popover above the composer field listing
`session.mcpServers` — status dot, tool count, per-server enable/disable
switch, retry on failed/needs-auth. Backing IPC (`agentSdkMcp{Status,Toggle,
Reconnect}` → `sdkMcp*`, agent-sdk.ts) drives the SDK query's control requests
`mcpServerStatus()` / `toggleMcpServer(name, enabled)` /
`reconnectMcpServer(name)` — all LIVE on the running session, no restart (the
CLI persists toggles for future sessions); `sdkMcpStatus` lazily
`ensureSession`s (CC's /mcp also runs in-session — same pattern as Remote
Control). The popover's ↻ is **hover-revealed on every enabled row** and
always-visible (attention-tinted) on failed/needs-auth rows; **disabled
servers collapse into a "▸ disabled · N" section** (collapsed by default).
**↻ on a `needs-auth` server runs the REAL OAuth flow** (`sdkMcpAuth` →
`agentSdkMcpAuth`, LONG-RUNNING IPC): the SDK's internal `mcpAuthenticate`
control request starts the flow, `firstHttpUrl` (agent-events.ts, pure +
unit-tested) deep-scans its undocumented response for the authorization link
(field-name-agnostic on purpose), `platform.openExternal` opens it in the
SYSTEM browser, and the flow polls `mcpServerStatus()` (2s cadence, 3-min
cap) until the fresh token lands and the CLI reconnects — the row shows
"waiting for authentication…" (`.av-mcp-authwait`) meanwhile. The loop is
`pollMcpAuth` (`src/main/mcp-auth-poll.ts`): it waits the 2 s on EVERY
iteration even after `mcpAuthenticate` settles, and stops once the session is
stopped/replaced (a dead-session hot loop froze the main process, 2026-12-09). A server
MISSING from the status list is terminal (no 3-min poll for a removed name);
a "ProcessTransport is not ready" throw (↻ clicked seconds after a cold
/mcp open, racing the subprocess boot) retries ONCE after 3s; every outcome
— success, failure, timeout, throw — lands as a transcript notice. At the
timeout boundary (and ONLY there) the flow fires one last `reconnectMcpServer`
before reporting failure, since status can lag a connection that is already
live; a *periodic* nudge was tried and reverted (v0.5.226→228) because it
would fire during the user's browser step and could disturb the in-flight
PKCE exchange — the reasoning is preserved in a long comment above
`MCP_STATUS_TIMEOUT_MS`, read it before re-proposing one. The SDK
also exposes `mcpSubmitOAuthCallbackUrl`/`mcpClearAuth` (unused so far).
The popover's footer carries a **`re-enumerate`** button (`.av-mcp-refresh`,
`agentSdkMcpRefresh` → `sdkMcpRefresh`) — the ONLY way to pick up
account-level connector changes. `claude.ai` connectors and their `mcpsrv_`
ids are resolved by the CLI **once, at process start**: no SDK call re-fetches
them, so a connector added/removed/re-connected on claude.ai (which mints a
NEW `mcpsrv_` id) leaves a long-lived CLI serving a stale set whose auth URLs
404 with "Server not found". Critically **an app relaunch does NOT fix this** —
the detached keeper (session-keeper.md) survives it and the app reattaches to
the same stale CLI, so the bad enumeration outlives every restart. Hence the
mechanism is a real process restart: `sdkStop` + `killKeeper` backstop (else
`ensureSession` could reattach to the very process being replaced) then
`ensureSession`. The conversation is PRESERVED — `sdkStop` deliberately leaves
`sdkSessionId` alone (only `sdkClear` drops it), so the fresh process resumes
the same transcript. Refuses while `session.turnGate !== null` (a turn is in
flight) rather than killing the agent mid-answer.
**The restart is deliberate — `setMcpServers()` cannot replace it (#23,
measured 2026-08-24, don't re-litigate).** The SDK's `setMcpServers()` reads
like a drop-in upgrade and is genuinely well-behaved — measured live against
the installed CLI, its reconnect scope is **delta only** (an already-live
server named again is not restarted, even though the returned `added` list
claims it was), the **session survives** (same `session_id` across add and
remove), and **in-flight tool calls are unharmed** (returned in ~108ms while
an 8s MCP call ran; that call finished normally). But it is **blind to
settings-file and account-level servers**: a server written into
`<configDir>/.claude.json` mid-session was never added, never spawned and
never appeared in `mcpServerStatus()`, while a *fresh* session over the same
file booted it `connected` (the control proving the fixture was valid). Since
account-level `claude.ai` connector changes are the ONLY thing ↻ exists to
pick up, swapping in `setMcpServers` would make the button a silent no-op for
its entire purpose. Orchestra adds no MCP server of its own (the in-process
`browser` one was removed by #399), so `setMcpServers` has nothing to do. Guarded by
`src/main/mcp-refresh-mechanism.test.ts`, which fails if the restart steps
(`sdkStop` + `killKeeper` + `ensureSession`) leave `sdkMcpRefresh` or if
`setMcpServers` appears in it.
A **health chip** (`McpIndicator`, exported from McpPopover.tsx; `.av-mcp-ind`,
`order:3` so it docks right after Remote control in the composer bar) renders
ONLY while a server is `failed`/`needs-auth` — amber for auth-only, red
(`-failed`) when anything failed, pulsing dot, native tooltip listing the
servers; clicking opens the /mcp popover, whose `mcpOpen` state therefore
lives in the PANE component (AgentView), not in Composer — both the
`/mcp` submit intercept and the chip open it. No polling: the chip reads the
folded `session.mcpServers`, refreshed by every request's init and every
`session/mcp`. The popover is capped at `max-height: min(480px, 100vh-160px)`
with internal scroll — a real config (30+ servers with claude.ai connectors)
otherwise overflowed the viewport top (caught e2e). Harness gotcha recorded
in that drive: Electron's HTTP cache in a REUSED `ORCHESTRA_HOME` serves a
STALE `dist/` index.html+css across relaunches — clear `userData/Cache` (and
`Code Cache`) or use a fresh home, and verify the loaded stylesheet hash
before trusting a CSS assertion. Every op broadcasts a **`session/mcp`** full-list event
(fold: wholesale replace of `AgentSession.mcpServers`, mirroring
`session/remote-control`) plus an outcome notice, so toggling/reconnecting
writes its own history into the transcript. The status dot never moves for MCP chatter
(no status event is derived from `session/mcp`). Guards in
`agent-events.test.ts` (init emits NO notices, toolCount, session/mcp fold,
describeMcpServer). Known gap: the op-outcome notices are
Orchestra-side emissions (not CLI transcript lines), so the history backfill
does not reconstruct them on reopen.

**Peer/queue delivery + STRUCTURED-FIRST spawn/wake:** the lifecycle dispatchers in
`workspaces.ts`/`prompt-queue.ts` (peer `dispatchMessageRequest`, the usage-limit
prompt-queue flusher, `wakeAgentWithPrompt`, `/spawn`'s `startWorkspaceAgentHeadless`,
account migration) live "below" agent-sdk in
the import graph, so they reach the structured session manager through the
**`src/main/sdk-delivery.ts`** seam (a registration indirection that breaks the cycle,
like `sdkStopMany`). agent-sdk registers `{hasSession, send, start, stop}` at load:
`sdkDeliver(wsId, text)` routes a message/queued prompt to a LIVE session as its next
turn instead of blindly spawning a raw `claude` PTY beside it;
**`sdkStartAndDeliver(wsId, text)`** (→ agent-sdk's **`sdkWake`**) is the spawn/wake
entry — it lazy-STARTS a session and enqueues `text` as its opening turn, so
**`orchestra workspace spawn` runs its child as a structured SDK session** and a stopped agent
woken by a peer message / queued prompt resumes structured (`ws.sdkSessionId`; a
terminal-only workspace first ADOPTS its newest on-disk transcript as the resume id —
the same session `--continue` picks — so context survives the switch). Account
migration calls `sdkStopIfLive` so the session doesn't keep running under the old
account's `CLAUDE_CONFIG_DIR`. **There is no raw-PTY spawn/wake fallback (#227):** a start that
fails is reported — `sdkStartAndDeliverResult` returns `{ok:false,error}` (`sdkStartAndDeliver` is its boolean
form), spawn answers not-ok with the kept child's id, a wake returns false so the callers' own fallbacks apply
(inbox / re-queue / error), and the reason is an `error` event in the Agent view (`sdkSend`'s catch). The
headless TUI typing/readiness/submit-retry helpers were deleted with the agent-PTY launcher (#233). Start failures are
also PERSISTED (`ws.sdkStartErrors`, `persistStartError`, capped 5): `sdkHistory` returns them as `error`
events — interleaved by `at` into a transcript backfill, or on their own when the workspace has no
transcript — and the renderer's `applyAgentHistory` drops a history error row the live fold already holds
(`dropLiveErrorEchoes`, same `at`+text), so one failure renders once and survives reload / app restart.
`sdkSend` also carries the retained-opening-task chokepoint (`claimOwedOpeningTask`, see workspaces.md) and
`consume` classifies each message while a claimed brief's first turn is undecided (`shared/first-turn.ts`):
first non-error output → `confirmOpeningTask` (delivered marker + `sdkAwaitFirstTurn` ok); assistant API error /
`result is_error` → `failFirstTurn` (brief unwound, init-persisted session id cleared, ONE error row persisted,
waiter told `failed`/`turn-error`); death before either → the same unwind with `cause:'exit'` (the exit's own
error event is suppressed after an errored turn — one failure, one row; the persisted row is the normalizer's own `error`
event, same `at`+text, so live and reload dedupe). Init is proof of life, not delivery; only the terminal `result is_error` fails the
turn (the synthetic API-error assistant message before it is neither output nor the end). The claim is gated: `session.briefGate`
makes every other send wait until the brief is queued (brief FIRST) and a same-text send while it is in flight returns the
claimant's turn (`session.briefUuid`) instead of sending it again — for spawn / Restart's own send only (`dedupeOpeningBrief`), never a user's
identical message. An errored first turn with no waiter STOPS the session (`failFirstTurn` → `sdkStop`); an intentional end keeps the pending
copy (`unwindOpeningTask({keepPending})`); the recovery re-send of that copy is deduped against a racing claim (`recoverPendingPromptsInner`). `owedBrief` is dropped when the CLI speaks before any claim
(keeper reattach); `clearStaleStartErrors` drops start errors older than the session at its first non-error output.
Post-wake insurance checks in the callers gate on `sdkSessionLive` too, since
`isRunning` is PTY-only and a structured wake would otherwise read as "died" and
double-deliver (inbox park / prompt re-queue).

## Silent-failure hardening + CC/PTY parity (2026-07 gap audit)

A three-axis audit (PTY-vs-structured, silent failures, CC-desktop parity)
closed these gaps — the regression guards live in `agent-events.test.ts`:

- **Notices** — `normalizeSdkMessage` used to consume only 5 of the SDK's ~39
  message variants and silently dropped the rest. Now an **`AgentNoticeEvent`**
  (`type:'notice'`, `kind`: rate-limit / auth / compact-boundary / compact-error
  / refusal / permission-denied / notification / warning / info /
  command-output / interrupted) surfaces `rate_limit_event`, `auth_status`,
  `system/{compact_boundary, local_command(_output), informational, notification,
  permission_denied, model_refusal_*}` as quiet system rows (a built-in command's
  output does NOT arrive as `system/local_command` on the stream — see **Built-in
  command output (#341)** below)
  (`NoticeRow.tsx`, `.av-notice-*`). `interrupted` renders as a centered
  hairline divider with a square "stop" dot (`.av-notice-interrupted`), and
  the fold collapses back-to-back `interrupted` notices into one row. **`AgentStatusEvent`**
  (`session/status`, transient — never a transcript row) carries
  `system/api_retry` ("API 529 — retrying in 8s (3/10)") and
  `status:'compacting'`; folded into `session.statusNotice`, shown in the
  running TurnFooter, cleared when output resumes / at turn end.
  **`AgentMemorySizeEvent`** (`session/memory-size`) carries the CLAUDE.md
  memory files whose resolved size (imports inlined) exceeds the model's
  per-file char limit; folded into `session.oversizedMemory` (pinned session
  state, never a transcript row) and rendered as the persistent
  `MemorySizeBanner` strip above the message list. This one is NOT an SDK
  message: the Claude Code CLI shows this warning only in its Ink startup
  banner and never puts it on the wire (`system/init` carries `memory_paths`
  with no sizes and no over-limit flag), so `emitMemoryWarning`
  (`agent-sdk.ts`) measures the files itself, once per session, and synthesizes
  the event. The limit formula is an Orchestra-side REPLICA of the CLI's —
  `max(40000, contextWindow * 0.05 * 3)` — documented with its drift risks in
  `src/shared/memory-size.ts`; `src/main/memory-files.ts` does the (import-
  resolving) measurement.
  **`AgentUsageWarningEvent`** (`session/usage-warning`) carries the SDK's
  `rate_limit_event`/`allowed_warning` as pinned session state
  (`session.usageWarning`), never a transcript row — the SDK re-warns on every
  API call near the limit, which used to spam one identical `rate-limit`
  notice row per call. Rendered as the amber `UsageWarningStrip` above the
  composer (`.av-usage-strip`, level-triggered: cleared by an `allowed` event,
  by a real rejection — whose own `rate-limit` notice row and #74 latch are
  untouched — or self-expired past `resetsAt`; smoke:
  `scripts/usage-warning-render-smoke.mjs`).
  **`AgentThinkingTokensEvent`** (`system/thinking_tokens`) drives a live
  "thinking · N tokens" readout while redacted thinking streams nothing else.
  A `status` message's `permissionMode` also emits `session/update` (CLI-side
  mode changes reflect live).
- **The turn limit fails ONE turn, and the human must be told (issue #69)** —
  MEASURED against the real SDK, 2026-08-25 (probes recorded in
  `docs/research/issue-69-maxturns-findings.md`). Two earlier readings were
  wrong and are worth knowing so nobody re-derives them:
  `maxTurns` is **not** a session-lifetime budget (it is PER-TURN: with
  `maxTurns:1`, one prompt returns `error_max_turns` and the NEXT runs with a
  full budget), and the "second exhaustion throws and kills the queue" story was
  a **rig artifact** — that throw needs the async generator to TERMINATE, and
  Orchestra's `promptStream` is `for(;;)`, returning only on
  `session.stopping`. Re-probed with a never-ending generator: five consecutive
  `error_max_turns`, zero throws. **The queue is not starved** — alternating
  hard/easy prompts under `maxTurns:1` ran 4 of 4, exhaust/succeed/exhaust/succeed.
  So there is nothing to recover, and an earlier draft's ~250 lines of
  resume/runaway-guard machinery hung off a `catch` that cannot fire; it was
  deleted rather than shipped unreachable.
  **Re-probed AT THE REAL CAP for issue #85 (2026-08-25)** — every earlier probe
  used `maxTurns:1`, which cannot tell per-turn from per-query at 200. Positive
  control: 4 prompts costing 3 round-trips each under `maxTurns:5` all
  succeeded, so a CUMULATIVE 12 passed a cap of 5. The counter resets per user
  turn at the real cap too. **#85's premise ("a coordinator dies at 200 turns")
  is therefore refuted, and its requested role-based cap raise was deliberately
  NOT implemented** — there is no session budget to exhaust, and raising the cap
  for coordinators would remove the only runaway backstop from the sessions most
  able to spin forever. `maxTurns: 200` (`agent-sdk.ts:1476`, the sole site) is
  exactly the per-turn backstop its comment claims.
  What #85 DID fix is the **copy**: four sites told the human the session had
  "exhausted its turn budget" — the refuted model — which reads as "this
  workspace is spent" and invites abandoning a session whose next turn starts
  fresh. Now turn-scoped at `status-glyph-title.ts:58`, `activity.ts:167`,
  `types.ts:242`, `WorkspaceStatusGlyph.tsx:62`. The guard
  (`status-glyph-title.test.ts`) **pins the string** — a wave-8 review showed the
  earlier "assert the model" blacklist was vacuous (three session-scoped
  rewordings passed it), so the pin is the gate and `/that turn/i` + no
  `/session/i` + `/send a message/i` ride beneath it. The cap is guarded by
  `#85 GUARD` in `max-turns-surfacing.test.ts`: finite integer literal, exactly
  one site, never branched on `canOrchestrate`, **and within a 50..1000 band** —
  the band is the load-bearing clause, since `maxTurns: 999999999` passes every
  structural check while making the backstop useless.
  What IS broken is the surfacing: measured in the app, **8 consecutive
  exhaustions wrote no reason anywhere**, leaving
  only a `[WARN]` in the app log — verbatim the bug #69 reports: the SDK's own
  shell hooks own the spool and carry no reason field at all. So `emitFrom` calls
  `markStoppedOnMaxTurns` (activity.ts) on a `turn-end` with
  `stopReason === 'max_turns'` — a store field with its own
  no-change guard (`setStatus` returns `changed:false` when neither status nor
  reason moved), so the two paths overlap safely.
- **Turn-lifecycle ledger close (consume())** — the loop's `catch`/`finally`
  now (a) emits an error for undelivered `session.queue` entries ("N queued
  messages were not delivered") **and settles their delivery watchers as
  `dropped` (`settleQueuedAsDropped`) so the SENDER of an inter-agent message is
  told too — the transcript error reaches only the TARGET's pane, which was
  exactly issue #57's silent half**, (b) emits a **synthetic `turn-end`** whenever
  a turn was open (`turnGate` armed) so the pane can never wedge on a
  perpetual "Working…" after the subprocess dies, (c) runs `isBadResumeError`
  on stream-surfaced errors and clears `ws.sdkSessionId` (the resume failure
  surfaces in consume, NOT in sdkSend's catch — ensureSession never awaits the
  subprocess), and (d) keys "interrupted" on `session.interruptRequested`
  (set by sdkInterrupt) instead of matching /abort/ against arbitrary text.
  `session/init` no longer flips `running` — only the `user-message` echo
  opens a turn (a lazy boot from bash mode / Remote Control used to wedge
  "Working…" forever). `sdkInterrupt` with NO live session emits a synthetic
  turn-end so a wedged view self-heals; interrupt failures surface as errors.
  **Escape keeps what waits (#1215, replaces #26 item 3)**: `sdkInterrupt` sends a PLAIN
  `interrupt()` — no `cancel_queued`, and Orchestra's `session.queue` is left alone — so every
  waiting message is read next, in order; with none waiting the agent stays stopped. Stop ■,
  the phone and the CLI (`orchestra agent interrupt`) use the same call.
- **Ctrl/Cmd+Enter reads at once (#1215).** `sdkSendNow` (`agent-sdk.ts`; IPC `agentSdkSendNow`,
  CLI `orchestra agent send-now`) takes back the waiting messages a person typed (`sdkQueueRemove`,
  from the LAST one back; refused = already read = not sent again; not an agent's, not a slash
  command) and sends them with the draft as ONE message with `priority:'now'` + human origin: one
  text block per message (images in front of theirs, `(image)` for an image-only one). Live,
  `sdkQueueParts` shows one bubble each; reopened, history splits the blocks. Measured CLI 2.1.355:
  a running command moves to the background; a reply being written with no tool is CUT and that turn
  ends `error_during_execution` without naming the message — `readNowUuid` labels it an interrupt
  (no error row, no retry), and `carryUnreadMessages` keeps the turn for the message. `now` is the
  human's alone: `refuseAgentReadNow` (`cli-self-approval.ts`) refuses an agent on `/call`; host and
  peer messages go through `sdkSend`, which never sets it. Rigs: `ctrl-enter-*` / `escape-*` clauses
  of `pnpm run test:in-flight`, and `pnpm run test:inflight-keys-app` (built app, real keys).
- **The stranded turn gate, and the self-healing watchdog (issue #90).**
  `session.turnGate` is armed by `promptStream` before every yield and, on the
  normal path, released in **exactly one place** — `consume()`'s
  `msg.type === 'result'` branch. Everything else that releases it is teardown
  (`sdkStop`, `consume()`'s `finally`). So a turn whose stream never produces a
  `result` parks the generator at `await turnInFlight` **forever**, and the
  resulting state reads healthy from every angle: `sessions.has()` is true,
  control requests still answer (they ride `session.q`, a different channel),
  `session.pump` is `null` — so each later `sdkSend`'s `session.pump?.()` is a
  silent no-op — deliveries time out and are withdrawn unstarted, and the
  messages park in an inbox that only the `UserPromptSubmit` hook drains, i.e.
  only a turn that can never start. Twice on 2026-08-25 that froze a live
  session for ~35 min until a human re-kicked it.
  Two layers fix it, both keyed off `src/shared/session-wedge.ts` (pure policy,
  unit- and mutation-tested):
  - `Session.lastStreamAt` is stamped on **every** stream message (`consume()`)
    AND at turn-ARM (`promptStream`, before `yield`) — the arm reset keeps the
    gate-release watchdog from releasing a freshly-armed healthy turn. (The
    boot-wedge detector needs a clock the arm CANNOT touch — see
    `lastStreamMessageAt` under Layer 2b.) `Session.gateTurnUuid` records which
    turn holds the gate.
    `sdkGateProbe` / `sdkReleaseStrandedGate` let a caller observe the same turn
    twice and force-release a gate whose stream has been **completely silent**
    past `GATE_SILENCE_RELEASE_MS`. The bound is on PROGRESS, never duration —
    a turn still emitting is never touched, however long it runs (a duration
    bound cannot tell a dead turn from a slow one; see issue #62).
    The release is non-destructive: it only lets the generator proceed.
  - `src/main/session-watchdog.ts` runs main-side (`startSessionWatchdog` from
    `index.ts`, chained AFTER `reconcileParkedCounts` so the first tick never
    reads stale parked counts). It consumes **#88's** `workspaceQueueStall`
    verdict rather than re-deriving detection, and on a stall recycles the
    session — `sdkStop` then `sdkWake` on the **same** `ws.sdkSessionId` (resume,
    never clear), re-delivering parked blocks via `releaseInboxBlock`, which
    removes a block only on a confirmed `'started'`. Anti-flap:
    `MAX_RECYCLES_PER_HOUR`, and exceedance is logged at **error** level and
    stands the watchdog down rather than flapping.
    Two review findings shaped this path and are worth knowing before touching
    it: the recycle carries its **own** progress evidence (`RecycleInput.
    lastStreamAt`) and refuses any session that emitted inside the silence
    window **regardless of status** — #88's guards are sufficient for a badge
    but not for a kill, and `waiting` is the DESIGNED status for a permission
    block; and the wake prompt carries **no** parked content, because `sdkWake`
    -> `sdkSend` never touches the inbox, so every block must go through
    `releaseInboxBlock` or the woken turn's hook `cat`+`rm -f`s the whole file.
    That hook drain is ASYNC, so the release loop re-reads the inbox before
    every release and yields `INBOX_DRAIN_GRACE_MS` first — a one-shot
    `for…of readInbox()` snapshot predates the drain and delivers a block twice
    (measured 3/3). `src/main/session-watchdog.test.ts` drives the module itself
    and kills all three reviewed defects.
  - **Layer 2b — the BOOT wedge (issue #174).** A burst-spawned child on a heavy
    repo can wedge in CLI **session init** (`getContextUsage` times out) BEFORE it
    ever consumes the spawn's opening prompt. This escapes BOTH layers above,
    because both key on work QUEUED BEHIND a started session: the opening prompt is
    the FIRST turn, so `promptStream` SHIFTS it off `session.queue` (now empty →
    `decideGateRelease`'s `queuedCount<=0` refuses) and it lives in
    `ws.sdkPendingPrompts`, not the banner queue or inbox `workspaceQueueStall`
    counts (so the #88 verdict is null). The one observable that separates a boot
    wedge from a healthy session is **proof of life**: `Session.firstMessageSeen`,
    set true in `consume()` the first time ANY stream message lands.
    `decideBootWedge` (`src/shared/session-wedge.ts`) fires when a live session has
    `firstMessageSeen === false`, a turn in flight, an opening prompt owed, and has
    been silent for the whole `GATE_SILENCE_RELEASE_MS` window since spawn — a
    PROGRESS bound (a slow-but-live boot emits `system/init` at once, which flips
    `firstMessageSeen` true AND resets the clock, so it is NEVER restarted; that is
    the must-FAIL arm).
    **The boot-wedge clock is `Session.lastStreamMessageAt`, NOT `lastStreamAt`
    (issue #174 clock-pollution).** `lastStreamAt` is reset at BOTH real stream
    output AND turn-ARM (`promptStream`, just before `yield`) — correct for the
    gate-release watchdog, but a boot-wedged session (`firstMessageSeen === false`)
    that keeps receiving bus-wake DELIVERIES has a turn armed on each → `lastStreamAt`
    reset → the silence window never elapsed and the wedge never self-healed (field
    2026-09-21, ws 1a9ffb75 + ba1040aa: repeated wake, ZERO heal). `lastStreamMessageAt`
    is bumped ONLY by a genuine stream message (`consume()`), so turn-arming cannot
    pollute it. Both `decideBootWedge`'s clock AND `decideSessionRecycle`'s progress
    refusal (`session-watchdog.ts`) read `progress.lastStreamMessageAt`; the source
    pins are in `src/main/session-watchdog.test.ts` and the pure clock arm in
    `src/shared/session-wedge.test.ts`. The discriminator is proof of life, **never** "prompts are
    live" (the #174 field recovery guard's false positive — the wedged session HELD
    live prompts) and never "inbox empty". The verdict is `QueueStallVerdict`-shaped
    so it feeds the SAME `decideSessionRecycle` (`stalled ?? bootWedge`), inheriting
    its anti-flap budget, backoff, and progress refusal.
    **The recycle's progress-refusal window is CONDITIONAL (issues #180 + #174 + F4):**
    `decideBootWedge` fires the verdict at `BOOT_SILENCE_MS` (3 min, #180), but
    `decideSessionRecycle` has its OWN refusal keyed on `silenceMs` — so the
    watchdog passes `silenceMs: bootWedge ? BOOT_SILENCE_MS : GATE_SILENCE_RELEASE_MS`.
    Without the boot branch the recycle would default to 10 min and refuse the boot
    heal until then, MASKING #180's 3-min window (Gate #4). **It keys on `bootWedge`
    PRESENCE, not `recycleReason` (F4):** a never-started session can ALSO trip the
    #88 stall — `lastTurnStartAt` is undefined so the stall clock falls back to
    `createdAt` (workspace-creation), so a boot-wedged coordinator with a parked peer
    message co-fires both at the ~15-min-old-workspace mark while only 3 min into the
    wedge. `recycleReason` (`stalled ? 'stall' : …`) would then pick 'stall' → 10-min
    window → re-mask. A boot wedge is a boot wedge regardless of a co-firing stall.
    The #88-ONLY stall path keeps the 10-min `GATE_SILENCE_RELEASE_MS` — shrinking it
    would recycle a slow-but-live parked agent at 3 min. Telemetry `stalledForMs`
    still follows the stall verdict (`stalled ?? bootWedge`); only the WINDOW follows
    bootWedge. Pinned by a real co-fire EXECUTION arm in `session-wedge.test.ts`
    (both detectors driven, recycle at 4 min) + the source pin in
    `session-watchdog.test.ts`.
    The heal: `recycleSession`
    re-delivers the opening prompt through `recoverPendingPrompts(wsId, history)` (the
    prompt is in `sdkPendingPrompts`, which the inbox-only recycle never touched),
    and `sdkStop`'s queued-turn withdrawal rolls back any bus wake ledger mark via
    the #172 seam so the #159 `already-woken` latch releases too. So the
    coordinator no longer has to mitigate (no defensive sequential spawn, no
    babysat restart). Mutation-proven in `src/shared/session-wedge.test.ts`
    (dropping the proof-of-life guard reddens the slow-boot must-FAIL arm) and
    source-pinned in `src/main/session-watchdog.test.ts` (the recycle feed + the
    opening-prompt re-delivery).
  Full mechanism, field captures, refuted hypotheses and the measurement
  provenance: `docs/research/issue-90-session-wedge.md`. Rig:
  `scripts/e2e-session-wedge.sh`.
- **In-flight messages (#1214) — a message sent to a working agent is read in the same turn.** `sdkSend` (`agent-sdk.ts`)
  computes `waits` (a turn of ours or the CLI's is running, or messages are ahead) and then pushes a `WaitingEntry` to
  `session.waiting` instead of emitting the `user-message`. `promptStream` yields the head of the queue with no turn running
  (arming the gate). Every message carries `priority: 'next'`, whoever sent it (#1216), so `nextForRunningTurn` hands it to
  the RUNNING turn (only to a CLI that advertises `msg_lifecycle_v1`; a paused run hands a person's only).
  **Read** = a CLI frame names the uuid (`user_message_uuids`, `noteRead` → `showRead`; the folded messages are named by a
  `system/status` frame before the reply): the entry leaves the tray and the `user-message` is emitted there, `midTurn` with no
  `rewindId` (the fold does not restart the clock). `sdkQueueParts(wsId, id, parts)` marks a waiting message that joins several
  (#1215's Ctrl+Enter): once read, one `midTurn` bubble per part and no Rewind. A turn's result with handed messages unread re-arms the gate for the turn
  the CLI then starts (`openHandedTurn`); its first naming gives the opener its `rewindId` (the CLI records a batch under its
  LAST member's uuid). Read sets the Pause's human turn and appends to `lastTurnInput` (Slack's reply rule).
  **Edit / cancel** (`sdkQueueEdit` / `sdkQueueRemove`, both `Promise<boolean>`, `false` = already read): the CLI cannot edit
  in place, so `takeBackOrder` cancels from the LAST handed message down to the target (`cancelAsyncMessage`, only after its
  `command_lifecycle queued` — a cancel that overtakes the write answers false), then `requeue` hands them again under FRESH
  uuids (the CLI silently drops a cancelled uuid). The tray id (`WaitingEntry.id`) stays; `uuid` is the CLI's. Merge and
  reorder are gone (tray, IPC, CLI verbs). `sdkRestart` carries a person's unread messages to the new session
  (`takeWaiting` / `giveWaiting`); `sdkStop` takes them back first so the dying CLI cannot run them. A PDF of a message read
  mid-turn is dropped by the CLI (measured, 2.1.355): `namingPdfFiles` writes it to `.orchestra/attachments/` and names it.
  A message opening with a file path is sent with `client_composed` (`forRunningTurn`, `opensWithPath`, #1228): the CLI would
  hold it as a slash command. With Ctrl/Cmd+Enter it is read when the running tools finish, not at once (CLI 2.1.355 waits).
  Pure decisions: `src/shared/in-flight.ts`. Rigs: `pnpm run test:in-flight` (real CLI + fake API, one clause per behaviour,
  mutant arms per family — a person's messages, automatic ones) and `test:in-flight-app` (built app, local only).
- **Agents' and host messages in flight (#1216).** **Pause**: `sdkPauseTakeBack` cancels every handed message that is not a
  person's (`humanTurns`) and `requeue`s it (the pause hold keeps it; `releaseCancelledTurn` moves or releases the turn gate);
  called by the trap for every member before any other work, by the Pause douce sweep, and by `sdkInterruptForPause`. A pending
  prompt records `auto`, so a message restored after an app relaunch (`restoreHanded`) is still taken back. **One wake**:
  `coalesceIntoUnreadWake` takes an unread order back and merges the new one into it. **Delivered live** = named by the stream;
  on timeout `sdkSendAwaitingStart` takes the message back under its current uuid before the inbox fallback — but a caller
  waiting the standard bound keeps waiting while the running turn can still read it (`readableInRunningTurn`, a tool running,
  capped at 11 min). `requeue` and a restart move the sender's receipt watcher with the message and keep its `peer` tag. A
  restart carries every unread message, not only a person's. After an app relaunch a Pause attaches the kept CLI to take the
  held automatic messages back (`reattachForHeld`). Slack listening turns go mid-turn too where the CLI reads mid-turn.
- **The waiting tray** (`QueueTray.tsx`, docked INSIDE `.av-composer` above the input — the transcript scrolls). One LINE per
  message: `digestQueuedPrompt` (`src/shared/queued-prompt-digest.ts`) strips the text written for the agent (Slack wrapper,
  wake order, peer header) and names the source (Slack / Fleet / Agent / Auto / You); a click opens the content, `Show full
  prompt` the exact text. Your own message opens in the editor. An edit or cancel that lost the race keeps the draft and says
  so (`READ_EDIT_NOTICE` / `READ_CANCEL_NOTICE`). The list is capped at 40vh. `Auto` = `typedByUser === false`. Every change
  comes back as an `AgentQueueUpdateEvent` carrying the WHOLE list (`id`, `text`, `typedByUser`). IPC:
  `agent:sdkQueue{Remove,Edit,List}`. The phone shows the same list as trailing « En attente » lines.
  Escape does NOT drop waiting messages (#1215): they are read next. Cancelling / editing also rewrites
  `sdkPendingPrompts`, or the crash-recovery replay would resurrect a message the user cancelled.
  ⚠️ **(c) A WIPED QUEUE MUST TELL THE SENDER (issue #57 fault b).** Peer
  messages reach a live session through this same queue
  (`dispatchMessageRequest` → `sdkDeliverConfirmed` → `sdkSend`), and the
  dispatcher used to report `delivery:'live'` — printed by the CLI as
  `Delivered (live).` — on the QUEUE PUSH ALONE. Every path that discards a
  queued entry therefore silently broke that promise:
  `consume()`'s `finally` (session ended),
  `sdkQueueRemove` (tray cancel) and `sdkStop`. Each now calls
  `settleQueuedAsDropped`, settling the entry's **delivery watcher**
  (`deliveryWatchers`, keyed by the turn's minted uuid) as `dropped`;
  `promptStream` settles it `started` at the yield; a person's in-flight message settles when a frame names it (`showRead`).
  ⚠️ **The registrar is a PARAMETER (`sdkSend`'s `onTurnQueued`), never a module
  global.** It was first a module-level `pendingWatcherResolve`, written by
  `sdkSendAwaitingStart` and read in `sdkSend` **across `await ensureSession`**.
  `/message` is served per-connection with no mutex (`hooks-server.ts`), so two
  concurrent senders interleaved — A arms, B clobbers during A's suspension, A's
  uuid registers B's resolver, A's `finally` nulls the slot so B registers
  nothing. Measured: A ran / B Escaped → **B was told `live` while dropped**, the
  exact fault the mechanism exists to prevent, reachable *through* it. Awaiting
  the outcome also widened the collision window to `DELIVERY_START_TIMEOUT_MS`.
  ⚠️ **A timed-out turn is WITHDRAWN (`dequeueUnstartedTurn`), not just
  unwatched.** Deleting only the watcher left the entry on `session.queue`, so
  it still ran while the caller ALSO wrote the inbox — one live turn plus one
  inbox drain, i.e. fault (a) reintroduced by fault (b)'s fix. Withdrawal is safe
  by construction: `promptStream` shifts before yielding, so anything still in
  the queue provably has not started (a started turn is simply not found). It
  drops the entry's `sdkPendingPrompts` insurance too, as a tray cancel does.
  `sdkDeliverConfirmed` awaits that outcome (bounded by
  `DELIVERY_START_TIMEOUT_MS`), and `src/shared/delivery-status.ts` maps it:
  **only `started` earns `live`**; `dropped`/`timeout` fall back to the durable
  inbox and are reported as `inbox`. Reporting a weaker TRUE status beats a
  stronger false one — a duplicated order is idempotent against a ledger, a
  dropped one is silent. Gates: `scripts/verify-peer-delivery-honesty.mjs`
  (both arms) + `src/shared/delivery-status.test.ts`.
  **Escape hatch**: `Mod+Enter` interrupts and sends immediately (bound in
  `CmComposer` as `onModEnter` — NOT Shift+Enter, which inserts a newline).
- **One turn, several messages (#1212, spec #1211).** `Session.gateTurnMessages`
  (`src/shared/turn-messages.ts`) holds every message of the running turn;
  `gateTurnUuid` stays the turn's identity (its first message — what the watchdog
  and `sdkRunningTurn` compare). A queued entry carrying an SDK `priority` is
  handed to the RUNNING turn by `nextForRunningTurn` (`sdkSend` sets `next` on every
  message, #1216; test seam `__setMidTurnPriorityForTests`). It is READ when a CLI frame names its
  uuid (`markMessagesRead`: receipt `started`, turn clock re-stamped, so the
  fanout loop reads "a turn took the order"). A `result` settles what it names;
  an unread message keeps the gate held for the turn the CLI opens by itself
  (`carryUnreadMessages`, which re-sends `session/attach` so the view reads
  Working again after that `turn-end`). Any human message in the set makes it a human turn for
  the Pause. Rig: `pnpm run test:turn-messages` (real CLI, fake API).
  **Measured on CLI 2.1.355** (`scripts/session-budget/inflight-measure.mjs`):
  killed with a message unread, the CLI loses it (the transcript has only its
  `queue-operation enqueue` line, which is NOT a read); closed by stdin end it
  reads it first; interrupted then closed, it opens a turn for it that is cut.
- **The inbox tray — peer messages parked ON DISK while unreachable (issue #64).**
  When Orchestra cannot hand a peer message to a live session it parks it with
  `queueInbox` (`workspaces.ts`) as a delimited block appended to
  `~/.orchestra/inbox/<workspace-id>.txt`. That file used to be INVISIBLE: the
  `inbox-instruction.sh` hook `cat`s and `rm`s it on the target's next
  SessionStart / UserPromptSubmit, so a parked message sat unseen while the
  workspace was idle and then landed as an unattributed wall of text the human
  never got to decline. `InboxTray.tsx` surfaces it, docked INSIDE `.av-composer`
  above `QueueTray` (parked mail predates anything the user queued, so the strip
  reads oldest-first top-down). Collapsed to an amber `✉ N messages held` chip;
  expanded it lists one row per block — sender + one-line preview + **Release ▶**
  / **Refuse ✕**, plus **Release all** on the header when N > 1.
  Parsing lives in `src/shared/inbox-blocks.ts` (pure, unit-tested): it owns only
  the OUTER `=`×40 framing and delegates the envelope to
  `recognizeFormattedPeerMessage` (`peer-messages.ts`), so the envelope has ONE
  definition rather than two that must agree. **`queueInbox` sanitizes the body
  at WRITE time** (`sanitizeInboxBody`, same module): a delimiter-shaped line
  inside a message would otherwise frame as extra rows, and since removal
  re-serializes the file FROM THE PARSE, acting on a phantom row destroyed a
  neighbouring real message and could deliver one sender's message as a
  semantic fragment (measured). Guarding at the write site keeps "one appended
  block is one message" true by construction; the parser cannot recover that
  distinction after the fact. **The same "one appended block is one message"
  invariant is also protected against concurrency (issue #93):** `queueInbox`
  appends through `appendInboxBlock` (same module), an in-process per-path async
  mutex, so two concurrent large appends cannot splice — `appendFile` is atomic
  per `write(2)` chunk, not per call, so unserialized concurrent appends over
  ~448KB over-counted (latent: the only caller truncates to
  `MESSAGE_MAX_CHARS = 8000`). Backend: `src/main/inbox-tray.ts`;
  IPC `inbox:{list,release,refuse,releaseAll}` + the `inbox:update` push.
  ⚠️ **This is a DIFFERENT CHANNEL from the SDK's `crossSessionInbound: 'hold'`
  buffer (issue #42)**, which lives in the CLI process heap with no API handle and
  is unreachable from Orchestra (measured in fix-wave-5; #42 stays open as the
  honest record). Nothing here fixes #42.
  ⚠️ **Two invariants the implementation is built around.** (a) THE FILE IS SHARED
  WITH A SHELL HOOK that can drain it between render and click, so every block is
  addressed by its exact TEXT, never by index, and a vanished block reports
  `{ok:false, reason:'gone'}` — a normal outcome, not an error. **Both** mutators
  re-read the file immediately before rewriting it (release AND refuse — the
  latter did not, and measurably clobbered a concurrent append); a source-binding
  guard in `src/main/inbox-tray-rmw.test.ts` fails if either stops. (b) DELIVERY IS
  CONFIRMED BEFORE REMOVAL: release goes through `sdkDeliverConfirmed` (the #57
  seam) and removes the block ONLY on `'started'`; anything else leaves it parked,
  because losing a message is strictly worse than showing it twice. The released
  turn carries the `PeerOrigin` recovered from the envelope, so it renders as a
  #56 compact peer row rather than as a human turn.
- **The inline ask row — human-directed decision gates (issue #161, surface A).**
  A bus `decision_gates` row with `recipient='human'` this workspace's agent
  opened surfaces as an amber ask row (`AskRow.tsx`, `src/renderer/components/
  agent/`) docked INSIDE `.av-composer` ABOVE `InboxTray` — a fleet question
  awaiting the human's ruling is the highest-priority thing above the composer
  (it blocks an agent) yet stays a quiet `.av-ask` amber row, NEVER a modal steal.
  "FLEET ASKS YOU" eyebrow + asker label + gate id, the question, a visible aging
  badge (`waited Nm`, a stronger `.av-ask-old` tint past 15 min), and a free-text
  ruling + **Answer ↵**. It reads `store.humanGates` filtered to this workspace by
  `askedBy === workspaceId` (the gate's asker IS a ws id; `run_id` is the wave
  anchor, not the asker) and answers via `window.orchestra.resolveHumanGate(id,
  ruling)`. The fleet-wide listing is « T'attend » (#1136), whose gate row opens this
  workspace; the bus DB row is the source of truth
  (durable + backfill==live). Gate LIFECYCLE (resolved_by=human, re-wake the
  asker) is the #119/#158 machinery. Backend `src/main/human-gates.ts`; see
  `docs/codebase-map/bus.md` §"Human-directed gates" and `renderer-ipc-ui.md`.
- **Rate-limit / overload terminations (#26 item 2)** — a turn ending with
  `is_error` is classified STRUCTURALLY from `api_error_status`, never from the error
  prose: `classifyTurnError` (`agent-events.ts`) maps **429 → `rate-limit`**, **529 →
  `overload`**, everything else → `error`. A 429 additionally emits the
  `rate-limit` NOTICE, so a usage-limit termination reaches the same surface a
  `rate_limit_event` drives (see [accounts-usage.md](accounts-usage.md)) instead of
  rendering as a generic red error. A 529 deliberately does NOT: it is transient
  upstream overload, not a quota problem, so it must not park prompts on the queue —
  it only gets an accurate message. Before this, `apiErrorStatus` was threaded to the
  error event but nothing ever read it, so 429 and 500 were indistinguishable.
- **Externally-originated user text** — stream `user` messages carrying TEXT
  (Remote Control turns typed on claude.ai/mobile, channel/peer injections)
  now emit `user-message` (with an `origin` badge, `.av-message-origin`);
  synthetic frames, subagent sidechains (`parent_tool_use_id`) and
  tool_result-only messages stay filtered. `emitFrom` drops replays matching
  `session.recentEchoes` (belt-and-braces vs future SDK replay behavior).
- **Inter-agent (peer) messages → compact collapsible rows** (issue #56) — a
  coordinator with an active fleet received dozens of agent-to-agent messages per
  wave, each rendering as a FULL user bubble and drowning the human's own
  conversation. They now collapse to ONE quiet row per run (sender + first line),
  expanding on click; collapsed by default, expansion NOT persisted.

  **Which channel actually produces them.** Not the CLI's cross-session
  `origin:{kind:'peer'}` — those transcript lines carry `isMeta:true` and are
  dropped by BOTH the live fold (`msg.isSynthetic !== true`) and the backfill
  (`entry.isMeta === true`); folding three real captured peer lines yields 0
  messages (positive control: the same lines with `isMeta` stripped render 3/3).
  Orchestra also pins `crossSessionInbound:'hold'`, suppressing those turns
  (`docs/research/cross-session-inbound.md`). The real source is Orchestra's OWN
  channel: `dispatchMessageRequest` (`src/main/workspaces.ts`) → `sdkDeliver`
  → `sdkSend` → `makeUserMessage` — the same path a composer prompt takes,
  historically carrying NO origin, which is why peer traffic was
  indistinguishable from the human (measured: 1141 such messages across 39 fleet
  transcripts).

  **Two detection paths.** LIVE is structural: `dispatchMessageRequest` builds a
  `PeerOrigin {kind,from,name}` (it already knows the sender) and threads it
  through `sdkDeliver`/`sdkSend`/`makeUserMessage` onto `RenderMessage.origin` —
  no text is inspected. BACKFILL uses a scoped textual recognizer
  (`recognizeFormattedPeerMessage`) inside `pushUserText`, because the messages
  already on disk predate the tag and nothing structural survives for them;
  it is anchored and requires the full `[message from agent '<branch>' (<id>)]`
  header line, so prose quoting the phrase does not match.

  Pure logic in `src/shared/peer-messages.ts` (`isPeerMessage`, `peerSender`,
  `peerPreview`, `describePeerRun`, `peerOriginLabel`,
  `recognizeFormattedPeerMessage`), unit-tested in `peer-messages.test.ts`.
  `buildRenderItems` (`src/shared/agent-render-items.ts`) groups consecutive peer messages into a
  `peer-group` item rendered by `PeerMessageGroup.tsx` (built in ToolGroup's
  image; `.av-peer-run*` classes). Gate: `scripts/peer-rows-render-smoke.mjs`
  (collapsed + expanded + a human-turn CONTROL whose text mimics a peer
  envelope), wired into `test:render` (dropped, #265).
- **Avis de tâche (task notices) → quiet rows** (#273). The CLI's
  `<task-notification>` turns (origin badge `task notification`, live and
  backfill) used to render as a user bubble of raw XML. `parseTaskNotice`
  (`src/shared/task-notices.ts:143`) maps each observed `<summary>` wording to
  our own label + tone (`ok` / `fail` red with the reason inline / `stopped`
  neutral incl. "previous session ended" orphans / `event` for Monitor events),
  usage meta, and expanded-only `result` / `event` / `note`. A body that is not
  exactly one envelope with a summary returns null → the plain bubble stays.
  `buildRenderItems` (`src/shared/agent-render-items.ts`) groups consecutive notices into a
  `task-notices` item → `TaskNoticeGroup.tsx` (lone notice = one row; ≥2 =
  "N task notices · K failed"; `.av-tnotice*`). Gates: `task-notices.test.ts`
  (incl. must-FAIL envelopes) + `scripts/task-notice-rows-render-smoke.mjs` in
  `test:render` (dropped, #265). Jump-to-origin-card follow-up: #274.
- **Bus wake orders + deliveries → first-class rows** (issue #145, "Variant A —
  quiet rows", the human's mockup pick). Two fleet-bus artefacts used to render
  as raw noise indistinguishable from the conversation: a WAKE arrived as a
  synthetic user-looking prompt (`WAKE_ORDER_HEADER` + `orchestra bus check --run <r>`
  lines, `src/shared/bus-wake.ts`); a DELIVERY was a raw `orchestra bus check` JSON
  blob in a Bash tool card, and its `ack` was another bash line. They now render
  as dedicated compact rows in the peer/inbox (#56/#64) idiom.

  **WAKE row** (`WakeRow.tsx`, `.av-wake*`): an amber bell chip line
  ("🔔 › Wake order · [check N runs]"), collapsed by default, expanding to the
  exact ordered `orchestra bus check --run` commands.

  **DELIVERY row** (`DeliveryRow.tsx`, `.av-deliv*`): the `orchestra bus check` lot
  folds into a bordered card — lot id, message count, run chip, and an
  **ACKED/PENDING badge** — expanding to a per-message grid (seq · kind ·
  sender→recipient · first body line). The badge flips PENDING→ACKED when a later
  `orchestra bus ack <lot>` runs anywhere in the transcript. An empty lot (a check
  that found no mail) renders a quiet "No pending messages" line with no badge.

  **MARKER/CLI-keyed, never body text** (the G3/G4 must-FAILs). Detection is pure
  in `src/shared/bus-rows.ts` (`isBusWakeMessage`/`busWakeCommands` delegate to
  `bus-wake.ts`'s `isWakeOrder`; `isCheckInvocation`/`isAckInvocation`/`ackBatchId`
  read the Bash `toolUse.input.command`; `parseCheckOutput` validates the
  published `CheckOutput` contract (#123) structurally; `foldDelivery` resolves
  the ack state), so a human turn merely saying "lot pending" is NOT a wake, and a
  non-bus Bash card whose output only looks JSON-ish is NOT a delivery.
  Unit-tested in `bus-rows.test.ts` (23 tests incl. both must-FAIL controls).

  **IDENTICAL live and backfill** (the #57 lesson). Both paths converge on the
  same folded `RenderMessage[]` that `buildRenderItems` consumes: a wake is
  delivered via `setWakeDeliver` → `sdkStartAndDeliver` → `sdkSend` →
  `makeUserMessage` (the composer-prompt path, no `isMeta`), so it survives the
  backfill fold as a plain user line; a check/ack is a `tool` Bash card with the
  same `toolUse`/`toolResult` live and on disk. `buildRenderItems`
  (`src/shared/agent-render-items.ts`) runs a one-pass ack PRE-SCAN over the whole list
  (`ackedBatches`), then routes wake→`wake` item, check→`delivery` item, and drops
  the raw `ack` Bash card (the badge conveys it); an unparseable check falls
  through to a normal tool card. Gates: `scripts/bus-rows-render-smoke.mjs`
  (collapsed/expanded wake, PENDING vs ACKED delivery + the flip, empty lot, and
  the G3/G4 must-FAIL controls), wired into `test:render` (dropped, #265); and
  `scripts/bus-rows-screenshot.mjs` — the G6 headless-sway screenshot gate (DOM
  half + pixel half: `document.fonts.ready` + a settle frame, a byte-size floor
  between the glyph-less and painted populations, and the acked/pending captures
  must DIFFER). Boundaries: renderer-only — the bus core (`src/main/bus.ts`,
  `bus-wake.ts`, `workspaces.ts`) is untouched; the fold reads #144's `check`
  output SHAPE, confirmed unchanged (ledger #146 seam).
- **Claude Code's non-conversational user frames** — the stream/transcript
  writes slash-command INVOCATIONS (`<command-name>/x</command-name>…`), their
  acks (`<local-command-stdout>…</local-command-stdout>`) and the interrupt
  marker (`[Request interrupted by user…]`) as plain USER messages, which used
  to render as raw-XML user bubbles (and a phantom `running` turn).
  **`classifyUserText`** (agent-events.ts) routes them: invocation →
  reconstructed `/cmd args` user-message (deduped against the local echo by
  `recentEchoes`), ack → `command-output` notice (empty blocks, e.g. /clear's,
  drop), marker → `interrupted` notice (trailing typed text survives as its own
  bubble). Applied by BOTH the live normalize `user` branch and the
  `transcriptToEvents` backfill so live and reopened views agree.
- **Built-in command output (#341)** — `/recap`, `/usage`, `/model`, `/context`,
  `/help` … render as ONE `command-output` row (`NoticeRow`, preformatted), live
  AND after reopen; empty output renders nothing, raw XML never. **Measured on the
  real path** (CLI 2.1.291 + SDK 0.3.241, `query()` streaming-input vs the local fake
  API; fixture `scripts/fixtures/payloads/local-command.capture.json`): what
  `consume()` receives for a built-in is NOT `system/local_command(_output)` but a
  SYNTHETIC `assistant` message (`message.model:'<synthetic>'`, ZERO `stream_event`
  deltas) tagged top-level **`local_command_source`**
  (`<local-command-stdout>…</…>`, + `local_command_run:{command,args}` or
  `local_command_outcome`); `/help` in a headless session answers "isn't available".
  The `assistant` branch assumed "text already streamed via stream_event" and lifted
  only `tool_use`, so the output was dropped — the live cause. Fix in
  `normalizeSdkMessage` `case 'assistant'`: `local_command_source` ⇒
  `wrappedCommandOutput()` (the one reading, `agent-events.ts`: wrapper → text,
  empty wrapper → `''`, not a wrapper → `null` ⇒ fall back to the message's text
  blocks) ⇒ a `command-output` notice, AFTER the usage tracking and `/context`'s
  `context_usage` lift (those still run). **The CLI re-emits the last local-command
  message (same top-level `uuid`) after `/compact`**, so `ctx.localCommandUuids`
  (bounded 256, per stream context) drops a replay wholesale before it touches
  `lastApiCallUsage`. Backfill: the transcript carries the same text as
  `{type:'system', subtype:'local_command', content:'<local-command-stdout>…'}`;
  `transcriptToEvents` now reads `system` lines (only that subtype, main chain,
  wrapper content via the same `wrappedCommandOutput`, line timestamp). A BARE
  `system/local_command` content (`/help`) is the invocation echo, not output —
  skipped on disk (the live `system/local_command(_output)` branch is unchanged and
  still passes bare text through; the real stream never carries it). An SDK
  `resume` does not replay old local-command messages (measured). Guards:
  `src/shared/builtin-command-output.test.ts` (18 arms against the real capture,
  incl. the real `/recap`→`/compact` re-emit; 16 fail on master),
  `pnpm run test:command-output-mutants` (`scripts/command-output-mutants.mjs`,
  18 mutants + 1 predicted-equivalent that must SURVIVE), and the built-app drive
  `pnpm run test:command-output-e2e` (`scripts/command-output/e2e-command-output.sh
  <app-dir> [--expect fixed|master]`: own headless sway + the REAL `claude` against
  the local fake API inside bwrap net+pid; backfill from the real transcript capture,
  live `/recap` → `/compact` → `/model` through the composer; `--expect master` is
  the must-FAIL arm — bubble, no row; a build without the uuid dedupe shows the
  recap row twice after `/compact`). Rig trap: the contained rig's `$$` is 2 inside
  the pid namespace, so the wrapper gives every run a fresh `E2E_RIG_BASE`.
- **Interrupt is not an error** — a user-requested interrupt ends the turn with
  an `is_error` result (`subtype: error_during_execution`) that used to raise a
  red "agent turn errored (error_during_execution)" banner. `emitFrom` now
  drops that error while `session.interruptRequested` is set (reset at the
  next `result` boundary in `consume` so a FUTURE turn's genuine EDE still
  renders), and consume's catch path emits a quiet `interrupted` notice
  instead of the old "Turn interrupted." error row.
- **An intentional restart is not an error either (issue #148)** — an
  `orchestra agent restart` / toolbar Restart / #142 re-parent restart tears the SDK
  session down, which makes the keeper synthesize `exit(-1)`, thrown by the SDK
  as `Claude Code process exited with code -1` and caught in `consume()`. That
  used to paint the red error box. It now renders a compact NEUTRAL row —
  `↻ Session redémarrée — conversation préservée`, expandable to the trigger —
  in the #145 quiet-rows idiom (`RestartRow.tsx`, `.av-restart*`).
  **The discriminator is an EXPLICIT intent marker, never the exit code or
  timing** (a `kill -9` crash also exits -1): `sdkRestart` sets
  `session.restartRequested` (a `RestartTrigger`) BEFORE the teardown, and the
  catch routes through the pure **`classifyConsumeTermination`**
  (`src/shared/restart-notice.ts` — extracted so a unit test drives the SAME
  decision agent-sdk runs, the #132 dir-import constraint): `cleared` →
  suppress, `restartRequested` set → the neutral row via **`makeRestartNotice`**,
  `interrupted` → interrupted notice, else → the error row. An unmarked -1
  (a genuine crash) still renders the red box.
  **The restart marker WINS over `interrupted` deterministically (D-H2)**: the
  teardown rides the SDK `interrupt()`, so keying on `interrupted` first made the
  label depend on SDK timing — a restart raced by an interrupt is truthfully
  "Session redémarrée". `sdkRestart` also resets `session.interruptRequested` at
  teardown start, scoped to the restart path so a genuine standalone interrupt is
  never relabeled and still renders "Interrupted by user".
  **Backfill==live (#57)** without Orchestra ever writing the CLI transcript:
  the exit(-1) is never persisted there, so each restart is recorded in
  `Workspace.sdkRestarts` (a `RestartRecord{at,sessionId,trigger}`), and
  `sdkHistory` (`agent-sdk.ts`) rebuilds the row with the SAME `makeRestartNotice`
  builder, interleaved into the transcript events by `at`
  (`interleaveRestartRows`, scoped to the resumed session id so a cleared/forked
  conversation's restarts never leak). The live catch and the reopened backfill
  therefore produce a byte-identical row by construction.
  **All three producers take the marked path**: the CLI verb and #142 re-parent
  already funnel through `dispatchRestartRequest → sdkRestart`; the toolbar
  button was PTY-only (`api-handlers.ts restartAgent` gated on `isRunning` —
  #148 gap #3) and now routes a non-PTY (structured) workspace through
  `dispatchRestartRequest({trigger:'toolbar'})`. Fold carries `restartTrigger`
  onto the `system`/`restarted` `RenderMessage`; `AgentView`'s `ItemSlot`
  routes `noticeKind === 'restarted'` to `RestartRow` (not `NoticeRow`/the error
  box). Gates: `src/shared/restart-notice.test.ts` (the classifier's must-FAIL
  arms — marked→neutral, crash-no-marker→error — the fold carry, and live==
  backfill equivalence, each mutation-proven) + `scripts/restart-row-render-smoke.mjs`
  (neutral row, no error class, expandable trigger, per-producer detail), wired
  into `test:render` (dropped, #265).
- **Fold robustness** — the fold's default case tolerates unknown event types
  at runtime (compile-time exhaustiveness kept via a `never` assignment); the
  store's RAF flush try/catches per workspace so one bad event can't discard a
  whole frame for every workspace. Parallel `tool_use` blocks finalize onto
  the FIRST unfinalized streaming row (the old last-match rule swapped
  names/inputs across parallel calls).
- **Bash mode hardening** — `sdkRunBash` kills the child on output-cap
  overflow and on a 5-min timeout (`BASH_TIMEOUT_MS`), so a hung `tail -f`
  can't spin forever; `pendingLocalContext` is capped (`LOCAL_CONTEXT_CAP`,
  oldest dropped) so N bash runs can't blow the next turn's context.
- **`/clear` + `/compact`** — the composer intercepts `/clear` →
  `agentSdkClear` (`agent:sdkClear` → `sdkClear`): stops the session with
  `session.cleared` suppressing its tail events, persists `sdkSessionId: ''`
  (the explicit cleared marker that also disables sdkHistory's newest-.jsonl
  fallback), and broadcasts **`session/clear`** (fold → `emptySession`).
  `/compact` (and any built-in) is sent through — the CLI executes it and the
  new status/compact-boundary/command-output events render the result. The
  composer autocomplete merges on-disk skills with `session.slashCommands`
  (now captured from init, along with `session.mcpServers`); the merge / filter /
  prefix test live in `src/shared/slash-menu.ts`, shared with the phone's `/` menu
  (`acces-mobile.md` « Skills autocomplete »).
- **CC-desktop parity in the UI** — `ContextGauge` in TurnFooter
  (`TurnFooter.tsx:172`; "N% used" + a small progress bar, amber ≥75% used /
  red ≥90%; since #16 it is a BUTTON opening the breakdown panel when the
  reading carries one — see "Context breakdown panel" below). Since #15 it
  prefers `AgentSession.contextUsage` — the AUTHORITATIVE
  live reading from `Query.getContextUsage()` (see "Context gauge sourcing"
  below) — and falls back to turn-end's `contextWindow` (max `modelUsage` entry)
  and `contextUsedTokens` (the LAST top-level assistant message's per-call usage,
  tracked in `NormalizeContext.lastApiCallUsage` and refreshed by
  compact_boundary `post_tokens` — never the `result` message's `usage`, which is
  session-cumulative and pinned the gauge at 100%); **Esc interrupts** the
  in-flight turn from the composer; **drag-and-drop** files onto the composer
  (images/PDFs → attachments, other files → absolute path via preload
  `pathForFile` = `webUtils.getPathForFile`; Electron 32+ dropped `File.path`);
  **ExitPlanMode renders a plan-review card** (markdown plan +
  Keep planning / Approve·accept edits / Approve&run, the latter two calling
  `agentSdkSetPermissionMode`) instead of the generic raw-JSON dialog.
- **Misc surfacing** — setModel/setEffort/setPermissionMode live-apply
  failures emit a warning notice (the dropdown no longer silently lies);
  history backfill logs read failures, renders a "couldn't load history"
  notice on IPC rejection and an "earlier history not shown" marker on the
  4MB tail cut; BackgroundTasksPanel's "View transcript" reports a missing
  file ("Transcript unavailable") instead of a dead click; the unreachable
  "API error — retrying" footer branch was removed (mid-turn retries surface
  via `statusNotice`). `switchWorkspaceBranch` (workspaces.ts) now calls
  `sdkStopIfLive` so a live structured session can't keep stale branch context.
- **Background-task control (#19)** — `sdkStopTask(wsId, taskId)` and
  `sdkBackgroundForegroundTasks(wsId, toolUseId?)` (`agent-sdk.ts`, behind
  `agent:sdkStopTask` / `agent:sdkBackgroundTasks`) call the SDK's
  `Query.stopTask()` / `Query.backgroundTasks()` on the retained `session.q`.
  Both return `false` with no live session (a task cannot outlive the CLI process
  that owns it) and emit a `warning` notice on a thrown SDK error. **`sdkStopTask`
  deliberately does NOT patch `session.tasks`** — the CLI's own
  `task_notification{status:'stopped'}` / `background_tasks_changed` drop does,
  through the normal fold, which is what keeps "the button was clicked" and "the
  task actually died" distinguishable. `backgroundTasks()`'s `false` is a contract
  outcome ("nothing to background"), not an error, so it draws no notice.
- **Skill / plugin hot-reload** — `sdkReloadSkills(wsId)` and
  `sdkReloadPlugins(wsId)` (`agent-sdk.ts`) call the SDK's `reloadSkills()` /
  `reloadPlugins()` control requests on the retained `session.q`, so a skill or
  plugin installed OUT OF BAND reaches sessions that are already running
  without restarting them (a restart would cost the agent its warm context).
  Both are TRANSIENT — nothing is persisted, unlike `sdkSetModel` — and both
  return `'skipped'` rather than booting a session via `ensureSession`, so an
  `--all` fan-out cannot cold-start every idle workspace as a side effect.
  `dispatchReloadSkillsRequest` fans out over the live `sessions` map (snapshot
  taken up front, since the awaits yield) behind the `/reloadSkills` socket
  route and the `orchestra workspace reload-skills [<id>|--all] [--plugins]` CLI verb.
  Plain `~/.claude/skills`, `commands/` and `agents/` are already watched by the
  CLI itself and hot-reload unaided; the PLUGIN cache is NOT watched, which is
  why `--plugins` is an explicit opt-in. It also waits
  `PLUGIN_RELOAD_SETTLE_MS` (2.5s, once per fan-out) first: measured, the first
  `reloadPlugins()` after an install returns `plugins: []` because the settings
  file holding `enabledPlugins` sits behind a ~2s cache — and an empty array is
  NOT treated as a failure (`shared/reload-skills.ts` `isPluginReloadFailure`).

## Key files

- **`src/shared/types.ts`** — the `AgentEvent` discriminated union (on `type`),
  `AgentSession`, `RenderMessage`, `TokenUsage`, `AgentPermissionMode`,
  `AgentPermissionReply`. `AgentSession` also carries **`turnStartedAt?`** (epoch
  ms the current turn started, set on `user-message`/`session/init`, cleared at
  `turn-end`) and **`liveOutputChars`** (assistant output chars streamed this
  turn, reset at turn start) — the two fields that back the TurnFooter's live
  elapsed timer + live token estimate. Blocks keyed by numeric SDK content-block `index`. **Reasoning:** a
  thinking block folds to `RenderMessage.thinking` while open, then `reasoning` (the summary, `thinking-delta`) +
  `reasoningMs` (from `AgentSession.lastStepAt`, unknown past 10 min). The summary exists only because
  `ensureSession` passes `settings.showThinkingSummaries: true` (measured on CLI 2.1.355: 0 characters without it);
  that setting never turns thinking on, unlike `options.thinking`. It arrives in a burst at the END of the block, so
  an open block has nothing to show. The CLI writes it to the transcript, so `agent-transcript.ts` restores it;
  `history-backfill.ts` `sameReasoning` keeps a block from showing twice. The phone shows it too (`acces-mobile.md`). **Background tasks:** an
  `AgentTaskEvent` variant (`type:'task'`, `kind: started|progress|updated|
  notification|changed`) carries the SDK's Task-subagent lifecycle; the folded
  `BackgroundTask` (id, description, status, `AgentTaskUsage`, lastToolName,
  summary, outputFile, startedAt/endedAt) lives on `AgentSession.tasks`
  (`Record<id, BackgroundTask>`, first-seen order).
- **`src/shared/agent-events.ts`** (+ `.test.ts`) — pure `normalizeSdkMessage`
  (SDK message → `AgentEvent[]`) and immutable `foldEvent`/`foldEvents`/`emptySession`/
  `clearPendingPermission`/`makeUserMessage`. The renderer store is a pure projection:
  replaying the event stream from `emptySession` rebuilds the view. Testable without
  Electron. **A message's `id` NEVER changes once created** — it is the React key
  and the virtualizer's measured-height cache key, so a rewrite unmounts+remounts
  the row (and the whole ToolGroup when it's the run's first tool) mid-stream:
  the tool-card flicker bug. To keep tool ids stable, `block-start` for
  `tool_use` lifts the stream's `content_block.id`/`name` (normalizeStreamEvent
  + agent-transcript backfill) so the fold mints the message with its FINAL id
  (`toolu_…`) and real name up front (the tool line reads "Bash" while the input is still streaming, then "Bash · description"), and the finalizing `tool-use`
  fold matches by `toolUseId` and updates IN PLACE — it never rewrites an
  existing `id` (guarded by agent-events.test.ts id-stability tests; verified
  e2e: same DOM node across finalize). **Background-task normalization** (`normalizeTaskSystem`) maps the SDK
  `system`/`task_started|task_progress|task_updated|task_notification` messages and
  the `background_tasks_changed` level signal into `AgentTaskEvent`s; `foldTaskEvent`
  merges them into `session.tasks` — `started` creates, `progress`/`updated` merge,
  `notification` finalizes (status + duration + `output_file` transcript path), and
  `changed` reconciles the running set (any still-`running` task absent from the live
  ids is finalized to `stopped`, so a missed finish bookend can't wedge a stuck card;
  it never resurrects a finished task; a live task never seen gets its card from the payload's
  `liveTasks` — a keeper reattach sends no `started` — while a bare id creates nothing). Out-of-order tolerant (a
  `progress` before its `started` backfills). **User prompts are echoed as a `user-message` event** emitted by `sdkSend`
  (agent-sdk.ts) — the SDK stream never repeats plain user text (its `user` messages
  only carry `tool_result` blocks), so without this event a sent prompt would never
  appear in the transcript. The fold also flips `running: true` on it so the
  interrupt/footer react before the first SDK event lands. **Pasted images** ride
  the same path: `AgentImage[]` (`{mediaType,dataBase64}`, shared/types.ts) on
  `agentSdkSend`/`AgentUserMessageEvent`/`makeUserMessage`/`RenderMessage.images`.
  **PDFs ride it too** (`application/pdf`): `shared/attachments.ts`
  `attachmentContentBlock` maps each to an `image` or `document` (base64) block, so
  `sdkSend` builds `content` as `[...blocks, text]` instead of a bare string; the echo
  carries them so the user bubble renders them (`.av-message-image`, or `PdfChip`
  for a PDF — no thumbnail). A file copied in a file manager (`text/uri-list`)
  reaches the paste event as a `File` (measured, Electron 33 / Wayland; not re-tried on 45).
- **`src/main/agent-sdk.ts`** — per-workspace SDK session manager. Owns the `query`
  object, the async-generator prompt queue, the `canUseTool` bridge (parks the call, emits
  a `permission-request` event, resolves on the renderer's `agentSdkPermissionReply`), and
  lifecycle (lazy start on first `agentSdkSend`, interrupt, `sdkStopMany` teardown on
  workspace delete). **The SDK is pure ESM — loaded via a cached dynamic `import()`, NOT a
  static import** (a static import + vite `external` emits `require()` in the CJS main
  bundle → `ERR_REQUIRE_ESM` boot crash). **`settingSources` is
  `['user','project','local']`** — the `'local'` source (`.claude/settings.local.json`)
  is where Orchestra installs EVERY per-workspace hook (auto-rename nudge, inbox
  delivery, comms-resurface, coordinator reminder, field-guide, activity spool), so
  omitting it (the pre-fix `['user','project']`) silently disabled all of them in
  structured mode — the branch never auto-renamed and peer messages never reached the
  agent. The terminal path spawns `claude` with no source restriction, so it loads all
  three by default; matching it requires `'local'`. **An inline `settings` object
  pins `crossSessionInbound: 'hold'`** (`src/shared/cross-session-inbound.ts`) so an
  unsolicited cross-session peer message can never auto-run a paid turn: any local
  Claude session can address an Orchestra agent by peer name (`ListAgents` →
  `SendMessage`) over the CLI's messaging socket, and the CLI's UNSET default is *mode
  parity* — bypass↔bypass auto-delivers, which is exactly Orchestra's configuration, so
  the receiver started a full turn on its own ($0.13 measured, #13/#25). `'hold'` parks
  it for review without letting Claude act; `'refuse'` also works but discards the
  message and is indistinguishable to the sender, so `'hold'` is the least-destructive
  supported policy (matrix in `docs/research/cross-session-inbound.md`). This does NOT
  affect `orchestra bus message`, a different channel entirely (`sdkDeliver` / PTY / inbox
  file — `SendMessage` has zero hits in `src/` code at upstream `48bdbcb`,
  positive control `sdkDeliver` 4 files; it occurs only in the explanatory
  comment beside the setting). Inline settings land in the SDK's
  highest-priority "flag settings" layer, so a stale value in the user's `settings.json`
  cannot override it and `settingSources` is untouched. `buildSdkEnv` sets
  `ORCHESTRA_BRANCH`/`KIND` **plus `ORCHESTRA_BRANCH_AUTO`/`AUTO_RENAME_COUNT`** (the
  rename-hook's gate/stage vars, from `nudgeActive(ws)`, `naming-policy.ts`), the spool-free identity
  plumbing, and **sets `ORCHESTRA_WS_ID`/`EVENTS_DIR` for every LOCAL workspace** (the SDK session owns the
  events spool, so ITS own shell lifecycle hooks (UserPromptSubmit/PreToolUse/PostToolUse/Stop) fire and write
  `submit`/`pretool`/`stop` spool lines that the tailer replays into `applyAgentEvent`). Remote/sandbox sessions
  never claim the spool (their dot comes from the container's spool tail via sandbox-manager; paused, #226).
  **Since #233 there is no agent PTY, so nothing shares the spool and there is no "drive status when a PTY
  coexists" branch** — the old spool-ownership flag, the SDK-side status drive and the pure event→spool mapper it
  used were deleted (they were already a no-op since #230; `buildSdkEnv` now returns just `{ env }`). **Identity
  is decoupled from the spool**: `buildSdkEnv` ALSO sets `ORCHESTRA_WS_ID_IDENTITY = ws.id`
  **unconditionally**, and the CLI's `resolveSelfWorkspaceId` (`cli/index.ts`) falls
  back to it when `ORCHESTRA_WS_ID` is absent — **KEPT on purpose (#378)** for a keeper born BEFORE #233, whose
  frozen env withheld `ORCHESTRA_WS_ID` while an agent PTY owned the spool (a keeper-surviving CLI keeps its env across an
  app upgrade; none was alive on the maintainer's host on 2026-10-16 — removable once that population is known empty). The spool hook (`ORCHESTRA_HOOK_SCRIPT`) gates only on
  `ORCHESTRA_WS_ID` and never reads the identity var; note `ORCHESTRA_EVENTS_DIR`
  alone can't decouple them since the hook defaults it to the same `getEventsDir()`
  path. An **coordinator** workspace
  also gets its standing brief appended to the Claude Code system prompt on a FRESH
  session (`systemPrompt: {preset:'claude_code', append: DELEGATION_BRIEF_HEAD}`, gated on
  `!ws.sdkSessionId` so a resume doesn't duplicate it). When the consume loop ends/throws, a
  `reconcileExited(wsId)` floor (kept by #233, now unconditional) self-heals a stuck `running` status dot — once the
  SDK subprocess is gone the agent cannot be `running`.
- **`src/renderer/agent-event-queue.ts`** (+ `.test.ts`) — pure RAF-batch queue; coalesces
  a frame of events and folds them in one `setState` (test asserts batched-fold ==
  sequential-fold). ~1600 events/commit under load; holds 60fps at 600+ messages.
- **`src/renderer/components/AgentView.tsx`** — always-mounted-per-workspace
  virtualized container + composer. It folds the flat `RenderMessage[]` into
  **render items** (`buildRenderItems`, now in **`src/shared/agent-render-items.ts`** so `node --test`
  drives it — #374): a run of consecutive `tool` messages becomes ONE `tool-group` item whose `rows`
  are the phone's tool lines (`{id, label, state, message}` from the shared `toolLine`), every other
  message its own item; virtualization windows over items so a whole tool run is a single measured row. **A new
  row's FIRST height measurement flushes synchronously** (setState inside
  MeasuredRow's layout effect → re-render before paint): until measured, offsets
  use `ESTIMATED_ROW_H` (72px), and letting that estimate paint made the pinned
  viewport overshoot by the error and correct a frame later — a per-new-row
  vertical bounce that read as flicker whenever a tool row landed (verified e2e:
  scrollHeight now monotonic, 0px drop while pinned; resizes of already-measured
  rows still coalesce via `scheduleMeasureFlush`). Items route
  through `ItemSlot` → `ToolGroup` (tool runs) or `AgentMessage`
  (`MessageBubble`, else a lone `ToolCard`). **Bubble time indication**: every
  message the fold mints carries `RenderMessage.at` (the stamping event's epoch
  ms; history backfill recovers the REAL time from the transcript envelope's
  `timestamp` in `agent-transcript.ts`, so reopened workspaces don't show load
  time). `buildRenderItems` computes a **turn divider** per user turn
  (`computeTurnDivider` in `src/shared/message-time.ts` + tests): wall-clock
  time, day label when the calendar day changes (Today/Yesterday/date), and the
  idle gap since the previous stamped message when ≥ 10 min. The divider rides
  INSIDE the user turn's virtualized row (rendered by `ItemSlot`,
  `.av-turn-divider`) so row heights stay a pure function of item content; each
  bubble additionally has a hover-revealed ghost timestamp
  (`.av-message-ts` in `MessageBubble`). The list **opens scrolled to the last
  message** (an `initialPin` ref force-scrolls to bottom across the async
  height-settle passes). **Follow-mode (stick-to-bottom during streaming)** is
  driven by a **`ResizeObserver` watching BOTH the translated row container AND
  the sized wrapper**, calling `pinToBottom` the instant rendered content grows
  (typewriter reveal, async row re-measure, new row) — NOT the coalesced
  `measureTick` RAF, which lagged the follow scroll ≥1 frame behind and let the
  viewport fall progressively behind fast output (the "accumulating scroll lag"
  bug). Observing the row container ALONE silently stalls follow: the scroller's
  `scrollHeight` is max(sized wrapper, overflowing rows), so when the wrapper is
  the taller of the two, content can grow — a row *below the window* measuring
  taller than its 72px estimate, or the window sliding so a tall row unmounts —
  without the row container's own box changing, firing no resize entry and no pin
  (measured in a real browser: scrollHeight 2400→2700 with the row container flat
  at 1200px opened a 300px gap with ZERO callbacks). `measureTick` does not cover
  it either — it only bumps when a MOUNTED row's measured height changes.
  `pinToBottom` uses `scrollTo({behavior:'instant'})` to override the stylesheet's
  `scroll-behavior: smooth` — a bare `scrollTop=` (or `behavior:'auto'`) would
  animate the jump and, because content grows every frame, forever chase a moving
  target. Follow-mode releases **only on a genuine user scroll-UP**: a `scrollTop`
  DECREASE vs `lastScrollTop` **that also leaves the viewport ≥24px off the
  bottom**. The decrease alone is NOT sufficient — the browser also CLAMPS
  `scrollTop` down whenever the scrollable range shrinks, firing an ordinary
  `scroll` event indistinguishable from a drag. That happens routinely: the
  composer auto-grows/shrinks as the user types or clears a draft (changing the
  LIST's `clientHeight`), and content shrinks when a tool group collapses or a
  turn ends. The old bare `cur < prev - 2` test read those clamps as a scroll-up
  and silently disengaged follow mid-stream (reproduced e2e: clearing a draft grew
  `clientHeight` 366→537 and released follow, leaving a 71px gap). The
  discriminator is WHERE the scroll landed, not merely that it moved up — a clamp
  leaves the viewport still parked at the bottom.

  **Scroll anchoring while follow is released** (reading history). History
  backfill folds the whole transcript in ONE commit, so only the bottom window
  ever mounted — everything above carries the 72px estimate. Scrolling UP mounts
  those rows for the first time; each measurement shifts every offset below it
  while `scrollTop` stays put, so the content the user is reading visibly jumped
  under the viewport (reproduced in the real app: 20–50px uncommanded shifts
  every few wheel ticks — the "random jumps down / scroll not fluid" bug). Fix:
  `onScroll` tracks an **anchor** (the item under the viewport top + its delta,
  from `layoutRef`, the per-render ids/offsets snapshot), and a dep-less
  `useLayoutEffect` restores the anchor's viewport position before paint
  whenever a commit moved the offsets — content-space shifts still happen, but
  `scrollTop` compensates in the same frame so the row stays put on screen.
  Skipped while following (the pin owns the scroll) and for hidden panes.
  `.av-message-list` sets `overflow-anchor: none` so the browser's native
  anchoring (blind to translateY-repositioned rows) can't fight the correction.

  **The anchor resolves POSITIONALLY** — `resolveAnchorIndex(ids, id, hint)`
  (`src/renderer/scroll-anchor.ts` + `.test.ts`) picks the occurrence nearest the
  index the anchor was captured at, not `ids.indexOf(id)`. This is the fix for
  "scrolling up a notch from the bottom teleports to the beginning of the
  transcript": message ids were not unique (see **Message-id uniqueness** below),
  so `indexOf` resolved the row at the bottom to its namesake at the TOP and the
  anchoring effect scrolled there — then re-anchored on the top row, stranding the
  user at the start. Uniqueness is enforced at the source now; the positional
  lookup is the belt-and-braces, since this effect writes `scrollTop` on EVERY
  commit and must never be able to lose the reading position.
  Related guard: `MeasuredRow.onHeight` ignores `h === 0` **only when the
  scroller itself has `clientHeight === 0`** — i.e. a hidden pane, whose layout
  effects still run on background store updates and would otherwise cache a
  zero for every row (poisoning the offsets and dropping the scroll position
  the user returns to). It must NOT skip zeros generally: `MessageBubble`
  returns `null` for a message with no text, no thinking and no images (a
  `block-start` whose first delta never landed), so those rows genuinely are
  0px and their zero MUST be cached. v0.5.190 shipped the broad guard and
  regressed: such rows never settled, so each kept the 72px `ESTIMATED_ROW_H`
  until it entered the window, and the estimate then collapsed 72px→0px mid
  scroll — throwing the viewport by exactly one `ESTIMATED_ROW_H` (measured:
  `shifts=1, maxShift=72px` with `scrollTop` frozen, reproducibly the same row).
  Note the stale reserve is **only observable dynamically**: inside the mounted
  window rows are always flush (row container == sum of real heights), and four
  separate static geometry checks all passed on the buggy build — see the long
  comment in `verify-scroll-anchoring.mjs` before adding a fifth. Gate:
  `scripts/verify-scroll-anchoring.mjs` — seeds a backfill-shaped transcript
  (one-shot inject), wheel-scrolls up with trusted CDP input, and asserts ZERO
  uncommanded screen-space shifts (`Δ(cy − scrollTop)` over no-wheel frame
  pairs); mutation-tested (reverting the fix yields ~6 shifts, max ~49px).

  Sibling gate for the **teleport** (as opposed to the jitter):
  `scripts/verify-scroll-dup-anchor.mjs` seeds the hibernation-wake shape — a
  duplicate-id user row near the end of a ~18000px transcript — pins to bottom,
  wheels up and asserts the largest single-frame drop in `scrollTop` stays at
  one wheel tick. Mutation-tested: restoring `ids.indexOf` drops
  17067px → 768px on frame 4, i.e. straight to the top of the transcript. NOTE
  the seeded duplicate row must be TALL: the anchor is only re-derived on scroll
  events, so a one-line bubble (~50px) is narrower than a 120px wheel tick and
  the viewport top skips over it without the teleport ever firing — the first
  version of this gate reported a clean pass against the known-buggy build.

  **Follow indicator.** `MessageList` mirrors `stickBottom` into render state
  (`following`, updated only on a real transition so the hot scroll/resize paths
  stay render-free) and shows a discreet **"Resume following" pill**
  (`.av-follow-pill`) over the bottom of the transcript whenever follow is
  released and there is output. Clicking it re-pins and re-engages — otherwise
  reachable only by dragging to the very bottom. It lives in the positioned
  `.av-list-shell` wrapper (NOT the scrolled content, which would scroll it away).
  Gate: `scripts/verify-followmode.mjs` drives the built app over CDP and asserts
  pin-during-streaming, pill show/hide, click-to-resume, and the composer-clamp
  regression; it has been mutation-tested (reverting the `onScroll` fix turns the
  two clamp guards red). Verified e2e (CDP under headless sway) against a
  positive control: baseline streamMaxGap ~6666px vs fixed 0px, with user
  scroll-up still releasing (a real wheel event leaves the viewport where the user
  put it while more text streams in).

  **Measure-loop guard: on-demand reset + per-COMMIT counting, and where the
  renderer's CPU actually goes (#198 D11 / T9).** `syncMeasurePasses` bounds the
  synchronous measure→render chain that guards React error #185
  (`MAX_SYNC_MEASURE_PASSES = 12`; a trip logs `row-measure loop guard tripped`).
  Four defects, all fixed, gated by `scripts/renderer-cpu-profile.mjs` (built
  app, headless sway, CDP; `test:renderer-cpu` (dropped, #265); 7 named clauses) and,
  for the dev-only one, by unit tests:
  (1) the per-frame counter reset was a **perpetual self-rescheduling rAF per
  mounted pane** — 62 app-rAF/s each, measured 372/s at 6 panes, even idle; it is
  now a one-shot armed by a measure pass → 0/s (`idle-raf`). The scheduler is
  `src/shared/frame-reset.ts`: `cancel()` also drops the handle, because
  StrictMode (dev, `main.tsx`) re-runs effects on the SAME refs and a stale handle
  silently killed every later reset (counter never back to 0 → false guard trips)
  — only reachable in dev, so `frame-reset.test.ts` gates it, not the rig.
  The whole circuit breaker (count per COMMIT, trip latch, frame reset) is the pure
  state machine `src/shared/measure-pass-guard.ts`; `measure-pass-guard.test.ts`
  drives a genuinely oscillating height sequence (must trip once, then stay bounded)
  plus the must-NOT-trip arms; mutants never-counts / per-row / no-latch / no-reset /
  never-armed / `>=` / perpetual-reset each redden. The rig deletes only ITS OWN
  `/tmp` files (grim → stdout, own-pid cleanup on every exit path).
  (2) the counter incremented **per row callback**, not per commit as
  `MAX_SYNC_MEASURE_PASSES`' own comment says, so ANY pane whose window holds >12
  rows tripped the guard the first time it became visible (a 13-row cold open:
  1 trip → 0) and rows past the 12th lost the synchronous first-measure path
  (`cold-guard`); it now counts one pass per render commit (`lastPassCommit`). A
  real A→B→A oscillation is still one pass per commit and still trips at 12.
  Frame-boundary resets must keep firing (`stream-guard`: 40 rows streamed across
  frames trip nothing). (3) a **second perpetual rAF**: `useTypewriter` loops
  while `!message.done`, and only `block-stop` set `done` — a turn cut off
  without one left 59 rAF/s on an idle pane forever. `turn-end` now closes the
  turn's open assistant blocks in the fold (`closeOpenBlocks`,
  `agent-events.test.ts`; rig arm `typewriter-live` control + `typewriter-idle`). In-place mutants each redden ONLY their clause: perpetual
  rAF (= master) → `idle-raf`; per-row counting → `cold-guard`; reset removed →
  `stream-guard`; turn-end not closing blocks → `typewriter-idle`.

  **Measured, and NOT what the ticket assumed:** removing the rAF loop does not
  measurably move OS CPU (renderer `/proc` 14.2% → 13.5%, series overlap), and the
  guard trips are one-off bursts, not a sustained loop. What burns CPU is the
  **infinite CSS animations of the running-turn UI**, same build, interleaved
  windows, renderer+GPU % of a core (software GL in the headless rig — absolute
  numbers overstate a real GPU, the ranking is the point): 6 running sessions with
  sidebar spinners **39.4% → 1.0%** with all animations off; one animation alone
  above the 2.2% floor: `av-shimmer` (`background-position` on a `background-clip:
  text` label — repaints text every frame) 20.5, `av-pulse` (`box-shadow`) 14.1,
  `av-spark-spin` (transform) 11.9, `cm-blink` 4.0. Any ONE running animation costs
  a 60 fps frame stream; stepping the three agent-view ones to ~12–15 fps measured
  30.1 → 17.9 (one noisy run). Rig knobs: `RCPU_AB=<css|1>` (in-page interleaved
  A/B), `RCPU_WS_STATUS=running`, per-process/thread breakdown in the JSON.
  Lowering those animations is a visual change — decision for the human, not made
  here.

  The **composer** auto-grows and accepts **pasted images**
  (`onPaste` → base64 via FileReader → thumbnail strip → sent on submit as
  `AgentImage[]`) and **pasted/dropped PDFs** (same pipeline, `isAttachableMediaType`). Slots: `PermissionDialog`, `AgentControls`, `TurnFooter`,
  **`BackgroundTasksPanel`**. A floating top-right **toggle** (`av-bgtask-toggle`,
  running-count badge) appears once `session.tasks` is non-empty and opens/closes
  the panel; the panel **stays closed by default** when a task spins up (it never
  steals the transcript view) — the toggle + badge surface the task and the user
  opens the panel on demand (`panelOpen` is fully user-owned).
- **`src/renderer/components/agent/BackgroundTasksPanel.tsx`** — the right-side
  slide-over listing the session's background tasks (Task-tool subagents, shells,
  monitors, workflows), mirroring the Claude Desktop app. Reads `session.tasks`;
  Running/Finished groups with header counts; each **card** shows title, task-type
  label, live elapsed (a 1s `setInterval`, active only while a task is running),
  `usage` tokens + tool-uses, `lastToolName`, an optional progress `summary`, and a
  **"View transcript"** button that calls `window.orchestra.agentSdkOpenTaskTranscript`
  on the task's `outputFile`. `runningTaskCount`/`totalTaskCount` helpers drive the
  toggle. CSS lives in `agent-view-theme.css` (`av-bgtask-*`; the `--av-task`
  accent-2 token). Pinned inside `.av-view` (position:absolute/inset:0) as an overlay.
  **Two SDK-reaching actions (#19)**, both taking `workspaceId` (the panel is
  otherwise a pure projection of `session`):
  - **Stop** (`av-bgtask-stop`, running cards only) → `agentSdkStopTask` →
    `sdkStopTask` → `Query.stopTask(taskId)`. The click records only a REQUEST in
    a renderer-local `stopRequested` set and the button reads **"Stopping…"**; the
    card is flipped by the CLI's own `task_notification{status:'stopped'}` OR by
    the id leaving the `background_tasks_changed` live set — both through the
    ordinary fold. So a settled card is evidence the task actually died, never
    that the button was pressed. A rejected request rolls the marker back.
  - **"Run current work in background"** (`av-bgtask-panel-foot`, shown only while
    `session.running`) → `agentSdkBackgroundTasks` → `sdkBackgroundForegroundTasks`
    → `Query.backgroundTasks()`. This is the SDK's **Ctrl+B parity**: it moves
    in-flight FOREGROUND work into the background. ⚠️ Despite the name it is **not
    a state query** — it returns `Promise<boolean>`, and at SDK 0.3.241 **no
    state-returning background-task method exists on the `Query` interface at all**
    (enumerated). Live state comes only from the organic `background_tasks_changed`
    level signal. The control is deliberately NOT gated on `session.tasks` being
    non-empty: foreground work has no card yet, which is the case it exists for.
- **Background scripts strip** — `src/renderer/components/BackgroundScripts.tsx` (+ `background-scripts.css`):
  a running Bash `run_in_background` / Monitor shows as a strip above the composer (name, last output line,
  age, « Arrêter »; a click unfolds command + output) and as `›_ N` on the sidebar row, both sidebar render paths.
  The CLI sends the whole command as `description` when the agent gave none: `scriptLabel` then shows a plain sentence + the command on one line.
  Subagents are left out. A FOREGROUND Bash (`is_backgrounded: false`) enters the strip after 10 s (`stripScripts`, `src/shared/background-scripts.ts`), never the row count (`runningScripts`).
  The window loses its tasks on every reload (a daemon restart reloads it): `syncBackgroundTasks` (`store.ts`) reads
  `agentSdkTaskList` for each row at load, every 3 s for the pane on screen, every 30 s for the other rows showing a script;
  `reconcileTasks` REMOVES (never `stopped`) a task the host lost, so a later reattach can show it again.
  The host completes its list off disk (`src/main/background-task-detail.ts`): command + real start from the
  transcript's `toolUseResult.backgroundTaskId` (a reattach stamps its own time), output tail from the CLI's `tasks/<id>.output`
  — empty for a script that writes to its own file. Rig (built app, real CLI, fake API, daemon kill):
  `pnpm run test:background-scripts`.
- **`src/shared/background-task-actions.ts`** (+ `.test.ts`, 19 tests) — the pure
  decision logic behind those actions, testable without a renderer.
  `stopButtonState(task, requested)` → `'stoppable' | 'stopping' | 'settled'`,
  where **terminal status always outranks a pending request** (so a marker can only
  ever show while the task is genuinely running); `pruneStopRequests(requested,
  tasks)` drops markers whose task settled or left the live set (returning the same
  instance when unchanged, so a `setState` can skip a render);
  `canBackgroundForegroundWork(session)` gates the Ctrl+B control on `running`.
  All three guards are mutation-tested (revert → named failures).
- **`src/renderer/components/agent/ToolGroup.tsx`** — the tool lines (#374): a run of tools is ONE
  compact block of always-visible one-line rows — the phone's glyph (`…` running / `✓` ok / red `✗`
  failed) + the phone's label (`Bash · description`, `Edit · dir/file`, `Grep · pattern`, MCP
  `server.tool`). **ONE label function**: `src/shared/tool-line.ts` (`toolLabel` / `toolState` /
  `toolLine` / `TOOL_GLYPH`) is called by the phone's `projectConversation` AND by `buildRenderItems`
  (`ToolRow = {id, label, state, message}`); the phone page script injects the same `TOOL_GLYPH`;
  `tool-line.test.ts` pins both, `agent-render-items.test.ts` proves desktop rows == phone tool lines on
  the phone's captured transcript. A row click toggles its `ToolCard` (mounted `startOpen` — the
  `startOpen` prop of `ToolCard`; open state is per-row `useState`, lost when the row scrolls out of the
  virtualized window); no « Used N tools » summary, no ±diff on a line (`describeToolRun` /
  `aggregateDiff` / `summarizeToolRun` / `diffCounts` / `fileBase` were deleted with it). State =
  « no `toolResult` ⇒ running » (the phone's rule), not the old `!result && !done` — `ToolCard`'s pending tint/status word use the same `toolState`, so a line and the card it opens never disagree; a tool whose result never arrives (hard kill, truncated backfill) shows `…` for good, on the phone too. ToolGroup's memo is `toolRowsEqual` (`tool-util.ts`: id + label + state + `toolMessageEqual`, so a result landing flips the line — unit-tested, e2e `L8`). TodoWrite stays
  standalone (`isStandaloneTool`). CSS: `.av-tool-run` (block) + `.av-tool-line*` — see
  `agent-view-design.md`. Gates: `scripts/tool-lines-render-smoke.mjs` (in `test:render` (dropped, #265)) and
  `scripts/e2e-tool-lines.sh` (built app, own headless sway; `--expect-red` on a master build).
- **`src/renderer/components/agent/*`** — `MessageBubble` (renders text via
  `MarkdownView`; a thinking block renders as `ReasoningRow`; `null` when a message has neither text nor reasoning;
  **streaming assistant text reveals via a typewriter** — `useTypewriter` +
  the pure `renderer/typewriter.ts` scheduler decouple bursty SDK arrival from
  display by revealing a growing prefix at a steady frame-paced, backlog-adaptive
  cadence, so output flows fluidly instead of snapping in chunk-by-chunk.
  **A finished block DRAINS, never snaps**: at live rates (~250 ch/s arriving vs
  the ~150 ch/s base reveal) the typewriter runs a ~80-char backlog, and the old
  `done → snap to full` rule dumped that tail in ONE frame at every block
  boundary — exactly when a tool card pops in below, the "sudden output /
  instant jump when tool cards appear" bug. Now `done` switches the scheduler to
  `FINISH_TYPEWRITER` (typewriter.ts: overflow drain from backlog 0 — ~80 chars
  over ~7 frames ≈ 115ms, still `maxCharsPerFrame`-capped) and the loop stops
  once caught up; `MarkdownView` keeps the streaming treatment (tail remend)
  until the shown prefix reaches the full text. Only messages that mount
  already-`done` (history backfill, remounted rows) render in full instantly —
  the hook captures done-at-mount (finished/user/system/error text and SSR
  render in full). The revealed prefix still goes through the block-split
  `MarkdownView` so per-frame render stays cheap. Verified e2e at the real
  operating point (28-char deltas / 120ms): backlog 72 at block-stop drained
  over 7 frames, max 24 ch/frame),
  **`MarkdownView.tsx`** (full CommonMark + GFM via **react-markdown + remark-gfm +
  remark-breaks** — tables, strikethrough, task/nested lists — replacing the former
  hand-rolled dep-free subset parser that silently dropped all of those, the "bad
  markdown reader"; fenced blocks route to `CodeBlock`. **`remark-breaks` maps a single
  newline to `<br>`**: strict CommonMark renders a soft break as a SPACE, so multi-line
  chat prose collapsed into one run-on paragraph (measured: 4 lines -> 1 `<p>`, 0 `<br>`;
  `.av-message-text` is `white-space: normal`, so nothing downstream rescued it). Plugin
  ORDER matters — `remarkGfm` runs first so table/task-list blocks parse before soft
  breaks become `<br>` nodes. Note the element overrides destructure react-markdown's
  internal `node` prop OUT before spreading onto DOM elements; spreading it emits a junk
  `node="[object Object]"` attribute on every `p`/`h*`/`ul`/`table`/... . **Streams smoothly via block-level memoization**: instead
  of re-parsing/re-reconciling the whole accumulated markdown every frame — which grows
  with message length and, past a few KB, blows the 16ms frame budget so text arrives in
  visible *blocks* — it splits the text into top-level blocks
  (`src/shared/markdown-blocks.ts`, fence-aware, `join('')===text` round-trip) via
  `partitionStreamingMarkdown`, renders each already-final block as its own memoized
  `MarkdownBlock` keyed by content (React reuses those DOM subtrees), and re-renders only
  the growing tail block per frame — bounding per-frame work to the current paragraph.
  Measured: a 15.8KB message drops from a ~22ms worst frame to ~1.7ms. Verified by the
  `__smoke__` harness's block-split equivalence checks: the `done` full render is compared
  against a plain `naive` single-pass, while the per-prefix STREAMING check compares against
  a remend-aware `naiveStreaming` reference (the same fence-aware blocks with `remend` on the
  tail that `MarkdownView` feeds react-markdown) — a plain-naive reference would falsely fail
  at any prefix ending mid-inline-marker, since the split render deliberately closes the
  dangling marker (issue #71). The check still reddens on a real token drop/dup/reorder
  (mutation-proven against `MarkdownView`).
  **Dangling inline tokens** are closed by **`remend`** (zero-dep, Apache-2.0) applied
  ONLY to the still-streaming tail block, so a half-written `**bold` / `[link` /
  `` `code `` renders formatted instead of flashing raw markers; stable blocks and
  `done` messages skip it (complete by construction). This is an INLINE-only fix —
  CommonMark already handles unterminated BLOCK constructs correctly (verified: an
  unclosed ```` ``` ```` fence and a partial GFM table both parse fine), which is why the
  common "streaming parsers break on unterminated fences" claim does not apply here.
  Note `remend` marks an unfinished link with `href="streamdown:incomplete-link"`, but
  react-markdown's protocol allowlist rejects that unknown scheme and rewrites it to an
  **empty string** before the `a` component sees it — so `isIncompleteLink` tests for a
  falsy href, and such links render as plain text until the URL arrives),
  **`CodeBlock.tsx`** (syntax highlighting via
  **Shiki** — `shiki-highlighter.ts` — not Monaco: a static highlighted-HTML surface,
  far lighter on the streaming hot path; highlights ONLY a finalized block, showing
  plain mono while `done===false` so a token delta never re-highlights),
  **`shiki-highlighter.ts`** (lazy singleton via the fine-grained `createHighlighterCore`
  + JS regex engine + **dynamically-imported** curated grammars/`github-dark`/`-light`
  themes — so none of Shiki's registry lands in the main renderer chunk; it splits into
  async chunks fetched on first highlight),
  `ToolCard`/`ToolDiff` (Edit/Write change info reconstructed from the `tool_use` **input**,
  not the plain-text `tool_result`; per-tool SVG icons in `tool-icons.tsx`; **ToolDiff
  renders a one-line summary — file path · kind · +added/−removed — NOT a full editor**.
  Monaco was removed from the app entirely: it was the heaviest thing this view mounted
  and the dominant driver of the GPU-process-crash black screen. No Diff tab in the
  Electron renderer anymore either.
  **Non-execution classification (#26 item 1)**: an errored card reads
  *denied / blocked / interrupted / cancelled* instead of a bare *failed*, decided
  STRUCTURALLY from the CLI's `tool_result_meta` sidecar — never by matching the
  result prose. The sidecar rides WRAPPER-LEVEL on the `user` message (a sibling of
  `message`, so it is never replayed to the model), is keyed by `tool_use_id`, and
  carries `non_execution_kind` (7 values) plus an optional `user_feedback` — the deny
  comment a human typed, rendered at CARD level above the body (`.av-tool-deny-feedback`)
  so every tool body shows it, not just the generic one. Normalizer:
  `indexToolResultMeta` / `toNonExecutionKind` (`agent-events.ts`), label:
  `nonExecutionLabel` (`tool-util.ts`), state: `.av-tool-nonexec` +
  `data-nonexec="<kind>"` (muted, NOT red — a denial is not a failure).
  ⚠️ `tool_result_meta` is a RUNTIME SUPERSET: 0 occurrences in `sdk.d.ts` at SDK
  0.3.241, present in CLI 2.1.241 — so the shape is hand-written from the binary's own
  zod schema, and an unknown kind degrades to `null`. It is also LIVE-STREAM ONLY:
  measured over 300 on-disk transcripts (47 carrying `tool_use_id` as a positive
  control), ZERO persist it — so `agent-transcript.ts` backfill sets the kind `null`
  and a reopened workspace correctly falls back to a plain *failed* card),
  `ReasoningRow` (the folded « Thought 5s » line), `PermissionDialog` (picks first *unanswered*
  pending request, not `pending[0]`; on reply calls `onReplied(requestId)` so the
  store clears the entry — see below), `AskUserQuestionCard` (**pages
  multi-question requests one at a time — Back/Next/step-dots — so the dialog
  never overflows the viewport; single questions render directly**),
  `AgentControls`,
  **`TurnFooter`** (slim single-row footer — cost and context-used gauge;
  token/turn-count/duration detail lives in the cost chip's tooltip; the previous
  turn's stats persist while a new turn runs). The **real-time "working"
  readout** is the sibling export **`WorkingIndicator`** — animated spark icon,
  **elapsed time counting up** from `session.turnStartedAt`, and a **live token
  estimate** from `session.liveOutputChars` (~chars/4) that ticks up and snaps to
  the exact `lastTurn.usage.outputTokens` at turn-end. It renders **inside the
  transcript, below the streaming output** (CC-desktop placement): MessageList
  mounts it inside the virtualized rows' translated container after the last
  mounted row, only when the window reaches the list end — NOT after the sized
  wrapper, whose estimate-based `totalHeight` lags typewriter growth and would
  let streamed text overlap it. A self-owned `useTick` hook
  re-renders it every second while mounted. The SDK stream carries no
  live duration/usage, so both live values are derived in the renderer — the
  duration is exact, the token count is approximate-until-close by construction),
  plus `agent-theme.ts` (a dependency-free `useAgentTheme` hook returning
  `'dark'|'light'` off the `data-agent-theme` attribute, used to pick the light/dark
  Shiki theme — formerly monaco-theme.ts, now Monaco-free).
- **`src/shared/reload-skills.ts`** (+ `.test.ts`) — pure logic behind
  `orchestra workspace reload-skills`: `parseReloadSkillsArgs` (`--all` and an explicit id
  are mutually exclusive; an unknown flag is an ERROR, not an ignored token, so a
  typo'd `--plugin` can't report a clean success for a reload that never touched
  plugins), `isPluginReloadFailure` (always false — an empty `plugins` array is
  the ~2s settings cache, not a fault), `summarizeReload` (counts skipped
  sessions explicitly, so "reloaded nothing" and "reloaded everything" don't
  print the same line) and `reloadExitCode`. Electron-free so `node --test` can
  pin the decisions a live SDK session can't cheaply demonstrate.
- **`src/shared/agent-transcript.ts`** (+ `.test.ts`) — pure converter from the on-disk
  Claude Code session JSONL to `AgentEvent[]` (**history backfill**). On-disk lines
  differ from the live stream: assistant text is finalized (no stream_events → we
  synthesize block-start/delta/stop triplets at indexes ≥100k), there are no `result`
  lines (one quiet terminal `turn-end` is appended), and `isSidechain: true` lines
  (Task-subagent transcripts) are skipped. **A user turn's `image` (and base64 PDF
  `document`, via `attachmentFromBlock`) content blocks are
  reconstructed into the `user-message`'s `images`** (Messages-API `{source:{base64}}`
  shape → `AgentImage[]`), so pasted images survive a reopen — the live echo carried
  them but the backfill formerly dropped `image` blocks, so they vanished on reload.
  **CLI-synthetic user frames are dropped, mirroring the live `isSynthetic` filter**:
  the CLI persists the wire's `isSynthetic` as the envelope's **`isMeta`** — skill-body
  expansions ("Base directory for this skill: …" + the whole SKILL.md), "Continue from
  where you left off." wake prompts, `[Image: …]` coordinate placeholders,
  `<local-command-caveat>` wrappers — and without the gate every one of them backfilled
  as a giant USER bubble a live session never showed ("skills show as messages from the
  user after an app restart", measured on a real transcript: 60 phantom bubbles).
  Tool_results on synthetic frames still flow (live-path parity), and an
  **`isCompactSummary`** line becomes a quiet `compact-boundary` notice instead of a
  wall-of-text bubble. The envelope's **`origin`** is also recovered (same shape as the
  wire's `msg.origin`, via the now-exported `originLabel`) so claude.ai/peer-originated
  turns keep their badge on reopen. Slash-command invocation frames
  (`<command-name>…`) are NOT synthetic on disk and still reconstruct as the
  `/cmd args` user bubble — same as live. **`system/local_command` lines** (a built-in
  command's output, e.g. `/recap`) become the same `command-output` notice as live
  (#341); other `system` lines (`compact_boundary`, …) are still skipped.
  `agent-sdk.ts sdkHistory(wsId)` locates the
  file (`<configDir>/projects/<mangleProjectDir(worktreePath)>/<sdkSessionId>.jsonl`,
  tail-capped at 4MB) and AgentView requests it through the
  **`shouldRequestHistory`** gate (`src/renderer/history-backfill.ts` + `.test.ts`),
  applying the result via the store's **`applyAgentHistory`** action.
- **Session DISCOVERY is SDK-backed; the transcript READ is not** (#17). Which
  session to back the view with comes from the SDK's own session index —
  `agent-sdk.ts sdkListSessionIds(ws)` wraps `listSessions()` and feeds
  `scopeSessionsToWorktree` (`src/shared/session-discovery.ts` + `.test.ts`,
  where the pure decisions live so they are testable without Electron). It
  replaced a hand-rolled newest-`.jsonl`-by-mtime scan in BOTH `sdkHistory` and
  `sdkWake`'s terminal-transcript adoption. Four measured constraints, each of
  which silently breaks something if dropped:
  - **`CLAUDE_CONFIG_DIR` must be pinned per call** (`withAccountConfigDir`).
    `ListSessionsOptions` has NO `configDir`; the SDK reads the env var,
    defaulting to `~/.claude`. Orchestra pins every workspace to an account
    (`~/.claude-mc`, `~/.claude-perso`, …) and the default dir holds nothing —
    measured, listing unpinned returned **0 for all 31** workspaces with
    transcripts. The pin is restored in a `finally`: main-process env is global,
    so a leak re-homes every later lookup. Safe despite the SDK memoizing its
    resolved home, because that memo is KEYED on the env value (a change is a
    miss, not a stale hit — verified over 60+ alternations in one process).
  - **`includeWorktrees: false`** — the SDK defaults it to **true**, walking every
    worktree of the repo. With ~24 agents in sibling worktrees of one repo that
    returned **24 sessions for a workspace owning 8**: every workspace's history
    contaminated with other agents' conversations.
  - **`includeProgrammatic: true`** (the default, pinned explicitly) — Orchestra's
    structured sessions are `sdk-ts` entrypoints, exactly what the "IDE session
    picker" spelling (`false`) filters out: measured **8 → 4**.
  - **Never filter on a session's `cwd`.** It records where the session
    ORIGINALLY ran, so a workspace PROMOTED from scratch to a worktree keeps
    transcripts whose `cwd` is the old scratch path. A `cwd === worktreePath`
    "defensive" filter deleted such a workspace's entire history; the parity
    gate caught it as `onlyScan=1`. Scoping is the query's job (`dir` +
    `includeWorktrees:false`), not a post-filter's.

  **`getSessionMessages()` is deliberately NOT used for the fold.** It returns a
  parsed conversation chain that strips envelope fields `transcriptToEvents`
  depends on — measured against transcripts that actually contain them (positive
  controls, not vacuous zeroes): **`origin` stripped 6/6** (kills the
  claude.ai/peer badge on reopen) and **`isCompactSummary` stripped 1/1** (the
  quiet `compact-boundary` notice becomes a "This session is being continued…"
  wall-of-text bubble). It does correctly drop `isMeta` frames (5 → 0), so the
  phantom-skill-bubble class is handled — but two of three envelope behaviours
  regress, so the raw JSONL read stays until the SDK preserves them.

  Runtime payload note: `SDKSessionInfo` is
  `{sessionId, summary, lastModified, fileSize, customTitle, firstPrompt,
  gitBranch, cwd, tag, createdAt}` — there is **no `mtime`**. Recency is
  `lastModified` (== on-disk mtime to within a ms). Sorting on `mtime` is a
  no-op that still passes whenever the input arrives pre-sorted, which is how it
  hides; `session-discovery.test.ts` feeds reversed input to catch exactly that.

  Parity gate: `scripts/verify-session-discovery-parity.mjs` (not in
  `pnpm run test` — needs a real multi-account home; SKIPs loudly without one).
  Measured **31 workspaces / 2 accounts / sdk=41 == scan=41, onlyScan=0,
  onlySdk=0**, with an unpinned-control of 0, and mutation-tested: reinstating
  the `cwd` filter takes it to 40/41 and FAILS.
- **`ws.sdkSessionId` has THREE states, not two** — `undefined` (never ran a
  structured session → fall back to the newest discovered session, so a
  terminal-only workspace still shows history), `''` (`sdkClear`'s explicit
  CLEARED marker → blank history AND the fallback disabled, or a remount
  resurrects the just-cleared conversation), and a uuid (resume that). The
  decision is `chooseSession()` in `shared/session-discovery.ts`; collapsing
  `''` and `undefined` into one falsy check is the specific regression its
  signature exists to prevent, and a test asserts the two DISAGREE rather than
  only that each is individually right.
  **The gate keys on `AgentSession.historyBackfilled`, NOT on message count** —
  the fix for "part of the transcript disappeared". App.tsx unmounts panes past
  `MAX_MOUNTED_PANES` (12) while the `agent:event` subscription in store.ts is
  GLOBAL and ungated, so a session keeps folding events for an UNMOUNTED
  workspace (peer delivery, `sdkWake`, a queued prompt — all start turns
  headlessly). A workspace evicted from the LRU and then handed a background turn
  therefore holds a couple of orphan messages while its real transcript still
  lives only on disk; the old `messages.length > 0 → skip` gate read those as
  "history already present" and rendered them as the WHOLE conversation, and the
  old `.then()` additionally DISCARDED the backfill whenever live messages
  existed. Now the flag lives on the session (so it survives unmount, and
  `session/clear` resets it via `emptySession`), and history is **prepended**
  (deduped by message id) rather than dropped, since everything on disk predates
  anything folded live. Verified e2e on the built app by driving the REAL LRU
  eviction (open → visit 15 workspaces → pane unmounts → background turn →
  reopen): restored 1 → 81 messages with history visible, and mutation-tested —
  reverting to the message-count gate leaves the pane at 1 message with the
  transcript gone.
- **Message-id uniqueness (`seq` is identity, not just bookkeeping).** Every
  `RenderMessage.id` the fold mints comes from `event.seq` — `user:<seq>`,
  `error:<seq>`, `notice:<seq>`, `blockMsgId` = `<sessionId>:<seq>:<index>`
  (`shared/agent-events.ts`) — and those ids are the React keys, the
  virtualizer's measured-height cache keys AND its scroll-anchor keys. Two rows
  sharing one id is therefore a *scrolling* bug, not a cosmetic one. Two sources
  used to restart the counter mid-transcript:
  - **A new `Session` object minted `ctx: {seq: 0}`.** A Session dies on every
    teardown (hibernation sweep, `sdkStop`, crashed subprocess) while the
    RENDERER's folded transcript survives — it is store state, not pane state.
    So waking a hibernated workspace and sending one message appended a second
    `user:0` to a list whose first row was already `user:0`. Fixed by
    **`seqCursors` / `cursorFor(wsId)`** (`agent-sdk.ts`): ONE cursor per
    workspace for the app's lifetime, monotonic across session restarts, never
    reset (not even on `sdkClear`), dropped only in `sdkStopMany` (delete/archive
    — hibernation goes through `sdkStopIfLive` and must KEEP the cursor). The
    no-live-session emits (`error`/`turn-end`/`session/clear`/`session/rewind`)
    draw from it too instead of hardcoding `seq: 0`.
  - **A history backfill folded on its own `{seq: 0}`**, so history's first row
    was `user:0` — colliding with the live session's first turn. Fixed with
    **`HISTORY_SEQ_BASE = 1e9`** (`shared/agent-transcript.ts`, the identity
    sibling of `HISTORY_INDEX_BASE`): `sdkHistory` bases its cursor there, so
    history ids and live ids occupy disjoint spaces by construction.

  Regression coverage: `agent-transcript.test.ts` asserts a backfill is
  internally unique AND collision-free against a live session starting at seq 0.
  Reproduced beforehand against a real 181-message hibernated transcript (one
  duplicate: `user:0` at row 0 and row 181 → anchoring jumped 13032px → 0px).
  NOTE `applyAgentHistory`'s "dedupe by message id" only ever suppressed those
  accidental collisions — history and live ids are disjoint by design, so a turn
  present in BOTH lists is caught by its own identity instead: a user row's
  `rewindId` is the transcript uuid on both sides, and `mergeHistoryIntoLive`
  (`sharedFrom`, `renderer/history-backfill.ts`) cuts the history at the
  first turn the live fold also holds — a pane opened after a headless start
  (Slack demande, spawn) used to show the first prompt twice. A turn with NO user
  row (woken by a Monitor event / background task end) or a live fold that began
  mid-turn is cut at its first shared assistant text instead: `messageId`, the API
  `msg_…` id, set on text rows from the stream's `message_start`
  (`NormalizeContext.streamMessageId`) and from the transcript line. A window that
  attached mid-block gets the missing head of the text from the disk row.
- **Skills autocomplete** — `agent-sdk.ts sdkListSkills(wsId)` scans the worktree's
  `.claude/skills/*`, the account config dir's `skills/*`, and the ENABLED plugins'
  skill dirs (project shadows user shadows plugin) for `AgentSkillInfo`
  (shared/types.ts); the Composer shows a popover when the input is a
  pure `/prefix` (Tab/Enter complete, arrows navigate, Esc dismisses). The list is
  RE-SCANNED on every popover open (generation-guarded), never cached per mount —
  a per-mount cache hid skills added or reloaded after the first `/`. The popover is
  CSS-fragile: it anchors to `.av-composer-field`, so that rule must keep
  `position:relative` and must never set `overflow:hidden` — see
  `agent-view-design.md`, where a redeclaration once clipped a correctly-rendered
  8-row popover into invisibility (the data/JS path was fine).

  **Built-ins before the first message (`main/builtin-commands.ts` + `.test.ts`).** The
  CLI's own commands (`/insights`, `/usage`…) are only reported by `session/init`, so a fresh
  composer missed them. `learnBuiltinCommands` (agent-sdk.ts, at `session/init`, never from a
  loop member: restricted skills) stores them per account config dir in
  `<ORCHESTRA_HOME>/builtin-commands.json`, minus own skills / `commands/*.md` / plugin / MCP
  names (`builtinCommandsOf`); `sdkListSkills` + `sdkListRepoSkills` append them as
  `source: 'builtin'` (desktop, phone and `orchestra agent skills`).

  **Plugin skills (`shared/plugin-skills.ts` + `.test.ts`).** Plugin skills live
  under `<configDir>/plugins/cache/<marketplace>/<plugin>/<version>/`, which is
  NEITHER plain root — so before this they reached the menu only via
  `session/init`'s `slash_commands`, i.e. not until the FIRST request started.
  Typing `/` in a fresh workspace listed no plugin skills at all, even though the
  runtime could invoke them from turn one (availability and discoverability are
  different surfaces — the skills always WORKED, only the menu lagged).
  `pluginSkillDirs(configDir)` now resolves them: `enabledPlugins` in
  `settings.json` is the gate (installed-but-disabled is skipped, so the menu
  matches what the runtime accepts), `plugins/installed_plugins.json` gives each
  `installPath` (one record per scope, all the same path — collapse to one).
  **Two layouts exist and a manifest-only reader silently misses the second:**
  mattpocock-skills declares 25 explicit `skills` paths in its manifest (its tree
  also holds `deprecated/` + `in-progress/` dirs the CLI does NOT load, so trust
  the manifest over a dir walk), while the slack plugin has no `skills` key and
  keeps 7 skills in a conventional `skills/` dir. `pluginSkillRoots` picks per
  plugin — manifest when non-empty, else scan. Measured against the live
  `~/.claude-mc`: 25 + 7 = **32**. Names are NAMESPACED `<plugin>:<skill>` to
  match what `session/init` reports, otherwise the composer's name-keyed dedup
  misses and every plugin skill appears twice once the session starts.
  Orthogonal to `orchestra workspace reload-skills --plugins`, which hot-reloads the plugin
  cache into a LIVE session; this is the cold disk scan the popover reads.
- **Composer editor** — the text surface is a CodeMirror 6 editor
  (`components/agent/CmComposer.tsx`), not a textarea: it decorates the leading
  `/skill` / `!bash` token via `shared/composer-highlight.ts` and carries VIM
  keybindings (`@replit/codemirror-vim`), ON by default and opening in INSERT.
  Esc is context-dependent (leaves vim INSERT/VISUAL, otherwise interrupts the
  turn). The `.av-composer-vim` chip in the bar is both the toggle and the mode
  readout; the preference persists via `renderer/composer-vim-pref.ts`.
  `window.__cmComposerView` is the E2E seam. All the CodeMirror/vim theming and
  keymap collisions are documented in `agent-view-design.md`.
  Its `domEventHandlers` also drop the Linux **middle-click PRIMARY-selection
  paste**: a middle click pastes text merely *selected* anywhere on the system,
  and a trackpad on `click_method=clickfinger` (Apple default) emits button 2
  for a three-finger PHYSICAL click — so resting a third finger while clicking
  silently dumped the last selection into the prompt. `mousedown` records a
  button-1 click and `paste` swallows the paste it triggers, correlated by
  timestamp via `shared/middle-click-paste.ts` (`isMiddleClickPaste`, ~2ms
  measured, 1s window); Ctrl+V/Cmd+V and the context menu are uncorrelated and
  pass through. Note the same hazard exists in the xterm terminals and is NOT
  fixed there: xterm's helper textarea is permanently focused and Chromium
  inserts the selection below the DOM, so preventDefault on the paste, on
  `beforeinput`, and on the middle-click mouse events were all measured
  ineffective (only the CodeMirror composer has a cancellable paste).
- **App-quit durability — the detached session keeper.** A LOCAL session's
  `claude` subprocess is spawned THROUGH a tiny detached daemon
  (`spawnClaudeCodeProcess: makeKeeperSpawn(wsId)` in ensureSession →
  `src/main/keeper-client.ts` → `src/keeper/index.ts`), so quitting Orchestra
  only detaches: an in-flight turn keeps running, and reopening the workspace
  lazily reattaches (`sdkAttachIfDetached`, fired from the `agentSdkHistory`
  handler) with parked permission requests redelivered by the attach
  handshake. Explicit stops (`sdkStop`, incl. its no-session path) DO kill the
  keeper + CLI. Full reference: `docs/codebase-map/session-keeper.md`; measured
  SDK semantics: `docs/spikes/keeper-findings.md`; gate:
  `scripts/verify-keeper-detach.mjs`.
- **Resume durability across reboot / internet loss.** A structured session is
  NOT a live process that survives a restart (except within the keeper's
  linger window above) — it's a *resume by id*. The SDK
  session id is captured from the stream (`consume()`) and persisted to the
  on-disk store as `ws.sdkSessionId` (types.ts); the next `sdkSend` passes
  `resume: ws.sdkSessionId` (ensureSession) with `cwd: ws.worktreePath`, so the
  same conversation continues on the same worktree. Resume is **lazy** (fires on
  the next send, not at app launch) and a turn interrupted by the cut is lost.
  On a *failed* resume, `sdkSend` clears `ws.sdkSessionId` (→ next send starts
  blank) **only when `isBadResumeError(message)` (agent-events.ts) matches** —
  i.e. the id is genuinely bad (`Session <id> not found` / `Invalid sessionId` /
  `No conversation found`, verified against `sdk.mjs`). A TRANSIENT failure
  (network loss on reboot/internet drop, 500, abort) PRESERVES the id so a later
  send resumes the same conversation. The prior rule cleared on any error but
  "directory not found", which silently discarded a good session id on exactly
  the internet-loss case (guarded by `agent-events.test.ts`).
- **Permission-mode default is `bypassPermissions`** (ensureSession + emptySession +
  AgentControls fallbacks) — parity with the terminal path's autonomous agents;
  a persisted `ws.sdkPermissionMode` still wins. **Exception: `AskUserQuestion`
  always parks for a real reply, in every mode** — the pure
  `shouldAutoApprovePermission(mode, toolName)` (agent-events.ts) excludes it from
  the bypass auto-approve path. Bypass skips approval of the agent's *actions*, not
  a question addressed to the user; auto-approving AskUserQuestion resolves the
  tool with no `answers`, so the harness returns "The user did not answer the
  questions" and the prompt appears to auto-close (guarded by
  `agent-events.test.ts`).
- **Answered permissions are cleared from the STORE, not just the dialog.**
  `sdkPermissionReply` (agent-sdk.ts) resolves the parked `canUseTool` call but
  emits NO event, so the folded `session.pendingPermissions` would otherwise
  hold the answered request until the next `turn-end` clears it. For an
  AskUserQuestion answered mid-turn, that leaves the request pending in the store
  while the turn keeps running — and `PermissionDialog`'s local `answered` set
  (a `useState`) resets whenever the dialog unmounts (e.g. leaving to the
  Resources page / no active workspace, which unmounts `AgentView` at
  App.tsx `loaded && active && …`), so the stale prompt **reappeared on return**.
  Fix: `PermissionSlot` passes `onReplied` → the store's `resolveAgentPermission`
  action (store.ts) folds `clearPendingPermission` immediately, making the clear
  durable across remounts (the store is the source of truth). Verified with a
  discriminating CDP mutation test (inject AskUserQuestion → answer → unmount via
  Resources → remount: modal must NOT reappear and `pendingPermissions` must be 0).
- **Parked-prompt status dot** — when `makeCanUseTool` (agent-sdk.ts) parks ANY
  interactive tool call (AskUserQuestion, or an allow/deny permission prompt in a
  non-bypass mode) it calls `fireNeedsInput(wsId)` (activity.ts) to flip the
  sidebar dot to `waiting` (orange) + raise the "needs input" toast/chime,
  matching Claude Code's `Notification` hook. The park event is
  `emit()`ed directly from `makeCanUseTool`, and the SDK subprocess's own Claude
  Code `Notification` hook does NOT fire for a programmatic `canUseTool` park
  (verified e2e: the dot stuck `running` with a pending
  permission). So `fireNeedsInput` here is the sole driver of the parked-question
  dot. The parked promise is wrapped so EVERY exit (renderer reply via
  `sdkPermissionReply`, interrupt-abort, or the turn-end sweep in `consume()`)
  calls `resumeRunning(wsId)` — a guarded `waiting → running` flip (no-op unless
  currently `waiting`, so it never resurrects an idle/stopped session).
- **Answerable dialogs & elicitations (#21)** — two MORE ways a live session
  blocks on the human, both of which used to hang it silently. Wired at the SAME
  single `query()` site as `canUseTool` (agent-sdk.ts), parked in their own maps,
  and rendered by the SAME slot.
  - **`onUserDialog`** — the CLI asks the host to render a blocking dialog
    (`request_user_dialog`). Bridge: `makeOnUserDialog` (agent-sdk.ts) → parks in
    `session.pendingDialogs` → emits `makeUserDialogRequest` →
    `AgentUserDialogRequestEvent`.
    **`supportedDialogKinds` is a HARD OPT-IN, not a hint:** the CLI fails closed
    and emits NOTHING for a kind not declared there, so wiring the callback alone
    is a green build with a dead feature. Orchestra declares
    `SUPPORTED_DIALOG_KINDS = ['refusal_fallback_prompt']` (agent-sdk.ts) — the
    one kind SDK 0.3.241's d.ts names. Passing a non-empty list WITHOUT the
    callback throws at option intake, so the two are set together.
    **An undeclared kind is left UNANSWERED (`Promise<null>`), never
    `cancelled`** — `cancelled` is a REAL settlement (the CLI treats it as the
    user dismissing the dialog and applies its default), so auto-cancelling would
    settle a dialog another attached client may be the declared renderer for.
    (sdk.d.ts contradicts itself here — the `UserDialogRequest` doc says answer
    unrecognized kinds `cancelled`, the wire-protocol comment on
    `SDKControlRequestUserDialogRequest` says never do that. We follow the
    wire-protocol one; ratified as ledger #49 D21-1.)
  - **`onElicitation`** — an MCP server asks the user for input. Bridge:
    `makeOnElicitation` → `session.pendingElicitations` → `makeElicitationRequest`
    → `AgentElicitationRequestEvent`. No opt-in list; without the callback the SDK
    AUTO-DECLINES, which was the silent failure. `mode` is optional on the SDK
    type and NORMALIZED at the boundary (`url` present ⇒ `'url'`, else `'form'`).
  - **One queue, one slot.** All three answerables fold into
    `AgentSession.pendingAnswerables` (agent-events.ts) in ARRIVAL order, so a
    dialog landing mid-permission QUEUES instead of stacking a rival modal.
    Permissions stay in `pendingPermissions` too (unchanged for existing callers);
    both lists are cleared by the same events so they cannot drift.
    **De-dupe and clear match the (kind, requestId) PAIR, not the id alone** — the
    SDK keys each control-request channel independently, so one id can be live as
    two different kinds; de-duping by id would swallow a card and leave its
    callback parked forever (`clearPendingAnswerable`, unit-tested).
  - **Replies** route through ONE channel, `agentSdkAnswerableReply(wsId,
    requestId, {kind, reply})` → `sdkAnswerableReply` (agent-sdk.ts), which
    dispatches on `kind` to the right parked map (permission delegates to
    `sdkPermissionReply`, keeping one implementation). Reply shapes mirror the SDK:
    `UserDialogResult` (`completed`+`result` / `cancelled`) and MCP `ElicitResult`
    (`accept`+`content` / `decline` / `cancel`). `ElicitResult.content` is flat
    primitives only — `AgentElicitationValue = string|number|boolean|string[]`,
    NOT `unknown`.
  - **Both drive the status dot** exactly like a permission: the bridges call
    `fireNeedsInput` on park and `resumeRunning` on every exit — without which the
    dot reads `running` (green) while the agent is in fact blocked.
  - **`consume()`'s turn-end sweep** resolves stragglers in all three maps
    (`cancelled` / `cancel`), since a turn cannot end with one still parked.
  - **UI**: `UserDialogCard.tsx` + `ElicitationCard.tsx`, rendered by
    `PermissionDialog` (the unified slot) inside the existing
    `.av-permission-backdrop`. The dialog card renders its payload
    **GENERICALLY** — `dialogKind` is an OPEN union and `payload` is opaque, so it
    probes conventional keys (`userDialog.ts`: title/message/options, both string
    and `{value,label}` encodings) and falls back to the humanized kind + raw
    payload rather than a blank card. That is what makes `SUPPORTED_DIALOG_KINDS`
    safe to grow without new UI. Elicitation schema→fields lives in
    `src/shared/elicitation-form.ts` (unit-tested: hostile-schema degradation,
    required-boolean-`false`-is-an-answer, blank-is-not-zero numeric coercion).
    Gate: `scripts/answerable-cards-render-smoke.mjs` (chained into
    `test:render` (dropped, #265)), mutation-tested on the dismiss-must-not-accept,
    required-field-gate and `rel=noreferrer` guards.
  - **Wiring gate — `scripts/verify-answerable-wiring.mjs`** (`pnpm run
    test:wiring`, also chained into `test:render` (dropped, #265); issue #50). The render smoke
    proves the CARDS draw; nothing proved they are still REACHED. Deleting
    `onElicitation: makeOnElicitation(session)` from the `query()` launch site
    (`agent-sdk.ts:1229-1231`) was **measured** to leave both standing
    instruments green — `npx tsc --noEmit` RC=0 with zero error lines (every
    option on that bag is optional in the SDK's type) and `pnpm run test`
    1000/1012 passing, 0 fail (the unit suite never builds the options object;
    it exercises the fold, normalizers and reply mappers, all of which keep
    working while the callback feeding them is no longer passed). So this
    harness bundles the real `agent-sdk.ts` (only `electron` stubbed), drives
    the real `ensureSession` via the exported `sdkSend`, and captures the actual
    options bag through the module's own `__setQueryFactoryForTests` seam —
    asserting the **object**, never the text, because a grep passes on a build
    where the identifier survives only in a comment. Beyond presence it invokes
    the captured callbacks and follows the round trip (callback → an
    `elicitation-request` / `user-dialog-request` card on
    `platform.broadcast('agent:event')` → `sdkAnswerableReply` settles the
    parked promise → correct `ElicitResult` / `UserDialogResult` shape), so a
    present-but-inert callback fails too. All three options are one unit.
    `supportedDialogKinds` is checked by **CONTENT on two axes**, never
    cardinality: (a) set-equality with the bridge's own `SUPPORTED_DIALOG_KINDS`
    guard list (a kind declared-but-not-handled is rejected by the `includes()`
    guard at `agent-sdk.ts:755` and left unanswered — the repo calls that "worse
    than not declaring it"), and (b) every declared kind is one the **vendor
    `sdk.d.ts` documents** — an anchor OUTSIDE the file under test. (b) is not
    redundant: (a) alone is a tautology at one remove, since both sides derive
    from the same constant, so rewriting it to a bogus kind moves them together
    and equality still holds (measured — it passed an equality-only version
    while the feature was fully broken, the CLI failing closed on the unknown
    kind). Both **workspace kinds** are driven — a local workspace (the wiring
    above) and a `host.kind==='sandbox'` one. Sandbox agents are **PAUSED**
    (#226, pending #220 — see [sandbox-transport.md](sandbox-transport.md) § PAUSED): `ensureSession`
    refuses them before `query()`, so the sandbox arm asserts the REFUSAL — `sdkSend`
    throws naming the pause + `#220`, an error row is broadcast, `query()` is never
    reached — instead of the old remote wiring (`cwd === '/workspace'`). **Accepted
    gap until #220:** the `remote` option spread at the launch site is unreachable,
    hence ungated.
    **Proven to fail** — six mutations each applied to source and watched go RED
    (RC=1): the three options deleted individually; `SUPPORTED_DIALOG_KINDS`
    set to a bogus kind; a declared-but-not-handled kind appended; and the
    wiring gated behind `!remote`. Plus two harness controls: hiding the vendor
    `sdk.d.ts` fails loudly rather than going vacuous, and an innocent
    `makeOnElicitation` → `buildElicitationBridge` rename stays GREEN (it
    asserts the object, not the text). Runs against a mkdtemp userData +
    seeded `store.json` + its own `$ORCHESTRA_HOME`, and the seeded account's
    `configDir` is a SCRATCH dir under that tmp — never the invoker's live
    `$CLAUDE_CONFIG_DIR` (the bundle's account-inheritance sync strips a live dir it is
    pointed at: incident 2026-09-30, fixed on master `786d9d30`). No login needed
    (`query()` is the injected fake).
- **`AvMenu`** (`components/agent/AvMenu.tsx`) — the custom dropdown replacing native
  selects in AgentControls (portalled glass panel; see agent-view-design.md).
- **`EffortSlider`** (`components/agent/EffortSlider.tsx`, pure logic in
  `effort-util.ts` + tests) — the deck bar's reasoning-effort control, modeled
  on the Claude Code desktop popover: ghost trigger (gauge icon + level label)
  → portalled glass panel ("Effort <Level>", Faster/Smarter, a five-stop
  low→max slider). The thumb tracks the pointer 1:1 while dragging
  (`.av-effort-dragging` kills the CSS transition) and snaps to the nearest
  stop with a short ease on release/click; header + description preview the
  would-be level during the drag, and the choice commits on release only.
  Keyboard: `role="slider"`, arrows/Home/End. The value shown is **`ws.sdkEffort`**
  (persisted like `sdkPermissionMode`), else `AgentSession.effort` — what the live CLI APPLIES — else
  `defaultEffortFor(model)` (`medium` for the current models, `high` / `xhigh` for the older ones listed there).
  `init` carries no effort, so `refreshAppliedEffort` (agent-sdk.ts) reads the CLI's undeclared `getSettings()`
  (`applied.effort`; local, 0.3–10 ms, 3 s cap, silent on a CLI without it) at the first init, after a model / effort
  switch and after any built-in slash command, and emits `session/update {effort}` (re-emitted at every init, for a window
  opened under a living daemon). A typed `/effort` (`isEffortCommand` on the turn's input) thus moves the slider, and
  re-pins `ws.sdkEffort` when one was pinned. `null` = the model takes no effort (Haiku 4.5): no slider (`shownEffort`).
  `sdkSetEffort(wsId, effort)` (agent-sdk.ts) persists + live-applies via the
  SDK's `applyFlagSettings({effortLevel})` (accepts `'max'`, which CC's own
  settings file can't persist — Orchestra's store can, and `ensureSession`
  re-applies it at start via `options.effort`). Unsupported levels are silently
  downgraded per model by the CLI, so the slider always offers all five. CSS:
  `av-effort-*` in agent-view-theme.css (raw dark-glass — portalled outside
  `.av-view`), blur killed in agent-view-flat.css.
- **Fast mode** (`.av-fast-toggle` in `AgentControls`) — shown only when the LIVE row covering the model says
  `supportsFastMode` (per account; the static fallback never does). `agentSdkSetFastMode` / `orchestra agent fast-mode`
  → `sdkSetFastMode` persists `ws.sdkFastMode` and sends `applyFlagSettings({fastMode})`; a start passes it in `settings`.
  `/fast` is refused in an SDK session, so this is the only way in. What is really served comes back per turn on init
  (`fast_mode_state` / `_disabled_reason` → `AgentSession.fastModeState` / `fastModeReason`) and words the tooltip
  (`fastModeTitle`). Never on by default (billed higher), and a model switch turns it off: the opt-in is for one model.
- **`model-util.ts`** (`components/agent/`, + tests in `agent-components.test.ts`) —
  pure, React-free model-switcher data/logic so `node --test` can exercise it.
  **The switcher's list is DYNAMIC**: `AgentControls` fetches the live runtime
  list via **`agentModels`** (`agent:models` → `sdkListModels(wsId)` in
  agent-sdk.ts — the Agent SDK's `query.supportedModels()`, the same source as
  Claude Code's `/model` picker, cached in-memory per ACCOUNT config dir +
  CLI VERSION; `[]` = unknown). The list follows the `claude` on PATH NOW
  (`currentClaudeRuntime` → `claudeBinaryVersion` in `claude-binary.ts`, `claude --version` memoized by realpath+mtime): a
  live session is trusted only when its `system/init` `claude_code_version`
  (`Session.cliVersion`) matches, else the current binary is probed with a
  throwaway handshake-only query (`probeRuntimeModels`). `sdkSetModel` restarts
  (conversation kept) a session whose older runtime can't serve the pick like
  the current one (`runtimeServesLikeCurrent`, `src/shared/cli-runtime.ts` —
  e.g. 2.1.278 maps `opus[1m]` to Opus 5, 2.1.280 to Opus 5.5). New models
  therefore appear without an Orchestra release. Live rows trust their own
  `resolvedModel` over the static `MODEL_ALIASES` in `choiceCovers`. **`EXTRA_MODEL_CHOICES`** covers the
  inverse case — models DELISTED from `supportedModels()` but still served by
  the API (**Opus 5.5** and **Sonnet 5.5** since CLI 2.1.354 — `opus` / `sonnet` now mean the 5.6 models, both 5.5 ids
  still answer under their own identity, measured 2026-12-22; **Opus 5** since CLI 2.1.280, **Fable 5.1** and **Haiku 4.5** since CLI 2.1.355, **Opus 4.8** and **Fable 5**: absent from the live list, yet
  `--model claude-opus-4-8` / `--model claude-fable-5` exit 0 under their own
  `canonicalModel` — Opus 4.8 measured 2026-09-10, Fable 5 measured 2026-09-14;
  the short aliases `opus-4-8` / `fable-5` are rejected, only the full wire id
  works). Those are appended to the live rows, gated on `choiceCovers` so a
  relisted model is never duplicated. Adding a card to `MODEL_CHOICES` ALONE is invisible in
  practice, since the live list wins verbatim once any session inits. `modelChoicesFrom(models)`
  maps the wire rows (`AgentModelInfo {value, resolvedModel?, displayName,
  description}`) to `ModelChoice`s and falls back to the static
  `MODEL_CHOICES` (**Fable 5.2 / 5.1 / 5, Opus 5.6 / 5.5 / 5 / 4.8, Sonnet 5.6 / 5.5 / 5, Haiku 5.5 / 4.5**; canonical
  aliases, never date-suffixed) when no session has answered yet this app run.
  **Labels are re-derived, not taken from the wire**: `versionedLabel(row)`
  renders the VERSIONED, context-free name — the runtime's `displayName` is the
  bare family ("Opus", "Fable") or carries a parenthetical ("Opus (1M
  context)"), so the label comes from the description's leading segment ("Opus 5
  with 1M context · …" → `Opus 5`), falling back to `resolvedModel`
  (`claude-opus-5[1m]` → `Opus 5`; a date snapshot like
  `claude-haiku-4-5-20251001` → `Haiku 4.5`) and finally to a
  parenthetical-stripped `displayName`. The `default` row keeps its wire label
  ("Default (recommended)") since that IS its meaning. `describeLiveModel`
  likewise never appends "· 1M context" — the context size lives in the
  description line only.
  `choiceCovers(choice, model)` decides which card a concrete model string
  belongs to via `modelKey()` (strip `[1m]`-style suffix + resolve alias)
  applied to **both** sides — normalizing only the incoming model was the
  v0.5.165 bug (an explicit `claude-opus-5` never matched rows resolving to
  `claude-opus-5[1m]`, so a redundant "Account default model" card was prepended
  and checkmarked). `AgentControls` highlights the covering card (preferring a
  non-`default` row, since the live list's "Default (recommended)" row resolves
  to the same id as its family row) and zips choices with `MODEL_FAMILY_ICONS`
  (substring match on fable/mythos/opus/sonnet/haiku, so post-build models get
  their family icon). `describeLiveModel(id, choices?)` renders a model no card
  covers into a friendly `{label, description}`: strips the bracketed context
  suffix (`[1m]`/`[200k]` → "· 1M context"), maps Claude Code short aliases,
  and reuses the matching card's label. Unknown ids fall back to the raw
  string, prepended as a verbatim card.
- **Default model in the switcher (pre-session).** Before a turn starts
  there's no `session.model`; rather than an opaque placeholder, `AgentControls`
  fetches the model a fresh session *will* run on via **`agentSdkDefaultModel`**
  (`agent:sdkDefaultModel` → `sdkDefaultModel(wsId)` in agent-sdk.ts) and shows it
  (through `describeLiveModel`). Both it and the session-start `model` option in
  `startAgentSdk` call **`resolveLaunchModel(ws.model, store.getModelDefaults())`**
  (`src/shared/model-defaults.ts`): `ws.model` wins, an absent one (legacy) follows
  the user's *workspace default model*, and the `default` marker means no pin
  (account default → `''` placeholder). Neither consults Claude Code's
  `settings.json`, so the pre-session badge matches what will
  actually run. **Display precedence
  gates on `session.sessionId`** (`effectiveModel` in model-util.ts): a folded
  session's model/permissionMode count only once `session/init` actually landed —
  a history-backfilled session (reopened workspace, no live subprocess) folds
  from `emptySession` with placeholder `model:''` / `permissionMode:bypass`, and
  `session?.model ?? wsModel` never falls through `''`, so those placeholders
  used to mask a freshly-picked `ws.model`/mode (selection looked like a no-op —
  the v0.5.153 bug, fixed v0.5.154, e2e-proven via `__injectAgentEvent`).
- New IPC: `agentSdkSetEffort` (`agent:sdkSetEffort`), `agentSdkSetFastMode` (`agent:sdkSetFastMode`), `agentSdkHistory` (`agent:sdkHistory`), `agentSdkDefaultModel`
  (`agent:sdkDefaultModel`), `agentSkills` (`agent:skills`),
  `agentSdkOpenTaskTranscript` (`agent:sdkOpenTaskTranscript`) — opens a finished
  task's `output_file` transcript with the OS handler (`platform.openPath`, guarded
  to a real file; returns `false` when missing).
- **`agent-sdk.ts` sets `agentProgressSummaries: true`** in the `query` options so
  the SDK emits one-line `task_progress.summary` strings for running subagents
  (drives the card summary line; fork reuses the subagent's model + prompt cache,
  ~free). The `task_started`/`task_progress`/`task_notification` heartbeats fire
  regardless; this only adds the human-readable summary.
- **`session/update` event** — `sdkSetModel`/`sdkSetPermissionMode` emit it so the
  folded `session.model`/`permissionMode` (otherwise set only once by `session/init`)
  reflect a live switch; without it the AvMenu trigger snapped back to the init value
  on a running session. `refreshAppliedEffort` uses it for `session.effort`.
- **CSS** — three cascade layers imported in `main.tsx`: `agent-view-defaults.css` (A3
  structural) → `agent-view-structure.css` (A2 layout) → `agent-view-theme.css` (A5 design
  system, wins). Reference: `agent-view-design.md`.


**The gauge's render decision is PURE — `describeContextGauge()`** in
`context-usage.ts` returns `{label, level, fillPct, title, source}` (or null),
and `ContextGauge` renders it with NO conditionals of its own. This is
structural, not stylistic: the visibility decision used to live in the
component, where `node --test` cannot reach it (the strip-types runner does not
transform JSX), so reverting the null-window branch left all 844 unit tests
GREEN while the gauge vanished in the built app. If you find yourself adding a
conditional to the component, put it in `describeContextGauge` instead.

**Renderer-level gate — `scripts/context-gauge-render-smoke.mjs`** (`pnpm run
test:render`). The unit suite CANNOT see the gauge's own render logic: re-adding
a `if (!window) return null` early return to `ContextGauge` — reverting the exact
behaviour the detached-session spec depends on — leaves all 844 unit tests GREEN,
because the behaviour lives in a React component `node --test` never renders
(JSX is not transformed by the strip-types runner). That regression was caught
only by driving the built app. This harness bundles the real component with
esbuild, renders it to static HTML, and fails on that mutation (RC=1).

BOTH layers are needed, and the mutation matrix shows why — neither alone
closes the hole:

| Mutation | Unit suite | Render smoke |
|---|---|---|
| null-window returns nothing (in `describeContextGauge`) | **3 fail** | fail |
| a hide-branch re-added to the **component** | **853 pass, 0 fail** | **fail** |

A decision moved into pure code is gated by the unit seam; a decision that
creeps back into the component is caught only by rendering it. It also
pins the threshold styling, the >100% unclamped number vs the clamped bar, and
`data-context-source` for every source.

## Control requests hold the next prompt (#317)

**Rule: a control request to a live CLI holds that session's NEXT prompt until it settles.** The CLI does
not ingest a user message (no transcript line, no `/v1/messages`) while one is in flight, so a slow request
looks like a dead workspace. The 3 s/5 s `Promise.race` timeouts on our side do not help: they stop
Orchestra from waiting, not the CLI.

Measured on the real session path, fake API, every network channel slowed 20 s after turn 1
(`node scripts/session-budget/turn-boundary.mjs --matrix`, CLI 2.1.291):

| Request at turn end | Turn 2 waited | Verdict |
|---|---|---|
| `getContextUsage()` | 39.9 s (57 `count_tokens`) | HOLDS — removed (#176 boot, #317 turn end) |
| `reconnectMcpServer()` / `toggleMcpServer()` | 19.9 s (= the server's init) | HOLDS — user-initiated only (McpPopover) |
| `supportedModels()` / `mcpServerStatus()` / `reloadPlugins()` | < 0.1 s | UNSLOWED: answered locally in 1-32 ms, so this world never tested them |
| `getSettings()` (CLI 2.1.355) | < 0.1 s | UNSLOWED: 1 ms, no network request at all — allowed automatically (`refreshAppliedEffort`) |

Consequences:
- **Never send one automatically** (turn end, boot, timer, watcher) unless it is proven local and fast.
  `src/main/control-request-sites.test.ts` fails on any control-request call site whose enclosing function
  is not on its allowlist; add one only with a matrix row.
- A user-initiated one (MCP reconnect/toggle) still delays the prompt typed right after it — by design today,
  but that is the cost.
- The field symptom is a turn that ended normally followed by a prompt that never starts; the session debug
  log shows the request's traffic (e.g. a `count_tokens` burst) and no `/v1/messages`. A restart within
  `RESTART_STALL_MS` of that prompt is refused ("The agent is working").

## The SDK pin (0.3.355)

`package.json` pins `@anthropic-ai/claude-agent-sdk`; the sessions run the user's own `claude`, so the pin only sets the wire
client. Bumping it, check:
- **Takeover**: after an update the new SDK reattaches to CLIs the old one started (keeper). Measured 0.3.241 → 0.3.355 on CLI
  2.1.355: same session, memory kept, `getSettings` / `applyFlagSettings` / `setModel` / interrupt answered.
- **Undeclared methods** we call (`getSettings`, `enableRemoteControl`, `mcpAuthenticate`, `request`):
  `src/main/sdk-undeclared-methods.test.ts` fails when one is gone.
- **argv shape**: since 0.3.295 every option is ONE argument (`--effort=low`) — a rig reading a live argv must accept both.
- `settingsDelivery: 'argv'` is pinned: the future default `'initialize'` makes a CLI older than 2.1.327 exit at startup.
- **Late stdin end**: a stop mid-turn ends stdin only once the turn has unwound. `sdkClear` therefore kills the old keeper
  itself; without it, a send right after `/clear` reattached to the old CLI (measured with a TERM-ignoring PreToolUse hook:
  the cleared conversation came back in 1 of 3 rounds, 0 of 8 with the kill).

## Context gauge sourcing (issue #15)

The gauge has THREE possible sources, normalized to one shape by the pure
`src/shared/context-usage.ts` (unit-tested in `context-usage.test.ts`, 20 tests;
the breakdown lists it also normalizes are covered by `context-breakdown.test.ts`,
25 tests):

| Source | Producer | Shape | When |
|---|---|---|---|
| `live` | `Query.getContextUsage()` | camelCase, `isDeferred` flags | live SDK session |
| `context-command` | `context_usage` on a `/context` result | snake_case, `kind` enum | user runs `/context` |
| `transcript` | `activity.ts computeContextTokens` / history replay | bare token count | no live Query |
| `turn-end` | `AgentTurnEndEvent` fields (inferred) | tokens + sometimes a window | last resort |

**Provenance is readable, not inferred.** Every reading carries
`ContextUsage.source`, `resolveContextUsage` (context-usage.ts) makes the ONE
sourcing decision and tags which producer won, and the rendered gauge carries
`data-context-source`. A driver can therefore assert WHICH path fed the gauge —
necessary because a fabricated turn-end and a real live reading can render the
same number, so the value alone proves nothing. Readable three ways:
`window.__readAgentSession(wsId).contextUsage.source` (emitted readings),
the `data-context-source` DOM attribute (the RESOLVED source, incl. `turn-end`),
or `resolveContextUsage()` directly in a unit test.

- **No automatic live read (#176, #317).** Orchestra never calls
  `session.q.getContextUsage()`: the CLI answers it with a `count_tokens` burst
  (~50-90 calls on a heavy repo) and holds the NEXT prompt until the burst ends.
  At boot it wedged metarepo first turns (#176); at turn end it wedged the
  following turn (#317, rig `scripts/session-budget/turn-boundary.mjs`, mutant
  `turn-end-context-read`). A live session's gauge therefore resolves from the
  turn-end tier (last API call's usage + `modelUsage` window); the breakdown
  panel appears once the user runs `/context`.
- **Bonus — `/context`.** `normalizeSdkMessage`'s `assistant` case lifts the
  top-level `context_usage` the CLI stamps on the synthetic `/context` message
  (`agent-events.ts:567`). Verified emitted at CLI 2.1.234; costs zero API calls.
- **Fallback — transcript.** Two places, for two different surfaces:
  `computeContextTokens` still drives the SIDEBAR badge over `agent:context`
  (unchanged); and `transcriptToEvents` seeds the STRUCTURED VIEW's gauge by
  accumulating the newest main-chain assistant line's `input + cache_creation +
  cache_read` during history replay (`agent-transcript.ts`, via the pure
  `transcriptContextTokens`) and appending one `session/context` event tagged
  `transcript`. Sidechain lines are excluded and a compaction boundary resets
  the accumulator, mirroring the on-disk recompute. Without this seed a
  history/detached session rendered NO gauge at all: its synthetic terminal
  turn-end carries `usage: null` and there is no live Query to ask.

**Render trigger is PANE MOUNT for both paths** (spec, issue #15): a live Query
renders immediately at mount without waiting for a turn-end, then refreshes
after each turn; a session with no live Query renders the transcript seed at
mount. `StripStats` therefore no longer returns null when `lastTurn` is absent,
and `ContextGauge` no longer requires a caller-supplied WINDOW.

**The transcript fallback NEVER invents a window** (audit ruling, final). A
percentage computed against a window nobody chose is a fabricated number, and a
confidently wrong percentage is worse than none — nobody re-checks a figure that
looks plausible. So `transcriptContextWindow(model)` returns a window ONLY for a
model id explicitly carrying `[1m]` (a positive statement about the window, not
an assumption); everything else returns null and the gauge renders the ABSOLUTE
TOKEN COUNT ("503k used"), which is true.

Measured, which is why this is not a judgement call:
- The transcript records no window at all: `message.context_management` is
  ABSENT on all 1,543 main-chain assistant lines scanned across the largest real
  local transcripts.
- `message.model` carries only the BASE id (`claude-opus-4-8`), never the `[1m]`
  alias — so an earlier "derive a default" implementation reported **251%** on a
  real 1M session that was actually 50% full.
- 17 of 29 workspaces in the real store have NO model set at all, so a default
  would be pure guesswork for most of them.

`sdkHistory` still passes `ws.model` into `transcriptToEvents`, because the
WORKSPACE record is the only place the `[1m]` alias survives (`opus[1m]`,
`claude-fable-5[1m]` are live values) — that is how a genuine 1M session gets a
real 50% instead of a token count.

**A transcript ending in a compaction boundary reports 0, not nothing.** Found
by replaying a real 2159-line transcript whose last boundary sat 19 lines from
EOF with no assistant turn after it: the accumulator correctly reset, then
nothing re-seeded it, so a real detached pane rendered a BLANK gauge. It now
emits a 0 reading — the app's existing "context was reset" sentinel
(`activity.ts resetContext`) — which the gauge renders as a real 0%.

This is an ASSUMED window, and the distinction is preserved rather than hidden:
such readings stay tagged `transcript`, so any live reading supersedes them the
moment a real session attaches. A model whose true window is neither 200k nor 1M
would render a wrong percentage here — which is precisely why the live source
exists and outranks it.

Two traps the normalizer encodes, both with regression tests:
- **Deferred categories are excluded from usage math.** Summing every category
  row overstates usage badly (the verified capture sums 267,809 against a 200K
  window — a >100% gauge on a session that is 37% full). The headline number
  always comes from the producer's own total, never from summing rows;
  `usedTokens()` exists for breakdown renderers and skips `deferred`/`free`.
- **Precedence, not recency.** `isMoreAuthoritative` stops the transcript
  recompute (which fires on every posttool) from clobbering the CLI's exact
  figure seconds after it lands. A stale live reading yields after `STALE_MS`
  (60s) so a dead SDK session cannot freeze the gauge forever.

The gauge no longer clamps its NUMBER at 100% (an over-limit session reads past
it — the state the gauge exists to warn about); only the bar fill is clamped.

### Context breakdown panel (issue #16)

Clicking the gauge opens a popover answering "what is filling my window?".

- **Normalized data.** `ContextUsage` carries four OPTIONAL detail lists beside
  `categories`: `memoryFiles`, `mcpTools`, `skills`, `agents`
  (`context-usage.ts`). Both adapters populate them, which needs more than a key
  alias — the two wire shapes genuinely diverge: `/context` sends `skills` as a
  FLAT ARRAY while `getContextUsage()` sends an OBJECT (`{totalSkills,
  includedSkills, tokens, skillFrontmatter[]}`) with the rows nested under
  `skillFrontmatter`, and `agents` alternates `agent_type`/`agentType`.
  `mapSkills` (`context-usage.ts:295`) sniffs the shape; `mapRows` DROPS rows
  missing a required field rather than defaulting them, so a token-less row
  never renders a measured-looking `0`. A list whose rows all fail to parse
  becomes `undefined`; an EMPTY producer list stays `[]` (issue #31 — `agents: []`
  means "asked, none configured", which is a different fact from an omitted key,
  though no renderer branches on it today).
- **`pluginName` is read off the WIRE, not the `.d.ts`** (issue #31). Plugin
  skill rows carry it (23 of 50 on a live CLI 2.1.241 capture) while sdk.d.ts
  0.3.241 does not declare it, so an adapter typed from the declarations drops
  the only disambiguator between same-named skills from different plugins. It
  now survives normalization and renders as the skills row's meta.
  `ContextBreakdown` REUSES `ContextSkill`/`ContextMemoryFile`/`ContextAgent`
  instead of re-declaring rows inline — the inline copies are how the field was
  lost, since a duplicated row type silently drops whatever the source gains.
- **Render model.** `src/shared/context-breakdown.ts` (pure, unit-tested):
  `buildContextBreakdown` (`:126`) returns ordered `used`/`deferred` rows + the
  `free` row + the four detail lists, or **`null`** when there is nothing to
  show — one null check for the renderer instead of five empty-list checks,
  which is how an empty panel ships. `groupMcpToolsByServer` (`:87`) aggregates
  tools per server (a user reads "which server costs me", not which of its 40
  tools); nameless servers collapse into one `unknown` bucket. `truncateList`
  backs the "+N more" tail (5 rows per list). Zero-token category rows are
  hidden (the SDK's own docs say renderers typically do).
- **`percentOfWindow` is a share of `maxTokens`, not of the summed rows** — so
  the used rows deliberately do NOT total 100%, and `usedTotal` is the legend's
  own arithmetic while the headline number stays the producer's `totalTokens`.
- **Graceful degradation is gated on CONTENT, not `source`.** `hasBreakdown`
  now LIVES IN `context-usage.ts` (moved there when `describeContextGauge` grew
  an `expandable` field — importing `context-breakdown.ts` from `context-usage.ts`
  would be circular, and the predicate reads only `ContextUsage` fields, so that
  is its natural home; `context-breakdown.ts` re-exports it so breakdown callers
  keep one import site). The renderer does NOT call it: per this file's own
  "no decisions in the component" rule, the panel's show/hide is decided in the
  pure layer as `ContextGaugeView.expandable`, where a test can execute it.
  It is what the gauge checks: true when any category carries tokens or
  any detail list is non-empty. The transcript fallback has only a token count,
  so it fails the gate and the gauge renders as the pre-#16 static readout with
  no button semantics and no hover affordance. A live reading whose categories
  all came back zero degrades identically — there is no empty-state panel.
- **Render coverage.** `scripts/context-gauge-render-smoke.mjs` (`pnpm run
  test:render`) also pins the #16 show/hide against real rendered HTML: a
  reading WITH categories must produce `.av-turn-context-btn` inside
  `.av-ctx-anchor` with `aria-haspopup="dialog"` and NO `.av-ctx-panel` before a
  click; a transcript reading and a live-but-all-zero reading must both stay a
  plain div. Every pre-#16 fixture in that script carries no categories, so
  without these cases the BUTTON path had zero render coverage. Mutation-tested
  both ways: forcing `expandable` true fails the three degradation assertions,
  forcing it false fails the three button assertions.
- **UI.** `ContextBreakdownPanel.tsx` — `ContextBreakdownBody` (`:136`, the
  markup, renderable standalone by a visual rig) inside `ContextBreakdownPanel`
  (`:237`, the popover shell: outside-click + Escape dismiss, `role="dialog"`,
  `aria-label="Context breakdown"`; Escape is captured and `stopPropagation`'d
  so it does not also reach the composer's own handler). The trigger carries
  `aria-haspopup="dialog"`/`aria-expanded` and an `aria-label` naming the
  percentage. Deferred rows render in their OWN section with an explicit
  "Not loaded — excluded from the totals above."
- **CSS.** The `av-ctx-*` layer in `agent-view-theme.css:2489`, in the view's
  existing popover language (`.av-rc-panel`'s glass on `--av-*` tokens). The
  5-slot segment palette is assigned **by rank** (rows arrive sorted
  largest-first), never keyed by category NAME — the CLI's names are
  presentation strings that have changed between versions, so a name-keyed map
  would silently collapse to one colour.

## Availability by workspace kind

The structured view is available for **every** workspace kind — `worktree`
(including promoted `canOrchestrate` worktrees), `scratch`, AND `coordinator`.
The main-process SDK path is kind-agnostic: `ensureSession` never checks
`ws.kind`/`isScratchLike`, `buildSdkEnv` derives everything from
`ws.branch`/`ws.worktreePath`/`ws.id` (scratch and coordinator dirs live under
`~/.orchestra/scratch` and get `installOrchestraHooks` at creation, so their
`.claude/settings.local.json` carries the same comms/inbox/rename/spawn hooks),
and coordinator sessions additionally get the `DELEGATION_BRIEF_HEAD` appended
(agent-sdk.ts, `ws.kind === 'orchestrator'`). The renderer used to hide the
Structured tab + component for `isScratchLike` workspaces (App.tsx) — that gate
was removed; only the **git-only** surfaces (Run, Diff, PR) stay gated off for
scratch-like. So a coordinator can coordinate (brief, `orchestra`
CLI = rename/peers/message/spawn/attach, skills, peer-comms delivery via
`sdk-delivery.ts`) entirely from the structured view, at parity with the
terminal path.

## Default view (Phase 6 preference — REMOVED in #230, ADR 0007)

- The Agent view is the only view of a workspace: no tab bar, no `store.view` (identifiers keep `structured`). The
  `default-agent-view.ts` preference module, its test, the `AgentViewSettings.tsx` modal and
  the sidebar header entry that opened it are deleted; a `terminal` value left in
  `localStorage` (`orchestra:defaultAgentView`) is never read (no cleanup code). Rig arm
  `stored_terminal_pref` seeds that value and reloads the renderer.
- **`buildSdkEnv`** (`agent-sdk.ts`) sets the identity plumbing
  (`ORCHESTRA_WORKTREE`/`ORCHESTRA_SOCK`/PATH shim) and, for a LOCAL workspace, the events-spool trigger
  `ORCHESTRA_WS_ID`/`ORCHESTRA_EVENTS_DIR` (no agent PTY can share the spool since #233). The SDK session also inits its
  model from `ws.model`.

## Channel wiring (to add a new agent broadcast)

`platform.broadcast('agent:event', …)` (seam `src/main/platform/index.ts`) →
`onAgentEvent` in `src/shared/ipc.ts` + its `src/preload/index.ts` closure →
store subscription.

## Verified SDK behavior (from the Phase 0 spike)

`docs/spikes/phase0-sdk-findings.md` records the verified stream shapes with real event
JSON: token-level `text_delta`, `input_json_delta` (tool-input streaming), `canUseTool`
allow/deny, `interrupt()` (surfaces as the iterator **throwing** → handled as a terminal
`turn-end`/error, not a crash), `settingSources:['user','project']` loading the full
interactive tool set, the `SDKResultMessage` fields, diffs-from-input, streaming-input
multi-turn, and the packaging (SDK + native `claude` binary ship in `app.asar`). Redacted
thinking on Opus 4.8 and frequent transient 500s (arrive as `is_error` result messages) are
documented there.

## Bloc HTML in an agent reply (#415, spec #414, ADR 0011)

A ` ```html-render title="…" ` fence in an AGENT reply renders in place as an isolated frame; everything else keeps the fence as code.

- **Reader** — `src/shared/reply-segments.ts` `splitReply(text, {maxSourceBytes?})` → `prose | bloc | bloc-pending | bloc-refused(too-large)`; pure (renderer, main, phone page). Label read WHOLE (`html-render` ≠ `html`), fence-aware like `markdown-blocks.ts` (a fence quoted inside another is prose), round-trips (`raw` = fence text, no trailing `\n`). Size cap `BLOC_HTML_MAX_SOURCE_BYTES` (256 KiB, FINAL — chosen in #419, see "Live-frame budget"; closed fences only — a pending one is never refused).
- **Where it renders** — `MarkdownView` takes `blocs?: boolean` (default false). ONLY `MessageBubble` passes it, for `role === 'assistant'` and `useBlocHtmlEnabled()` (`bloc-html-enabled.ts`, FI-2, `true` until #418 reads the setting). User messages, tool output, task-notice (sub-agent) results, peer rows and the plan-review card never pass it ⇒ code. The `code` component reads the fence label WHOLE (`language-(\S+)`; the old `\w+` turned `html-render` into `html`); `shikiLang` aliases `html-render` → `html` for highlighting.
- **Frame** — `BlocFrame.tsx`: `<iframe sandbox="allow-scripts" srcDoc>` (never `allow-same-origin`) built by `src/shared/bloc-html-document.ts` `buildBlocDocument({source, tokens})`: policy `<meta>` FIRST in `<head>` (`BLOC_HTML_POLICY`, v2 since D5: inline script/style + `https:` for script/style/img/font/connect, `wss:`, `data:`/`blob:`; plain `http:`, frames, media, forms, `<base>` refused; a `blob:` worker runs under the same policy — string in ADR 0011's amendment), then theme (`--bloc-fg/muted/surface/border/accent/ok/warn/err`, app font size, transparent, NO `color-scheme`), then a height reporter, then the model HTML. Tokens are read from the mounted `.av-view` after layout (re-read on theme change). Height = the frame's `postMessage({__blocHtml:1,h})`, accepted only when `event.source === iframe.contentWindow`, clamped to `BLOC_MAX_HEIGHT_PX`; last height kept per source (`rememberBlocHeight`; a zero report — the reporter's first message, sent from `<head>` — is never a height) across unmounts. No PROGRESS ⇒ the source as a `CodeBlock` (failure fallback; see "Live-frame budget"). Open fence ⇒ `BlocPending` (title, no frame) only while the reply streams — a DONE reply ending in an open fence (interrupt, reload) shows its raw fence as code; the frame mounts once, when the fence closes.
- **Chrome (#417)** — `BlocFrame` = chrome (`BlocFrame`) around ONE live frame (`BlocLive`) + `BlocOverlay`. Clip: reported height > `BLOC_CLIP_PX` (420) ⇒ clipped behind « Afficher tout » (`aria-expanded`; becomes « Réduire »). Actions `Afficher le source : <title>` (⇄ `Rendu : <title>`; `CodeBlock lang="html"` of the exact `source`) and `Agrandir : <title>` (`aria-haspopup="dialog"`), « Afficher tout / Réduire : <title> » and the close control `Fermer (Échap) : <title>` are real `<button>`s whose accessible name contains their visible word; the tools are Tab-reachable while hidden and revealed by focus. A CLIPPED frame is `tabIndex=-1` (its controls would sit under the fade): Tab goes enlarge → « Afficher tout ». Enlarge = `role="dialog" aria-modal aria-label=<title>` portaled into the bloc's `.av-view`; Escape (window capture + `stopPropagation`, ignored when its `.av-view` is not the active pane, so a pending permission dialog's Escape = DENY never sees it), the close control or a backdrop click dismiss it; Tab is trapped by two sentinels; focus goes to the close control, then back to the bloc's enlarge button. **One live frame per bloc**: showing the source or the enlargement UNMOUNTS the inline frame (it remounts, scripts restarting, when it comes back — same rule as #419's unmount; a placeholder keeps the height) — an overlay never doubles the live-frame cost; the overlay frame has its own width ⇒ its own height key. Frame→parent messages are `{__blocHtml:1, h}` (height), `{…, esc:1}` (Escape pressed inside the frame — focus there never reaches the parent) and `{…, hov:0|1}` (pointer in/out), all accepted only from the frame the component created. **Overlay lifetime:** a `MutationObserver` on the pane (only while the overlay is open) closes it when `.av-view` loses `active` or a NEW AskUserQuestion (`.av-q`) arrives — one already pending does not block opening (read, enlarge, Escape, answer). **Source > `BLOC_SOURCE_HIGHLIGHT_MAX` (64 KiB)** is plain mono, not shiki. Known gaps: expanded/source state and an open overlay are lost when the row unmounts (story 27; the open-overlay case is #419's).
- **Network (D5, ADR 0011 amendment)** — a bloc may use `https:` (script, style, img, font, fetch/XHR, `wss:`, `data:`/`blob:`); `http:` is refused by the frame's policy. The app window has its network back: #415's black-hole proxy and `setWebRTCIPHandlingPolicy` are removed from `index.ts` (pin: `bloc-html-guard.test.ts` greps main for both), so a remote image in a reply loads and the spellcheck dictionary downloads. WebRTC `iceServers` and `dns-prefetch` bypass a CSP and are no longer findings; the isolation that is gated is from the APP (opaque origin, API object, storage, conversation), not from the network.
- **Navigation → confirmation (#416)** — `index.ts` `will-frame-navigate` on the app window `preventDefault()`s a sub-frame navigation (not `about:srcdoc`) and calls `src/main/bloc-html-guard.ts` `onBlocNavigationAttempt(url, frameInfo)` → the installed gate (`createBlocNavigationGate`, `installBlocNavigationGate`; one instance in `index.ts` module scope): only an http(s) URL ≤ 32 KiB is offered (`not-offered` otherwise — nothing opens that the human could not read whole); ONE pending confirmation at a time (`coalesced` for any other attempt; the first URL stays, no swap); after an answer that BLOC is silent (identity = `event.initiator` via `blocFrameInfo`; `event.frame` throws from a frame's 2nd attempt, so it is only the fallback — keyed on it one looping bloc silenced every other, rig C10) (`muted`: 3 s after a confirm, 5 s × 2^(N-1) after the Nth dismissal, cap 5 min); an unanswered one expires as a dismissal (2 min). The only path to open is `deps.open(req)` behind a `confirmed === true` answer → `openUrlExternally(url, 'bloc-confirm')` — the SAME function a link in a reply reaches (`target=_blank` → `setWindowOpenHandler` → `openUrlExternally(…, 'window-open')`). Wire: push `blocNav:request` (`{id,url}` | `null`), pull `blocNav:pending`, `blocNav:answer(id, confirmed)` (`registerBlocNavigationIpc`, sender-checked to the window's top frame; a stale/unknown id opens nothing; the renderer never sends a URL). Preload/`ipc.ts`: `blocNavigationPending`, `onBlocNavigation`, `answerBlocNavigation` (in the `ServableApi` Omit list: not a served method). Renderer: `agent/BlocNavigationConfirm.tsx`, mounted once per `AgentView` after `PermissionSlot`, rendered only when `isActive`: an `alertdialog` over the conversation showing the URL WHOLE (`.av-bloc-nav-url`, wraps anywhere, scrolls, never ellipsised), « Don’t open » holds the focus, Escape (capture + stop, so it does not also cancel a permission) dismisses; no key confirms. A frame's `target=_blank` link click / `window.open(url)` would never reach main (the sandbox has no `allow-popups`; Chromium drops them first — measured): `buildBlocDocument({…, navigationShim: true})` (BlocFrame passes it; the phone page does not) injects `BLOC_NAVIGATION_SHIM` into the head — UX only, the model's realm can bypass it, the main guard is what asks before anything opens (a UX guard under D5) — turning them into `location.href=…`. Not interceptable by this guard (accepted gap): a frame reload / `about:srcdoc` / `about:blank` navigation raises no `will-frame-navigate` (nothing opens or leaks; a reload loop is NOT measured for responsiveness). « Open link » is armed per request id (`openArmed`, 600 ms) so a retract+replace cannot confirm an unread URL. The preload is not exposed to sub-frames (no `nodeIntegrationInSubFrames`).
- **Chrome rig** — `pnpm run test:bloc-html-chrome` (`scripts/e2e-bloc-html-chrome.{sh,mjs}`, contained rig, TRUSTED CDP input + the accessibility tree + pixels; waits for the transcript's smooth scroll to settle): arm `real` (30 clauses: C clip/fade/expand/collapse, S0 hover + hidden-tools click-through, S1 source exact + shiki + Copy reachable, S3 64 KiB cap, A1 AX names, A2 Tab/Shift+Tab/Enter, L1 one live frame, E0–E7 dialog / Escape in page + in frame / close / focus return / no leak to a pending permission / Tab trap, P1 permission above the overlay, P2 new AskUserQuestion closes it, P3 pane switch closes it, P4 composer popover under the overlay, P5 pending AskUserQuestion does not block opening), then 19 mutant COPIES (`clip hover ghost source overlap label esc leak escframe focus trap tab single perm popover ask askpre pane srccap`), each of which must turn exactly its clause RED. Shots `1-clipped … 5-permission-over-enlarged.png` under `--out` (committed under `docs/evidence/417-bloc-html-chrome/`). Mutant anchors capture minified names as `[\w$]+`, never `\w+` (#857: the minifier named the source-cap constant `$G`, `srccap` was refused as a stale mutant on CI while every other FAIL line was an expected mutant red).
- **Rig** — `pnpm run test:bloc-html` (`scripts/e2e-bloc-html.{sh,mjs}`, contained rig, built app, a local https listener — rig-only trust: the app is launched with `--ignore-certificate-errors-spki-list` for the test cert in `scripts/fixtures/bloc-html-rig.*.pem` — and a local http listener as "the network"): arm `real` all GREEN (P1–P11 what a human sees, S1 a remote image in a reply loads + pixel, N1 an https request from a bloc succeeds on 9 channels + N1b pixel of a remote asset, N2 an http request is refused and the http listener sees nothing, I2/I3/I4 isolation); one mutant COPY per guard — `policy` (policy `<meta>` removed) and `policy-http` (policy loosened to http:/ws:) turn N2 RED, `policy-nohttps` turns N1 RED, `nav` (I2), `sandbox-api` (I3), `sandbox-loop` (I4) — each must turn exactly its clause RED (I5 = a 300k-report flood leaves the window responsive, measured only). A mutation string must match exactly once in `dist*/` — rebuild from a CLEAN `dist-electron` (stale hashed chunks double the count and the rig refuses). #416 (confirmation) clauses, named `C0–C10` (`N*` = network): arm `real` — C0–C10 + `ctl/reply-link-opens-and-the-listener-sees-it` (a stub `xdg-open` in the app's PATH makes an opened URL a request the http listener SEES, so « opened » is observed; a link in a reply is the positive control); mutant arms `nav-bypass` (C1: the guard's `.showConfirmation(` → `.open(`; allows I2 red), `nav-shim` (C8: both shim paths broken ⇒ a `target=_blank` click raises no confirmation), `nav-key` (C10: keyed on `event.frame` ⇒ a dismissed bloc silences another). The `nav` mutant (`will-frame-navigate`) pins ONE occurrence — `index.ts` registers the guard on the app window only since #462 removed the attached-client window (it was `count: 2` under #457, stale → the nav arms crashed, #963); a mutant anchor's occurrence count is pinned, never loosened to «≥1» (#857). The `policy`/`policy-http`/`policy-nohttps` arms are MUST-FAIL: their N2/N1 `FAIL` lines in a CI log are the proof, not a regression — read the `== verdict ==` block.

### Live-frame budget (#419)

Only blocs near the viewport are live; the rest are empty boxes of their last height. Figures: `src/shared/bloc-live-budget.ts`; chosen from `docs/evidence/419-bloc-frame-cost.jsonl` (built app, contained rig, no network — the #415 policy; `src/shared/bloc-frame-cost.test.ts` re-derives the rule from the file).

- **Slot** — `MarkdownView` mounts every closed bloc through `BlocSlot.tsx` (never `BlocFrame` directly: pinned). The slot renders `BlocFrame` only while `live` (or pinned), else `.av-bloc.av-bloc-idle` > an empty `div` of the bloc's last BOX (`blocBoxKey`: what `BlocFrame` really rendered in its default state — the CLIPPED 420 px for a tall bloc, the code block's height for a failed one — written by a layout effect that records only once the iframe exists (`.av-bloc-frame` guard: on the first commit of a remount the root is just the in-flow « Réduire » button, 28 px — a remounted EXPANDED bloc stored THAT and the next unload jumped 904 px; no unmount-time capture: refs are detached before a layout cleanup in production and StrictMode fires it right after the first commit), never the raw frame height; « Afficher tout » is remembered across an unmount, `wasBlocExpanded`). Frame heights are separate entries (`blocSurfaceKey('inline'|'enlarged')`, written by `BlocLive` on every non-zero report); all bounded 2000 entries, key = length + a sampled hash. A remount restarts the bloc's scripts (its state is lost, by design — spec story 27).
- **Who is live** — `bloc-live-manager.ts`: one IntersectionObserver pair per slot on the transcript scroller (`.av-message-list` — `rootMargin` widens an ELEMENT root only): `near` at `BLOC_MOUNT_MARGIN_PX` (800), `kept` at `BLOC_KEEP_MARGIN_PX` (1600, hysteresis). Candidates = near-and-not-live ∪ live-and-kept; the `BLOC_LIVE_MAX` (24) nearest the viewport centre are live (`chooseLiveBlocs`, pure; a live one wins a near-tie by `BLOC_LIVE_STICKY_PX`). Recomputed once per animation frame on any observer change, and on scroll only while candidates exceed the ceiling. A hidden pane has no box ⇒ not near ⇒ its frames unmount.
- **Pins (#417 review MINOR 2)** — a bloc with an OPEN enlarge overlay / source view must never be unmounted: `bloc-pin.ts` `useBlocPin(active)` (called by #417's overlay/source code) pins its `BlocSlot` (`shown = live || pins > 0`) AND its ROW (`RowPinContext` ← `MeasuredRow`, `bloc-row-pins.ts` ref-count per row id → `AgentView` widens the window with `widenWindowForPins`, capped at `BLOC_PIN_MAX_EXTRA_ROWS` = 120 rows from the window: an open SOURCE view is not modal, a pin the reader scrolled 500 rows away from is dropped so the mounted rows stay bounded). The consumer is `BlocFrame`'s `useBlocPin(enlarged || showSource)`; drive B9 (overlay AND source view survive a scroll far past the keep margin; released on Escape / « Rendu »; focus returns to « Agrandir ») and B10 (overlay survives 26 streamed rows that push its row out of the window); mutants `no-slot-pin` / `no-focus-keep` / `no-row-pin`. **Row pins:** `MeasuredRow` exposes the count as `data-row-pins` on `.av-row`; a BARE focus (a click on « Afficher tout », a Tab stop) keeps only the SLOT mounted and takes NO row pin — it used to, and re-windowed the transcript under the pointer mid-click (the chrome-rig C3 flake). The row pin is taken only for a real pin or across the overlay-close handoff: on release it is held two frames and, if focus is inside by then, TRANSFERRED to the focus (acquired before the old one is released, the count never hits 0); the `alive` ref stops the handoff taking a pin for a slot that unmounted meanwhile (it would never be released). Drive B12 (bare focus ⇒ `data-row-pins` 0; control: open overlay ⇒ ≥ 1) + mutant `bare-focus-pin`. Closing the overlay returns focus to the bloc's button, which scrolls it back into view. `BlocSlot` keeps itself mounted while focus is inside it (`focusWithin`) — #417's focus-return runs in the flush that releases the pin; unmounting then drops focus to `<body>`. Accepted gaps: two verbatim-identical TALL blocs share their box/expanded entries (rare; one scroll jump); the mount RATE is not bounded (≈3 frame creations per bloc in a fling, max 24 simultaneous, 0 long tasks — the churn's frames-process cost is not measured). The unloaded placeholder is `role="img" aria-label=<title>` (story 31).
- **Failure fallback** — `createBlocWatchdog` (used by `BlocLive`, #417's one-live-frame component): fails on missing PROGRESS, never on time since mount (#415 review M3): armed at mount for `BLOC_NO_LOAD_MS` (30 s), re-armed from the iframe `load` for `BLOC_NO_REPORT_AFTER_LOAD_MS` (5 s), settled by ANY report (the reporter sits in `<head>`, before the model's HTML and its network loads). A failed bloc's CODE fallback height is remembered like a frame's (`BlocFrame` layout effect), so its slot unloads without a layout shift (drive B8), and a remount gets a fresh watchdog: a bloc that failed under load RETRIES when it comes back (a sticky failed-set was tried and dropped: under host load 26 it made load-induced failures permanent).
- **Measured (Electron 33.4.11; memory/CPU figures not re-measured on 45.8.2 — 1 frames process for ALL blocs)** — N idle/busy live blocs, frames-process RSS: 98/112 MB at 1, 103/138 at 5, 116/180 at 20, 139/335 at 50 (busy = canvas + 3 ms timer work: 54 % of a core at 20, 112 % at 50, 4 s to load at 50); window rAF stays 60 Hz. Source size: +11 MB at 250 KiB, +50 MB per MiB. Over the cap the code fallback stalls the window ~0.4–0.55 s. **One looping bloc freezes every sibling bloc (shared process) and unmounting it does NOT free them** (the loop keeps running); the window stays responsive. Seen in a drive run: blocs mounted in that process afterwards cannot load and fall back to code at the no-load backstop. Not measured: 4 MiB (the typewriter reveals ~12 KB/s), Safari iOS, the packaged app, network-using blocs.
- **Rig** — `pnpm run test:bloc-budget` (`scripts/e2e-bloc-budget.{sh,mjs}`, shared plumbing `scripts/lib/bloc-rig.mjs`): `real` ALL GREEN, 16 clauses (B1 bound, B2 no scroll jump, B3 scripts restart, B7 ceiling, B8 failed bloc unloads without a shift and retries, B9/B10 open overlay/source pinned + focus returns, B11 tall bloc box + expanded — unloaded TWICE and measured WHILE it is a placeholder, B12 bare focus pins no row, W1 starved renderer, M1 sibling freeze measured — LAST: the loop poisons the frames process for the rest of the run), one mutant COPY per guard (13 arms) — `no-keep-eviction` (B1), `no-ceiling` (B7), `no-placeholder` (B2), `failed-height` (B8), `no-box` / `no-expanded` / `box-old` (B11; `box-old` = the mount-time frame guard removed → 904 px), `no-slot-pin` / `no-focus-keep` (B9), `bare-focus-pin` (B12), `no-row-pin` (B10), `watchdog-mount` (W1: 6 s from mount, `load` ignored, report cleared one task late = the #415 behaviour) — each must turn exactly its clause RED. A bloc injected below the viewport is mounted only near it: rigs scroll to it first (`e2e-bloc-html.mjs` does before its flood / loop steps). Measurement: `scripts/measure-bloc-frames.{sh,mjs}` (`--summary <jsonl>` needs no rig). Transcript scrolls are `scroll-behavior: smooth`: drive with `scrollTo({behavior:'instant'})`. The rig counts the slots of the ONE reply it injects (the windowed list mounts/unmounts other rows), scrolls to the end while it waits (a reply below the viewport is not mounted), keeps 40 px off the end of the range in the B2 sweep (the last step is clamped), and clicks « Afficher tout » until expanded (a click on an instance the budget is about to replace is lost). Not covered by a rig: StrictMode/dev (the rigs drive the production build).

## Voice dictation (composer mic — design "A: ghost inline")

Local push-to-talk STT into the composer, validated in a standalone PoC (`~/voice-poc`)
before landing. Dev-gated: `voiceAvailable()` requires `ORCHESTRA_VOICE_DIR`
(default `~/voice-poc`) to hold `whisper.cpp/build/bin/parakeet-cli` +
`models/ggml-parakeet-tdt-0.6b-v3-f16.bin`; without them the mic UI never renders.

- `src/shared/voice.ts` — pure layer: `VoiceEvent`, the Haiku ROUTER/EDIT prompts
  (each utterance is routed `append` vs `replace_last` — inline spoken corrections
  revise the previous utterance), `parseRouterReply` (malformed LLM reply degrades to
  append so an utterance is never eaten), and `EnergyEndpointer` (RMS gate + adaptive
  noise floor; sherpa was dropped — key-release is already a hard endpoint and an
  energy gate is language-independent where the monolingual zipformer broke on
  franglais). Unit tests in `src/shared/voice.test.ts`.
- `src/main/voice.ts` — engine: per-workspace `VoiceSession` (PCM in over
  `voice:pcm`), incremental parakeet re-decode of the live utterance for `partial`s
  (same model as finals — the industry-standard shape). Partials are paced by BOTH
  skip-if-busy and a wall-clock floor (`PARTIAL_MIN_GAP_MS` = 1500ms since the last
  decode FINISHED) and run at `PARTIAL_THREADS` = 4 while finals keep
  `FINAL_THREADS` = 8: because every partial re-decodes the whole utterance-so-far,
  skip-if-busy alone gave parakeet a ~100% duty cycle — measured 412% CPU / 51
  CPU-seconds per 12s of speech, versus 112% / 14 CPU-seconds paced (-73%, the
  audible-fan complaint). `lastIncrDoneAt` resets per utterance so each new one
  still paints its first ghost immediately. The whole decision is the pure
  `shouldDecodePartial` (`src/shared/voice.ts`, unit + mutation-tested), whose
  `hasSpeech` term is an ANTI-HALLUCINATION gate: parakeet does not return empty
  on silence — fed ~0.6s of room tone it invents a fluent sentence, which the
  renderer paints as a ghost. `finalize` already drops a blank final, but nothing
  clears a ghost MID-utterance, so a hallucination painted while the user is
  silent sat on screen until dictation was switched off (reported from the real
  app: text appeared during `ecoute...` having said nothing). Gating on the
  endpointer's own `hasSpeech` means the model is never asked about speechless
  audio,
  parakeet final on endpoint/stop, persistent `claude -p --input/output-format
  stream-json --model haiku` worker (`HaikuWorker`, serialized asks; cold CLI spawn
  measured ~6s vs ~1.5s warm). Handlers registered inline like `pickDirectory`
  (excluded from the api-handlers table). Events out via
  `platform.broadcast('voice:event', wsId, ev)`.
- `src/renderer/components/agent/useVoiceDictation.ts` — renderer controller:
  permanently-warm mic (getUserMedia + inline AudioWorklet downsampler to 16kHz
  Int16) with ~600ms pre-roll ring (cold pipeline startup measurably ate the first
  syllable: "1469" → "469"), applies events to the composer (`clean append` /
  `replace_last` by last-occurrence string match; edit `revision` splices the
  target). Edit target = CM selection, else last utterance, else full text.
- **Push-to-talk hotkey** — USER-BOUND, default `Ctrl+M` (dictate) /
  `Ctrl+Shift+M` (voice-edit),
  registered WINDOW-WIDE in `AgentView` (capture-phase `keydown`/`keyup` on
  `window`, gated on `isActive` so only the visible pane responds). Deliberately not
  an OS-level `globalShortcut`, which would steal the chord from every other app.
  One key expresses two gestures, arbitrated by `voiceReleaseAction`
  (`src/shared/voice.ts`, pure + unit-tested against `VOICE_TAP_MS` = 400):
  a HOLD (≥400ms) stops on release — true push-to-talk; a TAP latches the mic on
  until the next tap. Three traps the pure function encodes, each observed:
  (1) `voiceStart`+`getUserMedia` are async, so a fast hold can release before the
  mic exists — that release returns `'defer'` and is re-applied once the start lands,
  because dropping it strands the mic ON; (2) a key-up with no press outstanding
  (mic started by CLICK) is `'ignore'`, never a zero-length tap; (3) key-repeat is
  debounced with a `keyDownRef` "physically down" flag, NOT by testing
  `micState !== 'idle'` — that also matches a LATCHED mic and silently swallowed the
  second tap meant to stop it (caught only in the e2e drive: the rule was right, the
  guard around it wasn't). `window` blur counts as a release for the same
  stranded-mic reason. The `Ctrl-m` entries in `CmComposer`'s keymap remain as the
  vim claim + fallback, and normally never fire (the window handler stops
  propagation first); a CodeMirror keymap sees no keyup so it cannot express a hold.
- **Hotkey binding** — `src/renderer/voice-hotkey-pref.ts` (pure, localStorage,
  unit + mutation-tested; mirrors `composer-vim-pref.ts`). Matching is on
  `KeyboardEvent.code` (PHYSICAL position), never on `key`. Why: the original
  hardcoded guard (`key==='m' || code==='KeyM'`) is silently DEAD on a physical
  AZERTY keyboard driven by a `us` software layout — a common MacBook setup. The
  key LABELLED M is `<AC10>`, which `us` maps to semicolon, so it reports
  `key=';' code='Semicolon'` and matches neither term; `code='KeyM'` meanwhile
  lands on `<AB07>`, the key labelled `,`. The bug is INVISIBLE to synthetic
  tests — CDP `Input.dispatchKeyEvent` injects `code:'KeyM'` directly and always
  matches, so three headless drives passed against it; it only exists between a
  real keyboard and xkb. Binding by `code` also makes the key-up reliable across
  layouts (`matchesVoiceHotkey(e, hk, false)` skips the modifier check, since
  releasing Ctrl first reports `ctrlKey=false`). Rebind: SHIFT-CLICK the mic
  button -> `rebinding` state suspends `micHotkeyOn` and a capture-phase listener
  records the next non-modifier press via `hotkeyFromEvent` (Esc cancels); the
  bar shows `press a key...`. Tooltips render the live chord via
  `voiceHotkeyLabel`. A corrupt localStorage record falls back to Ctrl+M rather
  than leaving the user with a dead mic.
  The mic button exposes `data-state='rec'` plus `data-held='1'` while the key is
  down, which is what distinguishes held (filled halo) from latched (bare pulse).
- `ghostForEvent(ev, micState)` (`src/shared/voice.ts`, unit + mutation tested) is
  the SINGLE decision point for the composer ghost: `null` clear / `undefined`
  leave / string paint. It exists because the ghost is the only voice state the
  user sees while the mic is OFF, and every stranding path failed silently —
  `stop()` skips `finalize()` for a sub-0.4s tail, `finalize()` returns early on
  an empty transcription, and a `partial` decode in flight resolves AFTER the mic
  goes idle. It is LEVEL-triggered on `micState` (idle ⇒ never paint), so the hook
  no longer relies on each case remembering to clear. Main pairs it with an
  explicit `partial:''` on both dead ends, and `state:'stopped'` is the
  guaranteed terminator on every stop path.
- `CmComposer` — `setGhost(text|null, kind)` renders partials as a `WidgetType`
  pinned at doc end (`.av-ghost`, grey italic; `.av-ghost-edit` amber) — never real
  doc text, so send/undo/caret can't touch it. `getSelection()` feeds edit mode.
- `AgentView` Composer — ONE mic button in the card's `.av-composer-actions`
  (#1009: no voice-edit button — `Ctrl+Shift+M` only; red = dictating, amber = an edit
  instruction is heard; `verify-composer-card.mjs` contract),
  `.av-voice-status` latency readout; workspace branch + repo folder are appended to
  the speaker dictionary (`DEFAULT_VOCAB`) so repo jargon transcribes right.
- Speaker dictionary — three layers, concatenated in `useVoiceDictation.ts:205`
  *inside* `toggle` (not a hook dep), so a Settings edit applies to the next
  utterance with no remount: `DEFAULT_VOCAB` (hardcoded baseline,
  `shared/voice.ts`) + the user's GLOBAL list (`renderer/voice-dictionary.ts`,
  localStorage key `orchestra:voiceDictionary`) + per-workspace terms (branch +
  repo folder, `AgentView.tsx:1093`). The dictionary is consumed only by
  the Haiku stage (`ROUTER_PROMPT` / `EDIT_PROMPT` `{vocab}`) — parakeet never
  sees it, so it fixes SPELLING, not recognition.
- `VoiceDictionarySettings.tsx` — textarea modal editing that global list
  (`.voice-dict-input`), opened from ⚙ Settings, group General; mirrors
  `SoundSettings` (localStorage pref, persist-on-keystroke,
  no Cancel). `parseVoiceDictionary` splits on comma/newline/semicolon, trims,
  drops case-insensitive dupes, preserves casing.

## Reply summaries — a bloc HTML shows its title (#420, vague Bloc HTML, ADR 0011)

`summarizeReply(text)` (`src/shared/reply-segments.ts:123`) = `splitReply` with prose kept and every bloc — closed, `bloc-pending`, `bloc-refused` — replaced by its title (« Bloc HTML » when none), never its source; a bloc-only reply is non-empty. A bloc is only a fence at LINE START (an inline ``` is prose). Surfaces, each a funnel the text already passes through (grep the write site, not the name): sidebar/JumpPalette note + `orchestra workspace peers` note + phone status = `sanitizeStatusText` (`shared/status-text.ts:27`, write time); OS toast = the `platform.notify` seam (`main/platform/index.ts`, title + body); peer message body = `formatPeerMessage` (`shared/peer-messages.ts:83`, moved out of `workspaces.ts`); bus body read by an agent = `batchToOutput` (`cli/bus-verbs.ts`, JSON + markdown of `orchestra bus check`; the bus pane reads the DB row, raw; the delivery row in the RECEIVER's transcript is parsed from that summarised result, so it shows the title too); one-line previews = `peerPreview` (`:133`) and `deliveryPreview` (`shared/bus-rows.ts:287`); phone list = `projectMobileWorkspaces` row `statusText` + `preview` (`shared/acces-mobile.ts:266,271`; the phone CONVERSATION is #421's). No toast/list currently carries reply prose — the funnels guard what reaches them. Tests: `reply-summary.test.ts`, `bloc-summaries.test.ts`, `cli/bloc-summary-check.test.ts` (one must-FAIL mutant per funnel).
