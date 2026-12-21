# Activity status, events spool, PTY & terminals

How Orchestra knows an agent's status (the sidebar dot) and how terminal I/O
flows. Files: `src/main/activity.ts`, `events-spool.ts` (+ `.test.ts`),
`pty.ts`, `logger.ts`; renderer `RunTerminal.tsx`, `NvimView.tsx`, `AccountLoginModal.tsx`,
`term-write-queue.ts` (+ `.test.ts`), `term-theme.ts` (the agent terminal, `Terminal.tsx`, was
unmounted by #230 and **deleted in #231**).
**Terminals** (ADR 0007): the only PTYs left are the Run script (`<ws>:run`), nvim
(`<ws>:nvim`) and account login (`account-login:<id>`); the agent (`<ws>` id, kind `agent`) is
the Agent view's SDK session and never a PTY — the removal rig below asserts exactly that.

## Activity is event-sourced, not polled
Claude Code lifecycle hooks append events to a durable JSONL spool; the spool
reader drains them and feeds `activity.ts`, which sets status. No terminal
scraping, no polling.

### Status model — activity.ts (~523 lines)
`WorkspaceStatus = 'idle'|'running'|'waiting'|'error'|'stopped'` (`types.ts:1`).
Event → status (`applyAgentEvent` `:471`):
- `submit` → `running` + `THINKING_TOOL_LABEL`; `pretool` → `running` + tool
  label; `posttool` → `running`, label back to `THINKING_TOOL_LABEL`, emit live
  context tokens. `posttool` is written by BOTH PostToolUse and
  PostToolUseFailure (a failed call fires only the latter); `toolbatch`
  (PostToolBatch, comma-joined ids) only removes those calls from the in-flight
  tracker — the one end a DENIED call gets (#199 residual, see bus.md Liveness v2).

  **`submit` and `pretool` also stamp `Workspace.lastTurnStartAt` (issue #88)**,
  by passing `turnStart: true` as `setStatus`'s 4th argument — the same
  piggyback trick `stopReason` uses, so the stamp rides the store write and the
  broadcast that already happen on the transition. This is the one chokepoint
  BOTH agent paths cross with the meaning "this workspace picked up work", and
  it is deliberately NOT `noteActivity`: that stamps on every event including
  unhandled ones (by design — an unrecognized hook still proves the agent is
  alive), so it measures ALIVENESS, whereas #88 needs CONSUMPTION. The field is
  monotonic — assigned only on a turn start, never cleared — because clearing it
  makes the stall age fall back to `createdAt`, which on an old workspace reads
  as a stall of days. The write is guarded by `setStatus`'s no-op check, which
  is correct: repeated `pretool`s inside one turn are not new turn starts.
  Guarded by `src/main/turn-start-stamp.test.ts` (a SOURCE check, because
  `activity.ts` cannot be imported under `node --test` — `./platform` is an
  extensionless directory import only Vite resolves; measured 2026-08-25).

  **The thinking label is the between-tools latency fix.** Measured on a live
  session: `pretool`→`posttool` pairs are 40–130 ms apart, but consecutive PAIRS
  are 2.5–6.5 s apart — the model generating, with no lifecycle event in the
  window. Status was correctly `running` throughout; what went blank was the
  label, so the row read as frozen. `submit`/`posttool` now label the gap
  instead of clearing it (`THINKING_TOOL_LABEL`, `shared/types.ts`), and
  `statusGlyphTitle` renders it as "Agent is thinking…" rather than the
  parenthesised tool form. Deliberately a LABEL, not a sixth `WorkspaceStatus`:
  `status === 'running'` is compared by equality in `shared/attention.ts` and
  the sidebar's hidden-urgency rollups, so a new state would silently drop
  thinking agents out of "working". The tooltip logic lives in
  `renderer/status-glyph-title.ts` (a plain `.ts` so node:test can import it;
  the `.tsx` component re-exports it) and is unit-tested + mutation-tested.
- `stop`/`stopfail` → **`idle` + `autoUnread`** via `fireFinished` (chime +
  "finished" toast if window unfocused; recomputes merge state; persists context
  tokens).
  **Root-only turn-end notifications (2026-10-31):** a spawned child (live, non-archived parent —
  `hasLiveParent`, `shared/notify-scope.ts`) gets NO `autoUnread`, NO toast (`fireFinished` `activity.ts:318`,
  `reconcileExited` `:705`) and NO chime (`App.tsx:350` `onAgentFinished`); it is also left out of the inbox's
  needs-you (`shared/attention.ts`). A child's QUESTION (`fireNeedsInput`) still notifies everywhere. Pinned by
  `main/notify-scope-wiring.test.ts`; driven for real (spool events) by `scripts/e2e-sidebar-orca-drive.sh`.
  `fireFinished(id, reason?)` (`AgentStopReason`) words the toast — an errored /
  turn-limited / interrupted turn still lands `idle` + `autoUnread` (the human is still
  needed — see the three attention states below) but must not announce itself
  as "ready for review". `applyAgentEvent` has NO `stopReason` parameter (#378: its only
  producer, the SDK-side status drive, was deleted by #233 and Claude Code's Stop hook has no
  reason field): the reason is derived from the event name — `stopfail` ⇒ `error`, else none.
  Its signature is `(id, event, tool, transcript?, crons?, toolUseId?)`. Status stays a 5-state machine — the reason is metadata
  beside it, matching how the Messages API (`message_delta.stop_reason`) and
  Managed Agents (typed `stop_reason` on `session.status_idle`) both model
  turn-end.
- `notify` → `waiting` via `fireNeedsInput` `:109` ("needs input" toast).

**The stop reason is PERSISTED, not just toasted (issue #69).** Until v0.5.260
the reason was computed and thrown away after wording one OS toast — and that
toast is suppressed whenever the window is focused, so the user sitting in
front of the app never saw it. Since `fireFinished` sets `idle` for EVERY
terminal reason, a session that had exhausted its turn budget was
pixel-identical in the sidebar to one that finished cleanly.

### Queue-stall detection (issue #88)

"N deliveries are parked here and no turn has started in N minutes" — the
CAUSE-AGNOSTIC symptom, surfaced as an amber sidebar pill. Mechanizes the
lead-heartbeat convention after two same-day incidents where a fleet froze
silently and the human was the detector.

- **Policy** — `src/shared/queue-stall.ts`, pure and total like
  `usage-resume.ts`: `decideQueueStall(input)` / `workspaceQueueStall(ws, now)`
  → verdict or `null`. `QUEUE_STALL_THRESHOLD_MS` = 15 min (reasoned, not
  measured — the doc comment says so; safety rests on the `running` guard, not
  the number). Unit + mutation tested (`src/shared/queue-stall.test.ts`).
- **It is the COMPLEMENT of #69, not an overlay.** It stands down whenever
  `isActionableStopReason(lastStopReason)` — `max_turns` / `error` /
  `usage_limit` already carry a glyph naming the cause, and `usage_limit` is
  additionally being auto-resumed by #74 with a deliberately CALM glyph that a
  second alarm would undo. Routed through the shared predicate so a new
  actionable reason suppresses this badge automatically.
- **Inputs.** `queuedPrompts.length` + `parkedInboxCount` (one number on the
  badge, split in the tooltip); `lastTurnStartAt` (falling back to `createdAt`
  for a workspace that never ran); `status`; `hibernatedAt`; `archived`.
- **`Workspace.parkedInboxCount` is maintained by MAIN** — `inbox-tray.ts`'s
  `syncParkedCount`, called from `broadcastInbox`, plus `reconcileParkedCounts()`
  at startup (`src/main/index.ts`) because the shell hook drains inbox files
  while the app is closed. It exists because the renderer's `store.parkedInbox`
  cache is hydrated PER-PANE (`StructuredView`'s mount effect), so a workspace
  nobody has opened has no entry — which is exactly the fleet-freeze case, since
  nobody looking at the frozen agent is why it stays frozen.
- **The composer tray RE-DERIVES `store.parkedInbox` from the FILE, never from a
  cached parse (issue #91).** The `inbox:update` retract (main's directory
  watcher → `count:0` → store clears) is the fast path, but the directory watch is
  best-effort (since #330 it also RE-ARMS itself after EMFILE/death — `watchers.md`) and drops events; a missed drain used to leave the chip reading
  "N held" with LIVE Release ▶ / Refuse ✕ buttons for a message the hook already
  delivered. So `Composer` in `StructuredView.tsx` calls `refreshInbox`
  (`window.orchestra.listInbox` → **authoritatively REPLACES** the cache,
  including clearing it to empty — the old mount read only ever SET a non-empty
  list, so it could never retract) at the moments a drain most likely just
  happened: mount/workspace-change, this pane gaining focus (`isActive`), and
  every turn-start edge (`session.running` false→true — the `UserPromptSubmit`
  hook `cat`s+`rm`s the file exactly as the turn begins). The retract is thus
  independent of the watcher firing. **STALENESS TOKEN (the turn-start edge
  RACES the hook):** status flips `running` the instant the prompt is QUEUED
  (`agent-sdk.ts` — before the first SDK event), which is strictly *before* the
  hook `rm`s the file, so `refreshInbox`'s async `listInbox` can read the block
  while it is still on disk; if the watcher then retracts (`inbox:update
  count:0`) before that read resolves, writing the stale read back would
  resurrect the exact #91 chip. So `refreshInbox` snapshots a per-workspace
  drain-generation (`store.parkedInboxGen`, bumped on EVERY `inbox:update`) before
  the read and DISCARDS its write when the gen advanced meanwhile — the watcher's
  value is strictly fresher. The write decision is the pure `resolveInboxReDerive`
  (`shared/inbox-blocks.ts`), shared with the test so both drive the same logic; a
  rejected read is `.catch`-logged, never left to wedge the tray. Clicking
  Release ▶ on a phantom row (file already gone) is a clean no-op:
  `releaseInboxBlock` re-reads the file, matches by content, and returns
  `{ ok:false, reason:'gone' }` BEFORE reaching `sdkDeliverConfirmed`, so a stale
  renderer body can never re-deliver. Covered by source-binding guards in
  `inbox-tray-rmw.test.ts` (each fails on its mutant), a behavioural
  drain-vs-read interleave test in `inbox-blocks.test.ts` (#91 F1, fails on the
  no-gen-check mutant), and the headless-sway real-app drive (both arms,
  DOM+screenshot).
- **Render** — `src/renderer/components/QueueStallBadge.tsx`, dropped into BOTH
  Sidebar render paths (spawn-tree rows and repo-section rows) so they cannot
  drift. A numeric PILL styled on `ws-hidden-count` (`.ws-stall-badge` in
  styles.css), not a new `WorkspaceStatusGlyph` shape: the glyph slot is the
  STATUS axis and #69 owns it for stop reasons, while a stall is orthogonal
  (like `loopingSince`/`autoUnread`) and has a count to show. A shared 30s
  clock re-derives the verdict, because the threshold is crossed by the passage
  of time alone — no store event fires at that moment, so an event-only badge
  would appear just when you were already looking.
- **Clears three ways**, all derived (nothing persisted, so it cannot go stale):
  a turn starts (`lastTurnStartAt` moves), the queue/inbox drains
  (`parkedCount === 0`), or the workspace goes `running`.
- **The age is floored at `observableSince`** (app/renderer start —
  `OBSERVABLE_SINCE` in `QueueStallBadge.tsx`), NEVER measured from the raw
  stamp. `lastTurnStartAt` persists across a restart while the `running` status
  it pairs with does not (`store.load()` floors it), so without the floor a
  healthy agent's age included the whole app downtime, and
  `reconcileParkedCounts()` — added precisely so downtime mail is counted —
  supplied the non-zero parked count. Two individually-correct halves composed
  into a guaranteed false alarm: MEASURED 2026-08-25, 3–5 real workspaces on
  this machine (the wave's own coordinator and build-verifier among them) were
  holding parked mail while healthy and idle, and all of them badged
  "stalled 14h" on a cold boot of the unfixed build. Reproduced in the running
  app and fixed (review-88 R1). **Consequence for any rig: a stall can no
  longer be SEEDED** — the app must actually observe the silence, so a
  true-positive arm has to wait the threshold out in real time.
- **Concurrent-append framing (issue #93) — FIXED at the write boundary.**
  `parkedInboxCount` is `parseInboxBlocks(file).length`, and `O_APPEND` atomicity
  holds per WRITE CHUNK rather than per `appendFile` call, so two concurrent
  appends of a block over ~448KB spliced one block inside another and the parser
  over-counted (measured red: 17-19 blocks for 10 messages, btrfs). Was LATENT —
  `dispatchMessageRequest` truncates to `MESSAGE_MAX_CHARS = 8000` before
  building the body and all `queueInbox` call sites pass that body (largest block
  ~8276 bytes, 55x below the boundary) — but would have become live the moment
  the cap rose toward 448KB or a non-truncating caller appeared. **Fix:**
  `queueInbox` (`workspaces.ts:3399`) now appends through
  `appendInboxBlock(filePath, block)` (`src/shared/inbox-blocks.ts`), an
  in-process async mutex keyed by the resolved path (all inbox writers are in the
  main process; the shell hook only `cat`s+`rm`s, the tray writes synchronously),
  so one `appendFile` completes before the next on that path begins. Same defect
  class and remedy as the events-spool tear (#28/#37): one writer at a time.
  Gated by `#93` arms in `src/shared/inbox-blocks.test.ts` (green arm reads
  exactly N under 10×512KB concurrency; a bare-`appendFile` control over-counts
  to prove the rig discriminates; a source-pin keeps `queueInbox` off bare
  `appendFile`). The 1 MiB cap at `hooks-server.ts:166` bounds the HTTP REQUEST,
  not the block. **Substrate matters:** the splice needs a real filesystem — the
  test SKIPS LOUDLY off btrfs (an `/tmp`/tmpfs rig passes the mutant vacuously).
  Measured 2026-08-25 (latent) / fixed 2026-09-18 on btrfs (the fs under
  `~/.orchestra`).
- **The clock measures CONSUMPTION, never ARRIVAL.** The tempting
  simplification — age from the newest `queuedAt` / parked block, the data
  closest to hand — is wrong in the direction that hides the bug: an arrival
  clock RESETS on every new ping, so the more peers notice an agent is stuck,
  the younger its stall looks. MEASURED on a real incident (2026-08-25, the
  #88 implementer's own workspace wedged; observables captured by the wave
  coordinator before re-kicking): the same stall read **41.4 min** on a
  first-arrival clock and **6.0 min** on a last-arrival clock — opposite
  verdicts at N=15, and the arrival clock is the silent one. Guarded
  structurally by `queue-stall.test.ts`'s "QueueStallInput carries no arrival
  timestamp", which reads the interface out of the source: two earlier versions
  of that guard were VACUOUS (one asserted the policy uses the number it is
  handed; one asserted `Object.keys()` of the test's own fixture literal) and
  both survived the mutant.
- **`setStatus`'s no-op guard treats a turn start as a third signal**
  (`turnStartChanged`), beside `reasonChanged`. The guard returns before
  `updated` is built, and `restoreRunningFromKeeper` / `resumeRunning` both
  enter `running` WITHOUT the flag — after either, every `submit`/`pretool` of
  that turn was a no-op and a healthy completed turn never moved the stall
  clock (review-88 R2). Scoped by `TURN_STAMP_REFRESH_MS` (2 min) so the hot
  path — `pretool` re-asserting `running` per tool call — still no-ops instead
  of writing the store and re-rendering every sidebar row.

- `markStoppedOnMaxTurns(id)` (`src/main/activity.ts`) records that a turn died
  on the SDK turn limit (`setStatus(id,'idle','max_turns')` — a stopped session
  is idle; the REASON is the orthogonal axis). Called from `emitFrom`
  (agent-sdk.ts) directly: the SDK's own spool hooks carry no reason field, and MEASURED, 8
  consecutive exhaustions wrote no reason anywhere — which is #69's whole bug.
  An E2E may NOT seed `lastStopReason`; a seeded value proves only that the
  renderer renders a field.
- `markStoppedOnUsageLimit(id, resetsAtMs)` (`src/main/activity.ts`) is the #74
  sibling for a turn killed by the account's USAGE LIMIT — the one reason that
  resolves by itself, and the only one the app auto-resumes from (see
  [accounts-usage.md](accounts-usage.md)). Called directly from `emitFrom` for the same
  reason. It also writes `Workspace.usageLimitResetsAt` (epoch MS —
  the notice reports SECONDS; `resetsAtMsFromNotice` is the one conversion
  point). `clearStopReason(id)` is its counterpart, clearing ONLY a
  `usage_limit` marker once the resume driver has acted — without it every
  20s tick would re-decide to nudge.
- `setStatus` (`src/main/activity.ts`) takes a third arg, `stopReason`:
  `'max_turns' | 'error' | 'usage_limit'` records, `null` CLEARS, `undefined`
  leaves alone. It
  writes `Workspace.lastStopReason` / `lastStopReasonAt` on the SAME store write
  and broadcast as the status, so the dot and its explanation stay atomic. The
  marker is compared BEFORE the `ws.status === status` no-op short-circuit — a
  second budget death on an already-`idle` workspace is a real change to WHY it
  is idle, and would otherwise be swallowed.
- `fireFinished` passes the reason through; `submit`/`pretool` pass `null`, so
  the marker clears the moment the agent takes another turn.
- Broadcast with an EXPLICIT `undefined` on clear: `workspace:update` is a MERGE
  in the renderer and deleting a key cannot unset it (same trap as
  `loopingSince`).
- Rendered by `WorkspaceStatusGlyph` (`stopReason` prop) ABOVE the autoUnread
  bell — "stopped and consuming nothing" outranks "finished, unseen" — as a
  distinct SHAPE (octagon-alert for `max_turns`, circle-x for `error`,
  circle-pause for `usage_limit`), so the state survives greyscale and
  colour-blindness. The pause is deliberately MUTED rather than red: nothing is
  wrong and nobody is needed, since the app resumes it itself. Tooltip clauses
  live in `src/renderer/status-glyph-title.ts`.
- The allowlist deciding which reasons get a marker is the SHARED predicate
  `isActionableStopReason` (`src/shared/usage-resume.ts`), not a per-site
  literal. It is routed through **seven** sites — the five that pass the prop
  (`src/renderer/components/Sidebar.tsx` ×2,
  `src/renderer/components/InboxBell.tsx`,
  `src/renderer/components/JumpPalette.tsx`,
  `src/renderer/components/ResourcesView.tsx`) plus the two that CONSUME it: the
  `stopReason` prop type in `src/renderer/components/WorkspaceStatusGlyph.tsx`
  and the tooltip in `src/renderer/status-glyph-title.ts`. #74 originally
  mapped only the first five; routing those alone pushes an unmodelled reason
  into a narrower prop type (a tsc error) and drops the tooltip silently to the
  "Agent is idle" phrase.
- **Loop marker** — `Workspace.loopingSince` (persisted, orthogonal to `status`
  like `autoUnread`; full set/clear rules in its types.ts doc). `markLooping`
  (activity.ts, mirrors `markAutoUnread` incl. the explicit-`undefined`
  broadcast) is SET from the `pretool` case when `tool === 'ScheduleWakeup'`
  (the /loop skill re-arming — the one chokepoint both agent paths cross with
  the tool name), and CLEARED on `ScheduleWakeup({stop:true})` (SDK path only —
  agent-sdk.ts `emitFrom`, the spool hook line carries no tool input), on
  session `clear` (not `compact`), and in `reconcileExited` (process death
  kills the loop; checked BEFORE the `running` guard, since a looping agent is
  usually `idle` between wakeups).
  **The authoritative signal is level-triggered**: Claude Code's Stop /
  StopFailure payload carries `session_crons` — the CLI scheduler's own
  registry of pending ScheduleWakeup/CronCreate//loop wakeups (`[]` =
  definitively none). The spool hook (workspaces.ts `ORCHESTRA_HOOK_SCRIPT`)
  reduces it to a `crons` field on the spool line (`none`/`some`/`""`), and
  `applyAgentEvent`'s stop/stopfail case assigns the flag from it (before
  `fireFinished`, so toast suppression reads the fresh flag; `""`/absent = no
  opinion — old hook script or CLI). This is what makes the badge SELF-HEALING:
  a dynamic /loop that dies by simply not re-arming clears on that very
  turn-end, where the edge rules can't see "no call happened". `shouldHibernate` refuses a looping
  workspace — the sweeper would silently kill the loop (wakeups live inside the
  session process, and loop delays reach 60 min > the 5-min idle threshold).
  UI: a small cycle-arrows CORNER BADGE (`.ws-glyph-loop`, slow 4s spin,
  `currentColor` so it follows each state's hue) overlaid on every glyph shape
  by `WorkspaceStatusGlyph` (`looping` prop, passed by all five surfaces) —
  suppressed while hibernated; `statusGlyphTitle` appends "— looping".
  A looping row's turn-end still arms the BELL but skips the chime
  (App.tsx `onAgentFinished`) and the OS toast (`fireFinished`) — a 15-min
  loop would otherwise announce itself 4×/hour; a loop parked on a question
  (`fireNeedsInput`) still notifies.
  **Live detection is NOT sufficient**: Claude Code's daemon (CLI ≥2.1.233,
  `claude daemon run`) re-invokes /loop sessions at wakeup time OUTSIDE
  Orchestra — no `ORCHESTRA_WS_ID` (spool hook exits silently) and no attached
  SDK stream, so daemon-hosted iterations are invisible to both paths. The
  transcript is the ground truth that survives: `src/shared/loop-scan.ts`
  (pure `scanTranscriptTailForLoop`, 4-state verdict — looping / stopped /
  stale (armed but due+30min-slack passed = host dead) / unknown (bounded tail,
  clears NOTHING)) + `src/main/loop-scan.ts` (`startLoopScan` in index.ts:
  startup pass + 5-min sweep, stat-gated on transcript mtime; resolves the
  file via the pinned account's config dir + `mangleProjectDir` +
  `sdkSessionId`, falling back to newest `.jsonl`). The tail window is NOT
  fixed: `src/shared/tail-read.ts` (`readTailUntil`, node-testable) reads
  256 KiB chunks backwards until `"ScheduleWakeup"` is in the window (8 MiB
  cap) — a fixed window went permanently `unknown` once a chatty session
  pushed the deciding entry out of it, so a dead loop's badge could never
  clear. Backfills loops predating
  the flag and daemon ticks, clears self-stopped/dead loops. E2E gate:
  `scripts/verify-loop-badge-restore.mjs` (badge states incl. live spool
  detection, restart restore + its lingering-keeper negative control, and both
  transcript-backfill directions).
- **Keeper restart restore** — `restoreRunningFromKeeper` (activity.ts, beside
  `resumeRunning`): store.load() unconditionally floors persisted `running` →
  `idle` (its "no process survives a restart" comment predates the keeper), so
  a DETACHED keeper mid-turn showed a quiet row after relaunch until the user
  opened it (lazy attach is the only other path that re-asserts `running`).
  `reconcileKeepersAtStartup` (index.ts, the renamed orphan-keeper reap) probes
  each live keeper read-only (`probeKeeper` — never claims/attaches) and lifts
  `idle` → `running` only when `turnInFlight` (a lingering post-turn keeper
  stays idle), clearing a load-migrated bell and labeling the gap
  `THINKING_TOOL_LABEL`. The restored `running` resolves normally via the
  surviving spool's turn-end line (the startup wipe keeps live keepers' spool +
  cursor).

#### The three attention states (Orca parity)

"What the agent is doing" and "have I seen it" are TWO axes, because the second
is a property of the USER'S ATTENTION and must survive independently:

| State | Representation | Glyph |
|---|---|---|
| needs my input | `status: 'waiting'` | amber question mark |
| finished, not opened | `status: 'idle'` + `autoUnread` | amber filled bell |
| done, seen | `status: 'idle'` | green dot |

Glyphs match Orca's `StatusIndicator`/`WorktreeCardStatusSlot` one-for-one in
BOTH shape and colour:

| glyph | shape | token | = Tailwind |
|---|---|---|---|
| working | 2px ring, transparent top | `--glyph-working` | `yellow-500` |
| waiting | Lucide `MessageCircleQuestion` | `--glyph-attention` | `amber-500` |
| autoUnread | Orca's `FilledBellIcon` path | `--glyph-attention` | `amber-500` |
| idle | 8px dot (NOT a check) | `--glyph-done` | `emerald-500` |
| stopped/hibernated | 8px dot @ 40% | `--glyph-inactive` | `neutral-500` |

The four `--glyph-*` tokens are verbatim Tailwind v4.2.4 OKLCH defaults (the
version Orca pins), copied from its `theme.css`, not converted — verified
numerically against that file at build time. OKLCH is used as-is: confirmed
`CSS.supports` in this project's own Electron (Chromium 150).
- They are SEPARATE from `--green`/`--yellow`/`--red`, which have ~26 other
  consumers (diff gutters, chips, CI pills); repainting those to Orca's palette
  would restyle half the app rather than the status glyphs.
- The amber/yellow split is Orca's own — working ring `yellow-500` vs
  attention icons `amber-500` — so "busy" and "needs you" never read alike.
- `error` (red `circle-x`) has no Orca counterpart and keeps `--red`.
- `.ws-glyph-idle:not(.hibernated)` is load-bearing: a hibernated row reuses
  the idle glyph and must stay grey, not green.

`Workspace.autoUnread` (`types.ts`) is set by `fireFinished` when
`!(platform.isFocused() && getActiveWorkspaceId() === id)` — i.e. the turn ended
while the user was not looking at that workspace. Mirrors Orca's
`WorktreeMeta.isUnread` (set on completion when `!isVisibleForegroundPaneKey`,
cleared on interact — the "show until interact" model).
- Folding it into `status` is what made `waiting` ambiguous before: it meant
  BOTH "blocked on you" and "finished, unseen". `waiting` now means ONLY the
  first.
- The active-workspace pointer lives in `hibernation-activity.ts` (the
  dependency-free leaf) because `activity.ts` cannot import `hibernation.ts`
  without closing the activity → hibernation → pty → activity cycle. ONE
  variable, not a copy per consumer — two copies of "what is the user looking
  at" would drift invisibly.
- Cleared by `markSeen` (`api-handlers.ts`), which now also fires for an
  `autoUnread` row that is merely `idle` — the renderer's `setActive` gates on
  `status === 'waiting' || autoUnread`, else the bell would never clear.
  Written as an explicit `undefined`, never a dropped key: `workspace:update`
  is a MERGE, so an absent key means "no opinion" and leaves a stale bell.
- **Hibernation protection**: `shouldHibernate` (`shared/hibernation.ts`)
  refuses an `autoUnread` workspace. Those rows used to be `waiting` and were
  protected by the status gate; without this the sweeper would reap exactly the
  workspaces whose output the user has not read. **Except a fleet member
  (`parentId` set)**: its coordinator reads it over the bus, so its bell never
  clears and pinned ~8 GB across 27 idle members (2026-10-07). It hibernates
  with its bell kept — `computeAttention` ignores `hibernatedAt` — and the bus
  wake resumes it (rig arms `fleet_unread_wake` / `toplevel_unread` in
  `scripts/e2e-hibernate-wake.mjs`).
- `reconcileExited` resolves a dead PTY to `idle` + bell, never `waiting` — a
  dead process cannot answer, so `waiting` would park an unanswerable row in the
  inbox forever.
- Store load migrates a persisted `waiting` (written when it meant both) to
  `idle` + `autoUnread`: the claim still true either way is "there is unseen
  output here". Same hazard Orca names `restoredUnconfirmed`.
- `computeAttention` (`shared/attention.ts`) ranks the Needs-You inbox
  error > `waiting` > `autoUnread`, and counts a row that is both exactly once.
- `session` (SessionStart; `tool` slot carries the payload `source`) →
  `source=clear|compact` resets the context badge via `resetContext` (0
  sentinel over `agent:context` + drops persisted `contextTokens`), else
  (startup/resume) recomputes it from the transcript.

`setStatus` `:37` **broadcasts the IPC before** the (fire-and-forget) store
write — the dot must never wait on the serialized store. The `changed` flag
gates side effects so a redundant `notify` after `stop` doesn't double-fire.
`reconcileExited` `:339` (called from the SDK session's end, `agent-sdk.ts` `consume()`) force-flips a stuck
`running` → `idle` + bell if the turn-end event never arrived — the dot can't outlive
the process.

Also here (piggybacked on polls, cached by ref-SHA): `detectAndUpdateMergeState`
`:152`, `detectAndUpdateBranchName` `:231` (adopts out-of-band `git branch -m`,
throttled 60s), `detectAndUpdateReleaseState` `:273` (PR cadence, not the hot
poll). Context tokens: `emitContext` `:590` / `computeContextTokens` `:523` reads
the transcript tail and sums `input + cache_creation + cache_read` on the last
non-sidechain assistant message. A live SDK session's structured-view gauge
reads the turn's own per-call usage instead (no `getContextUsage()` since #317, see
`docs/codebase-map/structured-agent-view.md` § "Context gauge sourcing"); this
recompute still drives the sidebar badge and remains the only source for
detached/keeper/history/PTY sessions, which have no live Query to ask; a `compact_boundary` system entry newer than
any assistant turn returns the 0 reset sentinel (pre-compact usage is stale).

### Events spool — events-spool.ts (~297 lines)
**Why a file, not a socket POST:** old curl-to-socket hooks blocked/dropped
events when the event loop was busy → stuck dot. Now hooks append (atomic,
sub-ms); the file is the source of truth.

- Location: `$ORCHESTRA_HOME/events` or `~/.orchestra/events`, file
  `<wsid>.jsonl` (+ `.seq` counter, `.jsonl.old` after rotation). `getEventsDir`
  `:88`.
- `drain(id)` `:106` guarantees: **(1)** never consume without an attached UI —
  `platform.hasAttachedUi()` (the Electron window is alive), so events are
  replayed once the window returns (early-return preserves the cursor for
  replay); **(2)** exactly-once via
  monotonic `seq` (skip ≤ lastSeq); **(3)** per-event try/catch so one throw
  can't abort the batch and strand a trailing `stop`. `maybeRotate` `:206`
  rotates only when quiescent (≥256 KiB, no partial line, size unchanged).
- **The reader cursor's `lastSeq` PERSISTS across app runs** (`<wsid>.cursor`
  beside the spool, `{lastSeq}` written tmp+rename after each drained batch,
  reloaded when the in-memory cursor is first minted). This is the fix for
  "every notification triggers on reopen": the startup wipe KEEPS a live
  detached keeper's spool, the tailer re-reads it from offset 0, and the
  seq-dedup used to live only in memory — so every relaunch re-applied every
  kept line, and each replayed `stop`/`notify` re-fired its chime/OS toast for
  turns already seen before quitting. Only `lastSeq` is persisted (not the
  offset): a relaunch re-reads the file and dedups by seq, sidestepping
  offset-vs-rotation races at a cost bounded by ROTATE_BYTES. Lines a detached
  session wrote WHILE the app was closed sit above the persisted mark and
  still apply — and notify — exactly once. A missing/corrupt cursor degrades
  to one replay burst (pre-fix behavior), never a crash. Belt-and-braces in
  activity.ts: `fireFinished`/`fireNeedsInput` now gate ALL side effects (the
  unread bell, the chime broadcast, the OS toast) on `setStatus`'s `changed` —
  the broadcasts used to fire even for a redundant no-transition event, so
  any replayed line chimed regardless.
- `startEventsSpool(win)` `:235` **wipes the dir at startup** (any on-disk spool
  is stale; live status lives in store.json) — EXCEPT files belonging to a live
  detached keeper (`listLiveKeepers`), whose hooks are still appending; the
  wipe's extension regex covers `.jsonl`/`.jsonl.old`/`.seq`/`.cursor(.tmp)` so
  a kept workspace keeps its cursor too (dropping it would resurrect the
  replay bug for exactly the kept case). Then watches the dir + 1s
  safety-net poll. `stopEventsSpool` `:282`.
- **Multi-instance hazard:** dev + packaged instances must not share the events
  dir — the second instance's startup wipe would zero the first's spool. That's
  why `$ORCHESTRA_HOME` segregates dev. (Matches the known "stuck dot =
  shared events dir wiped by a 2nd instance" gotcha.)
- `events-spool.test.ts` replays the reader headlessly (a FAITHFUL COPY of
  `drain` incl. cursor persistence): normal turn ends `waiting`; mid-batch
  throw no longer strands `stop`; events seen while window absent replay once
  it returns; real hook under concurrency drops nothing; a kept spool replays
  NOTHING across a simulated relaunch while while-closed lines apply exactly
  once; a corrupt cursor degrades to one replay burst and self-repairs.

## PTY — pty.ts (~340 lines)
Manages the **Run, nvim and account-login terminals** over a **transport seam** — no agent runs in a
PTY since #233 (every agent is an SDK session). PTY id = `<wsId>:run`, `<wsId>:nvim`, or
`account-login:<accountId>`. `createTransport(host, …)` `:21` picks the
backend per session: absent/local host → node-pty
(`transport/local-pty.ts`); `host.kind==='sandbox'` → a shared WebSocket to
the container's shim (`transport/remote.ts` + `sandbox-manager.ts` — see
[sandbox-transport.md](sandbox-transport.md)). Remote spawns skip the local
cwd check and ship only `extraEnv` (never the host's `process.env`).
`startPty(opts)` validates the worktree (local only), builds env
(`process.env` + the caller's `extraEnv`, then `TERM=xterm-256color` plus the terminal-capability vars
`COLORTERM=truecolor` and `CLAUDE_CODE_FORCE_SYNC_OUTPUT=1` — Claude Code enables truecolor and
?2026 synchronized-output frames from a terminal-identity allowlist that a
bare xterm-256color doesn't match, so without these it renders 256-colour and
flickers (the login terminal runs `claude /login`); the renderer's write queue is what makes 2026 frames actually
atomic; the per-workspace agent env — `ORCHESTRA_WS_ID`/`EVENTS_DIR`/`SOCK`/`WORKTREE`, the `orchestra` PATH shim,
the agent TMPDIR — and the strip-env option went with the agent launcher, #233), spawns
(min 20×5), logs every chunk to `~/.orchestra/logs/<id>.log` (≤2 MB, trimmed),
and **coalesces output** before delivery: `queuePtyData` buffers into the
`outBuf`, flushing at 8 ms or 64 KiB (`FLUSH_MS`/`FLUSH_BYTES`) — one tiny
IPC per pty chunk would head-of-line-block the status-dot updates on the shared
renderer channel. Each flush goes through `platform.broadcastPtyData` — the
renderer's `pty:data` IPC; a false return (window mid-recreate) keeps the
retention behavior below. **Echo fast-path:** every `writePty` stamps `echoUntil =
now + ECHO_WINDOW_MS` (150 ms); while inside that window flushes use
`FLUSH_MS_ECHO` (2 ms) instead of 8 ms, so a keystroke's redraw isn't held the
full throughput window (the "small freeze while typing" fix). Sustained output
with no recent input falls straight back to `FLUSH_MS`. If the window can't
receive (`canSend` false — destroyed/being recreated), `flushPtyData` RETAINS
`outBuf` for the next flush instead of dropping it (capped at 8 MiB, oldest
half trimmed) — a silent drop permanently desyncs the renderer's xterm from
the child's diff-render model. The `onExit` handler flushes the tail and emits `pty:exit`; it no longer
reconciles a status dot (#233: no PTY is an agent — the status floor is the SDK session's, `agent-sdk.ts`
`consume()` → `reconcileExited`, kept). `stopAll` stops every session at quit.
Other exports: `writePty`, `resizePty` (drops no-op resizes to avoid
SIGWINCH churn), `repaintPty` (SIGWINCH bounce: cols−1 then back, restore
guarded so a real resize landing inside the 40 ms window wins — the only
reliable heal when xterm's buffer diverges from Claude's per-cell diff-render
model, the "scattered words" garble; used by the `nvim:start` /
`accounts:loginStart` already-running remount paths), `stopPty`, `readScrollback` (last 256 KiB only),
`clearScrollback`, `isRunning`, `listPtySessions`. (The size getter + its last-size map and the pid getter
served only main-initiated agent respawns and the hibernation log — deleted with them, #233.)

### Removal rig — `scripts/e2e-agent-view-removal.{sh,mjs}` (#225, wave "Agent view only" #219)

Boots a BUILT app (`<app-dir>` argument — point the SAME rig at a pre-change and a candidate
build) under its own headless sway and reports (1) the rendered workspace tab labels
(`.toolbar .tabs .tab` DOM) and (2) the live PTY sessions by kind (`sampleResources()`, see
[resources.md](resources.md) § Reading the PTY listing). `.sh` = wrapper (rig dir on btrfs via `E2E_RIG_BASE`,
default `/var/tmp/avr-<uid>` — SHORT on purpose, #233: see `socket_guard_selftest` below — then `e2e-contained-rig.sh`); `.mjs` = driver. Run:
`scripts/e2e-agent-view-removal.sh <app-dir> [--mode baseline|after] [--arm a,b] [--list]`
(`pnpm run test:agent-view-removal`, not in `pnpm test` — needs a compositor). **`--mode` defaults to `after`** (#230 flipped it: a silently ignored flag must run the STRICT mode); pass `--mode baseline` against a PRE-change checkout to prove every removal arm can fail. nvim + login PTYs are covered by `other_terminals_work` (#230).
`parseArgs` (`.mjs` :120) is strict: any unrecognised `--*` (incl. `--mode=after`) or stray argument is rc 2 — as are an empty value (`--arm ''` would run every arm) and a repeated flag (last-wins would drop the first); a silently
ignored flag would run the default mode, which is `after` since #230 (`args_selftest`: `accepts:default-is-after`).
- **Modes** — every arm holds both expectations in `EXPECT` (:57): `after` (DEFAULT) = the spec (tabs
  `Agent·Run·Diff`, no tab of any workspace kind creates an agent PTY, a stored `terminal` preference ignored)
  is green on a build with #230 and red on master; `baseline` = the pre-change behaviour (tabs
  `Raw·Run·Structured·Diff`, opening Raw creates an agent-kind PTY, the preference honored) is green on a
  pre-change build and red on a Raw-less one. Recorded outputs: `scripts/e2e-agent-view-removal.baseline.txt`
  (`--mode baseline` on the pre-change master build) and `…after.txt` (`--mode after` on the #230 build).
  Later tickets add one object to `ARMS` and a value pair to `EXPECT`. A clause
  that cannot measure in a mode prints `SKIP` (counted apart), so `clauses=` is comparable across modes.
- **`legacy_restart` + `legacy_restart_fresh` (#228)** — the first ticket arms. `boot: {legacy:true}` makes `seedWorld` write a `hasInput:true`
  / no-`sdkSessionId` workspace plus a real-shaped terminal transcript under the scratch account dir, and the stub
  `claude` logs every start's argv to `<home>/stub-argv.log` (any launcher: PTY or SDK keeper). The arm runs the
  SHIPPED CLI form (`cliRun`: `electron . cli restart <id>`, allowlisted env, `checkChildEnv`/`checkHandOff` guarded)
  and asserts the reply, exactly one `claude` start whose argv is `--resume=<the transcript's session>` (the SDK's `=` form; baseline:
  `--continue`, no `--resume`), the `adopting terminal transcript` app-log line, `ws.sdkSessionId`, no agent-kind PTY
  (baseline: exactly one), and the terminal transcript rendered in the Agent view (state + decoded pixels — NOT a
  discriminator: master's history backfill already shows it). `legacy_restart_fresh` drives `restart --fresh`: never adopts,
  `ws.sdkSessionId===''`, no session started (baseline: a vierge PTY). Both need `dist-electron/keeper.js` (build with
  `pnpm run build:bundles`, which `test:agent-view-removal` now does): the wrapper ABORTs without it and each arm asserts
  `env/keeper-runtime-installed`, because without a keeper no session can start and every "no session" claim is vacuous.
- **#232 arm — `refused_id_not_readopted`** (`EXPECT`: `refusedIdAfter`, `refusedIdReadopted`; baseline = the pre-#232 build). `boot: {sdkBorn:true}` =
  hasInput + an SDK-born `sdkSessionId` whose transcript is on disk; `RESUME_FAIL_STUB` = the measured real refusal: the refused
  id must clear to `''` and the next send start fresh (baseline: undefined → `--resume=<same id>` again). (The two #232 STRAY-agent-PTY arms
  `sdk_only_seams` / `sdk_only_hibernate`, their launcher-based stray seam and the stub-launch sections went with the launcher, #233: a stray
  agent PTY can no longer be conjured, so "every seam ignores it" is proven by the source pins in `sdk-only-wake-wiring.test.ts` and by
  `launcher_removed` — no wrapper, no agent PTY from any tab. Their NO-STRAY healthy-path clauses are back as `sdk_seams` / `sdk_hibernate`, below.) `boot.extraBranch` / `boot.account2` seed a branch-switch / migration target.
- **#233 follow-up arms — `sdk_seams` · `sdk_hibernate`** (review #233 F1; NO stray PTY, identical in both modes: they are controls, their rig TWIN mutants F03–F12 in `scripts/sdk-only-wake-mutants.mjs` are the proof).
  `sdk_seams` (`LOGGING_STUB`, `boot: {extraBranch, account2}`) drives the healthy SDK seams of #232 in the built app: `orchestra bus message` to a stopped workspace answers `Delivered (started)` and the
  text reaches the session CLI's stdin, to a live one `Delivered (live)`; `/peers` has no `running` key; send-review / fix-checks / the prompt-queue flush land in the session; the toolbar Restart of a healthy
  workspace launches a NEW session CLI (`sdkLaunches` counts the `--input-format` headers of `stub-stdin.log`) and the old one ends; `switchBranch` moves the git checkout AND stops the live session;
  `migrate-account` of a LIVE workspace stops its session before the transcript moves (pre-migrate CLI pid ended), re-pins, prints no `(resumed)` and launches nothing main-side (F08 twin). Three more KEEP clauses the verifier's own mutants found unpinned: `restart/a-live-successors-dot-is-not-floored` (the dot reads running when the Restart replaces the session — the predecessor's teardown must not floor it: the identity guard on the exit floor), `kept_by_content`'s `hook/seq-is-strictly-increasing` (the installed script run three times in a private events dir writes `seq` 1,2,3) and a source pin that `RunTerminal` imports, instantiates and loads `WebglAddon` (its try/catch falls back to the DOM renderer, so nothing functional sees it vanish). `sdk_hibernate` (`boot.scratchNames` + the `ORCHESTRA_HIBERNATE_*` env): an idle workspace whose session is an SDK one
  hibernates (chip + its CLI ended, pids captured BEFORE the sweep) and one with a live Run terminal is spared.
- **#233 arms** (`EXPECT`: `launcherWrappers`, `readyHookInstalled`; baseline = the pre-#233 build, master `ce414f4a`).
  `socket_guard_selftest` (no boot): `keeperSocketBudget` — the app puts a seeded workspace's keeper socket at `<boot home>/keepers/<ws>.sock` and a path past
  100 chars falls back to a SHARED `okeeper-<hash of the ws id alone>.sock`, so boots or concurrent rigs seeding the same id collide (a spurious FAIL) — refuses
  such a base, named `rig-base-keeper-socket-path` with the remedy, ONCE up front in `main()` (per selected booting arm, from `seededIdsFor`) and again at the
  real `bootApp` call site before any launch (UUID workspaces are not budgeted: their hash is unique); the arm drives the pure check (101 refused / exactly 100
  accepted / the longest seeded id decides), the real `bootApp` with `baseOverride` (`/bin/false` as electron, no `app.log` created) and the wrapper's default base
  against every booting arm. `launcher_removed`: the preload bridge exposes neither the start nor the agent-stop wrapper (baseline: both), a store record carrying the removed
  heavy-resume flag (`boot.removedField`) LOADS and renders, no agent-kind PTY from any tab (Run positive control first), and a real turn runs in the Agent view
  (`REPLY_STUB` = `LOGGING_STUB` + `stream_event` text deltas — the Agent view renders text from the deltas, a finalized `assistant` block adds none — and the reply is read from the visible `.av-message-list`). `ready_hook_retired`: a worktree whose
  `.claude/settings.local.json` was written by an older app (`boot.oldReadyHook`: the readiness-sentinel hook + an unrelated user hook) is rewritten at the first
  session start — the retired hook is evicted (baseline: stays), the activity hooks are installed, the user hook survives. `kept_by_content`: the KEEP list by
  behaviour in the running app (identical in both modes) — the session CLI's environ owns the spool, the installed hook script run by hand moves the dot through the
  real spool reader (`submit` → `running`), a `stop` line with a transcript path persists the transcript-derived `contextTokens`, a SIGKILLed session's `running` dot is
  reconciled (the exit floor, process picked by pid + start ticks + this boot's ORCHESTRA_HOME). `hasInput`'s READ is proven by the `legacy_*` arms. PTY core and the write-queue stay proven by
  `other_terminals_work` and `src/renderer/term-write-queue.test.ts`; the WebGL renderer only by a source pin (`RunTerminal` imports, instantiates and loads `WebglAddon` — headless sway has no GPU, and a try/catch falls back to the DOM renderer).
- **Arms** (`ARMS` :1099): no-boot self-tests — each pins a guard/instrument with named mutants — `guard_selftest` (isolation
  guard), `pixel_selftest` (PNG decoder + painted-vs-blank predicate), `live_guard_selftest`, `live_verdict_selftest`,
  `refuse_live_handoff`, `prune_selftest`, `freshness_selftest`, `gate_selftest`, `args_selftest`, `wiring_selftest`
  (tally / retain / KEEP marker), `socket_guard_selftest` (#233); boot arms `observe`, `control_run_pty`, `tabs`, `open_tabs_agent_pty`,
  `agent_view_content` (events injected via `__injectAgentEvent`, rows asserted visible, screenshot read back off disk and
  asserted on DECODED pixels of the rows' own region vs a hidden-rows blank frame, plus a `grim` capture), and #229's
  `toolbar_no_pr` / `toolbar_with_pr` (`ARMS` entries carry `boot:` seed options → `seedWorld`: `commitsAhead` = N unpushed
  commits, `linkedPr` = a pointer + a stub `gh` answering ONLY `api repos/<o>/<r>/pulls/<n>` and a stub `xdg-open`, both
  logging argv). No-PR: control = main reports `unpushedAhead>=1` AND the sidebar paints its pill; then the toolbar has no
  create button / "ready to push" surface / PR control, `window.orchestra.mergeWorktree` is `undefined`, and no loaded CSS rule
  names `.pr-link-create`/`.primed`. `toolbar_no_pr_fresh` = the commonest no-PR state (0 commits ahead; controls: main
  reports 0 unpushed, and the `.toolbar-actions` buttons rendered). The toolbar checks are a literal
  deny-list (`button.pr-link`, `/Open PR|ready to push|create a PR/`, `.primed`): a reworded, re-classed replacement
  button is NOT caught (review F3, accepted gap). `toolbar_with_pr` (PR tracking removed 2026-10-26): a store carrying a legacy `linkedPrs` entry shows NO
  PR control, the stub `gh` is never asked about `pulls` (waits past the retired 12 s poll), and `window.orchestra.findPR` is gone. And #226's `sandbox_paused`
  (`boot: { sandbox: true }` → sandbox-hosted records `gone` / `live` / `legacy` + the local control; drives a trusted-input Agent-view send, the REAL
  `dist-electron/cli.js` `restart` (default, `--fresh`, legacy ws) / `message` against the boot's socket via `runCli`, `sendReviewToAgent` / `fixChecks` /
  `restartAgent` / `agentSdkClear` over IPC, and a local send as positive control; `EXPECT.sandboxPaused` flips the message clauses — see [sandbox-transport.md](sandbox-transport.md) § PAUSED;
  needs `build:cli` + `build:keeper` in `<app-dir>`). Every clause
  prints `PASS|FAIL|SKIP <arm>/<clause> — detail`; the final `RIG-RESULT verdict=… ` line is the terminator (rc 0 all
  pass · 1 a clause failed · 2 harness/usage) and NAMES what a green run leaned on: `verdict=PASS-ON-STALE-BUILD`
  (`--allow-stale`), `PASS-WITH-EXTERNAL-CHANGE`, with `allowed_stale=` / `external_change=` counted apart from `pass=`.
- **Identity** — each boot prints `IDENTITY` (running version via `getAppVersion`, loaded bundle md5,
  target URL must contain `<app-dir>`, never `app.asar`) before any clause; `identity/dist-fresh`
  (`distFreshness` :696, pinned by `freshness_selftest`) REFUSES a `dist/` whose OLDEST artifact predates any `src/` file or
  `package.json`; `--allow-stale` proceeds but tallies `ALLOWED-STALE`, never a PASS. mtime ordering is not provenance
  (a `cp -r`'d dist passes).
- **THE ACCOUNT IS A SCRATCH DIR, NEVER A LIVE ONE (review F1, MEASURED).** The app boot runs the
  account-inherit sync; under the rig's fake `HOME` its source `~/.claude` is missing, so it UNLINKS every
  inherited link / MCP server in whatever `configDir` the seeded account names — the first version pinned
  the invoker's live `~/.claude-mc` and stripped it on 46+ boots. Each boot now seeds `<home>/claude-config`
  (stub `claude`, no login); `checkHandOff` (:403) resolves HOME / `CLAUDE_CONFIG_DIR` / XDG_* / `ORCHESTRA_HOME`
  / every seeded `configDir` (symlinks resolved, `<home>-sibling` is outside) and REFUSES (named) if any is outside the
  boot home or is/overlaps `~/.claude`, a `~/.claude-*` sibling, the invoker's `$CLAUDE_CONFIG_DIR` or the real home.
  `refuse_live_handoff` proves each layer (seed-time guard incl. a symlinked `claude-config`, per-variable hand-off, and the
  `accounts[]` layer alone) refuses BEFORE any launch; every boot there goes through ONE `bootRefused` wrapper that forces
  `electron: '/bin/false'` (the wrapper's `env -i` drops an ambient `E2E_ELECTRON`), so a guard regression can never start a
  real Electron. `liveSnapshot` (:348) asserts the protected dirs' inheritance surface (`liveDirs()`; `claudeSiblingDirs`
  :390 skips a bad `~/.claude-*` entry ALONE) before/after every boot: `classifySnapshotChange` (:369) attributes by
  direction — REMOVALS FAIL (the app's failure mode), ADDITIONS-ONLY tally `EXTERNAL-CHANGE` (the live Orchestra re-syncing a
  shared dir, which a fake-HOME app cannot do); `liveVerdict` (:381, pinned by `live_verdict_selftest`) is asserted to have run
  for every boot arm (`isolation/live-config-check-ran`). A later arm that needs a login must COPY `.credentials.json` into
  the scratch dir (only while the access token has hours left — a refresh in the copy may rotate the source login,
  UNVERIFIED); `scripts/verify-keeper-detach.mjs` (probes the scratch copy, by-direction check, deletes the copy at exit, no
  pattern kill; exit/SIGINT/SIGTERM kill its own sway and remove the copy) and the `verify` skill's recipe (`LAUNCH-TRAPS.md`) do the same.
- **Other guards** — isolation is read back from the RUNNING child (`/proc/<pid>/environ`: WAYLAND_DISPLAY
  == the rig's marker-verified socket, != wayland-1, no DISPLAY; pid in MY sway's `get_tree`; home not
  tmpfs). `noAgentPty` (:746) REFUSES any "no agent PTY" claim unless the Run-tab positive control fired in
  that boot (`--broken-control` seeds no Run script to prove it) and counts only PTYs the step CREATED.
- **Retention** — a PASSED arm's bulky state (profile, repo, worktree, scratch config) is deleted via `retain` (:791;
  `app.log` + screenshots kept); a FAILED arm keeps everything for forensics. `pruneStaleRigDirs` (:772) removes only
  `e2e64c-<digits>` dirs whose `.avr-rig-owner` marker holds THIS invoker's identity (`RIG_OWNER` :770 = realpath of the
  worktree holding the scripts, from `fileURLToPath` — never another agent's dirs; no identity ⇒ prune NOTHING), older than 24 h, unreferenced by any live process (unreadable
  `/proc/*/environ`, e.g. under bwrap, reads as unreferenced — KEEP backstops it) and lacking `KEEP-UNTIL-CLEAN` (written at
  start, removed only by a 0-FAIL run, so failed/crashed runs keep their forensics), never the invocation's own dir; the
  wrapper deletes nothing. The invoker's config dir is only PROTECTED: a missing one is a warning and skips its cases.
- **#230 arms** (`boot: { kinds: true }` seeds a SCRATCH and an ORCHESTRATOR record beside the worktree ws; `activateWorkspace` clicks a
  sidebar row at a point that hit-tests to the ROW, not the account badge that swallows a mid-row click):
  `open_tabs_agent_pty` (every tab of all three kinds creates no agent PTY, no agent xterm mounted — `agentXterms` = xterms outside
  `.run-pane/.nvim-pane/.modal`), `kinds_fallback` (Run/Diff → scratch/orchestrator lands on the Agent view: 4 legs; baseline = terminal
  fallback that STARTS an agent PTY), `stored_terminal_pref` (`localStorage['orchestra:defaultAgentView']='terminal'` + `Page.reload` →
  still the Agent tab; no sidebar header entry titled "Default agent view", neighbours rendered as control), `effort_live_session`
  (default effort + explicit effort frozen on `ws.sdkEffort`, the Agent view's `Effort: …` control, and the `--effort` argv of the
  claude the composer send started, read via the stub log + `/proc/<pid>/cwd`; a model-default ws carries none — same in both modes, the
  tab label is its only master-red clause), `legacy_composer_send` + `legacy_first_action_bash` / `legacy_first_action_mcp` (#228 O1/F1: whichever Agent-view action starts a
  legacy ws's session FIRST — composer send, `!cmd`, the MCP popover — resumes the terminal transcript, because adoption is in `ensureSessionInner`;
  baseline starts blank; a fresh ws adopts nothing) + `legacy_adopted_unresumable` (a stub replaying the REAL refusal (`RESUME_FAIL_STUB`: one `result/error_during_execution` line from a measured fixture, then exit 1) — the dead adopted id is cleared to `''`, the 2nd send starts fresh, no relaunch loop, no re-adoption) + its must-PASS controls `legacy_adopted_dies_after_init` (death AFTER init keeps the id) and `legacy_adopted_crash_before_init` (a kill before ANY output, `RESUME_CRASH_ONCE_STUB`, keeps the id and the next send resumes the same transcript), `other_terminals_work` (Run / nvim / account-login PTYs
  still appear and run their programs; `login/pty-runs-claude-login` is a BOUNDED wait — the PTY is a `bash -ilc … claude /login` reading its profile before the stub starts, so an immediate read raced, 2/5 red at load 11-27) + `other_terminals_work_slow_profile` (the same arm with a 4 s `sleep` in the fake HOME's `.bash_profile`/`.bashrc` via `boot: { slowProfileS }` — the deterministic instrument for that race: the wait removed reddens it 2/2). `--mode after` on master is red on every one of them except `other_terminals_work`.
- **#231 arms** (renderer removal; `--mode baseline` = master `8c7863f6`, the first build WITHOUT the Raw tab but still carrying the dead component's surface):
  `agent_terminal_static` (no boot: the `@xterm/addon-unicode11` dependency in `package.json` + `pnpm-lock.yaml` — red on master — and two table fragments only
  the addon's minified code contains, scanned in `dist/assets/*.js` with a control that the dir really is the renderer bundle; the BUNDLE clause is green on
  master BY DESIGN (the orphaned `Terminal.tsx` was already tree-shaken) and only a re-import turns it red), `agent_terminal_removed` (the RUNNING app's
  preload bridge has none of the agent-terminal wrappers (repaint, stopped signal, clipboard image save — #231; start and agent stop — #233), while the shared + Run/nvim/login wrappers stay; the
  loaded stylesheets carry none of `.terminal-pane` / `.term-scroll-thumb` / `.term-boot-*` / `.res-stop-btn`, with a control that `.res-agent-row` and xterm.css rules are
  still there) and `resources_live_agent` (one live Agent-view session → the « Live agents » tile reads 1, the row has the « agent » chip, no stop control; a regression
  pin, green on master by design). Run / nvim / login still open and run their programs: the existing `other_terminals_work` arms.
- **Stub `claude`** on the child's PATH keeps the baseline free of API calls; the baseline Raw-tab clause asserts the
  agent PTY's cmdline is the stub.
- **Spawn-failure arms (#227)** — `spawn_failure_reported`, `restart_delivers_task_once` (boot arms with `sdkLess: true`).
  HOW THE SDK START IS FORCED TO FAIL: `makeSdkLessApp` boots a byte-identical COPY of `<app-dir>`'s build
  (`<home>/app`: `dist`, `dist-electron`, `package.json`, a `node_modules` of symlinks to every original entry EXCEPT
  `@anthropic-ai/claude-agent-sdk`); the SDK is an external, lazily `import()`ed dep, so the app boots and runs until the first
  agent start, where `ensureSession` throws (`Cannot find package …`) — the pre-flight failure the PTY fallback masked. Same
  overlay from master and candidate; `<app-dir>` is never mutated. Controls: `force/sdk-absent-from-this-boot` (Node's own
  `require.resolve` from the overlay must throw) and `force/resolver-can-say-yes` (the same probe on the real build must
  resolve). A stub `claude` exiting non-zero would NOT force it: the CLI is spawned lazily behind the keeper, so that failure
  is asynchronous and `spawn` has already answered ok. The child is spawned through the REAL socket route by the built CLI
  (`runCli`: plain node, allowlist env, `<ORCHESTRA_HOME>/sock`), wakes are driven through the CLI `message`, the preload
  `flushQueuedPrompts` / `sendReviewToAgent`, and Restart through the REAL toolbar `.restart-btn` click. Arm 2 reads what the
  CLI RECEIVED from a stub that appends its stdin to `<home>/stub-stdin.log` (`LOGGING_STUB`; `cat` must be the FOREGROUND
  reader — a background job of a non-interactive `sh` reads `/dev/null`): the task sentinel counted once = exactly once,
  across Restart + two `agentSdkHistory` loads (the #112 recovery path). Restoring the SDK inside the running app does NOT
  work (the second `import()` dies in Node's `legacyMainResolve`, app.log), so the arm closes the app, restores the package
  and re-boots the SAME home (`bootApp({resume})`) — which also proves the kept child + owed task survive an app restart.
  Baseline expectation = the masked behaviour (spawn ok + an agent PTY appears; message `started`; queue flush ok; review
  `requested`); `EXPECT.spawnOkWhenSdkFails … reviewRequested` hold both values. The real-module (no Electron) counterparts are
  `scripts/e2e-spawn-failure.mjs` via `src/main/spawn-failure.test.ts` (fake SDK seam) and
  `scripts/e2e-opening-task.mjs` via `src/main/opening-task-delivery.test.ts` (REAL sdkSend/consume/sdkHistory over a fake CLI).
  **Fix round 1 arms:** `spawn_init_wait` (D6 — a dead `--model` is not-ok naming the model in seconds, a normal spawn returns
  well under the 20 s bound with no note, a silent CLI is ok WITH the note only after the bound), `brief_survives_other_start`
  (F2 — a peer-message wake and the composer's first send each deliver the kept child's brief once and FIRST, and a later Restart
  adds no second copy), and F3 clauses in `spawn_failure_reported` (the error row survives `Page.reload`, once) and
  `restart_delivers_task_once` (visible after an APP restart). `LOGGING_STUB` now prints a stream-json `system/init` line (a healthy
  CLI's first message) unless `<home>/slow-init` exists and exits 1 for `--model avr-bad-model`.
  **Fix round 2 (D7):** `first_turn_error_reported` — `<home>/real-shape.jsonl` (the fixture
  `scripts/fixtures/real-cli-badmodel-2.1.284.jsonl`, session id rewritten) makes the stub replay the MEASURED real failure (init →
  assistant API error + `result is_error` → exit 1): spawn not-ok naming the error, brief owed (no marker, session id cleared),
  ONE error row (also after `Page.reload`), Restart while broken reported, and after the flag file is removed Restart delivers the
  brief exactly once (counted in the newest stub launch's stdin). `spawn_init_wait` adds `init/silent-cli-brief-not-marked-delivered`;
  `EXPECT.firstTurnErrorSpawnOk` / `silentBriefMarkedDelivered` hold both values.
  Real-module arms (`scripts/e2e-opening-task.mjs` via `src/main/opening-task-delivery.test.ts`, fake CLI that — like the real one — inits only
  after its first user message): `firstturn_error`, `firstturn_error_live` (CLI stays up → spawn stops it), `errored_turn_then_message`,
  `slow_then_die` (F1), `race_restart_vs_composer` (F2), `brief_first_under_concurrency` (F5), `attach_then_send` (F6),
  `restart_note` (F8), `settle_identity` (F9b), `drop_vs_append_race` (F9a), `history_with_transcript` (persisted start errors
  interleave into a history that HAS a transcript), plus F7 asserted at the tail of `preinit_death`. **Round 3:** `x_restart_silent_live` /
  `x_recycle_wedged_spawn` (F1: a live silent spawned child, then Restart / `recycleSession` → brief once), `late_error_live_restart` +
  `held_errored_then_restart` (F2: failure past the bound stops the session; a held one does not, and Restart still retries),
  `x_interrupt_apiretry` / `x_stop_apiretry_live` (F3: aborted first turn ≠ failed start), `swallow_same_text` (F5); fake modes
  `silent-live` (never inits, ends when killed), `late-error-live`, `api-retry`. Built-app arm `first_turn_error_live_reported` drives
  the live-CLI variant (stub `real-shape-live` flag + `AVR-STUB-EXIT` marker) so spawn's `sdkStopIfLive` is exercised there.

## Session hibernation — hibernation.ts / hibernation-activity.ts / shared/hibernation.ts

Idle agents used to keep their processes forever: the renderer's 12-pane LRU
(`shared/mounted-panes.ts`) unmounts React components but never the backing
process, and `sdkStop` fired only on explicit stop/delete/archive/quit
— so ~19 live agents held hundreds of MB of resident memory. The sweeper stops
long-idle agents and lets the existing resume paths bring them back.

- **Eligibility is pure** — `src/shared/hibernation.ts` `shouldHibernate(ws,
  signals)` + `resolveHibernateAfterMs` + `formatIdleDuration`, exhaustively
  unit-tested (`hibernation.test.ts`, incl. a positive-control baseline so the
  negative assertions can't pass vacuously). ALL must hold: a live SDK session (`hasLiveSdk` — the
  PTY signal `hasLivePty` is gone, #232: no agent PTY exists to reclaim; the RUN-terminal guard stays);
  `status === 'idle'` (never `running`/`waiting`/`error`/`stopped` — `waiting`
  means the human is needed and the dot + inbox entry must survive); not
  `autoUnread` unless a fleet member (`parentId`); not the active workspace; not sandbox-hosted (`ws.host` absent); not archived; no live
  `<id>:run` PTY; no RUNNING background task (#198 D14 F1 — structured path
  only: the Session folds its `task` events with the panel's `foldTaskEvent`,
  read via `sdkHasBackgroundTasks`; a quiet long task stamps no activity so idleness
  cannot see it. The main-side fold is `foldTaskEventForLiveness`: a `changed` LEVEL
  snapshot also SEEDS a running entry for an unseen id, because a keeper REATTACH gets
  the snapshot, not the `started` edge (and a background Bash emits no `task_progress`)
  — the panel fold keeps its no-create rule); idle ≥ threshold. Threshold from
  `ORCHESTRA_HIBERNATE_AFTER_MS`: unset/empty/garbage/`0` → 5 min default (#198
  D14, was 30 min — a resource lever; resume ~1s and lossless),
  `-1` → disabled (its own sentinel, since an env var with a default is not a
  kill switch), positive → verbatim (the e2e rig injects a few seconds).
- **The sweeper** — `src/main/hibernation.ts` `startHibernationSweeper()` (wired
  in index.ts beside the other pollers, torn down in `shutdownSubsystems`) runs
  `sweepHibernation()` on an unref'd `setInterval`. Per eligible workspace:
  `sdkStopIfLive` (the sdk-delivery seam; #232: no PTY stop or pid read any more — the only PTY probe left is `isRunning(\`<id>:run\`)` for the Run-terminal guard), then `markHibernated`
  records `ws.hibernatedAt` and broadcasts `workspace:update` (mutation-site
  broadcast: persist in the background, broadcast immediately). **The stop is
  async, so a wake can land mid-teardown (#198 D14/N1):** `clearHibernated`
  (the one funnel every start/resume/wake/activate passes through) bumps a
  per-workspace `wakeEpoch` BEFORE its no-chip early return; the sweep snapshots
  it before the stops and SKIPS `markHibernated` if it moved (else a live,
  woken coordinator wears a stale "zZ"), and marks from a fresh
  `store.getWorkspace` rather than the pre-await `ws`. **Delete serialization
  (#205):** `teardownWorkspace` → `forgetHibernationActivity` adds the id to
  `hibernation-activity.ts`'s `deleting` set; the sweep skips `isBeingDeleted`
  ids at the loop top and again before `markHibernated` (a delete that begins
  during the stop). The sweep itself never resurrected a deleted row (its
  post-stop write re-reads); the store tombstone (workspaces.md §Persistence)
  is what blocks the stale writers.
- **Veille and Reliquats (#326, wave H ledger #329; OPS ruling R10; FI-1 v1.3/v1.4)** — a FLEET member (one with a coordinator; R11) idle past the Veille threshold but with LIVE Reliquats (processes of its kernel scope outside its session's tree: a background dev server, a rig
  browser — or, with NO tracked scope (`memory_cap` OFF), #331's orphaned headless browsers) is put in Veille only after the **Reliquat wait** (`MemoryGuardSettings.reliquatWaitMin`, default 30 min, 1..1440, its OWN scalar: a bad value falls back to 30 without
  resetting another setting; read from the store at EVERY pass = hot; the window UI is #323), and that Veille then STOPS them and tells the member at its next turn. **Pure rule**: `HibernationSignals` gains `liveReliquats` + `reliquatDelayMs` (both required —
  a caller that forgets them fails tsc); `shouldHibernate` ends in `now − lastActivityAt ≥ threshold` for a member without a coordinator or without live Reliquats (today's rule, byte for byte) and in `min(now − lastActivityAt, monotonicIdleMs) ≥ effectiveVeilleWaitMs(threshold, liveReliquats, delay)` otherwise (the LONGER of threshold and delay while Reliquats live; a non-finite/≤0 delay adds no wait; a NaN monotonic reading never ends the wait); every other guard and the `-1` kill
  switch are untouched; **fast Veille (#288) is NOT delayed** (`admissionHeld && isFleetMember` returns true before the clock — under pressure the Reliquats are what must be freed) and stops + lists the same way, worded as memory pressure. **Flow** (`main/veille-reliquats.ts`
  `judgeVeille`, Electron-free over an injected `VeilleReliquatPort`): the member must first be past the NORMAL threshold (no census is paid for anyone else); a member WITHOUT a coordinator (`!isFleetMember`) is never counted, waited for or stopped — today's Veille at the normal threshold, no census (OPS ruling R11, #326-fu m4); `census` → `'unknown'` (scope unreadable, keeper/CLI unproven, own keeper listed as a Reliquat) = NO Veille this pass (`why: 'reliquat-census-unknown'`, R11 #326-fu m3: UNKNOWN is not NONE, the same direction as a stop that could not look — a deferral of one sweep, not a ban);
  nothing stopped on a guess; 0 = today's Veille; >0 and short of the wait = no Veille this pass; else `stop` → `tell` → Veille; a stop that could not look or was aborted (`unknown`/`error`/`aborted`/throws) DEFERS the Veille to the next sweep (what WAS stopped is still told). **Clocks (#326-fu m2)**: the Reliquat wait guards an IRREVERSIBLE stop, so it is judged on BOTH clocks — `HibernationSignals.monotonicIdleMs` (required; `idle-clock.ts` `monotonicIdleOf`: `performance.now()` stamps beside the wall ones in `hibernation-activity.ts`, floored at the app start; rigs skew it through `__setMonotonicClockForTests`) and `shouldHibernate` takes the SMALLER of wall and monotonic idle (a wall-clock jump forward — NTP, a resume — cannot shorten it; a NaN reading fails closed); the notice states that figure. The sweep re-reads the
  wake epoch/delete mark after the verdict, re-judges eligibility on FRESH state after EVERY verdict (a census probes the keeper, a stop waits a TERM grace; a prompt handed to an already-live session bumps no wake epoch and leaves the status `idle` until its turn event — `sdkPendingPrompts` / the activity stamp say so), re-reads liveness before the stop calls, tells the stop whether the member is `stillWanted` (a wake/delete mid-stop ends the signal rounds) and an overlapping pass skips a member whose verdict is in flight (`veilleBusy`). **Once the first signal is out the question changes (#326-fu review F2, R10)**: `killReliquats` (and the browser pass) consult `stillPausedAfterSignal` / `stillWantedAfterSignal` INSTEAD of the pre-signal predicate — `judgedFresh(n, signals.admissionHeld)`: the Admission hold stays what it was when the verdict began, so a hold that falls because the TERM freed the RAM cannot cancel the SIGKILL escalation or the rest of the list (« stop and list the same way »); a wake, a delete, a status change or a pending prompt still end it. The Veille itself is then re-judged on the live hold (no hold, idle 1 min ⇒ dropped, the member told what WAS stopped). Rig `reliquat_hold_lifts_after_term` (a SIGTERM-ignoring Reliquat, the hold falling 0.5 s into the stop). **The member is judged AGAIN before the first signal and before every signal round** (#326-fu m1): the sweep builds ONE fresh judgement `judgedFresh(liveReliquats)` (`shouldHibernate` on the fresh record, activity stamp, pane, pending prompts, status, the hold) and hands it to `judgeVeille` as `stillEligible` — `wanted() = stillWanted() && stillEligible(live)` guards `port.stop` — so a message delivered to an already-LIVE session (it stamps activity, bumps no wake epoch) keeps the Reliquats alive. **Port** (`main/veille-reliquats-port.ts`, Electron-free;
  production wiring `veille-reliquats-host.ts`): census = `memberScopeDeps` listing, counting only what `judgeReliquat` would SIGNAL (a spared/refused process never delays a Veille); stop = `killReliquats` (identity re-read at signal time, fail closed; the keeper/CLI from
  `cliOfMember`, the Pause's own resolver), the browser pass with `ignoreWindow` only for a scope-less member — which never needs the keeper/CLI identity (`countBrowserReliquatsOf` shares `scanOrphan` with `browserPass` and counts only what a pass would STOP: a browser a client is connected to is spared, so it does not delay a Veille); what the member started within the stop's own window (`START_CLOCK_SLACK_MS` 2 s after it began) is its new work and spared. **The notice** (`shared/veille-reliquats.ts`, items rendered by the Consigne's own
  `reliquatKilledItemLines`) is queued in the member's INBOX (`inbox/<ws>.txt`: printed at its next SessionStart / UserPromptSubmit WITHOUT waking it — a bus row would wake it straight out of its Veille); control characters are stripped; the wording says « Orchestra stopped N leftover process(es)… because you had been idle for 31m » (never « put you in Veille »: the Veille can still be dropped after the stop). **NOT verified here**: the real CLI firing
  its SessionStart hook on the wake (the shipped hook script is run over the real inbox file by the rig); a real kernel scope (the verifier's heavy G3). Gates: `shared/hibernation.test.ts` (Reliquat matrix + positive control), `shared/veille-reliquats.test.ts`,
  `main/veille-reliquats.test.ts` (verdict over a fake port), `main/veille-reliquats-port.test.ts` (fake cgroup tree + REAL orphans), `main/veille-reliquats-wiring.test.ts`, `main/hibernation-fast-veille-wiring.test.ts`; rig `scripts/e2e-hibernate-wake.mjs`
  `reliquat_10min` (not hibernated) · `reliquat_31min` (hibernated, Reliquat stopped, notice in the inbox and printed by the hook) · `reliquat_none_5min` · `reliquat_fast` · `reliquat_delay_hot` · `reliquat_unknown` · `reliquat_woken_during_stop` / `_woken_after_stop` / `_again_false` / `_overlap` (a wake, a started turn, a second pass at an exact point of the verdict) · `reliquat_scopeless` (an unresponsive keeper does not keep a scope-less member awake) · `reliquat_msg_at_stop` / `_msg_at_census` (#326-fu m1: a message to a live session) · `reliquat_clock_jump` (m2: +3 h on the wall clock only, then both) · `reliquat_nonfleet` (m4) · `reliquat_detached_during_stop` · `reliquat_hold_lifts_after_term` (F2) · `reliquat_unknown` now asserts the DEFERRAL (m3) — light, no docker/browser/app; must-FAIL: the same arms against
  `origin/master`'s sweeper (every feature arm red, `reliquat_unknown` and `reliquat_nonfleet` included; only the no-Reliquat control `none_5min` stays green); in-place mutants `scripts/veille-reliquats-mutants.mjs` (`--check`, `--rig`). The #288 gate `scripts/fast-veille-mutants.mjs` pins S02 / S13 / O04-O06 at the rig level again (#326-fu m5): the fresh re-check and `veilleBusy` hide their OUTCOME, so `scripts/e2e-fast-veille.mjs` gained `toggle_off_census` / `reopen_census` (a census paid for a member that is not eligible) and `overlap_post_verdict` (a second pass starts the instant the first yields after its verdict; O04-O06 now inject a 40 ms yield — a one-microtask await is equivalent once the competing pass awaits too).
- **Fast Veille while Admission is held (#288, wave G ledger #295)** — the sweep reads `isAdmissionHolding(getMemoryGuardSnapshot())` PER MEMBER, at the
  verdict (FI-2; the cached snapshot — never `sampleMemoryGuardNow`, never `/proc`, the sweep stays disk-free; per member because a pass can spend 5 s per
  stop and a hold that ended mid-pass must stop acting on the members after it) and passes it as the REQUIRED `HibernationSignals.admissionHeld`. In
  `shouldHibernate` it waives ONLY the idle clock: `admissionHeld && isFleetMember(ws)` (`shared/admission.ts` — a workspace with a coordinator; `--detached`
  / top-level are never affected) is past its threshold at once; it sits AFTER every other guard (running / waiting / error / stopped, pending prompt, loop,
  active pane, sandbox host, archived, run-script PTY, background task, no live process) and after the `lastActivityAt === undefined` decline, and `-1`
  stays a kill switch (the sweeper never even subscribes). Admission open ⇒ byte-identical (same verdicts, same line, same timer). A Veille taken under the
  hold logs `… — Admission HELD, MemAvailable 4.00 GB, fast Veille (idle below the 5m threshold)` (`fastVeilleLogSuffix`; the last clause only when the hold is
  what made it eligible). **Trigger**: `startHibernationSweeper` SUBSCRIBES to the guard's per-sample hook FIRST (`subscribeMemoryGuardSamples`: every sample while
  `isAdmissionHolding(snap)` → `sweepNow()` — the edge sample AND each later one, so a member that goes idle after the edge sleeps within one guard sample (10 s below the Admission threshold, 60 s in the 6–7 GB hold band), not at the next 5-min tick; no new timer, the guard's sampler is the cadence — review F1), THEN reconciles (booting while already held sweeps once).
  Samples with Admission open (or held with the toggle OFF) run no sweep: the tick stays the only trigger. The tick and the samples are the same un-queued
  sweep: overlapping passes are safe because `sdkHasSession` is false from the instant `sdkStop` sets `session.stopping` (synchronously, before its first
  await) — the whole "nothing yields between the live check and the mark" chain is pinned (wiring tests on `sweepHibernation` / `sdkStopIfLive` / `sdkStop` + rig `overlap_probe` and `overlap_same_tick`, seat-1 MINOR) — and a queued re-run would DELAY a held trigger behind a slow pass; passes
  started by successive samples during one slow teardown each take the next not-yet-stopping member. No Veille on `admission_reopened`: held starts are #286's.
  **Residual**: the recency stamp no longer covers a send that lands in the few ms before `status` flips to `running` (the old 5-min clock did; wider on a
  fresh spawn's FIRST send, `claimOwedOpeningTask` → `await dropPendingText`) — a stop there drops the delivery and the sender falls back to the inbox
  (pending insurance re-persists). Gates:
  `shared/hibernation.test.ts` (pair + one test per other guard + the log tail), `main/hibernation-fast-veille-wiring.test.ts` (source guards — the sweeper
  cannot be imported under `node --test`), the `memory-guard-wiring` importer tripwire (hibernation.ts joined it), `scripts/e2e-fast-veille.mjs` (20 arms,
  real sweeper + real guard on a fake MemAvailable source + stub CLI; guard arms run a guarded A beside a clean control B; `RIG_REPO=<pre-#288 master>` = 13/16 red at the first nomination, the 3 green are the "nothing happens" controls; `late_idler` is the only arm red on the merged first tip), `scripts/fast-veille-mutants.mjs`.
- **Driven rig — `scripts/e2e-hibernate-wake.{mjs,sh}`** (#198 D14): the REAL
  `sweepHibernation` + REAL `sweepBusWake`→`ensureSession` over a stub CLI, fake
  clock via `Date.now` skew, env override deleted so it measures the shipped
  5-min default. 17 REQUIRED arms (4-min no / 6-min yes / recent activity via the
  real `applyAgentEvent` funnel / live run-script PTY / turn in flight / live background
  task blocks (+2 controls: completed, or healed by a `changed` replace, → hibernates) / a
  reattach's level-only snapshot blocks (+2 controls: healed / stale-after-done) / fresh
  record not clobbered by a mid-teardown writer / wake
  after hibernate resumes by `sdkSessionId` with a byte-identical transcript
  prefix + mail lossless via the real verbs / wake mid-teardown leaves no stale
  chip) each mutation-proven; run through `scripts/.r2-register.mjs`. Traps
  found: `resume` is only passed when `<transcript>.jsonl` exists (#178), so the
  stub must write one; `stop` sets `autoUnread` asynchronously (a synchronous
  clear is overwritten, making a "not hibernated" arm vacuous); read `hibernatedAt`
  BEFORE any follow-up send (its `ensureSession` clears the chip you are testing).
  Two arms depend on their own fix: `wake_during_teardown` needs #124's
  identity-guarded `sessions.delete` in `consume()`'s finally and `sdkStop` (unguarded,
  the old teardown evicts the successor, so the next send spawns a 2nd CLI on the same
  transcript — on master since af5c6a7e); `hibernate_exit1` needs the **`hibernating`
  marker**: the sweep calls `sdkStopIfLive(ws.id, { hibernate: true })` → `sdkStop` sets
  `session.hibernating` (SESSION-scoped — a successor is a new object and never
  inherits it) → consume()'s catch passes it to `classifyConsumeTermination`, which
  returns `suppress` (after `cleared`/`restartRequested`, before T3's `stopped` and
  `interrupted`). Without it a CLI exiting 1 on graceful close rendered a red error
  row (field: 11/126 real hibernations); T3's `preemptedWhileStopping` only matches
  the synthetic `-1`. Not covered: the `error_during_execution` result path (~3/126).
- **Both knobs are env-injectable, and that is a testability requirement, not a
  convenience.** The cadence is `ORCHESTRA_HIBERNATE_SWEEP_MS`
  (`resolveHibernateSweepMs`, default 5 min, floored at 1s, no disable sentinel
  — disabling is the threshold's job, and two kill switches for one feature can
  disagree). A rig needs a short THRESHOLD *and* a short CADENCE: with only the
  former, the sweep is observable only by waiting out a real 5-minute timer.
  The startup banner prints both as raw ms next to the friendly duration,
  because `formatIdleDuration` renders 5s and 55s identically as "<1m" and so
  cannot confirm an injection took.
- **Veille and the Relance (#427)** — the Veille's Reliquat stop (`veille-reliquats-port.ts` → `killReliquats`) registers what it stops (`relance-stopped.ts` `noteHostStopped`, at the write-ahead point) so the Relance sweep never reads that end as an event: the member is told by the inbox notice and is NOT woken. A Reliquat that ends NATURALLY while its member is idle — even a member already in Veille (its script outlives the stopped session in the kernel scope) — hands the member ONE Relance turn through the Réveil's delivery (`sdkStartAndDeliver`, Admission-gated), which resumes its conversation. Design, gates, traps: `bus.md` § « Relance ». The same delivery (`deliverRelance`) brings a COORDINATOR out of the Veille when its vague is asleep (#428, `bus.md` § « Vague endormie »).
- **The log line** reads `hibernating <name> (<id>) — idle 5m sdk` (+ the Reliquat / fast-Veille
  suffixes). It used to name the KILLED PTY's pid (`… pty pid=12345`); with no agent PTY (#232/#233)
  process death is asserted on the SDK stub's pid (`ps -p`); an absent registry entry or UI text proves only that the
  app's own bookkeeping changed.
- **The sweep NEVER touches disk.** It acts only on state it owns — live
  process/session handles and store fields. `ORCHESTRA_HOME` relocates
  userData/logs/spool but NOT worktrees or scratch dirs, which stay under the
  real `~/.orchestra` alongside every sibling agent — so an fs call in the sweep
  path would be unsafe even to VERIFY on a busy machine. Guarded mechanically by
  `hibernation-no-disk.test.ts` (source-level: no `node:fs`/`child_process`
  import, no mutating fs call, and the activity leaf stays import-free), each
  assertion carrying a positive control and the whole guard mutation-tested.
- **Status is never touched.** A hibernated workspace stays `idle` — that IS its
  state. `hibernatedAt` carries the distinction, for the sidebar chip alone.
- **Last activity** lives in `src/main/hibernation-activity.ts`, a
  DEPENDENCY-FREE leaf: `applyAgentEvent` (activity.ts) stamps `noteActivity`
  for every lifecycle event — the one funnel the spool-tailed hook events pass through — and activity.ts
  cannot import hibernation.ts, which imports pty.ts, which imports activity.ts.
  In-memory only, which is the SAFE direction: after a restart the map is empty
  and the sweep falls back to an app-start floor — bounded below by the
  workspace's own `createdAt` (`idleClockStart`, shared/hibernation.ts, reached only
  via `idleClockOf`, `src/main/idle-clock.ts` — the hibernation sweep AND the liveness roster, #236) — so
  nothing can be hibernated until it has been idle a full threshold *of this run
  and of its own life*. A workspace with `sdkPendingPrompts` (an undelivered
  brief) is never hibernated. (2026-09-30: without the createdAt bound, spawns
  made 2 h after launch slept 1 s in, their brief undelivered.)
- **Restore** rides the paths that already resume: `clearHibernated(id)` is
  called from `ensureSession` (agent-sdk.ts — the single funnel for every SDK
  start/resume/wake, so no restore path can forget it),
  `wakeAgentWithPrompt` (up front — its raw-PTY fallback is gone, #227), and workspace
  ACTIVATION. The renderer reports selection over the new
  `setActiveWorkspace` IPC (`workspaces:setActive`) — both so the sweeper never
  kills the pane under the user's cursor and because activating a hibernated row
  is a restore intent that drops the chip immediately.
- **Not an attention signal.** `computeAttention` (shared/attention.ts) ignores
  `hibernatedAt` entirely, guarded by a regression test — a hibernated agent must
  never fill the Needs-You inbox. The UI is one quiet `.ws-hibernated` "zZ" chip
  on the sidebar row plus a further-dimmed `.ws-dot.hibernated` (an explicit user
  bookmark still wins the dot), with a tooltip aging `hibernatedAt`.

## Removed: the agent terminal (`Terminal.tsx`, deleted in #231)

`Terminal.tsx` (`TerminalView`, the xterm that drove the agent's `claude` TUI) was unmounted by
#230 (ADR 0007) and deleted by #231 with everything only it used: its CSS (`.terminal-pane*`,
`.term-scroll-thumb*`, `.term-boot-*`, `@keyframes term-boot-in`), the `@xterm/addon-unicode11`
dependency (manifest + lockfile; the BUILT bundle already lacked it after #230 — Vite drops an
unimported module — so the bundle check is a re-import guard, not a removal proof) and the preload
wrappers of channels only it called. **#233 deleted the launcher behind them**: the main-process handlers
for the agent-PTY channels (start, repaint, agent stop, clipboard image save), the start / agent-stop preload wrappers
and their `OrchestraAPI` members, the stopped broadcast and the heavy-resume / hasInput logic in the `ptyWrite` handler
(`ptyWrite` is now a plain `writePty`). **Shared channels stay**: `ptyWrite` / `ptyResize` (invoke)
and `onPtyData` / `onPtyExit` / `onPtyRestart` (push), used by Run, nvim and login. Rig arms
`agent_terminal_static` + `agent_terminal_removed` (scripts/e2e-agent-view-removal.mjs) pin the renderer side,
`launcher_removed` / `ready_hook_retired` / `kept_by_content` the main side (below).

## Shared terminal plumbing (Run, nvim, login)

xterm.js with **FitAddon** + **WebLinksAddon** (opens via IPC) in all three; **WebglAddon** (GPU;
disposes on context-loss → DOM fallback) in `RunTerminal` only, which is also the only one themed via
`TERM_THEME` (`src/renderer/term-theme.ts` — app-chrome bg/fg/cursor plus Ghostty's default ANSI-16 palette
(Tomorrow Night); xterm's stock ANSI colors are the legacy VGA set). There is no Unicode11 width
provider any more (it existed to align widths with Claude's Ink TUI, #231).

**Shared write queue — term-write-queue.ts (`src/renderer/`, ~180 lines):**
PTY data reaches xterm through `createTermWriteQueue`, a dependency-free
module (node-testable; seams for RAF/clock injected in tests) used by
RunTerminal.tsx (the agent terminal was its other user). It does three things:
- **RAF-batched writes (the dot-latency fix):** hands xterm at most
  `WRITE_BUDGET_BYTES = 256 KiB` per animation frame, then yields — a big
  tool-dump parsed in one sync tick used to jank the renderer and stall the
  shared IPC channel (the "~10s dot lag"). 256 KiB is tuned (xterm 5.5 +
  WebGL parses ~35–50 MB/s; 64 KiB is slower per-byte, 512 KiB regresses).
- **Atomic ?2026 sync frames (the flicker fix):** built for Claude's TUI, which
  wraps every redraw in `\x1b[?2026h…l`. xterm.js ignores mode 2026, so the queue supplies the
  atomicity: a drain slice never ends inside an open frame — it extends to
  the frame's close, or holds the frame until the close arrives (bounded by
  `SYNC_HOLD_MS = 150` so a lost close can't stall output). Split markers at
  chunk boundaries are held too, so tracking can't be defeated by IPC
  chunking. Kept (and tested) although no agent PTY feeds it any more.
- **Small-chunk fast path (input latency):** a chunk ≤ `FAST_PATH_BYTES = 4
  KiB` arriving with nothing scheduled (a keystroke echo) is written
  immediately instead of waiting up to a frame for the next RAF.

## RunTerminal.tsx (run-script view, ~250 lines)
A plain xterm (5k scrollback, no Unicode11), with the performance path above: WebGL renderer
(context-loss→DOM-fallback guard) and the shared write queue
(`createTermWriteQueue` from `term-write-queue.ts`) — a noisy dev server
can no longer jank the shared IPC channel. Scrollback replay on mount goes
through the same `queue.push` so a big replay is spread across frames too;
`onPtyExit` calls `queue.reset()` so stale output can't bleed into a session
restarted via the Run button. Start/Stop buttons drive a
`<wsId>:run` PTY (`bash -lc <script>` with `$ORCHESTRA_PORT`); Ctrl+C copies if
there's a selection else forwards to the script.

## logger.ts (~320 lines)
Synchronous (`appendFileSync`) lifecycle/error log — low volume at the default
level, so blocking I/O guarantees lines survive a crash. Dual sinks:
`<ORCHESTRA_HOME>/logs/orchestra.log` + platform Electron logs dir; rotate at
5 MB with one `.1` backup. `initLogger` attaches uncaught-exception/rejection
handlers. `revealLogs` opens it in the file manager.

**Levels + `$ORCHESTRA_LOG_LEVEL`.** Five levels
(`trace|debug|info|warn|error`), threshold from the env var, default `info`;
an unknown value warns and falls back to `info` (a typo must never silence the
log). `trace` is the per-event firehose (every IPC call, status transition,
spool event, SDK event); `debug` adds slow-operation and fallback detail. The
instrumentation is compiled in but dormant, so reproducing a bug is
`ORCHESTRA_LOG_LEVEL=trace orchestra` with no rebuild. `isLevelEnabled(level)`
lets a caller skip building an expensive meta payload; `ScopedLogger.traceEnabled()`
lets one take a costlier diagnostic path (git.ts evaluates each merge signal
separately under trace so the log names which one decided the verdict). The
startup banner prints the active level — so an absent line reads as "not
recorded at this level" rather than "the event didn't happen" — plus version,
pid, runtime and home.

**Scopes.** `scoped('pty')` tags every line `[pty]`, `.child('sub')` nests to
`[pty:sub]`. Tags are what make a verbose log greppable (`grep '\[spool\]'`
isolates one subsystem out of an interleaved trace). Live scopes: `activity`,
`pty`, `spool`, `store`, `git`, `sdk`, `ipc`, plus `[renderer] [<scope>]` for
renderer-originated lines.

`ScopedLogger.swallow(what, err)` is the explicit replacement for a silent
`catch {}` — it records at `warn` and continues. `time(what, fn)` brackets an
async op with entry/exit and a duration (or logs the throw with its elapsed
time). Meta formatting surfaces what `.stack` omits: errno fields
(`code`/`syscall`/`path`), `cause` chains, cycle-safe serialization, and a
4000-char clamp so one huge payload can't evict the history around a bug.

### Instrumented seams (added for bug-catching)
- **IPC** (`index.ts` `handle()`): every renderer→main call traced with args;
  calls ≥250 ms logged as `SLOW` at `debug`; failures always log args. Keystroke
  and secret channels are redacted by name (`NO_ARG_LOG`) — timing/counts only.
- **Renderer** (`src/renderer/log.ts`): previously there was **no** persistent
  renderer logging at all. `scoped()` mirrors the main API over the `logs:write`
  IPC into the same file; `installRendererCrashHandlers()` captures `error` and
  `unhandledrejection`; `initRendererLog()` mirrors the backend level via
  `logs:level`, overridable live from DevTools with `window.__orchestraLogLevel`.
  Errors are flattened before the IPC hop (an `Error` structured-clones to `{}`).
  `components/ErrorBoundary.tsx` logs the React **component stack** (which
  `window.onerror` never sees) and renders a readable fallback instead of the
  blank window a render throw otherwise produces.
- **Silent-failure removals:** store load/save (a corrupt `store.json` now logs
  at `error` and is preserved as `.corrupt-<ts>` instead of silently resetting
  all user data), spool read/parse failures, the pty output-drop path (the cause
  of "scattered word" garble), writes to a dead PTY, unhandled agent-event
  types, the events-dir startup wipe (fingerprint of the multi-instance
  stuck-dot bug), and the renderer store's startup fallbacks (which render a
  failed backend call as a legitimately-empty UI section).

## Per-session debug black box — session-debug-log.ts + session-debug-log-fs.ts (#177)

Every LOCAL SDK session — HEADLESS included — writes the CLI's verbose
debug/stderr to its OWN file under `<ORCHESTRA_HOME>/logs/sessions/<wsId>__<ISO-ts>.log`.
`agent-sdk.ts` (`ensureSessionInner`, the sole `query()` launch) mints the path
(`newSessionDebugLogPath`) and sets the SDK `debugFile` option, which the SDK
maps to the CLI `--debug-file <path>` flag — the same surface the #176 rig used;
the arg flows through the keeper spawn to the child. Remote/sandbox is excluded
(its CLI runs in the container, so a host path would resolve there).

**Why a new dir and not `keepers/<wsId>.log`.** The keeper already tees the
child's *bare* stderr into `keepers/<wsId>.log`, but that (a) isn't `--debug`
verbose and (b) is swept when the keeper dies (`listLiveKeepers`) and tied to
workspace lifetime — the exact gap #177 names: the 6 boot-wedged headless
sessions of 2026-09-21 left ZERO autopsiable artifacts. `logs/sessions/` is a
sibling of `orchestra.log`, NOT under the worktree nor `keepers/`, so a capture
**OUTLIVES workspace deletion** — a wedged headless session can be autopsied
after the fleet is cancelled and the workspace is gone. One file PER spawn
(wsId + timestamp), so a resume/restart gets its own file (per-boot granularity).

**Bounded — a black box, not a firehose.** `sweepSessionDebugLogs` runs at every
spawn against `DEFAULT_SESSION_DEBUG_RETENTION` (7-day age, 200 MB total,
500 files — whichever binds first; UNBASELINED named constants). The pure
policy `planSessionDebugLogSweep` (`src/shared/session-debug-log.ts`) evicts
oldest-first on all three axes and NEVER the file the current spawn is about to
write (`keepName`). Gates: `src/shared/session-debug-log.test.ts` (12 pure,
must-DELETE + must-KEEP per cap, each mutant-reddened), `src/main/session-debug-log-wiring.test.ts`
(source-pins the agent-sdk wiring + the SDK's `--debug-file` mapping), and
`pnpm run test:session-debug-log` (`scripts/e2e-session-debug-log.mjs`: drives a
REAL `sdkSend → query()` with a faked CLI that honors `--debug-file` — the file
appears under `logs/sessions/` and old captures rotate; the `appears` arm is the
discriminating must-FAIL — inert on master where no `debugFile` is set).
