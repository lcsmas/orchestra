# Multi-machine sandbox & transport

The remote-agent stack: a workspace's agent, git checkout and Claude session
live in ONE always-on Docker container; every Orchestra is a thin client
streaming the terminal over a single multiplexed WebSocket. Files:
`src/shared/sandbox-protocol.ts`, `src/main/transport/*`,
`src/main/sandbox-import.ts`, `sandbox/` (image + in-container shim), renderer
`host-grouping.ts` + `SandboxControlBar.tsx`. Feature history + open items:
`docs/multi-machine-sandbox-remaining.md`; manual verification:
`docs/sandbox-two-host-checklist.md`.

## ⏸ PAUSED — sandbox agents cannot be started (#226, wave "Agent view only" #219; follow-up #220)
Sandbox agents are PTY-only; the Agent view drives an SDK session that would run the CLI on THIS host
with the container's cwd (a cryptic spawn error). Until #220 — Reconcile sandbox agents with the Agent
view — starting a sandbox-hosted workspace's agent through the **SDK, wake, restart, fix-checks / send-review and bus-wake**
paths is refused with ONE message (`SANDBOX_PAUSED_MESSAGE`, `shared/sandbox-pause.ts`; pure decision
`sandboxPausedMessage(ws)` = `ws.host.kind==='sandbox'`). **The one path once NOT refused was the Raw-tab PTY launcher**
(the host-aware agent-PTY launcher): #230 stopped mounting it and #233 deleted it, so the pause now covers every agent start.
Everything below (shim, transport, manager, import/eject/backups) is UNCHANGED and its tests stay green.
- **The funnel** — `agent-sdk.ts` `ensureSessionInner` throws it first thing after the workspace lookup (before the
  rewind cut, hibernation clear, env build and the `query()` spawn). `ensureSession` is the ONLY caller and that `query({`
  the only agent-start one (the other, `probeRuntimeModels`, is a `tmpdir()` model probe), so every entry that starts an
  SDK session is covered by construction: Agent-view send (`sdkSend` → the `Couldn't start the agent: …` error row),
  `sdkWake`/`sdkStartAndDeliver` (session watchdog, spawn/wake seam), `sdkStatus`/`sdkRunBash`/`sdkMcp*`/`sdkSetRemoteControl`.
  `scripts/verify-answerable-wiring.mjs` (`pnpm run test:wiring`) drives the REAL funnel and asserts the refusal.
