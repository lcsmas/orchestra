import type { WindowReport } from './window-usage.ts';
import type { BusSnapshot, BusRunSummary } from './bus-view.ts';
import type { NoAgentPaneData } from './noagent-pane.ts';
import type { BusSwitches } from './bus-switches.ts';
import type { ModelDefaults } from './model-defaults.ts';
import type { MarkMissedWaitResult } from './wait-figures.ts';
import type { MemoryGuardSettings, MemoryGuardSetResult, MemoryGuardView } from './memory-guard.ts';
import type { CapSwitchSummary } from './memory-cap-view.ts';
import type { AccesMobileSettings, AccesMobileSetResult, AccesMobileView } from './acces-mobile.ts';
import type { SlackBotSettings, SlackBotSetResult, SlackBotSettingsView } from './slack-bot.ts';
import type { SlackListeningSnapshot } from './slack-listening-view.ts';
import type { EffortDefaults } from './effort-defaults.ts';
import type { HumanGateView, HumanGateResolveResult } from './human-gates.ts';
import type { HumanWait, HumanWaitEnd } from './human-waits.ts';
import type { PauseMode } from './pause-lifecycle.ts';
import type { PauseUiOverview, PauseUiReleaseResult, PauseUiWriteResult } from './pause-ui.ts';
import type { MemoryBannerState } from './memory-banner.ts';
import type { AppUpdateState } from './app-update.ts';
import type { ClaudeCodeUpdateState } from './claude-code-update.ts';
import type { WatchersStatus } from './watcher-status.ts';
import type { WaveDelays, WaveMarks } from './wave-human.ts';
import type { BlocNavigationRequest } from './bloc-html-navigation.ts';
import type { VoiceEvent, VoiceStartOptions } from './voice';
import type { DesignPick } from './design-mode';
import type { WindowCommandEnvelope, WindowCommandReply, WindowPrefs } from './window-verbs';
import type { Machine, MachineChild, MachineStatus } from './machines';
import type { WorktreeSizes } from './worktree-sizes';
import type { InboxActionOutcome, InboxBlock } from './inbox-blocks';
import type { BusDivergenceReport } from './bus-mirror';
import type { SecretsState } from './secrets-state';
import type {
  Account,
  AccountUsageStatus,
  AgentEffortLevel,
  AgentEvent,
  AgentImage,
  AgentMcpServer,
  BackgroundTask,
  AgentQueuedPrompt,
  AgentModelInfo,
  AgentPermissionMode,
  AgentAnswerableReply,
  AgentPermissionReply,
  AgentRewindPreview,
  AgentSessionRewindEvent,
  AgentSkillInfo,
  BrowserBounds,
  BrowserPanelState,
  BrowserSignInNotice,
  BrowserProfile,
  BrowserProfileId,
  BrowserProfileResult,
  ChromeSyncResult,
  ChromeSyncView,
  BrowserTabId,
  BrowserTabResult,
  CreateWorkspaceInput,
  DiffStats,
  EnvStatusItem,
  LinearIssue,
  PinnedTicket,
  LinearKeyCheck,
  LinearKeySource,
  ChecksForBranch,
  RepoEntry,
  RepoScripts,
  RepoSyncState,
  SandboxControlState,
  UsageSnapshot,
  Workspace,
  WorkerRelease,
  WorkspaceAccount,
} from './types';
import type { AgentBrowsing } from './browser-agent-activity';
import type { ResourceSnapshot } from './resources';

/** Outcome of {@link OrchestraAPI.migrateWorkspaceAccount}. */
import type { HostLinkState } from './hostd-protocol';

export interface MigrateAccountResult {
  ok: boolean;
  id?: string;
  branch?: string;
  /** The account id the workspace is now pinned to, or null for default login. */
  accountId?: string | null;
  error?: string;
}

export interface OrchestraAPI {
  // Repos
  addRepo: (absPath: string) => Promise<RepoEntry>;
  /** Un-register a repo from Orchestra. Rejects if the repo still has any
   *  workspaces (active or archived) — those must be deleted first. */
  removeRepo: (absPath: string) => Promise<void>;
  listRepos: () => Promise<RepoEntry[]>;
  /** Snapshot of every known repo's base-branch sync state. Empty before
   *  the first sync completes; afterwards live updates flow via
   *  `onRepoSyncState`. */
  listRepoSyncStates: () => Promise<RepoSyncState[]>;
  /** Manually trigger a fetch + ff for one repo's base branch. */
  syncRepoBase: (repoPath: string) => Promise<void>;
  /** Persist a new ordering of registered repos. Pass the full list of repo
   *  paths in the desired order; any unknown path is ignored. */
  reorderRepos: (orderedPaths: string[]) => Promise<void>;
  /** Local branches of a registered repo (sorted). Used to pick a base branch
   *  for a new workspace, or a repo's default base branch. */
  listRepoBranches: (repoPath: string) => Promise<string[]>;
  /** Set the branch new workspaces of this repo are cut from (and the branch
   *  the sidebar sync pill tracks). Rejects a branch that doesn't exist in the
   *  repo. Returns the updated repo. */
  setRepoDefaultBranch: (repoPath: string, branch: string) => Promise<RepoEntry>;
  pickDirectory: () => Promise<string | null>;
  /** Absolute path of a dropped/pasted `File` ('' if none) — Electron 32+ removed
   *  `File.path`; preload-local via `webUtils.getPathForFile`. */
  pathForFile: (file: File) => string;
  openExternal: (url: string) => Promise<void>;
  /** The running app's version (from package.json). */
  getAppVersion: () => Promise<string>;

  /** Optional-setup status (e.g. is a Linear API key configured?). Drives the
   *  sidebar's "needs setup" notice. */
  getEnvStatus: () => Promise<EnvStatusItem[]>;

  /** Shadow-mirror divergence counters for the CURRENT RUN (#116).
   *
   *  THE FROZEN INTER-TICKET CONTRACT (ledger #123 §Seams): the shape below is
   *  what #118's pane renders and what `orchestra bus-status` prints, and it was
   *  written into the ledger BEFORE either side was coded so neither had to wait
   *  on the other. Changing it is a §Open-questions entry, not a unilateral edit.
   *
   *  Never rejects when the bus is down: the counters are held in main-process
   *  memory precisely so a bus outage is COUNTED (as `missed`) rather than lost
   *  with the connection (LEAD ruling D1 — `getBus()` may be null at any moment). */
  getBusDivergence: () => Promise<BusDivergenceReport>;

  /** Where the active Linear API key comes from ('stored' | 'env' | 'none'). */
  getLinearKeySource: () => Promise<LinearKeySource>;
  /** Test a candidate Linear API key against the API without saving it. */
  checkLinearKey: (key: string) => Promise<LinearKeyCheck>;
  /** Persist a Linear API key (encrypted at rest). Empty clears it. */
  saveLinearKey: (key: string) => Promise<void>;
  /** Remove the stored Linear API key. */
  clearLinearKey: () => Promise<void>;

  /** Last fetched snapshot of the signed-in Claude account's rolling 5h/7d
   *  usage windows, or null before the first successful poll (or if not signed
   *  in via OAuth). Live updates flow via `onUsageUpdate`. */
  getUsage: () => Promise<UsageSnapshot | null>;

