// #1045 (spec #1044) — the ONE list of Orchestra's 56 features and of the parts (host / frontend methods, CLI verbs, phone and Slack operations) that make each one.
// `act` = a deliberate use, counted; `background` = never counted (a method that serves both a gesture and a refresh is background); `plumbing` = no feature, left out of the report.
// feature-catalogue.test.ts fails when a method, a verb or an operation belongs to none. See docs/codebase-map/feature-report.md.

import { WINDOW_GESTURES } from './window-usage.ts';
export type FeatureSurface = 'host' | 'frontend' | 'cli' | 'phone' | 'slack';
export type PartKind = 'act' | 'background';

export interface FeaturePart {
  surface: FeatureSurface;
  /** A method name, `<noun> <verb>` for the CLI, the route path for the phone / Slack. */
  name: string;
  kind: PartKind;
}

export interface Feature {
  id: string;
  name: string;
  group: 'Workspaces' | 'Conversation' | 'Code' | 'Fleet' | 'Services' | 'Mécanismes' | 'Filets de sécurité';
  mechanism: boolean;
  safetyNet: boolean;
  parts: readonly FeaturePart[];
}

/** Method and route lists are space-separated; CLI names hold a space, so they are comma-separated. */
interface Parts {
  host?: string;
  frontend?: string;
  cli?: string;
  phone?: string;
  slack?: string;
}