- **Guards beside the funnel** (each closes a route the funnel cannot see; each has a named must-FAIL clause in the rig arm):
  `restart-workspace.ts` `dispatchRestartRequest` refuses BEFORE the classifier AND before the owed-brief route (#227: a never-started
  sandbox ws that still owes its `lastTask` would otherwise be started by `startWorkspaceAgentHeadless`; `--fresh` = `sdkClear` never
  reaches the funnel; `recordRestart` would write `sdkRestarts` for a refused restart);
  `workspaces.ts` `wakeAgentWithPrompt` returns `false` (`sdkStartAndDeliver` swallows the funnel's refusal; the PTY fallback that would
  have started a LOCAL `claude` is gone, #227);
  `api-handlers.ts` `fixChecks` / `sendReviewToAgent` THROW the message (a `false` wake there answered `requested` into nothing);
  `index.ts` bus-wake roster marks the ws `wakeable:false` (else the sweep re-fires at a start that always refuses);
  `startWorkspaceAgentOnce` answers `{ok:false, error: <pause>}` (unreachable today — see next bullet);
  `api-handlers.ts` `restartAgent` (toolbar Restart) THROWS the pause on a paused ws (App.tsx shows it in `dialog.error`, both `BootStall.tsx`
  callers `.catch`) — the restart guard's `{ok:false}` alone resolved silently into a neutral "Resume your session" row;
  `agent-sdk.ts` `sdkClear` (UI `/clear` + `restart --fresh`) throws so a paused ws keeps its `sdkSessionId` (the UI's `agentSdkClear` caller only
  `console.error`s the rejection — nothing is rendered for a refused `/clear`);
  the composer (`StructuredView.tsx` `submit`) RESTORES the typed text + images when `agentSdkSend` rejects (any refused start, not only the pause).
- **Spawn name (#382)** — the wire's `spawn` rpc carries `name`; `dispatchRpc('spawn')` calls `dispatchAgentSpawnRequest` (same required-name rule as `/spawn`). Dormant while sandbox agents are paused; kept compiling and in step so the rule has one implementation.
- **Not reachable** — `orchestra workspace spawn` cannot yield a sandbox workspace: `dispatchSpawnRequest` → `createWorkspace` never passes
  `host` (only `importWorkspaceToSandbox` flips it; the `workspaces:create` IPC accepts it but the renderer never sends it).
  A live local session survives an import flip (`ensureSessionInner`'s `existing` early-return precedes the guard) — not a start.
- **Proof** — built-app arm `sandbox_paused` (`scripts/e2e-agent-view-removal.mjs`, see [activity-pty-terminal.md](activity-pty-terminal.md)
  § Removal rig): seeds sandbox-hosted records, drives an Agent-view send, the real CLI `restart` (default, `--fresh`, legacy ws)
  and `message`, `sendReviewToAgent`/`fixChecks`/`restartAgent`/`agentSdkClear` over IPC, and a local control; `EXPECT.sandboxPaused` baseline false (master) /
  after true. Pins: `shared/sandbox-pause.test.ts`, `main/sandbox-pause-wiring.test.ts` (funnel placement, one `query({`,
  one `ensureSessionInner` caller, each guard's placement).

## Settled architecture (do not relitigate)
Central sandbox, thin clients. **File-sync was evaluated and REJECTED.** Local
node-pty stays the DEFAULT transport — a workspace is EITHER local OR
sandbox-hosted (`Workspace.host`, `types.ts:69`), never both. Reachability
(Tailscale, TLS) is baked into the endpoint URL and invisible to the protocol.
The shim has **no auth** — private networks only (documented in
`sandbox/README.md`).

## Transport seam — src/main/transport/
`pty.ts:21 createTransport(host, …)` picks the backend per session:
`host.kind==='sandbox'` → `getSandboxConnection(endpoint)` +
`createRemoteTransport`; else local node-pty. Everything above the seam
(`startPty` `pty.ts:169`, scrollback, IPC coalescing) is transport-agnostic.

| Piece | file:line | Purpose |
|---|---|---|
| `SessionTransport` / `TransportSpawnOptions` | `types.ts:49` / `:20` | The interface both backends implement (`pid` is undefined for remote). |
| `createLocalPtyTransport` | `local-pty.ts:50` | node-pty wrapped in the interface. |
| `createRemoteTransport` | `remote.ts:105` | One per session; maps write/resize/kill → frames, data/exit ← frames. Sends `spawn` eagerly. |
| `SandboxConnection` | `sandbox-connection.ts:90` | One per endpoint, shared by all its sessions (multiplex key = frame `session` = workspace id). Routes `data`/`exit` → registered `SessionSink`s, `event` → activity, `rpc` → hook dispatchers, `control` → ownership UI. |
| `EXIT_CONNECTION_LOST` | `sandbox-connection.ts:311` | −1 exit synthesized when a connection is abandoned. |
| `getSandboxConnection` | `sandbox-manager.ts:331` | Lazy, cached per endpoint; 10s dial timeout (`:211`). Sends `hello` after open. |
| `dispatchRpc` | `sandbox-manager.ts:77` | Mirrors hooks-server's route table (rename/spawn/peers/message) for remote agents (`read` retired with `orchestra read`, #378). |
| `closeAllSandboxConnections` | `sandbox-manager.ts:384` | Shutdown; aborts reconnect loops. |

### Reconnect/backoff (item D)
An unexpected drop with live sessions does NOT unwind them: the connection
enters a **disconnected** state (`onDisconnect` handler,
`sandbox-connection.ts:85`) holding its sinks; `reconnectLoop`
(`sandbox-manager.ts:266`) redials with `reconnect-policy.ts` backoff
(1s→2s→…→30s cap, give-up after 3 min) and `attachSocket`
(`sandbox-connection.ts:128`) resumes the SAME transports on the fresh socket
(decoder reset; stale-socket events ignored). Terminals get yellow/green/red
link banners via `notifySessions` (`:146`). Give-up → `abandon()` (`:138`) →
the old EXIT_CONNECTION_LOST unwind. The entry's `ready` promise is swapped
during an outage so a spawn arriving mid-reconnect waits instead of writing
into the void. Deliberate `close()` always tears down (never looks like an
outage). The shim keeps PTYs running through all of it.

### Cross-machine ownership (item C)
Many machines attach; all stream every `data`/`exit`/`event`; exactly ONE — the
driver — may write. Brokered shim-side by the pure `DriveBroker`
(`sandbox/shim/shim-core.ts:110`): first `hello` wins (`:123`), `takeControl`
is an explicit take-over (`:141`), a reconnect bearing the driver's clientId
resumes its drive, driver detach promotes the longest-attached identified
client (`:159`), a lone legacy client adopts a vacant drive on first write
(`adoptIfVacant` `:150`). Frame gating in `shim.ts` `mayDrive` (`:462`) +
`onFrame` (`:473`); hook `rpc`s go to the driver only (`forwardRpc` `:348`).
Host identity = persisted per-install UUID (`sandbox-manager.ts:168`,
`userData/orchestra/client-id`; hostname is only the display name). `control`
broadcasts land in the renderer via `sandbox:control` push →
`SandboxControlBar.tsx` (amber "Read-only — X is driving" + Take control,
mounted above the pane row in `App.tsx` like SetupBanner).

## Wire protocol — src/shared/sandbox-protocol.ts
Length-prefixed (4-byte BE uint32 + UTF-8 JSON) frames over any byte stream;
`MAX_FRAME_BYTES` 16 MiB (`:39`). `encodeFrame` `:176`, streaming `FrameDecoder`
`:201`, discriminant guard `isFrame` `:267`. Client→sandbox: `hello`,
`takeControl`, `spawn`, `write`, `resize`, `kill`, `rpcReply`. Sandbox→client:
`data`, `exit`, `event`, `rpc`, `control`. A **byte-identical copy is vendored**
at `sandbox/shim/sandbox-protocol.ts` (the shim builds as a self-contained
Docker context); `sandbox/shim/sync-protocol.mjs` regenerates it and
`npm run check-protocol` is the drift gate. Provisioning deliberately rides
plain HTTP on the same port, NOT frames — no 16 MiB cap, no host→shim RPC
correlation machinery.

## The shim — sandbox/shim/ (in-container half of Orchestra)
`shim.ts` runs as the container's PID-1-ish process (image CMD) and does
in-container what the app did locally before sandbox agents were paused (#226): spawns the agent PTY on a
`spawn` frame (`startSession` `:143`; forces `ORCHESTRA_WS_ID`/`EVENTS_DIR`/
`SOCK` env), tails the activity spool → `event` frames (`drainSpool` `:281`, a
port of events-spool.ts via pure `parseSpoolChunk` `shim-core.ts:40`), and
serves the `$ORCHESTRA_SOCK` unix socket forwarding the four hook routes as
`rpc` frames (`startHookSocket` `:380`). One HTTP server on
`ORCHESTRA_SHIM_PORT` (default 8787) carries WS upgrades + the admin plane
(`startWsServer` `:538`): `GET /healthz`, `POST /import`, `GET /export`.
Sessions survive client detach — the whole point of the always-on sandbox.

### toolUseId on remote activity events (#132)
The remote `event` frame carries `toolUseId` end-to-end so #127's in-flight-tool
tracker can pair a remote posttool with the *exact* call it ended — without it,
two parallel calls of the SAME tool where one hangs let the fast sibling's
posttool mask the hung one (name-only FIFO). The id already exists on the
in-container spool line (the hook writes it — `workspaces.ts:4396`); #132 stops
it being dropped in transit. The thread:

| Point | file:line | What it does |
|---|---|---|
| wire type | `sandbox-protocol.ts:136` (`EventFrame.toolUseId?`) + vendored `sandbox/shim/sandbox-protocol.ts` (regen `sync-protocol.mjs`, gate `npm run check-protocol`) | adds the optional field to the frame |
| spool parse | `shim-core.ts:66` (`SpoolEvent.toolUseId?` `:18`) | mines `toolUseId` from the spool line (was dropped) |
| shim emit | `shim.ts:322` | puts `ev.toolUseId` on the emitted `event` frame |
| client onEvent | `sandbox-connection.ts:65` (sig, 4th arg) / `:289` (call) | surfaces `f.toolUseId` |
| bridge | `applyRemoteAgentEvent` `sandbox-connection.ts:127` (platform-free, exported) | maps the wire fields onto `applyAgentEvent`'s 6th slot (#378: the `stopReason` slot left); `sandbox-manager` and the E2E test both call it (no positional-slot drift) |
| manager | `sandbox-manager.ts:339` | calls `applyRemoteAgentEvent(applyAgentEvent, …)` → 6th slot (`activity.ts`, `applyAgentEvent`) → `noteToolStart`/`noteToolEnd` (`hibernation-activity.ts:89`/`:117`) |

Absent id (old shim / no id on the line) → `undefined` → `null` → the tracker's
id-less name-scoped FIFO, identical to the local legacy-hook path. This path is
pure wire/spool: it does NOT read the bus (the #127 tracker is a module-global
`Map`, not `bus.sqlite`). Coverage: the END-TO-END arm (`sandbox-connection.test.ts`
`#132 E2E`) drives real `EventFrame`s through the real `SandboxConnection` +
`applyRemoteAgentEvent` bridge into the REAL #127 tracker — distinct wire ids →
hung oldest survives; id-stripped control → old masking. It goes RED on any build
where the wire drops the id (master) or the bridge maps the wrong slot, so it
tests the WIRE, not the tracker. `applyAgentEvent` (activity.ts) can't be imported
under the strip-types runner (`./platform` dir-import); the E2E injects an `apply`
mirroring its pretool/posttool arms, guarded by a source-pin (`#132 E2E fidelity
pin`) that fails if those arms drift. Per-hop mutation-gated tests still cover the
pieces: `shim-core.test.ts` (parseSpoolChunk mines id), `sandbox-connection.test.ts`
(onEvent 4th arg). The tracker-only arms live in `hibernation-activity.test.ts`.

## Provisioning: import / export / eject / backups
Payload grammar (both directions): tgz of `meta.json` + `repo.bundle`
(`git bundle --all`) + `worktree/` overlay (uncommitted modifications,
untracked-not-ignored files, and the gitignored `.orchestra`/`.claude` hook
dirs) + `claude-config/` (import only).

**Import (host → container), one-way with fail-safes:**
- Host `importWorkspaceToSandbox` — `sandbox-import.ts:188`. Quiesce (`stopAgentSessionForMove` — the SDK
  session stopped and awaited, #378 — then the Run/nvim PTYs) →
  `stageImportPayload` (`:54`) → POST → **retire local worktree to
  `~/.orchestra/trash/<name>-<ts>`** (rename + `git worktree prune`; never
  `rm -rf` — gitignored files like `.env` survive) → flip record to
  `host:{kind:'sandbox'}` (+ `hasInput:false`; the conversation doesn't move)
  → immediate first backup.
- **Login/config ships with it**: `CLAUDE_CONFIG_ENTRIES`
  (`transport/import-core.ts:71` — credentials, `.claude.json` MCP registry,
  settings, CLAUDE.md, skills/agents/commands) packed from the pinned
  account's dir (or `~/.claude`), inheritance synced first; the shim seeds
  container `~/.claude` (+`~/.claude.json`) per-entry best-effort
  (`installClaudeConfig` `shim-import.ts:123`), creds chmod 600. Remote spawns
  **strip `CLAUDE_CONFIG_DIR`** (a host path would shadow the seeded login) —
  this was done by the agent-PTY launcher that #233 deleted; the follow-up #220 re-owns it.
- Shim `runImport` — `shim-import.ts:158`: clone bundle `--no-checkout` into
  the (empty) `/workspace`, checkout branch, repoint `origin`, overlay, seed
  config, persist an `ImportRecord` (`:90`). Failure wipes back to empty
  (retryable). **Idempotency:** host stamps `x-orchestra-session`
  (`IMPORT_SESSION_HEADER`, both `import-core.ts:84` and `shim-import.ts:353`);
  a provisioned shim replays 200 `{ok, alreadyProvisioned}` for a matching
  retry (lost-response case), 409 for rivals. One container = ONE workspace.
- Guards: `pruneOrphanedWorkspaces` and `deleteWorkspace` skip
  sandbox-hosted records (`workspaces.ts:572` / `:491`) — no local worktree to
  reconcile/reap; delete only detaches.

**Export / backups / eject (container → host):**
- Shim `runExport`/`createExportHandler` — `shim-import.ts:251`/`:297`.
- `backupSandboxWorkspace` — `sandbox-import.ts:339`: GET /export →
  `~/.orchestra/backups/<wsid>/backup-<ts>.tgz`, newest 5 kept. Runs right
  after import and on a 30-min timer (`startSandboxAutoBackup` `:370`,
  `ORCHESTRA_SANDBOX_BACKUP_MINUTES`).
- `ejectWorkspaceFromSandbox` — `sandbox-import.ts:397` ("Return to this
  machine"): quiesce (same helper — a no-op while sandbox agents are paused, #226) → export (saved as one more backup) → force-fetch bundle branch →
  recreate worktree at the ORIGINAL path when free (conversation continuity) →
  overlay → reinstall hooks → `host` back to local. Import is fully reversible.

## Image — sandbox/Dockerfile + README
`node:22-bookworm` + git/gh/psql/uv-python/bun/nvim + `claude` (native
installer) + the shim built in-image (node-pty compiles for the platform),
non-root `agent` (uid 1001), `WORKDIR /workspace`, `EXPOSE 8787`, **CMD runs
the shim** (always-on). Run with named volumes `-v sandbox-workspace:/workspace
-v sandbox-home:/home/agent` — container recreation otherwise destroys unpushed
work. Secrets contract: `docs/sandbox-env-contract.md` (never set
`ANTHROPIC_API_KEY` — it silently disables MCP connectors).

## IPC / UI surface
Handlers in `index.ts`: `workspaces:importToSandbox` `:643`,
`workspaces:ejectFromSandbox` `:647`, `sandbox:backup` `:651`,
`sandbox:controlState` `:655`, `sandbox:takeControl` `:661`; push channel
`sandbox:control`; `startSandboxAutoBackup()` at `:318`. Sidebar row actions:
☁↑ import (`Sidebar.tsx:800`, endpoint prompt via the `dialog.prompt` kind) and
☁↓ eject (`:823`) — one or the other by `w.host`. `host-grouping.ts`
`groupByHost` returns null when all-local so the flat sidebar path is
byte-identical to pre-feature.

## Tests
Unit: protocol 11 · shim-core (incl. DriveBroker) 20 · shim-import 12 ·
import-core 10 · reconnect-policy 6 · sandbox-connection lifecycle 22.
Integration (`sandbox/shim/`, chained by `npm run test:integration`, all also
green in-image): `integration.test.mjs` (PTY/spool/rpc over real sockets),
`import.integration.test.mjs` (+config seed, idempotent retry, rival 409),
`control.integration.test.mjs` (two clients: election, observer streaming,
gating, take-over, promotion), `roundtrip.integration.test.mjs` (file-level
fidelity of every file class through import→export→restore).
**`sandbox/app-e2e.mjs`** is the real-app battle test: launches the actual
built Electron (isolated `ORCHESTRA_HOME`) + a real `docker run` container and
drives create→import→agent-work→eject over CDP.

## Known gaps
No "Attach to sandbox" UI for a second machine (store.json hand-edit —
checklist step 3.1); shim unauthenticated (by design, private nets);
conversation history doesn't cross the wire; submodules not in `git bundle`;
stats polling logs noise against the retired local path.

Line numbers drift — verify against live source before relying on them.