  // ---- Fleet bus, READ-ONLY (#118). Every channel here is a read; gate
  //      resolution from the UI is v2. The enumeration that enforces it is
  //      BUS_PANE_IPC_CHANNELS in src/main/bus-pane.ts.
  /** The whole pane projection for one run. NEVER rejects: a bus that is down
   *  comes back as `available: false` carrying the reason, because an empty
   *  snapshot and a dead bus must not look alike (D1 / T118.5). */
  busSnapshot: (runId?: string | null) => Promise<BusSnapshot>;
  /** The mission -> wave tree alone, each run carrying its FROZEN flags. */
  busListRuns: () => Promise<BusRunSummary[]>;
  /** The LIVE switch values (what Settings edits) - distinct from a run's frozen copy. */
  busSwitches: () => Promise<BusSwitches>;
  /** #323 — the memory-cap activation as the Garde mémoire window shows it (read-only): live default, open runs that froze it ON, host support. Never rejects. */
  busCapSummary: () => Promise<CapSwitchSummary>;
  /** Flip one or more live switches. NOT a pane channel: the pane is read-only
   *  in v1 and its registrar refuses write handlers, so this write is
   *  registered separately (src/main/index.ts). Returns the normalized set.
   *  Touches NO run already in flight — a flip is picked up by the next run's
   *  freeze (#118 T118.2). */
  setBusSwitches: (next: Partial<BusSwitches>) => Promise<BusSwitches>;

  // ---- Human-directed decision gates (#161). A gate whose recipient is the
  //      HUMAN surfaces in the app as a first-class ask: an inline row in the
  //      asking workspace, and a « T'attend » row that opens it.
  /** Every OPEN human-directed gate, fleet-wide, oldest first. A READ (in
   *  BUS_PANE_IPC_CHANNELS); the initial paint. Live updates ride
   *  {@link onHumanGatesUpdate}. Empty when the bus is down (D1). */
  busHumanGates: () => Promise<{ gates: HumanGateView[] }>;
  /** Record the human's ruling on a gate (resolved_by=human) and re-wake its
   *  asker. NOT a pane channel — a write, registered separately (index.ts), like
   *  setBusSwitches. Idempotent-by-refusal: an already-resolved gate returns
   *  `{ ok:false, reason:'not-open' }` and the first ruling stands. */
  resolveHumanGate: (
    gateId: number,
    resolution: string,
  ) => Promise<HumanGateResolveResult>;
  /** Live push: the whole open human-gate set, rebuilt from the DB on every bus
   *  change (so surface A and B stay in sync and backfill==live). Returns an
   *  unsubscribe fn. */
  onHumanGatesUpdate: (cb: (gates: HumanGateView[]) => void) => () => void;

  // ---- Fleet Pause UI (#257, wave F ledger #281). The data layer of the Pause / Reprise controls: the READ is `pause:overview`; the WRITES are the SHIPPED writers
  //      (`setRunPause` / `beginResume` / `releaseMembers`) run AS THE HUMAN (D-pick Q1: `PAUSE_HUMAN_BY`), their typed outcome returned untouched (a WORKER row's refusal is the UI's own, with a link to its coordinator — an
  //      outcome, never a throw). Not pane channels (the Bus pane's registrar is read-only) — registered by src/main/pause-ui-host.ts. docs/codebase-map/pause-trap.md §UI.
  /** The pause state of the whole fleet: carriers + rosters + Bilan, per-coordinator controls, per-workspace badges. NEVER rejects (`available:false` + the reason). */
  pauseOverview: () => Promise<PauseUiOverview>;
  /** Memory banner (#289, D-pick3): the state for the initial paint (a pull is also a fresh read). NEVER rejects. */
  memoryBanner: () => Promise<MemoryBannerState>;
  /** Live push: the WHOLE banner state, only when it changed (revision-stamped: drop an older one). Returns an unsubscribe fn. */
  onMemoryBanner: (cb: (state: MemoryBannerState) => void) => () => void;
  /** « Nouvelle version installée »: the pull, the push on change, and the relaunch into the installed app. */
  appUpdateState: () => Promise<AppUpdateState>;
  onAppUpdate: (cb: (state: AppUpdateState) => void) => () => void;
  relaunchInstalled: () => Promise<{ ok: boolean; error?: string }>;
  /** « Mise à jour disponible » (Claude Code): the pull, the push on change, « Mettre à jour » (`claude update`, resolves when it ended) and « OK ». */
  claudeCodeUpdateState: () => Promise<ClaudeCodeUpdateState>;
  onClaudeCodeUpdate: (cb: (state: ClaudeCodeUpdateState) => void) => () => void;
  runClaudeCodeUpdate: () => Promise<ClaudeCodeUpdateState>;
  ackClaudeCodeUpdate: () => Promise<ClaudeCodeUpdateState>;
  /** Bloc HTML navigation (#416): the confirmation currently waiting (null = none), the push on change (null = retracted), and the human's answer BY ID — `true` opens it like a link in a reply, anything else opens nothing. */
  blocNavigationPending: () => Promise<BlocNavigationRequest | null>;
  onBlocNavigation: (cb: (req: BlocNavigationRequest | null) => void) => () => void;
  answerBlocNavigation: (id: string, confirmed: boolean) => Promise<'opened' | 'dismissed' | 'stale'>;
  /** Directory-watcher health (#330): every ARMED watcher's state, for the initial paint / a reload. NEVER rejects. */
  watchersStatus: () => Promise<WatchersStatus>;
  /** Live push: the whole watcher status, ONLY when the degraded set changes (a watcher degraded, recovered, or was stopped while degraded). Returns an unsubscribe fn. */
  onWatchersUpdate: (cb: (status: WatchersStatus) => void) => () => void;
  /** #457 — the app's link to the daemon (`hostd:link`): attached (and whether the daemon restarted), reconnecting, refused (another app holds the client lock). Pushed by the app itself, never by the host; re-sent after a renderer reload. Returns an unsubscribe fn. */
  onHostLink: (cb: (state: HostLinkState) => void) => () => void;
  /** Live push: the whole overview, rebuilt from the bus whenever a Pause column / roster / Bilan row changes (CLI, host sweep and these writes alike). Returns an unsubscribe fn. */
  onPauseOverviewUpdate: (cb: (overview: PauseUiOverview) => void) => () => void;
  /** Pause douce (`soft`) or dure (`hard`; over a douce still waiting it escalates). Acts as workspace `wsId` — a worker row comes back `refused`, nothing written. */
  pausePause: (wsId: string, mode: PauseMode) => Promise<PauseUiWriteResult>;
  /** Start the structured Reprise (coordinators first). Same actor rule as {@link pausePause}. */
  pauseResume: (wsId: string) => Promise<PauseUiWriteResult>;
  /** Release members during a Reprise: roster ws ids (or unique ≥ 6-char prefixes) or `'all'` (the acting row's own run). */
  pauseRelease: (wsId: string, targets: string[] | 'all', carrierRunId?: string | null) => Promise<PauseUiReleaseResult>;

