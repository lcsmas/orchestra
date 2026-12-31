import { create } from 'zustand';
import { reconcileTasks, runningScripts } from '../shared/background-scripts';
import { pickStatsIds, type StatsPollMark } from '../shared/stats-poll';
import { reportGesture } from './usage-gestures';
import { scoped } from './log';

/** Store-scoped renderer logger. The store is where backend data becomes UI
 *  state, so a swallowed failure here is exactly what surfaces as a section
 *  that "just doesn't show anything". */
const slog = scoped('store');

import type { HostLinkState } from '../shared/hostd-protocol';
import { cameBack, nextStatuses, repoKey, type MachineStatus } from '../shared/machines';
import type {
  Account,
  AccountUsageStatus,
  AgentEvent,
  AgentSession,
  CreateWorkspaceInput,
  LinearIssue,
  PinnedTicket,
  RepoEntry,
  RepoSyncState,
  UsageSnapshot,
  Workspace,
  WorkspaceAccount,
  BrowserSignInNotice,
} from '../shared/types';
import type { InboxBlock } from '../shared/inbox-blocks';
import type { HumanGateView } from '../shared/human-gates';
import type { HumanWait } from '../shared/human-waits';
import type { PauseMode } from '../shared/pause-lifecycle';
import type { PauseUiOverview, PauseUiReleaseResult, PauseUiWriteResult } from '../shared/pause-ui';
import { newerOverview } from '../shared/pause-ui-view';
import { dismissedWith, newerBanner, type MemoryBannerState } from '../shared/memory-banner';
import { newerWatchers, type WatchersStatus } from '../shared/watcher-status';
import { newerWaveMarks, type WaveMarks } from '../shared/wave-human';
import type { AgentBrowsing } from '../shared/browser-agent-activity';
import { channelNames, newerSlackListenings, type SlackListeningSnapshot } from '../shared/slack-listening-view';
import type { DesignPick } from '../shared/design-mode';
import { clearPendingAnswerable, emptySession, foldEvents } from '../shared/agent-events';
import { pickFallbackActive, pushHistory } from './active-fallback';
import { pickInitialActive, readLastActive, writeLastActive } from './last-active-pref';
import { createAgentEventQueue } from './agent-event-queue';
import { dialog } from './components/Dialog';
import { dlog, debugEnabled } from './debug';
import { isWorkspaceRemoved, noteWorkspacesRemoved } from './removed-workspaces';
import { mergeHistoryIntoLive } from './history-backfill';
import { answerWindowCommand } from './window-commands';
import { getSelectedSoundId, setSelectedSoundId, SOUNDS } from './chime';
import { setSidebarDensity, sidebarDensity } from './sidebar-density';
import { setTranscriptDensity, transcriptDensity } from './transcript-density';
import { readVoiceDictionaryRaw, writeVoiceDictionary } from './voice-dictionary';

// How many workspace probes (each an IPC → git/gh subprocess in main) a poll
// fans out at once. The polls used to `Promise.all` over every workspace, so a
// user with many workspaces fired a burst of N concurrent subprocesses every
// 8s — a periodic main-process spike felt as a hitch (e.g. while typing).
// Bounding the fan-out flattens that spike; the poll just takes a couple extra
// ticks to walk the tail, which is invisible at these cadences.
const POLL_CONCURRENCY = 4;

/** Map `items` through `fn` with at most `POLL_CONCURRENCY` in flight, in the
 *  order the pool drains them (order-independent — callers key results by id). */
const statsPolled = new Map<string, StatsPollMark>();

async function mapBounded<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(POLL_CONCURRENCY, items.length) }, worker));
  return out;
}

