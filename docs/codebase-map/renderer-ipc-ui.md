# Main bootstrap, IPC & renderer UI

The Electron main entrypoint, the IPC contract, and the React/Zustand UI.
Files: `src/main/index.ts` (~1136 lines), `src/preload/index.ts`,
`src/shared/ipc.ts`, `src/renderer/` (`App.tsx`, `store.ts`, `chime.ts`,
`debug.ts`, and `components/`).

## Main process — index.ts
Bootstrap order matters; several steps run *before* the window:
- **CLI mode** `:17` — if `cli` is in argv, dynamically import the CLI module and
  exit (never touches GUI/store).
- **Ozone platform** `:36` — decide Wayland vs X11 from `WAYLAND_DISPLAY` vs
  `ELECTRON_OZONE_PLATFORM_HINT`; if mismatched, relaunch (guarded by
  `ORCHESTRA_OZONE_RELAUNCHED`). Fixes HiDPI blur / white-screen on Wayland.
  An AppImage build re-execs `APPIMAGE_PATH` itself rather than using
  `app.relaunch()`, whose relauncher execs only after we exit — by which point
  the FUSE mount is gone.
- **Strip process-local env** `:96` — `stripProcessLocalEnv(process.env)`
  (`src/shared/child-env.ts`) deletes `APPIMAGE`/`APPDIR`/`ARGV0`/`OWD`/
  `ORCHESTRA_OZONE_RELAUNCHED` once the ozone step (their last legitimate
  consumer) is done. Every child — the Run/nvim/login PTYs, per-repo run/setup/archive
  scripts, the SDK subprocess — inherits `process.env` wholesale, and an
  inherited `APPIMAGE` tells a child Electron "you are the packaged app": a
  workspace running `pnpm dev` on Orchestra itself re-exec'd the INSTALLED
  AppImage and exited, so the Run tab silently launched the shipped binary
  instead of the worktree. One choke point covers every present and future
  spawn site. `ORCHESTRA_OZONE` is deliberately KEPT (the user's platform
  choice should apply to a dev build too); `src/main/app-image.ts` captures
  `APPIMAGE` at import time for the two places that still need it (the relaunch
  above, the CLI shim).
  `CHROME_DESKTOP` is the exception: it is Electron's own desktop identity, so main keeps it
  and the child env builders drop it via `childEnv()` (SDK `buildSdkEnv`, local PTYs,
  `scripts.ts`, the keeper) — a Chromium started from an agent with
  `CHROME_DESKTOP=orchestra.desktop` made Orchestra the system default browser.