  // ---- Accounts. Each account is a Claude Code config dir (CLAUDE_CONFIG_DIR)
  //      with its own login. store.json holds only {id, label, configDir} —
  //      never a token. The renderer receives labels, ids, config-dir paths,
  //      and usage numbers; never a token.
  /** The configured accounts (label + config-dir path). */
  listAccounts: () => Promise<Account[]>;
  /** Replace the whole accounts list (add/edit/remove in one save). Returns the
   *  cleaned, persisted list. Also clears any repo's accountId that pointed at a
   *  now-removed account. */
  setAccounts: (accounts: Account[]) => Promise<Account[]>;
  /** Whether the OS offers an encryption backend (keyring/Keychain/DPAPI) for
   *  stored secrets. False on a box with no secret service, where secrets fall
   *  back to a 0600 file — the settings UI must say so rather than promise
   *  encryption it isn't getting. */
  isSecretStorageEncrypted: () => Promise<boolean>;
  /** Encrypted / not-encrypted state of the secrets file (#389): whether the platform can encrypt now,
   *  the selected backend, and how many entries are plaintext vs ciphertext. Drives the "stored
   *  unencrypted on this machine" warning in Settings (`secretsNotice`) and the profils-navigateur warning. */
  getSecretsState: () => Promise<SecretsState>;
  /** Ids of the accounts that have an Anthropic API key stored in the keystore.
   *  The KEY itself never crosses this boundary — the settings UI only needs to
   *  know whether one is set (to show "key saved" and offer to replace it). */
  listAccountApiKeyIds: () => Promise<string[]>;
  /** Store (encrypted where the OS supports it) one account's Anthropic API
   *  key. A blank value clears it. Takes effect on that account's next spawn. */
  saveAccountApiKey: (accountId: string, key: string) => Promise<void>;
  /** Ids of the accounts that have a base URL stored. Like the key, the VALUE
   *  never crosses back — a private proxy hostname is itself sensitive. */
  listAccountBaseUrlIds: () => Promise<string[]>;
  /** Store one account's `ANTHROPIC_BASE_URL` (a proxy/gateway). Blank clears
   *  it, falling back to api.anthropic.com. */
  saveAccountBaseUrl: (accountId: string, url: string) => Promise<void>;
  /** Remove one account's stored API key. */
  clearAccountApiKey: (accountId: string) => Promise<void>;
  /** Assign (or clear, with null/'') the account a repo's workspaces log in as.
   *  Rejects an unknown account id. Returns the updated repo. */
  setRepoAccount: (repoPath: string, accountId: string | null) => Promise<RepoEntry>;
  /** #1138: false = no Slack message for the waits of this repo's workspaces (the global switch is `setSlackBot({ waitMessages })`). */
  setRepoSlackWaitMessages: (repoPath: string, on: boolean) => Promise<RepoEntry>;
  /** ADR 0021 — the Remote machines this app attaches to (SSH), kept by the Local machine's host. */
  listMachines: () => Promise<Machine[]>;
  addMachine: (name: string, ssh: string, home?: string | null) => Promise<Machine[]>;
  removeMachine: (name: string) => Promise<Machine[]>;
  /** ADR 0021 — put a Remote machine's host on a released version (default: this computer's). Takes a few minutes; resolves with what was done. */
  updateMachine: (name: string, to?: string | null) => Promise<string>;
  /** ADR 0021 — the workspaces of Remote machines filed under a workspace here. A display fact and a notice address: no authority. */
  listMachineFamily: () => Promise<MachineChild[]>;
  setMachineParent: (machine: string, childId: string, parent: string | null, branch?: string | null) => Promise<MachineChild[]>;
  /** ADR 0021 — « + New » on a Remote machine (from a shell: `orchestra --machine <name> workspace create-scratch`). */
  createScratchOnMachine: (machine: string, delegates?: boolean) => Promise<Workspace>;
  /** ADR 0021 — every Remote machine's state, pushed by the app when one changes. */
  onMachinesStatus: (cb: (machines: MachineStatus[]) => void) => () => void;
  /** Migrate an EXISTING workspace to a different account (or back to the default
   *  login with a null/'' accountId). Unlike {@link setRepoAccount} — which only
   *  affects NEW workspaces — this relocates the pinned workspace's conversation
   *  transcript into the target account's config dir and re-pins it, auto-stopping
   *  and (if it was running) resuming the agent so `claude --continue` still works.
   *  Rejects an unknown account id, an archived workspace, or a scratch
   *  session (no repo account). Resolves with the outcome. */
  migrateWorkspaceAccount: (
    id: string,
    accountId: string | null,
  ) => Promise<MigrateAccountResult>;
  /** Current usage status for one account by id (cached >=180s in main). */
  getAccountUsage: (accountId: string) => Promise<AccountUsageStatus | null>;
  /** Usage status for every configured account, keyed by account id. */
  getAllAccountUsage: () => Promise<Record<string, AccountUsageStatus>>;
  /** The account each non-archived workspace logs in as (identity only),
   *  derived from each workspace's repo `accountId`. Keyed by workspace id. */
  getWorkspaceAccounts: () => Promise<Record<string, WorkspaceAccount>>;
  /** Start an interactive `claude /login` in an account's config dir, under the
   *  pty id `account-login:<accountId>`. Drive it with ptyWrite/ptyResize and
   *  read it via onPtyData/onPtyExit (all keyed by that pty id). */
  accountLoginStart: (accountId: string, cols: number, rows: number) => Promise<void>;
  /** Stop an account's login PTY (e.g. the modal was closed). */
  accountLoginStop: (accountId: string) => Promise<void>;
  /** Open a URL clicked in the login modal's terminal. Claude OAuth pages open
   *  in the account's isolated login browser window (own session partition, so
   *  it can't reuse the system browser's claude.ai login); other URLs open
   *  externally. */
  accountLoginOpenUrl: (accountId: string, url: string) => Promise<void>;
  /** Recompute the workspace→account map and refetch usage now (called after a
   *  login PTY exits so the badge updates immediately). */
  refreshAccounts: () => Promise<void>;
  /** What the global `~/.claude` currently offers to inherit per account: skill
   *  dir names and MCP server keys. Drives the inheritance checkboxes in the UI. */
  listGlobalInheritables: () => Promise<{ skills: string[]; mcpServers: string[] }>;
  /** Fires when the login watcher detects a fresh OAuth token for the given
   *  account — the PTY is already dead at this point. */
  onAccountLoginDone: (cb: (accountId: string) => void) => () => void;
  /** #762: `orchestra accounts login <account>` asks the window to open that account's login terminal. */
  onAccountLoginRequest: (cb: (accountId: string) => void) => () => void;

  // Diagnostic logs
  /** Reveal the main diagnostic log file in the OS file manager. */
  revealLogs: () => Promise<void>;
  /** Absolute path to the active diagnostic log file. */
  logPath: () => Promise<string>;
  /** Active minimum log level in the main process, so the renderer's logger can
   *  mirror it (the renderer cannot read `$ORCHESTRA_LOG_LEVEL` itself). */
  logLevel: () => Promise<string>;
  /** Forward a renderer-side log line into the shared diagnostic log file.
   *  Renderer code should use `src/renderer/log.ts` rather than calling this
   *  directly — it adds scope tags, level gating and error serialization. */
  log: (
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error',
    message: string,
    meta?: unknown,
  ) => Promise<void>;