interface State {
  repos: RepoEntry[];
  workspaces: Workspace[];
  /** Worktree size in bytes, keyed by workspace id. Refreshed off the hot
   *  stats poll (on load / workspace-set change) since the scan is heavier. */
  sizes: Record<string, number>;
  /** True when `sizes` are btrfs exclusive (reclaimable) bytes; false when
   *  they're apparent `du` sizes (non-btrfs fallback). Drives tooltip copy. */
  sizesExclusive: boolean;
  /** Pinned Linear tickets — the sidebar's Tickets section. Ordered as the
   *  main process stores them (pin order), and replaced wholesale on every
   *  `tickets:update` push, so the renderer never merges ticket state. */
  tickets: PinnedTicket[];
  /** Ephemeral name of the tool each agent is currently running (Bash, Edit,
   *  …), keyed by workspace id. Driven by `agent:tool` events; absent when the
   *  agent is between tools or idle. Never persisted. */
  tools: Record<string, string>;
  /** Context-window size (tokens) of each agent's session, keyed by workspace
   *  id. Seeded on load from each workspace's persisted `contextTokens` (the
   *  last turn-end figure) so the sidebar badge shows immediately at startup,
   *  before any agent has run. Thereafter driven live by `agent:context` events,
   *  which overwrite the seed the moment the agent next takes a turn. Absent for
   *  a workspace that has never completed a turn. */
  contextTokens: Record<string, number>;
  /** Folded structured-agent-view session per workspace, keyed by workspace id.
   *  Built by replaying the `agent:event` stream (the Claude Agent SDK channel)
   *  through the pure `foldEvent`/`foldEvents` reducer. Absent until a workspace's
   *  structured tab is opened and the first event lands. This is the hottest
   *  channel in the app (streaming token deltas), so events are RAF-batched — one
   *  `setState` per animation frame regardless of how many deltas arrived — via
   *  the module-scope queue below. See `agent-event-queue.ts`. */
  agentSessions: Record<string, AgentSession>;
  /** Design-mode picks captured from a workspace's browser pane but not yet
   *  drained into its composer, keyed by workspace id.
   *
   *  This queue is what makes a pick survive a composer that is not mounted:
   *  the user can be on another workspace entirely, arm
   *  design mode, click an element, and the pick waits here until the composer
   *  mounts and drains it. Putting the pick in the STORE rather than pushing it
   *  at a component is the whole reason requirement "deliver even if the
   *  composer isn't open" needs no separate draft-persistence path.
   *
   *  Drained by the Composer (AgentView) via `takeDesignPicks`, which
   *  returns and clears a workspace's queue in one atomic set. Never persisted —
   *  a pick is a live editing gesture, not durable state. */
  designPicks: Record<string, DesignPick[]>;
  /** Peer messages parked on disk for a workspace that was unreachable, keyed
   *  by workspace id (issue #64). Source of truth is the inbox FILE, which a
   *  shell hook can drain without the main process's involvement — so this is a
   *  cache refreshed by `inbox:update` events, never authoritative. */
  parkedInbox: Record<string, InboxBlock[]>;
  /** Monotonic drain-generation per workspace, bumped on every `inbox:update`
   *  (issue #91). The composer's file re-derive (`refreshInbox`) snapshots this
   *  BEFORE its async `listInbox` read and discards its own write if the gen
   *  advanced meanwhile — a watcher-driven retract that landed during the read
   *  is strictly fresher, so a stale read must not clobber it back. Without this,
   *  the turn-start re-derive races the CLI hook's `rm` (status flips `running`
   *  the instant the prompt is queued, BEFORE the hook drains the file) and
   *  re-writes an already-delivered block over the watcher's correct retract —
   *  resurrecting the exact #91 stale chip. Never persisted. */
  parkedInboxGen: Record<string, number>;
  /** OPEN human-directed decision gates (#161), fleet-wide, oldest first. The
   *  bus DB row is the source of truth; this is a cache replaced WHOLESALE on
   *  every `human-gates:update` push (never merged — a snapshot cannot drift the
   *  way a delta can). The asking workspace's inline row filters it by
   *  `askedBy === workspaceId`. */
  humanGates: HumanGateView[];
  /** « T'attend » (#1135): the open waits; replaced wholesale on every `human-waits:update` push. */
  humanWaits: HumanWait[];
  /** Fleet Pause state (#257): carriers + rosters + Bilan, per-coordinator controls, per-workspace badges. The bus is the source of truth; this is a cache replaced
   *  WHOLESALE on every `pause:update` push and by every write's own reply (a snapshot cannot drift). null = not loaded yet; `available:false` = the bus is down (say so — never
   *  paint it as "nothing is paused"). */
  pauseOverview: PauseUiOverview | null;
  /** The memory banner's state (#289, D-pick3): pushed by main on change, replaced WHOLESALE (null = not loaded yet). The banner is visible while `kind !== 'none'` and not dismissed. */
  memoryBanner: MemoryBannerState | null;
  /** #1163: the connexion assistée waiting on the human (one at a time), pushed by the app. null = none. */
  signInNotice: BrowserSignInNotice | null;
  /** Directory-watcher health (#330, D-Q8 A): every armed watcher's state, replaced WHOLESALE by the boot pull and by each `watchers:update` push (the later reading wins). The sidebar strip shows while any is degraded. null = not loaded yet. */
  watchers: WatchersStatus | null;
  /** #457 — the app's link to the daemon, pushed by the app's own main process (`hostd:link`). null = the app hosts the fleet itself (no daemon link). */
  hostLink: HostLinkState | null;
  /** ADR 0021: the Remote machines' states, pushed by the app; empty with none configured. */
  machines: MachineStatus[];
  /** The workspaces an agent is browsing (#1165): the sidebar row's mark. Replaced WHOLESALE by each `browser:agentBrowsing` push; null = not loaded yet. */
  agentBrowsing: AgentBrowsing[] | null;
  /** The workspaces whose Browser pane the HUMAN opened (per workspace: a shared flag created a view per workspace visited). No agent command writes it (#1165). */
  browserOpenIds: ReadonlySet<string>;
  toggleBrowserPane: (wsId: string) => void;
  /** The mark was clicked: show `wsId` with its pane open, on the agent's current tab. */
  openAgentBrowser: (wsId: string) => Promise<void>;
  /** The asleep vagues the human was told about (#429): replaced WHOLESALE by the boot pull and by each `vague:update` push (the later reading wins). The coordinator's row carries the mark, the members' rows are dimmed. null = not loaded yet. */
  vagueMarks: WaveMarks | null;
  /** #1079: the open Slack écoutes of every workspace (null until read). */
  slackEcoutes: SlackListeningSnapshot | null;
  slackChannelNames: Record<string, string>;
  /** The keys (episode + kind [+ Pause cycle]) of every banner « Masquer » hid since the last recovery; any other key shows again (escalation, new Pause cycle, next episode). */
  memoryBannerDismissed: readonly string[];
  dismissMemoryBanner: () => void;
  /** The Bloc HTML switch (#418, FI-2): false until the boot read answers (and when it fails) — no model HTML renders on a guess. The renderer hook reads this; the Settings switch writes it from the host's echo. */
  blocHtmlEnabled: boolean;
  /** Per-repo base-branch sync state (behind/ahead of origin/<base>),
   *  keyed by repoPath. Updated by `repo:syncState` events. */
  repoSync: Record<string, RepoSyncState>;
  /** Usage status per configured account, keyed by account id. Hydrated on
   *  load and updated via `accounts:usageUpdate` events. */
  accountUsage: Record<string, AccountUsageStatus>;
  /** Which account each workspace logs in as (identity only — no tokens),
   *  keyed by workspace id. */
  workspaceAccounts: Record<string, WorkspaceAccount>;
  /** Configured Claude accounts (id → label/configDir). Drives the repo
   *  header's account name. Refreshed whenever the account mapping changes. */
  accounts: Account[];
  /** Usage of Orchestra's default login (the global `~/.claude` poller), or
   *  null until the first fetch lands. Drives the "default login" badge/bars for
   *  workspaces and repos with no pinned account. Hydrated on load and updated
   *  via `usage:update` events. */
  globalUsage: UsageSnapshot | null;
  /** Whether the Help / feature-guide pane is shown over the main pane.
   *  Selecting a workspace closes it. */
  helpOpen: boolean;
  /** Settings > Browser (#400, profils navigateur). Lives in the store, not in Sidebar state, so the panel's URL-bar
   *  profile menu ("Manage profiles…") can open it too. */
  browserSettingsOpen: boolean;
  activeId: string | null;
  /** Most-recently-opened-first stack of workspace ids the user has focused
   *  this session (deduped). When the active workspace disappears — archived,
   *  deleted, or removed out from under us — the fallback selection walks this
   *  list to reopen the *previous* workspace rather than snapping to the first
   *  row in sidebar order. Session-only; not persisted. */
  openHistory: string[];
  /** Which top-level surface fills the main pane: the normal workspace panes,
   *  or the full-page Resources view (opened from the sidebar footer). The
   *  workspace panes stay mounted underneath so xterm scrollback survives a
   *  visit to the Resources page. */
  page: 'workspaces' | 'resources' | 'bus';
  loaded: boolean;