- **Keyring selection** — after the audio switch, before `ready`: `selectLinuxPasswordStore(...)`
  (`src/main/linux-keyring.ts`, #389) appends `--password-store=gnome-libsecret` when an unlocked
  Secret Service answers on an unrecognised desktop; never in CLI mode; the decision is logged in the
  ready handler, and `reencryptPlaintextSecrets()` runs in the daemon's `hostPostBoot` (#462: the app has no `createMainWindow`). See
  `workspaces.md` § Secrets.
- **Shell env merge** `:95` — `$SHELL -ilc env` (via `shell-env`) so PATH/MCP
  secrets reach agent sessions, terminals and scripts even when launched from a desktop icon.
- **`ORCHESTRA_HOME`** `:128` — relocate userData + events spool (dev isolation);
  must run before `import {store}`.
- **Window** `:253` — 1400×900, `contextIsolation:true`, `nodeIntegration:false`,
  preload. Starts subsystems: hooks server `:292`, events spool `:294`, usage
  pollers `:296`/`:298`; background: orphan prune `:317`, agent resume `:338`,
  base-branch sync, Linear watchers.
- **Renderer/GPU crash recovery** (`installRendererRecovery(win)`, called by `createClientWindow`; #462) — handles two
  distinct "the content area went black" failure modes via a shared
  `guardedReload(why)` helper (log, wait 1s, `webContents.reload()`; main-side
  state — store, PTYs, spool — survives so the UI rehydrates in place):
  - `render-process-gone` — the renderer PROCESS died (OOM SIGKILL, segfault);
    Chromium otherwise leaves its white "sad tab" page until manual relaunch.
  - `child-process-gone` with `type === 'GPU'` (registered inside
    `installRendererRecovery`, torn down on the window's `'closed'`) — the renderer
    survives but every WebGL context is lost at once and the compositor leaves a
    BLACK content surface (window chrome still painted). This is the reported
    "app turns black, must restart" and logs NOTHING under the old handler (no
    process died). Reloading re-establishes the GL contexts.
  - `unresponsive`/`responsive` — logged only (a wedged-but-live renderer also
    paints black; no safe auto-reload, but the log dates the occurrence).
  Shared crash-loop guard: >3 reloads in 60s stops auto-reloading. A SECOND,
  diagnostic-only `app.on('child-process-gone')` outside `installRendererRecovery`
  logs every helper death as a breadcrumb.
  The root stressor — one WebGL context per open workspace — is bounded on the
  renderer side by the mounted-pane LRU cap (see `computeMountedIds` /
  `MAX_MOUNTED_PANES` in App.tsx + `src/shared/mounted-panes.ts`): only the 12
  most-recently-used workspaces keep a `StructuredView` (the Agent view) mounted;
  older ones unmount and cold-boot on reopen. Since #230 no agent xterm is
  mounted at all and #231 deleted the component (`Terminal.tsx`, its CSS, the
  Unicode11 addon), so the cap now bounds DOM/scroll state; the only WebGL
  context left is the Run terminal's.
- **Single-instance lock** `:1011` — second instance `app.exit(0)`; primary
  focuses. Dev `ORCHESTRA_HOME` gets a separate lock so dev+packaged coexist.
- **IPC wrapper** `handle()` `:228` — logs every handler failure with its channel
  name before re-throwing.

IPC handlers: the request/response BODIES live in the shared table
`src/main/api-handlers.ts` (keyed by `OrchestraAPI` member name — repos,
workspaces CRUD, sandbox, PTY (`ptyWrite` / `ptyResize` only — the Run, nvim and login terminals; the
agent-PTY channels (start, repaint, stopped, agent stop, clipboard image save) and their handlers and
preload wrappers were deleted with the launcher, #233), git (stats poll piggybacks merge+branch refresh), scripts, linear, accounts, usage, deps).
index.ts wires the table to its historical channels in one loop over
`METHOD_IPC_CHANNELS` (every registration still goes through the logging
`handle` wrapper); `dialog:pickDir` stays an inline handler. Startup also
wires `startSandboxAutoBackup`, probes dependencies (deps.ts → warning
dialog), and closes all sandbox connections on quit. Main-side modules
broadcast via `platform.broadcast(channel, …)` (the seam) instead of
`webContents.send` — no module takes a `BrowserWindow` parameter anymore.

## IPC contract — preload + ipc.ts
`src/shared/ipc.ts` defines the `OrchestraAPI` interface (the full renderer↔main
contract: repos, linear, accounts, workspaces, PTY, git/diff, scripts, and event
subscriptions). `preload/index.ts` implements it over `ipcRenderer.invoke`/`on`
and exposes it as `window.orchestra` via `contextBridge`. Event listeners return
an unsubscribe fn and adapt Electron's `(event, …args)` to `(…args)`. Push
channels include `workspace:update`, `agent:finished`, `agent:needsInput`,
`agent:tool`, `agent:context`, `repo:syncState`, `usage:update`,
`accounts:usageUpdate`, `accounts:workspaceAccounts`, `repos:update`,
`sandbox:control` (cross-machine ownership broadcasts), and `human-gates:update`
(#161 — the open human-directed decision gates, rebuilt from the bus DB), and `pause:update` (#257 — the whole fleet-Pause overview, rebuilt from the bus; the `pause:*` write channels are registered by `src/main/pause-ui-host.ts`, NOT through the read-only bus-pane registrar).

`blocNav:*` (#416 — a Bloc HTML's navigation confirmation: push `blocNav:request`, pull `blocNav:pending`, `blocNav:answer(id, confirmed)`; registered by `registerBlocNavigationIpc()` in `src/main/bloc-html-guard.ts`, sender-checked to the top frame, answered by id never by URL; see `structured-agent-view.md` § Bloc HTML).

`secrets:state` (`getSecretsState`, #389) answers `SecretsState` — whether the platform can encrypt now, the
selected backend, the plaintext / ciphertext entry counts and why the backend was chosen (`selectionReason`); the Settings dialogs that hold a secret render
`SecretsNotice` from it (the Linear key and Accounts dialogs; #400's profils navigateur reuse `useSecretsState`).

## Renderer state — store.ts (Zustand, ~479 lines)
Single source of truth; **atomic selectors** so high-frequency events
(`agent:tool`, `repo:syncState`) don't re-render unrelated components. State:
`repos`, `workspaces`, `accounts`, `globalUsage`, and per-workspace derived maps
`sizes` (+`sizesExclusive`: btrfs reclaimable-bytes vs apparent-`du`
flag — read only by the Resources page, which is also the only thing that
polls it; the sidebar has no size badge)/`linear`/`tools`/`contextTokens`/`repoSync`/`accountUsage`/
`workspaceAccounts`, plus UI (`activeId`, `openHistory`, `view`, `loaded`).
`openHistory` is a session-only most-recently-opened-first stack of workspace
ids (pushed in `setActive` via `pushHistory`); when the active workspace
disappears (archive/delete/`onWorkspace(s)Removed`), the fallback selection uses
`pickFallbackActive` (`active-fallback.ts`, pure + node-tested) to reopen the
*previous* workspace instead of snapping to the first sidebar row. The open workspace survives a restart: a store subscription writes each new `activeId` to localStorage (`orchestra:lastActiveWorkspace`, `last-active-pref.ts`, pure + node-tested) and `load()` reopens it through `pickInitialActive` (saved id while it exists and is not archived, else the first non-archived row; built-app rig `scripts/e2e-reopen-last-workspace.sh <app-dir>`, two boots over one scratch home). `load()` `:115`
hydrates in parallel and seeds context badges from persisted `contextTokens`.
**Diff-stats poll asks only what can move (2026-12-15):** its counts are shown nowhere since 2026-12-23 and dropped, but it must stay: `getDiffStats` is what makes main re-read each worktree's merge state and out-of-band branch renames. `refreshAllStats` (8 s) asks a workspace through `pickStatsIds` (`src/shared/stats-poll.ts`, test `stats-poll.test.ts`): every poll when not idle or its status changed, else every 2 min. Each ask costs the host ~4 `git` spawns (`getDiffStats` + the merge-state / branch-name piggyback); asking all 128 rows every 8 s measured ~60 git/s and 20 points of the daemon's main-thread CPU in `spawn`.

Refreshers (`refreshAllStats`/`Sizes`/`Tickets`) are driven
by **visibility-aware polls** and commit once. Live event subscriptions `:381+`
patch state (note `onWorkspaceUpdate` merges to avoid clobbering a local create).

**Removed-id tombstone (#205):** both
removal handlers record ids in `removed-workspaces.ts`, and the update handler
drops any `workspace:update` for a recorded id — it UPSERTS unknown ids, so a
stale update after `workspace:removed` would otherwise paint a ghost row.

`agentSessions: Record<wsId, AgentSession>` holds the folded structured-agent-view
state (Claude Agent SDK). The `agent:event` channel is the app's **hottest** —
streaming token deltas — so the `onAgentEvent` subscription does **not** setState
per event: it pushes into a module-scope **RAF-batched queue**
(`agent-event-queue.ts`, pure + node-tested) that coalesces a frame's events and
folds them via pure `foldEvents` (`src/shared/agent-events.ts`) in one commit.
`__injectAgentEvent(wsId, event)` is a dev/verifier seam routing a synthetic event
through the same fold path. `view` union includes `'structured'`; sessions are
pruned in `onWorkspaceRemoved`/`onWorkspacesRemoved` alongside `contextTokens`.

## StructuredView.tsx — structured agent view (renderer skeleton)
Container for the SDK-driven agent view, kept **always-mounted per workspace**
(hidden via `.av-view`/`.active` when inactive) so folded session + scroll
survive tab switches. A **virtualized** (windowed, measured-height + overscan)
message list reads `store.agentSessions[wsId]`; a composer calls
`agentSdkSend` (which **lazily starts** the session — no separate start IPC; `ensureSessionInner` first adopts a legacy terminal-only workspace's terminal transcript, whichever action starts the session, #230);
`agentSdkInterrupt` wires the Stop button. Message/tool/permission bodies are
**placeholder slots** (extension points): message+tool bubbles, permission
dialog, and the model/mode/turn-footer controls are filled by later swarm
agents. All classes are `av-*`-prefixed; structural defaults live in
`agent-view.css` (design system owned separately).

## App.tsx (~606 lines)

### The pane height chain is load-bearing — don't "tidy" it
`.app` → `.main` → `.pane-row` → `.pane` must each stay height-constrained, or
scroll containers inside a pane silently stop scrolling. Two declarations do the
work, and BOTH are guarded by `src/renderer/pane-scroll-chain.test.ts`:
`.app { grid-template-rows: minmax(0, 1fr) }` (styles.css:~534) and
`.main { min-height: 0 }` (styles.css:~2709, the same declaration `.sidebar`
carries — they are the two grid items, and it is redundant on neither).

Why: `.app` is a `height: 100vh` grid whose single row was implicit, i.e. `auto`,
i.e. **sized from its items' content**. A grid item without `min-height: 0` has
an automatic minimum size of its content's height, so a pane taller than the
window grew the ROW past 100vh — `.app` itself kept `height: 100vh` and merely
overflowed, invisibly, because `#root` is `overflow: hidden`. `.pane-row`/`.pane`
then faithfully divided up an already-oversized box and `.diff-scroll` ended with
`clientHeight === scrollHeight`. Measured in the real app: `.main` 3789px in a
971px viewport, diff unscrollable; with the fix, 971px and it scrolls.

This hid for a long time because **the workspace panes (`.av-view`, and the then-mounted
`.terminal-pane`, deleted in #231) are
`position: absolute; inset: 0`** and contribute ZERO intrinsic height — DiffPane
(`.pane.diff-pane`, in normal flow) was the first pane whose content is
arbitrarily tall. Note `overflow: hidden` on `.pane` does NOT fix this: overflow
does not change a box's intrinsic contribution to grid track sizing.

Grid layout `[sidebar | resizer | main]` + `DialogHost`. Hosts the app's first
GLOBAL shortcut: **Ctrl/Cmd+J toggles the Jump Palette**
(`components/JumpPalette.tsx` — fuzzy jump across live workspaces, recents-first
on empty query via `openHistory`, ranking in the pure `shared/jump-rank.ts`).
The capture-phase window listener deliberately ignores plain Ctrl+J while focus
is inside an xterm (the terminal owns `^J` = LF); Ctrl+Shift+J works from
anywhere, terminals included. Persists sidebar/nvim
widths to localStorage; resizes via rAF. `startVisiblePoll` runs a fn on an
interval but **stops when the document is hidden** (re-fires on visible) — this
is what pauses git/gh/du/Linear polling when minimized. Toolbar is grouped by
function: the base→feature branch chip (with `BranchPicker`) on the left, then
a **views group** (`.toolbar-views`: **Agent · Run · Diff** tabs, Agent first — the
first tab is the Agent view (`view === 'structured'`, identifier kept per ADR 0007) —
+ the nvim pane-toggle), a hairline `.toolbar-sep`, and an **actions group**
(`.toolbar-actions`: restart-agent, run play/stop, and the `PR #N` link as the
rightmost button — rendered ONLY when the workspace has an open PR; there is no
"Open PR" create button and no unpushed-commits primed state, #229).
**Tab availability by kind** (`isScratch = isScratchLike(active)`, true for
BOTH scratch and orchestrator): the **Agent** tab shows for EVERY kind —
the SDK path is kind-agnostic (agent-sdk.ts appends the
`ORCHESTRATOR_BRIEF` for orchestrators), so scratch and orchestrator sessions get
the Agent view too. Only the **git-only** surfaces are gated off for
scratch-like: the **Run** and **Diff** tabs, the run button, the PR link. The
force-view effect (`App.tsx`) redirects `view === 'run'` / `'diff'` to the Agent view
on a scratch-like session (not from `structured`, which is always valid) — it used to
fall back to the terminal, which started an agent PTY next to the SDK session (#230).
`store.view` is `'structured' | 'run' | 'diff'` and starts as `'structured'`; the
removed "Default agent view" setting's `localStorage` key (`orchestra:defaultAgentView`)
is never read. Each `StructuredView` for the **12 most-recently-used** workspaces is
kept mounted (preserves the structured scroll offset across switches), capped by the
LRU `computeMountedIds` / `MAX_MOUNTED_PANES`; older panes unmount and cold-boot on
reopen. StructuredView panes mount for every mounted workspace regardless of kind; Run
and Diff mount only when selected.

## Sidebar.tsx (~2700 lines — the big one)
Workspace list with orchestrator nesting, drag-reorder, archive, delete.
- **Orca look (2026-10-31, layout "C" + glyph set "G2")** — research `docs/research/orca-sidebar-ui.md`,
  `orca-agent-rows-status.md`, `orca-coordinator-worker-semantics.md`; the picked prototype (all variants, switcher,
  states gallery) is kept on branch `prototype/sidebar-orca`. Styles in `src/renderer/sidebar-orca.css` (loaded after
  styles.css, overrides its older sidebar rules): a `#171b21` surface — one step below the Agent view canvas
  (`--av-surface #1a1f26`), same hue (Orca's neutral `#2a2a2a` clashed with it; round 2 on branch
  `prototype/sidebar-orca-2`) — 12px semibold sticky section headers **in the repo's colour** plus a 2px rail of that
  colour down each repo section (`--repo-color` set on `.repo-section`, `repoColor` by registered-repo position),
  **title-only rows** (the status note moved into the name tooltip via `withStatusNote`;
  context-size + account badges hidden on rows), 18px tree step with a rail + tick.
- **Adjustable density** (round 3, branch `prototype/sidebar-orca-3`): the header's **« Aa »** button opens
  `components/SidebarAppearanceSettings.tsx` — sliders for text size (10–14px), row height (20–36px), gap (0–8px), live,
  Reset to `DEFAULT_DENSITY` (11.5 / 28 / 2). State + persistence in `src/renderer/sidebar-density.ts`
  (localStorage `orchestra.sidebarDensity`, clamped/snapped by `normalizeDensity`, `useSidebarDensity`); applied as
  inline `--sb-font` / `--sb-row-h` / `--sb-row-gap` / `--sb-head-font` on the aside (`densityVars`, the row never
  shorter than its text line), read by `sidebar-orca.css`.
  Pure logic in `src/renderer/sidebar-tree.ts` (+ test): `isFolded`, `rollupStatus`/`rollupTitle`, `hiddenDotKind`,
  `repoColor`.
- **Selection drives folding** (`Sidebar.tsx:813`, `sidebar-tree.ts:27`): the path root → selected row and the
  selected row's whole subtree unfold, every other spawn subtree folds; a chevron click flips one row until the
  selection changes (`foldToggles`). Folded rows stay MOUNTED with `.ws-folded` + `inert` so height animates (240ms,
  `interpolate-size`). `rowTreeClass` (`:1423`) marks every row of the selected row's tree `.ws-in-selected-tree`.
- **Row name + ticket rows** — `components/SpaceName.tsx`, `space-name.css`, rules in `src/shared/space-name.ts` (workspaces.md § Branch
  management). A row reads: rôle word (colour = its family) + nom d'espace + ticket; double-click edits the nom d'espace, the branch stays (it is in
  the tooltip). Under one parent the rows are in `orderByTicket` order (`buildSpawnForest`), and a running ticket has no
  header: its first row carries name + ticket (`.ticket-first`), the next ones only their rôle and what that name does not say (`ticketRow`), so a new
  agent adds a row and changes no other. A ticket the Boucle merged folds to its `TicketHeader` (`✓` in the dot's column, name, « fusionné »; same box as a row; click = its agents): the merged ids
  come from the row's own phase poll (`BouclePhaseNote onMerged` ← `BouclePhase.merged`). A merged fold opens by itself around the active row.
  A row nobody named says only its rôle under its ticket's name (`rowName`), and a follow-up's ticket column reads the ticket it corrects (`ticketText`: `1075-op3` → `#1075`).
- **One selection frame** — `components/SelectionFrame.tsx`: an absolutely-positioned rounded surface inside
  `.ws-list` wrapping the selected tree (or the selected row alone); re-measured on every render, eased in JS on a
  selection change toward the END-STATE rect (row transitions fast-forwarded for one sync measure — aiming at the
  live mid-fold rect overshot 37–100px). Rows drop their own active surface. It covers a merged ticket's header too, and
  follows a row's note line (the Boucle's phase) that appears with no sidebar render.
- **Coordinator rollup** — a row with descendants shows the most urgent of itself + its subtree, Orca precedence
  question > error > running (`rollupStatus`); the tooltip says where it comes from ("— 2 spawned agents running").
  Its own unseen-done bell wins. Children (depth > 0) render `size="sm"`, never the unseen-done bell (root-only, see
  `notify-scope.ts` in activity-pty-terminal.md), and grey when they never ran a turn (`neverRan`).
- **Header**: title + three quiet icon buttons (help / sound / accounts) and a
  single accent-tinted **“+ New” menu** (`.new-menu`) holding the three session
  kinds (repo workspace / scratch / orchestrator) — replaces the old trio of
  labeled header buttons; closes on outside click or Escape. Section headers
  keep per-kind `+` shortcuts.
- **Footer strip** (bottom of the aside, in order): env notices →
  `InsightsSection` row → `UsageBars` (a single compact `.usage-strip` row —
  login label + 5h/7d/Fable cells, per-account breakdown on the hover panel) →
  an icon-only `.sidebar-footer` (Resources toggle, GitHub, Logs, Linear behind
  tooltips) + version.
- **Styling**: quiet glyph buttons all share one `.icon-btn` recipe in
  styles.css (header icons, `.ws-icon-btn` row actions, `.repo-scripts-btn`,
  overlay close ×'s).
- **Hover actions float, they don't reserve width.** A workspace row's actions
  (unread / sandbox import-eject / archive) live in `.ws-row-actions` and a repo
  header's gear+GitHub in `.repo-header-tools` — both `position:absolute`
  `z-index:3` pills (`border-radius:999px`, `--bg-4`, drop shadow) revealed by
  `:hover`/`:focus-within` on the row/header. They are OUT of flow on purpose:
  when these buttons sat in the flex row at `opacity:0` they still consumed
  ~66px (rows) / ~44px (headers) at rest, which read as a permanent dead gap to
  the right of every branch name and between a repo's count and its `+`.
  `.ws-item` is `position:relative` to anchor its pill. Archived rows
  deliberately render their buttons OUTSIDE the pill (inline, always visible) —
  that list is the delete-candidates view.
- **SpawnForest** models orchestrator→children (`childrenOf`, `roots`,
  `rootOf`); `TreeRow = {ws, depth}`.
- Sections: orchestrator trees (top) → scratch trees → repo groups (git
  workspaces threaded as spawn trees) → archived (collapsible, multi-select
  delete). Collapse + dismissed env-notices persist to localStorage. The
  Orchestrators and Scratch sections are both spawn trees of their ROOTS
  (orchestrator-kind / scratch-kind forest roots + `flattenSubtree`), rendered
  by the shared `renderSpawnTreeRows` helper — so an agent spawned FROM a plain
  scratch session nests indented under it (it has a live parent, so it's not a
  forest root and repo sections never see it). Both section count badges show
  root count, not total rows.
- **Repos with no agent row** fold into one « N other repos » line under the sections (`components/EmptyReposFold.tsx`,
  `splitEmptyRepos` in `sidebar-tree.ts`; variants kept on branch `prototype/empty-repos`): opened rows carry GitHub / gear /
  `+` (right-click = base branch) and « N nested » = agents of that repo shown under a parent in another section. Open
  state in localStorage `orchestra.emptyReposOpen`; adding a repo opens it. No row in ANY repo ⇒ every repo keeps its section.
- **Subtree collapse** (orchestrator + scratch sections + repo sections): any row with spawned
  children gets a **right-aligned** chevron (`.ws-chevron`, `ChevronIcon`); folding is driven by the selection
  (see "Selection drives folding" above — the old persisted `orchestra.collapsedOrchestrators` set is no longer
  read). A collapsed row shows a `.ws-hidden-count` pill: one state dot per hidden agent (`HiddenAgentsDots`,
  first 5, `hiddenDotKind`) + the count; an EXPANDED row shows no agent count at all.
  The chevron is rendered ONLY on rows that have children and lives at the row's
  right edge, so no left gutter is reserved on leaf rows; `.ws-row-actions`
  shifts to `right: 26px` on such rows (`.ws-item:has(.ws-chevron)`) so the
  hover strip does not cover it.
- **Row actions float OUTSIDE the sidebar** (`components/RowActionsPopover.tsx`).
  Bookmark/archive/delete/sandbox buttons render in a PORTAL to `<body>`,
  `position: fixed`, anchored to the hovered row's measured rect and offset past
  the sidebar's right edge. They used to be an absolutely-positioned strip
  inside the row, sitting on top of the row's own clickable content (account
  badge, chevron) — reaching for a badge could hit Delete. A
  portal is required, not stylistic: `.ws-list` scrolls (clips) and `.app` is a
  grid, so in-row layout cannot paint past the sidebar. `useRowActionsPopover`
  holds hover intent — a ~220ms close delay so the pointer can cross the gap,
  cancelled when it lands on the popover; `.ws-list`'s `onScroll` hides it
  immediately since the anchor rect goes stale. ARCHIVED rows keep the old
  inline `.ws-row-actions` strip (that list is the delete-candidates view).
- **Child rows hide a login that matches their parent's**
  (`WorkspaceRowAccountBadge` + `useInheritsParentAccount`, AccountBadge.tsx).
  A child inherits its parent's account unless migrated, so repeating it on
  every nested row is noise; it reappears the moment it DIFFERS. Both sides
  resolve `accountId ?? null` the same way the badge does — `null` means "the
  default login" and is a real comparable value, so comparing the raw store
  field would make an unpinned child look different from an unpinned parent.
- **`LinearIcon` is Linear's real mark** — the four-band sliced disc (path from
  simple-icons), NOT the rotated square it used to be. It is a FILLED path, so
  it deliberately does not spread `ICON_PROPS` (`fill: none` + stroke would
  outline each band or render nothing). Used by the Tickets section + settings.
- **Row tooltip shows `ex-<previous name>` (#384).** The `ws-name` `title` on BOTH row render paths (pinned spawn trees, repo sections) goes through the one helper `withExLabel(title, w.formerBranch)` (`shared/former-branch.ts`): the existing "(locked)" / "double-click to rename" text is kept and ` · ex-<previous>` appended only for a renamed workspace (`former-branch-wiring.test.ts` pins both call sites). The archived-row `.ws-name` (a third render path) gets a `title` ONLY for a renamed workspace — an unrenamed archived row keeps its DOM unchanged. The mobile list and the structured-view header title still show the bare branch (out of #384's scope).
- **`.ws-name` has a `min-width` floor** (7.5em, 5em under 1100px). With enough
  badges the branch name was shrinking to ~40px — a couple of characters, i.e.
  an unidentifiable row. The floor makes the BADGES yield space first; they are
  fixed-size marks that survive being pushed out of view better than a nameless
  row does.
- **No PR / Linear / release / agent-count badges on sidebar rows**, and no
  toolbar `PR #N` button (removed 2026-10-26, user ask: clutter) — with the
  whole PR / release / Linear-link pipeline behind them (no `gh` PR or release
  calls, no `orchestra link`). Rig: `scripts/e2e-sidebar-orca-drive.sh` (absorbed the declutter drive).
- **The row's right edge is two columns (2026-12-23, user ask): running scripts `›_ N`, then the ticket** — `RowRight` (`SpaceName.tsx`,
  CSS `.row-right` in `space-name.css`), the LAST item of the name row on both render paths. A row with no ticket keeps no room for
  one: its scripts sit at the edge. A row with neither gives the whole width to its name. No `+/−`, no unpushed `↑N`, no `CI ✗` (all removed the same day; prototype and the
  variants tried: branch `prototype/row-right`).
- **Row layout is a single 24px line.** Name, badges, context and account all
  share one line, with metadata right-aligned. `.ws-pills` was previously
  `flex-basis: 100%`, which inside a `flex-wrap: wrap` row ALWAYS starts a new
  flex line — that one declaration made every git-backed child ~42px. Both the
  name row and the pills strip are now `nowrap`, so a long branch ellipsises
  rather than pushing badges to a second line. Rows carrying a
  `.ws-status-note` are the deliberate exception (two stacked lines,
  `.ws-item:has(.ws-status-note)` top-aligns the glyph).
- **Nesting**: 18px per level + a 1px rail and tick per child (`sidebar-orca.css`, Orca's agent sub-tree).
  `.ws-item.ws-child` uses `calc(12px + min(var(--ws-depth,1), 3) * 18px)`: the `min()` CLAMPS at
  depth 3 because `flattenSubtree` imposes no depth limit and an unclamped ramp
  runs the branch name off the edge on a deep sub-orchestrator chain.
- **Status glyphs** — `components/WorkspaceStatusGlyph.tsx`, its own module so
  the five surfaces can share it without importing 100KB of `Sidebar.tsx` (and
  so it renders in a test without dragging in xterm + the IPC bridge). Outlined
  Orca's StatusIndicator set (G2, 2026-10-31): green 8px dot (idle), orange-500 `message-circle-question`
  (waiting, `--glyph-question`), a 6px red dot (error — was a circle-x; smaller than the idle dot so size+shape
  still separate it), an 8px yellow ring spinner turning 1/s in 12 steps (running, `.ws-glyph-spin`,
  compositor-only), amber filled bell (unseen-done), grey dot (stopped/hibernated); manual unread tints amber.
  Shape + colour is two channels, so "done" vs "needs you" survives colour-blindness. A hibernated row NEVER spins even when its recorded
  status is `running`. `statusGlyphTitle()` ships alongside so no two surfaces
  describe the same state differently. Branch selection is pinned by
  `src/renderer/workspace-status-glyph.test.ts`; the CSS half needs a real drive.
  Used by: sidebar rows (both paths), `JumpPalette`,
  `ResourcesView` (agent rows + login sessions). An optional `size="sm"` prop
  drops it to 10px (6px spinner/dots) — the spawned-child size; `neverRan` greys an idle child that never ran.
- **`.ws-dot` survives for ARCHIVED sidebar rows only**, and that is semantic,
  not leftover: an archived workspace has no live agent, so its `status` is a
  frozen pre-archive value — a green check-ring would assert a successful finish
  the data cannot support, where a neutral dot correctly reads as "inert". Same
  reasoning as the hibernated branch inside the glyph. Do not "finish the
  migration" by converting it.
- **Host grouping**: within a repo, rows bucket per machine/sandbox node via
  `host-grouping.ts` `groupByHost` (returns null when all-local → flat list
  byte-identical to pre-sandbox); collapsible `.host-group-header` per node.
- Drag-reorder for workspaces and repos (`reorderWorkspaces`/`reorderRepos`).
- **DnD drop targets are a SHARED PURE MODULE — `src/shared/dnd-drop-target.ts`
  (issue #38).** `dropRepo?.path === repoPath` reads as null-safe and is not:
  `?.` on a null object yields `undefined`, so an `undefined` right-hand side
  makes the comparison TRUE and the ternary arm dereferences null, throwing
  `TypeError: Cannot read properties of null (reading 'pos')`. React's error
  boundary catches it, so the whole app renders "Something broke in the UI"
  instead of a sidebar. The right side reached `undefined` because `Workspace`
  is deserialized from `store.json` with **no runtime validation** — `repoPath:
  string` is a claim about writers, not a guarantee about readers.
  There were **four** sites of this shape, and guarding them individually was
  tried first and rejected in review: two were missed, and nothing in a `.tsx`
  render body is reachable from `pnpm run test` (it strips types but does not
  transform JSX; there is no jsdom/testing-library/vitest), so the first gate
  reconstructed the buggy expression as literals and passed on broken code.
  All four now route through the shared module:
  `matchesDropTarget` (`!== null` before any `.pos`, and an `undefined` key
  never matches), `dropTargetClass` (the class modifier), `nextDropTarget` (the
  `onDragOver` updater, preserving object identity so a dragover does not
  re-render the sidebar every pixel). Call sites: `Sidebar.tsx:1941` (repo
  class), `:2169` (workspace class), `:1956` and `:2269` (the two updaters);
  state is `DropTarget<string>` at `:930`/`:938`. Gates:
  `src/shared/dnd-drop-target.test.ts` binds to the real functions, and
  `scripts/sidebar-boot-render-smoke.mjs` asserts the **compiled bundle** still
  contains the guard shape and no `?.`-equality shorthand — so reverting the
  render site fails a gate (it did not before).
- **The repo-less bucket (`repoPath === ''`) is FIRST-CLASS, with only its
  REPO-SCOPED affordances removed.** No-repo workspaces are a real, common state
  (several live ones on this machine), not a corrupt edge case — so the section
  renders, and its workspace ROWS stay fully clickable/openable. Hiding the
  section was considered and REJECTED: a user must always be able to reach their
  workspace. Measured on the built app (trusted `Input.dispatchMouseEvent`, with
  selection first moved OFF the row so the click is a real transition and not a
  vacuous no-op): row `pointerEvents:auto`, `cursor:pointer`, click re-selects it
  and the pane opens; the row keeps its own workspace-scoped actions. What is
  removed is only what a repo-less section cannot honour —
  `repoSectionKeyOf` (`orchestrator-repo-grouping.ts:59`) returns `?? null` and
  `groupRootsByRepo` (`Sidebar.tsx:768`) collapses to `?? ''`, so a malformed
  record groups under the empty key; `repoLabel` (`:1448`) names it **"No
  repo"** rather than rendering a blank header — the row must stay visible,
  since silently dropping a workspace is the worse failure. Its `+` and gear
  buttons are **suppressed**: with `repoPath: ''` the `+` called
  `createWorkspace({repoPath:''})` → `createWorktree('')` → `simpleGit('')`,
  and simple-git does **not** reject an empty baseDir — it falls back to
  `process.cwd()` (measured), so the click could create a real branch and
  worktree in whatever repo the app was launched from. The gear was separately
  dead (its modal is gated on a truthy `repoPath`). The durable guard is in the
  main process: `createWorkspace` (`workspaces.ts:369`) throws on a falsy
  `repoPath`, covering every caller including IPC, not just this UI.
- **Status note**: the agent-authored one-liner (`orchestra workspace status` →
  `Workspace.statusText`) renders as a muted single-line `.ws-status-note`
  under the branch name on both the scratch/orchestrator and repo row
  templates; the tooltip (`statusNoteTitle`) carries the full text plus
  freshness ("updated 3m ago"). Absent field → no extra line.
- Row actions: rename branch (inline), unread bookmark toggle (`UnreadToggle`
  → store `setUnread` → IPC `workspaces:setUnread`; sets `ws.markedUnread`,
  shown by turning the leading status glyph accent-blue (`.ws-glyph.unread`,
  overrides the status colour; name brightens but is NOT bolded — emphasis is
  carried by colour, since weight-700 rows made the whole list read as
  shouting), auto-cleared by the store's
  `setActive` when the user next selects the row), archive/unarchive, delete
  (confirm + bulk progress), switch branch (`BranchPicker`), setup gear
  (`RepoScriptsModal`), ☁↑ import-to-sandbox (`onImportToSandbox` `:800`,
  endpoint prompt) / ☁↓ eject (`onEjectFromSandbox` `:823`) — one or the other
  by `w.host`.
- Env notices come from `getEnvStatus` (`EnvStatusItem`) —
  generic so new integration checks need no renderer change.

## Other components
- **Vague endormie mark** (#429, spec #426, prototype variant A on branch `prototype/vague-endormie`; detection + the human step's timing are `bus.md` § « Vague endormie ») — the app, never a conversation, tells the human that a vague is asleep: on the COORDINATOR's own row (so a vague folded in the sidebar still shows it) `VagueRowBadge` draws the « ☾ endormie » pill on the name line and `VagueRowNote` the sub-line « depuis HH:MM · N tâche(s) en attente » (local time) + a **Relancer** button (`window.orchestra.relanceVague(runId)`; drawn only when `mark.canRelance` — never for a coordinator without a parent, whose conversation is the human's; its click is `stopPropagation`ed so it does not select the row; the host's answer shows inline: Relancé / Démarrage en cours… / Mémoire basse / Échec). The vague's other rows get `vague-dim` (opacity .5, `vagueDimClass` in the SAME two `.ws-item` render paths as `pauseDimClass`); the coordinator row stays full strength. State = store slice `vagueMarks` (`{rev, marks[]}`: boot pull `vague:marks`, push `vague:update`, replaced wholesale, later `rev` wins) — so the mark survives an app restart and a renderer reload; it disappears as soon as a member's turn starts (a click on the sleeping workspace does not end it). Components `VagueMark.tsx`, styles `vague-endormie.css` (own sheet, imported by `main.tsx`). **Settings:** the `☾` header button opens `VagueEndormieSettings.tsx` — « Déclarée endormie après » (default 10 min) and « Vous prévenir après » (15 min), whole minutes 1…1440, committed on blur / Enter, refused inline otherwise, applied at once (read per sweep pass, no restart); IPC `settings:vagueDelays` / `settings:setVagueDelays`. Rig: `pnpm run test:vague-human` (`scripts/e2e-vague-human.{sh,mjs}`: real Settings dialog, real sweep, restart, resume through the spool, a must-FAIL copy; DOM + yellow-pixel probe + screenshots).
- **BlocHtmlSettings.tsx** (#418) — the Bloc HTML switch (ADR 0011): one `role="switch"` row in a modal behind the `</>` icon of the sidebar header
  (`[data-bloc-html-open]`; the switch is `[data-bloc-html-switch]`, `data-live-state=ON|OFF`). Persisted by `setBlocHtmlEnabled` → `settings:setBlocHtmlEnabled`
  → `src/main/bloc-html-setting.ts` → `store.blocHtmlEnabled` (absent ⇒ ON, only a literal `false` is OFF: `shared/bloc-html-setting.ts`). The renderer keeps the
  host's echo in `store.blocHtmlEnabled` (false until the boot read `blocHtmlEnabled` answers, and when it fails — no model HTML renders on a guess), so every bloc on
  screen flips to a code block at once, no restart. Main/server seam FI-2: `isBlocHtmlEnabled()` (`src/main/bloc-html-setting.ts`; a throwing read answers OFF).
  The instruction half is in `hooks-cli-socket.md` (`bloc-html-instruction.sh`). Built-app drive: `pnpm run test:bloc-html-setting` (`scripts/e2e-bloc-html-setting.{sh,mjs}`): dialog default/persist/restart, a replayed reply flipped ON→OFF→ON in one page (frame ↔ code block, same pid), and the must-FAIL copy whose hook ignores the setting.
- **BrowserSettings.tsx** (#400) — Settings > Browser: the profils navigateur (create / rename / delete + the ALWAYS-on "stored unencrypted on disk" warning —
  a constant (`PROFILE_AT_REST_WARNING`), no keyring state involved), a modal behind the globe icon of the sidebar header (`[data-bp-open]`). Open state = `store.browserSettingsOpen` /
  `setBrowserSettingsOpen` (not Sidebar-local: the browser panel's "Manage profiles…" opens it too). Mounted by `Sidebar.tsx`. See
  `browser-panel.md` § Profils navigateur.
- **SecretsNotice.tsx** (#389) — `useSecretsState()` (one `getSecretsState()` per mount; `null` until it
  answers) and `<SecretsNotice state?>`: a yellow `.secrets-notice[data-secrets-notice=unencrypted|unreadable]`
  row rendered ONLY when the platform cannot encrypt (text from `shared/secrets-state.ts`
  `secretsNotice`). Mounted in `LinearSettings` (which no longer claims "stored encrypted" unless the state
  says so) and `AccountsSettings`.
- **DiffPane.tsx — the Diff review pane.** Replaces the removed Monaco-based
  `DiffView.tsx` (Monaco was the heaviest thing the agent view mounted and drove
  the GPU-crash black screen). **Do not reintroduce Monaco here**: this renders
  plain DOM from raw patch text parsed by `src/shared/diff-hunks.ts`.
  - Tab lives in App.tsx's `toolbar-views`, gated `!isScratch` exactly like Run
    (scratch/orchestrator are repo-less); the same effect drops `view` back to
    `terminal` when switching to such a session. Mounted only while selected —
    unlike the terminals, it holds no scrollback and refetches on activation.
  - Two scopes toggled in the pane header: **Uncommitted** (`getRawDiff`) and
    **vs base** (`getBranchDiff`, three-dot). Fetches on activation/scope change
    only — never polled, since a diff reflowing under the reader mid-review is
    worse than a stale one; Refresh is the explicit resync.
  - **Selective staging** (uncommitted scope only): per-hunk + tri-state
    per-file checkboxes → `buildPatch` → `applyReviewPatch`. Hunk ids derive
    from header offsets, so a refetch prunes any selection that no longer
    resolves rather than carrying stale ids into a patch build.
  - **Line annotations**: gutter click opens a markdown box (Cmd/Ctrl+Enter
    saves, Esc cancels); one "Send to agent" composes them via
    `composeRevisionPrompt` into a single file:line-anchored revision prompt.
    State is component-local, so it resets on tab-away (V1 scope).
  - Virtualizes above 600 rows at a fixed 18px row height — `ROW_H` **must**
    match `.diff-line`'s CSS height. Word wrap makes rows variable-height, which
    fixed-height windowing cannot position, so wrap disables virtualization.
  - Change size also still shows as `+N −M` sidebar badges (separate
    `getDiffStats` poll). The older `getDiff` (content pairs, `git:diff`)
    remains an `ExtraApiMethods` entry with no renderer caller.
- **BranchPicker.tsx** — toolbar branch-switch dropdown, fetches `listBranches`,
  current branch first. Its searchable list is the exported
  `BranchPopoverPanel`, reused by every branch-choosing surface.
- **NewWorkspaceBranchPopover.tsx** — right-click on a repo's sidebar "+"
  opens this portal'd `BranchPopoverPanel` (fixed viewport coords — escapes the
  sidebar's overflow clip + backdrop-filter containing block) to create a
  workspace from a chosen base branch (`createWorkspace({repoPath, baseBranch})`;
  plain click keeps the repo's default). Branches come from
  `repos:listBranches` (by repo path, unlike `git:listBranches` by ws id).
- **NvimView.tsx** — same xterm pattern for a `<wsId>:nvim` PTY (`nvim .`),
  resizable pane.
- **Dialog.tsx** — Zustand-backed modal: `dialog.alert/confirm/error/success`
  (Promise<boolean>) plus `dialog.prompt` (single-line text input →
  Promise<string|null>; used for the sandbox endpoint), tone
  info/success/warning/danger, Enter/Esc.
- **SandboxControlBar.tsx** — amber read-only bar above the terminal when
  another machine drives the workspace's sandbox, with a Take-control button
  (mounted in App.tsx beside SetupBanner; see
  [sandbox-transport.md](sandbox-transport.md)).
- **Help.tsx** — `HelpView`, the in-app feature guide: a main-pane overlay
  (same absolute-overlay contract as `InsightsView`, so kept-alive terminals
  never unmount) with static per-feature-area content and an external link to
  `docs/guide/`. Opened via the sidebar header's `?` button or the welcome
  screen's "Everything Orchestra can do" button; state is the store's
  `helpOpen` flag — mutually exclusive with `insightsOpen` (opening one closes
  the other; `setActive` closes both). The welcome empty state in `App.tsx`
  also renders a `welcome-features` highlight grid.
- **Bus / Insights / Help overlays vs the toolbar (#253)** — `BusPane` (`page === 'bus'`),
  `InsightsView` and `HelpView` are absolute `inset: 0` overlays in `<main class="main">`, and the
  workspace `.toolbar` (z-index 20, height `--toolbar-h`, declared on `.main`) paints OVER them, so
  each is offset with `.toolbar ~ .bus-pane, … { top: var(--toolbar-h) }` — a sibling rule, because
  with no active workspace there is no toolbar and the page must still fill `<main>`. The `.res-page`
  Resources overlay takes the other route (z-index 25, covers the toolbar with its own 48px header).
  Rig: `scripts/e2e-bus-page-header.sh <app-dir>` (DOM + hit-test + pixels; bus/insights/help ×
  min/typical/no-workspace).
- **RepoScriptsModal.tsx** — edit setup/run/archive scripts, account assignment,
  and the repo's default base branch (select fed by `repos:listBranches`, saved
  via `repos:setDefaultBranch` — main validates the branch exists, rebroadcasts
  `repos:update`, and re-syncs the repo's sync pill). Also hosts the repo's
  **danger zone**: “Remove from Orchestra” (enabled only when the repo has no
  workspaces; Sidebar passes `canRemove`/`onRemove`) — the destructive action
  moved here from the repo header's inline trash button.
- **SetupBanner.tsx** — overlay while `setupStatus` running/failed, with log +
  retry.
- **PromptQueueBanner.tsx** — shown above the pane row while the active
  workspace's account is over its usage limit (or prompts are still queued):
  composer parks prompts on `ws.queuedPrompts` via `queue:add`, list with
  per-item remove (`queue:remove`) and "Send now" (`queue:flush`). Limit state
  computed renderer-side with the shared `usageLimitedUntil`; delivery/auto-
  flush live in main (see
  [accounts-usage.md](accounts-usage.md) "Prompt queue").
- **AppUpdateBanner.tsx** (« Nouvelle version installée », Lucas 2026-10-12) — same place as MemoryBanner (above the pane row + the Welcome screen): the installed AppImage was replaced on disk, the running app keeps its old code. « Relancer » → `appUpdate:relaunch` (`relaunchInstalled()` in `src/main/app-update-host.ts`: `/bin/sh` waits for this pid to exit — the single-instance lock would otherwise just focus the old window — then execs the installed file; `app.relaunch()` would re-exec the old FUSE-mounted binary), « Plus tard » hides it until another install (module-level key, no store field). State: pull `appUpdate:state` + push `appUpdate:update`, both registered by `registerAppUpdateIpc()` (excluded from the served table in `api-handlers.ts`). Detection is PURE in `src/shared/app-update.ts` (file identity ino/size/mtime vs boot; version only from a `<installed>.version` sidecar `<version> <inode> <size>` that describes THAT file) + `src/main/app-update.ts` (monitor: push on change only, a file missing mid-swap keeps the banner). `ORCHESTRA_INSTALLED_APP` stands for the AppImage in the e2e rig (unpackaged app). The phone shows the same news, informational only (`acces-mobile.md`).
- **ClaudeCodeUpdateStrip.tsx** (« Mise à jour disponible », Lucas 2026-11-10, `GLOSSARY.md` § Claude Code; prototype of the three placements on branch `prototype/claude-code-update`, verdict B) — a quiet strip ABOVE the sidebar footer (after `UsageBars`, before the Pause / watchers warning strips — their mutant harnesses anchor on « strip, then footer ») while a Claude Code version is published that is newer than the one installed; a click opens a popover (portalled to `<body>`, as wide as the strip, kept inside the window) with both versions and ONE button: « Mettre à jour » = `claude update`, « Réessayer » after a failure, « OK » once installed. No « Plus tard » (the strip stays while an update exists), desktop only (not the phone, not `bus-status`). Module-level state like AppUpdateBanner: pull `claudeCodeUpdate:state` + push `claudeCodeUpdate:update`, writes `claudeCodeUpdate:run` / `claudeCodeUpdate:ack`, all registered by `registerClaudeCodeUpdateIpc()` (`src/main/claude-code-update-host.ts`, excluded from the served table).
  - **States** (`src/shared/claude-code-update.ts`, pure: numeric version compare, the words `claudeCodeUpdateCopy`, `updateFailureText`): `none` → `available` → `running` → `installed` (until « OK ») or `failed` (the command's own stderr, else all it wrote, shown as printed). The MONITOR (`src/main/claude-code-update.ts`, Electron-free, deps injected) pushes on change only; « en cours » and « installé » are never replaced by a check; « échec » ends at the next NETWORK check or once nothing is left to install; a second request while the command runs starts nothing; an installed version that cannot be read (a re-read, or after a run) is UNKNOWN — it never clears the notice nor paints a failure. **The proof of an update is the installed version, never the exit code** (a command that ends 0 and installs nothing is a failure showing what it said).
  - **Host**: two clocks — the network every 6 h (boot first; no answer ⇒ keep the last known version, silent), the installed version every 30 s (one realpath + stat while nothing changed: `claudeBinaryVersion` in `src/main/claude-binary.ts` memoizes `claude --version` by realpath + mtime), so an update made in a terminal clears the strip by itself. A network check and the read after a run ask FRESH (no memo): a wrapper script (an asdf / volta shim) keeps its realpath and mtime, so for such an install the strip only clears at the next 6 h check. Published version = `<releases>/<channel>` (`https://downloads.claude.ai/claude-code-releases`, the URL the native installer reads; channel = `autoUpdatesChannel` of `~/.claude/settings.json`, `latest` when unset — what `claude update` itself follows, measured on 2.1.310). `ORCHESTRA_CLAUDE_RELEASES_URL` points the rig at a local server.
  - **The command runs under NO Compte** (`updateCommandEnv`: the app's env minus `CLAUDE_CONFIG_DIR`): the install is the same for every Compte and `claude update` writes into the config it runs under; it is spawned from the home directory with a 60 min deadline (it prints nothing while downloading, so there is no progress to bound on). It never restarts a session: the native install keeps the old version file, live sessions keep it until their next start.
  - Gates: `shared/claude-code-update.test.ts`, `main/claude-code-update.test.ts` (monitor + a real process + a real socket), `main/claude-binary.test.ts`, `main/claude-code-update-wiring.test.ts`; `pnpm run test:claude-code-update` = `scripts/e2e-claude-code-update.sh <built app dir>` (contained rig, fake native install + local channel; `--real-claude <older binary>` runs the TRUE `claude update` against the real server in the scratch HOME).
- **MemoryBanner.tsx** (#289, D5 D-pick3 = option B, mockups `docs/mockups/289/`) — GLOBAL banner above the pane row (before SetupBanner) and on top of the Welcome screen when no workspace is active: two French
  lines, amber while the memory guard HOLDS Admission (`admissionEnabled` on) and red only while runs ARE under the host's memory Pause (the bus says so — never merely "guard below critical"); vanishes by itself on recovery. State = `memoryBanner` in the store (replaced WHOLESALE,
  revision-stamped: initial pull `memoryGuard:banner` + push `memoryGuard:bannerUpdate`; registered by `registerMemoryBannerIpc()` in `memory-banner-host.ts`, NOT the generic served table). « Masquer » stores
  `memoryBannerDismissed` = every `bannerKey` (episode + kind [+ Pause cycle]) hidden since the last recovery: it comes back on an escalation (held → Pause), a new Pause cycle, the next episode, and when the EPISODE ENDS while a Pause still stands (`episodeOver`: Admission reopened with the Reprise held — the key gains `:over`, ruling #289 b; its sub-line then reads « Reprise retenue — mémoire revenue, mais la Reprise attend (voir l'alerte) », never « Reprise automatique »), not on a de-escalation (« Masquer » on the RED banner also hides its episode's amber one; one unreadable sample keeps the banner, saying « mesure illisible », so no `none` push forgets the dismissals); a `kind:'none'` push forgets them. The component publishes its height as `--memory-banner-h` on `main.main`; the full-page Bus / Insights / Help overlays (`inset: 0`) start below it (`styles.css`; the Resources page covers the whole column by design). Words, kinds and the
  dismiss rule are pure (`src/shared/memory-banner.ts`); the publisher (`src/main/memory-banner.ts`, Electron-free) recomputes on every guard edge and every `BANNER_REFRESH_MS` (5 s) while a banner is up OR the guard still holds (the Admission toggle going OFF→ON blanks / restores it with no guard edge) and pushes only on
  a real change. Gates: `memory-banner.test.ts` (real bus + REAL guard), `shared/memory-banner.test.ts`, `memory-banner-wiring.test.ts`, `scripts/memory-banner/mutate-unit.mjs`, and `scripts/e2e-memory-banner.sh <built app>`
  (a BUILT app in a headless sway: thresholds moved around the live MemAvailable through the #285 modal → banner DOM + position + paint + `bus-status` + screenshots; heavy: token).

- **agent/InboxTray.tsx** — the inbox tray (issue #64): peer messages parked on
  disk in `~/.orchestra/inbox/<id>.txt` while this workspace was unreachable.
  Docked inside `.av-composer` above `QueueTray`. Collapsed to an amber
  `✉ N messages held` chip; expanded, one row per block with **Release ▶** /
  **Refuse ✕** and a header **Release all**. Channels: `inbox:list`,
  `inbox:release`, `inbox:refuse`, `inbox:releaseAll`, plus the `inbox:update`
  push (main watches the inbox DIRECTORY, so drains performed by the
  `inbox-instruction.sh` shell hook retract the chip even though the main
  process never initiated them). Renderer cache is
  `store.parkedInbox[workspaceId]`; the FILE is the source of truth. Blocks are
  addressed by exact TEXT, never index — the hook can drain the file between
  render and click. Backend `src/main/inbox-tray.ts`, parser
  `src/shared/inbox-blocks.ts`. NOT the SDK `crossSessionInbound: 'hold'`
  channel (issue #42, heap-only upstream).
- **Human-directed decision gates — the "Asks" surfaces (issue #161).** A bus
  `decision_gates` row with `recipient='human'` is a fleet question routed to the
  user. It renders in TWO places, both reading the ONE `store.humanGates` slice
  (a flat fleet-wide list, replaced wholesale on the `human-gates:update` push —
  a snapshot, never merged), so answering in either flips the other live:
  - **Surface A** — `AskRow.tsx` (`src/renderer/components/agent/`), an amber
    inline ask row docked above the composer in StructuredView (above InboxTray),
    filtered to the asking workspace by `askedBy === workspaceId`. Free-text
    ruling + Answer, visible aging badge, no modal.
  - **Surface B** — `AsksSection.tsx` (`src/renderer/components/`), a sidebar
    section aggregating EVERY open human gate, each row deep-linking to its
    asking workspace via `setActive`; vanishes when empty (Tickets-section idiom),
    slotted above Tickets in `Sidebar.tsx`.
  Channels: `bus:humanGates` (read, in `BUS_PANE_IPC_CHANNELS`), `bus:resolveHumanGate`
  (write, registered in `index.ts` beside `bus:setSwitches` — the pane registrar
  refuses writes), plus the `human-gates:update` push (`platform.broadcast`, from
  `src/main/human-gates.ts`'s bus-directory watcher + every resolve). Since #330 the
  app also pushes `watchers:update` (the degraded-watcher set, edge-triggered; pull
  `watchers:status`) — see `watchers.md`; the warning is the sidebar-footer `WatchersStrip` (D-Q8 A, `watchers.md`). The bus DB
  row is the source of truth (durable + backfill==live); per-workspace
  `Workspace.openHumanGateCount` is mirrored for the sidebar (#88 pattern). Pure
  helpers + wire shape in `src/shared/human-gates.ts`. Backend
  `src/main/human-gates.ts`; see `docs/codebase-map/bus.md` §"Human-directed
  gates". The gate LIFECYCLE (resolved_by=human, re-wake) is the #119/#158
  agent-gate machinery, unchanged.

- **Fleet Pause UI — option A (issue #257, wave F ledger #281; D-pick pending, A built as the reversible default).** The human pauses / resumes / releases a fleet from the app; data layer + wire shapes in `docs/codebase-map/pause-trap.md` §UI. Renderer: store slice `pauseOverview` (`store.ts`, filled at load and replaced wholesale on the `pause:update` push; actions `pausePause|pauseResume|pauseRelease` take the reply's overview). **The building blocks are separate from the layout** so another option swaps the composition only: `src/renderer/components/pause/PauseBlocks.tsx` (badge, glyph, bar, refusal block `PauseExplain` (a worker refusal carries ONE navigation LINK to its orchestrator — `gotoWorkspace`; the only button is the release follow-up), action button, `useNowTick` — a clock mounted ONLY while a douce waits), `pause-actions.ts` (click handlers over the store + the ONE floating-panel store; "Libérer tout" sends `'all'` — the acting row's own run; the second gesture « Libérer aussi ces N » sends explicit ids), `src/shared/pause-ui-view.ts` (pure words/tones/countdown/headline/Bilan texts/selectors) and `src/renderer/pause-ui.css` (own sheet). **Option A layout**: `PauseRow.tsx` (status-glyph swap — only while the agent is HELD, `pauseHoldsGlyph` = en pause / bloqué; finit… / libéré / repris keep the activity glyph, the badge carries the state, badge on the name line, the orchestrator's note line + thin bar, dim, the hover buttons ⏸ / ■ / ▶ — each renders nothing while the fleet is not under a pause), `PauseMenu.tsx` (`PauseMenuHost`, portalled beside the sidebar: the douce / dure choice or a refusal explained; Esc / outside click close; an explanation carrying « Libérer aussi ces N » closes when its Reprise epoch changes), `BusPauseSection.tsx` (header card + Bilan table + Libérer per member on the Bus page, injected by `App.tsx` as `BusPane`'s `pauseSlot` so `BusPane.tsx` stays store-free for the render smokes). `Sidebar.tsx`: BOTH row render paths (pinned spawn trees, repo sections) carry the same five parts (`pause-ui-wiring.test.ts` pins the pairing) + one `<PauseMenuHost />`. Every element has a `data-pause-*` hook (the G3 drive never reads text to find things). Gates: `node scripts/pause-ui-render-smoke.mjs` (SSR over a seeded store, 52 checks; in `test:render` (dropped, #265)), `node scripts/pause-ui/mutate-unit.mjs` (189 in-place clause mutants: data layer, explainers, view helpers, components, wiring, coalescer, rev stamping, unreadable strip, missing-Bilan), `scripts/pause-ui/e2e-pause-ui.sh <app-dir|--packaged bin> --arms ipc,ui` (built app, contained sway, trusted hover/click, decoded screenshots, `--expect-red` on a build without the feature; the in-flight douce is state-injected — an idle fleet is confirmed within a sweep, the F2 canary drives the waiting phase for real). Known limits: a nested OPS row covered by an outer Reprise has no release control of its own (its ▶ explains, the carrier's Bus card releases); the Bilan shows the trap's report, not a live view; the sidebar's remedy for a refused row is text (hover the named row's ⏸ yourself).

## chime.ts (~517 lines) & debug.ts
**chime.ts** synthesizes ~20 notification sounds with the Web Audio API (no
shipped assets); `playFinishedChime()` plays the selected sound when
`agent:finished` fires and the workspace isn't focused (picker in
`SoundSettings.tsx`, selection in localStorage — per userData, so a fresh
instance defaults to `knock`). Any instance with `ORCHESTRA_HOME` set (e2e rigs)
runs with Chromium `mute-audio` unless `ORCHESTRA_AUDIO=1` (`shouldMuteAudio`,
`src/shared/audio-mute.ts`; the `dev` script sets it). **debug.ts** — `window.orchestraDebug(true)`
toggles renderer activity-pipeline logging (persisted, reloads).

## The Boucle's phase on a no-agent row (#977)
A no-agent workspace's sidebar row shows its Boucle's PHASE instead of a bare `idle` glyph: `différée — 21/12 09:07 + #965 fermé` (only the conditions still unmet) / `en cours — N/M fusionnés` (M = the plan's tickets; the loop's follow-ups `<id>-op<n>` are counted apart: ` · corrections n/m`) / `terminée — <exit reason>` (`exit N: …` when non-zero) / `arrêtée` (the command process is gone and the journal never said the end); a workspace with no journal (a plain script) renders nothing, its row is today's. Pure fold `shared/noagent-pane.ts` `bouclePhase(board, running)` over the SAME `Board` the pane uses (`deferred` events → `Board.deferred`; `end` / `plan` / `merge` as before; a `deferred` start or a `pass` clears an old `end`); the text of the unmet conditions is `shared/boucle-wait.ts` `waitingText` (renderer-safe, no fs). Host: `noAgentPaneReader().read(id, rec, running, { phaseOnly })` returns `phase` next to `board`; the phase comes from the journal + the live process, never the log or the record. Row: `renderer/components/BouclePhase.tsx` `BouclePhaseNote` (both row renderers of `Sidebar.tsx`, after `VagueRowNote`; class `ws-status-note boucle-phase boucle-phase-<kind>`, `boucle-phase.css`) polls `window.orchestra.noAgentPane(id, true)` (`phaseOnly`: no log read) every 3 s for a `noAgent === true` workspace. Tests `boucle-phase.test.ts`, `main/noagent-pane.test.ts` (#977 arms), `main/boucle-phase-wiring.test.ts`; mutants `S01`–`S11` of `pnpm run test:fanout-deferred-mutants`.

## Window usage counting (#1046, feature report #1044)

The APP process counts; the daemon counts nothing it forwards (one act = one count).

- `src/shared/window-usage.ts` — the rules: `instrumentIpc` wraps `ipcMain.handle`, so every later registration (table, registrars, daemon forwarders) is counted when the catalogue says `act`; outcome from the result (`outcomeOfResult`) or the throw (`outcomeOfThrow`: the daemon's `failed` on a forwarded error, else `thrownIsRefusal`); `WINDOW_GESTURES` / `WINDOW_ABANDONS` = the only names a window report may carry.
- `src/main/window-usage-host.ts` binds catalogue + store; installed first thing in `registerFrontend()` (`src/main/index.ts`).
- Gestures with no counted call: `reportGesture` (`src/renderer/usage-gestures.ts`, batched 2 s) from `store.ts` (pages, Insights, diff), `App.tsx` (jump palette, browser, file pane), `BrowserPanel.tsx` (design mode). A gesture whose call is `act` is ignored.
- One click, several calls (Merge all, plan approval, account Save / Login, repo Save with unchanged fields, a CLI-asked login terminal): `followUp(member)` before the extra call — its success is not an emploi.
- Abandons: dictation = stopped with no text reaching the composer (`voice.ts` `VoiceSession.take`); Rewind = popover closed without confirm (`RewindControl.tsx`); queued prompt = a removal call that removed something, plus `droppedPrompts` returned by Interrupt / Clear (the human's queued prompts only).
- **Trap:** a member the window also calls by itself must be `background` in the catalogue, or an idle window counts emplois.
- Rigs: `src/main/window-usage.wiring.test.ts` (real store), `pnpm run test:window-usage` (real window, 10 min idle, LOCAL_ONLY).