  // Workspaces
  listWorkspaces: () => Promise<Workspace[]>;
  createWorkspace: (input: CreateWorkspaceInput) => Promise<Workspace>;
  /** Create a scratch session: a throwaway, non-git working directory under
   * `~/.orchestra/scratch` with Claude Code ready to run. No repo, branch,
   * diff, merge, or PR — for starting something without wiring up a repo. */
  /** `delegates`: the agent starts with the brief to hand its work to agents it spawns; they nest under it. */
  createScratchWorkspace: (delegates?: boolean) => Promise<Workspace>;
  archiveWorkspace: (id: string) => Promise<void>;
  unarchiveWorkspace: (id: string) => Promise<void>;
  /** #350: the launcher's Congé — the host archives the worker once it is between turns; returns the pending or applied Congé. */
  releaseWorkspace: (id: string) => Promise<WorkerRelease>;
  deleteWorkspace: (id: string) => Promise<void>;
  /** Hard-delete many workspaces in one call: reaps each worktree/dir
   * sequentially, then drops all records in a single store write and emits a
   * single `onWorkspacesRemoved` batch. Progress streams via
   * `onWorkspacesDeleteProgress`. Used by the archived-section bulk delete. */
  deleteWorkspaces: (ids: string[]) => Promise<void>;
  /** One-way "import to sandbox": ship the workspace's checkout (bundle +
   * uncommitted overlay + hook dirs) to the always-on sandbox at `endpoint`,
   * retire the local worktree, and flip the record to sandbox-hosted. From
   * then on the terminal streams to the container. */
  importToSandbox: (id: string, endpoint: string) => Promise<Workspace>;
  /** Eject ("return to this machine"): restore a sandbox-hosted workspace to
   * a local worktree from a live container export — history, uncommitted
   * changes and hooks included — and flip the record back to local. */
  ejectFromSandbox: (id: string) => Promise<Workspace>;
  /** Snapshot a sandbox workspace's container state (bundle + dirty overlay)
   * into ~/.orchestra/backups/<id>/. Returns the snapshot path. Also runs
   * automatically right after import and on a periodic timer. */
  backupSandbox: (id: string) => Promise<string>;
  markSeen: (id: string) => Promise<void>;
  /** Tell main which workspace the user currently has open (null = none, e.g.
   *  the Resources/Bus full-pane surfaces). Selection is renderer state,
   *  but the hibernation sweeper must never stop the process of the pane under
   *  the user's cursor — so the renderer reports it here on every selection.
   *  Also counts as a restore intent: activating a hibernated workspace clears
   *  its `hibernatedAt` immediately (the pane is about to lazy-start its PTY /
   *  resume its SDK session) rather than waiting for the process to respawn. */
  setActiveWorkspace: (id: string | null) => Promise<void>;
  /** Manually tag a workspace as unread (or clear the tag). An unread
   *  workspace wears a persistent "come back to this later" indicator in the
   *  sidebar until the user selects it again or clears the tag by hand. */
  setUnread: (id: string, unread: boolean) => Promise<void>;
  /** Re-parent an existing workspace: pass a coordinator id to nest it under
   *  that coordinator, or `null` to detach it back to its own repo section. The
   *  parent must exist and be able to orchestrate, and the edge must not create
   *  a cycle. Idempotent. */
  setWorkspaceParent: (id: string, parentId: string | null) => Promise<Workspace>;
  renameBranch: (id: string, newBranch: string) => Promise<Workspace>;
  /** Set the nom d'espace the human reads; the git branch is not touched. */
  setSpaceName: (id: string, name: string, ticket?: string | null) => Promise<Workspace>;
  /** Persist a new ordering of workspaces. Pass the full list of workspace
   *  ids in the desired order; any unknown id is ignored. */
  reorderWorkspaces: (orderedIds: string[]) => Promise<void>;

  // ---- Prompt queue (usage-limited accounts). Prompts parked while the
  //      workspace's account is over its usage limit; the main-process flusher
  //      auto-delivers them once the limit resets. Queue state lives on the
  //      Workspace record (`queuedPrompts`) and updates arrive via
  //      `onWorkspaceUpdate`.
  /** Park a prompt on the workspace's queue. Returns the updated workspace. */
  queuePrompt: (id: string, text: string) => Promise<Workspace>;
  /** Drop one queued prompt by its entry id. */
  removeQueuedPrompt: (id: string, promptId: string) => Promise<Workspace>;
  /** Deliver the whole queue to the agent NOW, skipping the limit check. */
  flushQueuedPrompts: (id: string) => Promise<{ ok: boolean; delivered: number; error?: string }>;

  // ---- Inbox tray (issue #64). Messages other agents sent to a workspace
  //      while it was unreachable, parked in `~/.orchestra/inbox/<id>.txt`.
  //      A DIFFERENT channel from the Claude CLI's `crossSessionInbound: 'hold'`
  //      buffer (issue #42), which is heap-only and has no API handle.
  //      Blocks are addressed by their exact TEXT, never by index: a shell hook
  //      can drain the file between render and click, so an index would address
  //      the wrong message. `count` updates arrive via `onInboxUpdate`.
  /** The blocks currently parked for a workspace, in arrival order. */
  listInbox: (id: string) => Promise<InboxBlock[]>;
  /** Deliver one parked block as the session's next turn, peer-origin tagged,
   *  and remove it from the file — but ONLY once delivery is confirmed. */
  releaseInboxMessage: (id: string, text: string) => Promise<InboxActionOutcome>;
  /** Discard one parked block (recorded in the app log, never silent). */
  refuseInboxMessage: (id: string, text: string) => Promise<InboxActionOutcome>;
  /** Deliver every parked block, oldest first, stopping at the first failure. */
  releaseAllInboxMessages: (
    id: string,
  ) => Promise<{ released: number; remaining: number; error?: string }>;

  // Terminal (pty) — the account-login terminal (no agent PTY since #233)
  ptyWrite: (id: string, data: string) => Promise<void>;
  ptyResize: (id: string, cols: number, rows: number) => Promise<void>;
  /** Restart the agent session while keeping the conversation (the toolbar Restart): resumes the SDK
   * session, picking up MCP server / settings.json changes without losing context. */
  restartAgent: (id: string) => Promise<void>;

  // ---------- Structured agent view (Claude Agent SDK) ----------
  // The reverse (user → agent) path for the structured view. The forward path
  // (agent → UI) is the `onAgentEvent` subscription in the events block below.
  // The SDK session is lazily started by the first `agentSdkSend`.