  setActive: (id: string | null) => void;
  /** Dev/verifier seam: inject a synthetic {@link AgentEvent} for a workspace
   *  through the SAME RAF-batched fold path as a real `agent:event`. Lets the
   *  E2E verifier drive the structured view deterministically (assert
   *  token-by-token rendering, RAF batching) without a live network turn. Not
   *  used in normal operation. */
  __injectAgentEvent: (workspaceId: string, event: AgentEvent) => void;
  /** Remove a permission request from a workspace's folded session the instant
   *  the user answers it. Main resolves the parked `canUseTool` call but emits
   *  NO clearing event, so the request would otherwise linger in
   *  `pendingPermissions` until the turn ends — and reappear as a stale modal if
   *  the structured view is left and re-entered (the PermissionDialog's local
   *  `answered` set resets on unmount). Clearing it in the store is durable
   *  across remounts because the store IS the source of truth. */
  resolveAgentPermission: (
    workspaceId: string,
    requestId: string,
    /** Which parked-callback map the answer settled (#21). Defaults to
     *  'permission' so the pre-#21 permission-only callers are unchanged.
     *  Required for dialogs/elicitations: clearing by requestId alone could
     *  drop a DIFFERENT card that happens to share the id. */
    kind?: 'permission' | 'user-dialog' | 'elicitation',
  ) => void;
  /** Apply an on-disk history backfill to a workspace's session.
   *
   *  History is always OLDER than anything folded live, so it is PREPENDED (and
   *  deduped by message id) rather than dropped when the session already holds
   *  messages. Dropping it is what made a reopened pane whose transcript had
   *  been evicted show only the handful of messages a background turn folded
   *  while it was unmounted. Marks `historyBackfilled` so the pane never
   *  re-reads the file on a later remount. See renderer/history-backfill.ts. */
  applyAgentHistory: (workspaceId: string, events: AgentEvent[]) => void;
  setPage: (p: 'workspaces' | 'resources' | 'bus') => void;
  setHelpOpen: (open: boolean) => void;
  setBrowserSettingsOpen: (open: boolean) => void;
  /** Fleet Pause writes (#257): the shipped writers run as the human (D-pick Q1); the typed outcome comes back untouched and the store takes the reply's fresh overview. */
  pausePause: (wsId: string, mode: PauseMode) => Promise<PauseUiWriteResult>;
  pauseResume: (wsId: string) => Promise<PauseUiWriteResult>;
  pauseRelease: (wsId: string, targets: string[] | 'all', carrierRunId?: string | null) => Promise<PauseUiReleaseResult>;
  load: () => Promise<void>;
  refreshRepos: () => Promise<void>;
  addRepo: () => Promise<RepoEntry | null>;
  removeRepo: (repoPath: string) => Promise<void>;
  createWorkspace: (input: CreateWorkspaceInput) => Promise<void>;
  createScratchWorkspace: (delegates?: boolean, machine?: string) => Promise<void>;
  addRepoOnly: () => Promise<void>;
  /** ADR 0021: register a repository that lives on a Remote machine (its path there is typed: no folder picker reaches it). */
  addRemoteRepo: (machine: string) => Promise<void>;
  archive: (id: string) => Promise<void>;
  unarchive: (id: string) => Promise<void>;
  /** Toggle the manual "unread" tag (come-back-later bookmark) on a workspace. */
  setUnread: (id: string, unread: boolean) => Promise<void>;
  deleteWorkspace: (id: string) => Promise<void>;
  deleteWorkspaces: (ids: string[]) => Promise<void>;
  importToSandbox: (id: string, endpoint: string) => Promise<void>;
  ejectFromSandbox: (id: string) => Promise<void>;
  reorderWorkspaces: (orderedIds: string[]) => Promise<void>;
  reorderRepos: (orderedPaths: string[]) => Promise<void>;
  refreshAllStats: () => Promise<void>;
  refreshSizes: () => Promise<void>;
  refreshTickets: () => Promise<void>;
  removeTicket: (identifier: string) => Promise<void>;
  spawnFromTicket: (identifier: string, repoPath: string) => Promise<void>;

  /** Queue a design-mode pick for a workspace's composer to drain.
   *  Called by BrowserPanel when the in-page picker reports a click. */
  addDesignPick: (wsId: string, pick: DesignPick) => void;
  /** Atomically return AND clear a workspace's queued picks. The composer calls
   *  this on mount and whenever the queue grows, so a pick is consumed exactly
   *  once even if two composers ever mounted for the same workspace. */
  takeDesignPicks: (wsId: string) => DesignPick[];
  /** #1187: workspaces whose panel has design mode armed — by its button or by `orchestra panel design-arm`. */
  designArmed: ReadonlySet<string>;
  setDesignArmed: (wsId: string, armed: boolean) => void;
  /** #1187: open / close a panel to a given state (a command's order; the button keeps {@link toggleBrowserPane}). */
  setBrowserPaneOpen: (wsId: string, open: boolean) => void;
  /** #1187: bumped when a command changed something a mounted view read once. */
  windowRefresh: Readonly<Record<string, number>>;
}

