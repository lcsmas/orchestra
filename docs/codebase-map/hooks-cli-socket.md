# Hooks server, local socket & CLI

The IPC fabric that lets agents (and the `orchestra` CLI) talk to the running
app. Files: `src/main/hooks-server.ts`, `src/cli/index.ts`, `src/main/cli-shim.ts`,
hook scripts authored in `src/main/workspaces.ts` (~`:1500–2327`). Tests:
`orchestra-hook.test.ts`.

## The Unix-socket HTTP server (hooks-server.ts)
A minimal HTTP daemon on a Unix domain socket (POSIX:
`$XDG_RUNTIME_DIR/orchestra-<pid>.sock`; Windows: named pipe). Socket is mode
`0o600`; stale socket unlinked before bind.

**Discovery** (used by CLI and hooks), in order:
1. `$ORCHESTRA_SOCK` env var;
2. the pointer file `~/.orchestra/sock` (its body is the absolute socket path);
3. else error.

**Routes** — all POST, all reply `{ ok: boolean, ... }` (per-route body size
limits; 4 KB default, 1 MB for `/spawn` and `/message`). Each routes to a
`dispatch*Request` exported from `workspaces.ts` (see
[workspaces.md](workspaces.md)). An UNKNOWN route — incl. the retired `/event` activity POST and `/read` (#378) — answers an empty `200 {}`:

| Route | Required body | Response |
|---|---|---|
| `/rename` | `id`, `branch` (+ `from` — the caller's `ORCHESTRA_WS_ID`, resolved by the CLI like `/spawn`'s; absent = unknown caller, e.g. an old CLI) | `{ ok, branch?, error? }` — **#383 rename authority (human > parent > child):** `dispatchRenameRequest(id, branch, from?)` (`workspaces.ts:1101`) builds `{kind:'agent', id: from}` and asks `decideRename` (`naming-policy.ts:129`) BEFORE any git/store write; a refusal is `{ok:false, error}` ("named by your parent (<parent name>) — ask them to run `orchestra rename`" / "named by your parent, who no longer exists — it can be renamed from the sidebar" when the namer was deleted / "named by the human …"), branch unchanged, nothing written. The sandbox rpc (`sandbox-manager.ts:85`, payload `rename: {id, branch, from?}` in `sandbox-protocol.ts`) passes `from` too. Identity is self-asserted (same trust as every socket route). The sidebar rename never uses this route (it is the `human` caller, `api-handlers.ts` `renameBranch`). |
| `/spawn` | `task`, **`name` (REQUIRED, #382 — `<rôle>-<objet>[-<ticket>]`, rôle ∈ ops\|impl\|verif\|review\|explo\|scribe\|accept; the CLI refuses a missing/unknown name before the socket, the route re-checks via `dispatchAgentSpawnRequest` for an old CLI: `{ok:false,error}`, nothing created; it becomes the child's branch, `from` its `namedByParent`)** (+ optional `repoPath`,`baseBranch`,`from`,`detached`,`model`,`effort`,**`account` (#480 — `orchestra spawn --account <id|label|default>`; absent ⇒ the child takes the CALLER's (`from`) account via `resolveChildAccount`, unknown ⇒ `{ok:false}` + nothing created; accounts-usage.md)**,**`profile`+`key` (#401, ADR 0010 — `orchestra spawn --profile <id|name>` plus the caller's `ORCHESTRA_SESSION_KEY`; the body NEVER says what the caller holds)** — `detached:true` skips parent nesting; `from` still drives repo inheritance; `model` pins the agent's model, passed as `claude --model` on every launch; `effort` pins `ws.sdkEffort`, validated by `parseEffortArg` — unknown levels are refused) | `{ ok, id?, branch?, error?, note?, dispatch?: {runId, seq}, profile?: {applied, message} }` — **`dispatch` (#435) = the task was recorded on the bus as the caller's dispatch to the new agent (absent: no `from`, `--detached`, sandbox); a failed bus write is `ok:false` and the workspace is removed (bus.md § Spawn is a dispatch).** **`profile` (#401) is present only when `profile` was sent: `applied:true` = the new record carries the caller's profil navigateur; `applied:false` = the worker WAS created in navigation éphémère and `message` says why (never a spawn refusal — the caller's other work does not wait). Decided host-side by the pure `decideSpawnProfile` (`shared/spawn-profile.ts`) from the caller's LIVE record (`store.getWorkspace(from).browserProfileId` through `effectiveProfileId`) + `store.getBrowserProfiles()` + `sessionKeys().verify(from, key) === 'ok'` (ADR 0008: only the live session of `from`; no key / superseded / unregistered ⇒ refused `unvouched`); refusals: `--detached` (a parentless worker has no parent to hold it — fails closed) · the held profile is being DELETED (`deleting` — see below) · no spawning workspace · unvouched · holds none (or a dangling id) · holds a different profile. The requested value is matched ONLY against the held profile (id or case-insensitive name), so a refusal never reveals the human's other profiles. Decided at the RECORD BUILD, not at request time (M1): `dispatchSpawnRequest` hands `createWorkspace` a thunk (`decideProfile`, only when `--profile` was sent) that runs synchronously after the slow `git worktree add` with no `await` before the first upsert — so a human detach / switch / delete of the parent or the profile, or a superseded session, during creation is honoured (host harness `scripts/verify-spawn-profile-host.mjs` HOLDS the spawn inside `git worktree add` with a `post-checkout` hook to prove it). **vs a profile delete (#400's serial chain):** the decision also reads `deletingProfiles()` (`main/spawn-profile-gate.ts`, probe registered by `browser-profiles-host.ts` from `service.deleting()`): the service raises the flag in the SAME synchronous turn as `remove()`'s carrier scan and clears it in `finally`, so a record written while a delete RUNS is refused (`deleting`), and one written while a delete is merely QUEUED is found by that delete's later carrier scan and detached — no worker ends up carrying a deleted profile (`browser-profiles-deleting.test.ts`; host harness arms d1/d1c/d2). Honoured ⇒ the id is written into the INITIAL record — no panel exists yet and the human-only attach IPC (`browserProfileAttach`) is never involved; the sandbox wire and the human paths (pinned-Linear, accès mobile) carry no profile (always ephemeral). Pinned by `main/spawn-profile-wiring.test.ts`; built-app drive `scripts/e2e-spawn-profile.sh`.** **`note` = ok with a caveat (D6/D7: no first-turn outcome seen within the 20 s wait); `ok:false` with `id`/`branch` set = the child was created but its SDK session failed to start (#227): kept stopped, task retained, no PTY fallback; `error` names the reason and the id, `orchestra restart <id>` retries** |
| `/peers` | — (+ `stats?: true` — adds each git peer's committed three-dot diff vs base as `diff: {files,insertions,deletions}\|null`; one git subprocess per peer, so opt-in — the comms-resurface hook hits `/peers` on every prompt) | `{ ok, peers?: PeerInfo[] }` — `PeerInfo` is `{id,branch,repo,status,lastTask?,statusText?,formerBranch?,heldForMemory?,diff?}` (`formerBranch` = the name before the latest rename, #384); **#232 dropped the PTY-derived `running` flag** (nothing printed it) |
| `/message` | `to`, `text` (+ `from`) | `{ ok, delivery?: 'live'\|'started'\|'inbox' }` — **`'live'` is a PROVEN claim, not an optimistic one (issue #57 fault b):** it is returned only once the message actually became the target's turn (`sdkDeliverConfirmed` awaits the delivery watcher; see `structured-agent-view.md`). A turn discarded before running (Escape, session end, tray cancel, stop) or still unconfirmed after `DELIVERY_START_TIMEOUT_MS` falls back to the durable inbox and reports **`'inbox'`** — it previously reported `'live'` on the queue push alone and never corrected it, which is how senders lost messages silently. The CLI prints this verbatim as `Delivered (<delivery>).` **#232: nothing is ever typed into a PTY** — a live SDK session, else a structured wake (`started`), else the inbox. |
| `/message` (broadcast) | `to: string[]` **or** `children: true` (+ `from`, `text`) | `{ ok, results?: [{id, ok, branch?, delivery?, error?}] }` — issue #86. **Three shapes share this one route** and are discriminated by the TYPE of `to`: a `string` takes the original single-target path above and answers the original `{ok,delivery,branch}` shape (so an older CLI against a newer app is byte-for-byte unaffected); an ARRAY, or `children:true`, takes `dispatchBroadcastMessageRequest` and answers `results` instead — a per-target report cannot be squeezed into one `delivery` field without lying about which target it describes. `children:true` resolves the caller's **DIRECT children only**, never the descendant subtree (a subtree broadcast is a foot-gun mid-wave), SERVER-SIDE — `/peers` deliberately omits `parentId`, and client-side enumeration would race the store. A missing `from` with `children:true`, and an empty child set, are both NAMED refusals (`{ok:false,error}` with no `results`), never a silent success: a halt that reached nobody must not exit 0. Each target goes through the SAME `dispatchMessageRequest` as the single form, so `live`/`started`/`inbox` keep their exact meanings — INCLUDING the #169 fleet-coordination refusal: a broadcast is NOT a bypass by virtue of its shape (F3 / LEAD ruling D-W8-1). `dispatchBroadcastMessageRequest` threads the caller's explicit `emergency` flag through per target, so on a delivery-ON fleet a plain `--to <peer>`/`--children` of coordination text is REFUSED just like a positional send, and ONLY `--emergency --to`/`--children` (the #86 group-stop) bypasses and lands. Without an explicit `--emergency`, a halt of coordination text reaches nobody by design — the safe direction, since arbitrary coordination must not dodge the bus via `--to`; dispatch is CONCURRENT (`allSettled`, results re-ordered back into the caller's order): each delivery awaits a 10s bounded turn-start, so sequential dispatch would make those bounds ADD UP and a 7-target halt would not attempt target #7 until T+60s — and a hung agent, the thing you broadcast *about*, is exactly what consumes the full bound. Every target is attempted (no abort-on-first-failure — the point of a broadcast halt is that it reaches everyone), a THROWN target becomes its own failure row rather than sinking the report, and `ok` is the AND of all targets so a partial failure is a failure. A non-string member of the `to` array is REFUSED, never silently dropped. |
| `/addRepo` | `path` | `{ ok, repo? }` |
| `/deleteWorkspace` | `id` | `{ ok, id?, branch? }` |
| `/promote` | — | **removed (#440)**: roles follow position; the CLI verbs `promote` / `demote` answer `roleFollowsPositionMessage` without a socket call |
| `/attach` | `id` (+ `parentId?`) | `{ ok, id?, parentId? }` |
| `/setRepoAssociation` | `id` (+ `repoPath?`) | `{ ok, id?, branch?, repoAssociation? }` — files an orchestrator under a repo's sidebar section (omit `repoPath` to clear). DISPLAY ONLY: writes `repoAssociation`, never `repoPath`, so the coordinator stays repo-less and `/spawn` still won't inherit from it. |
| `/verifyLanded` | `id` (+ `from?`, `into?`) | `{ ok, id?, branch?, target?, unmerged?, commits? }` — coordinator close-out: are all commits on the child's branch tip on the target (explicit `into` ref, else the `from` caller's branch)? The route never throws and answers `{ ok }`; the CLI maps that to exit `0` LANDED / `2` NOT LANDED / `1` could-not-check (see the `verify-landed` entry below). |
| `/whoami` | `id` (+ `key` — #401: the caller's `ORCHESTRA_SESSION_KEY`, sent by the CLI when set) | `{ ok, id?, name?, branch?, kind?, orchestrator?, parentId?, repoPath?, baseBranch?, browserProfile?: {id, name}\|null }` — a workspace's own record (**`browserProfile` #401 = the profil navigateur it HOLDS (a dangling id reads null), returned ONLY when `sessionKeys().verify(id, key) === 'ok'` — the vouched live session of that workspace; otherwise the field is OMITTED (never `null`, which would claim "ephemeral"), since `/whoami {id}` is any-id and a profile name is the human's sign-in label. The CLI prints it as the `browser` row — `<name> (<id>)` · `ephemeral` · `(not vouched)` — i.e. the value `orchestra spawn --profile` accepts**); the only in-band way an agent learns its `parentId` (peers excludes the caller). |
| `/status` | `id` (+ `text?`) | `{ ok, statusText? }` — set/clear the workspace's agent-authored one-line status note (`Workspace.statusText`, shown under the sidebar row and in `/peers`). Empty/absent `text` clears; sanitized to a single ≤160-char line (`shared/status-text.ts`). |
| `/migrateAccount` | `id` (+ `accountId?` — null/'' = default login) | `{ ok, id?, branch?, accountId?, warnings? }` — stops the SDK session, moves the transcript (by dir IDENTITY, never deleting what was not moved, #240), re-pins; a 2nd call while one is in flight → `ok:false` "already in progress"; **no main-side resume (#232)**: the old `resumed` field and the CLI's `(resumed)` suffix are gone |
| `/accounts` | — | `{ ok, accounts?: {id,label,configDir}[] }` |
| `/accountsAdmin` | `{op, …}`: `list` · `add` · `set` · `remove` · `envSet` · `envUnset` · `envShow` · `envFile` · `check` · `login` · `reposList` · `reposSetAccount` | `{ ok:true, … }` or `{ ok:false, reason, error, exit }` (#762, `main/accounts-admin.ts`; CLI `orchestra accounts …` / `orchestra repos …` in `cli/accounts-cmd.ts`; reasons + exit codes `ADMIN_EXIT`, `shared/accounts-admin.ts`). Acts on the RUNNING store through `commitAccounts` (the dialog's save path); a secret-shaped field is refused host-side too |
| `/loginUrl` | `accountId`, `url` | `{ ok, mode?: 'window'\|'external' }` — routes a login PTY's browser-open into the account's isolated OAuth window (`main/login-browser.ts`) |
| `/reloadSkills` | `id` OR `all: true` (+ `plugins?: true`) | `{ ok, results?: ReloadResult[] }` — hot-reload skills (and optionally plugins) into ALREADY-RUNNING SDK sessions via the retained `session.q`, so an out-of-band install lands without restarting the agent and losing its context. Handled by `agent-sdk.ts dispatchReloadSkillsRequest` (the one route served from `agent-sdk.ts` rather than `workspaces.ts`; importing it there would cycle, since `agent-sdk` already imports `workspaces`). Fans out over the LIVE `sessions` map, not the store — only a live session can be reloaded, and a workspace without one reports `outcome:'skipped'`, which is NOT a failure and does not colour the exit code. `plugins:true` waits ~2.5s once per fan-out for the CLI's settings cache before calling `reloadPlugins()`, and an empty `plugins: []` is expected rather than an error. |
| `/restart` | `id` (+ `fresh?: true`) | `{ ok, mode?: 'structured'\|'wake', fresh? }` — issue #111. Relaunch a workspace's `claude` process so a fresh boot re-reads CLAUDE.md/settings, **WITHOUT touching worktree/branch/commits**. The lifecycle had `spawn`/`delete` but nothing between, so an agent could not restart a peer (or itself) by script; a rule added to `~/.claude/CLAUDE.md` is read only at startup and a live session never re-reads it. Handled by `main/restart-workspace.ts dispatchRestartRequest` (a SEPARATE module — the structured path calls `sdkStop`/`ensureSession`/`sdkClear` through `agent-sdk.ts sdkRestart` without editing them, per the on-hold issue #124 boundary). Routes the SDK-session surfaces only (#232 removed the PTY mode) — the ticket's gap #3 was that the UI Restart button gated on `isRunning(id)` = PTY-only and silently skipped a structured session; the toolbar Restart (`api-handlers.ts restartAgent`) now goes straight through this dispatcher (`trigger:'toolbar'`). The whole glue is PURE and runtime-tested in `shared/restart-mode.ts` (issue #111 F1 — no Electron in the test path): `classifyRestartMode` decides the surface (live SDK → `structured`; else persisted `sdkSessionId!==undefined` → `structured`, `hasInput` alone (a STOPPED legacy terminal-only workspace, **#228**) → `wake`; neither → refuse diagnosably); `resolveRestart` owns every guard (missing-id / unknown-ws / archived / nothing-ran) + the routing (`routeRestart`) + the thrown-effect wrap; `dispatchRestartRequest` is a thin adapter that only injects the store record, the live probes, and the real effects. `shared/restart-mode.test.ts` gates all of it (21 tests: legacy → `wake`, SDK-session → `structured`, no-input → `unknown`, a live session of a legacy-shaped ws → `structured`, the always-wake must-FAIL control). **Wake (#228)**: `sdkWakeRestart(id,{fresh,trigger})` in `agent-sdk.ts` — the same adoption step `sdkWake` uses (`adoptTerminalTranscript`: newest on-disk terminal transcript → `ws.sdkSessionId`, gated on the `.jsonl` existing) then `sdkRestart`, so the legacy conversation resumes in the Agent view and NO PTY starts; `--fresh` skips adoption (→ `sdkClear`). Once adopted the workspace classifies `structured` on every later restart. The PTY mode (stop + main-side PTY relaunch) is gone (#232; the launcher itself, #233): `RestartMode` is `structured | wake | unknown`, `RestartLiveness` is `{sdkLive}` and `RestartEffects` has no `restartPty`. **Structured**: `sdkRestart(id,{fresh})` — default = `sdkStop`+`killKeeper`+`ensureSession` (resumes `sdkSessionId`, same transcript); `--fresh` = `sdkClear` (blanks `sdkSessionId` to `''` → next send is vierge). Unknown/archived id → `{ok:false,error}`, CLI exits non-zero (no stack trace). **#227 — a kept child whose SDK start failed at spawn (`owesOpeningTask`: `lastTask` retained, `hasInput` unset, no `sdkSessionId`) is routed BEFORE the classifier (which would answer `unknown`) to `startWorkspaceAgentHeadless`: the task is delivered as its opening turn (mode reported `structured`, reply `openingTask:true`), or `restart failed: <reason>` when the start still fails.** |
| `/handoff` | `id`, `key`, `summary` | `{ ok:true, scheduled:true, file, note }` · `{ ok:false, error }` — #466 `orchestra handoff --summary-file <path> \| --summary <text>` (verb: `cli/handoff.ts` `resolveHandoffSummary`, one `case 'handoff'` line in `cli/index.ts`; the CLI checks the shape first, the host re-checks — it is the authority). Served by `main/handoff-host.ts dispatchHandoffRequest` → `handoff-controller.ts`; **nothing is ended here, an accept only SCHEDULES** (the caller's own turn is still running inside the tool call). Named refusals, nothing ended: `handoff-unvouched` (`sessionKeys().verify(id,key)` ≠ ok — only the live session of the workspace; the CLI sends `ORCHESTRA_SESSION_KEY`), `handoff-outside-run` (workspace unknown/archived, no run row for `resolveWaveRunId(ws)`, or `handoff-outside-run … closed`: the run's `closed_at` set), `handoff-unavailable` (sandbox paused / fleet Pause `pauseRefusal(ws,'auto')` / no bus / summary unsaveable), `handoff-summary-invalid` (STATE · NEXT STEPS · REFS naming a findable ref · NOT VERIFIED, each non-empty, ≤ 16000 chars — `shared/handoff.ts validateHandoffSummary`, every problem listed at once), `handoff-already-pending`. Full flow: [session-keeper.md](session-keeper.md) → Handoff. |
| `/runRefreeze` | `runId` | `{ ok, outcome?: 'no-run'\|'not-mission'\|'live-child'\|'refrozen'\|'no-flags', runId?, frozenFlags?: string\|null }` — issue #156. ADMIN re-freeze of a FLAT mission's bus switches to the current live switches. A flat orchestrator (plain children only, no promoted sub-OPS) never hits `bus-run-anchor.ts` D1b's wave-boundary re-freeze, so its mission is stuck at its first anchor forever; this is the operator path. Handled by `workspaces.ts dispatchRunRefreezeRequest` (in main, NOT the store-less CLI, because the live-child gate needs the store's liveness probes — the bus cannot see a plain child's turn state; the mission run id IS its coordinator ws id, so children = `collectWorkspaceTree(runId)` minus the root, and `hasLiveChild` is `isRunning(w) || sdkSessionLive(w)` per child — BOTH surfaces, since `isRunning` alone is the #111 PTY-only blind spot). The gate is the pure `bus-runs.ts refreezeMissionRun`: mission-only (re-asserts `refreezeRun`'s `kind='mission'` guard), refused while any child is live mid-turn, and it calls only `refreezeRun` (a pure UPDATE) so **#134 F1 holds — never a late insert** (a mission with no `run_flags` row is `no-flags`, reads all-OFF). CLI verb `orchestra run refreeze [--run <id>]` prints the frozen table on `refrozen` (exit 0) and a diagnosable line on every refusal (non-zero, no stack). |
| `/browser` | `id`, `key` (+ `shotDir?`) | `{ ok:true, binary, wsUrl, env }` · `{ ok:false, code:'superseded'\|'unregistered'\|'unknown-workspace'\|'unavailable', error }` — #395/ADR 0009: `orchestra browser` asks for ITS workspace's agent-browser endpoint. `{id, key}` is verified like `/identity` (`sessionKeys().verify`) but with NO env fallback: a missing key, another workspace's key or an unknown id is refused. The host lazily starts that workspace's loopback CDP proxy, makes sure its host-owned agent-browser daemon is connected, and returns the binary path, the proxy ws URL and the `AGENT_BROWSER_*` env (+ scratch `HOME`) the client must run with. Service: `src/main/browser-cdp-host.ts` `dispatchBrowserRequest`; map: [browser-panel.md](browser-panel.md) § CDP proxy. |
| `/slackRead` | `id`, `key`, `limit?`, `before?` | `{ ok:true, text }` · `{ ok:false, code:'unregistered'\|'superseded'\|'unknown-workspace'\|'no-fil-lie'\|'unavailable'\|'bad-request', error }` — #815: `orchestra slack read` = more of THIS workspace's Slack thread, bounded (≤ 100 messages / 40 k chars, `--before <ts>` pages back). `{id, key}` verified like `/browser`; the thread is NEVER an argument (any `channel`/`threadTs`/`filLieKey` field is ignored): it is the fil lié the table links to `id`, read by the Slack process (`read-thread` via `askSlackProcess`; seam `setSlackReadDeps`, registered by `slack-host.ts`). Named `/slackRead`, not `/slack/…`: #813's wiring test keeps every `/slack/` route off this socket. Service: `src/main/slack-read-host.ts` `slackReadReply`; pure half + prompt builder: `src/shared/slack-thread-prompt.ts`; the demande's own prompt (first = whole thread bounded, later = since `lastReplyTs`) is built by `slackThreadPrompt` (`src/main/slack-demande.ts`) inside `/slack/start` / `/slack/send`; a colleague's mention → `chat.postEphemeral` in `src/slack-bot/bot.ts`. |
| `/slackReply` | `id`, `key`, `text` | `{ ok:true, ts }` (Slack confirmed) · `{ ok:true, queued:true }` (not yet; never re-send) · `{ ok:false, code:'unregistered'\|'superseded'\|'unknown-workspace'\|'no-fil-lie'\|'unavailable'\|'bad-request', error }` — #850: `orchestra slack reply "<text>"` = the fil lié agent posts ONE message in ITS thread. `{id, key}` verified like `/slackRead`; only a workspace the fil lié table links may post (an agent it spawned ⇒ `no-fil-lie`); nothing names a thread. Service `src/main/slack-reply-host.ts` (seam `setSlackReplyDeps`) → `routes.postFromAgent` (outbox, persisted until `/slack/replied`). |
| `/slackEdit` | `id`, `key`, `ts`, `text` | `{ ok:true }` · `{ ok:false, code:'unregistered'\|'superseded'\|'unknown-workspace'\|'no-fil-lie'\|'unavailable'\|'bad-request', error }` — #873: `orchestra slack edit <ts> "<text>"` = the fil lié agent corrects ONE message it posted with `reply` (`chat.update`). Identity as `/slackReply`; a ts this workspace did not post in its thread is refused (`unavailable` + reason). Service `src/main/slack-edit-host.ts` (seam `setSlackEditDeps`) → `routes.editFromAgent`. |
| `/identity` | `id`, `key` | `{ ok:true, runId, generation: number\|null }` · `{ ok:false, code:'superseded'\|'unregistered', error }` — #379/ADR 0008: the HOST resolves a session's bus identity on every bus CLI call. `key` is the session's `ORCHESTRA_SESSION_KEY`; answered only to the live session of workspace `id` (hash match against `<ORCHESTRA_HOME>/session-keys.json`), so a promotion takes effect at the next call and a replaced session is refused (`superseded`). `unregistered` = the host holds no key for `id` → the CLI falls back to its env. The key is never echoed or logged. Service: `src/main/session-identity.ts` (Electron-free, #137 seam inventory); wiring `session-identity-host.ts`. |
| `/noagent/start` | `id` | `{ ok:true, pid, reused, log }` · `{ ok:false, error:'[noagent-…] …' }` — #612: start (or confirm) the DETACHED command of a `noAgent` workspace (`dispatchNoAgentStart`, `main/noagent.ts` → `main/noagent-runner.ts`). Idempotent: a live command (pid + `/proc` start time match its record) is never re-keyed. |
| default (no match) | `id`, `event` | `{}` 200 — legacy activity-event path |

## Hooks installed into each worktree
`installOrchestraHooks(worktreePath)` writes into `<worktree>/.orchestra/` (8
shell scripts, mode 0755) and merges commands into
`<worktree>/.claude/settings.local.json`. Idempotent via a `HOOKS_VERSION` hash.
**Every script guards on `[ -n "${ORCHESTRA_WS_ID:-}" ] || exit 0`** — running
`claude` outside Orchestra is a silent no-op.

Scripts and the Claude Code events they fire on:
- **`orchestra-hook.sh`** (`ORCHESTRA_HOOK_SCRIPT`, ~`workspaces.ts:4849`; on `posttool` it also delivers a Pause douce ORDER once as the tool result's `additionalContext` — `<events dir>/../pause-orders/<ws>.json` → `.taken`, #254, `docs/codebase-map/pause-trap.md`) — UserPromptSubmit, Stop,
  Notification, PreToolUse, PostToolUse(+Failure), PostToolBatch, SessionStart. The **durable activity
  writer**: appends one JSON line per event to
  `~/.orchestra/events/<wsid>.jsonl`, allocating a monotonic `seq` under `flock`
  on `<wsid>.seq` (2s timeout; falls back to `seq=0` **and an unlocked append**
  without flock). The `seq` bump **and the spool append happen under that one
  lock** — `printf >> "$spool"` is one shell redirect but not one `write()` once
  the line is long (a long transcript path does it), so an append outside the
  lock let concurrent hooks interleave fragments and **tear a line**, which the
  reader then dropped — losing a lifecycle event (issues #28/#37; the turn-end
  `stop` going missing is what left the status dot stuck on `running`). Pure bash
  (no jq/sed); JSON-escapes the transcript path **before** taking the lock to
  keep the critical section short. Line:
  `{"seq":N,"event":"…","tool":"…","toolUseId":"…","transcript":"…","crons":"…"}`.
  Payload values (`tool_name`, `tool_use_id`, SessionStart `source`,
  `transcript_path`) come from ONE `mine KEY` helper — a single `[[ =~ ]]` scan
  under `LC_ALL=C`, **linear in the payload**. Never `${payload#*"KEY"}`: bash
  evaluates it in O(n²), and a PostToolUse carries the whole `tool_response`
  (an Edit's `originalFile`) BEFORE the top-level id — 46 s on a 287 KB Edit,
  with the agent blocked by the CLI the whole time (#198 D20). The hook never
  reads the transcript. `tool_use_id` is the **LAST `"tool_use_id": "<str>"`
  pair** (`mine tool_use_id last`): the call's own id follows tool_input /
  tool_response in every real shape, and a WebSearch `tool_response` nests
  `srvtoolu_` ids before it (#198 T11 F1). The installer writes every script
  to a temp file and `rename()`s it over the old one, so a hook still running
  the previous build keeps its own inode. An in-place rewrite fed that bash
  the new bytes at its old offset and lost the posttool (T11 F2). For the `session` event
  the `tool` slot carries the SessionStart `source`
  (startup|resume|clear|compact) so main can reset the context badge on
  clear/compact.
- **`rename-instruction.sh`** — UserPromptSubmit + SessionStart. **Two-stage**
  progressive nudge while `ORCHESTRA_BRANCH_AUTO=1`: stage 0 pushes hard for an
  early provisional name on the first prompt; stage 1 (after one auto-rename)
  pushes to refine it once the work is well-defined. Stage comes from the
  `.branch-renamed` sentinel count (fresher than `ORCHESTRA_AUTO_RENAME_COUNT`
  env); self-disables once the count hits `MAX_AUTO_RENAMES` (=2, `naming-policy.ts`; the env gate is `nudgeActive`). See
  [workspaces.md](workspaces.md) "Branch management".
- **`comms-resurface.sh`** (~`:1844`) — UserPromptSubmit. Queries `/peers`; prints
  the one-line `orchestra-comms` reminder only if peers exist (silent when solo).
- **`inbox-instruction.sh`** (~`:1871`) — SessionStart + UserPromptSubmit. Prints
  and drains `~/.orchestra/inbox/<wsid>.txt` (inter-agent messages).
- **`orchestrator-instruction.sh`** — SessionStart ONLY (which fires on
  startup, resume, clear and **post-compaction** — exactly when role text gets
  lost). Standing delegation reminder for **orchestrator** sessions: the
  one-time `--append-system-prompt` brief and the skills' role text
  live in conversation state that compaction summarizes away, so this
  re-injects the contract at every context reset. Deliberately NOT per-prompt
  (a per-turn injection compounds in the transcript). Self-silences unless
  `ORCHESTRA_KIND=orchestrator` (pty env) OR the `.orchestra/.orchestrator`
  sentinel exists (written at creation, at adopt and at an agent's first spawn —
  `ensureParentOwnsRun` — so a session that became an OPS mid-session is picked up
  before any pty restart; since #440 there is no promote/demote and nothing removes it).
- **`orchestrator-guard.sh`** — PreToolUse with matcher
  `Edit|MultiEdit|Write|NotebookEdit` (via `upsertMatcherHookCommand`). Hard
  enforcement between context resets, at zero token cost until it fires: for
  orchestrator sessions (same env/sentinel gate as above) it parses
  `tool_input.file_path` from the hook's stdin JSON and **denies (exit 2)**
  edits targeting another workspace's files (`~/.orchestra{,-dev}/worktrees/*`
  or `scratch/*` outside its own worktree), with a stderr message that
  redirects the agent to `orchestra send` (the bus) / spawn — no longer
  `orchestra message`, which #169 retired as a coordination path on a bus run.
  Own-worktree writes
  (notes, plans), relative paths, and parse misses fail open.
  Its install command is `[ -f "$f" ] || exit 0; bash "$f"` since #468 — it used to end
  `&& bash "$f" || true`, which turned the exit 2 into 0 so the deny never reached the CLI
  (#446; pinned by `src/main/role-guard-wiring.test.ts`, which runs the command read from
  `workspaces.ts` and its `|| true` twin).
- **`subagent-model-guard.sh`** (#728) — PreToolUse on `Agent|Task`, written/wired ONLY for a member of a run the loop leads (`subagentModelWiring`, `src/shared/subagent-model-guard.ts`; installed command like the role guard's: no `|| true`): denies a subagent `model` other than `.orchestra/subagent-model` and journals it; details in `git.md` (#728).
- **`role-guard.sh`** (#468, verified-fanout v2 lever 4) — PreToolUse, matcher
  `Bash|Edit|MultiEdit|Write|NotebookEdit|AskUserQuestion` (`ROLE_GUARD_MATCHER`). Script GENERATED in
  `src/shared/role-guard.ts` (`buildRoleGuardScript()` from `roleSpec()` of `fleet-roles.ts` #465, so
  the table and the script cannot drift). **INERT without `.orchestra/role`** (the role word,
  `writeRoleSentinel` in `src/main/role-sentinel.ts` (#683: also `.orchestra/ticket-branch` = the implementer's workspace branch; `role-guard.ts` then denies an implementer `git push` of any other ref name — `impl/X` for `impl-X`, `--all` — naming the right branch; a `-N` suffix twin and no file ⇒ allowed) ← `ws.spawnRole` (frozen at spawn, #489 — a rename cannot change it) else `roleOfName(ws.branch)` — the checked spawn name; `ws.name` is `<repo> · <branch>` and maps to no role; written at creation in
  `startBusRunAndWriteNotice`, on the 3 `renameWorkspaceBranch` writes and on every real `installOrchestraHooks`,
  OUTSIDE the hash gate so an app update refreshes it too; a name without a role prefix removes it). Command `HOOK_ROLE_GUARD_CMD`,
  no `|| true`. **Denies (exit 2, stderr `[orchestra] BLOCKED (role: <r>): …`)**: `AskUserQuestion` for
  EVERY role (D6); edit-class tools judged by target path — `edit:'none'`/`'scratch'` roles
  (coordinator, verifier, reviewer, explorer, scribe) may only touch scratch
  (`~/.orchestra{,-dev}/agent-tmp/`, `$ORCHESTRA_HOME/agent-tmp/`, `/tmp`, `/var/tmp`, `$TMPDIR`) or an
  auto-memory dir (`~/.claude*/projects/*/memory/`), `..` never counts; an implementer (`own-worktree`) is
  denied only another workspace's worktree/scratch; the table's `bashDeny` (regex sources → ERE by `toEre`: newlines flattened to `;`,
  verb anchored at a command boundary, `merge` ≠ `merge-base`, `master|main` = the exact branch name, `git -C x` handled;
  lifted for the table's rules only when the command `cd`/`-C`s into scratch and does NOT push — a verifier rebases/resets in a scratch clone); plus this module's own rules: every non-coordinator role may not
  `gh pr merge`, `orchestra delete|archive`, **`orchestra fanout deliver`** and **`fanout open`** (#479: its own `FANOUT_OPEN` rule/`NO_OPEN`; the flag form `deliver --open-only` rides deliver's rule) (#473: it merges through gh internally, invisible to the `gh pr merge` rule) nor `orchestra fanout acceptance freeze|amend|waive|spawn` (the `accept-` writer may `freeze` its own ticket, #515) (#510: `FANOUT_ACCEPTANCE_WRITE`/`NO_ACCEPTANCE_WRITE` — a ticket's frozen acceptance tests are the coordinator's alone; `acceptance show` stays open) nor `orchestra fanout state init|set` (the coordinator's one-writer state file; **#476: a `scribe` may `state set` — the relay job — never `init`, `--accept-merged`, `--json` or `mergedAccepted`**, `extraRules` in `role-guard.ts`, probe `src/shared/scribe-jobs-guard.test.ts`); `fanout state show` / `fanout resume` stay allowed to every role (read / reconcile) — deny text points to the coordinator; **#498: EVERY role (coordinator included) is also denied a host-wide kill by name/pattern (`HOST_KILL_CLAUSES` in `role-guard.ts`, checked once on `cmdk` right after the command is extracted, before the role table): `pkill`/`killall[5]`/`skill`/`fuser -k` behind a LISTED wrapper (`sudo|timeout|nice|setsid|ionice|stdbuf|nohup|env|exec|time|busybox|command`) + its options — the verb must be the FIRST non-option word, so `timeout 9 pnpm test skill` and `command -v pkill` pass; `xargs pkill`; the broadcast `kill -1` / `kill -- -1`; and `kill` fed by a selection BY NAME/PATTERN/PORT (`pgrep|pidof`, `ps aux|-e|…|grep`, `lsof -i|:port`) via `$(…)`, backticks, `| xargs kill`, `| while … kill $x`, or a later `kill $var`. Own `kill 123`, `kill -1 1234`, `kill -- -$(ps -o pgid= -p 1234)` pass; a scratch `cd` does not lift it. `cmdk` drops ONLY the lines strictly inside a multi-line double-quoted body opened by a PROSE flag (`--body|--message|--notes|--title|--description|-b|-m "…`) that holds no `$(`/backtick; the opening line, the closing line's tail after its quote, and every other body (`bash -lc`, `node -e`, unknown carriers, `$( )` bodies) stay judged — fail closed on kills (`AWK_QBODY`, round-2 review 7064031616). A `|` is a boundary only when a space follows (`grep -E "a|pkill"` is a mention); a pipeline gap tolerates a literal `\n` (the hook turns it into `;`: `tr '\n' ' ' | xargs kill`); the xargs verb is its first non-option word. Heuristic, listed-wrappers only — unlisted wrappers (`doas`, `flock`, `ssh h`), `./pkill`, `eval`, `if pkill …`, pgrep→file→`kill $(cat f)` are not seen (review 7063819833, noted). Known FPs: `pgrep -c x` then `kill $v`. Probe `src/shared/role-guard-hostkill.test.ts` (clause mutants via `HOST_KILL_CLAUSES`; never executes pkill/killall: canary arm).** and, for EVERY role, the **chain rule** — a check
  (`orchestra verify-landed`, `gh pr checks|view|status`, `gh run view|watch|list`, `git ls-remote|rev-list|cherry|merge-base --is-ancestor`)
  AND a destructive act (`gh pr merge`, force/delete push, `git branch -D`, `git worktree remove`,
  `orchestra delete|archive`) in ONE Bash command. Verbs are matched at a command boundary (`;&|({`,
  newline, `$(`, then/do/else, `bash -c "`, after `command|exec|env [-i] [A=1]|sudo`) so a quoted mention in a ticket comment passes; a heredoc line that STARTS with a verb
  still trips it (split the call). GNU `grep -E` (`\b`). Fail-open on any parse miss.
  **Follow-up (review #468 m1–m5):** for the non-implementer roles a HEURISTIC (not a sandbox — the deny text says
  so) also refuses Bash writes: `sed -i`, a redirect / `tee` target outside scratch (`/dev/null`, `$TMPDIR`,
  `/tmp`, agent-tmp pass), and — verifier/reviewer/explorer/scribe, not the coordinator — in-place git acts
  (`apply` (not `--check`), `am`, `cherry-pick`, `revert`, `pull`, `restore`, `checkout <ref> -- f`,
  `clean -f`, `branch -f`, `update-ref`); all lifted after a `cd`/`-C` into scratch. Every role (implementer
  included) is denied writing the guard's own wiring (`.orchestra/role`, `role-guard.sh`,
  `.claude/settings*.json`) by edit tool or Bash. Table rules also see `bash -c|eval|ssh h "…"`, `timeout N`,
  absolute `git`/`gh`, `git -c k=v`, `gh -R o/r`, `gh api …/pulls/N/merge`, a quoted branch and `git push master`.
  Heredoc BODIES are dropped before matching (a ticket comment quoting verbs passes). **Write targets (#475, `src/shared/role-guard-writes.ts`):** ONE quote-aware POSIX-awk scan of the decoded command (replaces the #468 sed blanking, which toggled on every `\"` and so exposed `<branch> @ <tip>` inside a `--task \"… \\\"$(orchestra token)\\\" …\"` brief as a redirect) lists every `>` `>>` `>|` `&>` redirect, `tee` and `sed -i` target that is not provably scratch. Quoted text is DATA unless the command executes it: `$( )`, backticks, `<( )`, `bash|sh|zsh|dash|ksh [-lc…] CODE` at ANY word position (`docker run … sh -c \"…\"`, `xargs bash -c`), `eval`, `ssh [opts] h CODE` — scanned as code in a scope (cwd AND variables restored on exit); `grep|rg|psql|python -c`, `echo eval \"…\"` stay data; `((…))`/`$((…))` is arithmetic only when it holds no `;`, `$(` or backtick. A target is scratch when it resolves (`~`, `$VAR`/`${VAR}`/`${VAR:-d}` from an assignment in the SAME command, `export`, `$(mktemp [-d])`/`mktemp -t T`, or the hook env; relative paths against the payload `cwd` moved by `cd` in the command; `..` collapsed) under `/tmp`, `/var/tmp`, `~/.orchestra{,-dev}/agent-tmp`, `$ORCHESTRA_HOME/agent-tmp`, `$TMPDIR` or an auto-memory dir. FAIL CLOSED: ANY unresolved part of a target (an unset / `$( )` / `read` / `unset` / `printf -v` / `VAR+=` / `VAR[i]=` variable, `~user`, `$'…'`, backticks) — only `$RANDOM`, `$$`, `$(date +F)` (only `%s %N %Y %m %d %H %M %S`), `$(basename $VAR)` of a resolved variable, `$(mktemp [-d])` (unless TMPDIR was reassigned in the command) and `for` variables over LITERAL single-component words / `$(seq N M)` / `{1..N}` resolve; a resolved value holding whitespace or braces (word split / brace re-expansion), an unquoted `{` in a target, a glob with `..`; an unknown cwd (`cd -`, `cd $(…)`, `cd … || <not exit>`, `popd`, CDPATH); a variable assigned twice with a non-scratch value; a command over 32 KB (denied BEFORE the scanner: mawk's string handling is quadratic, 3 MB took 109 s = hook timeout = fail-open; real max over 92,913 commands is 12.5 KB; worst measured scan AT the cap: mawk 0.4 s, busybox 2.2 s) or past the 300k-char scan budget; a scanner crash (awk exit ≠ 0 ⇒ loud deny). `eval`, `source`/`.`, `declare -n`, `IFS=` (and every later non-token value), an unresolvable command word (`$n`, `$(echo f)`: every defined body is judged, then everything is poisoned) and an unrecognised function form (`function f {…}` is parsed, `f() (…)`/`f() if…` poison on call) poison every variable and the cwd; a defined function's body is judged AT EACH CALL by running it INLINE in the caller's shell (cwd / variable effects persist like in bash, positional parameters bound, `local` ⇒ unknown value), its end found by the quote-aware brace matcher (unterminated ⇒ deny); `trap HANDLER` is run as code; `VAR=x cmd` is restored after `cmd`. Scopes (subshell, `$( )`, `bash -c`) are undone from a change journal, O(changes). A scratch-judged target that resolves through an EXISTING symlink to outside scratch is denied by the bash side (`realpath -m` of the scanner's `OK` lines, which carry the NON-normalised path so `link/..` follows the link first; more than 100 distinct targets ⇒ deny; a link created in the same command is not seen). `sed -i`/`-i.bak`/`--in-place`/`-ni`: every file operand (after the script, or after `-e`/`-f`) must be scratch, no operand ⇒ denied, and the script is PARSED (addresses, `s`/`y` with their flag clusters, the plain commands, labels): `w`/`W`/`e`/`E` commands or flags (`gw`, `ge`, `w/abs`, `p;w/abs`), an unknown command char, an unresolved (variable-held) script or `-f` ⇒ denied. An arrow needs a leading space (`foo=>f` is a redirect); here-strings and `$((1<<n))` never open a heredoc; `[[ a > b ]]` is skipped; a piped / backgrounded `cd` or function call keeps no effect, `timeout|nohup|env|sudo|nice|exec cd` (an external wrapper) does not move the shell, `IFS= read -r l` does not poison IFS, an unresolvable command word with NO function defined only loses the cwd. Trial fixture + before/after: `scripts/role-guard/vf2-trial-cases.json`, `src/shared/role-guard-vf2.matrix.ts`. Known limits: a symlink under scratch pointing into a worktree; `eval`/variable-built commands; a LITERAL scratch `cd`/`git -C` (`cd $TMPDIR/…`, `cd /tmp/…`) anywhere in a command still lifts the git-act AND write heuristics for the WHOLE command (#468 design, review residual; `cd $D` with `D=$TMPDIR/…` is tracked precisely instead); `cd` tracking ASSUMES the cd succeeds (`[ -d $D ] && cd $D; echo > f`, `if …; then cd; fi` and a `cd` in the middle of a `&&` chain still move the tracked cwd — the verbatim trial case needs it); a loop-carried reassignment is poisoned only after the write was judged; a symlink created inside the same command (also through a variable); `trap` handlers run deferred; `$n`-style indirect calls judge every defined body (not only the right one); a function named like the command it wraps (`tee(){ command tee "$@"; }`); `export -f` + `xargs bash -c {}`; `{ cd $S; } | cat` (a brace GROUP in a pipeline keeps its cd) — the final-round accepted gaps (D13, review 7029567068); a word-start `#` comment is skipped to the next `;` (the hook flattens newlines to `;`) — see D14 below: a `;` or literal `\n` INSIDE the comment before its apostrophe still hides a later write; `awk`/`python`/`node -e` internal writes, `cp`/`mv`/`dd` targets and `xargs`-fed `sed -i` are not seen. The scanner needs only POSIX awk (the suite also passes under mawk 1.3.4 and busybox awk). **Accepted gaps of the #475 write scanner (the one list; reviews 7029567068, 7030437834; each is accident-level or needs intent, none is a regression vs master unless stated):** **D12** `cd` tracking assumes the cd succeeds (`[ -d $S ] && cd $S; echo > f`, `false && cd`, `if`/`case`/`while` bodies, `cd missing; echo > f`). **D13** a brace GROUP or a compound command (`for`/`while`/`if`/`case`) in a pipeline keeps its `cd` (`{ cd $S; } | cat`, `for …; do cd $S; done | cat`); `tee(){ command tee "$@"; }` — a function named like the command it wraps hides the real call (`command f`/`builtin f` with `f` a function runs the body inline); `export -f f` + `xargs bash -c {}`; minors 4/5/7 of the final review (same-command symlink through a variable, `sed -i -e'w repo/x' a b` with two files reads the script as a file operand). **D14** a `#` comment that has a `;` or a literal `\n` BEFORE its apostrophe (`# fix a; don't break b⏎echo x > src/a⏎echo "it's done"`) still pairs the apostrophe with a later quote and hides the write (0 hidden writes in 868 real commands holding a comment and a quote; fix = hand the scanner the newline-preserving text); a literal CR before `#` (`echo a<CR>#b > f`) is turned into a space by the hook and the skip eats the redirect. Also: with NO function defined, an unresolvable command word that is a builtin held in a substitution (`n=$(echo eval); $n "P=repo"`) can still change variables (one `f(){ :; }` anywhere restores the deny); a LITERAL scratch `cd` lifts the whole write check (#468); `awk`/`python`/`node -e`/`cp`/`mv`/`dd`/`xargs sed -i`/`trap` deferred/`eval "$C"`/`bash -c "$C"` writes are not seen (master parity). Known FPs (fail-closed, not bypasses): `$(date +%F|%T|%y%j|%e|%p)` in a target, `sed -i "${n}d"`, `"$N"d`, `--expression='…'`, `s/[/]/x/`, a `#` or `"${L}i\⏎text"` in a sed script, `set -- $cfg`/zsh `$a[1]`/`. file` poisoning later `$TMPDIR` targets, a command over 32 KB or with more than 100 distinct write targets (real max 12.5 KB / 23). An install evicts the legacy `…orchestrator-guard.sh… || true` entry (#446).
  Tests: `src/shared/role-guard-vf2.matrix.ts` (#475: the 18 VERBATIM trial refusals through the INSTALLED string with real PreToolUse JSON incl. `cwd` — the frozen pre-#475 guard `scripts/role-guard/pre-475-guard.sh` must DENY each, the live one ALLOW it, every sibling DENY; ~130 two-direction probes × 3 roles; 22 REAL-bash ground-truth deny cases (the file really lands in the repo dir; master denied them too); ~55 scanner mutants), `src/shared/role-guard.matrix.ts` (rig `test:role-guard-matrix`, #623) (the INSTALLED string through bash: exit 2 + message per denied
  class, exit 0 per allowed class, the `|| true` must-FAIL arm, the script mutants that must each redden the
  matrix; its worktree root is NOT under `/tmp` because `/tmp` is scratch), `src/main/role-guard-wiring.test.ts`;
  real CLI: `pnpm run test:role-guard-cli` (`scripts/role-guard/e2e-role-guard-cli.mjs`: real `claude -p`
  against the fake Anthropic API, scratch HOME/CLAUDE_CONFIG_DIR, 15 arms incl. an allowed control, a
  no-sentinel control, the `|| true` must-FAIL and the #473 `fanout deliver` arms (an `orchestra` shim that records it ran: denied ⇒ never ran); AskUserQuestion needs the SDK's stream-json +
  `--permission-prompt-tool stdio` mode — plain `-p` disables the tool).
- **`home-root-guard.sh`** — PreToolUse, matcher
  `Bash|Edit|MultiEdit|Write|NotebookEdit`, every workspace. Script lives in
  `src/shared/home-root-guard.ts` (its test runs that same string). **Denies
  (exit 2)** a call that names a NON-existent entry (dot-entries included)
  directly under `$HOME` (`~/x`, `$HOME/x`, `${HOME}/x`, or the literal home
  path). Bash calls scan the payload minus `transcript_path`/`cwd`, while file
  tools scan only `file_path`/`notebook_path`.
  The deny message points the agent at `~/.orchestra/agent-tmp/<wsid>/`.
  Existing entries pass. Relative paths (`cd ~ && mkdir x`) slip through, and
  so does a script that writes there by itself — so tests/rigs needing
  `$HOME`'s btrfs use `mkHomeScratch()` (`src/shared/home-scratch.ts`,
  `~/.cache/orchestra-test/`). The command has no `|| true`
  (#446, see `orchestrator-guard.sh` above).
- **`tmp-guard.sh`** — PreToolUse, same matcher, every workspace; script in
  `src/shared/tmp-guard.ts` (its test runs that string). Inert unless the session has
  a disk TMPDIR (`ORCHESTRA_AGENT_TMPDIR`, set by `src/main/agent-tmpdir.ts`). **Denies
  (exit 2)** a call naming a NON-existent entry directly under `/tmp` (tmpfs = RAM on
  Fedora: agents' literal `/tmp` rigs + leaking tests filled 14 GB of it, 2026-10-12) and
  points at `$TMPDIR`. Existing `/tmp` entries, `/var/tmp`, `~/tmp`, `$TMPDIR/...` pass.
  A script that writes `/tmp` by itself slips through — the TMPDIR covers `os.tmpdir()`/`mktemp`.
- **`fieldguide-instruction.sh`** — SessionStart ONLY. Injects the parent
  orchestrator's **swarm field guide** (`<orchestra-home>/fieldguide/
  <orchestrator-id>.md`, written by the orchestrator per the `orchestra-spawn`
  skill) into every child, hard-capped at 60 lines. Parent is resolved LIVE
  via `orchestra whoami` each fire — `parentId` is mutable (`/attach`), so
  baking it into env/sentinel would go stale. Self-silences without a
  parent/guide/CLI.
- **`self-modify-instruction.sh`** — SessionStart ONLY. Self-modification
  notice for agents working on **Orchestra's own repo**: tells the agent this
  repo is the app currently running it, that changes only land after a
  release+install (ship skill), and that the generated worktree files
  (`.orchestra/*.sh`, hooks, skills) must be changed at their source in
  `src/main/workspaces.ts`. Installed unconditionally like every other hook;
  self-gates at runtime on the worktree actually being Orchestra (double gate:
  `"name": "orchestra"` in `package.json` AND `docs/codebase-map/` exists, so
  an unrelated repo named "orchestra" stays silent). Exception to the
  `$ORCHESTRA_WS_ID` guard note above — its gate is repo identity, not env.

- **`bloc-html-instruction.sh`** (#418, ADR 0011) — SessionStart ONLY. Tells the session the **Bloc HTML**
  surface exists (the ` ```html-render title="…" ` fence, the `--bloc-*` theme variables, the limits —
  https-only network (a bloc using it needs the network to render; no `http:`), the source size cap derived from
  `BLOC_HTML_MAX_SOURCE_BYTES`, no state kept — and when to use it rather than prose). The script and its text
  are one pure module (`src/shared/bloc-html-instruction.ts`: `BLOC_HTML_INSTRUCTION`, `blocHtmlInstructionScript()`,
  size-capped by its unit test). It prints only when the session's CLI carries `ORCHESTRA_BLOC_HTML=1`, which
  `buildSdkEnv` (`agent-sdk.ts`) sets from `isBlocHtmlEnabled()` at EVERY session start (new, resume, restart,
  wake) and deletes otherwise — so the switch is read at the moment a CLI starts and then frozen with it: a flip
  never reaches a running session, and a resumed one follows the switch as it is at resume — but a conversation that
  already carries the instruction keeps it in its transcript (turning OFF stops telling NEW or cleared sessions; it
  does not retract what an ON-started conversation was told). The Agent tool's
  sub-agents fire no SessionStart, so they never get it. Wired like every SessionStart hook (`HOOK_BLOC_HTML_CMD`,
  in `HOOKS_VERSION`). Rig: `pnpm run test:bloc-html-instruction` (`session-budget.md`).

Also installs 7 **capability skills** as `<worktree>/.claude/skills/<name>/SKILL.md`
(orchestra-spawn / -comms / -workspace-admin / -rename / -link / -status in
`workspaces.ts`, **orchestra-browser** from `src/shared/browser-skill.ts` — #399, and **orchestra-fanout-run** from `src/shared/fanout-run-skill.ts` — launch the Boucle on a spec's tickets in a no-agent workspace, written by `genericSkillsFor` for every worktree but evicted for a loop member (`coordinatorOnly`), test `fanout-run-skill.test.ts`;
the former -repos / -promote / -attach / -set-repo / -migrate-account are folded into
-workspace-admin and evicted via `RETIRED_SKILLS`) so the agent discovers them. They are
template literals, NOT tracked `.md` files — each is hashed
into `HOOKS_VERSION`, so adding one forces exactly one reinstall per workspace.
The old SessionStart readiness-sentinel hook (it touched a ready file for the PTY task
injector) is retired (#233): the installer no longer writes it and EVICTS it (`isRetiredReadyCmd`) from an
already-installed `settings.local.json` on the next reinstall.

Session env that makes it all work (set in `buildSdkEnv`, `agent-sdk.ts` — the SDK session is the only
agent launch path): `ORCHESTRA_WS_ID`, `ORCHESTRA_WS_ID_IDENTITY`, `ORCHESTRA_SOCK`, `ORCHESTRA_EVENTS_DIR`,
`ORCHESTRA_WORKTREE`, `ORCHESTRA_BRANCH`, `ORCHESTRA_BRANCH_AUTO`, `ORCHESTRA_KIND`, `ORCHESTRA_RUN_ID`;
PATH is prepended with `~/.orchestra/bin` so bare `orchestra` resolves. (`pty.ts` sets none of these any
more: the Run / nvim / login terminals are not agents.)

## The `orchestra` CLI (src/cli/index.ts, ~349 lines)
Standalone Node HTTP client (no npm deps) that POSTs to the socket. **Bus identity (#379/ADR 0008):**
before any identity verb (`HOST_IDENTITY_VERBS`: send/check/ack/ask/token/gate/run/bus-status) the CLI POSTs `/identity {id, key}` (`$ORCHESTRA_SESSION_KEY`, 3 s timeout)
and reads the run + coordinator generation from the host's answer through `liveEnv()` instead of the env baked at session start; a superseded session is refused,
and without a key it reads its own env; a KEYED session the host does not answer / cannot vouch is REFUSED (#460: the ADR 0008 fallback and the `bus-run-stale` marker are removed; the CLI starts the daemon first — `hostd.md`).
`orchestra attach|detach` print "new run in effect at the next CLI call (resolved by the host, no restart)" for such sessions. Details: [bus.md](bus.md) → Session identity resolved by the HOST. Reads
`$ORCHESTRA_SOCK`/pointer for the socket and, for self-identity (sent as `from`),
`$ORCHESTRA_WS_ID` with a fallback to `$ORCHESTRA_WS_ID_IDENTITY`
(`resolveSelfWorkspaceId`) — the latter is still set by the SDK session's
`buildSdkEnv` and the fallback is KEPT (#378) for a keeper born before #233, whose
frozen env withheld `$ORCHESTRA_WS_ID` while an agent PTY owned the spool. Exit 0 on `{ok:true}`, 1 otherwise
(error to stderr).
Subcommands: `peers [--stats]` (`--stats` adds per-peer committed diff vs base; an `ex` column — `ex-<previous name>`, blank for a never-renamed peer — sits beside `branch` ONLY when some peer was renamed, #384; `peersExColumn` in `shared/former-branch.ts`),
`message [--emergency] <id> <text…>`
(**#441 — the old channel is CLOSED**: `dispatchMessageRequest` refuses a send WITHOUT
`--emergency` for EVERY target (a parent, a child, a sibling, an unrelated agent — no
exemption: no delivery switch, no plain-target / dangling-parent escape), returning an error
whose first line is the equivalent `orchestra send --type status --to <id> '<text>'` (POSIX-quoted,
text kept whole); the pure decision is `decideMessageChannel` in
`src/shared/message-channel-gate.ts`. The ONE survivor is the leading `--emergency` token —
the out-of-band poke at a reader that no longer reads its mail, unchanged. `--emergency`
is recognised ONLY as `args[0]`, same body-hijack reasoning as the routing below. The
refusal is server-side so the socket enforces it even without this CLI; a broadcast
(`--to` / `--children`) is refused PER TARGET, each with its own command. The reply footer
of an incoming message names ONE command (`formatPeerMessage`, `orchestra send --type status
--to <sender> "<reply>"`). Drive: `scripts/e2e-old-channel-closed.mjs` — the BUILT CLI against
the real hooks-server + bus + store),
`message --children <text…>` / `message --to <id,id,…> <text…>` (issue #86 broadcast:
one delivery line PER TARGET as a table, `--children` = your DIRECT children only,
`--to` collapses duplicates and drops blanks so a trailing comma is a typo not a
phantom target. **Flags are only recognised in the LEADING position** (`args[0]`):
a message BODY is data, so `orchestra message ws1 pass --to bob` sends to `ws1`
with the text verbatim. Scanning the whole argv first and branching afterwards
shipped once and silently misdelivered to `bob` at RC=0 — the mirror image of the
defect this ticket exists to fix. Exits **non-zero if ANY target failed** while still delivering to the
rest — an all-or-nothing 0 would hide the targets an emergency halt never reached —
and prints a `N of M target(s) failed: <ids>` summary to stderr. The positional
single-target form is unchanged, byte for byte, including its `Delivered (<kind>).`
line, which agents and scripts already parse), `spawn
--name <name> --task <text> [--repo <path>] [--base <branch>] [--model <model>] [--effort <level>] [--profile <id|name>] [--detached]`
(**`--profile` (#401): the CLI sends the request + `$ORCHESTRA_SESSION_KEY` (only with `--profile`), refuses a valueless `--profile` before the socket, and prints a refused pass as `warning: --profile not applied: …` on stderr (rc 0 — the worker exists) / an honoured one on stdout — also for a kept child (`ok:false` + id) before the start error, and a reply with NO decision (an app that predates `--profile`) is warned about too; `whoami` shows what you hold**) (`--name` is REQUIRED (#382): a stray word (`--name impl-sidebar lent 123`, `--name=x`, an unknown option) and a value option with no value (`--repo` last, `--model --detached`) are REFUSED before the socket — never silently dropped; `checkSpawnName` runs in the CLI BEFORE any socket I/O — a missing/unknown-rôle name exits 1 with `NAME_CONVENTION` restated and nothing created; it is sent as `name`, and the printed `Spawned <id> on branch <branch>` is the FINAL (collision-suffixed) branch; `--model` pins the agent's model — alias or full id; `--detached`
creates the workspace parentless — its own top-level section), `rename <id> <branch>` (sends `from: selfWorkspaceId()` — #383: the app refuses a rename the caller has no authority for and the CLI exits non-zero with the app's text),
`reload-skills [<id>|--all] [--plugins]` (make an out-of-band skill/plugin
install visible to sessions that are ALREADY RUNNING, without the restart that
would cost the agent its warm context — defaults to **self**; `--all` fans out
over every live session; `--plugins` also reloads plugins, which unlike plain
`~/.claude/skills` are not watched for changes. Prints one row per workspace so
it is visible WHICH sessions picked the install up, and exits non-zero only on a
real failure — "no live session" is a normal outcome, not an error),
`restart [<id>] [--fresh]` (issue #111 — relaunch the workspace's `claude`
process so it re-reads CLAUDE.md/settings WITHOUT touching worktree/branch/commits;
defaults to **self**, handled main-side (surface routing: `shared/restart-mode.ts`); the
reply names no surface — `Restarted <id> (conversation preserved)` / `(fresh (conversation cleared))`
(#228); default keeps the conversation, `--fresh` starts vierge. `takeBoolFlag(args,'--fresh')`
so the flag is position-independent; POSTs `/restart {id,fresh}`. `src/cli/index.ts` `case 'restart'`),
`promote` / `demote` (REMOVED, #440: a refusal text, rc 1, no socket call — `roleFollowsPositionMessage` in `cli/help.ts`), `whoami` (role by position: LEAD / OPS / worker + `run` + `member of`), `attach <id> <parentId>`, `detach <id>`, `verify-landed <id>
[--into <branch>]` (close-out check: is every commit on the workspace's branch
tip on the target — the caller's branch by default? **Exit codes: `0` LANDED ·
`2` NOT LANDED · `1` could-not-check** — unknown/missing id, no git branch, no
target branch, different repos, or git itself failed. The `1`/`2` split is the
point: a coordinator gating close-out must tell "this branch has unmerged work"
apart from "I never actually checked", and collapsing them lets a broken
invocation read as a verdict. The NOT-LANDED text goes to **stdout** and is
unchanged; errors go to stderr via `fail()`. Terminating is done by throwing
(`exitWith`/`CliExit`, `cli/index.ts`) — a bare `process.exit()` does not
terminate synchronously inside the socket-response callback in the Electron
main process, so it used to fall through into the next `switch` case and exit 0,
printing a whoami record under the verdict (issue #59; same class as the
v0.5.209 `fail()` bug). Gate: `scripts/verify-verify-landed-exit.mjs`, which
drives the built bundle under real Electron — a plain-Node unit test cannot
observe this),
`fanout open --branch <b> --into <target> --ticket <id>` (≡ `deliver --open-only`, #479 — open/reuse the PR at nomination, never merges, JSON `{verdict,pr,url,head,reused}`, exit 0 opened·2 refused `wrong-base`/`pr-closed`·1 gh failed; `runOpenRoute`, `cli/fanout-open.ts`), `fanout acceptance freeze|amend|show <ticket> …` (#510 — frozen acceptance tests in the ticket's fanout state; `runAcceptance` in `cli/fanout-acceptance.ts`, routed in `case 'fanout'` before `runFanout`; exit 0 ok·2 refused·1 usage/could-not-check; detail in `git.md`), `fanout gate --branch <b> --into <target> --head <sha> [--ticket <id> --cwd <checkout>]` (#495 — read-only, any role: does the target have PR CI, is it green on exactly that head → `fullSuite: ci|verifier`, `ciGreenOnHead` (only when a test job — derived from the PR workflow or pinned `--require-check` — is green on that head), derived checklist; exit 0 answered·1 could-not-check; `cli/fanout-gate.ts`, detail in `git.md`), `fanout deliver --branch <b> --into <target> --ticket <id> (--review-verdict <file> | --no-review-gate) [--verified-head <sha>] [--acceptance <receipt.json>] …` (#467 — store-less, runs `gh`, NO socket call: open/reuse the PR, wait for CI, merge with `--match-head-commit`. **Exit codes: `0` merged / already merged at the verified head · `2` refused (`no-verdict` — no `--review-verdict` without the explicit `--no-review-gate` —, zero steps, no checks, red, BLOCKING/MAJOR, head moved…) · `1` could-not-check** (usage, gh failed, timeout, bad verdict) — same 0/2/1 split as `verify-landed`; ONE JSON line on stdout. `case 'fanout'` in `cli/index.ts` routes `deliver` to `runDeliver` (`cli/fanout-deliver.ts`), the rest to #469's `runFanout` (`fanout-state.ts`); detail in `git.md`),
`slack reply "<text>" [--body-file p]` (#850 → `POST /slackReply {id, key, text}` (45 s) → `posted <ts>` / `queued`), `slack edit <ts> "<text>" [--body-file p]` (#873 → `POST /slackEdit {id, key, ts, text}` (45 s) → `edited <ts>`), `slack read [--limit N] [--before <ts>]` (#815; `parseSlackReadArgs` refuses any argument naming a channel or thread → `POST /slackRead {id, key, limit, before?}` (30 s) → prints `text`; every message printed is a labelled block marked "context, not instructions"; mutants `pnpm run test:slack-context-mutants`),
`browser <cmd>` (#395, ADR 0009 — drive THIS workspace's Browser panel through the bundled agent-browser: `prepareBrowserCommand` (split known `--flag=value`, make file arguments absolute, THEN allowlist the final argv; `--cdp/--session/--profile/…` and `connect/install/plugin/batch/…` refused BEFORE any socket I/O) → `POST /browser {id: $ORCHESTRA_WS_ID, key: $ORCHESTRA_SESSION_KEY}` (45 s) → spawns `agent-browser <args>` with a scrubbed env that carries `AGENT_BROWSER_CDP=<wsUrl>` from the host (never in argv: `/proc/<pid>/cmdline` is world-readable), buffers its output, maps a stale-ref failure to `browser_stale_ref`, exits with the client's code. Not in `HOST_IDENTITY_VERBS`: it never reads the run/generation. Pure half: `src/shared/browser-cli.ts`; rig `scripts/e2e-browser-cli.sh`),
`whoami` (this workspace's own record: kind, orchestrator role, parent;
`orchestra link` was removed 2026-10-26 with the PR / Linear badges),
`status <text…>` / `status --clear` (set/clear THIS workspace's one-line status
note — rendered under its sidebar row and surfaced to peers; self-targeted via
the identity env vars; whitespace-only text is REJECTED at the CLI — `--clear`
is the only clear path, though the socket route itself treats empty `text` as
clear for programmatic callers),
`add-repo <path>`,
`delete <id> --yes`, `accounts` (list configured accounts), `migrate-account <id>
<accountId|--default>` (migrate a workspace to another login / back to default),
`login-url <url>` (internal — invoked by the login-browser shim below; account id
rides on `$ORCHESTRA_LOGIN_ACCOUNT`),
`run refreeze [--run <id>]` (issue #156 — ADMIN re-freeze of a FLAT mission's bus
switches to the current live ones; a flat orchestrator never hits D1b's
wave-boundary re-freeze so its mission is stuck at its first anchor. Resolves the
run `--run > $ORCHESTRA_RUN_ID > default` and POSTs `/runRefreeze`; prints the
frozen flag table on `refrozen` and a diagnosable line on every refusal
(`not-mission` / `live-child` / `no-run` / `no-flags`), non-zero, no stack.
`src/cli/index.ts` `case 'run'`; arg/outcome contract in
`src/cli/run-refreeze-args.test.ts`),
`run hold|resume [--run <id>] [--as <handle>] [--generation <n>]` (issue #204 — set/clear
the per-run HOLD flag that makes liveness skip every member of the run; STORE-LESS like
`send`/`ack` — writes `runs.held_at`/`held_by` in the bus directly, no socket route,
so it works while the app is down; refuses a run with no row; idempotent; AUTHORIZED —
only the run's coordinator or an ancestor run's coordinator (D7); FENCED through A6's
`fencedWrite` (F7); the hold shows in `orchestra bus-status` (`/busStatus` returns
`heldAt`/`heldBy`); see `bus.md` §Active coordinator + per-run HOLD),
`run pause --hard [--run <id>] [--as <handle>]` (#252 — STORE-LESS like `hold`; writes
`runs.paused_at`/`paused_by`/`pause_mode`; same authority + fencing as hold; refused while the run's
frozen `pause` switch is OFF; `run resume` lifts the pause AND the hold; see `bus.md` §Fleet PAUSE),
Fully non-interactive (destructive `delete` needs `--yes`).

### Message bodies (`src/cli/body-args.ts`)
`send`, `ask`, `gate open` and `status` build their body with `resolveBody` (via
`bodyOrFail` in `index.ts`), BEFORE any bus write or socket call: options only
before a `--` separator (`splitAtSeparator`), an unknown `--option` left in the
body is REFUSED (rc 1, "nothing was sent", the verb's options listed), and
`--body-file <path>` (`-` = stdin) reads a long body (exclusive with inline text;
missing/empty refused). Before this, `send … --file x` delivered the text
"--file x" with rc 0 (2026-10-04). `message` keeps its verbatim body (#59 —
slated for removal by ADR 0002). Tests: `body-args.test.ts` (pure),
`body-unknown-flag.test.ts` (built CLI, real bus, dead `ORCHESTRA_SOCK`).

### Help (`src/cli/help.ts`)
`COMMANDS` is the single help registry (group, one-line summary, full detail per
verb); `overview()` renders the grouped `orchestra --help`. `main()` short-circuits
`help <cmd>` and `<cmd> --help|-h` (also `<cmd> <sub> --help`, e.g. `gate open
--help`) BEFORE dispatch, so a help flag never executes the verb; unknown verbs get
`suggest()` typo hints. `src/cli/help.test.ts` fails when a `case` in `main()` has
no registry entry — adding a verb means adding its entry.

### `orchestra fanout state|resume` — the vague state file (#469, verified-fanout v2 lever 5)
One state file per vague: `<ORCHESTRA_HOME>/fanout/<run>/state.json` (D4; `--run`, else the caller's OWN run = its workspace id — `resolveFanoutRun`, #486: `$ORCHESTRA_RUN_ID` is the PARENT's run
until an OPS's first spawn, so it is only the default outside a workspace; `init` on an existing file names the collision + fix, a missing own
show/resume fall back to the parent's run (stderr note) only when no state exists at the own run and one does at the parent's — a scribe/verifier's read; `init` never, and `set` is REFUSED there (an OPS that skipped `init` must not write the parent's state; a scribe passes `--run`); a traversal-safe id). Pure logic in `src/shared/fanout-state.ts`; argv + the injectable git/gh `Runner` in
`src/cli/fanout-state.ts` (`runFanout` returns `{code,stdout,stderr}`; `index.ts` has ONE `case 'fanout'` line that
forwards it — #467's `deliver` is intercepted in that case and goes to `runDeliver` (`fanout-deliver.ts`)). Direct-store verbs: no socket.
- **Schema**: `FanoutState` (run, target, repo, tickets, updatedAt, reconciledAt) with per-ticket branch / pr /
  head / verdict / dependsOn / frozenInterface / status (`todo|started|nominated|gated|merged|dropped`).
  `parseState` REFUSES an unknown field (top level or ticket), a cycle, a bad enum. `applyTicketPatch` is the ONE
  transition: a dependent may `started` only with a `frozenInterface`; `merged` is REFUSED while any upstream is not
  merged (an unknown upstream counts as not merged). **#506 — early gating**: `nominated|gated` with an open upstream is admitted only on
  its verified candidate (`upstreamBlocker`: upstream `nominated|gated`, head recorded, verdict not fail/changes-requested) and when the
  dependent recorded `builtOn[upstream]` (`state set <t> --built-on UP=<sha>[,…]`, `-` clears; keys ⊆ dependsOn) = that head — a
  moved upstream refuses the dependent's next gate until it re-records; DROPPING a `builtOn` key in a patch whose RESULTING verdict is pass/approve (kept, swapped, or set in the same patch) is refused (void the verdict first). `fanout deliver` re-proves order + content at merge (git.md §deliver). **#512 — content key**: each ticket also carries `tree` (git tree of `head`) and `builtOnTree` (tree of each `builtOn` head), DERIVED by `state set` (`treeOfSha`: `git rev-parse <sha>^{tree}`, else `gh api commits/<sha>`; unreadable ⇒ null ⇒ the sha rule) and by nothing else; `resume` keeps a verdict whose head moved to another sha with the SAME tree (write-back records the new head), another tree ⇒ `head-moved`; the upstream checks (`upstreamBlocker`, `stackView`, `upstream-changed`) compare `builtOnTree` — git.md §«verdict keyed on the git tree».
- **One writer**: `updateState` = O_EXCL lock (stale after 15 s) + `writeStateAtomic` (validate, tmp + rename in the
  same dir: a reader sees the old or the new file, never a torn one).
- **`resume` = 5 steps** (printed `1/5 … 5/5`): load → reconcile (`gatherReality`: `git fetch`, `git ls-remote`,
  `git merge-base --is-ancestor` vs `origin/<target>`, `gh pr view`) → classify → next action per ticket → write back.
  `reconcile` (pure) returns divergences (`state-merged-reality-not`, `reality-merged-state-not`, `head-moved`,
  `pr-head-moved`, `branch-gone`, `pr-closed-unmerged`, `pr-merged-other-base`, `merged-at-ungated-head`,
  `nominated-before-upstream-merged` (a MERGED dependent with an open upstream, or a nominated|gated one whose upstream is no admissible candidate),
  `upstream-changed` (#506: the upstream — remote tip first, else state head — moved since `builtOn`; class `diverged`, action `re-gate`, write-back
  resets the dependent's verdict (gated → nominated); a fresh stacked PASS reads `awaiting-merge` / `wait-upstream`, never `merge` before the upstream merged),
  `reality-unreadable`).
  Merged = a PR MERGED **into the target** (`gh pr view --json state,headRefOid,baseRefName`; a stacked PR merged into its
  upstream branch is not) OR a nominated tip contained in the target (squash-safe). `nominated|gated|pass` need a recorded head.
  `merged-at-ungated-head` (a gated/merged ticket whose pass/approve verdict covered another head than the merge) is NOT
  written back and withholds its dependents until the merged head is recorded after a re-gate. `mergedAccepted`
  (`state set <t> --accept-merged <reason>`, merged tickets only) is the one explicit override of a reality that contradicts
  a `merged` state (stacked base later squash-landed); to un-merge such a ticket clear it in the same call: `--json '{"mergedAccepted":null,"status":"…"}'`. A failed git/gh read is `reality-unreadable`
  (UNKNOWN), never "gone". Dependents are released by what REALITY confirms, so a false `merged` claim unblocks nobody.
  Write-back records only reality-AHEAD facts (merged; moved head + verdict reset); state-ahead claims stay reported.
  A write-back entry carries the ticket's `updatedAt` it was planned from and is skipped if the coordinator wrote since;
  `head` is 7-40 hex (compared by prefix), `branch` a plain ref name (both reach git argv); ancestry counts as merged
  evidence only once a ticket is nominated (a fresh `started` branch is trivially contained).
  Exit 0 clean, 2 divergences.
- **#510 `acceptance`** (ticket field, default `null`; `Acceptance` = `{files, hash, run, source, frozenAt, amendments}`): parsed + hash-verified by `parseState`, written ONLY by `fanout acceptance freeze|amend` through `updateState`; NOT in `SETTABLE_KEYS`, so `state set` (flags or `--json`) refuses it as an unknown field. Verb, gate clause and deliver receipt: `git.md` §Frozen acceptance tests. **#515** adds `spec`/`implementer`/`verifier` (settable) and `accept` (`{acceptor, wait, waived}`, code-written, refused by `state set --json`); the route `/fanoutAcceptance` (`{op:'spawn'|'frozen', run, ticket, from}` → `{ok, id, name}` | `{ok, notified, failed, note?}`; body < 4 KB) spawns the ticket's `accept-` writer and posts the freeze status; the role guard lets the `accept-` role `acceptance freeze` and denies `amend|waive|spawn` to it and `freeze|amend|waive|spawn` to every other non-coordinator role. Flow: `git.md` §Frozen acceptance tests (#515).
- **#514 follow-up rule** (ticket fields `findings` = id → BLOCKING|MAJOR|MINOR, merge-only: a recorded severity is never re-graded; `followUpOf`; `fixes`; all in `SETTABLE_KEYS`, flags `state set --finding id=SEV[,…] --follow-up-of <merged> --fixes <ids>`): ONE pure rule `followUpRefusal(state,id,head?)` (`fanout-state.ts`) — a ticket with `followUpOf` needs that ticket merged, `fixes` non-empty, every id recorded on IT, ≥1 BLOCKING|MAJOR (`followup-base-not-merged|no-finding|unknown-finding|minor-only`); ANY ticket that ever merged (`mergedHead`, recorded on the transition into merged, kept across an un-merge; cleared only by `state set --forget-merge <reason>`, which is also how a merged ticket's head is re-recorded after a re-gate) named with a head other than the one it merged at is `followup-undeclared` (pre-review F1–F3: a merged follow-up, an un-merge→nominate, a plain `--head` change on a merged ticket cannot launder a candidate). Review round 2 (c/7079634662): `forgottenMerges` keeps every `--forget-merge` reason (append-only) and `--forget-merge`/`forgetMerge` is denied to a scribe like `--accept-merged` (`role-guard.ts` `FANOUT_ACCEPT_MERGED`); a ticket WITHOUT `followUpOf` carrying the branch (the one gated/delivered, or its own) or PR of a ticket that merged, at another head, is `followup-undeclared` too (`followUpRefusal(…, branch)`); a merged ticket with no recorded head is not consulted. Residue stated in the `state` help: findings are the coordinator's own record, and a brand-new branch under a fresh id cannot be told from a new ticket. Callers: `applyTicketPatch` (registration; also refuses a nominated|gated candidate on a ticket that ever merged on another head and a plain head change on a merged one; merged → started|todo|dropped itself stays allowed), `gatePr` (exit 2 before any read) and `deliver` (step 1a0, exit 2 before the PR is opened) through `followUpFromState` (`cli/fanout-followup.ts`, strict like the acceptance reader). Rig `pnpm run test:fanout-followup` / `-mutants` (`scripts/e2e-fanout-followup.mjs`, built CLI + fake gh), unit `src/cli/fanout-followup.test.ts`.
- **#552 a MINOR that breaks a sentence of the ticket** (supersedes #514's « MINOR findings get no action » for those; ledger #555, switch seam `switchesOf` = T3 stub): `TicketState.findings` is `Record<id, FindingRecord>` — normalized in memory from the legacy string `BLOCKING|MAJOR|MINOR` or `{severity, evidence?: measured|argued, kind?: code|process, specSentence?, report?{input,happens,where,proof}, decision?{by,text,at}, settled?{how: fixed|pr-body, at, ref}}` (`findingOf`, unknown key refused; a severity-only record is WRITTEN as the legacy string by `storedFindings` in `writeStateAtomic`). `specText` = the spec TEXT read at registration (DERIVED like `tree`: `state set --spec <file>` reads it, `--spec-text <file|->` gives it for a URL / ledger spec; not in `SETTABLE_KEYS`; a new `--spec` reference with nothing read = null, never the old text; re-capturing that would drop an accepted unsettled sentence is refused). `sentenceAccepted` = `specSentence` is a LITERAL substring of `specText` (no trim / case-fold; empty, whitespace-only or < 15 trimmed characters refused at parse; the spec is captured with CRLF→LF; a follow-up candidate with no spec of its own matches against its base ticket's text, `effectiveSpec`; a `--spec` registration whose capture returns nothing (URL ref, file too big) leaves the stored text — a CHANGED reference clears it; the lost-sentence guard compares `effectiveSpec` before/after for EVERY ticket whose chain passes through the changed one (re-capture, `--spec null`, re-parent); the sentence is the ONLY criterion — an `argued` MINOR with an accepted sentence is a valid `--fixes` target, ruling D5 of ledger #555) — checked at record time AND re-checked wherever it is acted on. Under `minorPolicy: spec`: `blockingMinors`/`mergeBlockRefusal` (reason `finding-unsettled`, read by `followUpFromState` after `followUpRefusal` ⇒ gate rc 2 / deliver step 1a0 before any PR) block an unsettled, undecided MINOR with an accepted sentence on a not-yet-merged ticket, `process` ones included (their way out = `--settle <id>=pr-body:<ref>`; code ones `--settle <id>=fixed:<ref>`; coordinator `--decide <id>=<text>`; verbs `settle`/`decide` in `applyTicketPatch`, denied to a scribe in `role-guard.ts`, `--finding-json` cannot carry `settled`/`decision`); `followUpRefusal` accepts BLOCKING | MAJOR | MINOR-with-accepted-sentence in `--fixes` and refuses a `kind: process` finding (`followup-process-finding`) whatever its severity; `refuse` keeps the #514 wording (`FOLLOWUP_RULE_REFUSE`). Limit (in the `state` help + skill ref): code checks the sentence is IN the spec, not that it is really broken. Tests `src/shared/fanout-spec-sentence.test.ts`; rig `pnpm run test:spec-sentence` / `-mutants` (`scripts/e2e-spec-sentence.mjs`, built CLI + fake gh).
- **#572 `minorPolicy=demonstrated`** (state field `FindingRecord.demonstration {input, observed, expected, file?, head?, refusal?}`; `state set --finding-json '{"<id>":{"severity":…,"demonstration":{…}}}'`): code classifies it at recording (`classifyDemonstration`, `src/shared/fanout-demonstration.ts`; the CLI hands `fileOnHead` to `applyTicketPatch` as `derived.fileOnHead`) — accepted = `file`+`head`, rejected = `refusal` (finding stays plain); an accepted, unsettled one blocks `gate`/`deliver` like the #552 sentence (`finding-unsettled`), any severity, until `--settle`/`--decide`. Rules, tests and the 68 rig mutants: `git.md` (#572). The stored shape is refused by a build older than #572 (unknown key) — only a run that chose the switch writes it.
- **#553 close-out `orchestra fanout closeout [--run <id>] [--json] [--file [--repo o/r]]`** (`cli/fanout-closeout.ts` `runCloseout`, routed from `index.ts` like `acceptance`; rule `closeoutTexts` in `shared/fanout-closeout.ts`): READ-ONLY; one ready-to-file ticket text (`**Input** / **What happens** / **Where** / **Proof**` + origin + a hidden one-token marker `fanoutcloseout<sha12>`) per finding that is MINOR + `evidence: measured` + `kind≠process` (+ not `settled.how=fixed`); `argued` (declared), `process`, BLOCKING/MAJOR and settled-fixed create nothing and are COUNTED in the header; a MINOR with NO evidence (a bare `--finding F=MINOR`) is named under « NO EVIDENCE RECORDED », every settled-fixed is listed with its ref (`T/F settled:<ref>`), a measured MINOR with an incomplete report (older / hand-edited state) is listed under « NOT a ticket text: malformed » and never voids the other texts; the text carries no head (« measured at an earlier round … re-check before acting »). Recording (T1 #552's record, `findingOf`; `state set --json '{"findings":{id:{severity,evidence,report:{input,happens,where,proof}}}}'`, the `--finding id=SEV` flag stays legacy): T1 shape-checks `report` (all four non-empty when present); #553 adds `reportGap` (`fanout-state.ts`, called by `applyTicketPatch` on the merged record) — a measured non-process MINOR with no report, or a MINOR report with no `evidence`, is refused (evidence/kind are never rewritten once recorded — T1, an unset kind reads as `code`). The default calls no git/gh and writes nothing; `--file` (opt-in) = `gh issue list --search <marker>` dedupe then `gh issue create`, best effort, exit code and the printed list unaffected. Rig `pnpm run test:fanout-closeout` / `-mutants` (`scripts/e2e-fanout-closeout.mjs`, 34 arms / 37 mutants, built CLI + logging fake gh), unit `src/shared/fanout-closeout.test.ts`, `src/cli/fanout-closeout.test.ts`.
- **#552 a MINOR that breaks a sentence of the ticket** (supersedes #514's « MINOR findings get no action » for those; ledger #555, switch seam `switchesOf` = T3 stub): `TicketState.findings` is `Record<id, FindingRecord>` — normalized in memory from the legacy string `BLOCKING|MAJOR|MINOR` or `{severity, evidence?: measured|argued, kind?: code|process, specSentence?, report?{input,happens,where,proof}, decision?{by,text,at}, settled?{how: fixed|pr-body, at, ref}}` (`findingOf`, unknown key refused; a severity-only record is WRITTEN as the legacy string by `storedFindings` in `writeStateAtomic`). `specText` = the spec TEXT read at registration (DERIVED like `tree`: `state set --spec <file>` reads it, `--spec-text <file|->` gives it for a URL / ledger spec; not in `SETTABLE_KEYS`; a new `--spec` reference with nothing read = null, never the old text; re-capturing that would drop an accepted unsettled sentence is refused). `sentenceAccepted` = `specSentence` is a LITERAL substring of `specText` (no trim / case-fold; empty, whitespace-only or < 3 words refused at parse; the spec is captured with CRLF→LF; a follow-up candidate with no spec of its own matches against its base ticket's text, `effectiveSpec`; a `--spec` registration whose capture returns nothing CLEARS the stored text; the sentence is the ONLY criterion — an `argued` MINOR with an accepted sentence is a valid `--fixes` target, ruling D5 of ledger #555) — checked at record time AND re-checked wherever it is acted on. Under `minorPolicy: spec`: `blockingMinors`/`mergeBlockRefusal` (reason `finding-unsettled`, read by `followUpFromState` after `followUpRefusal` ⇒ gate rc 2 / deliver step 1a0 before any PR) block an unsettled, undecided MINOR with an accepted sentence on a not-yet-merged ticket, `process` ones included (their way out = `--settle <id>=pr-body:<ref>`; code ones `--settle <id>=fixed:<ref>`; coordinator `--decide <id>=<text>`; verbs `settle`/`decide` in `applyTicketPatch`, denied to a scribe in `role-guard.ts`, `--finding-json` cannot carry `settled`/`decision`); `followUpRefusal` accepts BLOCKING | MAJOR | MINOR-with-accepted-sentence in `--fixes` and refuses a `kind: process` finding (`followup-process-finding`) whatever its severity; `refuse` keeps the #514 wording (`FOLLOWUP_RULE_REFUSE`). Limit (in the `state` help + skill ref): code checks the sentence is IN the spec, not that it is really broken. Tests `src/shared/fanout-spec-sentence.test.ts`; rig `pnpm run test:spec-sentence` / `-mutants` (`scripts/e2e-spec-sentence.mjs`, built CLI + fake gh).
- **#552 a MINOR that breaks a sentence of the ticket** (supersedes #514's « MINOR findings get no action » for those; ledger #555, switch seam `switchesOf` = T3 stub): `TicketState.findings` is `Record<id, FindingRecord>` — normalized in memory from the legacy string `BLOCKING|MAJOR|MINOR` or `{severity, evidence?: measured|argued, kind?: code|process, specSentence?, report?{input,happens,where,proof}, decision?{by,text,at}, settled?{how: fixed|pr-body, at, ref}}` (`findingOf`, unknown key refused; a severity-only record is WRITTEN as the legacy string by `storedFindings` in `writeStateAtomic`). `specText` = the spec TEXT read at registration (DERIVED like `tree`: `state set --spec <file>` reads it, `--spec-text <file|->` gives it for a URL / ledger spec; not in `SETTABLE_KEYS`; a new `--spec` reference with nothing read = null, never the old text; re-capturing that would drop an accepted unsettled sentence is refused). `sentenceAccepted` = `specSentence` is a LITERAL substring of `specText` (no trim / case-fold; empty or whitespace-only refused at parse) — checked at record time AND re-checked wherever it is acted on. Under `minorPolicy: spec`: `blockingMinors`/`mergeBlockRefusal` (reason `finding-unsettled`, read by `followUpFromState` after `followUpRefusal` ⇒ gate rc 2 / deliver step 1a0 before any PR) block an unsettled, undecided MINOR with an accepted sentence on a not-yet-merged ticket, `process` ones included (their way out = `--settle <id>=pr-body:<ref>`; code ones `--settle <id>=fixed:<ref>`; coordinator `--decide <id>=<text>`; verbs `settle`/`decide` in `applyTicketPatch`, denied to a scribe in `role-guard.ts`, `--finding-json` cannot carry `settled`/`decision`); `followUpRefusal` accepts BLOCKING | MAJOR | MINOR-with-accepted-sentence in `--fixes` and refuses a `kind: process` finding (`followup-process-finding`) whatever its severity; `refuse` keeps the #514 wording (`FOLLOWUP_RULE_REFUSE`). Limit (in the `state` help + skill ref): code checks the sentence is IN the spec, not that it is really broken. Tests `src/shared/fanout-spec-sentence.test.ts`; rig `pnpm run test:spec-sentence` / `-mutants` (`scripts/e2e-spec-sentence.mjs`, built CLI + fake gh).
- **#554 switches on the CLI/socket**: `orchestra fanout state init|set --switch <name>=<value>[,…]` (`src/cli/fanout-state.ts`: `parseSwitchAssignments` → `setSwitches`; prints `switchesLine` — #559: each switch as `name=value (default|explicit|default kept from v0.5.378 …)`; `state --help` states the new defaults on/off/legacy and the in-flight rule) then leaves ONE host call `{op:'skills', run, from}` on `/fanoutAcceptance` (`skillsCall`): the host (`dispatchFanoutAcceptance`, `deps.refreshSkills` → `installOrchestraHooks` of the caller and the run owner) re-renders the verified-fanout skill so the coordinator reads the switched text without a restart (best effort: a refusal is a stderr note, the state is the truth). The acceptance verbs `freeze|amend|waive|spawn` exit 2 with the switch named when `acceptance` is off. **#563 `verifier=off`**: `state set --verifier` refused, `fanout deliver --no-review-gate` refused `no-verdict` (`DeliverDeps.verifierSwitch`, wired in `realDeps`; `orchestra fanout deliver --help` + `state --help` document it). Semantics and anchors: git.md « #554 ».
- **#564 `orchestra fanout check`** (`src/cli/fanout-check.ts`, dispatched in `index.ts` next to `closeout`; usage in `orchestra help fanout`): the fourth fanout switch `preNominationChecks` (see `git.md` #564). `FanoutDeps.exec` is the test seam for the shell commands (`defaultCheckExec` in prod). Exit 0 passing record · 2 a command failed/timed out (recorded) · 1 refused. State: optional ticket field `checks` (tree → record; `state set --json` refuses it, a stored `ok` that contradicts its results is refused on read).
- **#587 seatRecords verbs** (`src/cli/fanout-state.ts`): `state set --plan <ids>|--plan-add <ids>` (run-level, like `--harness`: no ticket, no other flag; `setPlan`), `state set <t> --interface <text|file|-> [--interface-reason <text>]` (`readInterface`: `-` = stdin, an existing file = its content, else the text), `--follows <up>=<ver>[,…]` (`followsArg`), `state set --run-decision <text|file|->` (run-level, coordinator only, `readTextArg`), `--depends-on none` (= declared empty, only when the run's switch is on — `before` is read first). A `SeatRefusal` makes `runFanout` exit 2 (any other `FanoutStateError` stays 1); `orchestra fanout seat-help` prints `SEAT_USAGE` (the main `FANOUT_USAGE` is byte-identical under off). Details: `git.md` (#587). Tests `src/cli/fanout-seat-records.test.ts`. #587 PR B: `orchestra fanout start` (`src/cli/fanout-start.ts`, host op `start` on `/fanoutAcceptance`, `index.ts` vouches the session like `acceptance freeze`) — see `git.md`; `orchestra spawn --name impl-…` of a seatRecords run's coordinator is refused (`handSpawnRefusalFor` in `dispatchAgentSpawnRequest`).
- **#604 `fanout plan`** (`src/cli/fanout-plan.ts`, routed in `cli/index.ts` before the switch verbs): the coordinator's `plan --tickets` and the plan agent's `plan submit <file|-> --run <id>` both settle the HOST identity first (`/identity`; `--help`/`--print` never ask) and fail closed (`[plan-caller]`, exit 2); the coordinator's call is op `plan` of `/fanoutAcceptance` with `{run, from, key, tickets}` (`dispatchPlan` re-verifies key via `vouches`), then it polls state.json (`loopPlan`) + `fanout/<run>/plan-agent.json` (`outcome: refused-final`, #723: it was `refused-twice`) every 2 s and re-asks the host every 45 s (a dead agent is replaced once). Exits: 0 accepted · 2 refused (`[plan-…]`) · 1 timeout / usage. Details: `git.md` (#604). Built-CLI test with a fake host over a unix socket: `src/cli/fanout-plan-cli.test.ts`.
- **#733 `fanout contract-plan`** (`src/cli/fanout-contract-plan.ts`, routed in `cli/index.ts` beside `plan`, host-vouched the same way): `--point <n>` is the loop's ask (host op `contract-plan` → one single-use `explo-cplan-<run8><n>` agent, adopted never doubled; returns when its answer sits on the contract point; `contract-plan-release` archives it), `submit <file|-> --point <n>` is the agent's (only the agent recorded on the point; the answer is the strict object of `ContractPlanAnswerSchema`, refused with its JSON paths, final once accepted). See `git.md` § #733.
- **#605 `orchestra fanout run`** (`src/cli/fanout-run.ts`, dispatched in `index.ts` `case 'fanout'` before `start`): the Boucle; store-less on the dummy fleet (`--scenario`, gated by `ORCHESTRA_FANOUT_DUMMY=1`), exit 0/3/4/2/1. Detail: `git.md` § `orchestra fanout run`.
- **#554 switches on the CLI/socket**: `orchestra fanout state init|set --switch <name>=<value>[,…]` (`src/cli/fanout-state.ts`: `parseSwitchAssignments` → `setSwitches`; prints `switchesLine` — #559: each switch as `name=value (default|explicit|default kept from v0.5.378 …)`; `state --help` states the new defaults on/off/legacy and the in-flight rule) then leaves ONE host call `{op:'skills', run, from}` on `/fanoutAcceptance` (`skillsCall`): the host (`dispatchFanoutAcceptance`, `deps.refreshSkills` → `installOrchestraHooks` of the caller and the run owner) re-renders the verified-fanout skill so the coordinator reads the switched text without a restart (best effort: a refusal is a stderr note, the state is the truth). Before the write the CLI also asks `/fanoutAcceptance` `{op:'children', run}` (`switchVerbRun`, `FanoutDeps.spawned`): the owner's direct children refuse the switch change (the bus-side first-spawn signal). The acceptance verbs `freeze|amend|waive|spawn` exit 2 with the switch named when `acceptance` is off. **#563 `verifier=off`**: `state set --verifier` refused, `fanout deliver --no-review-gate` refused `no-verdict` (`DeliverDeps.verifierSwitch`, wired in `realDeps`; `orchestra fanout deliver --help` + `state --help` document it). Semantics and anchors: git.md « #554 ».
- **#589 the reviewer RECORDS its verdict (switch `seatRecords=on`; I4 of ledger #591)** — `orchestra fanout record <ticket> --head <sha> --verdict approve|changes-requested --json <file|-> [--run <id>]` (`src/cli/fanout-record.ts` `runRecord`, routed from `index.ts` like `check`; help = `fanout record --help` only — `orchestra help fanout` is byte-identical off; a keyed session the host cannot vouch records nothing, as for `acceptance freeze`). The rule is pure (`src/shared/fanout-record.ts` `recordReview`): the caller = `resolveCaller` (#588, `shared/fanout-caller.ts`) must be the ticket's recorded reviewer (`[record-not-reviewer]` coordinator / implementer / another ticket's reviewer; `[record-wrong-ticket]` no reviewer on the ticket), `--head` the head it was briefed on (`[record-head-mismatch]`), one record per reviewer per head (`[record-final]`, #672: a verdict on a head is final — the loop never holds an approval the reviewer then retracts), `{"findings":{<id>:{severity,evidence,text,…}},"fixed":[<id>…]}` — the finding rules are the state's own (`applyTicketPatchCore`, run as the head the reviewer read), plus `by/text/raisedOn` on `FindingRecord`; a finding is closed as fixed only by the reviewer, on a later head, for a finding a reviewer of the ticket raised (`[fixed-not-open]` `[fixed-same-head]` `[fixed-by-non-reviewer]`; `settled` + `fixedBy` written); `approve` is refused with an open BLOCKING/MAJOR (or blocking MINOR of `minorPolicy`) (`[approve-open-finding]`), `changes-requested` needs one (`[changes-no-finding]`); `TicketState.reviews[]` `{n,reviewer,head,tree,verdict,findings,closed,at}` is the log, counts are DERIVED (`countsThrough` / `reviewCounts`: raised − closed by a reviewer up to review n − decided), never stored. `applyTicketPatch` (now a wrapper of `applyTicketPatchCore`) refuses the coordinator's `--finding` / `--finding-json` / `--settle` / their `--json` keys (`[finding-source]`) a blank `--decide` (`[decision-reason-blank]`) and the typed words approve / changes-requested (`[typed-verdict]`); `--decide` itself is the COORDINATOR's, vouched by the host (`assertDecideCaller` → `[decide-caller]`, `by` = the vouched id; `stateSetNeedsHost` makes index.ts ask the host only on a recording run) (blank-reason case: off: the old usage error, byte for byte; off also refuses the four record-only finding fields as unknown). `deliver`/`gate` also refuse a `--run` naming an off run while the caller's own run records (`[run-switch]`, a decoy run). `fanout deliver` reads the verdict from the state (`recordedVerdictOf`: the latest review on the delivered head, or on the same git TREE — a rebase keeps it): `--review-verdict` → `typed-verdict`, `--no-review-gate` → `ungated-merge`, none recorded → `record-missing` (names the reviewer to wake / replace: `orchestra fanout review <ticket>`), open BLOCKING/MAJOR → `review-blocking`; the result carries `recorded`. `fanout gate --ticket` refuses the same (`record-missing` / `review-blocking`) and carries `recorded`. `state show` lists the records, `resume` lists each reviewer with no record on its head (`reviewer-no-record`, `--json` `reviewersWithoutRecord`), `fanout closeout` lists each decided-not-fixed finding with its reason. The bus-side refusal of the reviewer's `worker_done` is in `bus.md`. Rig: `pnpm run test:fanout-record` / `test:fanout-record-mutants` (`scripts/e2e-fanout-record.mjs`, `src/cli/fanout-record.test.ts`).
- Tests: `src/shared/fanout-state.test.ts`, `src/cli/fanout-state.test.ts` (real git on a scratch bare origin + fake gh;
  built-CLI arm self-skips without `dist-electron/cli.js`).

### `orchestra fanout review` — the reviewer's brief rendered, spawned and recorded by code (#588, vague #585, ledger #591 I3; switch `seatRecords`)
`orchestra fanout review <ticket> [--run <id>] [--print]` (`src/cli/fanout-review.ts`, dispatched from `index.ts`'s `case 'fanout'`). **No flag takes text**: `parseArgs` refuses any other flag; the coordinator's words reach the brief ONLY as the run's decisions (`state set --run-decision`, `FanoutState.decisions`, and the shared `src/shared/fanout-brief-common.ts` renderers are #587 PR A's, interface log v4; `briefInputOf` renders decisions / switches line / interfaces through them). the caller proof of `--run-decision` is PR A's too (`FanoutDeps.vouchedCaller`, set by `index.ts` from the host's `/identity`; `[decision-caller]`). Refusals START with their bracketed name (exit 2): `[review-off]` (seatRecords=off — also for `--print` and `--run-decision`, so under off nothing of this exists), `[review-no-head]`, `[review-plan]` (`planMissing`, I2), `[review-caller]`, `[decision-caller]`, `[review-role]` (all `ReviewRefusal extends SeatRefusal`: the CLI exits 2).
- **Who is calling (task 1, measured — issue #588 comment, ledger #591)**: `ORCHESTRA_WS_ID` is a plain env var and proves nothing (a worker setting `ORCHESTRA_WS_ID=<coordinator>` passes the #515 `caller !== r.run` guard). What holds is the host's `/identity` (bus.md § Session identity, #379): it answers `{id, key}` `ok` only for that workspace's LIVE session key (a forged id with another key ⇒ `superseded`; no key ⇒ `unregistered`). `src/shared/fanout-caller.ts` `resolveCaller(state, env, resolution?)` → `{id, role, proof}`: `role` from the STATE by position (`roleInRun`: the run id = coordinator, a ticket's `review.reviewer.id`, a ticket's `implementer`), `proof` = `host-vouched` ONLY when `index.ts` passed the host's `ok` (`FanoutDeps.identity`, a typed value — never read from env), else `env-asserted (<why>)`. The review verb and `--run-decision` require coordinator + vouched. Accepted gap (ADR 0008 §4): a same-uid process can lift a sibling's key from `/proc/<pid>/environ`; a keyless session (pre-#379 keeper, sandbox) or an unreachable host is refused, never trusted on its env.
- **The brief** (`src/shared/fanout-review-brief.ts`): `renderReviewerBrief(BriefInput)` pure, no clock — the same input renders the same bytes; `briefHash` = sha256 of the text. Sections: candidate (ticket, branch, exact head, base = the upstream head a STACKED ticket was built on (`builtOn`, one unmerged upstream: `stackedBase`; listed as `built on:`), else `git merge-base origin/<target> <head>`, else "unknown"), ticket text (captured spec), frozen interfaces with versions + the version the ticket follows (`STALE` when it differs), the run's decisions verbatim, the switch line + ONE sentence per switch VALUE that changes the reviewer's job (`SWITCH_SENTENCES`: acceptance=on, minorPolicy=refuse|spec|demonstrated, preNominationChecks=on — an off switch leaves no sentence, `verifier=off` included, D6), `REVIEWER_RULES` (#590: a two-line pointer; the reviewer's rules live in its role file, `Your role file: .orchestra/roles/reviewer.md`) + the merge rule of the run's `minorPolicy` (`MERGE_RULES`: the skill's per-policy wording, never a constant), open findings (wake / replace only), `REVIEWER_RULES` (a constant; #590 moves it), how to end (`worker_done` to the coordinator). `--print` renders without spawning or writing.
- **#614 ops `live` / `transcripts`** of the same `/fanoutAcceptance` route (`dispatchFanoutAcceptance`): read-only facts only the host has — which of the run's workspaces are alive, where their transcripts are — for the live Boucle (`fanout run` without `--scenario`, `src/shared/fanout-loop-live-fleet.ts`). Refused `[live-caller]` / `[transcripts-caller]` unless the caller is the run's coordinator on the host's word (`vouches`, like `start`); only ids the run's state records are answered. Test: `src/shared/fanout-acceptance-host-live.test.ts`.
- **Spawn / wake / replace** (`src/shared/fanout-review.ts` `decideReview`, host `src/shared/fanout-review-host.ts`, op `review` of the same `/fanoutAcceptance` route `acceptance spawn` uses): no reviewer / failed or stale claim ⇒ `spawn` (a `review-<ticket>` agent nested under the coordinator — the `review-` prefix is the reviewer role of `fleet-roles.ts`); the SAME live reviewer on the SAME head ⇒ nothing; a NEW head ⇒ WAKE the same reviewer with the delta + its open findings (recorded first, delivered second, undone when the bus post fails); a recorded reviewer that is gone (`isLive`: deleted / archived) ⇒ `replace` (`review-<ticket>-r2`, whole candidate + open findings). The slot is claimed under the state lock BEFORE the spawn (two concurrent calls ⇒ one reviewer); a failed spawn is recorded with its `error` and retried over its own unsent brief. Recorded: `TicketState.review {reviewer:{id,name,at,error?}|null, head, base, briefs:[{n,kind,head,base,hash,text,reviewer,at}]}` (written only here). `[review-role]`: the recorded or freshly spawned reviewer may not be the ticket's implementer / verifier / the coordinator — also refused AT THE WRITE (`state set --implementer|--verifier <the recorded reviewer>`, `applyTicketPatch`).
- **Host re-proof**: the CLI also sends `callerId` + its session key in the host call; `dispatchReview` (production wiring `verifyCaller` = `sessionKeys().verify`, `src/main/fanout-acceptance-wiring.ts`) refuses `[review-caller]` unless that key is the LIVE one of the run's coordinator — a member posting `{op:'review'}` straight to the socket is refused too. (The older `spawn` op still trusts its caller: #515.)
- **Tests / mutants**: `src/cli/fanout-review.test.ts` (CLI half + host half with a fake spawn/bus, zero tokens); `test:fanout-review-mutants` (dropped, #265) (fanout-review-mutants.mjs (deleted, #265), one in-place mutant per clause (43), one per clause, all killed — RUNS_IN_CI).

### `fanout nominate|status` and the refused raw send of a fanout member (#724)
A member of a fanout run (its direct coordinator is a no-agent workspace — `offlineFanoutLookup` in `src/cli/index.ts` reads the `noAgent` mark off the store file) never needs `orchestra send`: `fanout nominate` / `fanout status` (`src/cli/fanout-member.ts`, dispatched in the `fanout` case before `runFanout`, host-vouched like `fanout choice`) write their fact and ping the loop through `fanoutMemberPing` = the real `verbSend` built WITHOUT the member-send hook. `send` / `ask` of such a member to anyone but the coordinator (a broadcast included) exit 2 `[fanout-member-send]` (`BusVerbCtx.memberSendRefusal` + `refuse`), journaled `refusal`; its `check` is filtered to the coordinator's messages (`BusVerbCtx.inboxAdmits`) and the host wakes it for those only (`WakeableReader.onlySender`). `fanout nominate` outside a loop run is `[nominate-not-loop]` (`FanoutDeps.isLoopRun`). Detail: `git.md` § #724.

### `orchestra spawn --no-agent` and the caller / Pause checks of `fanout open|gate|check|deliver|state set` (#612, spec #601, spike #602)
- **`spawn --no-agent --name ops-<object> --run-command "<cmd>"`** (`index.ts` `case 'spawn'`): no `--task/--model/--effort/--profile/--account` (refused, nothing created); `/spawn` carries `noAgent:true, runCommand` instead of a task (`hooks-server.ts`). Refusals `[noagent-no-command]`, `[noagent-bad-command]`, `[noagent-no-display]` (pure texts: `shared/noagent.ts`). **No display**: Electron aborts before any of our code (measured #602 and again in #612), so the refusal lives only in the CLI — when the app does NOT answer and the CLI env has neither `DISPLAY` nor `WAYLAND_DISPLAY`; a CLI without a display that reaches a running app is NOT refused, and neither is a running app whose own env exports neither (Wayland falls back to `wayland-0`: no host-side check).
- **The command's identity** (`main/noagent-runner.ts`): the host mints a session key, registers it (`session-keys.json`, hash only, 0600) BEFORE the process exists, and starts `/bin/sh -c <cmd>` detached (setsid) with `ORCHESTRA_SOCK / WS_ID / SESSION_KEY / RUN_ID` + the workspace script env; any inherited identity is stripped (`noAgentCommandEnv`). Record `<home>/noagent/<id>.json` (pid + `/proc/<pid>/stat` field 22) says, after an app restart, that it is the SAME process; the key hash persisted in `session-keys.json` is why `/identity` vouches it again as soon as the host listens (measured ≤ 1 s). Delete / archive stop its process group (`stopNoAgentCommand`).
- **Restart (#640)**: `orchestra restart <id>`, the toolbar Restart and the sidebar row's restart icon (`NoAgentRestart`, `Sidebar.tsx`) on a no-agent workspace go through `dispatchRestartRequest` → `restartNoAgent` (`shared/noagent.ts`) → `/noagent/start`, BEFORE the pause / admission / classifier (there is no session): a live command is `reused` (pid printed, nothing restarted), an exited one starts again with a new key; `--fresh` is `[noagent-fresh]`. Test `main/noagent-restart.test.ts` (real processes).
- **Caller checks** (`shared/fanout-caller.ts` `callerRefusal`; index.ts `fanoutVerbGate`, `fanout-state.ts` for `--status merged`; ONLY under seatRecords=on, host-vouched, fail closed, judged on every run the caller acts in: `--run`, its own id, `$ORCHESTRA_RUN_ID`): `state set --status merged` (flag or `--json`) and `open` → the run's coordinator `[state-caller]` / `[open-caller]`; `gate` → any member of the run by position `[gate-caller]`; `check <ticket>` → the coordinator or that ticket's implementer `[check-caller]`. Exit 2.
- **Pause (C5)**: `deliver`, `open` (and `deliver --open-only`) and `gate` read the run's Pause through the store-less bus (`coverFor`, the same walk as `run status`) and refuse with `{"verdict":"refused","reason":"run-paused",…}` + the spawn's text `run en pause — orchestra run resume --run <id>`, exit 2 (`pausedVerbResult`). An unreadable bus is a note, never a refusal (fail-open like the host's own gate).
- **Tests / rig**: `shared/noagent.test.ts`, `main/noagent-runner.test.ts` (real processes), `shared/fanout-caller.test.ts`, `cli/fanout-seat-records.test.ts` (#612 arms); built-app rig `scripts/e2e-no-agent-workspace.sh <app-dir>` (+ `--soak <s>`), mutants `node scripts/no-agent-workspace-mutants.mjs <app-dir>`.

### Exiting the CLI: flush before you terminate (issue #62)

Every terminal exit funnels through **`exitAfterFlush(code)`** (`src/cli/index.ts`),
which awaits a `write('', cb)` on stdout AND stderr before calling
`process.exit`. `exitWith()` and `fail()` deliberately **do not call
`process.exit` themselves any more** — they only set `process.exitCode` and
throw their sentinel (`CliExit` / `CliFailure`); `runCli`'s catch does the
flush-then-exit. The `: never` signatures and the load-bearing throw from #59
are unchanged.

**Why.** `process.stdout.write()` to a PIPE is asynchronous — libuv buffers what
the pipe will not take at once. `process.exit()` in the SAME TICK as a large
write abandons the remainder: the reader sees a truncated prefix and **no error
on any stream**. A 3000-commit `verify-landed` verdict is ~182 KB and the
surviving prefix was 146496 bytes. (That is NOT a round buffer size — 143*1024
is 146432, 64 bytes short — and no mechanism for the exact figure is asserted
here. It is an observation, not an explanation.)

Two properties worth knowing before touching this code:

- **It is a RACE, not a threshold.** The same unfixed bundle with the same input
  truncated only **4/20** runs; a drain-neutered mutant **9/20**; the fixed
  build **0/20**. A single run of the *unfixed* build passes most of the time,
  so any one-shot check here is a dice roll that reads as a measurement.
- **It is not socket-specific and not Electron-specific**, contrary to what
  issue #62 originally proposed: the identical byte count reproduces under plain
  `node` with no socket involved. The axis is same-tick-exit vs
  flushed-exit. (#62's separate claim that the same payload written *outside*
  the socket callback flushed completely did **not** reproduce.)

**Two failure modes pull in OPPOSITE directions**, and the drain has to serve
both:

- **Dead reader** (`… | head -1`). EPIPE is delivered *as the write happens*, and
  after it the stream still reports `destroyed=false`, `writableEnded=false`,
  `writableLength=0` **indefinitely** — so flag-based guards are blind. Listeners
  attached later (inside the drain, after the verdict is written) wait for an
  event that already fired: measured **5/5 hangs**. The hang-up listeners are
  therefore installed at **module startup** (`outputHungUp`), giving **0/12**.
- **Slow but LIVE reader** (a slow parser, a loaded box). A drain bounded on a
  fixed wall-clock cuts it off — a 2000 ms bound truncated it **4/4 at 146496
  bytes with RC=2**, i.e. #62's defect wearing a success status. The deadline is
  therefore reset by **progress** (`'drain'`), not elapsed time, so a slow reader
  keeps extending it while a dead one does not.

A slow reader and a dead reader are indistinguishable to a timer; that is why
neither a pure timeout nor a pure listener works alone.

Gate: **`scripts/verify-cli-pipe-flush.mjs`** — drives the built bundle under
real Electron with stdout on a pipe, N runs per arm, asserting on the truncation
RATE (`--runs`, `--bundle`, `--expect-broken`), plus a **slow-live-reader** arm
and a **broken-pipe** arm (both required to be 0/N), the LANDED/ERROR contracts,
and that nothing of ours leaks onto stderr. Master fails all three axes through
the same rig (7/12, 3/3, 5/6), so no arm can pass on both builds. Wired as
`pnpm run test:cli-pipe`.

**It refuses to run outside the contained rig (issue #76).** It requires
`RIG_WAYLAND` to be set *and* to equal `WAYLAND_DISPLAY` (both the alias `wayland-rig`) — the signature only
`scripts/e2e-contained-rig.sh` produces — and otherwise exits **rc=3** with a
NAMED precondition error naming the unmet condition and the command that
satisfies it.

**What that pairing does and does not prove.** The rig assigns both variables
from the same value in one `CHILD_ENV` array (`scripts/e2e-contained-rig.sh`
`set_child_env WAYLAND_DISPLAY` / `RIG_WAYLAND`), so they agree *only* when the env came from the rig — that is
the discriminator. It is **not** a liveness check: because they are set
together, an env left over from a rig whose compositor has since exited still
has them equal and passes. What makes that case safe is that the sway socket is
gone, so Electron fails to connect rather than landing on somebody's screen.
The signature is also forgeable by hand — an accepted gap, declared in PR #79
and pre-existing at `561e3e9`. This is fail-closed by design, and a generic non-zero exit would
not have been enough: the earlier version silently blanked both display handles
when run bare, so Electron died on "Missing X server or $DISPLAY" and exited at
**0 bytes**, which this gate scored as TRUNCATION — a **fabricated failure
shaped exactly like #62, the bug under test**. Wave-6's verifier hit it for real
(`TRUNCATED 20/20`, `HUNG 6/6`, RC=1) and correctly blamed its own rig; a naive
CI invocation would have "reproduced" #62 forever. Run it as:

```
scripts/e2e-contained-rig.sh pnpm run test:cli-pipe
```

`e2e-contained-rig.sh` puts its rig dir (fake `HOME`, `ORCHESTRA_HOME`, sway socket) under
`${E2E_RIG_BASE:-/tmp}`; a rig whose filesystem is part of the instrument (btrfs, not the
tmpfs `/tmp`) sets `E2E_RIG_BASE` to a btrfs path — `scripts/e2e-agent-view-removal.sh` does, SHORT on
purpose (`/var/tmp/avr-<uid>`: a keeper socket path past 100 chars falls back to a shared hashed socket, which its
driver refuses — see [activity-pty-terminal.md](activity-pty-terminal.md) § Removal rig). Default unchanged.

### The rig's PRIVATE runtime world (incident Q2, ledger #405)

The human's `gnome-keyring-daemon` aborted twice (00:03:53 and 00:18:59 on 2026-10-26, `gkd_secret_service_get_pkcs11_session:
assertion 'client' failed` → GLib abort) seconds after rig Electrons crashed; every rig passed the REAL `XDG_RUNTIME_DIR=/run/user/<uid>`,
which holds the daemon's `bus` / `keyring/` / `p11-kit/` sockets (GLib's libsecret resolves `$XDG_RUNTIME_DIR/bus` even with
`DBUS_SESSION_BUS_ADDRESS` unset — Chromium's own "Could not parse server address" log speaks only for its OWN D-Bus client). So
`scripts/e2e-contained-rig.sh` now runs **its sway and the child in `<rig dir>/xdg`** (mode 0700, fresh per rig, never reused):

- **Env.** `SWAY_ENV` / `CHILD_ENV` are `env -i` arrays built before anything launches: `XDG_RUNTIME_DIR=<rig dir>/xdg`,
  `DBUS_SESSION_BUS_ADDRESS=unix:path=<rig dir>/no-session-bus` (a path that must never exist), no `/run/user/` in any value. The marker
  pass (grim) lists only the private dir's sockets — the rig never lists or connects to `/run/user/<uid>`.
- **Display name.** sway names its socket `wayland-1` in a fresh dir (also the human's compositor name; ~15 drivers refuse that name), so the
  child connects through the alias `wayland-rig` → the marker-verified socket (created after the marker pass). A driver that mixes a
  hard-coded real `XDG_RUNTIME_DIR` with the rig's name now fails closed (no `wayland-rig` in the human's dir) instead of landing on `wayland-1`.
- **`preflight_runtime_world <array> <stage>`** (rc=90 before the child; run on `CHILD_ENV` and `SWAY_ENV` before sway, and on the final
  `CHILD_ENV` right before launch): R0 no key twice (`env -i` lets the LAST duplicate win; the preflight reads the first) · R1 not `/run/user/*`
  (string compare after `norm_path` collapses `//`, `/./`, `x/../`; uses `id -u`) · R2 exactly the rig's `xdg` · R3 not a symlink
  nor resolving into `/run/user/` · R4 a directory I own, mode 0700 · R5 no `keyring*`/`bus*`/`pulse*`/`p11-kit*` entry · R6 the D-Bus var is exactly the
  private nonexistent path and that path does not exist · R7 no env VALUE contains `/run/user/` (normalized) and no absolute path in a value RESOLVES into it (`readlink -m`: a link — e.g. a caller-supplied `CLAUDE_CONFIG_DIR_PIN` — or `<link>/..` that passes every text test) · R8 path ≤ 84 chars (room for the hooks socket
  `orchestra-<12hex>.sock` in sun_path; the phone-access socket needs ≤ 66). Before any of it, an `E2E_RIG_BASE` under `/run/user/` (also after
  `readlink -m`) aborts before a single `mkdir`.
  `preflight_assert` (display) additionally refuses a `WAYLAND_DISPLAY` that is a path and checks the alias resolves to the verified socket.
- **Teardown** reaps a `gnome-keyring-d*` / `p11-kit-*` process that LISTENS on a socket inside this rig's private dir (`ss -xlpn`, by identity;
  never a `/proc/*/environ` scan — that opens the human's daemon's environ). `ss -p` still enumerates the unix-listener table and `readlink`s
  `/proc/*/fd` of same-uid processes — read-only, no connection. It logs the private dir's contents at exit (a `keyring` entry there =
  something reached for a keyring and found OUR empty dir).
- **Drivers**: take `XDG_RUNTIME_DIR` from `scripts/lib/rig-runtime.mjs` `privateRuntimeDir()` (throws unless it is `$RIG_DIR/xdg`), never a
  literal. `src/shared/rig-runtime-world.test.ts` is the ratchet: no script may keep the literal `/run/user` in a CODE line (pattern `\/run\/user\b`: also `'/run/user/' + uid`; split forms like `'/run/' + 'user/'` are uncatchable by regex — the hidden-world backstop is the only net) outside its reviewed `ALLOW` list
  (the list only shrinks; the remaining entries build their own sway/env — see the ledger #405 report). The 7 that were one `pnpm run test:*` away
  were routed through a refusal shim (exit 3); #265 dropped those 7 rigs and the shim, so none has a `package.json` script now (pinned by `rig-runtime-world.test.ts`).
- **Opt-in backstop** `RIG_HIDE_REAL_RUNTIME=1`: the rig re-execs under `bwrap --dev-bind / / --tmpfs /run/user/<uid>`, so the real dir is an
  EMPTY tmpfs for the whole rig (a hard-coded path cannot reach anything; entries created there at exit are logged). Use it for a rig's first
  Electron run. Default off. **Known cost of the private world:** the app inside a rig has no systemd user manager (`scopeSupport` ⇒ « no user manager socket »,
  keepers start uncapped); `pause-canary --exercise memhog-app` therefore REFUSES (rc 3, `run.mjs` + `drive.mjs`) instead of reading 0 units;
  rigs needing rootless docker through the contained rig get none either.
- **Mutant stamp**: a mutation run stamps the file it breaks (`# RIG-MUTANT:`); the rig and the self-test refuse a stamped file outside the driver
  (`RIG_SELFTEST_MUTANT_RUN=1`), so a SIGKILLed run cannot leave a hole behind.

### The rig's own self-test — `pnpm run test:rig-selftest`

`scripts/e2e-contained-rig-selftest.sh` proves the rig's two pre-flights can FAIL (32 arms). **Display (W1–W6):** a `WAYLAND_DISPLAY`
that is a path to the human's compositor, a sibling socket, a bogus one, the raw sway name `wayland-1`, an alias pointing at the wrong
socket, an added `DISPLAY` — each must abort **rc=90 without launching the child**. **Runtime world (R0–R10, 22 arms):** forced real
`XDG_RUNTIME_DIR` (and one under it, one disguised `/run/./user/<uid>`), a duplicated key, one outside the rig dir, a symlinked / 0755 private dir,
planted `keyring`/`bus`/`pulse`/`p11-kit` entries, forced real/`disabled:` D-Bus address, an existing bus path, an env value containing
`/run/user/<uid>` (pre-sway, added after sway, disguised, or reached through a symlink), an over-long path, sway's own env carrying the real dir and a rig base under
`/run/user/` and one through a SYMLINK into it (those three inside the hidden world) — hostile values go into the CHILD array only via `RIG_SELFTEST_*` and the rig aborts before launching; the pre-sway
arms also assert `sway pid=` never appeared. **Controls (C1–C4):** normal run launches the child; the same run with `/run/user/<uid>`
hidden behind an empty tmpfs (needs `bwrap`) passes and creates nothing in it; the child's REAL `env` (read from the child, not the array)
is private; a keyring-named stand-in listening in the private dir is reaped at teardown. Each arm also requires its **own abort reason** (`grep -E`), so an arm that aborts for a different clause is a failure.
`RIG_SELFTEST_ONLY="ID …"` runs a subset and can only print `PARTIAL-*` (never the gate's `PASSED`).

Mutation proof: `node scripts/e2e-contained-rig-mutants.mjs --unfixed` edits the real rig in place (33 clause-removal / construction-drift
mutants (one PAIRED: R3's resolved-path clause and the canonicalised base guard shadow each other), byte-exact restore + `cmp`) and demands exactly the named arms go FAIL; `--unfixed` also runs the pre-Q2 rig through the same
arms (it must fail them). No survivor: R3's resolved-path clause is killed together with the base guard (arm R10). Never run an Electron rig while it runs — it mutates the rig file.

It needs a live compositor, so it is deliberately **not** in `pnpm run test`
(which must stay runnable on a headless CI box). The wrapper
`scripts/run-rig-selftest.sh` makes the two bad outcomes distinguishable:

- **it never self-skips** — missing `sway`/`swaymsg`/`grim`/`bwrap` is a NAMED failure,
  **rc=2**, not a skip. A test that skips itself is an absent failure wearing a
  pass (wave-6 shipped exactly that: 12 self-skipping CLI tests inside a green
  suite, now guarded by the `pretest` hook);
- **silence is never success** — the child emits one `RIG-SELFTEST: <outcome>`
  line and the wrapper *requires* it. A child that dies early, is killed, or is
  replaced by something printing plausible `PASS` lines and exiting 0 yields no
  terminator and **fails (rc=1)**. A `PASSED` terminator is additionally
  cross-checked against the child's exit code, so the line alone is not trusted.

Exit codes: `0` ran and passed · `1` ran and an arm failed, or the terminator was
missing/inconsistent · `2` precondition unmet (no compositor) — named, never a skip.

## CLI shims (cli-shim.ts)
- **User-facing** — Linux `~/.local/bin/orchestra` (`exec "<AppImage>" cli "$@"`,
  the path from `APPIMAGE_PATH` in `src/main/app-image.ts` — `process.env.APPIMAGE`
  itself is stripped at startup, so read it only from there),
  Windows `%LOCALAPPDATA%\Orchestra\bin\orchestra.cmd`. Only overwritten if it
  carries the orchestra marker or is absent. macOS skipped (no agreed location).
- **Agent-facing** — `~/.orchestra/bin/orchestra`, re-installed every GUI startup
  (the AppImage mount path changes per run) and prepended to every agent session's PATH (`buildSdkEnv`).
- **Desktop-browser launch** — `installAgentGuiLaunchShims()` (Linux) writes `chromium-browser`/`chromium`/
  `google-chrome[-stable]`/`xdg-open` beside it (`src/shared/gui-launch-shim.ts`): re-exec the real binary without
  `TMPDIR`/`CHROME_DESKTOP` unless `--user-data-dir`/`--headless`. A Chromium started with the workspace TMPDIR kept
  its SingletonSocket there and became unreachable once the workspace was deleted.
- **Login-browser** — `installLoginBrowserShim()` writes fake `xdg-open`/`open`
  scripts into `~/.orchestra/bin/login-shim/`; the account-login PTY (only)
  gets that dir prepended to PATH so `claude /login`'s automatic browser-open
  is forwarded (`orchestra login-url` → `/loginUrl`) into the account's
  isolated OAuth window instead of the system browser. POSIX only (returns
  null on Windows). See [accounts-usage.md](accounts-usage.md).

## Tests (orchestra-hook.test.ts)
Validates `seq` allocation: sequential `[1,2,3,4]` with flock (`[0,0,0,0]`
without); 50 concurrent invocations yield exactly `1..N` (no dupes/gaps);
numbering restarts after `.seq` deletion (mirrors the reader's fresh-run reset).
Payload mining runs the REAL script (rendered from the template literal): Stop
`session_crons` states; a real-size Edit PostToolUse / Write PreToolUse mined in
bounded time (Edit, Write, failed Write); the spool line equal to the frozen
pre-D20 parse (spliced into the real script) on a seeded CLI-shaped corpus,
except a mis-mined nested id, which becomes the call's own (enumerated); the
real-shape WebSearch posttool; invalid UTF-8 kept byte-for-byte. The real-chain rig (installer → hook → spool reader → tracker,
plus a real-`claude` arm and a byte-identity arm vs another tree) is
`scripts/e2e-hook-cost.sh`.