  /** Send a user turn to a workspace's structured SDK session, starting the
   *  session lazily on the first call. Uses the streaming-input pattern so the
   *  subprocess stays warm across turns (docs/spikes/phase0-sdk-findings.md h). */
  agentSdkSend: (wsId: string, text: string, images?: AgentImage[]) => Promise<void>;
  /** Run a `!command` bash-mode command (composer bash mode — parity with Claude
   *  Code). Runs the command LOCALLY in the workspace's worktree (never the
   *  model), renders command+output inline as a `local-command` event, and queues
   *  the pair as context for the agent's NEXT real turn. Resolves when the command
   *  exits. Starts the session lazily so the context/echo have somewhere to live. */
  /** Ctrl/Cmd+Enter (#1215): the human's message is read at once, with the waiting ones; an empty text sends the waiting ones alone. */
  agentSdkSendNow: (wsId: string, text: string, images?: AgentImage[]) => Promise<boolean>;
  agentSdkRunBash: (wsId: string, command: string) => Promise<void>;
  /** Render `/status` for a structured session as a local-command row. Orchestra
   *  answers it itself — the Agent SDK has no `/status` built-in — reporting the
   *  account, the auth the binary actually reports for this session's env, the
   *  base URL and its liveness, model and session ids. */
  agentSdkStatus: (wsId: string) => Promise<void>;
  /** Interrupt the in-flight turn of a workspace's SDK session. Surfaces to the
   *  UI as a `turn-end`/`error` event (the SDK iterator throws, spike d). */
  agentSdkInterrupt: (wsId: string) => Promise<{ droppedPrompts: number }>;
  /** Take back a message the agent has not read: it never receives it. Resolves false when it was already read
   *  (or the id is unknown). */
  agentSdkQueueRemove: (wsId: string, id: string) => Promise<boolean>;
  /** Rewrite a waiting message's text, keeping the order. False = already read: nothing is sent. */
  agentSdkQueueEdit: (wsId: string, id: string, text: string) => Promise<boolean>;
  /** Clear the structured conversation (composer /clear): stop the live SDK
   *  session, drop the resume id, and broadcast `session/clear` so every
   *  client resets its folded transcript. */
  agentSdkClear: (wsId: string) => Promise<{ droppedPrompts: number }>;
  /** Rewind the conversation to before a previous user message: restore the
   *  files that turn touched, truncate the session back to its predecessor, and
   *  broadcast `session/rewind` so clients drop the discarded messages.
   *  `rewindId` is the message being undone; `prevRewindId` its predecessor
   *  (omitted when rewinding the FIRST turn — the whole conversation goes).
   *  Resolves with the emitted event so the caller can report what changed. */
  agentSdkRewind: (
    wsId: string,
    rewindId: string,
    prevRewindId?: string,
  ) => Promise<AgentSessionRewindEvent>;
  /** Preview a rewind without changing anything (SDK `dryRun`) — backs the
   *  confirmation's "N files, +x/−y" line and its can't-restore caveat. */
  agentSdkRewindPreview: (wsId: string, rewindId: string) => Promise<AgentRewindPreview>;
  /** **Resume from here** (#18) — fork the conversation at a chosen point into
   *  a NEW workspace, leaving this one INTACT and still running. The
   *  non-destructive sibling of `agentSdkRewind`: nothing is stopped or
   *  truncated here, the fork is a copy.
   *
   *  `upToMessageId` must come from `forkTargetId()` in
   *  `src/shared/fork-session.ts` — the PREDECESSOR of the message the user
   *  resumed from, because the SDK's cut is INCLUSIVE (measured; see
   *  `docs/spikes/fork-session-findings.md`). `title` names the fork and seeds
   *  its branch name.
   *
   *  Resolves with the new workspace (its `sdkSessionId` pre-seeded with the
   *  fork) so the caller can select it. */
  agentSdkFork: (
    wsId: string,
    upToMessageId: string,
    title?: string,
  ) => Promise<Workspace>;
  /** Resolve a parked `canUseTool` permission request with the user's decision
   *  (allow, optionally with edited input, or deny with a message). */
  agentSdkPermissionReply: (
    wsId: string,
    requestId: string,
    reply: AgentPermissionReply,
  ) => Promise<void>;
  /** Resolve a parked ANSWERABLE (#21) — permission, `onUserDialog` dialog, or
   *  `onElicitation` MCP request — with the user's answer. The reply's `kind`
   *  routes it to the right parked-callback map in the manager. Supersedes
   *  `agentSdkPermissionReply` for the unified dialog slot; that channel stays
   *  for the permission-only callers. */
  agentSdkAnswerableReply: (
    wsId: string,
    requestId: string,
    answer: AgentAnswerableReply,
  ) => Promise<void>;
  /** Switch the live SDK session's model (undefined → the session default). */
  agentSdkSetModel: (wsId: string, model: string | undefined) => Promise<void>;
  /** Set the workspace's reasoning-effort level (the deck bar's Effort slider).
   *  Persists to `ws.sdkEffort` and switches a live session immediately. */
  agentSdkSetEffort: (wsId: string, effort: AgentEffortLevel) => Promise<void>;
  /** Turn fast mode on/off for the workspace's session (persists to `ws.sdkFastMode`, live from the next turn). */
  agentSdkSetFastMode: (wsId: string, on: boolean) => Promise<void>;
  /** Switch the live SDK session's permission mode. */
  agentSdkSetPermissionMode: (wsId: string, mode: AgentPermissionMode) => Promise<void>;
  /** Enable/disable Remote Control for the workspace's structured session
   *  (parity with Claude Code's `/remote-control`). Starts the session lazily if
   *  needed. State surfaces back on `agent:event` as a `session/remote-control`
   *  event folded into `AgentSession.remoteControl` (URL to open on another
   *  device on enable, or an error). */
  agentSdkSetRemoteControl: (wsId: string, enabled: boolean) => Promise<void>;
  /** Current MCP server statuses for the `/mcp` popover (SDK
   *  `mcpServerStatus()`). Starts the session lazily if needed (CC's /mcp also
   *  runs in-session). Also broadcast on `agent:event` as `session/mcp`. */
  agentSdkMcpStatus: (wsId: string) => Promise<AgentMcpServer[]>;
  /** Enable/disable one MCP server on the live session (SDK `toggleMcpServer`,
   *  no restart; the CLI persists the toggle). Resolves with the refreshed
   *  server list; also emits a transcript notice + `session/mcp` refresh. */
  agentSdkMcpToggle: (wsId: string, serverName: string, enabled: boolean) => Promise<AgentMcpServer[]>;
  /** Reconnect one MCP server (the popover's retry for failed/needs-auth).
   *  Resolves with the refreshed list; outcome also lands as a notice. */
  agentSdkMcpReconnect: (wsId: string, serverName: string) => Promise<AgentMcpServer[]>;
  /** Re-enumerate the server list from scratch by RESTARTING the CLI process.
   *  The only way to pick up account-level connector changes (claude.ai
   *  connectors + their `mcpsrv_` ids are resolved once at process start), and
   *  notably NOT something an app relaunch achieves — the detached keeper
   *  survives that. The conversation is preserved (the resume id is kept, so
   *  the fresh process resumes it); only the OS process is replaced. Rejects
   *  if a turn is in flight. Resolves with the refreshed list. */
  agentSdkMcpRefresh: (wsId: string) => Promise<AgentMcpServer[]>;
  /** Run the OAuth flow for a needs-auth MCP server (CC's /mcp authenticate):
   *  opens the authorization link in the SYSTEM browser and resolves — with
   *  the refreshed list — once the fresh token lands and the server
   *  reconnects, or on timeout/failure (outcome lands as a notice either
   *  way). LONG-RUNNING: pends while the user completes the flow (up to
   *  ~3 min); the popover row shows a waiting state meanwhile. */
  agentSdkMcpAuth: (wsId: string, serverName: string) => Promise<AgentMcpServer[]>;
  /** History backfill: the workspace's persisted on-disk session transcript
   *  converted to AgentEvents (empty when there is nothing to backfill). The
   *  renderer folds these through the same queue as live events. */
  agentSdkHistory: (wsId: string) => Promise<AgentEvent[]>;
  /** The model a fresh structured session WILL start on when no explicit
   *  `ws.model` is set — the account's default, read from Claude Code's
   *  `settings.json` precedence. Lets the Model dropdown show the real value
   *  (e.g. `opus[1m]`) before the first turn instead of a placeholder. '' when
   *  nothing configures it (the CLI's own built-in default, only resolvable once
   *  a session inits). */
  agentSdkDefaultModel: (wsId: string) => Promise<string>;
  /** Open a finished background-task's transcript file (the SDK
   *  `task_notification.output_file`) with the OS handler. Resolves `true` when
   *  opened, `false` when the path is missing/not a file. Backs the "Background
   *  tasks" panel's "View transcript" link. */
  agentSdkOpenTaskTranscript: (filePath: string) => Promise<boolean>;
  /** Kill a running background task (`Query.stopTask`). Resolves `true` when
   *  the CLI accepted the request, `false` when no live session exists or the
   *  SDK call failed (a `warning` notice is emitted in that case).
   *
   *  The card does NOT flip to "Stopped" from this call — the CLI's own
   *  `task_notification { status: 'stopped' }` does, through the normal event
   *  fold. So a settled card is evidence the task actually died, never merely
   *  that the button was pressed. */
  agentSdkStopTask: (wsId: string, taskId: string) => Promise<boolean>;
  /** Move in-flight FOREGROUND work (a blocking Bash call or subagent) into the
   *  background — the SDK's Ctrl+B parity (`Query.backgroundTasks`). Omit
   *  `toolUseId` to background everything in flight; pass one to target a single
   *  tool_use block. Resolves `true` when at least one task was backgrounded,
   *  `false` when there was nothing to background (a real contract outcome, not
   *  an error).
   *
   *  NOTE: despite the name this does NOT return background-task state. No
   *  state-returning background-task method exists on the SDK `Query` interface
   *  (0.3.241); live state comes from the organic `background_tasks_changed`
   *  level signal folded into `AgentSession.tasks`. */
  agentSdkBackgroundTasks: (wsId: string, toolUseId?: string) => Promise<boolean>;
  /** #896 — the messages sent and not yet read, as the window's tray shows them (the CLI's `agent queue-list`). */
  agentSdkQueueList: (wsId: string) => Promise<AgentQueuedPrompt[]>;
  /** #896 — the live background tasks of the workspace's session (the tasks panel's source; the CLI's `agent tasks-list`). */
  agentSdkTaskList: (wsId: string) => Promise<BackgroundTask[]>;
  /** #896 (absorbs #259) — compact the workspace's context: delivers the composer's literal `/compact [instructions]` through the same
   *  send path as a human prompt. Resolves `queued` when a turn is running (it runs at that turn's end), else `sent`. */
  agentSdkCompact: (wsId: string, instructions?: string) => Promise<'sent' | 'queued'>;
  /** Skills (slash commands) available to the workspace's agent, for the
   *  composer's `/` autocomplete. */
  agentSkills: (wsId: string) => Promise<AgentSkillInfo[]>;
  /** Models the workspace's Claude runtime offers (live `supportedModels()`
   *  when a session runs, else the per-account cache). [] means "unknown" —
   *  the renderer then falls back to its static list (model-util.ts). */
  agentModels: (wsId: string) => Promise<AgentModelInfo[]>;