export const useStore = create<State>((set, get) => ({
  repos: [],
  workspaces: [],
  sizes: {},
  sizesExclusive: false,
  tickets: [],
  tools: {},
  contextTokens: {},
  agentSessions: {},
  designPicks: {},
  parkedInbox: {},
  parkedInboxGen: {},
  humanGates: [],
  humanWaits: [],
  pauseOverview: null,
  memoryBanner: null,
  signInNotice: null,
  watchers: null,
  hostLink: null,
  machines: [],
  vagueMarks: null,
  agentBrowsing: null,
  browserOpenIds: new Set<string>(),
  designArmed: new Set<string>(),
  setDesignArmed: (wsId, armed) =>
    set((s) => {
      if (s.designArmed.has(wsId) === armed) return {};
      const next = new Set(s.designArmed);
      if (armed) next.add(wsId);
      else next.delete(wsId);
      return { designArmed: next };
    }),
  setBrowserPaneOpen: (wsId, open) =>
    set((s) => {
      if (s.browserOpenIds.has(wsId) === open) return {};
      const next = new Set(s.browserOpenIds);
      if (open) next.add(wsId);
      else next.delete(wsId);
      return { browserOpenIds: next };
    }),
  windowRefresh: {},
  toggleBrowserPane: (wsId) => {
    if (!get().browserOpenIds.has(wsId)) reportGesture('browser-panel');
    set((s) => {
      const next = new Set(s.browserOpenIds);
      if (!next.delete(wsId)) next.add(wsId);
      return { browserOpenIds: next };
    });
  },
  openAgentBrowser: async (wsId) => {
    const tabId = get().agentBrowsing?.find((m) => m.wsId === wsId)?.tabId;
    // the tab first: a pane that opens then shows it straight away. A tab the agent closed meanwhile is refused — the pane still opens.
    if (tabId !== undefined) await window.orchestra.browserTabActivate(wsId, tabId).catch(() => {});
    get().setActive(wsId);
    if (!get().browserOpenIds.has(wsId)) get().toggleBrowserPane(wsId);
  },
  slackEcoutes: null,
  slackChannelNames: {},
  memoryBannerDismissed: [],
  blocHtmlEnabled: false,
  dismissMemoryBanner: () => set((st) => ({ memoryBannerDismissed: dismissedWith(st.memoryBannerDismissed, st.memoryBanner) })),
  repoSync: {},
  accountUsage: {},
  workspaceAccounts: {},
  accounts: [],
  globalUsage: null,
  helpOpen: false,
  browserSettingsOpen: false,
  activeId: null,
  openHistory: [],
  page: 'workspaces',
  loaded: false,

  setActive: (id) => {
    // Picking a workspace dismisses the full-pane surfaces (Help,
    // Resources) — they cover the main pane, so leaving one up would eclipse
    // the terminal the user just chose.
    set((s) => ({
      activeId: id,
      openHistory: id ? pushHistory(s.openHistory, id) : s.openHistory,
      helpOpen: false,
      page: 'workspaces',
    }));
    // Tell main which pane is open: the hibernation sweeper must never stop the
    // process the user is looking at, and activating a hibernated workspace is
    // a restore intent that clears its chip. Reported for null too (Resources /
    // Bus cover the pane, so no workspace is protected).
    void window.orchestra.setActiveWorkspace(id ?? null).catch(() => {});
    if (id) {
      const ws = get().workspaces.find((w) => w.id === id);
      // Opening clears the unread bell only: a wait ends on an answer, never on reading (#1136).
      if (ws?.autoUnread) {
        void window.orchestra.markSeen(id).catch(() => {});
      }
      // Coming back to a manually-tagged workspace is the "read" moment —
      // clear the unread bookmark the user left for themselves.
      if (ws?.markedUnread) void get().setUnread(id, false);
    }
  },
  __injectAgentEvent: (workspaceId, event) => enqueueAgentEvent(workspaceId, event),
  resolveAgentPermission: (workspaceId, requestId, kind = 'permission') => {
    const s = useStore.getState();
    const prev = s.agentSessions[workspaceId];
    if (!prev) return;
    const nextSession = clearPendingAnswerable(prev, kind, requestId);
    if (nextSession === prev) return; // nothing pending with that id
    useStore.setState({ agentSessions: { ...s.agentSessions, [workspaceId]: nextSession } });
  },
  applyAgentHistory: (workspaceId, events) => {
    const s = useStore.getState();
    const prev = s.agentSessions[workspaceId];
    // Fold the history events on their own, from a blank session, so the
    // resulting messages carry the same ids/shape the live fold would produce.
    const history = foldEvents(emptySession(workspaceId), events);
    if (prev) {
      // Dedupe by message id: a turn that ran live AND was flushed to disk
      // appears in both lists and must not render twice.
      useStore.setState({
        agentSessions: {
          ...s.agentSessions,
          [workspaceId]: {
            ...prev,
            // Prepend: everything read off disk predates the live messages; a live row the disk also holds under another id (#227 errors, #322 Plafond mémoire notices) is not repeated.
            messages: mergeHistoryIntoLive(history.messages, prev.messages),
            historyBackfilled: true,
          },
        },
      });
      return;
    }
    useStore.setState({
      agentSessions: {
        ...s.agentSessions,
        [workspaceId]: { ...history, historyBackfilled: true },
      },
    });
  },
  // The Help pane and the Resources / Bus pages are all full-pane surfaces —
  // opening any one dismisses the others so they can never stack.
  setHelpOpen: (open) =>
    set(open ? { helpOpen: true, page: 'workspaces' } : { helpOpen: false }),
  setBrowserSettingsOpen: (open) => set({ browserSettingsOpen: open }),
  // Any full-page surface (Resources, the read-only Bus pane) must close the
  // Help overlay, which renders ABOVE the pane row — leaving it up
  // would cover the page the user just navigated to.
  setPage: (p) => {
    if (p !== 'workspaces' && get().page !== p) reportGesture(p === 'resources' ? 'resources-page' : 'bus-page');
    set(p !== 'workspaces' ? { page: p, helpOpen: false } : { page: p });
  },

  pausePause: async (wsId, mode) => {
    const res = await window.orchestra.pausePause(wsId, mode);
    set((st) => ({ pauseOverview: newerOverview(st.pauseOverview, res.overview) }));
    return res;
  },
  pauseResume: async (wsId) => {
    const res = await window.orchestra.pauseResume(wsId);
    set((st) => ({ pauseOverview: newerOverview(st.pauseOverview, res.overview) }));
    return res;
  },
  pauseRelease: async (wsId, targets, carrierRunId) => {
    const res = await window.orchestra.pauseRelease(wsId, targets, carrierRunId);
    set((st) => ({ pauseOverview: newerOverview(st.pauseOverview, res.overview) }));
    return res;
  },

  load: async () => {
    // Each of these falls back to an EMPTY value on failure, so a broken backend
    // call renders as a legitimately-empty UI section (no accounts, no tickets,
    // no usage bars) rather than an error. That ambiguity — "is this empty or
    // broken?" — is the single most common source of "the UI just doesn't show
    // X" reports, and it left no trace at all. `orNull` names the failing call.
    const orEmpty = <T>(what: string, p: Promise<T>, fallback: T): Promise<T> =>
      p.catch((e) => {
        slog.warn(`startup load: ${what} failed — rendering as empty`, e);
        return fallback;
      });
    const [repos, workspaces, syncStates, accountUsage, workspaceAccounts, accounts, globalUsage, tickets, humanGatesRes, pauseOverview, memoryBanner, watchers, blocHtmlEnabled, vagueMarks, slackEcoutes, humanWaits, agentBrowsing] =
      await Promise.all([
        window.orchestra.listRepos(),
        window.orchestra.listWorkspaces(),
        orEmpty('listRepoSyncStates', window.orchestra.listRepoSyncStates(), []),
        orEmpty('getAllAccountUsage', window.orchestra.getAllAccountUsage(), {}),
        orEmpty('getWorkspaceAccounts', window.orchestra.getWorkspaceAccounts(), {}),
        orEmpty('listAccounts', window.orchestra.listAccounts(), []),
        orEmpty('getUsage', window.orchestra.getUsage(), null),
        // Reads the STORED list (no network) so the section paints instantly at
        // boot; the 120s poll refreshes state from Linear afterwards.
        orEmpty('listTickets', window.orchestra.listTickets(), []),
        // Open human gates for the initial paint (#161); live updates then ride
        // the human-gates:update push. Empty on a down bus.
        orEmpty('busHumanGates', window.orchestra.busHumanGates(), { gates: [] }),
        // Fleet Pause overview for the initial paint (#257); live updates then ride `pause:update`.
        orEmpty('pauseOverview', window.orchestra.pauseOverview(), null as PauseUiOverview | null),
        // Memory banner for the initial paint (#289); live updates then ride `memoryGuard:bannerUpdate`.
        orEmpty('memoryBanner', window.orchestra.memoryBanner(), null as MemoryBannerState | null),
        // Directory-watcher health for the initial paint (#330): the page loads AFTER the main process armed its watchers, so a boot-time degradation is only ever seen through this pull; later changes ride `watchers:update`.
        orEmpty('watchersStatus', window.orchestra.watchersStatus(), null as WatchersStatus | null),
        // Bloc HTML switch (#418): a failed read renders as OFF (code blocks), never as ON.
        orEmpty('blocHtmlEnabled', window.orchestra.blocHtmlEnabled(), false),
        // The asleep vagues' marks for the initial paint (#429): the mark must survive an app restart and a renderer reload; later changes ride `vague:update`.
        orEmpty('vagueMarks', window.orchestra.vagueMarks(), null as WaveMarks | null),
        // #1079: the Slack écoutes for the initial paint (they outlive an app restart); later changes ride `slack:ecoutes`.
        orEmpty('slackEcoutes', window.orchestra.slackEcoutes(), null as SlackListeningSnapshot | null),
        // #1135: the « T'attend » waits for the initial paint (they outlive a daemon restart); later changes ride `human-waits:update`.
        orEmpty('listHumanWaits', window.orchestra.listHumanWaits(), []),
        // #1165: the « agent is browsing » marks for the initial paint; later changes ride `browser:agentBrowsing`.
        orEmpty('browserAgentBrowsing', window.orchestra.browserAgentBrowsing(), []),
      ]);
    slog.info(
      `loaded ${workspaces.length} workspace(s), ${repos.length} repo(s), ${accounts.length} account(s), ${tickets.length} ticket(s)`,
    );
    const repoSync: Record<string, RepoSyncState> = {};
    for (const s of syncStates) repoSync[s.repoPath] = s;
    // Seed the context badge from each workspace's persisted turn-end figure so
    // it paints at startup, before any live `agent:context` event has fired.
    const contextTokens: Record<string, number> = {};
    for (const w of workspaces) {
      if (typeof w.contextTokens === 'number') contextTokens[w.id] = w.contextTokens;
    }
    const initialActive = pickInitialActive(workspaces, readLastActive());
    set({
      repos,
      tickets,
      workspaces,
      repoSync,
      contextTokens,
      accountUsage,
      workspaceAccounts,
      accounts,
      globalUsage: globalUsage ?? null,
      humanGates: humanGatesRes?.gates ?? [],
      humanWaits,
      agentBrowsing: get().agentBrowsing ?? agentBrowsing, // a push that landed meanwhile is newer than this read
      // a push that landed while this read was in flight is NEWER than this reply: keep it (rev-stamped by the host)
      pauseOverview: pauseOverview ? newerOverview(get().pauseOverview, pauseOverview) : pauseOverview,
      memoryBanner: memoryBanner ? newerBanner(get().memoryBanner, memoryBanner) : get().memoryBanner,
      watchers: watchers ? newerWatchers(get().watchers, watchers) : get().watchers,
      vagueMarks: vagueMarks ? newerWaveMarks(get().vagueMarks, vagueMarks) : get().vagueMarks,
      slackEcoutes: newerSlackListenings(get().slackEcoutes, slackEcoutes),
      slackChannelNames: channelNames(get().slackChannelNames, newerSlackListenings(get().slackEcoutes, slackEcoutes)),
      blocHtmlEnabled,
      loaded: true,
      // Reopen the workspace the user was on before the app closed (localStorage), else the first live row.
      activeId: initialActive,
      openHistory: initialActive ? pushHistory(get().openHistory, initialActive) : get().openHistory,
    });
  },

  refreshRepos: async () => {
    const repos = await window.orchestra.listRepos();
    set({ repos });
  },

  addRepo: async () => {
    const dir = await window.orchestra.pickDirectory();
    if (!dir) return null;
    try {
      const added = await window.orchestra.addRepo(dir);
      const repos = await window.orchestra.listRepos();
      set({ repos });
      return added ?? repos.find((r) => r.path === dir) ?? null;
    } catch (e) {
      void dialog.error('Could not add repo', (e as Error).message);
      return null;
    }
  },

  removeRepo: async (repoPath) => {
    // Main rejects if any workspace still belongs to the repo; let that error
    // surface to the caller so the UI can explain why. On success main also
    // broadcasts `repos:update`, but update locally too so it feels instant.
    await window.orchestra.removeRepo(repoPath);
    set((s) => ({ repos: s.repos.filter((r) => r.path !== repoPath) }));
  },

  createWorkspace: async (input) => {
    const ws = await window.orchestra.createWorkspace(input);
    // Upsert: main also emits a `workspace:update` for the new ws during the
    // create call, which now appends it too (so agent-spawned workspaces show
    // up). Guard against adding it twice when this renderer-initiated path and
    // that event race.
    set((s) => ({
      workspaces: s.workspaces.some((x) => x.id === ws.id)
        ? s.workspaces.map((x) => (x.id === ws.id ? { ...x, ...ws } : x))
        : [...s.workspaces, ws],
      activeId: ws.id,
    }));
  },

  createScratchWorkspace: async (delegates, machine) => {
    try {
      const ws = await (machine ? window.orchestra.createScratchOnMachine(machine, delegates) : window.orchestra.createScratchWorkspace(delegates));
      set((s) => ({
        workspaces: s.workspaces.some((x) => x.id === ws.id)
          ? s.workspaces.map((x) => (x.id === ws.id ? { ...x, ...ws } : x))
          : [...s.workspaces, ws],
        activeId: ws.id,
      }));
    } catch (e) {
      void dialog.error('Could not create scratch session', (e as Error).message);
    }
  },

  addRemoteRepo: async (machine) => {
    const dir = await dialog.prompt({ title: `Add a repository of ${machine}`, message: `Absolute path of the git repository on ${machine}:`, placeholder: '/home/…/project' });
    if (!dir) return;
    if (!dir.startsWith('/')) return void dialog.error('Could not add repo', `Give the absolute path of the repository on ${machine} (it starts with /).`);
    try {
      await window.orchestra.addRepo(repoKey(machine, dir));
      set({ repos: await window.orchestra.listRepos() });
    } catch (e) {
      void dialog.error('Could not add repo', (e as Error).message);
    }
  },

  addRepoOnly: async () => {
    // Mapping a repo only registers it — the user creates workspaces explicitly
    // via the per-repo "+" button. No workspace is spawned here.
    await get().addRepo();
  },

  archive: async (id) => {
    await window.orchestra.archiveWorkspace(id);
    const s = get();
    const workspaces = s.workspaces.map((w) =>
      w.id === id ? { ...w, archived: true, archivedAt: Date.now(), status: 'stopped' as const } : w,
    );
    const activeId =
      s.activeId === id
        ? pickFallbackActive(workspaces, s.openHistory, id)
        : s.activeId;
    set({ workspaces, activeId });
  },

  unarchive: async (id) => {
    await window.orchestra.unarchiveWorkspace(id);
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === id ? { ...w, archived: false, archivedAt: undefined, status: 'idle' as const } : w,
      ),
      activeId: s.activeId ?? id,
    }));
  },

  setUnread: async (id, unread) => {
    // Optimistic flip so the dot paints instantly; main persists and
    // re-broadcasts the record via workspace:update.
    set((s) => ({
      workspaces: s.workspaces.map((w) =>
        w.id === id ? { ...w, markedUnread: unread || undefined } : w,
      ),
    }));
    await window.orchestra.setUnread(id, unread).catch(() => {});
  },

  importToSandbox: async (id, endpoint) => {
    // Main does the heavy lifting (bundle + POST + local retire) and returns
    // the updated record; it also broadcasts workspace:update, but upsert
    // locally too so the row regroups under its node immediately.
    const ws = await window.orchestra.importToSandbox(id, endpoint);
    set((s) => ({
      workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, ...ws } : w)),
    }));
  },

  ejectFromSandbox: async (id) => {
    const ws = await window.orchestra.ejectFromSandbox(id);
    set((s) => ({
      workspaces: s.workspaces.map((w) => (w.id === id ? { ...w, ...ws, host: ws.host } : w)),
    }));
  },

  deleteWorkspace: async (id) => {
    await window.orchestra.deleteWorkspace(id);
    const s = get();
    const workspaces = s.workspaces.filter((w) => w.id !== id);
    const activeId =
      s.activeId === id
        ? pickFallbackActive(workspaces, s.openHistory, id)
        : s.activeId;
    set({ workspaces, activeId });
  },

  // Bulk delete: main reaps every worktree then emits ONE `workspaces:removed`
  // batch, so the store prune happens in the `onWorkspacesRemoved` handler
  // (below) as a single set() — not one per id. Nothing to do here but wait.
  deleteWorkspaces: async (ids) => {
    await window.orchestra.deleteWorkspaces(ids);
  },

  reorderWorkspaces: async (orderedIds) => {
    set((s) => {
      const rank = new Map(orderedIds.map((id, i) => [id, i] as const));
      const workspaces = [...s.workspaces].sort(
        (a, b) =>
          (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER),
      );
      return { workspaces };
    });
    try {
      await window.orchestra.reorderWorkspaces(orderedIds);
    } catch (e) {
      void dialog.error('Could not reorder workspaces', (e as Error).message);
    }
  },

  reorderRepos: async (orderedPaths) => {
    set((s) => {
      const rank = new Map(orderedPaths.map((p, i) => [p, i] as const));
      const repos = [...s.repos].sort(
        (a, b) =>
          (rank.get(a.path) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(b.path) ?? Number.MAX_SAFE_INTEGER),
      );
      return { repos };
    });
    try {
      await window.orchestra.reorderRepos(orderedPaths);
    } catch (e) {
      void dialog.error('Could not reorder repos', (e as Error).message);
    }
  },

  refreshAllStats: async () => {
    // Nothing shows the counts: the ask makes main re-read the merge state and the branch name (api-handlers.ts `getDiffStats`).
    // An idle worktree is asked when its status changed or every 2 min, not every poll (stats-poll.ts: ~4 host git spawns per ask).
    const now = Date.now();
    const rows = get().workspaces;
    const ids = pickStatsIds(rows, statsPolled, now);
    for (const w of rows) if (ids.includes(w.id)) statsPolled.set(w.id, { at: now, status: w.status });
    await mapBounded(ids, async (id) => {
      try {
        await window.orchestra.getDiffStats(id);
      } catch {
        /* worktree may be stale or git busy */
      }
    });
  },

  refreshSizes: async () => {
    try {
      const { sizes, exclusive } = await window.orchestra.getWorktreeSizes();
      set({ sizes, sizesExclusive: exclusive });
    } catch {
      /* du unavailable (e.g. non-unix) or root missing — leave sizes as-is */
    }
  },

  refreshTickets: async () => {
    try {
      const tickets = await window.orchestra.refreshTickets();
      set({ tickets });
    } catch {
      /* no API key / offline — keep the current list rather than emptying the
         section, which would read as "you have no tickets". */
    }
  },

  removeTicket: async (identifier) => {
    // Optimistic: the row disappears immediately, and the authoritative
    // `tickets:update` push follows. On failure we re-fetch to undo.
    set((s) => ({ tickets: s.tickets.filter((t) => t.identifier !== identifier) }));
    try {
      await window.orchestra.removeTicket(identifier);
    } catch {
      try {
        set({ tickets: await window.orchestra.listTickets() });
      } catch {
        /* leave the optimistic removal in place if we can't re-read */
      }
    }
  },

  spawnFromTicket: async (identifier, repoPath) => {
    // Graduation is driven entirely by main: it creates the workspace, sets
    // `workspaceId` on the ticket and broadcasts both `workspace:update` and
    // `tickets:update`, so there is nothing to patch here.
    await window.orchestra.spawnFromTicket(identifier, repoPath);
  },

  addDesignPick: (wsId, pick) =>
    set((s) => ({ designPicks: { ...s.designPicks, [wsId]: [...(s.designPicks[wsId] ?? []), pick] } })),

  takeDesignPicks: (wsId) => {
    const queued = get().designPicks[wsId] ?? [];
    if (queued.length === 0) return [];
    // Clear inside the same set as the read, so a pick can never be drained
    // twice (a re-render between read and clear would otherwise duplicate it
    // into the composer).
    set((s) => {
      const next = { ...s.designPicks };
      delete next[wsId];
      return { designPicks: next };
    });
    return queued;
  },
}));

