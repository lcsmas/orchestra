# Detached session keeper

Structured (SDK) agent sessions SURVIVE Orchestra quitting: the `claude`
subprocess belongs not to Electron main but to a tiny detached daemon — the
**keeper** — that relays its stream-json stdio over a per-workspace unix
socket. Quitting the app just drops the socket (a *detach*); an in-flight turn
keeps running, and the next app launch transparently *reattaches*. Measured SDK
behavior backing the whole design: `docs/spikes/keeper-findings.md`. E2E gate:
`scripts/verify-keeper-detach.mjs` (13 checks: survive-quit, detached turn
completion, relaunch reattach + transcript, explicit-stop kill).

## Pieces

| Piece | File | Role |
|---|---|---|
| Frame protocol + shutdown policy | `src/shared/keeper-protocol.ts` (+ `.test.ts`) | Newline-JSON frames (`hello`/`probe`/`spawn`[+ optional `dockerRelay`, #291; optional `memoryCap`, #320]/`stdin`/`stdinEnd`/`kill` → `helloAck`/`stdout`/`exit`/`err`, b64 payloads), line splitter, and the PURE linger/wedge state machine (`createKeeperState`, time injected). |
| The daemon | `src/keeper/index.ts` → `dist-electron/keeper.js` (`vite.keeper.config.ts`, `build:keeper`) | Owns the CLI child; one claimed client at a time (`hello` claims + preempts — last wins; `probe` is read-only). Always drains stdout (discards while detached — the CLI's own transcript is the catch-up story). Only `stdinEnd`/`kill` terminate — BOTH via the shared `escalateKill` helper (stdinEnd: EOF → 10s → SIGTERM → 5s → SIGKILL; a `kill` frame: its signal now → 5s → SIGKILL, audit D5 — a CLI that ignores SIGTERM is never left alive); a bare socket drop is a detach. Cleans `<wsId>.sock/.pid` and exits when the child dies — **only files it OWNS (#202)**: the pid file names the owner (`unlinkOwnedFiles`; sock `(ino,ctime)` fallback while no pid file exists), so a sibling that took the paths over is never orphaned. **Singleton start (#202):** bind FIRST — `EADDRINUSE` = someone owns the path; a live keeper answering a `probe` (3 tries to ride out a racing daemon's bind→listen gap — µs, no deterministic arm holds it open; an unanswered connect counts as live — fail closed, pinned by `daemon_refuses_hung`) → log + `exit(0)` touching NOTHING; only a provably stale socket is unlinked — UNDER an exclusive takeover claim (`<pidPath>.claim`, created atomically with its pid via tmp+`link`, `utimes` right before each `link` so its age counts from ACQUISITION; stale after 5 s / dead holder, broken by renaming it ASIDE and re-verifying what was moved), with a re-probe inside the claim, so two daemons racing over a stale socket end as ONE keeper (L1; `stale_two_launch`, 0/240 trials vs master ~85%); the pid file is written after bind via tmp+rename. Integration-tested in `src/keeper/keeper.test.ts` against a fake CLI. |
| App-side client | `src/main/keeper-client.ts` | `installKeeper()` copies the bundle to `$ORCHESTRA_HOME/bin/keeper.js` at startup (a live keeper must not depend on the asar/AppImage mount after quit); `makeKeeperSpawn(wsId)` is the SDK `spawnClaudeCodeProcess` implementation (connect-or-launch behind a `SpawnedProcess` facade); `probeKeeper`/`killKeeper`/`listLiveKeepers`/`setAppQuitting`. **#202:** `serializeKeeperOp(wsId, …)` runs the facade's connect-or-launch and `killKeeper` for ONE workspace strictly one at a time (N concurrent starts no longer each launch a daemon; a kill queued after a start kills it). `killKeeper(wsId, reason)` signals a pid-file pid ONLY when `keeperPidState` (argv read at signal time; `unknown` never signalled) says it is this workspace's keeper — a stale pid file after a reboot names a reused pid — and its post-kill `sweepStaleKeeperFiles` unlinks only files with no live owner (pid gone/other; nobody answering on the sock). The kill socket is dropped on the keeper's `exit` frame (was an idle 3 s close-wait per delete: single delete of a live keeper now ~130 ms) and the sweep never touches `<ws>.log` (L7). One log line per kill: `keeper[<ws>] killing keeper (… pid=<P>, reason=<r>)`. **Wedged keeper (review K4/D1):** before any signal `killKeeper` snapshots the keeper's `/proc` descendants (pid + start-time); ONLY if the kill frame is never processed (SIGSTOPped keeper) and it must SIGKILL the keeper after the grace does `killSurvivingDescendants` SIGKILL snapshot members that are still the SAME process (`isSameLiveProcess`: start-time equal, not a zombie; else the CLI is orphaned to init with no keeper root — nothing reaches it), one WARN each. A HEALTHY kill (restart / clear / MCP refresh) never touches the agent's background jobs (`k4_bg_restart_spares`); a DELETE does: `stopStructuredSession` snapshots the tree BEFORE `sdkStop` and `killKeeperTree`s it after (`k4_bg_delete_kills`); `sweepStaleKeeperFiles` also removes a crashed daemon's `<ws>.pid.claim` / `.claim.<pid>.tmp` / `.claim.stale.<pid>` when the pid they name is dead (D7; a live one is kept) and waits (≤500 ms) for a verifiably-dead owner's socket to stop answering (a dying thread group still holds its fds). **Delete race (A3 review F4):** `forbidKeeperLaunch(wsId)` (called first thing in `stopStructuredSession`) tombstones the workspace — the facade's serialized op then refuses (`workspace … was deleted — keeper start refused`), so a wake that raced the delete cannot launch a keeper nobody will kill. Files live in `$ORCHESTRA_HOME/keepers/` (`<wsId>.sock/.pid/.log`). The keeper's `.log` tees the child's *bare* stderr; `killKeeper` leaves it (L7) — only `listLiveKeepers` prunes a DEAD keeper's `.log` at startup; the verbose per-session `--debug-file` capture that OUTLIVES workspace deletion lives separately under `logs/sessions/` (#177 — see `activity-pty-terminal.md`). |
| Runtime pick + install (#390) | `src/shared/keeper-runtime.ts`, `src/main/keeper-runtime-install.ts` (+ `.test.ts`) | Pure `pickKeeperRuntime` (bundled > PATH node on AppImage > app binary), `parseRuntimeManifest`, `runtimeDirName`; `installBundledRuntime` copies the shipped pinned Node into a versioned `bin/node-<v>-<sha12>/` (atomic, re-hashed). See § Pinned Node runtime. |

## The bridge facade (the load-bearing subtleties)

- **`kill()` is unconditionally a NO-OP.** sdk.mjs registers every spawned
  handle (custom spawns included) in a set SIGTERM'd from `process.on('exit')`
  — surviving that sweep IS the feature. Real termination authority is the
  keeper's stdinEnd escalation; explicit stops reach it via the SDK's graceful
  close (stdin end → `final()` → `stdinEnd` frame).
- **win32 caveat:** the same exit sweep calls `stdin.end()` instead of
  `kill()`, so the `stdinEnd` frame is gated on `setAppQuitting()` (set in
  `before-quit`/`window-all-closed`, index.ts) — quit means detach, never
  shutdown.
- One persistent frame router per socket, installed BEFORE `hello` — an
  attached CLI streams stdout the instant the claim lands, and flowing-mode
  data with no listener is silently LOST, not buffered.
- stdin writes buffer until the handshake completes; the SDK's initialize
  request simply arrives late (verified fine).
- On an `exit` frame the facade **destroys the socket** — the keeper only
  cleans up once its client disconnects, and holding the connection left a
  zombie keeper serving a dead child (caught by the E2E gate).
- Stale keeper (`helloAck.running === false` on an existing socket): kill it
  and launch fresh — a dead child slot is never reused (`spawn` on one is
  refused with `err: stale keeper`).
- **A DYING CLI is refused, not attached (audit D1, #124).** `helloAck`/probe
  carry **`shuttingDown`** (set the moment `beginShutdown`/a `kill` frame/linger
  escalation starts). A CLI mid-teardown still reads `running:true` until its
  `exit` lands, so the facade attach gate is
  `ack.running && ack.everStarted !== false && ack.shuttingDown !== true` — a
  `shuttingDown` keeper is treated exactly like stale (`killKeeper` + launch
  fresh). Symmetrically, a `stdin` frame that arrives while `shuttingDown` is
  answered with `{t:'err', msg:'shutting down'}` instead of being silently
  dropped — the old drop let a restart's wake prompt vanish into a keeper whose
  CLI then exited 0. Gates: `keeper.test.ts` (the DAEMON: probe-during-shutdown, stdin-err) and
  `pnpm run test:keeper-facade-restart` (the CLIENT decision — real `makeKeeperSpawn` against a real
  keeper, two-sided: refuses a shutting-down keeper → fresh pids, AND still attaches a healthy live one).

## Attach / lifecycle flow

- `ensureSession` (agent-sdk.ts) passes `spawnClaudeCodeProcess:
  makeKeeperSpawn(wsId)` for LOCAL sessions (sandbox/remote unchanged). The
  facade self-decides spawn-vs-attach via `helloAck.running`.
- **The session key (#379, ADR 0008) is registered by the facade at a FRESH spawn, never at an attach.** `ensureSessionInner` mints a key per start and
  puts it in the CLI env (`ORCHESTRA_SESSION_KEY`); `makeKeeperSpawn`'s 5th argument `beforeFreshSpawn` (agent-sdk passes `() => registerSessionKey(wsId, key)`)
  runs right before the `spawn` frame of a fresh CLI (a throw fails the start — no CLI runs with an unregistered key). An attach reuses the surviving CLI,
  whose own key's hash is already persisted (`<ORCHESTRA_HOME>/session-keys.json`) — the attaching start's new key is dropped unused, so reattaching never
  supersedes a live CLI. The stale-keeper kill + relaunch path registers the NEW key (the old CLI is dead). Rig: `pnpm run test:session-key-keeper`
  (`scripts/e2e-keeper-session-key.mjs`, real keeper). See bus.md → Session identity resolved by the HOST.
- **Reattach is lazy** (no mass resume at startup — index.ts philosophy):
  opening a workspace's structured view fires `agentSdkHistory`
  (api-handlers.ts) → `sdkAttachIfDetached(wsId)` (agent-sdk.ts) → probe →
  `ensureSession` attaches. The SDK's initialize handshake works mid-session
  and **redelivers parked canUseTool permission requests**; no
  `reinitialize()` needed (spike S3/S4). History backfill paints everything
  missed while detached; live events layer on top.
  Laziness has one status-side complement: `reconcileKeepersAtStartup`
  (index.ts — the orphan-keeper reap, extended) probes each live keeper
  READ-ONLY at launch and calls `restoreRunningFromKeeper` (activity.ts) when
  `turnInFlight`, because store.load() floors persisted `running` → `idle` and
  nothing else re-asserts it until the user opens the row. Probe ≠ attach: the
  probe frame never claims the client slot, so this restores the sidebar dot
  without violating no-mass-resume.
- **A slow control request holds the next prompt** (#317): see `structured-agent-view.md` § "Control requests
  hold the next prompt" — never send one automatically.
- **A hung CLI never parks a teardown** (2026-09-23): control requests to a CLI
  that stopped reading stdin never resolve (SDK `interrupt()` measured pending
  >40 s). `sdkStop` bounds `interrupt()` (`STOP_INTERRUPT_TIMEOUT_MS`, 5 s) and
  on timeout awaits `killKeeper`; `sdkRewind`/`sdkRewindPreview` bound
  `rewindFiles` (10 s / 5 s, files then reported unrestored). An explicit
  restart of a started turn silent ≥ `RESTART_STALL_MS` (2 min, `resume-guard.ts`
  verdict `'stalled'`) tears down and redelivers pending prompts instead of
  refusing. Gate: `pnpm run test:hung-cli` (`scripts/e2e-hung-cli-teardown.mjs`).
- **SessionStart hook events are not proof of life**: the SDK yields
  `system/hook_*` ~1 s before `system/init` (fresh and resumed). consume() sets
  `firstMessageSeen` only via `isProofOfLifeMessage` (`session-wedge.ts`) —
  counting hooks made the #174/#180 boot-wedge heal and #179 'fresh' restart
  unreachable in the field.
- **Network trouble is visible, not silent**: a sent turn with no proof of life
  for `BOOT_STALL_NOTICE_MS` (30 s) sets `Workspace.bootStallSince` (cleared with
  `null` on proof of life / teardown / store load) → `BootStallRow` above the
  composer (timer + Relancer) and `BootStallBadge` in the sidebar
  (`components/BootStall*.tsx`, copy in `shared/boot-stall.ts`). Watchdog
  recycles record `watchdog-boot`/`watchdog-stall` restarts (auto-restart row);
  the first `api_retry` of a sequence leaves a persistent warning notice.
  Pixels: `test:network-visibility-shot` (dropped, #265) (needs RIG_WAYLAND).
- **Explicit stops genuinely kill**: `sdkStop`'s live path rides the graceful
  close (interrupt → stdin EOF → keeper escalation — preserves the CLI's
  transcript flush) for a session that has produced a `result` AND answered
  interrupt; its NO-SESSION path `await`s `killKeeper(wsId)` (audit D1: a
  fire-and-forget `void killKeeper` let an immediate restart race the dying
  keeper) — critical post-relaunch, where `/clear`, delete, archive, hibernate,
  branch switch and account migration must not leave an orphan CLI running a
  discarded conversation (`sdkStopIfLive` in sdk-delivery.ts therefore always
  calls `stop`, even with no live session).
- **Stop before the first `result` KILLS the CLI (audit D3, #124).** `Session`
  carries a latched **`sawResult`** flag (set in consume()'s `result` branch).
  The SDK ends stdin only after `waitForFirstResult()` resolves and `interrupt()`
  is unserviced before init completes, so a graceful `sdkStop` on a CLI that has
  never produced a `result` reaches the keeper with nothing (no `stdinEnd`, no
  `kill`) and the CLI would live on inside a since-removed worktree until its own
  ~600 s deadline (measured: 26/26 of the exit-1 cluster). `sdkStop` therefore
  `await`s `killKeeper` when `interruptHung || !sawResult` (latched before any
  await). Rig: `pnpm run test:keeper-stop-semantics` (`s3_noresult_kills` / `s3_result_no_kill` isolate the
  `!sawResult` clause with a fast-resolving interrupt; `stop_hung` in `test:hung-cli` covers the
  hung-interrupt clause).
- **A session's teardown removes ONLY itself (audit D2, #124).** consume()'s
  `finally` runs `sessions.delete`/`reconcileExited` only when
  `sessions.get(wsId) === session` — else A's unwinding loop would evict the
  SUCCESSOR B a stop→restart just registered (B keeps running but `sdkHasSession`
  reads false; peer deliveries return `'none'`). `sdkStop`'s OWN delete is identity-guarded the same way —
  it awaits `interrupt()`, and a peer delivery can register the successor in that window (rig arm
  `s2_sdkstop_only_self`).
- **A -1 preempt of a STOPPING session is labelled as the stop it is (audit D1,
  #124).** `classifyConsumeTermination` gains a `stopped` outcome, keyed on
  `preemptedWhileStopping` (`session.stopping && /exited with code -1/`) — a
  quiet "Session stopped" notice, never the red error box. Precedence:
  cleared → restarted → stopped → interrupted → error (a real crash of a live
  session leaves `stopping` false → error). Gates: `restart-notice.test.ts` (the pure decision) and
  `test:keeper-stop-semantics` `s1_stopped_label` / `s1_crash_still_errors` (the WIRING in consume()'s
  catch — a stopping session's -1 → quiet notice, a live session's -1 → still the red error).
- **Watchdog recycle awaits keeper death (audit D1, #124).** `recycleSession`
  (session-watchdog.ts) `await`s `killKeeper` after `sdkStop` before the
  redelivery/`sdkWake` spawns a replacement — a `sawResult`-true stalled session
  rides the graceful close and returns before the CLI exits, the 0.5–15 s window
  in which the old recycle's wake reattached to the dying CLI (13/13 field
  recycles). Belt-and-braces with the facade `shuttingDown` refusal above.
- **Parked inbox mail is re-driven at the turn boundary (audit D4, #124).** In
  consume()'s `result` branch, when `session.queue` is empty and
  `readInbox(wsId)` is non-empty, the FIRST block is released through
  `releaseInboxBlock` (the exactly-once path, the ONLY remover) — one block per
  boundary; the turn it starts produces its own `result` which re-drives the
  next. Fire-and-forget after `releaseTurnGate` (the gate is open). Closes the
  "not responding" where peer mail sat parked until the watchdog recycled a
  healthy idle session. ONE re-drive in flight at a time (`Session.inboxRedriveInFlight`; the
  delivery-start window leaves `queue.length` at 0, so a 2nd result would otherwise deliver the SAME block
  twice); the whole decision is the pure `shouldRedriveInbox` (session-wedge.ts) — keep it the ONLY
  copy of the guard (a duplicate pre-filter masked every mutant of it). Rig: `pnpm run test:inbox-redrive`
  (`in_window_double` pins the window open by re-registering the delivery seam with a latched
  `sendAwaitingStart` — `sendCalls` 1 fixed / 2 mutant).
- **Shutdown policy** (daemon-side, from the pure state machine): detached +
  turn complete (`"type":"result"` seen on stdout; `system` lines are neutral
  so an attach's fresh init doesn't hold an idle CLI) → linger 15 min
  (`ORCHESTRA_KEEPER_LINGER_MS`) then graceful exit — post-turn, resume-by-id
  makes a live process redundant, so idle `claude`s never accumulate. Detached
  + turn in flight + NO stdout for 2h (`ORCHESTRA_KEEPER_WEDGE_MS`) → wedge
  backstop (covers e.g. an in-flight browser-MCP call nobody can answer —
  spike S5: not redelivered on attach; `interrupt()` un-wedges). Detached +
  the session NEVER streamed turn activity (`everStarted` false) → **init
  grace** 10s (`ORCHESTRA_KEEPER_INIT_GRACE_MS`): a client death during
  session INIT (hooks/MCP handshake) orphans the init and wedges the CLI
  ~60s with the sent prompt stuck in ITS queue — reproduced from a real
  quit-right-after-send — and nothing pre-turn is worth keeping alive.
- **The quit-right-after-send window** (user-reported: empty view on reopen,
  prompt vanished, output later with no Working indicator) is closed by three
  cooperating pieces beyond the init grace:
  - `helloAck` carries **`everStarted`/`turnInFlight`** from the state
    machine. `sdkAttachIfDetached` REFUSES to attach to a never-started CLI —
    `await killKeeper(wsId)` (awaited: fire-and-forget once bridged a fresh
    query onto the dying keeper's SIGTERM'd child — "exited with code 143")
    then falls through to the recovery path; the facade's stale branch does
    the same. `killKeeper` resolves only once the keeper PROCESS is dead.
  - **`ws.sdkPendingPrompts`** (types.ts): every sent prompt persists until
    its turn's `result` (set in `sdkSend`, cleared in `consume()`).
    **Opening a pane NEVER re-sends**: the `agentSdkHistory` handler calls `forgetPreviousRunPrompts`, which drops the
    entries of a previous run. The old view-open re-send misfired 4 times out of 4 in 13 days of logs (renamed slash
    command; prompt further back than the 4 MB `sdkHistory` reads). Accepted cost: a prompt sent just before a quit,
    before the CLI took it, is lost.
    `recoverPendingPrompts` (agent-sdk.ts) now serves only a RESTART of a wedged / stalled session (`sdkRestart`, the
    watchdog's `recycleSession`): it re-sends any entry the on-disk transcript lacks — the normal echo
    restores the bubble, `running`, and the status dot. Entries the
    transcript covers just clear (the turn ran, possibly detached).
    ⚠️ **Consumption is decided by IDENTITY, not by text (issue #57 fault a).**
    Entries are `PendingPrompt{id,key,text,at?,peer?}` (`src/shared/pending-prompts.ts`),
    not bare strings. `unreadPrompts` (#1213) decides: read = a history message
    carries the entry's `id` (its `rewindId` or `sourceUuids`: opening, in-flight
    or merged), else `pendingPromptKey` matches a message no pending id claims and
    not older than `at` — so an earlier « continue » never cancels a later unread
    one. Both recovery callers pass the real history (never `[]`), and, the history
    being the transcript's 4 MB tail, `sentIdsOnDisk` looks the send uuids up in
    the WHOLE file (`readSendIds`). The old
    predicate — `!userTexts.some((t) => t.includes(p))` — was unsound for
    INTER-AGENT messages: `sdkSend` stores the full `formatPeerMessage`
    envelope while the backfill strips the header and reply footer to render a
    compact peer row (issue #56), so the stored string is strictly LONGER than
    anything on disk and `includes()` was false **by construction**. Every
    reopen therefore re-sent an already-consumed message — the user-reported
    "same message queued 3 times" (measured: 421-char envelope → 255-char
    rendered body). `pendingPromptKey` normalizes BOTH sides to the inner body
    so the match survives that rewrite; legacy `string[]` stores migrate via
    `normalizePendingPrompts`. The key also drops a slash command's qualifier: `/implement` typed is recorded as
    `/<plugin>:implement`, and without that a restart re-sends a prompt that ran.
    ⚠️ **`key` is a TRANSCRIPT-MATCHING key, not an identity — entries also
    carry a per-send `id`, and consumption is counted as a MULTISET**
    (`countConsumedKeys` + `filterUnconsumedPrompts`). Because the key is
    body-derived, two senders posting the same body share it; deciding
    consumption by set membership meant ONE consumed occurrence suppressed ALL
    such entries, so the second sender's message was silently LOST (measured:
    2 pending, 1 transcript occurrence, 0 recovered). Each occurrence now
    cancels at most ONE entry, restoring the ticket's required asymmetry — at
    worst re-send a message that ran, never swallow one that did not.
    Recovery now also re-sends **one turn per
    prompt, re-tagged with its original `PeerOrigin`** (it used to
    `missing.join('\n')`, fusing N orders from different senders into one
    untagged human-looking turn). Writes go through a per-workspace serialized
    chain (`appendPendingPrompt`/`clearPendingPrompts`/`mutatePendingPrompts`)
    because the old `void persistWorkspacePatch(...)` was a read-modify-write
    across an `await`: two concurrent sends both read the pre-append array and
    one entry was silently LOST (measured). Gates:
    `scripts/verify-peer-redelivery.mjs` (both arms, driving the REAL backfill
    over a real captured envelope) + `src/shared/pending-prompts.test.ts`.
    ⚠️ **"Absent from the transcript" does NOT mean "lost" — a prompt the LIVE
    session still holds is skipped (issue #112).** `recoverPendingPrompts` first
    calls `partitionLivePrompts(pending, livePromptIds(wsId))`
    (`agent-sdk.ts`); `livePromptIds` returns the uuids of `session.queue`
    entries **plus `session.gateTurnUuid`** (a yielded turn has left the queue
    but may not have flushed its user line yet), and an empty set when no
    session is live — which is exactly the quit case, so the guard costs that
    path nothing. Live entries are neither re-sent nor cleared:
    `keepOnlyPendingPrompts` writes them back, and the owning session clears
    them at its own turn boundary. **Why it matters:** the CLI writes a user
    line only once it STARTS the turn, and on a big repo (a 55 KB `CLAUDE.md`
    with 25 `@imports` + MCP handshakes) init takes tens of seconds — so a task
    sent 4 seconds ago is byte-for-byte indistinguishable from one lost to a
    quit. `startWorkspaceAgentHeadless` hits that window on EVERY spawn: it
    sends the task, then the renderer mounts the new workspace's
    `AgentView` (panes mount for the whole LRU set, not just the active
    one) which calls `agentSdkHistory` → straight into here. Field log, 4s
    after the spawn: `re-sending 1 pending prompt(s) lost to a quit`. The
    spawned agent got its brief TWICE (issue #112: two PRs for one brief) and
    the clear destroyed the real insurance.
    ⚠️ **`PendingPrompt.id` IS the turn's `rewindId`** — the same uuid that
    becomes `SDKUserMessage.uuid` and therefore `session.queue[n].uuid`. That
    is what makes the live check an exact identity match instead of a body
    heuristic (two sends of the same brief, one live and one lost, separate
    correctly). Minting a fresh `randomUUID()` there silently disarms the whole
    guard — `livePromptIds` would match nothing, ever.
    ⚠️ **The turn-`result` clear in `consume()` is no longer blanket either**
    (same issue): it keeps entries whose turns are STILL in `session.queue`
    behind the one that just ended, which a full clear used to delete unrun.
    ⚠️ **The stored list lags the in-memory intent by the write chain (#1075).**
    A withdrawal is queued behind the appends' disk writes: the result boundary
    therefore filters INSIDE the chain (`mutatePendingPrompts`; a list read
    outside and written later restores the withdrawn entry), and
    `recoverPendingPromptsInner` drains the chain before it reads. Either one
    missing replays a turn its owner also retries (rig
    `slack-listening.real-host.rig.ts` test 5, slow-disk arm).
    Gates: `src/main/spawn-prompt-duplication.test.ts` (12 tests — the pure
    decision executed, an explicit control reproducing the pre-fix
    misclassification, plus source assertions pinning all three wiring points;
    each verified to redden on its mutant) **and
    `scripts/e2e-spawn-prompt-duplication.mjs`**, which drives the REAL
    `sdkSend` + `recoverPendingPrompts` against a REAL store. Its `slow_init`
    arm is the discriminating one — MEASURED 3/3 deterministic: **2 deliveries
    unfixed, 1 fixed**. ⚠️ Two observables were VACUOUS first and are recorded
    in that file so they are not re-tried: counting prompts YIELDED to the SDK
    iterator (a duplicate parks at the turn gate and is never yielded) and
    counting `sdkPendingPrompts` (the resend re-appends, restoring the count).
    The sound observable is the `user-message` `agent:event` broadcast — the
    transcript bubble itself. The `exactly_once` arm passes on the unfixed code
    too (its turn completes before the pass can misjudge it) and is labelled
    non-discriminating in the file rather than counted as a gate.
  - **`session/attach`** (`AgentSessionAttachEvent`, types.ts): emitted from
    the keeper-spawn `onAttached` callback when a genuine mid-turn reattach
    happens; the fold flips `running`/`turnStartedAt` so the reattached turn
    shows the Working indicator instead of streaming into an "idle" pane.
    Drives no status by itself (the SDK's own hooks and the spool tailer move the dot).
  - `ensureSession` is **start-coalesced** (`ensuring` map): a send racing
    the lazy reattach would otherwise pass the `sessions.get` check twice and
    spawn two rival query()/keeper clients.
- Startup: `installKeeper()` before the window; `reconcileKeepersAtStartup()` AFTER
  `loadHostState()` (the daemon's boot, #462) — the store loads in there, and reaping against an
  unloaded store kills every legitimate keeper (E2E-caught bug). Its orphan/duplicate
  reap is `reapKeepersNow()` (resource-monitor.ts — store-loaded guard, identity
  re-verified, `resources.md`), never a bare `killKeeper` on `store.getWorkspace`.
  `startEventsSpool`'s wipe skips live keepers' spool files (events-spool.ts).

## Environment durability

`buildSdkEnv` freezes the child env at spawn, and the child now outlives the
app — two changes keep that env valid across restarts:

- **`getHookSocketPath()` is stable per ORCHESTRA_HOME** (hash of the home
  path, hooks-server.ts), not per-PID: `$ORCHESTRA_SOCK` frozen in a
  keeper-hosted CLI keeps resolving the CURRENT app instance (hooks hard-gate
  on the env var; the CLI prefers env over the pointer file). One binder per
  home is the single-instance lock's guarantee; dev/prod homes hash apart.
- `buildSdkEnv` deletes any inherited `ORCHESTRA_SOCK` before setting its own
  (same hygiene as `ORCHESTRA_WS_ID`).

## Pinned Node runtime — keepers run on a Node the app ships (#390, spec #388)

A detached keeper runs on `<ORCHESTRA_HOME>/bin/node-<version>-<sha12>/node` — the pinned, hash-checked Node bundled in the package
(`resources/pinned-node/{node,manifest.json}`; build side in `build-release.md` § Pinned Node) — instead of whatever `node` is on PATH, so a
`dnf upgrade` never changes a session's runtime and a session never executes from the AppImage mount.

- **The pick is pure** — `pickKeeperRuntime` (`src/shared/keeper-runtime.ts`, `.test.ts`, one test per branch): bundled runtime > (AppImage only) a PATH
  `node` > this very executable with `ELECTRON_RUN_AS_NODE`. Outside an AppImage a PATH node is NOT used (the app binary is already stable on disk —
  unchanged behaviour). `resolveKeeperRuntime` (`keeper-client.ts`) feeds it and logs `keeper[<ws>] runtime: <bundled|path|app> <cmd>` at every launch.
- **Install = copy out + verify** — `installKeeper()` calls `refreshBundledRuntime()` → `installBundledRuntime` (`src/main/keeper-runtime-install.ts`, `.test.ts`):
  copies `resources/pinned-node/node` into a HIDDEN tmp dir under `bin/`, chmod 755, **re-hashes the copy against the manifest** (a torn/disk-full copy or a
  tampered bundle is refused), then swaps the dir into place with ONE atomic `rename` (a loser of a concurrent install gets ENOTEMPTY, finds the winner's GOOD dir and leaves it — it
  is never renamed aside, so the runtime never vanishes under a launching keeper; a demonstrably corrupt/partial dir of that name is healed by an atomic rename of the verified `node` OVER its file — the dir is never moved or absent, two healers cannot hide the runtime from each other). A versioned dir (`runtimeDirName` = version + 12 hex of the binary hash) is only ever
  created by that atomic rename and is never written into again, so (1) **a running keeper's binary is untouched by an update** — a new pin lands in a NEW dir
  and keepers launched earlier keep the old path (the old dir is not pruned: ~120 MB per Node bump, accepted gap), (2) an interrupted copy is never mistaken for
  a runtime (stale hidden `.node-*.tmp-*` dirs are swept after 10 min). Wrong arch / invalid manifest / absent bundle → no runtime, the launcher falls through. **Trust is re-established once per app run, not assumed from the install** (`RuntimeTrust`, #390 -fu F2): the first `installKeeper()` of a run hashes the installed binary against the manifest (a same-size corrupted/planted `node` is HEALED by the swap above, ~75 ms warm for 122 MB), checks `access(X_OK)` and runs `node -p 1` once; the verdict is cached per path, so a keeper launch is a stat (a TRANSIENT probe failure — timeout, signal, EAGAIN/ENOMEM — is reported but not cached: a bad minute never downgrades the whole run; the refusal warning is logged once per distinct reason). **A runtime that cannot be executed HERE (`ORCHESTRA_HOME/bin` on a `noexec` mount) or cannot RUN (exec bit + hash fine, but a missing loader/libstdc++, an LSM deny, rot) is refused with a warning, never picked**: the launcher falls through to the PATH node / app binary exactly as before the bundle existed (pre-review #390 M1 + F2; keeper.js is never exec'd directly, so such a host worked before — picking the runtime would fail every session start).
- **Re-checked at every launch**: `resolveKeeperRuntime` re-runs the (cheap) install when the cached path is no longer executable — a `bin/` wiped while the
  app runs is re-installed, not a failed start.
- **Nothing downstream cares which node**: every keeper-argv check (`isKeeperCmdline`, `pause-reliquats`, `memory-scope`, `resource-monitor`) matches
  `…/keeper.js <wsId>` by basename, never the runtime; the Plafond mémoire scope launch (`buildScopeLaunchArgv`) takes `runtime.cmd` as is.
- **Measured on the built AppImage** (`pnpm run test:pinned-node-app`, § below): the keeper's `/proc/<pid>/cmdline[0]` and `exe` are the installed runtime, not
  `/usr/bin/node`, not the mount; it survives a lazy unmount of the mount; after an "update" (another pin version, same home) the old keeper keeps its
  runtime and serves a turn, a new keeper gets the new dir. **Pre-existing, noted:** every keeper inherits ~9 Chromium fds into the AppImage mount, so the mount
  stays pinned while any keeper lives (the 11 live fleet keepers do the same) — harmless to survival, but "the mount goes away at quit" is not true while a keeper runs.
- **Gates**: unit `src/shared/keeper-runtime.test.ts` + `src/main/keeper-runtime-install.test.ts`; rig `pnpm run test:pinned-node` (`scripts/e2e-pinned-node.mjs`:
  real facade + real keeper + the real pinned Node — `bundled_launch`, `update_keeps_running_keeper`, `reinstall_when_wiped`, `fallback_without_bundle`, `noexec_bin_refused` on a REAL noexec tmpfs in a user+mount namespace, `unrunnable_runtime_falls_through`; the install itself in separate processes: `concurrent_install_keeps_winner` — 4 processes, one bin/, exactly one swaps in and the runtime never vanishes —, `corrupt_runtime_healed_at_start`);
  `pnpm run test:pinned-node-mutants` (33 mutants + 1 equivalent edit that must survive); built app `pnpm run test:pinned-node-app` = `scripts/e2e-pinned-node-app.sh` (AppImage in its own
  headless sway, real `claude` CLI against the fake API; phases A bundled · B mount taken away · C update · D unfixed package must-FAIL).

## Self-healing watchdog (issue #90/#97)

A keeper-hosted session can WEDGE — stop starting turns while messages wait —
and every external probe still reads healthy (see the defect walkthrough atop
`src/shared/session-wedge.ts`). `src/main/session-watchdog.ts` treats it on one
main-side timer (`TICK_MS` = 60s, single-writer so N open windows don't act N
times).

- **Two independent layers per tick (`watchdogTick`).** Layer 1 force-releases a
  stranded turn gate (`decideGateRelease` → `sdkReleaseStrandedGate`) only when
  the SAME turn was seen silent across two ticks (`GATE_SILENCE_RELEASE_MS`, a
  10-min PROGRESS bound, not a duration cap). Layer 2 is a cause-agnostic
  recycle: `decideSessionRecycle` (fed #88's `workspaceQueueStall` verdict PLUS
  the destructive path's own `lastStreamAt` progress evidence, review R1) →
  `recycleSession` (`sdkStop` then `sdkWake` on the SAME conversation, parked
  mail re-driven via `releaseInboxBlock` exactly-once).
- **Layer 2b: the BOOT wedge (#174/#180).** `decideBootWedge` catches a session
  that accepted its opening turn but never emitted a stream message
  (`firstMessageSeen === false`) and has been silent since spawn — the shape
  layers 1/2 miss (nothing queued behind a started turn). Its verdict feeds the
  SAME `decideSessionRecycle` (`stalled ?? bootWedge`). The window is its OWN
  shorter constant `BOOT_SILENCE_MS` = 3 min (#180), passed as `silenceMs:` at the
  lone call site (`session-watchdog.ts` ~line 428) — NOT the 10-min default; layers
  1/2 keep the 10-min `GATE_SILENCE_RELEASE_MS`. Sized from #176 §4 (metarepo init
  2–6 s, worst legit silence 30 s MCP connect timeout, ≥6x margin). Progress bound
  is untouched: the first message resets `lastStreamAt`, so a slow-but-live boot is
  never restarted.
- **Anti-flap = COUNT + WIDENING BACKOFF (`session-wedge.ts`).**
  `MAX_RECYCLES_PER_HOUR` = 3 in `RECYCLE_WINDOW_MS` = 1h caps recycles;
  `recycleBackoffMs(n)` = `RECYCLE_BACKOFF_BASE_MS`·2^(n−1) (base 2 min, capped
  at `RECYCLE_BACKOFF_MAX_MS` 15 min) then spaces them so a session that
  re-wedges instantly can't burn its budget on consecutive ticks. The decision
  is a 4-way union: `none` / `recycle` / `backoff` (under budget, interval not
  elapsed — logged at info, no surface) / `flap-limit` (budget spent). Order in
  `decideSessionRecycle`: not-stalled/not-live → progress-refusal → flap ceiling
  → backoff → recycle. All thresholds are UNBASELINED, named constants.
- **flap-limit SURFACES to a human (`surfaceFlapLimit`, #97).** A log line is not
  a surface: it emits `platform.broadcast('watchdog:flap-limit', {workspaceId,
  recyclesInWindow, stalledForMin})` (in-app) AND `platform.notify({kind:
  'needsInput', …})` (OS toast, NOT focus-suppressed — this is the one watchdog
  outcome that genuinely needs a human, and #88's stall badge may be suppressed
  for the same ws). **Edge-triggered** (review F1): a `stoodDown` Set fires the
  surface ONCE on the transition into stand-down and clears when `inWindow`
  drops back below budget — the log line stays level-triggered, but a
  non-suppressed toast every 60s tick for the whole window would be a storm.
- **Layer 2b bound: BOOT-WEDGE gives up + ESCALATES (#197).** The #174/#180 heal
  restarts a never-started session on a FRESH start; when the fresh CLI re-wedges
  (heavy repo, same init that wedged it first), it looped forever with only the
  #97 flap-limit toast (no fleet-visible surface — field 2026-09-28 W6b, ~75 s ×
  5). Now `decideBootHeal({consecutiveFreshStarts})` (`session-wedge.ts`) caps at
  `MAX_BOOT_RESTARTS` = 3 (LEAD D2, ledger #198): the watchdog counts consecutive
  boot-wedge recycles in `bootRestartLedger` (`session-watchdog.ts`) and RESETS
  the count the instant the session shows PROOF OF LIFE (`firstMessageSeen`, via
  `clearBootHealState`) — so a session that recovers on restart k<N is never
  escalated. At the bound it STOPS restarting, marks the workspace visibly wedged
  (`Workspace.bootWedgedSince` — a distinct red `BootWedged*` surface beside the
  transient yellow `BootStall*`, both in `components/BootStall.tsx`/`BootStallView.tsx`,
  copy `shared/boot-stall.ts:bootWedgedCopy`), and emits ONE bus `escalation` row
  to the coordinator carrying restart count + last error + transcript size
  (`bootWedgeEscalationBody` in `shared/bus-liveness.ts`; `sdkTranscriptBytes` in
  `agent-sdk.ts`). The give-up is checked BEFORE the #90/#97 flap-limit dispatch
  DELIBERATELY (both bounds = 3 and count the same recycles, so the generic
  flap-limit would else win with only a toast). It reuses the app's own escalation
  path — the `escalation` kind + `send` verb (like `bus-liveness.ts writeEscalation`),
  SWITCH-GATED on the run's frozen `liveness` flag (fired ON, counted OFF), never a
  hand-written insert into `~/.orchestra/bus.sqlite`. Both are edge-triggered
  (`bootEscalated` Set) so the escalation + mark fire ONCE per wedge, cleared on
  proof of life. The wave-run resolver is injected at boot
  (`setBootWedgeRunResolver(resolveWaveRunId)`, index.ts) for the strip-types
  reason the liveness/wake rosters are.
- **Gates.** Pure policy: `src/shared/session-wedge.test.ts` (backoff growth +
  ordering; `decideBootHeal` bound + escalate-past-bound) and
  `src/shared/bus-liveness.test.ts` (`bootWedgeEscalationBody` carries count +
  last error + MB size). Module end-to-end: `src/main/session-watchdog.test.ts`
  drives the R2 redelivery rig AND `scripts/wedge90-rigs/flap-budget.mjs` (14 real
  ticks: recycles at [0,2,6] gaps [2,4] widening, flap-limit surfaces at tick 7 →
  `watchdog:flap-limit` + `NOTIFY`; the pre-#97 build recycled [0,1,2] and never
  surfaced). **#197: `src/main/boot-heal-bound.test.ts` drives
  `scripts/e2e-boot-heal-bound.mjs` — a faked-CLI boot-wedged session through the
  REAL `watchdogTick` over a REAL bus: `bounded` (3 restarts then ONE escalation,
  edge-triggered; ok:false on master — verified in a throwaway origin/master
  worktree), `recovers` (revive on restart k<N → never escalated), `reset` (proof
  of life clears the counter → a later episode escalates again).** All rigs run
  through `scripts/.r2-register.mjs` because the module can't be imported bare
  under the strip-types runner (`./platform` dir-import).

## One keeper per workspace (track A2, #201/#202/#203)

Ledger #224; rig `scripts/e2e-keeper-lifecycle.mjs` (wrapper `src/main/keeper-lifecycle.test.ts`,
`SUBJECT_REPO=<tree>` drives another tree — every arm marked `mustFailOnMaster` in the rig is RED on the pre-fix master). Field shape
(2026-09-28): two keepers 1.5 s apart for one workspace, each with its own CLI, then the exiting one
unlinked the shared sock/pid so the survivors were unreachable by `killKeeper`. Three cooperating fixes:
(1) client per-ws serialization + owned-only sweep (this file, Pieces), (2) daemon singleton start +
owned-only cleanup, (3) the reaper's duplicate pass (`resources.md`). The **tracked keeper** = the
pid-file keeper (written only by the keeper that owns the socket). Not pinned by a deterministic arm:
`listLiveKeepers` still prunes a stale pid file's sock unconditionally (microsecond window vs a successor's bind).

## Docker relay (#291, epic #284, ADR 0004 on branch `memory-guard`)

Behind the per-run **`docker_relay`** bus switch (frozen at run creation, live default ON since #258 — `bus.md`), a keeper hosts a unix-socket
Docker proxy and the member's CLI gets `DOCKER_HOST=unix://<keepers>/<ws>.docker.sock`. The relay forwards every call to the REAL
daemon socket and stamps `orchestra.ws` / `orchestra.run` (`src/shared/docker-labels.ts` — the frozen contract #292/#293 list
containers by) on every `POST /containers/create`: `docker run`, `docker compose`, client libraries. Ownership lives on the container.

| Piece | File | Role |
|---|---|---|
| Decision (app) | `src/main/docker-relay-switch.ts` `dockerRelaySpecFor(runId, remote)` ← `agent-sdk.ts ensureSessionInner` | Reads the run's FROZEN switch off the bus (down / no row ⇒ OFF); sandbox-hosted (`remote`) never; win32 never. Result rides the `spawn` frame as `dockerRelay: {runId}` (`makeKeeperSpawn`'s 3rd arg, `keeper-client.ts`). OFF ⇒ the frame and the CLI env are byte-identical to before. |
| Pure | `src/shared/docker-relay.ts` | `isContainerCreate`; `stampContainerCreateBody` (TEXTUAL JSON edit — parse/stringify would turn `9223372036854775807` into 2^63 and Docker would refuse the create; invalid UTF-8 / unknown shapes ⇒ forwarded untouched); `relaySocketPath` (`<ws>.docker.sock`, never `.pid`); `resolveRelayUpstream` (async, probes injected — the real ones are `src/shared/docker-endpoint.ts`: `docker context inspect` via async `execFile`, `pathKind`; explicit `ORCHESTRA_DOCKER_SOCKET` → member `DOCKER_HOST` → `docker context inspect` → `/var/run/docker.sock`; a tcp/ssh endpoint or a non-socket in the way ⇒ NO relay, never a silent redirect to the local daemon; a socket path with NO daemon YET (`daemonUp:false`: dockerd not started, Docker Desktop closed) still gets the relay — 502 until it appears, no relay-less life (#291 F4) — but ONLY when the member (`DOCKER_HOST`), the explicit override or a context the CLI really read NAMED that path: the built-in default after a FAILED context lookup (CLI timeout under load, missing, a podman shim) is a guess and gets no relay; a relay socket is refused whichever input named it; an inherited RELAY `DOCKER_HOST` — `isRelaySocketPath`, any `*.docker.sock` — is ignored and hidden from the context lookup, else two relays stack and the outer one's labels overwrite the inner's). |
| Server | `src/keeper/docker-relay.ts` | node `http` server: normal calls re-framed per request (headers flushed at once, bodies piped — streams/chunked uploads fine); an `Upgrade` call (attach, exec start, buildkit `/grpc`+`/session`) replays its head to the daemon and becomes a RAW byte pipe. Create body buffered, stamped (ours appended LAST — a forged client `orchestra.ws` loses), `content-length` recomputed. Socket 0600; `maxHeaderSize` 1 MB (node's 16 KB default fails big `X-Registry-Config` calls that work without the relay); `keepAliveTimeout` 0. `superviseDockerRelay` restarts it when unhealthy (listener closed / socket file gone), backoff 1→30 s, never gives up. **Upstream calls go out `Connection: keep-alive` (R13, ledger #329)**: `forward` sets it explicitly on its `agent: false` request — node's default `close` makes dockerd answer AND close the moment the body is complete, and the trailing empty write node queues behind a slow flush then fails `write EPIPE`, which the relay turned into a 502 « cannot reach the Docker daemon » for a call dockerd had RUN (the volume exists, the container was created). With keep-alive the request no longer asks the daemon to close first: the false 502 is gone WHEN the daemon honours keep-alive (dockerd 29.5.3 does: raw sockets, trailing write 5–10 ms late — 74/960 failures with `close`, 0/960 with `keep-alive`); a daemon that closes of its own accord after replying would still show it (reviewer, fake daemon: master 7/32000, tip 6/32000 — no regression). Natural rate on master ≈ 0–0.1 % of calls, load-dependent (the compose_labels arm: 2/20 red on master, 1/20 on the #321 tip — pre-existing since #291, not #321). Node closes the daemon connection ~1 ms after each response, and `res.on('finish')` drops it when the answer is fully relayed while the request is not (an early 4xx + an abandoned chunked body); pinned by `docker-relay.test.ts` « R13 ». |
| Wiring | `src/keeper/index.ts` | `spawn` + `dockerRelay` ⇒ `withDockerRelay` (async: stdin/stdinEnd/kill frames arriving meanwhile are held in `deferredFrames` and replayed in order — NEVER dropped) → CLI env + `DOCKER_HOST` only when the relay is listening; any failure ⇒ env untouched (`docker relay disabled: <why>` in `<ws>.log`). `SIGUSR2` = "the relay crashed" (registered only when a relay exists; the supervisor brings it back). `cleanupAndExit` stops it. |
| Real-socket client | `src/main/docker-api.ts` | FI-1.2 (ledger #295): the APP's own client (list/inspect/stop/start/stats), real socket only. It resolves the daemon PER USE through the SAME `resolveRelayUpstream` + `realUpstreamDeps` the relay forwards through (so `ORCHESTRA_DOCKER_SOCKET`, a non-default docker context and the relay-`DOCKER_HOST` rule apply identically — the daemon that stamps is the daemon Pause queries; #291 F2); 60 s cache, 2 s on failure; `socketPath` is only a PINNED socket (tests). #292/#293 import it. `readRelayUpstream` / `dockerApiForMember(keeperSock, fallback)`: the keeper PUBLISHES the daemon its relay forwards to (`<ws>.docker.upstream`, beside the relay socket, removed at exit/sweep) because the relay froze it at spawn while the app's own resolution can move (a `docker context use`, a relaunch with another env) — Pause must query the daemon the containers were STAMPED on; a dead resolved socket drops the app's cache, concurrent cold callers share one lookup, a no-daemon-yet / guessed resolution is re-read after 2 s. |

Traps: (1) the relay is IN-PROCESS on purpose — a keeper is ~60 MB RSS, a child relay would double that per member; (2) libuv silently TRUNCATES an
over-long unix path and binds that — `createDockerRelay.bind` refuses > 107 bytes itself; (3) `listLiveKeepers` treats every `*.pid` as a workspace id, so the
relay has no pid file; its stale socket is swept with the keeper's (`sweepStaleKeeperFiles` / `listLiveKeepers`, `keeperRelaySocketPath`); (4) the run label is the
member's run AT SPAWN (like `$ORCHESTRA_RUN_ID`) — a reparent needs an `orchestra agent restart` to re-stamp; (5) `res.writeHead(code, undefined, headers)` DROPS the headers —
always pass a string reason phrase; (6) `docker context inspect` runs ASYNC (`execFile`): a sync exec stops the keeper answering probes while the CLI runs (the app's helloAck waits 3 s); (7) the unix-path limit is 107 bytes on Linux, 103 on macOS (`maxSocketPathBytes`) — a longer relay path ⇒ no relay, DOCKER_HOST unset. Gates: `src/shared/docker-relay.test.ts`, `src/keeper/docker-relay.test.ts` (fake daemon: stream flushed live, hijack both ways, 4 MB / chunked 3 MB, keep-alive create, supervisor + its no-supervisor control),
`src/keeper/keeper-docker-relay.test.ts` (built keeper: env OFF byte-identical, relay-can't-start ⇒ unset, SIGUSR2 restart, deferral order), `src/main/docker-relay-switch.test.ts` (real scratch bus, frozen ON/OFF),
`src/main/docker-api.test.ts` (incl. the app↔relay agreement matrix), `src/shared/docker-endpoint.test.ts`; HEAVY real-dockerd rig `scripts/e2e-docker-relay.sh` (11 arms, incl. `late_daemon` and `api_real`; needs the heavy-rig token; `MUST_FAIL=1 KEEPER_JS=<master keeper bundle>` is the must-FAIL run) and `scripts/docker-relay-mutants.mjs` (in-place mutants, byte-exact restore + `cmp`; `--check` verifies anchors, `--rig` runs the rig-marked ones against real dockerd; a container LEAK GUARD brackets every run — a failed read is UNVERIFIED and fails the sweep, `--leak-selftest` is its positive control).

### Docker HOLD — a create/start waits under the Admission hold (#321, wave H ledger #329; FI-2 consumer)

While the memory guard holds Admission, `POST /containers/create` and `POST /containers/<id>/start` through a member's relay WAIT and go out BY THEMSELVES when memory is back — the same retention
semantics as Admission (#286), never a refusal. The hold is for a FLEET MEMBER only (`isFleetMember`, Admission's own predicate — review M2): a LEAD / top-level / detached session gets the stamping relay but no `holdState`, so it is never held. A container made AROUND the relay (the human's stacks, another workspace's) never goes through a relay and is never held.

| Piece | File | Role |
|---|---|---|
| Pure | `src/shared/docker-hold.ts` | `heldOpOf` (create / start, with or without `/vNN`; every other call and method ⇒ null); `startIsHoldable` (a START waits ONLY for a STOPPED container labelled `orchestra.ws=<this ws>`; unknown / running / foreign / unlabelled ⇒ fail open); the state contract `AdmissionState` (`admissionStateOf(snapshot)` = `isAdmissionHolding` — the EFFECTIVE hold, toggle included —, `parseAdmissionState` null on anything malformed / other version, `holdsNow` = fail-open: absent / stale (> `ADMISSION_STATE_TTL_MS` 5 min either direction) ⇒ no hold); `mayReleaseOne` (strict `>` threshold + margin, unreadable meter ⇒ true); the state also carries the Admission TOGGLE (`enabled`): OFF ⇒ a waiting line is released AT ONCE, like Admission's `planRelease`; `holdReason`; `HoldFile` + `holdIsLive` (`HOLD_FILE_TTL_MS` 30 s); `describeHold` / `formatDockerHoldsLine` / `holdNoticeText` / `heldWarning`. |
| Gate | `src/keeper/docker-hold.ts` `createHoldGate` | `admit(kind, signal)`: not held and empty line ⇒ `{waitedMs:0}` at once; else joins the FIFO and the `run()` loop re-reads the state every `pollMs` (1 s); on reopen releases ONE at a time — FOR THE WHOLE FLEET (review M1): the keepers' lines share ONE release slot, a lease file `<home>/admission.lease` beside the state (`src/keeper/release-lease.ts`: exclusive create; a DEAD holder is taken over at once by its pid, a stuck one after `RELEASE_LEASE_TTL_MS` 20 s; an unwritable directory fails OPEN, logged once), and the settle is spent HOLDING it; the fleet's line is OLDEST CALL FIRST (a keeper defers while another keeper's LIVE `<ws>.docker.hold` shows a call that began before its own head — `createFleetLine`, ties by workspace id — so a keeper draining a long line cannot starve an older call elsewhere: measured 11 s without it) and a NEWCOMER on any keeper queues behind a line in motion (`fleet.busy()`: another keeper's calls waiting, or its slot held) like Admission's `mustHoldStart` —, each preceded by a FRESH `/proc/meminfo` reading taken UNDER the slot (`mayReleaseOne`) and followed by a `settleMs` (1.5 s) so the start just made shows in the next reading; no authority (state gone / stale / foreign) or toggle OFF ⇒ the whole line flushes at once and each release carries `flushed:true` (the member's Warning then says the state is no longer published, not « memory was back »). `holding()` = a line exists or the fresh state says held. A state file that is THERE but unreadable (torn, another version) fails open and is logged once. A client that leaves (`signal` aborted) leaves the line. Publishes `<ws>.docker.hold` (`{create,start,since,heldSince,episode,reason}`, refreshed ≥ every 5 s, removed when empty). Tunables for rigs: `ORCHESTRA_KEEPER_HOLD_POLL_MS` / `_SETTLE_MS`. |
| Seam | `src/keeper/docker-relay.ts` `holdThenHandle` | Only with `opts.hold`: a START is forwarded WITHOUT the inspect round trip while `gate.holding()` is false; otherwise it inspects the container on the REAL daemon (same API-version prefix, 15 s `inspectTimeoutMs`; slow / failed ⇒ unknown ⇒ fail open) and is held only if `startIsHoldable`; a create's body is read BEFORE the wait (an unread body would hide a client that left); then `gate.admit`; a gate that throws ⇒ forwarded (logged); a client that left ⇒ never forwarded. A create that WAITED gets the wait + reason appended to the daemon's `Warnings` (the docker CLI prints `WARNING: …` — buffered whole on this path only), any other held call an `X-Orchestra-Hold` header. |
| Wiring | `dockerRelay.holdState` on the `spawn` frame (`keeper-protocol.ts`), `DockerRelaySpec.holdState` (`docker-relay.ts`), `dockerRelaySpecFor` ← `<ORCHESTRA_HOME>/admission.state`, `keeper/index.ts` `createKeeperHoldGate` | No `holdState` in the frame ⇒ no gate: the relay is #291's, byte for byte. `relayHoldFile(keeperSock)` is swept with the other sidecars (`keeper-client.ts`, both sites) and removed at keeper exit. |
| App | `src/main/docker-hold.ts` (core, injected deps) + `docker-hold-host.ts` (production wiring, `startDockerHold` right after `startAdmission` in `index.ts`) | SUBSCRIBES to the guard's per-sample hook FIRST, then publishes `admission.state` (tmp + rename) at every sample and once at start; `stop` removes it (a hold never outlives the app that decides it). Reads each workspace's hold file (`holds()` — live ones only, oldest first) and sends ONE bus status per member per Admission episode once its oldest call has waited 20 s (`holdNoticeText`: it waits, why, proceeds BY ITSELF, nothing to retry). `/busStatus` returns `dockerHolds`; `orchestra bus status` prints `docker holds: <label>: N docker call(s) waiting (… create + … start) for … (since HH:MM:SSZ) — <reason>` (no line when none). |

Measured client waits (`hold_long_wait`, real dockerd, 390 s hold, 2026-10-09): docker CLI 29.5.3 (`run -d`, `create` with a 250 KB body), `docker compose` v5.1.4 (`up -d`), node `http.request` and curl ALL survived — none cut; NOT measured: docker-py (its default read timeout is 60 s by its source) and compose v1 — not installed on the rig host.
docker-py is the exception (review m1, MEASURED with docker-py 7.2.0): its default timeout is 60 s, so a hold longer than that makes ITS call fail with `ReadTimeout` — the create is abandoned and never replayed, and the member must RETRY with a longer timeout (the bus notice and the create's Warning say so); compose v1 (python) has the same 60 s `COMPOSE_HTTP_TIMEOUT`.
Known limits (stated, not fixed): the docker CLI prints nothing WHILE a call waits (the API has no way to say it) — the wait is visible in `orchestra bus status` (`docker holds:`), in the hold file, in the one bus notice per episode (read after the blocked tool call returns) and in the create's `WARNING:` afterwards; a member's Bash tool call that outlives the CLI's own tool timeout kills the docker client — its create is abandoned, never replayed; an unreachable threshold (Admission + margin ≥ MemTotal) holds for ever, exactly like Admission itself (the guard logs it); an app quit removes the state file ⇒ the whole line flushes at once (no settle) — « a hold never outlives the thing that decides it ».
Traps: (1) the state is the EFFECTIVE hold (`isAdmissionHolding`), not the guard's raw `admission` — toggle OFF must hold nothing; (2) a hold is a claim by the app: stale / absent ⇒ fail OPEN, and a line already waiting is flushed;
(3) `docker run` = create THEN start: after a held create is released the start joins the SAME FIFO when others wait (fair, one at a time); (4) the keeper's FRESH reading matters only for a queued entry — a newcomer finding the guard open
and an empty line goes straight through; (5) the thresholds in the state are what the keeper compares its own reading against, so a Settings change is hot at the next sample; (6) no renderer surface (D4: none added); (7) a create's body is read BEFORE the wait — an unread body stops node reading the socket, so a client that left (large body) would go unnoticed and its create be replayed; (8) the fail-open switch (state absent / stale / unreadable) is LOGGED once per change of authority in `<ws>.log`, with or without a line waiting (review m2); (9) a flush (state gone / stale, toggle OFF) never takes the slot nor waits for the ordering; the M2 decision (`isFleetMember(ws)`) is frozen when the keeper's session starts, like the run label — a member detached later keeps its hold until its keeper restarts; (9b) the slot is a FILE shared by every keeper of one `<home>`: two takers racing on ONE stale lease can in a microsecond window both win once (one extra simultaneous release, never a wedge); (10) the bus notice is remembered per episode only once DELIVERED (no bus / unknown member / throw ⇒ retried at the next guard sample).
Gates: `src/shared/docker-hold.test.ts`, `src/keeper/docker-hold.test.ts` (gate on a fake clock/files/meter), `src/keeper/docker-relay-hold.test.ts` (relay + fake daemon + fake/real gate), `src/keeper/keeper-docker-relay.test.ts` (built keeper, `#321 hold:` cases),
`src/main/docker-hold.test.ts` (core + source-wiring); HEAVY real-dockerd rig arms `hold_create`, `hold_start`, `hold_unattributed`, `hold_fresh_reading`, `hold_fail_open`, `hold_client_leaves`, `hold_one_at_a_time`, `hold_two_keepers` (M1), `hold_fleet_only` (M2), `hold_guard_chain` in `scripts/e2e-docker-relay.sh` ("low memory" is SIMULATED by what the app publishes — or, in `hold_guard_chain`, by the REAL guard fed a fake meter —, never by pressuring the host);
86 in-place mutants H*/G*/X*/K*/L*/F*/HS*/HA* in `scripts/docker-hold-mutants.list.mjs` (run by `scripts/docker-relay-mutants.mjs`; `--rig` for the real-dockerd ones).

### Docker container LIMITS + budgets + OOM escalation (#695)

Why: a member's containers live under dockerd (`system.slice`), NOT in its memory_cap scope — on 2026-11-28 `node:10` + `mongo:7` test containers reached 1 751 processes / ~47 GB and froze the laptop twice (global OOM). The relay already rewrites every `POST /containers/create`; it now also limits and budgets.

| Piece | File | Role |
|---|---|---|
| Numbers | `src/shared/docker-limits.ts` `dockerLimitsFor` | Per member: budget = its memory_cap HARD level (`spawn.memoryCap.hardBytes`; no cap ⇒ a quarter of RAM, 1–8 GiB), per-container ceiling = budget (one big container stays possible), an UNSET `Memory`/`NanoCpus` gets a QUARTER of the ceiling (so db + app + … fit; an explicit ask may reach the ceiling), `PidsLimit` 1024, `NanoCpus` ceiling = half the cores, `CpuShares` 256 (engine default 1024: the desktop and the sessions win under load). Host-wide budgets over ALL members: memory 60 % of RAM, CPU half the cores. Precedence per figure: `ORCHESTRA_DOCKER_*` env > `docker-limits.json` > derived. |
| Host profile (#772) | `docker-limits.ts` `dockerLimitsFor` / `parseHostProfile` / `dockerLimitsLine` | `shared` (default, a laptop: the figures above) or `dedicated` (a bench host running nothing else): CPU ceiling + host CPU budget = ALL cores but one, host memory budget = RAM − 6 GiB (`DEDICATED_RESERVE_BYTES`, never under 1 GiB); the member MEMORY budget (its Plafond) does not move; an explicit figure still wins. Set by env `ORCHESTRA_DOCKER_HOST_PROFILE` (beats) or `"dockerHostProfile"` in `docker-limits.json` (host-wide key); a typo ⇒ next source ⇒ `shared`. The keeper's start line (`klog(dockerLimitsLine(limits))`) prints the profile and every budget. |
| Cap vs reservation (#772) | `rewriteContainerCreate` (`cpuReserve`), label `orchestra.cpu-reserve` (`docker-labels.ts`), `cpuOf` in `docker-limits.ts` | Docker has no CPU reservation outside swarm: `NanoCpus` is a hard CFS CAP and `CpuShares` a relative weight. So an UNSET `NanoCpus` gets a cap of at most 2 CPU (`DEFAULT_CPU_CAP`) but COUNTS only 0.5 (`DEFAULT_CPU_RESERVE`) in the CPU budgets — the relay's own accounting, stamped LAST as the label `orchestra.cpu-reserve` and read back by `labelledContainers`; an explicit `NanoCpus` counts in full; no label / 0 / above the cap / no limit ⇒ the cap (ceiling) counts. Series 15 (v408 ON-1): 4 idle test databases × 2 CPU filled the 8-CPU host budget of a 16-CPU host. |
| Raise them | `<ORCHESTRA_HOME>/docker-limits.json`, `parseDockerLimitSettings`, `docker-relay-switch.ts` `readDockerLimitOverrides` | `{ "memBudgetGb", "memCeilingGb", "cpus", "hostMemBudgetGb", "hostCpus", "dockerHostProfile", "workspaces": { "<wsId>": { same keys } } }`, every key optional, a workspace entry beats the host-wide one, malformed ⇒ ignored. Read at every spawn and FROZEN into `dockerRelay.limits` on the frame (a running session keeps its numbers). Env overrides: `ORCHESTRA_DOCKER_MEM_BUDGET_BYTES`, `_MEM_CEILING_BYTES`, `_PIDS_LIMIT`, `_NANO_CPUS`, `_HOST_MEM_BUDGET_BYTES`, `_HOST_NANO_CPUS`, `_HOST_PROFILE` (the keeper's env). |
| Rewrite | `src/shared/docker-relay.ts` `rewriteContainerCreate` | Same TEXTUAL edit as the labels (no parse/stringify: ulimits > 2^53 survive). `HostConfig` absent / `null` / `{}` ⇒ the fields are added in front; present with `"Memory":0`, `"PidsLimit":null`, `-1` (compose sends these) ⇒ replaced IN PLACE, no duplicate key. Above the ceiling ⇒ clamped; below ⇒ kept. `MemorySwap` follows `Memory` (no swap; a value between Memory and the ceiling is kept). `NanoCpus` is left alone when the client set `CpuQuota`/`CpuPeriod`/`CpuCount` (dockerd refuses the mix). A HostConfig that is not an object ⇒ the body is forwarded untouched. |
| Budgets | `src/keeper/docker-relay.ts` `sendCreate` / `labelledContainers` | After the hold, before forwarding: list every `orchestra.ws`-labelled container in state created/running/restarting/paused (same `/vNN` prefix as the create) + inspect each for `HostConfig.Memory`/`NanoCpus`; a container with no limit counts as the ceiling. Four checks in order — member memory, member CPU, host memory, host CPU: over ⇒ **403 `{message}`** naming the budget, the in-use sum, the top users (host-wide: with their workspace) and how to free it (`docker rm -f` / `compose down` / a smaller `--memory`/`--cpus`); the create is NEVER forwarded; one log line per refusal and per clamp. Creates are serialised in-process (`budgetTurn`) and across keepers by an `mkdir` lock (`<keepers dir>/docker-budget.lock`, stale after 60 s, gives up after 30 s). A daemon that cannot list/inspect ⇒ the budget FAILS OPEN (logged) — the limits still apply. |
| OOM | `src/keeper/docker-oom.ts` `watchDockerOoms`, `src/shared/docker-oom.ts` | The keeper streams the REAL daemon's `GET /events?filters={container, oom, label orchestra.ws=<ws>}` (re-opened with backoff + `since`, an event seen twice delivered once), reads the container's `HostConfig.Memory`, and sends a `memKill` frame with a `MemKillRecord` carrying `container: {name, limitBytes}` (`unit` `docker:<ws>`, `seq` = event time) — the SAME path as a Plafond kill: the member's notice row (`mem-notice.ts`), the coordinator's `escalation` (`memory-notice.ts`, `memBusBody`: « container <name> KILLED at its Docker limit <N> »), the app log line, and the keeper's notice file when the member has a memory cap. |

Gates: `src/shared/docker-limits.test.ts` (numbers, rewrite shapes incl. versioned URL / compose body / > 2^53, verdicts), `src/keeper/docker-relay-limits.test.ts` (relay + fake daemon: stamping, clamp, member / CPU / host-wide refusal, two-keeper lock, fail-open, OOM stream + reconnect, record texts, keeper wiring), `src/main/docker-relay-switch.test.ts` (the settings file); 55 in-place mutants `LM1`–`LM55` (`LM35`–`LM55` = #772: profile, dedicated budgets, cap vs reservation, start line) in `scripts/docker-relay-mutants.mjs` (`--check` verifies anchors). No real-dockerd arm: the rig must not start containers on a laptop that already froze twice — any manual check uses `--memory 512m --pids-limit 128`.

### Docker cleanup of a deleted workspace (#696)

Why: a delete used to leave the member's containers (relay-stamped `orchestra.ws=<id>`) and their ANONYMOUS volumes (a database image's VOLUME survives `docker rm` without `-v`) — 381 orphan volumes / 20 GB measured on 2026-11-28.

| Piece | File | Role |
|---|---|---|
| Delete | `src/main/docker-cleanup.ts` `removeWorkspaceContainers` ← `workspaces.ts` `teardownWorkspace` | After `stopStructuredSession`, BEFORE the scratch/sandbox early returns (every kind): list `all` containers by `orchestra.ws=<id>` (label re-asserted per row), stop (t=10, skipped for `--rm`), `DELETE …?v=1&force=1`. The daemon is the member's PINNED one (`dockerApiForMember`, resolved before its keeper dies). Never throws: no daemon ⇒ `unavailable`, failures listed. |
| Named volumes | same, `settleNamedVolumes` | 64-hex name = anonymous (`isAnonymousVolumeName`, `shared/docker-cleanup.ts`); others are LISTED and kept. `orchestra workspace delete <id> --yes --volumes` (`removeVolumes` on `/deleteWorkspace`) removes them via `DELETE /volumes/<name>`; the daemon's 409 (another container mounts it) is respected, never forced. |
| Report | `shared/docker-cleanup.ts` `formatCleanupReport` | `dispatchDeleteWorkspaceRequest` returns `docker: DockerCleanupReport`; the CLI prints it under "Deleted workspace …". |
| Sweep | `docker-cleanup.ts` `sweepOrphanContainers`, host timer `docker-sweep-host.ts` `startDockerSweep` (index.ts, after `startResourceMonitor`) | 2 min after boot then every 10 min, over the app's daemon + member-pinned ones: a container whose `orchestra.ws` workspace is not in the store is removed (anonymous volumes with it, named ones only named in the log line), ONE `docker-sweep:` log line each. Guards: store loaded (`storeReady`), the container's `orchestra.run` is a run THIS bus knows (a dev build's containers on the same daemon are not ours — same rule as `classifyContainers`; a container with no run stamp is never swept), ≤ 20 per pass, single-flight. `ORCHESTRA_DOCKER_SWEEP=0` turns it off. |
| API | `src/main/docker-api.ts` `removeContainer`, `removeVolume`, inspect `mounts` | `DELETE` verb added to the transport. |

Gates: `src/main/docker-cleanup.test.ts` (real client over HTTP on the fake dockerd `src/keeper/fake-docker-daemon.ts`, which honours `?v=` / `force` / 409 / volume-in-use), `docker-cleanup-wiring.test.ts` (order in `teardownWorkspace`, flag threading, sweep start), `docker-api.test.ts`. 14 hand mutants (rm without `-v`, no force, named always removed, sweep ignoring live workspace / foreign run / store-ready / cap, delete or sweep not wired …) all fail them.

## Plafond mémoire — a fleet member's keeper in its own kernel scope (#320, wave H ledger #329; ADR 0005; contract FI-1)

Behind the per-run **`memory_cap`** bus switch (frozen at run creation, live default ON for NEW runs since #324 — runs already open keep their frozen value, `bus.md`), a **fleet member's** keeper (a workspace with a coordinator, `isFleetMember`; a human-created top-level session
never) is launched by `systemd-run --user --scope -p Delegate=yes` as the MAIN process of a NEW user scope — a parent cgroup with TWO LEAVES (#332): `k` holds the keeper AND the CLI (no limit of their own), `w` holds the TOOL COMMANDS (each Bash command's shell moves itself in, through the `CLAUDE_CODE_SHELL_PREFIX` wrapper reading `ORCHESTRA_MEMCAP_WORK_LEAF`) and carries the member's hard level; the scope itself has a backstop `MemoryMax` = hard + 1 GiB of room for the keeper, the CLI process and whatever starts WITHOUT the shell prefix (the MCP servers and hooks go THROUGH it, into `w`) (`ORCHESTRA_MEMCAP_RESERVE_BYTES`, `0` = none — rigs ≤ 300 MB); the scope is owned by the user manager, so it survives
an app restart like the keeper. Nothing existing is ever moved into a scope (a running session keeps what it started with; the cap applies at the next session START — spawn, restart, wake).

| Piece | File | Role |
|---|---|---|
| Pure | `src/shared/memory-scope.ts` | `decideMemoryCap` (TWO separate clauses: `createScope`, then `limits` — ledger Q1 «every member always in a scope» is a one-line change to the first); unit naming `orchestra-ws-<wsId>-<gen>.scope` (`<gen>` = base36 launch ms: a restart while Reliquats keep the old scope must not collide; rigs set `ORCHESTRA_MEMORY_SCOPE_PREFIX=orchestra-rig-wh-…-`); `buildScopeLaunchArgv`; `classifyScopeMembers` (keeper / cli / session / reliquat by ppid ancestry); `inferKillRecords` + `estimateOomBadness` (naming the victim); `OOM_TOOL_WRAPPER_SCRIPT`; `formatMemKillLine`, `formatMemoryCapLine`. |
| Decision (app) | `src/main/memory-cap-switch.ts` `memoryCapSpecFor` ← `agent-sdk.ts ensureSessionInner` (4th arg of `makeKeeperSpawn`) | Frozen switch off the bus (down / no row ⇒ OFF) + `isFleetMember` + sandbox/platform/`scopeSupport()` + the levels read NOW from `store.getMemoryGuardSettings()` (`capSoftGb`/`capHardGb`, defaults 3/6 GB; UI = #323). |
| Resolve / read (FI-1 a–d) | `src/main/memory-scope.ts` | `memberScopes(wsId)` = a directory scan of the user manager's `app.slice` by prefix + workspace id — no registry, same answer after an app restart and after the keeper died (Reliquats only); its `keeperPid` is the pid-file keeper iff /proc puts it in THIS scope, else (the keeper writes its pid file only AFTER it listens) the scope member whose argv is `…/keeper.js <wsId> <sock> <this home's pid path> …` — never a guess, `null` stays unknown; `readScopeMemory` (memory.current/peak/max/high/swap + the `memory.events` counters), `listScopeProcs` (role per member, union of the scope and its two leaves; `[]` when unreadable — the legacy contract) and `listScopeProcsOrThrow` (#332-fu: THROWS on an unreadable scope or leaf — the destructive and measuring callers use it: an unlisted Reliquat is the #325 F2 class; the ppid chain is walked across the WHOLE host — FI-1 v1.9 — so a helper whose parent left the scope is still billed to the keeper's tree), `listKeeperTreeOutsideScope(scope)` (the keeper's own descendants that live OUTSIDE its scope — what a Chromium that left the scope looks like; [] unless `scope.keeperPid` is STILL a member of that scope, and a pid recycled since the ppid snapshot is dropped; never the human's browser; one `stat` read per host pid per call ⇒ sample slowly), `scopeSupport()` (Linux + `systemd-run` + user-manager socket + `memory` delegated at `user@<uid>.service`; each missing piece says why), `countMemberScopes` ({total, unlimited}: a scope whose `memory.max` is `max` is not a cap, `bus-status` says so). |
| Launch | `src/main/keeper-client.ts` `launchKeeperDaemon(wsId, cap)` | NO scope when the tool wrapper is missing/unusable (`oomWrapperReady`: with the limit applied and tools at adj 0 the kernel would kill the CLI first), logged. After a scoped launch the app reads the keeper's `cap.state` back and logs it (`reportCapState`; only `active` is info). systemd-run's stderr goes to the keeper log so a failure carries its reason. A launcher that HANGS (no keeper socket in 10 s, `/proc/<pid>/cmdline` still `systemd-run`) is killed (`child.kill`, our own direct child) and the member starts plain; one that already exec'd INTO the keeper (`launcherExecedKeeper`) is merely slow to listen and gets 20 s more instead (rig `slow_keeper_keeps_cap`). `systemd-run --user --scope --collect --quiet --unit=<U> -p OOMPolicy=continue -p Delegate=yes -p MemoryMax=<hard + reserve> -p MemorySwapMax=0 -- node keeper.js …` (#332: the scope's `MemoryMax` is the BACKSTOP, hard + 1 GiB; `ORCHESTRA_MEMCAP_RESERVE_BYTES` overrides, `0` = none; the hard level is written by the keeper on leaf `w`). If the LAUNCHER fails (no user manager…) the keeper never ran: launch it plain, WARN `launching it WITHOUT a scope`. `installKeeper()` also lays down `bin/oom-tool-wrapper.sh`. |
| Daemon | `src/keeper/index.ts` `setupMemoryCap` + `src/keeper/memory-watch.ts` | `spawn` frame `memoryCap:{unit,hardBytes,wrapper}` (only when there are limits): the keeper reads `/proc/self/cgroup` (must be `<unit>`), checks `memory.max` is the asked limit (±64 KiB: the kernel rounds to its page), then (limit within ±64 KiB of the ask AND `memory.swap.max` = 0 read back — `swapLimitApplied`) `helloAck.cap.state` = `active` / `unprotected` (wrapper missing; or — #332 — a RUNTIME PROBE of the wrapper (`runProbeSpawn`: 5 s per attempt like master; `probeWithRetry`: ONE retry after a fast failure, NONE after a timeout) did not find the probe command in the work leaf: nothing is capped at the hard level, the prefix STAYS set — tools keep adj 1000 — only the state (`unprotected`) and a log line say so; that holds for a wrapper that landed elsewhere, exited non-zero, was killed, or TIMED OUT (it STARTED; a timeout is NEVER « cannot run », D-Q13 / review m-a); ONLY proof of non-executability (spawn ENOENT / EACCES / ENOEXEC / ENOTDIR / ELOOP / EISDIR, shell exit 126/127 — `classifyProbeRun`) drops the prefix (it would fail every Bash call), state `not-applied`, keeper WARNING + app WARN; or — #332-fu — the PLACEMENT TRIPWIRE fired: `createPlacementTripwire` (`member-leaves.ts`) counts the CLI's Bash `tool_result` lines (not the ones marked `non_execution_kind`) and, after `ORCHESTRA_MEMCAP_TRIPWIRE_AFTER` (default 5), requires the work leaf's `cpu.stat` `usage_usec` to have grown since the probe — `memory.stat` `pgfault` was REJECTED: its flush is lazy (5 tiny commands left it unmoved 12/25 on kernel 6.19); if cpu.stat did not move, no tool ever ran in `w`: state flips to `unprotected` for every LATER helloAck/probe, ONE `TRIPWIRE` keeper-log line (the app logs the state once, at spawn). It cannot see a Bash that missed `w` while an MCP server or hook (also through the prefix) did land there; an unreadable counter never trips and a disarm is logged) / `not-applied` (leaves could not be built, e.g. the scope's directory is not writable, or the controller not delegated — no watch, the tools STAY wrapped (adj 1000); or only the swap escape open — `memory.max` still enforced, so tools stay wrapped and the watch stays on, the STATE says the cap leaks) / `no-scope`. Starts the kill watch (`memory-watch.ts`: one LOOK = snapshot the members FIRST, read `memory.events` AFTER — the kernel bumps `oom_kill` before the victim dies; a member that left is a candidate for that look's kills only, then forgotten; cadence 100/250/500 ms by usage, stretched with the member count); sets `CLAUDE_CODE_SHELL_PREFIX` (user's own prefix chained via `ORCHESTRA_INNER_SHELL_PREFIX`). |
| Delivery | `keeper-client.ts` `deliverMemKill` / `onMemoryKill(fn)` + `memkill-cursor.ts` | One `memKill` frame per kill AND `helloAck.memKills` (last ≤ 20, `seq` monotonic per scope unit) so a reattaching app catches up on kills that happened while it was down; each record is delivered ONCE ACROSS APP RESTARTS (the per-unit cursor is persisted in `keepers/memkill-cursor.json`, written after the handlers ran = at-least-once), logs `memory-cap[<ws>] killed "<cmd>" (pid, ~MB) at the hard level (X GB) — scope <unit>`, then calls the listeners (#322 builds the member notice + the coordinator bus message on `onMemoryKill`). |
| Kernel-log naming (#322 m2) | `keeper/kernel-oom-log.ts` + `shared/memory-scope.ts` `parseKernelOomMessage` / `kernelKillsForUnit` / `applyKernelKills` | After a kill the watch asks `journalctl -k -o json --grep oom-kill:constraint=CONSTRAINT_MEMCG` (readable by `wheel`/`adm`/`systemd-journal` users — measured; `dmesg` is restricted, `/dev/kmsg` too) for the kernel's own line (`oom_memcg=`, `task=<comm>,pid=<pid>`): the victim is named by PID, the record is `source: 'kernel'` and its `candidates` are cleared (everything else that vanished exited on its own). Polls ≤ ~1.4 s (the line lands a few ms after the counter moves); unreadable/absent ⇒ `source: 'inferred'` (the ranking by badness, now labelled — the notice says “probably”); 3 misses in a row ⇒ one quick try per kill. **It forks `journalctl` INSIDE the member's cgroup, so it never does so while the watched cgroup is within 8 % of its limit** (since #332 the keeper — hence the fork — sits in the unlimited keeper leaf, so the gate is no longer needed for the fork's own safety; it is kept and reads the WORK leaf) (measured on a 311 MB scope: the forked child was itself OOM-killed — a `node` at adj 0 — and tool processes were taken as collateral, because a victim's memory is freed only as it exits): it waits ≤ 1.2 s for headroom, then does NOT fork and the record stays `inferred`. The master inference misnamed the victim in 3/3 runs of the race arm `notice_names_victim` (a big command exits normally as a smaller one is killed unseen); the kernel path names every one (oracle = the same log read from outside the scope). Lines are paired OLDEST-FIRST from the lines nobody has CLAIMED (`planKernelPairing`, `claimedLines`): every line a round pairs or recognises as an earlier record's is claimed and never offered again; the SURPLUS (the next kill's line already in the journal — two kills 33 ms apart) stays unclaimed for the next round, so neither degrades. A record that could not be paired honestly (no lookup because the scope was saturated, a line dropped by the kernel's printk ratelimit — measured: 30 kills → 10 journal lines — or still in flight) stays `inferred` («probably») and OWES its line (`lineDebts`, for 4 s of OUR clock — no journal timestamp is trusted): the oldest unclaimed lines are THEIRS and are set aside, never handed to the current kill; a line naming a pid an earlier record already named is theirs too. The error direction is always «a guess, labelled»; residual: a late line of an earlier kill arriving alone together with the dropped line of the current one, within the debt window, can still pair — documented, not closed. Only this scope's lines count. A kill waiting for the log when the keeper exits is flushed by `stop()` as `inferred`, and `stop()` first runs ONE LAST look (`finalLook`) so a counter that moved with no look yet — the CLI itself being the victim — still leaves a record. A victim that is the member's own agent process or the keeper is recorded with `role` (`cli`/`keeper`): the texts say the SESSION ENDED, never «the session survived». |
| Warning level (#322, D-Q2/R5/R6) | `keeper/memory-watch.ts` `softCheck` | `softBytes` in the spawn frame (a real level only: below the hard cap). RATE-BOUNDED (review F5): at most one warning per scope per 30 s (`SOFT_MIN_INTERVAL_MS`, env `ORCHESTRA_MEMCAP_SOFT_MIN_INTERVAL_MS` for rigs); crossings swallowed in between are counted and told with the next warning (`suppressed`) — and a swallowed crossing whose scope is STILL above the level is told once, deferred, when the interval is over; warnings have their own notice-file budget (100 lines, `createNoticeBudget`) so they can never use up the lines a later kill needs. The row says «Working set N GB (reclaimable cache excluded)» — Resources shows `memory.current` (FI-1 v1.5), the two figures are not the same by design. Every tick the watch reads the scope's WORKING SET (`workingSetBytes` = `memory.current` − `inactive_file` from `memory.stat`; page cache is reclaimed before any kill, so keying on raw `memory.current` would cry wolf on a `pnpm install`) and fires ONE `MemSoftRecord` per upward crossing; re-armed below 90 % of the level (no flapping at the boundary). Nothing is throttled — no `MemoryHigh`, ever. Kills and warnings share ONE `seq` counter, assigned at EMIT time (the delivery cursor is a high-water mark: a warning emitted during a kill's kernel-log wait must not get a lower number than the kill that follows it). |
| Durable notice file (#322 m1) | `shared/mem-notice-file.ts`; keeper `persist()`; host `drainMemNotices` / `drainAllMemNotices` (`keeper-client.ts`) | The keeper appends every kill / warning to `keepers/<wsId>.memnotices.jsonl` (O_APPEND + fsync, ≤ 500 kill + 100 warning lines) BEFORE it sends the frame; the file outlives the keeper (the stale-keeper prune never touches it). The host drains it at app start (`drainAllMemNotices`, after the sink is subscribed), at every attach, when the keeper's connection ends, before a new keeper starts, and on a 30 s retry timer after a failed delivery; the per-unit cursor (`memkill-cursor.json`) makes it one report per record. A listener that throws (bus down) leaves the record OWED — the unit stalls so a later seq can never mark an earlier one delivered — for up to 20 attempts (~10 min). A record whose delivery failed is also kept in memory (`owedRecords`) and retried by the next drain even when the keeper could not write its file; the attach catch-up (`helloAck.memKills` + `memSofts`) is delivered in seq order. The file is deleted only when `mayPrune`: it was READ (an unreadable file — EACCES/EMFILE/EIO — is UNKNOWN, never «delivered»), every line was understood, every record is delivered, and no live keeper owns it, judged on a FRESH re-read taken after the keeper is known gone (a record appended by its exit flush is never unlinked unseen); a file of a deleted workspace is dropped at boot. Each record is written on its own line and the write is looped to completion (a short write leaves a torn tail that is never glued to the next record). A file whose understood records are all delivered but that holds a line it cannot parse (a crash-torn tail) is QUARANTINED (`<file>.unparsed.<ts>`, evidence kept, name freed) instead of blocking for ever. The keeper's budget is 500 kill lines + 100 warning lines (`createNoticeBudget`), counted apart. `role` (`cli`/`keeper`) and `suppressed` are part of the record and survive the file. |
| Notice + coordinator message (#322) | `main/memory-notice.ts` (deps injected by `index.ts`), `shared/mem-notice.ts`, `agent-sdk.ts` `sdkEmitMemNotice` / `sdkHistory` | `onMemoryKill` (FI-1 v1.8) and `onMemorySoft` (v1.10) feed ONE sink: the member's row — `makeMemNotice` (the DEDICATED `memory-cap` notice kind since D-Q7 = B: one red/amber « Plafond mémoire » row, command in a chip — `memCapRowOf` builds the structured `MemCapRow` ONCE, persisted with the entry in `sdkMemNotices` and carried to the renderer as `noticeMemCap`; an entry persisted before it falls back to one text segment via `rowOfEntry`), persisted in `Workspace.sdkMemNotices` (identity (unit, seq); capped 50; interleaved into the backfill like `sdkStartErrors`) and emitted into the live stream when a session is live — and ONE bus message to the live parent: `escalation` for a kill, `status` for a warning, body = workspace, command, level (`memBusBody`). The write is `sendGated` (`memory-notice-bus.ts`, shared by the app and the rig) and follows the run's frozen `liveness` switch like the boot-wedge escalation (#197): OFF — the default of a run that did not freeze it — ⇒ «counted, not fired», a record handled with NO replay (telling the coordinator therefore depends on that second switch); a run whose coordinator is not the recipient (a parent that is not a coordinator) is logged as unread mail. No coordinator ⇒ the row only. A pane opened after the kill folds the live row AND the persisted twin under different ids: `mergeHistoryIntoLive` / `dropLiveEchoes` (`renderer/history-backfill.ts`) drop the history twin (same role, notice kind, `at`, text) as they do for #227 start errors. |
| Scope backstop kill (#343, wave H follow-up) | `shared/scope-net.ts` (pure), `main/scope-net.ts` (host), `main/keeper-client.ts` `noteScopeLaunch` / `scopeNetSessionEnded` / `sweepScopeNet` / `deliverScopeNetKill` | A scope-level OOM (keeper + CLI in `k` outgrew `backstop − hard`, the room a FULL tool leaf leaves) is invisible to the keeper's watch (it reads `w`) and, when the keeper is the victim, to anything inside the member — so the report is the APP's, from the kernel's own journal line. `netKillsForUnit`: a line counts iff the cgroup that hit its limit is `<unit>` or `<unit>/k` (never `<unit>/w` = the Plafond at work) AND the victim lived in `<unit>/k` (keeper, CLI, a helper); a victim in the scope ROOT is the flat shape (excluded), basenames are compared WHOLE. **Who owns which victim (review M2):** a TOOL killed by the scope's episode (victim in `<unit>/w`) is the KEEPER's record — its watch counts the tool leaf's kills — and `applyKernelKills` tags it `scopeLevel` from the same kernel line (`isScopeLevelToolKill`: oom_memcg = the unit, victim in `<unit>/w`), with its own sentence « Command … killed — the scope backstop reached — keeper + CLI outgrew the room above the tool cap » (row, escalation `KILLED at the SCOPE BACKSTOP …`, log line); the tag travels in the notice file (`parseMemNotice`). The app path never lists a `w` victim, so nothing is told twice (rig `net_tool_kill_at_scope_level`). A **ledger** `keepers/memscopes.json` (unit → wsId, startedAt, tool cap, backstop, `done`, `reported` line keys; ≤ 200 units, finished ones dropped first) is written at launch (`noteScopeLaunch`, after the spawn socket answers) because the cgroup vanishes with its last process; keepers an older app launched are adopted at boot (`adoptHostScopes`, by unit prefix). **Triggers:** the CLI's `exit` frame with a signal / non-zero code and a socket `close` without `exit` while the app is up (`scopeNetSessionEnded`, fire and forget; a clean exit and an app quit cost nothing), plus the boot sweep (`sweepScopeNet` in `index.ts`, AFTER `startMemoryNotices`: ONE journal read for every remembered scope that ended while the app was down; live scopes left to their own end; a deleted workspace closed silently). A check waits 500 ms (a keeper + CLI burst lands within ms and must make ONE report), then reads `journalctl -k -b all` (the keeper's `readKernelOomKills`, with `match` = the units' names grepped by journalctl itself, 32 MiB / 20 s — a window of days must not overflow its buffer and read as unreadable; every boot, a scope may have ended before a reboot), retrying at +1 / +2.5 / +5 s for the journal's lag; an UNREADABLE journal is UNKNOWN (one app WARN, nothing marked done), never « nothing happened » — and since `journalctl` exits 1 for « no match » AND for « no journal files / no boot entry », exit 1 with ANYTHING on stderr is null (no `-q`: it hides the inaccessible-journal warnings; review M4, `kernel-oom-log.test.ts` J1–J3 with a fake `journalctl`). ONE record per check (`MemKillRecord` `level:'net'` + `net:{backstopBytes, sessionEnded, victims}`; `seq` = the first line's kernel time, so `(unit, seq)` is a deterministic notice identity that never collides with the keeper's small counter), delivered through the SAME listeners as every memory notice (the member's red « Plafond mémoire » row in its own sentence — « Scope backstop 7 GB (tool cap 6 GB + 1 GB room) reached — the session ended: keeper + CLI outgrew the room above the tool cap (not a tool kill) · killed [node-22 (pid 123)] » — and ONE `escalation` to the coordinator, `SCOPE BACKSTOP kill (NOT a tool kill)`, gated by the run's `liveness` switch like every memory message) + the app-log line `memory-cap[<ws>] SCOPE BACKSTOP kill: …`. **Once, across restarts:** each kernel line (`atMs:pid`) is recorded in `reported` only AFTER the listeners ran (at-least-once; a throwing sink — bus down, no listener yet — leaves it owed and a 30 s timer retries ≤ 20×); a crash between the sink and the ledger write can repeat the message once (the row dedupes by `(unit, seq)`). The keeper's file/cursor/`helloAck` machinery is NOT involved. |
| Cap state to the app (#343 gap 2, review M3) | `keeper/index.ts` `announceCap`, `shared/keeper-protocol.ts` `capState` frame, `main/cap-state-cache.ts`, `keeper-client.ts` `capStateOf` / `refreshCapStates` / `primeCapStates` | The keeper pushes `{t:'capState'}` at every assignment of its cap state (no-scope / not-applied ×2 / the decided state / the placement-tripwire flip `active → unprotected`); the app caches it (`createCapStateCache`: push, `helloAck.cap`, the spawn-time probe) and — attach being LAZY, so after an app restart every live keeper is unattached and never pushes — PROBES (`probeKeeper`) every live keeper at app start (`primeCapStates`) and any entry older than 30 s at each look of the Resources page / bus-status / monitor (`member-memory-host.ts`); one probe in flight per workspace, a keeper that answers without `cap` is remembered as « none », one that does not answer keeps its last state. `member-memory.ts` attaches the state to the scope that HOLDS the keeper AND whose unit it names; `unprotected` / `not-applied` ⇒ `MemberCapView` null (no bar) + `capNote 'unprotected'` (dim cell « Memory cap NOT holding »): `w/memory.max` stays numeric when the wrapper never places the tools, so the sysfs alone would draw a healthy bar. A change of state inside one scope is logged (`cap state changed active → unprotected`). An older keeper never pushes (the probe's `helloAck.cap` still answers). |

**Measured on this host (kernel 6.19 Asahi, 16 KiB pages, zram swap 8 GB, systemd 257) — each is a trap the production argv exists to avoid:**
(1) with swap on, `MemoryMax` never kills (the overflow parks in zram) ⇒ `MemorySwapMax=0`; (2) systemd's default `OOMPolicy=stop` ENDS THE WHOLE SCOPE after one oom_kill (supervisor rc 143) ⇒ `OOMPolicy=continue` is what makes «never group-kill» true;
(3) `MemoryHigh` below `MemoryMax` throttles a runaway to ~64–200 KB/s (a 600 MB hog parked at ~120 MB for 150 s, 0 kills) ⇒ ruled by the LEAD (ledger D-Q2, option A): `MemoryHigh` is NEVER set; the soft level (`capSoftGb`) is a WARNING level — the member is told when it crosses it (#322), the kernel only kills at the hard level;
(4) an unprivileged process cannot go BELOW its `oom_score_adj` floor (0) — measured: it can raise itself and lower itself back to 0, never negative — so the keeper and the CLI cannot be made less killable; they stay at 0 and every Bash tool command is raised to +1000 by the wrapper — the real CLI 2.1.291 honours `CLAUDE_CODE_SHELL_PREFIX` (it calls `<prefix> '<whole command string>'`, ONE argument; the wrapper re-execs the user's shell on it): with tools at 0 the kernel kills the biggest RSS = the CLI, with +1000 it kills a tool (rig `kill_at_hard`, `real-cli-prefix`);
(5) `memory.events` does not name its victim: the keeper wakes on inotify (ms) and snapshots the scope's members every 100/250/500 ms (by usage, stretched with the member count), so a kill's victim is the member that vanished, ranked by the kernel's own badness estimate; a process that lived less than one snapshot is counted but `command: null` (never a made-up name);
(6) a double-forked daemon keeps the scope `active` after the keeper exits (ppid=1): that is a **Reliquat** — `memberScopes`/`listScopeProcs` still see it, and a restart starts a NEW generation (`unit already exists` is impossible).
(7) a browser started from a member LEAVES the scope: Chromium's main process moves itself into `app-org.chromium.Chromium-<pid>.scope` through the session bus (helpers stay inside) — measured 8 inside / 1 outside from a ≤300M disposable scope (H2 review F1). With `DBUS_SESSION_BUS_ADDRESS` absent every process stays inside (9/9, also with XDG_RUNTIME_DIR unset), so the keeper drops that variable from the CLI env of a CAPPED member only (`setupMemoryCap`, one log line; human sessions and switch-OFF runs keep it). It is a MITIGATION, not isolation: the bus socket stays reachable at `$XDG_RUNTIME_DIR/bus` and GLib/libdbus/`busctl`/`systemctl --user` clients fall back to it (measured: `gdbus call --session` and `busctl --user` succeed with the variable unset) — Chromium is contained because it reads the variable itself (version-dependent: re-run `test:memory-cap-browser` on a browser upgrade), and any other launcher that creates its own scope still escapes. `listKeeperTreeOutsideScope` sees only escapes that stay LIVE DESCENDANTS of the keeper (measured: `systemd-run --user --scope` as a live child is listed; the same from a subshell that exited (ppid 1) and a `systemd-run --user` service (ppid = the user manager) are NOT) — an orphaned escapee, the shape of the 56-Chromium incident, is unseen: the cap covers honest tools (Chromium measured), not a determined escape. `gh`, `git`, `systemctl --user`, `systemd-run --user` keep working. Rig `browser_contained` (own script `test:memory-cap-browser`, needs Chromium + the heavy token): 10/10 inside, and a positive control in a fresh member shows the escape when the address is kept.

**An EXPLICIT stop takes the member's scope (#327, parent #319) — only a member that HAS one:** delete / prune (`workspaces.ts stopStructuredSession`), archive (`archiveWorkspace`), clear (`agent-sdk.ts sdkClear`, hence `restart --fresh`) and account migration (`dispatchMigrateAccountRequest`, only a member that had a session) reach `src/main/scope-stop-host.ts` (the app-bound facade; the logic is `scope-stop-host-core.ts` with its keeper client / logger INJECTED, unit-tested in `scope-stop-host.test.ts`): `stopMemberScopeIfAny` (delete/archive/migration) and `clearScopedMember` (clear), both gated on `memberHasScope(wsId)` (= FI-1 `memberScopes` non-empty; unreadable ⇒ no). **A member WITHOUT a scope (memory_cap OFF, human session, unsupported host) is stopped EXACTLY as before** — the 'extra' stops master never did (a descendant's session + keeper at archive, the keeper at a migration/clear of a detached keeper; a clear of a LIVE session does kill its keeper, `killKeeperIf(…, 'clear')`, since SDK 0.3.355 ends stdin late) are passed to the gated entry as a callback and never run (rig `no_scope_changes_nothing`). Core `src/main/scope-stop.ts` `stopMemberScope` (deps injected, Electron-free), per scope, under the member's keeper lock (`withKeeperLock`: a wake's launch waits; ≤45 s `SCOPE_STOP_DEADLINE_MS` for the caller, the stop is not cancelled; the 'extra' step is bounded the same way and each of its steps has its own catch): a scope is LIVE — never touched, neither its Reliquats nor its unit — when its listing holds a keeper/cli/session role OR it is the tracked keeper's own unit (read from that pid's /proc cgroup; unplaceable ⇒ nothing at all is touched); a pid file alone is not the test. The DEAD scopes get `killLeftovers` of #325 restricted to them (identity re-read at signal time; unknown/error/throw/NO report ⇒ NO unit stopped; only `exited` counts as killed, `survivors` are logged), a FRESH `memberScopes`, then per OWNED unit (`scopeGenForWorkspace`: id `ab` never matches `ab-cd`'s) the listing is re-read and `systemctl --user stop -- <unit>` runs, kept instead when unreadable, a Reliquat was refused (a unit stop would kill it unchecked) or a live member came up; stopped only once verifiably gone (≤2 s; a unit systemd already removed after the kill counts as stopped; a unit that appeared after the first lookup is kept, not examined). The unit stop is what takes a process the Reliquat kill SPARES (an orphaned `claude`). `/clear` of a scoped member: the keeper pid is read BEFORE `sdkStop`; then ONE lock hold: announce (persist `sdkSessionId:''`, then `session/clear` — never after a slow teardown, so a successor's lines are never erased; awaited with NO deadline however long the lock wait, so /clear never returns before it ran — the deadline bounds only the teardown after it) → `killKeeperIfHeld` (only THE keeper read before; a wake's successor has another pid) → scope stop; a failed announce is surfaced. R9 scope (OPS): it covers the routes that EXIST — delete/prune, archive, `/clear`, `restart --fresh`, account migration; there is no structured-session stop route to wire (the agent-stop IPC was PTY-only and is deleted, #233, an interrupt keeps the session). NOT on: resume by id (`sdkRestart` without `fresh`), MCP refresh, rewind, branch switch, the Veille (#326), watchdog, app quit/reattach — those keep every scope and Reliquat (`restart --fresh` IS a clear; boot reaches it only through `pruneOrphanedWorkspaces`, an explicit delete of an orphan); pinned by `scope-stop-wiring.test.ts` (exact statements). Rig: `delete_stops_scope`, `delete_all_generations`, `other_member_untouched`, `live_keeper_untouched`, `app_restart_keeps_scopes`, `clear_then_fresh_start`, `unit_stop_takes_spared`, `no_scope_changes_nothing`, `scoped_extra_runs_first`, `successor_untouched`, `pidfile_absent_untouched`, `clear_wake_waits`; mutants `scripts/scope-stop-mutants.mjs` (`--unit-only` is cheap, `--rig` is HEAVY).

**Residual risks (measured, accepted — LEAD's call to harden):** (a) *systemd-oomd* monitors the user manager's `app.slice` (`oomctl`: 80 % pressure for 20 s, kill) and a member scope is a CANDIDATE under it (not individually monitored: `ManagedOOMMemoryPressure=auto`); when it fires it kills the descendant with the highest pgscan rate as a WHOLE cgroup — keeper, CLI, tools. Not provoked on purpose (it could pick another member's scope); the 10-day journal holds no oomd kill. Today the same trigger kills the entire `app-orchestra` scope with EVERY keeper, so per-member scopes shrink the blast radius. `ManagedOOMPreference=omit|avoid` IS accepted by `systemd-run --user [--scope] -p …` on systemd 257.13 and shows in `systemctl show` (measured twice; an earlier 'Unknown assignment' was an INSTRUMENT error — zsh does not word-split an unquoted '-p X=Y'). NOT applied: `omit` would exempt the whole fleet — the biggest memory users on the host — from oomd's last-resort kill, `avoid` only lowers their priority; RULED (D-Q6, ledger #329): no `ManagedOOMPreference` — an ACCEPTED GAP, to be revisited at the canary #324 (the cap's promise is: the kernel kills a tool, never the session). (b) tmpfs/`/dev/shm` data written inside the scope stays charged after its writer exits and is not reclaimable with swap 0: measured 125 MB charged with no process, then a 120 MB process OOM-killed in a 200 MB scope; `rm` frees it. (c) The keeper reads `memory.max` AND `memory.swap.max` back (`swapLimitApplied`): a kernel without swap accounting on a host WITH swap reports `not-applied`, never `active`. (d) **CLOSED for the measured chain by #332 (Q9, ledger #329 c/6078715647 + c/6079188380) — see the residual at the end of this item.** MECHANISM (measured): after a tool is OOM-killed its pages stay charged for a few ms (median 4.8 ms, p90 36, n=90) while its mm is already detached, so the task table lists neither it nor an adj-1000 candidate; in that window an adj-0 task of the keeper's own tree allocates at the limit — in practice the keeper REACTING to the kill (inotify on `memory.events` → look) — and the kernel opens a second episode whose only candidates are the keeper and the CLI (the session-ending episode: 9/9 readable dumps, invoker = a keeper-tree adj-0 task, 0 adj≥1000 rows, `usage == limit`, 103–218 MiB of anon unaccounted by any listed task, 0.8–80 ms after the previous kill). Real-keeper chain ×10: session lost 10/10 (after 2–18 tools); kill watch disabled → 0/10 lost; kernel-log lookup disabled → still 10/10; a bare node parent: silent 0/9, periodic tick 1/6 + 1/6, REACTION to each `memory.events` change 8/8 lost. Not vfork (libuv imports only `fork`). Adj-1000 sentinels absorb the extra episodes (S=12: 0/5, S=40: 0/5 lost) but are consumed — not the fix. FIX: the two-leaf scope above — the trigger sits in `k`, outside the cgroup that reaches its limit. The CLI must be in `k` too: a BUSY CLI (50 ms timer) inside the limited leaf lost the session 4/8 (5/6 in the flat scope with the watch off), keeper + CLI in `k` and only the tools in `w` 8/8 alive (+10/10 idle CLI, +6/6 CLI allocating at each result; control, one leaf, same day: 10/10 lost; ledger #329 c/6079188380). Consequence: the hard level caps everything the CLI spawns THROUGH ITS SHELL PREFIX — the Bash commands, and (measured on claude 2.1.291, `real-cli-prefix.mjs`, which now asserts the placement) the stdio MCP servers and command hooks too — but NOT the keeper nor the CLI process itself (only the scope backstop, hard + 1 GiB). Rig arms `session_survives_chain` (busy CLI), `backstop_scope_limit` (production-shaped scope + a chain). **Residual:** the backstop can still take the session if keeper + CLI alone outgrow its room — since #343 REPORTED by the app from the kernel log (row + coordinator message + log line, distinct from a tool kill; table row « Scope backstop kill »), no longer just an ordinary CLI exit (the keeper's kill watch still reads `w`, so the #322 «session ended» role path stays unreachable from a `w` look); `bus-status` / the Resources margin show how close `k` is to the room (`resources.md` § keeper-leaf margin); the acceptance used a STAND-IN CLI (a real `claude`, ≈330 MB, has not run through the chain); the placement of the tools is proved at runtime by a keeper-side probe of the wrapper (state `unprotected` when it fails). **#324 pins the chain as a BAR** (`pnpm run canary:memhog -- --exercise chain`, `scripts/pause-canary/memhog.mjs`; pause-trap.md §Canary 1b): a session lost to a back-to-back kill chain, or ANY scope-backstop kill (a `k`-leaf `oom_kill`, a scope `oom_kill` beyond the work leaf's, keeper or CLI dead — #343) is RED.

Gates (host-dependent — NOT in `pnpm run test`): `pnpm run test:memory-cap` (`scripts/e2e-memory-cap.mjs all`: REAL keeper bundle, REAL `systemd-run` scope ≤ 256 MiB, stand-in CLI because the real one is ~330 MB RSS; 16 arms (+12 for #327, see above) — `kill_at_hard`, `below_cap_untouched`, `human_no_scope`, `switch_off_no_scope`, `no_migration`, `kill_while_detached`, `reliquat_outlives_keeper`, `launcher_fails_plain`, `wrapper_missing_no_scope`, `launcher_hangs_plain`, `slow_keeper_keeps_cap`, `not_applied_reported`, and the #322 arms `notice_kill_reported` (one row + one `escalation` per kill, over a real keeper/scope/scratch bus), `notice_names_victim` (m2: a big command exits normally while a smaller one is killed unseen — the record names the victim by pid), `notice_soft_reported` (two crossings ⇒ two rows + two `status`, a page-cache control that must NOT warn, nothing killed or slowed), `notice_app_closed` (m1: the app dies, the kernel kills, the keeper is gone before any reattach, the bus is down at the first scan ⇒ every kill reported exactly once after it recovers; a live keeper's file is never pruned); prints `SURVIVORS arm=… procs=0 scopes=0` after each; `SUBJECT_REPO=<master>` is the must-FAIL run), the #343 arms `net_cli_killed_reported` / `net_keeper_killed_reported` (production-shaped scope ≤ 210 MB: hard 0.1 GB + a 96 MiB room set with `ORCHESTRA_MEMCAP_RESERVE_BYTES`, stand-in CLI `{inflate}` grows IN `k` until the SCOPE hits its limit; the second raises the KEEPER's oom_score_adj to 1000 so IT is the victim — nothing in the member is left to speak; oracle = the kernel journal read from outside; checks the row, ONE escalation, ONE log line, a restarted app telling nothing again), `net_tool_kill_stays_a_tool_kill` (control: the REAL journal holds a tool-leaf kill, the detector reports nothing — with a POSITIVE control that the app's own reader returns that very line), `net_tool_kill_at_scope_level` (a 90 MB tool in `w` overflows the scope once AFTER `k` was grown to ≈ 130 MB and the CLI went idle: the tool is the victim; the KEEPER's record is tagged `scopeLevel` with its own words, ONE row + ONE escalation, the session survives, and the app's backstop path over the same journal tells nothing; 8/8 under CPU load — an inflater that kept allocating took the session 3 times in 6), the restart checks of `net_cli_killed_reported` / `net_keeper_killed_reported` run twice (the closed unit is not even re-read; a REOPENED copy of the ledger is read, its read returns the kill line, and nothing is told because `reported` persisted — a first version passed vacuously because the journal reader was handed the needle string as its options object), `net_margin_reads_k` (the margin moves with +40 MB inflated in `k`); unit `scope-net.test.ts` (shared + main), `scope-net-wiring.test.ts`; mutants `scripts/scope-net-mutants.mjs` (`--unit-only` cheap, `--rig` heavy), `pnpm run test:memory-cap-browser` (heavy: real headless Chromium in a ≤300M member scope — `browser_contained`), `pnpm run test:memory-cap-real-cli` (the REAL claude CLI + a fake tool API in net+pid namespaces: the Bash tool runs at +1000 through the wrapper, exit status and output pass through), `pnpm run test:memory-cap-mutants` (in-place mutants, byte-exact restore + `cmp`). Unit: `memory-scope.test.ts` (shared + main), `memory-cap-switch.test.ts` (real scratch bus), `memory-watch.test.ts`, `keeper-memory-cap.test.ts` (built keeper), `memory-cap-binding.test.ts`.

## Handoff — bounded agent lifetime (#466, verified-fanout v2 ledger #471, lever 2)

A long context re-reads itself every turn (cache-read cost grows with turns). `orchestra agent handoff --summary-file <path>` ENDS the caller's context and opens the next one with the summary — same workspace, worktree, branch, commits, run.

| Piece | File | Role |
|---|---|---|
| Pure logic | `src/shared/handoff.ts` | `validateHandoffSummary` (four required sections, REFS must name a URL / `#n` / path / sha, size cap), `composeOpeningTurn` (the summary VERBATIM under a frame, names the saved file), `composeNudge`, `parseHandoffBound`, `resolveHandoffBound` (env > role, #478), `HandoffTurnCounter` (per workspace + SDK session id; nudge once per session), `decideHandoffRun` (`run` / `wait` behind a queue or a Pause / `expired` after 10 min), `HANDOFF_ERRORS` (the named refusals) |
| State machine | `src/main/handoff-controller.ts` | `createHandoffController(deps)` — every collaborator injected, so `handoff-controller.test.ts` drives it with fakes (each refusal has a must-FAIL arm; 21 clause mutants killed): `dispatch` (validate → refuse → save the summary under `<ORCHESTRA_HOME>/handoff/<ws>/<ts>.md` → SCHEDULE) and `onTurnEnd` (run a scheduled handoff, else count the turn and nudge once) |
| Production wiring | `src/main/handoff-host.ts` | deps: `sessionKeys().verify`, `getRun(getBus(), resolveWaveRunId(ws))` (open run required), `pauseRefusal`, `sdkRestart(id,{fresh:true,trigger:'cli'})`, `deliverNudge(id,text,'handoff',…)` (the Relance's delivery: Admission-held under low memory, resumes nothing — the session is vierge), `sdkDeliver` for the nudge. Registers the turn-end listener at load. Pinned by source in `handoff-wiring.test.ts` (not importable under `node --test`) |
| Turn-end seam | `src/main/handoff-seam.ts`, `agent-sdk.ts` result branch | `notifyTurnEnd({wsId, sessionId, queueLen})` right after `releaseTurnGate` — the seam breaks the `agent-sdk` ↔ host import cycle (same trick as `sdk-delivery.ts`); never throws into the consume loop |

**Flow.** (1) the agent runs `orchestra agent handoff …` mid-turn → `/handoff` validates and schedules, replies "end your turn now"; (2) its turn ends → `onTurnEnd`: if nothing is queued behind it and no Pause holds it, `sdkRestart({fresh:true})` — the `restart --fresh` path, so `sdkClear` + the coordinator-generation bump; no git, no keeper kill of its own, worktree/branch/commits untouched; (3) the opening turn = `composeOpeningTurn(summary)` goes through `deliverNudge`, so a start under low memory is HELD, not failed. A failed clear keeps the old context and reports to the coordinator. **Owed opening (follow-up m1):** `handoff-owed.ts` writes `<ORCHESTRA_HOME>/handoff/<ws>/owed.json` {opening, file, at} BEFORE the clear (a marker that cannot be written ends nothing) and removes it only once the opening was DELIVERED; a held start is kept while the marker exists (`stillOwed` reads it — peer mail that starts the vierge session first no longer makes Admission drop it), a failed one is retried (60 s × 5) and a 30 s-after-boot sweep (`resumeOwedOpenings`) re-delivers any marker left by an app quit. After the clear the host runs `clearBusRunStale` like `orchestra agent restart` (m2). **A dispatch while no turn is in flight (`sdkPauseActivity().turnRunning` false, e.g. from a background script) runs at once** — not at some unrelated later turn end (m4); a scheduled handoff that is DROPPED (10-min TTL, or its context ended another way — `/clear`) is TOLD to the agent (`composeDroppedNotice`), never silent. The pending (scheduled, not yet run) handoff itself lives in memory: an app restart drops it and the context is kept. The nudge and the opening frame warn that background runs started by the old context are stopped with it (the scope stop, #327).

**Bus frame (#496 — a verdict landing during a handoff is never lost).** Bench run 2 (PR 13364): the verdict ping landed 25 s after the handoff was accepted; the fresh context polled `orchestra bus check --run <run NAME from its summary>` — no such run, so an EMPTY batch (rc 0, count 0) — and the verdict sat in the real run for 23 min. Two fixes: (1) `deliverOpening` appends `composeBusFrame` (`shared/handoff.ts`) to the opening turn on EVERY delivery attempt (`withBusFrame` in `handoff-host.ts`; never stored in `owed.json`, so a held / retried / app-start re-delivery reads the bus NOW): the REAL run id (`resolveWaveRunId`) + one `orchestra bus check --run <r>` line per run with mail still un-acked for the agent (`busFrameFor`, `handoff-bus.ts` = `readPendingReaders`' `pendingRunIds` ∪ `gateRunIds`, the set a wake order names) + "wait with `check`, not by counting ledger comments"; (2) `orchestra bus check --run <id with no runs row>` is REFUSED (`unknownRunReadRefusalMessage`, bus-verbs.ts, same family as send's #155) and names the run a plain `check` reads. Mail itself was never at risk: the cursor moves only on `ack`, a lot taken by the ended context replays. Rig: `src/cli/handoff-verdict-interleave.test.ts` (real bus + BUILT CLI as the fresh context; verdict before the handoff / between acceptance and delivery / after the opening; acked ⇒ not re-announced). Unfixed arm (refusal + frame removed, CLI rebuilt): the poll returns `count 0, messages []` while seq 1 sits in the run — 3/5 arms red.

**Nudge.** The bound is PER ROLE (#478), resolved at every turn end by `resolveHandoffBound(env, roleBound)` (`shared/handoff.ts`): env `ORCHESTRA_HANDOFF_BOUND_TURNS` (host-wide; SET ⇒ wins for every workspace, `0` forces off, a non-integer / a value under `HANDOFF_MIN_BOUND_TURNS` is off + a boot warning, never the role's value) > the role's `handoffBoundTurns` (`<ORCHESTRA_HOME>/fleet-roles.json`, strict parse in `fleet-roles.ts`: integer ≥ 4, or `0` / `null` / `"default"` = off, unknown key refused) > the built-in `roleSpec()` default: `COORDINATOR_HANDOFF_BOUND_TURNS` = 30 for the coordinator (`ops-`), 0 for every other role and for a role-less name. The role is the workspace's SPAWN NAME (`ws.branch`, the role sentinel's source) read by `roleBoundOf` in `handoff-host.ts` (the override file is re-read per turn end — an edit applies at once; one that does not parse ⇒ built-in bounds + ONE warning); the controller's `deps.bound(wsId)` is per workspace. N=30: replaying rts-vf2-local-1's OPS transcript (214 turns, ~3.5 requests/turn, context +2.4k tok/turn) the weighted cache cost (write 1.25×, read 0.1×) is minimal at N=14 / 20 / 24 for a fresh base of 60 / 100 / 160k tok and flat to 40; 30 is within 1-4 points of the minimum with fewer handoffs (`docs/evidence/478-handoff-bound.txt`; the nudge text and the skill's coordinator line say what the summary holds: state-file path + ledger refs, open decisions, NEXT). At the first turn end at or past the bound the host queues ONE turn (`sdkDeliver`) telling the agent to hand off — once per SDK session (a handoff / `--fresh` changes the session id and re-arms it). **It never ends a context itself.** Skipped for a sandbox / a Pause'd run / a workspace with a handoff already scheduled. The count is in memory (an app restart restarts it: the nudge comes late, never early). Turns = ended turns of the session, the nudge's own and the opening turn included.

**Measured (rig `pnpm run test:handoff-cache`, ~6 min, `scripts/session-budget/handoff-cache*.mjs`).** The same N-turn conversation through the real `sdkSend` → keeper → real `claude` against the fake API (zero tokens), baseline (bound off) vs the production handoff driven by the nudge (the rig plays only the MODEL: when it receives the nudge it POSTs `/handoff` through the real `dispatchHandoffRequest` with a real bus run row + key registry). **SIMULATED:** the API's prompt cache (`fake-anthropic-api.mjs` `cacheModel`: idealised content-addressed prefix cache — a request reads the longest tools→system→messages prefix shared with ANY earlier main request, creates the rest; 4 chars ≈ 1 token; no TTL, no breakpoint quantisation; `usagePrev` = only the previous request reusable, the pessimistic variant) and the model's replies; weighted cost uses the public multipliers (write 1.25×, read 0.1×). A rig "turn" is ONE API request (the fake model answers text, no tool loop) — a real agent turn is many, so K is not calibrated to real turns. LEAD WITH THE WEIGHTED number: heavy profile (~4k tok/turn, N=24, K=6) cache_read −53% but weighted cost only −13.5%; the light profile (~0.75k tok/turn) is +29% WORSE (each fresh context re-creates ~8.5k base tokens at 1.25×). The previous-request-only vs any-earlier reuse variants agree on this fixture (the rig prints the check; no sensitivity is claimed). Numbers + the must-FAIL arms: `docs/evidence/466-handoff-cache.txt` and [session-budget.md](session-budget.md). Mutants `handoff-noop-clear` (clear never happens → no drop, context not fresh) and `handoff-no-nudge` (agent never told → equals baseline) in `scripts/session-budget/mutants.mjs`.

## Kill/quit semantics

| Scenario | Outcome |
|---|---|
| App quit / crash | no-op `kill()` + socket drop = detach; turn keeps running |
| Explicit stop (interrupt/clear/rewind/archive/delete/hibernate/migrate/branch-switch) | graceful close → keeper escalation; `killKeeper` covers the no-session case → CLI + keeper die |
| Keeper crash | facade emits synthetic exit (−1) → consume() ledger close; resume-by-id recovers |
| CLI crash | attached: `exit` frame → existing error path; detached: keeper cleans up, relaunch resumes |
| Turn ends detached | linger → graceful exit; relaunch = plain resume + backfill |
| Workspace deleted (app running) | `teardownWorkspace`/`pruneOrphanedWorkspaces` → `stopStructuredSession` (#201): session stopped + `killKeeper` awaited, files swept |
| Workspace deleted while closed / duplicate keepers | startup `reapKeepersNow` + the 60 s monitor sweep (#203; +linger bounds it anyway) |
| `orchestra agent restart` (issue #111, structured branch) | `sdkRestart(wsId,{fresh,trigger?})` in `agent-sdk.ts` — default = `sdkStop`→`killKeeper`→`ensureSession` (same teardown+respawn recipe as `sdkMcpRefresh`, resumes `sdkSessionId` → same transcript); `--fresh` = `sdkClear` (vierge). Composes existing exports only, no change to `sdkStop`/`consume` (issue #124 boundary). The CLI/socket wiring lives in `main/restart-workspace.ts` / `shared/restart-mode.ts` (no PTY mode since #232) — see `hooks-cli-socket.md`. **#228: a stopped legacy terminal-only workspace (`hasInput`, no `sdkSessionId`) is NOT routed to `sdkRestart` directly (it would resume nothing) — the classifier's `wake` mode calls `sdkWakeRestart`, which runs `adoptTerminalTranscript` (shared with `sdkWake`) first, then `sdkRestart`.** **#148: before tearing down, `sdkRestart` sets `session.restartRequested` (the intent marker) and records a `Workspace.sdkRestarts` entry, so the exit(-1) the teardown makes the keeper synthesize is rendered as a NEUTRAL restart row (not the red error box) both live and on backfill — see `structured-agent-view.md`.** **#179: the mid-turn refusal is now `decideRestartGuard` (`shared/resume-guard.ts`), not a bare `turnGate!==null` throw — a session that has never emitted a stream message (`firstMessageSeen===false`, a boot-wedged opening turn) is INTERRUPTIBLE: `sdkRestart` tears it down and redelivers the opening prompt via `recoverPendingPrompts` (the #174 seam, exactly once), converging instead of refusing forever (the field ~27s loop). A genuinely working session — `turnGate` held AND `firstMessageSeen===true` — is still politely refused.** |

### #178 — never-started restart starts FRESH (no phantom resume)

A `sdkSessionId` can outlive its transcript — MINTED by an earlier partial or by
`sdkWake` adoption, never by a boot-wedged session (which emits no `system/init`,
so consume() never reaches `persistSessionId`, agent-sdk.ts:~1185). Resuming such
a **phantom id** dead-ends the consume loop on `No conversation found with session
ID: <id>` (the field incident, ws 0c092cd5, once the wedged session died). The
reactive heal (`isBadResumeError`) only clears the id AFTER the failure. The
PROACTIVE fix (`shared/resume-guard.ts`) validates the resume target at every
seam BEFORE the launch:

- **(a) structured resume** — `ensureSessionInner` computes `resolveResumeId(ws.sdkSessionId, id => remote ? true : transcriptExistsFor(ws, id))` (the ONLY `query({resume})`); a phantom LOCAL id (no `.jsonl` on disk) or the `''` cleared marker → `undefined` → FRESH. The orchestrator-brief fresh gate keys on the resolved id too. **REMOTE/SANDBOX (reviewer-restart F1) — DORMANT while sandbox agents are PAUSED (#226, see [sandbox-transport.md](sandbox-transport.md): `ensureSessionInner` refuses before this line, so `remote` is always false; restored with #220):** the transcript probe is a LOCAL-disk check — a sandbox session's transcript lives in the container, so probing local disk would always say "phantom" and silently discard the remote conversation. The probe returns `true` for `remote` (`ws.host?.kind === 'sandbox'`), so a real remote id resumes (trust it) while undefined/`''` still start fresh. The phantom dead-end this seam defends is LOCAL-only.
- **(b) terminal `--continue`** — DELETED with the agent-PTY launcher (#233; the raw-PTY wake fallback went at #227): no code launches `claude --continue` any more, so the phantom-terminal dead-end it guarded cannot arise. Seams (a), (c), (d) below remain.
- **(c) routing classifier** (`shared/restart-mode.ts`) — a phantom id stays `structured` DELIBERATELY: it decides the SURFACE, and the structured path (seam a) owns the fresh-start heal. Do NOT reroute a phantom here.
- **(d) `sdkWake` adoption** — already gates on `fs.existsSync(<id>.jsonl)`; it never mints a phantom. The reused precedent for (a). Since #228 the body lives in `adoptTerminalTranscript` (agent-sdk.ts), shared by `sdkWake`, the legacy restart (`sdkWakeRestart`) and — #230, review O1/F1 — `ensureSessionInner` itself (after the sandbox refusal, before `resolveResumeId`), so whichever Agent-view action starts a legacy workspace's session first — composer send, `!cmd`, the MCP popover, `/status`, remote control — resumes the terminal transcript. **An id the CLI refuses** — adopted or SDK-born — is cleared by `consume`'s existing bad-resume branch (`isBadResumeError`) through `refusedResumeClearValue` (`shared/opening-task.ts`) — to the `''` marker, NEVER undefined (a `hasInput` ws with no id re-adopts the SAME refused transcript at the next first action; the one exception is a kept child still OWING its brief — no `hasInput`, so nothing to re-adopt — which keeps `undefined` so Restart re-delivers the brief; #232 closed the SDK-born case, review #230 r3 F1 — `adoptedResume`, stamped in `ensureSessionInner` from `adoptedTranscripts`, now only feeds the warn line) — so the next start is fresh (#230/#232). `sdkSend`'s start-failure catch clears a bad id to `''` too (same class; reachable only when `ensureSession` itself throws a bad-resume message — a CLI refusal surfaces in `consume`, never there). Rig arm `refused_id_not_readopted` (baseline: undefined → `--resume=<same id>` again). The refusal shape is MEASURED (CLI 2.1.291 + SDK 0.3.241, streaming input, missing or corrupt transcript; fixture `scripts/fixtures/real-cli-refused-resume-2.1.291.jsonl`): one `result/error_during_execution` message (it sets `firstMessageSeen`), then the SDK throws "Claude Code returned an error result: No conversation found …", which `isBadResumeError` matches. A death BEFORE any message (kill / OOM / crash) is NOT a refusal and clears nothing — an earlier "clear on any pre-init death" rule was designed against a stderr-only stub that the real CLI never produces, and would drop a good id (pre-review finding 1). The adoption log line is `<ws> adopting terminal transcript <id> as resume id` (neutral: it fires for every entry point).

The discriminator is transcript-exists (not the live `firstMessageSeen`, which is
unavailable at ensureSession time). Redelivery of the opening prompt on a
fresh-start always routes through `recoverPendingPrompts` (the #174 seam) — never
a parallel path. `recoverPendingPrompts` is a thin COALESCING wrapper over
`recoverPendingPromptsInner` (reviewer-restart F3): the watchdog's
`recycleSession` and the never-started restart can race the same recovery, so an
in-flight `Map<wsId, Promise>` dedups them (same idiom as `ensuring`) — no double
opening-prompt delivery. Guards: `shared/resume-guard.test.ts` (decision, both
arms + the remote composition) + `main/resume-guard-binding.test.ts` (each seam is
wired, incl. the remote-aware probe and the coalescing wrapper).

Not covered while detached (by design): queued sends/`pendingLocalContext`
die with the app; permission prompts park in the CLI and redeliver on attach;
background-task cards / cost readouts rebuild or reset on reattach.

## Keeper test hygiene (D2, wave H)

`keeper.test.ts` and `keeper-memory-cap.test.ts` start REAL keepers + fake CLIs. A runner killed before its `after` hook (timeout, Pause dure, ^C) used to leave the two SIGTERM-ignoring D1 CLIs forever (ppid 1). Now: the fixture CLI exits when its keeper is gone, `keeper.test.ts` keepers end themselves within ~1 min (`BOUNDED_KEEPER_ENV`; `keeper-memory-cap.test.ts` only caps its fake CLI at 120 s), and teardown goes through `src/keeper/test-teardown.ts` (`reap`: process group of each recorded keeper, then anything carrying a scratch dir — every signal only after the start time is re-read). Rig: `node scripts/keeper-test-leak-rig.mjs` (kills the runner mid-file; heavy: real keepers). Mutants: `scripts/keeper-test-leak-mutants.mjs` (`--check` is a dry run).