  // --- Embedded browser panel ---
  // A per-workspace in-window browser (an Electron WebContentsView) the user
  // drives manually AND the agent drives with `orchestra browser`. The renderer
  // owns opening/positioning; navigation state pushes back on `onBrowserEvent`.
  /** Show the panel for `wsId` (creating the native view on first call) and
   *  return its current state. Hides any other workspace's panel. */
  browserShow: (wsId: string) => Promise<BrowserPanelState>;
  /** Hide the panel (stops compositing) without destroying its page/history. */
  browserHide: (wsId: string) => Promise<void>;
  /** Navigate the panel to a URL / bare domain (opens it if needed). */
  browserNavigate: (wsId: string, url: string) => Promise<BrowserPanelState>;
  browserBack: (wsId: string) => Promise<void>;
  browserForward: (wsId: string) => Promise<void>;
  browserReload: (wsId: string) => Promise<void>;
  /** Position/size the native view over the renderer's `.browser-pane` rect. */
  browserSetBounds: (wsId: string, bounds: BrowserBounds) => Promise<void>;
  /** Current navigation state (a freshly-mounted panel re-requests this). */
  browserState: (wsId: string) => Promise<BrowserPanelState>;
  /** The workspaces an agent is browsing right now (#1165): the sidebar row's mark. The pull for the first paint; changes come on `onBrowserAgentBrowsing`. */
  browserAgentBrowsing: () => Promise<AgentBrowsing[]>;

  // --- Browser tabs (the human's tab strip, #393) ---
  // The cap of 8 per workspace and who-closes-what live in src/shared/browser-tab-policy.ts;
  // a refused operation RESOLVES `{ok:false, reason, message}` (never rejects) so the strip can
  // show the message. Every change is also pushed on `onBrowserEvent` (state.tabs / activeTabId).
  /** Open a new tab (activated), optionally loading `url`. Refused over the cap. */
  browserTabNew: (wsId: string, url?: string) => Promise<BrowserTabResult>;
  /** Make `tabId` the active tab (the one composited and the URL bar follows). */
  browserTabActivate: (wsId: string, tabId: BrowserTabId) => Promise<BrowserTabResult>;
  /** Close `tabId`. Closing the last tab leaves one fresh blank tab. */
  browserTabClose: (wsId: string, tabId: BrowserTabId) => Promise<BrowserTabResult>;

  // --- Profils navigateur (#400, ADR 0010) — HUMAN-FACING only ---
  // Registered by main/browser-profiles-ipc.ts, NOT from the generic api-handlers table: every write is refused unless
  // the call comes from the app's own window, and no CLI verb / socket route / agent tool exists for any of them.
  // A refused operation RESOLVES `{ok:false, reason, message}` (never rejects).
  /** The profils navigateur on record. */
  browserProfiles: () => Promise<BrowserProfile[]>;
  browserProfileCreate: (name: string) => Promise<BrowserProfileResult>;
  browserProfileRename: (id: BrowserProfileId, name: string) => Promise<BrowserProfileResult>;
  /** Delete: detaches the workspaces carrying it, reloads their tabs ephemeral, clears the partition's storage. */
  browserProfileDelete: (id: BrowserProfileId) => Promise<BrowserProfileResult>;
  /** Attach (or switch to) a profile for ALL of the workspace's tabs; `null` returns it to navigation éphémère. */
  browserProfileAttach: (wsId: string, profileId: BrowserProfileId | null) => Promise<BrowserProfileResult>;

  // --- Synchro Chrome settings (#1162) — HUMAN-FACING only ---
  // Registered by main/chrome-sync-settings-ipc.ts: every change is refused unless it comes from the app's own window.
  chromeSyncState: () => Promise<ChromeSyncView>;
  chromeSyncSetEnabled: (enabled: boolean) => Promise<ChromeSyncResult>;
  /** Add a site exclu (it covers its subdomains). */
  chromeSyncExclude: (site: string) => Promise<ChromeSyncResult>;
  /** Take a site off the list: the synchro resumes for it. */
  chromeSyncInclude: (site: string) => Promise<ChromeSyncResult>;

  // --- Design mode (the browser pane's element picker) ---
  // The user arms design mode from the browser toolbar, hovers to highlight,
  // and clicks an element; the pick (HTML + computed-style subset + cropped
  // screenshot + selector/url) lands in the agent composer as one attachment.
  // See src/shared/design-mode.ts for the shapes and src/main/browser-panel.ts
  // for why the highlight is an in-page overlay rather than CDP's Overlay
  // domain.
  /** Arm the in-page picker (injects the highlight overlay). Idempotent. */
  browserDesignArm: (wsId: string) => Promise<void>;
  /** Disarm the picker. Safe when it was never armed. */
  browserDesignDisarm: (wsId: string) => Promise<void>;
  /** Poll for a completed pick. `null` = nothing picked yet (keep polling),
   *  `{cancelled:true}` = the user pressed Escape in the page, otherwise the
   *  captured {@link DesignPick}. Polled rather than pushed because the picker
   *  deliberately holds no CDP event subscription (one debugger, one attach). */
  browserDesignPoll: (wsId: string) => Promise<DesignPick | { cancelled: true } | null>;

  // #1187 (ADR 0016: every action has a command) — the window's preferences, read / written for `orchestra settings … ui.…`, and the orders the
  // app passes on to its window on behalf of a command (open a panel, arm design mode, re-read what a command changed).
  windowPrefs: () => Promise<WindowPrefs>;
  setWindowPref: (key: string, value: string | number) => Promise<{ ok: true } | { ok: false; error: string }>;
  windowCommandReply: (id: number, reply: WindowCommandReply) => Promise<void>;
  onWindowCommand: (cb: (order: WindowCommandEnvelope) => void) => () => void;

  onPtyData: (cb: (id: string, data: string) => void) => () => void;
  onPtyExit: (cb: (id: string, code: number) => void) => () => void;

  // Sandbox cross-machine ownership (one driver, other machines read-only).
  /** Latest ownership state for a sandbox-hosted workspace's endpoint, or null
   * for local workspaces / before the shim's first broadcast. */
  sandboxControlState: (id: string) => Promise<SandboxControlState | null>;
  /** Ask the sandbox to make THIS machine the driver for the workspace's
   * endpoint (explicit take-over; the previous driver drops to read-only). */
  takeSandboxControl: (id: string) => Promise<void>;
  /** Ownership broadcasts, pushed on attach and every change. Keyed by
   * endpoint — one sandbox's state covers every workspace it hosts. */
  onSandboxControl: (cb: (state: SandboxControlState) => void) => () => void;