// Live updates from main process.
window.orchestra.onTicketsUpdate((tickets) => {
  // Authoritative wholesale replacement — same shape as the initial fetch, so
  // no merge logic is needed (the pattern `repos:update` already uses).
  useStore.setState({ tickets });
});
window.orchestra.onWorkspaceUpdate((w) => {
  if (isWorkspaceRemoved(w.id)) return; // stale update after a delete (#205)
  // Debug: trace what status the renderer actually receives. A dot stuck on the
  // wrong colour is either a transition that never arrived (main-side) or one
  // that arrived and was overwritten (renderer-side) — this line shows which.
  if (debugEnabled()) {
    const prev = useStore.getState().workspaces.find((x) => x.id === w.id);
    if (!prev) dlog('ws+', `${w.id.slice(0, 8)} status=${w.status} (${w.name})`);
    else if (prev.status !== w.status)
      dlog('status', `${w.id.slice(0, 8)} ${prev.status} → ${w.status} (${w.name})`);
  }
  useStore.setState((s) => {
    // Upsert, not just patch: a workspace created by the main process — the
    // agent-driven /spawn flow — is unknown to this renderer, so a pure map()
    // would drop it on the floor until a full reload. Append when new (without
    // touching activeId, so a background spawn never steals the user's focus);
    // patch in place when already present.
    const exists = s.workspaces.some((x) => x.id === w.id);
    const workspaces = exists
      ? s.workspaces.map((x) => (x.id === w.id ? { ...x, ...w } : x))
      : [...s.workspaces, w];
    // Archived elsewhere (the phone) while shown here: move on like the sidebar's own archive does, not to an empty pane.
    if (w.archived && s.activeId === w.id) return { workspaces, activeId: pickFallbackActive(workspaces, s.openHistory, w.id) };
    return { workspaces };
  });
});
window.orchestra.onWorkspaceRemoved((id) => {
  noteWorkspacesRemoved([id]);
  useStore.setState((s) => {
    const workspaces = s.workspaces.filter((w) => w.id !== id);
    const activeId =
      s.activeId === id
        ? pickFallbackActive(workspaces, s.openHistory, id)
        : s.activeId;
    const { [id]: _goneTool, ...tools } = s.tools;
    const { [id]: _goneCtx, ...contextTokens } = s.contextTokens;
    const { [id]: _goneSession, ...agentSessions } = s.agentSessions;
    const { [id]: _goneInbox, ...parkedInbox } = s.parkedInbox;
    const { [id]: _goneInboxGen, ...parkedInboxGen } = s.parkedInboxGen;
    return { workspaces, activeId, tools, contextTokens, agentSessions, parkedInbox, parkedInboxGen };
  });
});
window.orchestra.onWorkspacesRemoved((ids) => {
  noteWorkspacesRemoved(ids);
  const drop = new Set(ids);
  useStore.setState((s) => {
    const workspaces = s.workspaces.filter((w) => !drop.has(w.id));
    const activeId =
      s.activeId && drop.has(s.activeId)
        ? pickFallbackActive(workspaces, s.openHistory, s.activeId)
        : s.activeId;
    const prune = <T,>(m: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(m).filter(([k]) => !drop.has(k)));
    return {
      workspaces,
      activeId,
      tools: prune(s.tools),
      contextTokens: prune(s.contextTokens),
      agentSessions: prune(s.agentSessions),
      parkedInbox: prune(s.parkedInbox),
      parkedInboxGen: prune(s.parkedInboxGen),
    };
  });
});
window.orchestra.onAgentTool((id, tool) => {
  dlog('tool', `${id.slice(0, 8)} ${tool ?? '(cleared)'}`);
  // This is the highest-frequency event in the app — it fires on every
  // PreToolUse/PostToolUse hook of every running agent. zustand notifies all
  // subscribers on ANY setState, even one that merges an empty/unchanged
  // object, so guard BEFORE calling setState: skip identical-tool repeats and
  // clears of an already-absent id so no-op ticks don't trigger re-renders.
  const s = useStore.getState();
  if (tool) {
    if (s.tools[id] === tool) return;
    useStore.setState({ tools: { ...s.tools, [id]: tool } });
    return;
  }
  if (!(id in s.tools)) return;
  const { [id]: _gone, ...tools } = s.tools;
  useStore.setState({ tools });
});
window.orchestra.onAgentContext((id, tokens) => {
  // Fires after each tool and at turn end. Guard before setState so an
  // unchanged figure (a posttool that didn't move the model) doesn't churn
  // subscribers — same discipline as onAgentTool above.
  const s = useStore.getState();
  // 0 is main's "context reset" sentinel (session cleared or compacted): the
  // real size is unknown until the next turn, so drop the badge rather than
  // keeping the stale pre-reset figure (or showing a literal "0").
  if (tokens === 0) {
    if (!(id in s.contextTokens)) return;
    const { [id]: _gone, ...contextTokens } = s.contextTokens;
    useStore.setState({ contextTokens });
    return;
  }
  if (s.contextTokens[id] === tokens) return;
  useStore.setState({ contextTokens: { ...s.contextTokens, [id]: tokens } });
});