const split = (surface: FeatureSurface, list: string | undefined): string[] =>
  (list ?? '')
    .split(surface === 'cli' ? ',' : /\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

const SURFACES: readonly FeatureSurface[] = ['host', 'frontend', 'cli', 'phone', 'slack'];

const partsOf = (act: Parts, background: Parts): FeaturePart[] =>
  ([['act', act], ['background', background]] as const).flatMap(([kind, p]) =>
    SURFACES.flatMap((surface) => split(surface, p[surface]).map((name) => ({ surface, name, kind }))),
  );

const groupOf = (n: number): Feature['group'] =>
  n === 57 ? 'Conversation' : n === 56 ? 'Services' : n <= 8 ? 'Workspaces' : n <= 21 ? 'Conversation' : n <= 27 ? 'Code' : n <= 33 ? 'Fleet' : n <= 44 ? 'Services' : n <= 51 ? 'Mécanismes' : 'Filets de sécurité';

/** `n` = the spec's number (#1044), which also gives the group. */
const feature = (n: number, id: string, name: string, act: Parts = {}, background: Parts = {}): Feature => ({
  id,
  name,
  group: groupOf(n),
  mechanism: n >= 45 && n <= 55,
  safetyNet: n >= 52 && n <= 55,
  parts: partsOf(act, background),
});

export const FEATURE_CATALOGUE: readonly Feature[] = [
  // ── Workspaces
  feature(1, 'create-workspace', 'Create a workspace',
    { host: 'createWorkspace addRepo', cli: 'workspace create, repo add', phone: '/mobile/launch', slack: '/slack/start' },
    { frontend: 'pickDirectory pathForFile', phone: '/mobile/repos', slack: '/slack/repos' }),
  feature(2, 'scratch-workspace', 'Scratch workspace', { host: 'createScratchWorkspace', frontend: 'createScratchOnMachine', cli: 'workspace create-scratch' }),
  feature(3, 'scratch-repo', 'Repo of a scratch session', { cli: 'workspace adopt-repo, workspace set-repo' }),
  feature(4, 'archive-delete', 'Archive / delete',
    { host: 'archiveWorkspace unarchiveWorkspace releaseWorkspace deleteWorkspace deleteWorkspaces removeRepo setCleanupDelayDays setCongeDelayHours', cli: 'workspace archive, workspace unarchive, workspace release, workspace delete, workspace delete-many, repo remove, settings set-cleanup-delay, settings conge-delay, settings set-conge-delay', phone: '/mobile/archive' },
    { host: 'cleanupDelayDays congeDelayHours workspaceCleanupReport', cli: 'workspace cleanup-report, settings cleanup-delay' }),
  feature(5, 'rename', 'Rename', { host: 'renameBranch setSpaceName', cli: 'workspace rename, workspace name' }),
  feature(6, 'attach-detach', 'Attach / detach', { host: 'setWorkspaceParent', cli: 'workspace attach, workspace detach, workspace reparent' }),
  feature(7, 'status-note', 'Status note', { cli: 'workspace status' }),
  feature(8, 'jump-palette', 'Jump palette', { frontend: 'jumpPalette' }), // a window gesture with no method: #1046 reports it under this name
  // ── Conversation
  feature(9, 'send-message', 'Send a message',
    { host: 'agentSdkSend agentSdkSendNow agentSdkClear agentSdkCompact', cli: 'agent send, agent send-now, agent clear, agent compact, agent history, agent wait', phone: '/mobile/send', slack: '/slack/send' },
    { host: 'agentSdkHistory agentSkills', phone: '/mobile/conversation /mobile/skills', cli: 'agent skills' }),
  feature(10, 'interrupt', 'Interrupt', { host: 'agentSdkInterrupt', cli: 'agent interrupt', phone: '/mobile/interrupt' }),
  feature(11, 'rewind', 'Rewind', { host: 'agentSdkRewind', cli: 'agent rewind, agent rewind-preview', phone: '/mobile/rewind' }, { host: 'agentSdkRewindPreview', phone: '/mobile/rewind-preview /mobile/rewind-cancel' }),
  feature(12, 'fork', 'Fork', { host: 'agentSdkFork', cli: 'agent fork' }),
  feature(13, 'prompt-queue', 'Prompt queue',
    { host: 'queuePrompt removeQueuedPrompt flushQueuedPrompts agentSdkQueueRemove agentSdkQueueEdit', cli: 'agent queue-add, agent queue-drop, agent queue-flush, agent queue-list, agent queue-remove, agent queue-edit' },
    { host: 'agentSdkQueueList' }),
  feature(14, 'answer-requests', 'Answer questions and permissions',
    { host: 'agentSdkPermissionReply agentSdkAnswerableReply', cli: 'agent permission, agent answer', phone: '/mobile/answer /mobile/permission', slack: '/slack/answer' }),
  feature(15, 'model-effort', 'Model / effort / fast mode',
    { host: 'agentSdkSetModel agentSdkSetEffort agentSdkSetFastMode agentSdkSetPermissionMode agentSdkSetRemoteControl setModelDefaults setEffortDefaults', cli: 'agent model, agent effort, agent fast-mode, agent permission-mode, agent remote-control, agent default-model, agent models, settings model-defaults, settings set-model-defaults, settings effort-defaults, settings set-effort-defaults' },
    { host: 'agentSdkDefaultModel agentModels modelDefaults effortDefaults' }),
  feature(16, 'bash-command', '`!bash`', { host: 'agentSdkRunBash', cli: 'agent run-bash' }),
  feature(17, 'mcp', 'MCP management',
    { host: 'agentSdkMcpToggle agentSdkMcpReconnect agentSdkMcpRefresh agentSdkMcpAuth', cli: 'agent mcp-status, agent mcp-toggle, agent mcp-reconnect, agent mcp-refresh, agent mcp-auth' },
    { host: 'agentSdkMcpStatus' }),
  feature(18, 'background-tasks', 'Tâches de fond',
    { host: 'agentSdkStopTask agentSdkBackgroundTasks agentSdkOpenTaskTranscript', cli: 'agent tasks-list, agent tasks-stop, agent tasks-background, agent tasks-open-transcript' },
    { host: 'agentSdkTaskList' }),
  feature(19, 'bloc-html', 'Bloc HTML',
    { host: 'setBlocHtmlEnabled', frontend: 'answerBlocNavigation', cli: 'settings bloc-html, settings set-bloc-html, bloc answer' },
    { host: 'blocHtmlEnabled', frontend: 'blocNavigationPending', cli: 'bloc pending', phone: '/mobile/bloc-enabled' }),
  feature(20, 'voice', 'Voice dictation', { frontend: 'voiceStart' }, { frontend: 'voiceAvailable voicePcm voiceStop' }),
  feature(21, 'handoff', 'Handoff', { cli: 'agent handoff' }),
  // ── Code
  feature(22, 'diff-review', 'Diff stats and base branch', { cli: 'review stats, workspace set-base' }, { host: 'getDiffStats' }),
  feature(23, 'ci-checks', 'CI checks', { host: 'fixChecks', cli: 'review checks, review fix-checks' }, { host: 'findChecks' }),
  feature(24, 'switch-branch', 'Switch branch', { host: 'switchBranch', cli: 'review branches, review switch-branch' }, { host: 'listBranches' }),
  feature(25, 'repo-scripts', 'Repo scripts',
    { host: 'setRepoScripts retrySetup', cli: 'repo scripts, repo set-scripts, repo setup-retry, repo setup-log' },
    { host: 'getRepoScripts readSetupLog' }),
  feature(27, 'repo-sync', 'Repo sync',
    { host: 'syncRepoBase setRepoDefaultBranch', cli: 'repo sync, repo sync-states, repo branches, repo default-branch, watch repo-sync-state' },
    { host: 'listRepoSyncStates listRepoBranches' }),
  // ── Fleet
  feature(28, 'agent-spawn', 'Spawn by an agent', { cli: 'workspace spawn, workspace verify-landed' }),
  feature(29, 'bus', 'Bus',
    {
      host: 'setBusSwitches releaseInboxMessage refuseInboxMessage releaseAllInboxMessages relanceVague',
      cli: 'bus send, bus check, bus ack, bus ask, bus token, bus message, bus status, bus snapshot, bus runs, bus switches, bus cap, bus divergence, run vague-relance, run refreeze, settings set-bus-switches, workspace inbox, workspace inbox-release, workspace inbox-refuse, workspace inbox-release-all, watch inbox-update',
    },
    { host: 'busSnapshot busListRuns busSwitches busCapSummary getBusDivergence listInbox' }),
  feature(30, 'decision-gates', 'Decision gates', { host: 'resolveHumanGate', cli: 'gate open, gate list, gate resolve, watch human-gates-update' }, { host: 'busHumanGates' }),
  feature(31, 'boucle', 'Boucle',
    { cli: 'fanout run, fanout plan, fanout contract-plan, fanout start, fanout review, fanout record, fanout nominate, fanout status, fanout state, fanout resume, fanout choice, fanout open-point, fanout open, fanout gate, fanout deliver, fanout closeout, fanout check, fanout audit, fanout acceptance, workspace output' },
    { host: 'noAgentPane' }),
  feature(32, 'boucle-differee', 'Boucle différée', { cli: 'fanout run-deferred' }),
  feature(33, 'manual-pause', 'Manual Pause',
    { host: 'pausePause pauseResume pauseRelease', cli: 'run pause, run resume, run release, run status, run confirm, run hold, run overview, watch pause-overview-update' },
    { host: 'pauseOverview' }),
  // ── Services
  feature(34, 'browser-panel', 'Browser panel',
    { frontend: 'browserNavigate browserBack browserForward browserReload browserTabNew browserTabActivate browserTabClose', cli: 'browser *, panel navigate, panel back, panel forward, panel reload, panel tab-new, panel tab-activate, panel tab-close' },
    { frontend: 'browserShow browserHide browserSetBounds browserState browserAgentBrowsing', cli: 'panel open, panel close, panel state, panel browsing' }),
  feature(35, 'browser-profiles', 'Profils navigateur',
    { frontend: 'browserProfileCreate browserProfileRename browserProfileDelete browserProfileAttach chromeSyncSetEnabled chromeSyncExclude chromeSyncInclude', cli: 'profile create, profile rename, profile delete, profile attach, chrome-sync set, chrome-sync exclude, chrome-sync include' },
    { frontend: 'browserProfiles chromeSyncState', cli: 'profile list, chrome-sync state' }),
  feature(36, 'design-mode', 'Design mode', {}, { frontend: 'browserDesignArm browserDesignDisarm browserDesignPoll', cli: 'panel design-arm, panel design-disarm, panel design-result' }),
  feature(37, 'linear-tickets', 'Linear tickets',
    {
      host: 'removeTicket spawnFromTicket saveLinearKey clearLinearKey',
      cli: 'ticket add, ticket list, ticket rm, ticket pin, ticket refresh, ticket remove, ticket spawn, settings linear-key-source, settings check-linear-key, settings save-linear-key, settings clear-linear-key, watch tickets-update',
    },
    { host: 'listTickets refreshTickets getLinearKeySource checkLinearKey' }),
  feature(39, 'resources', 'Resources page',
    { cli: 'resources sample, resources memory, resources watchers, review sizes, watch watchers-update' },
    { host: 'sampleResources watchersStatus getWorktreeSizes' }),
  feature(40, 'sandbox', 'Sandbox',
    { host: 'importToSandbox ejectFromSandbox backupSandbox takeSandboxControl', cli: 'sandbox import, sandbox eject, sandbox backup, sandbox control, sandbox take-control, watch sandbox-control' },
    { host: 'sandboxControlState' }),
  feature(41, 'accounts', 'Comptes',
    {
      host: 'setAccounts setRepoAccount migrateWorkspaceAccount saveAccountApiKey saveAccountBaseUrl clearAccountApiKey',
      frontend: 'accountLoginStart',
      cli: 'account list, account add, account set, account remove, account env, account env-file, account login, account check, account replace, account encrypted, account secrets-state, account api-key-ids, account set-api-key, account clear-api-key, account base-url-ids, account set-base-url, account clear-base-url, account set-repo, account migrate, account usage, account usage-all, account workspace-accounts, account refresh, account inheritables, repo set-account, app usage, watch account-login-request, watch usage-update, watch account-usage-update, watch workspace-accounts-update',
    },
    {
      host: 'listAccounts isSecretStorageEncrypted getSecretsState listAccountApiKeyIds listAccountBaseUrlIds getAccountUsage getAllAccountUsage getWorkspaceAccounts refreshAccounts listGlobalInheritables getUsage',
      frontend: 'accountLoginStop accountLoginOpenUrl',
      cli: 'account login-stop, account login-open-url',
    }),
  feature(42, 'mobile-access', 'Accès mobile',
    { host: 'setAccesMobile regenerateAccesMobileToken', cli: 'settings acces-mobile, settings set-acces-mobile, settings regenerate-acces-mobile-token', phone: '/mobile/relaunch' },
    { host: 'accesMobile', phone: '/mobile/workspaces /mobile/stream /mobile/refused' }),
  feature(43, 'slack-bot', 'Bot Slack',
    { host: 'setSlackBot setSlackBotToken setRepoSlackWaitMessages', cli: 'slack read, slack reply, slack edit, settings slack-bot, settings set-slack-bot, settings set-slack-bot-token, repo slack-wait-messages' },
    { host: 'slackBot', slack: '/slack/hello /slack/settings /slack/health /slack/lookup /slack/response /slack/replied /slack/refused /slack/hold' }),
  feature(44, 'claude-code-update', 'Claude Code update',
    { host: 'runClaudeCodeUpdate ackClaudeCodeUpdate', cli: 'app claude-update, app claude-update-run, app claude-update-ack, watch claude-code-update' },
    { host: 'claudeCodeUpdateState' }),
  // #1075: added after the spec's 55 — an opening is its use; a failed wake is recorded on `/slack/ecoute`.
  feature(56, 'slack-listen', 'Écoute Slack',
    { host: 'stopSlackEcoute', cli: 'slack open, slack ecoute-stop' },
    { host: 'slackEcoutes', cli: 'slack add, slack list, slack close, slack ecoutes, watch slack-ecoutes', slack: '/slack/ecoute /slack/awaited /slack/dm' }),
  // #1135: « il m'attend » and « rien à faire » are its uses; listing and the judging settings' reads are refreshes. #1137 counts the judge's errors here.
  feature(57, 'waiting-list', 'T\'attend',
    { host: 'settleHumanWait setWaitJudgeEnabled setJudgingExcluded markMissedWait setWaitJudgeModel', cli: 'wait settle, wait missed, settings set-wait-judge, settings set-wait-judge-model, workspace exclude-judging', phone: '/mobile/wait-done' },
    { host: 'listHumanWaits waitJudgeEnabled waitJudgeModel', cli: 'wait list, settings wait-judge, settings wait-judge-model, watch human-waits-update' }),
  // ADR 0021: added after the spec's 55.
  feature(58, 'machines', 'Remote machines',
    { host: 'addMachine removeMachine updateMachine setMachineParent', cli: 'machine add, machine remove, machine update, machine nest' },
    { host: 'listMachines listMachineFamily', cli: 'machine list, machine family' }),
  // ── Mécanismes: firings and effects, never an emploi — every part here is background
  feature(45, 'veille', 'Veille'),
  feature(46, 'reveil', 'Réveil'),
  feature(47, 'relance', 'Relance'),
  feature(48, 'vague-endormie', 'Vague endormie', {}, { host: 'vagueMarks vagueDelays setVagueDelays', cli: 'run vague-marks, settings vague-delays, settings set-vague-delays, watch vague-marks' }),
  feature(49, 'auto-reprise', 'Reprise automatique'),
  feature(50, 'quota-resume', 'Quota-limit resume'),
  feature(51, 'end-notice', 'Avis de fin de boucle'),
  // ── Filets de sécurité
  feature(52, 'admission', 'Admission and memory Pause', {}, { host: 'memoryBanner memoryGuard setMemoryGuard', cli: 'settings memory-guard, settings set-memory-guard, watch memory-banner' }),
  feature(53, 'memory-cap', 'Plafond mémoire'),
  feature(54, 'docker-limits', 'Docker limits'),
  feature(55, 'auto-restarts', 'Automatic restarts and cleanups'),
];

/** No feature: opening the app, listing workspaces, logs, pushes, the CLI's own housekeeping. */
export const PLUMBING_PARTS: readonly { surface: FeatureSurface; name: string }[] = (
  [
    ['host', 'listWorkspaces setActiveWorkspace markSeen setUnread reorderWorkspaces reorderRepos listRepos logPath logLevel log getEnvStatus appUpdateState relaunchInstalled restartAgent agentSdkStatus'],
    ['frontend', 'openExternal getAppVersion revealLogs ptyWrite ptyResize reportUsage windowPrefs setWindowPref windowCommandReply'],
    [
      'cli',
      [
        'workspace list, workspace whoami, workspace peers, workspace seen, workspace unread, workspace reorder, workspace set-active, workspace reload-skills',
        'repo list, repo reorder, agent status, agent restart',
        'app update, app relaunch, app env, log path, log level, log write, log calls, feature report, feature import',
        'hostd print-unit, hostd install, hostd uninstall, hostd start, hostd stop, hostd restart, hostd status, hostd run',
        'fanout subagent-model-refused, fanout seat-help, fanout park-help, fanout loop-help',
        'watch app-update, watch workspace-update, watch workspace-removed, watch workspaces-removed, watch workspaces-delete-progress, watch workspace-focus, watch agent-finished, watch agent-needs-input, watch agent-tool, watch agent-context, watch agent-event, watch repos-update',
        'settings list, settings get, settings set, settings clear',
        'app open-url, log reveal, settings window-prefs, settings set-window-pref',
        'login-url, promote, demote',
      ].join(', '),
    ],
    ['phone', '/mobile/seen'],
  ] as const
).flatMap(([surface, list]) => split(surface, list).map((name) => ({ surface, name })));

export interface PartRef {
  /** A feature id, or `plumbing`. */
  feature: string;
  /** The catalogue's own name for the part — never a word the caller typed. */
  part: string;
  kind: PartKind | 'plumbing';
}

const INDEX = new Map<string, PartRef>([
  ...FEATURE_CATALOGUE.flatMap((f) => f.parts.map((p): [string, PartRef] => [`${p.surface} ${p.name}`, { feature: f.id, part: p.name, kind: p.kind }])),
  ...PLUMBING_PARTS.map((p): [string, PartRef] => [`${p.surface} ${p.name}`, { feature: 'plumbing', part: p.name, kind: 'plumbing' }]),
]);

export function partOf(surface: FeatureSurface, name: string): PartRef | undefined {
  return INDEX.get(`${surface} ${name}`);
}

/** The surfaces counted today. A feature with nothing counted on one of them is « not counted yet ». */
export const COUNTED_SURFACES: ReadonlySet<FeatureSurface> = new Set(['cli', 'host', 'frontend', 'phone', 'slack']);

// A window gesture counts even where its method is `background` (neovim, design mode): unused must read 0.
const GESTURE_PARTS: ReadonlySet<string> = new Set(Object.values(WINDOW_GESTURES).map((g) => `${g.surface} ${g.name}`));

export const isCounted = (f: Feature): boolean => f.parts.some((p) => COUNTED_SURFACES.has(p.surface) && (p.kind === 'act' || GESTURE_PARTS.has(`${p.surface} ${p.name}`)));

export const FEATURE_IDS: ReadonlySet<string> = new Set(FEATURE_CATALOGUE.map((f) => f.id));

/** Every name the catalogue declares: the only words a store row may hold as `part`. */
export const PART_NAMES: ReadonlySet<string> = new Set([...FEATURE_CATALOGUE.flatMap((f) => f.parts.map((p) => p.name)), ...PLUMBING_PARTS.map((p) => p.name)]);

/** The members that belong to no feature and are not declared plumbing. */
export function unattachedMembers(members: readonly { surface: FeatureSurface; name: string }[]): string[] {
  return members.filter((m) => !partOf(m.surface, m.name)).map((m) => `${m.surface} ${m.name}`);
}