  // Git / Diff
  getDiffStats: (id: string) => Promise<DiffStats>;
  /** On-disk size (bytes) of every workspace's worktree, keyed by workspace
   *  id; absent ids have no worktree. One `btrfs filesystem du` pass reporting
   *  exclusive (reclaimable) bytes where available, else one apparent-size
   *  `du` pass — `exclusive` says which the numbers are. */
  getWorktreeSizes: () => Promise<WorktreeSizes>;
  /** One live sample of Orchestra's local footprint: CPU/memory per PTY
   *  session's process tree, Electron's own processes, and a cached `du` pass
   *  over the data dirs. The Resources page polls this every ~2s while open;
   *  there is no push channel — sampling only happens on demand. */
  sampleResources: () => Promise<ResourceSnapshot>;
  /** Per-branch CI verdict (GitHub Actions), from the repo-wide cached feed. */
  findChecks: (id: string) => Promise<ChecksForBranch>;
  /** Hand the branch's failing CI run to the workspace's agent to fix — live
   * SDK turn / live PTY / wake, whichever applies. */
  fixChecks: (id: string) => Promise<{ status: 'requested' }>;
  /** Pinned Linear tickets — the sidebar's Tickets section. */
  listTickets: () => Promise<PinnedTicket[]>;
  /** The two default models new workspaces are pinned to (GLOSSARY.md "Default model"). */
  modelDefaults: () => Promise<ModelDefaults>;
  /** Patch the defaults; resolves with the normalized, persisted value. */
  setModelDefaults: (next: Partial<ModelDefaults>) => Promise<ModelDefaults>;
  /** The two default reasoning efforts (GLOSSARY.md "Default effort"). */
  effortDefaults: () => Promise<EffortDefaults>;
  /** Patch the effort defaults; resolves with the normalized, persisted value. */
  setEffortDefaults: (next: Partial<EffortDefaults>) => Promise<EffortDefaults>;
  /** The Bloc HTML switch (#418, ADR 0011): ON unless the human turned it off. */
  /** « T'attend » (#1135): the open waits, oldest first; a change pushes the whole set. */
  listHumanWaits: () => Promise<HumanWait[]>;
  /** End one wait (« rien à faire » by default). `ok:false` when it was already ended. */
  settleHumanWait: (id: string, how?: HumanWaitEnd) => Promise<{ ok: boolean }>;
  onHumanWaitsUpdate: (cb: (waits: HumanWait[]) => void) => () => void;
  /** Judging of turn ends — OFF by default. */
  waitJudgeEnabled: () => Promise<boolean>;
  setWaitJudgeEnabled: (next: boolean) => Promise<boolean>;
  /** Keep one workspace's messages from the judge. */
  setJudgingExcluded: (id: string, excluded: boolean) => Promise<void>;
  blocHtmlEnabled: () => Promise<boolean>;
  /** Persist the switch; resolves with the stored value. Sessions started afterwards follow it; a running turn is untouched. */
  setBlocHtmlEnabled: (next: boolean) => Promise<boolean>;
  /** #352: days after an agent-spawned workspace's archive before the host deletes it (if nothing would be lost). 0 = off. Default 7. */
  cleanupDelayDays: () => Promise<number>;
  /** Persist the delay (whole days, 0 = off). An invalid value writes nothing and resolves `{ok:false,error}`. */
  setCleanupDelayDays: (days: number) => Promise<{ ok: true; days: number } | { ok: false; error: string }>;
  /** #352: the dry run of the automatic delete — what would be deleted, what is kept and why. Writes nothing. */
  workspaceCleanupReport: () => Promise<string>;
  /** The Vague endormie delays (#429): minutes before a quiet vague is declared asleep, and before the human is told after the coordinator's Relance. Defaults 10 / 15. */
  vagueDelays: () => Promise<WaveDelays>;
  /** Persist both delays (validated: whole minutes, 1 … 1440). Applies at the sweep's next pass — no restart. An invalid value writes nothing and resolves `{ok:false,error}`. */
  setVagueDelays: (next: WaveDelays) => Promise<{ ok: true; delays: WaveDelays } | { ok: false; error: string }>;
  /** #351 — hours before the host releases a forgotten worker (0 = off, default 24). */
  /** #1137: the model that judges a turn end for « T'attend ». */
  waitJudgeModel: () => Promise<string>;
  /** #1137: choose it; an unknown model is refused (throws the reason). */
  setWaitJudgeModel: (model: string) => Promise<string>;
  /** #1137: « Il m'attendait » — open the wait the judge missed on this workspace and count one miss per turn. */
  markMissedWait: (workspaceId: string) => Promise<MarkMissedWaitResult>;
  congeDelayHours: () => Promise<number>;
  setCongeDelayHours: (hours: number) => Promise<{ ok: true; hours: number } | { ok: false; error: string }>;
  /** The marks of the asleep vagues the human was told about (#429) — the boot / reload pull; later changes ride `onVagueMarks`. */
  vagueMarks: () => Promise<WaveMarks>;
  /** The whole set, pushed (`vague:update`) whenever it changes: a mark appears, a member resumes, the pending count moves. */
  onVagueMarks: (cb: (marks: WaveMarks) => void) => () => void;
  /** Relancer (#429): nudge the coordinator of this asleep vague again. Never to a coordinator without a parent (its conversation is the human's). */
  relanceVague: (runId: string) => Promise<'sent' | 'held' | 'pending' | 'failed' | 'no-parent' | 'not-wakeable' | 'not-asleep'>;
  /** The memory guard (#285): thresholds + toggle, the guard state, and a FRESH MemAvailable reading beside them. */
  memoryGuard: () => Promise<MemoryGuardView>;
  /** Patch the thresholds / toggle. Validated (critical < Admission): an invalid patch writes nothing and resolves `{ok:false,error}`.
   *  A valid one applies HOT — the guard re-samples at once, no restart. */
  setMemoryGuard: (next: Partial<MemoryGuardSettings>) => Promise<MemoryGuardSetResult>;
  /** Accès mobile (#334): settings + the server process health + the one-time `tailscale serve` command + the pairing fragment. */
  accesMobile: () => Promise<AccesMobileView>;
  /** Patch the settings. Invalid (or enabling without a login) writes nothing and resolves `{ok:false,error}`; a valid patch
   *  (re)starts or stops the server process at once. */
  setAccesMobile: (next: Partial<AccesMobileSettings>) => Promise<AccesMobileSetResult>;
  /** « Regenerate token » (#336): a new pairing token; the previous one is refused from the next request on. Resolves the fresh view. */
  regenerateAccesMobileToken: () => Promise<AccesMobileView>;
  /** Bot slack (#813): settings + the Slack process health + which tokens are stored (never their value). */
  slackBot: () => Promise<SlackBotSettingsView>;
  /** Patch the settings (enabling without a Slack user id is refused); a valid patch (re)starts or stops the process at once. */
  setSlackBot: (next: Partial<SlackBotSettings>) => Promise<SlackBotSetResult>;
  /** #1079: the open écoutes of every workspace and whether Slack hears anything — the boot / reload pull; changes ride `onSlackEcoutes`. */
  slackEcoutes: () => Promise<SlackListeningSnapshot>;
  /** #1079: the whole set, pushed (`slack:ecoutes`) on every open / change / close and every Slack health change. */
  onSlackEcoutes: (cb: (snapshot: SlackListeningSnapshot) => void) => () => void;
  /** #1079: the human's Stop — closes the écoute on the host. False when it was not open. */
  stopSlackEcoute: (id: string) => Promise<boolean>;
  /** Store (or, blank, clear) one token in the keyring: `bot` = `xoxb-…`, `app` = `xapp-…`. */
  setSlackBotToken: (kind: 'bot' | 'app' | 'user', token: string) => Promise<SlackBotSetResult>;
  /** Re-fetch every pinned ticket from Linear in ONE batched request and
   *  return the refreshed list. Throws if Linear is unreachable / unauthorized,
   *  so the caller can distinguish that from "nothing pinned". */
  refreshTickets: () => Promise<PinnedTicket[]>;
  /** Un-pin a ticket by identifier. Never modifies the issue in Linear. */
  removeTicket: (identifier: string) => Promise<void>;
  /** Create a worktree + agent for a pinned ticket and graduate it out of the
   *  Tickets section. `repoPath` must be a registered repo. */
  spawnFromTicket: (identifier: string, repoPath: string) => Promise<{ workspaceId: string }>;
  listBranches: (id: string) => Promise<string[]>;
  switchBranch: (id: string, branch: string) => Promise<Workspace>;