// `agent:event` — the structured-agent-view stream (Claude Agent SDK). This is
// the app's hottest channel: streaming `text-delta`s can fire dozens of times
// per assistant turn, all sharing the one ordered main→renderer IPC channel. A
// setState per delta would re-render the message list on every token and jank
// the stream. So
// events are RAF-batched: the queue accumulates every event that arrives within
// an animation frame, then flushes them here in ONE store commit — each touched
// workspace's frame-slice folded in a single `foldEvents` call. `foldEvent`/
// `foldEvents` are pure and immutable (src/shared/agent-events.ts), so a
// workspace with no prior session starts from `emptySession`.
const agentEventQueue = createAgentEventQueue((batches) => {
  const s = useStore.getState();
  const next: Record<string, AgentSession> = { ...s.agentSessions };
  let changed = false;
  for (const { workspaceId, events } of batches) {
    if (events.length === 0) continue;
    const prev = next[workspaceId] ?? emptySession(workspaceId);
    // Per-workspace isolation: `drain()` clears the queue before this callback,
    // so a fold throw here would silently discard EVERY workspace's frame-slice
    // (silent-failure audit H5). The fold itself now tolerates unknown event
    // types, but one malformed event must still cost at most its own workspace's
    // batch — never the whole frame.
    try {
      next[workspaceId] = foldEvents(prev, events);
      changed = true;
    } catch (err) {
      // Went only to the DevTools console until now — i.e. nowhere, in a
      // packaged build. A dropped batch means the structured agent view is
      // missing messages/tool cards with no on-screen indication, which reads as
      // "the agent view is broken/stuck". Include the event types: the fold
      // throwing is almost always one unexpected event shape.
      slog.error(
        `agent-event fold failed for ${workspaceId} — DROPPED a batch of ${events.length} event(s) [${[...new Set(events.map((e) => (e as { type?: string }).type ?? '?'))].join(',')}]`,
        err,
      );
    }
  }
  // Guard before setState — same discipline as onAgentContext/onAgentTool — so
  // an empty flush (nothing folded) can't churn subscribers.
  if (changed) useStore.setState({ agentSessions: next });
});

/** Route one event (real or synthetic) into the RAF-batched fold path. Shared
 *  by the live `onAgentEvent` subscription and the `__injectAgentEvent` seam. */
function enqueueAgentEvent(workspaceId: string, event: AgentEvent): void {
  agentEventQueue.push(workspaceId, event);
}

window.orchestra.onAgentEvent((id, event) => {
  enqueueAgentEvent(id, event);
});
window.orchestra.onWorkspaceFocus((id) => {
  const s = useStore.getState();
  if (s.workspaces.some((w) => w.id === id)) s.setActive(id);
});
window.orchestra.onRepoSyncState((s) => {
  useStore.setState((state) => ({
    repoSync: { ...state.repoSync, [s.repoPath]: s },
  }));
});
// A repo was added out-of-band (CLI or peer agent over the unix socket). Main
// pushes the full refreshed list, so replace ours wholesale — the renderer's
// own add flow already calls listRepos(), so this just covers the cases it
// didn't initiate.
window.orchestra.onReposUpdate((repos) => {
  useStore.setState({ repos });
});
// A workspace's parked-inbox file changed. The count rides on the event so the
// common "still empty" case costs nothing; the block list is fetched only when
// there is actually something parked. Fires for hook-performed drains too (main
// watches the directory), which is what makes the tray retract on its own.
window.orchestra.onInboxUpdate((wsId, count) => {
  // Bump the drain-generation on EVERY inbox:update (issue #91) — this is the
  // staleness token the composer's `refreshInbox` checks to discard a read that
  // started before this authoritative watcher event. Bumped even on the
  // empty-staying-empty short-circuit below, so a re-derive in flight against a
  // still-present file is correctly invalidated the moment the hook drains it.
  const bumpGen = (s: State) => ({
    parkedInboxGen: { ...s.parkedInboxGen, [wsId]: (s.parkedInboxGen[wsId] ?? 0) + 1 },
  });
  if (count === 0) {
    // An empty inbox staying empty is by far the most common event — but the gen
    // must still advance so an in-flight stale read can't clobber this retract,
    // so we cannot early-return before bumping. We still avoid rewriting the
    // (already empty) block list to keep the common case from notifying the
    // block-list subscribers.
    const hadBlocks = !!useStore.getState().parkedInbox[wsId]?.length;
    useStore.setState((s) =>
      hadBlocks ? { ...bumpGen(s), parkedInbox: { ...s.parkedInbox, [wsId]: [] } } : bumpGen(s),
    );
    return;
  }
  useStore.setState(bumpGen);
  void window.orchestra.listInbox(wsId).then((blocks) => {
    useStore.setState((s) => ({ parkedInbox: { ...s.parkedInbox, [wsId]: blocks } }));
  });
});
// The set of OPEN human-directed decision gates changed (#161) — a gate opened
// via `orchestra gate open --to human`, or one was resolved (in the UI or by an
// agent). Main rebuilds the whole set from the bus DB and pushes it, so replace
// wholesale. backfill==live: the same DB read backs a
// fresh render and one after a restart.
window.orchestra.onHumanGatesUpdate((gates) => {
  useStore.setState({ humanGates: gates });
});
window.orchestra.onHumanWaitsUpdate((waits) => {
  useStore.setState({ humanWaits: waits });
});
/** Read a workspace's background tasks from the host and bring the window's in line. The window forgets them on every reload (a daemon restart reloads it) and the CLI only re-announces them on a change. */
export async function syncBackgroundTasks(workspaceId: string): Promise<void> {
  const askedAt = Date.now();
  const host = await window.orchestra.agentSdkTaskList(workspaceId).catch(() => null);
  if (!host) return; // the host did not answer: keep what we show
  useStore.setState((s) => {
    const prev = s.agentSessions[workspaceId];
    if (!prev && host.length === 0) return s;
    const session = prev ?? emptySession(workspaceId);
    const tasks = reconcileTasks(session.tasks, host, askedAt);
    return tasks === session.tasks ? s : { agentSessions: { ...s.agentSessions, [workspaceId]: { ...session, tasks } } };
  });
}
// Rows whose pane is closed: one read each at load, then a slow check of those showing a script (its session may have ended).
useStore.subscribe((s, prev) => {
  if (s.loaded && !prev.loaded) for (const w of s.workspaces) if (!w.archived && !w.noAgent) void syncBackgroundTasks(w.id);
});
setInterval(() => {
  for (const [id, session] of Object.entries(useStore.getState().agentSessions)) if (runningScripts(session.tasks).length > 0) void syncBackgroundTasks(id);
}, 30_000);
// The fleet Pause overview changed (#257) — a pause / confirm / escalation / Bilan row / release written by the CLI, the host sweep or this UI. Main rebuilds the whole overview
// from the bus and pushes it; replace wholesale (never merge): the sidebar badges, the controls and the Bus page all read this one slice.
window.orchestra.onPauseOverviewUpdate((overview) => {
  useStore.setState((st) => ({ pauseOverview: newerOverview(st.pauseOverview, overview) }));
});
// The memory banner changed (#289): a guard edge, a held-start count, a run entering / leaving the memory Pause. Replace wholesale (a revision drops an older pull). When the banner is gone the
// dismissal is forgotten: the NEXT episode shows again whatever its key.
window.orchestra.onMemoryBanner((banner) => {
  useStore.setState((st) => ({ memoryBanner: newerBanner(st.memoryBanner, banner), ...(banner.kind === 'none' ? { memoryBannerDismissed: [] } : {}) }));
});
// The directory watchers' health changed (#330): one went down, came back, or was stopped while down. Main pushes the whole status only when the DEGRADED set changes; keep the later of it and the boot pull.
window.orchestra.onWatchersUpdate((status) => {
  useStore.setState((st) => ({ watchers: newerWatchers(st.watchers, status) }));
});
// The asleep vagues' marks changed (#429): the human step fired, a member resumed, the pending count moved. Main pushes the whole set; keep the later of it and the boot pull.
// #457: the daemon link changed (attached / reconnecting / refused). The banner reads it; after a reconnect main reloads the window, which re-pulls every slice.
window.orchestra.onHostLink((hostLink) => {
  useStore.setState({ hostLink });
});
// ADR 0021: the Remote machines' states. One that comes back may have run turns nobody heard: its folded conversations are dropped and read again.
window.orchestra.onMachinesStatus((pushed) => {
  const before = useStore.getState().machines;
  useStore.setState({ machines: nextStatuses(before, pushed) });
  const back = new Set(cameBack(before, pushed));
  if (!back.size) return;
  const st = useStore.getState();
  for (const w of st.workspaces) {
    if (!w.machine || !back.has(w.machine) || !useStore.getState().agentSessions[w.id]) continue;
    useStore.setState((s) => {
      const { [w.id]: _stale, ...rest } = s.agentSessions;
      return { agentSessions: rest };
    });
    void window.orchestra.agentSdkHistory(w.id).then((events) => useStore.getState().applyAgentHistory(w.id, events)).catch((e) => slog.warn(`machine ${w.machine}: conversation not read again`, e));
  }
});
window.orchestra.onSlackEcoutes((snapshot) => {
  useStore.setState((st) => ({ slackEcoutes: newerSlackListenings(st.slackEcoutes, snapshot), slackChannelNames: channelNames(st.slackChannelNames, snapshot) }));
});