  // Repo scripts (setup / archive)
  getRepoScripts: (repoPath: string) => Promise<RepoScripts>;
  setRepoScripts: (repoPath: string, scripts: RepoScripts) => Promise<RepoEntry>;
  retrySetup: (id: string) => Promise<void>;
  /** Returns the captured stdout+stderr of the most recent setup-script run
   * for this workspace, or `''` if none has run. */
  readSetupLog: (id: string) => Promise<string>;
  /** #612 — what the pane of a no-agent workspace shows: its command, the tail of its log (Chromium noise counted, not shown) and, when it owns a fan-out run, the run's tickets read from its journal. Files only; null = not a no-agent workspace. */
  noAgentPane: (id: string, phaseOnly?: boolean) => Promise<NoAgentPaneData | null>; // #977: `phaseOnly` = the sidebar row's poll (the Boucle's phase, no log read)

  // Voice dictation (composer mic). Frontend-local like pickDirectory: the
  // handlers live in src/main/voice.ts, not the api-handlers table, and the
  // feature self-gates on local STT models existing (voiceAvailable -> false
  // hides the mic button entirely).
  voiceAvailable: () => Promise<boolean>;
  /** Begin (or re-configure) a dictation/edit session for a workspace. */
  voiceStart: (wsId: string, opts: VoiceStartOptions) => Promise<boolean>;
  /** One ~100ms chunk of 16kHz mono Int16 PCM from the renderer's mic worklet. */
  voicePcm: (wsId: string, pcm: ArrayBuffer) => Promise<void>;
  /** Mic released: flush the buffered utterance as a final. */
  voiceStop: (wsId: string) => Promise<void>;

  /** #1046: gestures and abandons the window reports for the feature counts (frontend-local: the app records them). */
  reportUsage: (batch: WindowReport[]) => Promise<void>;

  // Events
  /** Voice pipeline events (partial/final/clean/revision…), keyed by workspace.
   *  Partials arrive ~1/s while dictating — cheap enough to setState directly. */
  onVoiceEvent: (cb: (wsId: string, event: VoiceEvent) => void) => () => void;
  /** Pushed whenever the pinned-ticket list changes (pin/un-pin/refresh/graduate). */
  onTicketsUpdate: (cb: (tickets: PinnedTicket[]) => void) => () => void;

  /** Pushed when a workspace's parked-inbox count changes — including drains
   *  performed by the `inbox-instruction.sh` hook, which the main process never
   *  initiates, so the tray retracts instead of showing stale rows (issue #64). */
  onInboxUpdate: (cb: (wsId: string, count: number) => void) => () => void;
  onWorkspaceUpdate: (cb: (w: Workspace) => void) => () => void;
  onWorkspaceRemoved: (cb: (id: string) => void) => () => void;
  /** Batched removal: fires once with all ids from a `deleteWorkspaces` call so
   * the renderer prunes them in a single store update instead of one per id. */
  onWorkspacesRemoved: (cb: (ids: string[]) => void) => () => void;
  /** Progress ticks during a `deleteWorkspaces` run, so the UI can advance its
   * "Deleting N of M" bar as each worktree is reaped. */
  onWorkspacesDeleteProgress: (cb: (done: number, total: number) => void) => () => void;
  onWorkspaceFocus: (cb: (id: string) => void) => () => void;
  onAgentFinished: (cb: (id: string, focused: boolean) => void) => () => void;
  /** Fires when Claude's Notification hook fires — typically the 60s idle
   * "waiting for your input" reminder. `focused` reflects the main-process
   * window focus state at hook-time. */
  onAgentNeedsInput: (cb: (id: string, focused: boolean) => void) => () => void;
  /** Ephemeral per-tool activity. Fires with the tool name on Claude's
   *  PreToolUse hook (the agent is about to run Bash/Edit/…) and with `null`
   *  on PostToolUse / turn end. Not persisted — purely a live UI label. */
  onAgentTool: (cb: (id: string, tool: string | null) => void) => () => void;
  /** Ephemeral context-window size, in tokens, of the agent's session. Fires
   *  after each tool and at turn end, derived from the session transcript's
   *  latest main-chain assistant usage (the `/context` "used" figure). Not
   *  persisted — purely a live UI label. */
  onAgentContext: (cb: (id: string, tokens: number) => void) => () => void;
  /** The structured-agent-view event stream: fires once per normalized
   *  {@link AgentEvent} the SDK session produces, keyed to the workspace. The
   *  renderer folds these into an AgentSession (src/shared/agent-events.ts).
   *  This is the hottest event channel (token deltas) — subscribers MUST batch
   *  (RAF-coalesce) rather than setState per event. */
  onAgentEvent: (cb: (wsId: string, event: AgentEvent) => void) => () => void;
  /** Fires whenever a workspace's embedded browser panel navigates (manually or
   *  agent-driven): URL, title, loading, and back/forward availability. Drives
   *  the panel's URL bar / tab / nav buttons. Keyed by workspace id. */
  onBrowserEvent: (cb: (wsId: string, state: BrowserPanelState) => void) => () => void;
  /** The whole set of workspaces an agent is browsing, pushed whenever it changes (#1165). */
  onBrowserAgentBrowsing: (cb: (list: AgentBrowsing[]) => void) => () => void;
  /** #1163: an agent asks to sign in from 1Password — told before the approval is asked, and when the request ends. */
  onBrowserSignIn: (cb: (notice: BrowserSignInNotice) => void) => () => void;
  /** Fires whenever a repo's base-branch sync state changes (started a
   *  fetch, finished a fetch, ahead/behind count moved). One event per
   *  state transition, keyed by repoPath. */
  onRepoSyncState: (cb: (s: RepoSyncState) => void) => () => void;
  /** Fires whenever the main process fetches a fresh usage snapshot (~every
   *  60s). Carries the latest 5h/7d utilization and reset times. */
  onUsageUpdate: (cb: (snap: UsageSnapshot) => void) => () => void;
  /** Fires whenever the main process refreshes any account's usage (driven by
   *  the >=180s-cached poller). Carries the full per-account status map so the
   *  renderer can replace its account-usage state wholesale. */
  onAccountUsageUpdate: (cb: (byId: Record<string, AccountUsageStatus>) => void) => () => void;
  /** Fires when the workspace→account mapping changes (accounts edited, a repo
   *  env changed, or workspaces added/removed). Carries the full map. */
  onWorkspaceAccountsUpdate: (cb: (byId: Record<string, WorkspaceAccount>) => void) => () => void;
  /** Fires whenever the set of registered repos changes — e.g. a repo added
   *  over the unix socket by the CLI or a peer agent. Carries the full,
   *  refreshed repo list so the renderer can replace its state wholesale. */
  onReposUpdate: (cb: (repos: RepoEntry[]) => void) => () => void;
}

declare global {
  interface Window {
    orchestra: OrchestraAPI;
  }
}