window.orchestra.onBrowserAgentBrowsing((agentBrowsing) => {
  useStore.setState({ agentBrowsing });
});

// #1187: a command's order, passed on by the app — answered every time, so the command never waits on silence.
window.orchestra.onWindowCommand((order) => {
  const reply = answerWindowCommand(order, {
    isPanelOpen: (wsId) => useStore.getState().browserOpenIds.has(wsId),
    setPanelOpen: (wsId, open) => useStore.getState().setBrowserPaneOpen(wsId, open),
    setDesignArmed: (wsId, armed) => useStore.getState().setDesignArmed(wsId, armed),
    addDesignPick: (wsId, pick) => useStore.getState().addDesignPick(wsId, pick),
    refresh: (what) => useStore.setState((st) => ({ windowRefresh: { ...st.windowRefresh, [what]: (st.windowRefresh[what] ?? 0) + 1 } })),
    prefs: () => ({ sound: getSelectedSoundId(), sidebar: sidebarDensity(), transcript: transcriptDensity(), voiceDictionary: readVoiceDictionaryRaw() }),
    soundIds: () => SOUNDS.map((s) => s.id),
    setSound: setSelectedSoundId,
    setSidebar: setSidebarDensity,
    setTranscript: setTranscriptDensity,
    setVoiceDictionary: writeVoiceDictionary,
  });
  void window.orchestra.windowCommandReply(order.id, reply);
});

// #1163: a sign-in asks the human's approval — show who and where until that same request ends.
window.orchestra.onBrowserSignIn((notice) => {
  useStore.setState((st) => ({ signInNotice: notice.pending ? notice : st.signInNotice?.id === notice.id ? null : st.signInNotice }));
});

window.orchestra.onVagueMarks((marks) => {
  useStore.setState((st) => ({ vagueMarks: newerWaveMarks(st.vagueMarks, marks) }));
});
// Per-account usage refreshed (>=180s-cached poll in main). Replace wholesale.
window.orchestra.onAccountUsageUpdate((byId) => {
  useStore.setState({ accountUsage: byId });
});
// Default-login usage refreshed (global `~/.claude` poller in main).
window.orchestra.onUsageUpdate((u) => {
  useStore.setState({ globalUsage: u });
});
// The workspace→account mapping changed (accounts edited / repo account changed /
// workspaces added/removed). Replace wholesale, and re-pull the accounts list
// since an account's label may have been edited alongside it (drives the repo
// header's account name).
window.orchestra.onWorkspaceAccountsUpdate((byId) => {
  useStore.setState({ workspaceAccounts: byId });
  void window.orchestra
    .listAccounts()
    .then((accounts) => useStore.setState({ accounts }))
    .catch(() => {});
});

// Test seam for CDP-driven E2E (the `verify` skill): patch store slices
// directly. Usage snapshots in particular have no other injection path — the
// pollers need real credentials — so a driver seeds `globalUsage` /
// `accountUsage` through this to render the usage strip against synthetic data.
// It only wraps the same `useStore.setState` the IPC handlers above call, and
// the renderer loads solely local content, so it adds no reachable surface.
// Companion seams for the structured agent view (CDP-driven E2E gate).
//
// `__injectAgentEvent` pushes a synthetic AgentEvent from page scope. Unlike
// `__orchestraSetState` it must NOT set state directly — it routes through the
// store's `__injectAgentEvent` action, i.e. the SAME enqueue → foldEvents →
// RAF-batched setState path a real `agent:event` takes. That's the whole point
// for the gate: proving token-by-token folding and per-frame coalescing
// requires driving the real queue, not bypassing it (a bypass would make the
// batching gate vacuous).
//
// `__readAgentSession` is the symmetric READER: it returns the folded
// AgentSession for a workspace (or null), so the verifier can inject events,
// let a rAF tick, then assert the fold from CDP without a store handle. It is
// a plain read (a JSON-serializable snapshot via returnByValue), so it does not
// perturb the state it reports.
declare global {
  interface Window {
    __orchestraSetState?: (patch: Partial<State>) => void;
    __injectAgentEvent?: (workspaceId: string, event: AgentEvent) => void;
    __readAgentSession?: (workspaceId: string) => AgentSession | null;
    /** E2E seam: how many design-mode picks are queued for a workspace but not
     *  yet drained into its composer. Lets a driver assert the store-queue path
     *  (pick made while the composer is unmounted) instead of only its visible
     *  end state. Mirrors `__readAgentSession`. */
    __readDesignPicks?: (workspaceId: string) => number;
  }
}
// Remember the open workspace across restarts — every path that changes `activeId` (click, spawn, fallback) lands here.
// Never before `loaded` (the boot value is not a choice) and never null (a covered pane keeps the last workspace).
useStore.subscribe((s, prev) => {
  if (s.loaded && s.activeId && s.activeId !== prev.activeId) writeLastActive(s.activeId);
});

try {
  window.__orchestraSetState = (patch) => useStore.setState(patch);
  window.__injectAgentEvent = (workspaceId, event) =>
    useStore.getState().__injectAgentEvent(workspaceId, event);
  window.__readAgentSession = (workspaceId) =>
    useStore.getState().agentSessions[workspaceId] ?? null;
  window.__readDesignPicks = (workspaceId) =>
    (useStore.getState().designPicks[workspaceId] ?? []).length;
} catch {
  /* non-browser context (tests) — no window to attach to */
}
