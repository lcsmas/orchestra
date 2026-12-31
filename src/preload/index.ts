import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { OrchestraAPI } from '../shared/ipc';
import type { HumanGateView } from '../shared/human-gates';
import type { HumanWait } from '../shared/human-waits';
import type { PauseUiOverview } from '../shared/pause-ui';
import type { MemoryBannerState } from '../shared/memory-banner';
import type { AppUpdateState } from '../shared/app-update';
import type { ClaudeCodeUpdateState } from '../shared/claude-code-update';
import type { WatchersStatus } from '../shared/watcher-status';
import type { WaveMarks } from '../shared/wave-human';
import type { SlackListeningSnapshot } from '../shared/slack-listening-view';
import type { HostLinkState } from '../shared/hostd-protocol';
import type { BlocNavigationRequest } from '../shared/bloc-html-navigation';
import type { WindowCommandEnvelope } from '../shared/window-verbs';

const api: OrchestraAPI = {
  addRepo: (p) => ipcRenderer.invoke('repos:add', p),
  removeRepo: (p) => ipcRenderer.invoke('repos:remove', p),
  listRepos: () => ipcRenderer.invoke('repos:list'),
  listRepoSyncStates: () => ipcRenderer.invoke('repos:listSyncStates'),
  syncRepoBase: (p) => ipcRenderer.invoke('repos:syncBase', p),
  reorderRepos: (paths) => ipcRenderer.invoke('repos:reorder', paths),
  listRepoBranches: (repoPath) => ipcRenderer.invoke('repos:listBranches', repoPath),
  setRepoDefaultBranch: (repoPath, branch) =>
    ipcRenderer.invoke('repos:setDefaultBranch', repoPath, branch),
  pickDirectory: () => ipcRenderer.invoke('dialog:pickDir'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  getAppVersion: () => ipcRenderer.invoke('app:version'),
  getEnvStatus: () => ipcRenderer.invoke('app:envStatus'),
  getBusDivergence: () => ipcRenderer.invoke('bus:divergence'),
  getLinearKeySource: () => ipcRenderer.invoke('linear:keySource'),
  checkLinearKey: (key) => ipcRenderer.invoke('linear:checkKey', key),
  saveLinearKey: (key) => ipcRenderer.invoke('linear:saveKey', key),
  clearLinearKey: () => ipcRenderer.invoke('linear:clearKey'),
  getUsage: () => ipcRenderer.invoke('usage:get'),

  busSnapshot: (runId) => ipcRenderer.invoke('bus:snapshot', runId ?? null),
  busListRuns: () => ipcRenderer.invoke('bus:listRuns'),
  busSwitches: () => ipcRenderer.invoke('bus:switches'),
  busCapSummary: () => ipcRenderer.invoke('bus:capSummary'),
  setBusSwitches: (next) => ipcRenderer.invoke('bus:setSwitches', next),
  busHumanGates: () => ipcRenderer.invoke('bus:humanGates'),
  resolveHumanGate: (gateId, resolution) =>
    ipcRenderer.invoke('bus:resolveHumanGate', gateId, resolution),
  onHumanGatesUpdate: (cb) => {
    const listener = (_e: unknown, payload: unknown) => {
      const p = payload as { gates: HumanGateView[] };
      cb(p.gates ?? []);
    };
    ipcRenderer.on('human-gates:update', listener);
    return () => ipcRenderer.off('human-gates:update', listener);
  },

  // #257 — fleet Pause UI
  pauseOverview: () => ipcRenderer.invoke('pause:overview'),
  // #289 — the memory banner (D5 D-pick3): the pull for the initial paint + the push on change
  memoryBanner: () => ipcRenderer.invoke('memoryGuard:banner'),
  onMemoryBanner: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as MemoryBannerState);
    ipcRenderer.on('memoryGuard:bannerUpdate', listener);
    return () => ipcRenderer.off('memoryGuard:bannerUpdate', listener);
  },
  // « Nouvelle version installée »
  appUpdateState: () => ipcRenderer.invoke('appUpdate:state'),
  onAppUpdate: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as AppUpdateState);
    ipcRenderer.on('appUpdate:update', listener);
    return () => ipcRenderer.off('appUpdate:update', listener);
  },
  relaunchInstalled: () => ipcRenderer.invoke('appUpdate:relaunch'),
  claudeCodeUpdateState: () => ipcRenderer.invoke('claudeCodeUpdate:state'),
  onClaudeCodeUpdate: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as ClaudeCodeUpdateState);
    ipcRenderer.on('claudeCodeUpdate:update', listener);
    return () => ipcRenderer.off('claudeCodeUpdate:update', listener);
  },
  runClaudeCodeUpdate: () => ipcRenderer.invoke('claudeCodeUpdate:run'),
  ackClaudeCodeUpdate: () => ipcRenderer.invoke('claudeCodeUpdate:ack'),
  // #416 — a Bloc HTML's navigation attempt: the pending confirmation (pull for a late mount + push), answered by id (the URL never comes back from the renderer)
  blocNavigationPending: () => ipcRenderer.invoke('blocNav:pending'),
  onBlocNavigation: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as BlocNavigationRequest | null);
    ipcRenderer.on('blocNav:request', listener);
    return () => ipcRenderer.off('blocNav:request', listener);
  },
  answerBlocNavigation: (id, confirmed) => ipcRenderer.invoke('blocNav:answer', id, confirmed),
  // #330 — directory-watcher health: the pull for the initial paint + the push (edge-triggered, only when the degraded set changes)
  watchersStatus: () => ipcRenderer.invoke('watchers:status'),
  onWatchersUpdate: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as WatchersStatus);
    ipcRenderer.on('watchers:update', listener);
    return () => ipcRenderer.off('watchers:update', listener);
  },
  onHostLink: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as HostLinkState);
    ipcRenderer.on('hostd:link', listener);
    return () => ipcRenderer.off('hostd:link', listener);
  },
  onPauseOverviewUpdate: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as PauseUiOverview);
    ipcRenderer.on('pause:update', listener);
    return () => ipcRenderer.off('pause:update', listener);
  },
  pausePause: (wsId, mode) => ipcRenderer.invoke('pause:pause', wsId, mode),
  pauseResume: (wsId) => ipcRenderer.invoke('pause:resume', wsId),
  pauseRelease: (wsId, targets, carrierRunId) => ipcRenderer.invoke('pause:release', wsId, targets, carrierRunId ?? null),

  listAccounts: () => ipcRenderer.invoke('accounts:list'),
  setAccounts: (accounts) => ipcRenderer.invoke('accounts:set', accounts),
  isSecretStorageEncrypted: () => ipcRenderer.invoke('accounts:secretsEncrypted'),
  getSecretsState: () => ipcRenderer.invoke('secrets:state'),
  listAccountApiKeyIds: () => ipcRenderer.invoke('accounts:apiKeyIds'),
  saveAccountApiKey: (accountId, key) => ipcRenderer.invoke('accounts:saveApiKey', accountId, key),
  listAccountBaseUrlIds: () => ipcRenderer.invoke('accounts:baseUrlIds'),
  saveAccountBaseUrl: (accountId, url) => ipcRenderer.invoke('accounts:saveBaseUrl', accountId, url),
  clearAccountApiKey: (accountId) => ipcRenderer.invoke('accounts:clearApiKey', accountId),
  setRepoAccount: (repoPath, accountId) => ipcRenderer.invoke('repos:setAccount', repoPath, accountId),
  setRepoSlackWaitMessages: (repoPath, on) => ipcRenderer.invoke('repos:setSlackWaitMessages', repoPath, on),
  listMachines: () => ipcRenderer.invoke('machines:list'),
  addMachine: (name, ssh, home) => ipcRenderer.invoke('machines:add', name, ssh, home),
  removeMachine: (name) => ipcRenderer.invoke('machines:remove', name),
  updateMachine: (name, to) => ipcRenderer.invoke('machines:update', name, to),
  listMachineFamily: () => ipcRenderer.invoke('machines:family'),
  setMachineParent: (machine, childId, parent, branch) => ipcRenderer.invoke('machines:setParent', machine, childId, parent, branch),
  createScratchOnMachine: (machine, delegates) => ipcRenderer.invoke('machines:createScratch', machine, delegates),
  onMachinesStatus: (cb) => {
    const listener = (_e: unknown, machines: unknown) => cb(machines as never);
    ipcRenderer.on('machines:status', listener);
    return () => ipcRenderer.off('machines:status', listener);
  },
  migrateWorkspaceAccount: (id, accountId) =>
    ipcRenderer.invoke('workspaces:migrateAccount', id, accountId),
  getAccountUsage: (accountId) => ipcRenderer.invoke('accounts:usage', accountId),
  getAllAccountUsage: () => ipcRenderer.invoke('accounts:usageAll'),
  getWorkspaceAccounts: () => ipcRenderer.invoke('accounts:workspaceAccounts'),
  accountLoginStart: (accountId, cols, rows) => ipcRenderer.invoke('accounts:loginStart', accountId, cols, rows),
  accountLoginStop: (accountId) => ipcRenderer.invoke('accounts:loginStop', accountId),
  accountLoginOpenUrl: (accountId, url) => ipcRenderer.invoke('accounts:loginOpenUrl', accountId, url),
  refreshAccounts: () => ipcRenderer.invoke('accounts:refresh'),
  listGlobalInheritables: () => ipcRenderer.invoke('accounts:listGlobalInheritables'),
  onAccountLoginDone: (cb) => {
    const listener = (_e: unknown, accountId: string) => cb(accountId);
    ipcRenderer.on('accounts:loginDone', listener);
    return () => ipcRenderer.off('accounts:loginDone', listener);
  },
  onAccountLoginRequest: (cb) => {
    const listener = (_e: unknown, accountId: string) => cb(accountId);
    ipcRenderer.on('accounts:loginRequest', listener);
    return () => ipcRenderer.off('accounts:loginRequest', listener);
  },

  revealLogs: () => ipcRenderer.invoke('logs:reveal'),
  logPath: () => ipcRenderer.invoke('logs:path'),
  logLevel: () => ipcRenderer.invoke('logs:level'),
  log: (level, message, meta) => ipcRenderer.invoke('logs:write', level, message, meta),

  listWorkspaces: () => ipcRenderer.invoke('workspaces:list'),
  createWorkspace: (input) => ipcRenderer.invoke('workspaces:create', input),
  createScratchWorkspace: (delegates) => ipcRenderer.invoke('workspaces:createScratch', delegates),
  archiveWorkspace: (id) => ipcRenderer.invoke('workspaces:archive', id),
  unarchiveWorkspace: (id) => ipcRenderer.invoke('workspaces:unarchive', id),
  releaseWorkspace: (id) => ipcRenderer.invoke('workspaces:release', id),
  deleteWorkspace: (id) => ipcRenderer.invoke('workspaces:delete', id),
  deleteWorkspaces: (ids) => ipcRenderer.invoke('workspaces:deleteMany', ids),
  importToSandbox: (id, endpoint) => ipcRenderer.invoke('workspaces:importToSandbox', id, endpoint),
  ejectFromSandbox: (id) => ipcRenderer.invoke('workspaces:ejectFromSandbox', id),
  backupSandbox: (id) => ipcRenderer.invoke('sandbox:backup', id),
  markSeen: (id) => ipcRenderer.invoke('workspaces:markSeen', id),
  setActiveWorkspace: (id) => ipcRenderer.invoke('workspaces:setActive', id),
  setUnread: (id, unread) => ipcRenderer.invoke('workspaces:setUnread', id, unread),
  setWorkspaceParent: (id, parentId) => ipcRenderer.invoke('workspaces:setParent', id, parentId),
  setSpaceName: (id, name, ticket) => ipcRenderer.invoke('workspaces:setSpaceName', id, name, ticket),
  renameBranch: (id, newBranch) => ipcRenderer.invoke('workspaces:renameBranch', id, newBranch),
  reorderWorkspaces: (ids) => ipcRenderer.invoke('workspaces:reorder', ids),

  queuePrompt: (id, text) => ipcRenderer.invoke('queue:add', id, text),
  removeQueuedPrompt: (id, promptId) => ipcRenderer.invoke('queue:remove', id, promptId),
  flushQueuedPrompts: (id) => ipcRenderer.invoke('queue:flush', id),

  listInbox: (id) => ipcRenderer.invoke('inbox:list', id),
  releaseInboxMessage: (id, text) => ipcRenderer.invoke('inbox:release', id, text),
  refuseInboxMessage: (id, text) => ipcRenderer.invoke('inbox:refuse', id, text),
  releaseAllInboxMessages: (id) => ipcRenderer.invoke('inbox:releaseAll', id),
  onInboxUpdate: (cb) => {
    const listener = (_e: unknown, payload: unknown) => {
      const p = payload as { workspaceId: string; count: number };
      cb(p.workspaceId, p.count);
    };
    ipcRenderer.on('inbox:update', listener);
    return () => ipcRenderer.off('inbox:update', listener);
  },

  ptyWrite: (id, data) => ipcRenderer.invoke('pty:write', id, data),
  ptyResize: (id, cols, rows) => ipcRenderer.invoke('pty:resize', id, cols, rows),
  restartAgent: (id) => ipcRenderer.invoke('agent:restart', id),
  agentSdkSend: (wsId, text, images) => ipcRenderer.invoke('agent:sdkSend', wsId, text, images),
  agentSdkSendNow: (wsId, text, images) => ipcRenderer.invoke('agent:sdkSendNow', wsId, text, images),
  agentSdkRunBash: (wsId, command) => ipcRenderer.invoke('agent:sdkRunBash', wsId, command),
  agentSdkStatus: (wsId) => ipcRenderer.invoke('agent:sdkStatus', wsId),
  agentSdkInterrupt: (wsId) => ipcRenderer.invoke('agent:sdkInterrupt', wsId),
  agentSdkQueueRemove: (wsId, id) => ipcRenderer.invoke('agent:sdkQueueRemove', wsId, id),
  agentSdkQueueEdit: (wsId, id, text) => ipcRenderer.invoke('agent:sdkQueueEdit', wsId, id, text),
  agentSdkClear: (wsId) => ipcRenderer.invoke('agent:sdkClear', wsId),
  agentSdkRewind: (wsId, rewindId, prevRewindId) =>
    ipcRenderer.invoke('agent:sdkRewind', wsId, rewindId, prevRewindId),
  agentSdkRewindPreview: (wsId, rewindId) =>
    ipcRenderer.invoke('agent:sdkRewindPreview', wsId, rewindId),
  agentSdkFork: (wsId, upToMessageId, title) =>
    ipcRenderer.invoke('agent:sdkFork', wsId, upToMessageId, title),
  agentSdkPermissionReply: (wsId, requestId, reply) =>
    ipcRenderer.invoke('agent:sdkPermissionReply', wsId, requestId, reply),
  agentSdkAnswerableReply: (wsId, requestId, answer) =>
    ipcRenderer.invoke('agent:sdkAnswerableReply', wsId, requestId, answer),
  agentSdkSetModel: (wsId, model) => ipcRenderer.invoke('agent:sdkSetModel', wsId, model),
  agentSdkSetEffort: (wsId, effort) => ipcRenderer.invoke('agent:sdkSetEffort', wsId, effort),
  agentSdkSetFastMode: (wsId, on) => ipcRenderer.invoke('agent:sdkSetFastMode', wsId, on),
  agentSdkSetPermissionMode: (wsId, mode) =>
    ipcRenderer.invoke('agent:sdkSetPermissionMode', wsId, mode),
  agentSdkSetRemoteControl: (wsId, enabled) =>
    ipcRenderer.invoke('agent:sdkSetRemoteControl', wsId, enabled),
  agentSdkMcpStatus: (wsId) => ipcRenderer.invoke('agent:sdkMcpStatus', wsId),
  agentSdkMcpRefresh: (wsId) => ipcRenderer.invoke('agent:sdkMcpRefresh', wsId),
  agentSdkMcpToggle: (wsId, serverName, enabled) =>
    ipcRenderer.invoke('agent:sdkMcpToggle', wsId, serverName, enabled),
  agentSdkMcpReconnect: (wsId, serverName) =>
    ipcRenderer.invoke('agent:sdkMcpReconnect', wsId, serverName),
  agentSdkMcpAuth: (wsId, serverName) => ipcRenderer.invoke('agent:sdkMcpAuth', wsId, serverName),
  agentSdkHistory: (wsId) => ipcRenderer.invoke('agent:sdkHistory', wsId),
  agentSdkDefaultModel: (wsId) => ipcRenderer.invoke('agent:sdkDefaultModel', wsId),
  agentSdkOpenTaskTranscript: (filePath) =>
    ipcRenderer.invoke('agent:sdkOpenTaskTranscript', filePath),
  agentSdkStopTask: (wsId, taskId) => ipcRenderer.invoke('agent:sdkStopTask', wsId, taskId),
  agentSdkBackgroundTasks: (wsId, toolUseId) =>
    ipcRenderer.invoke('agent:sdkBackgroundTasks', wsId, toolUseId),
  agentSdkQueueList: (wsId) => ipcRenderer.invoke('agent:sdkQueueList', wsId),
  agentSdkTaskList: (wsId) => ipcRenderer.invoke('agent:sdkTaskList', wsId),
  agentSdkCompact: (wsId, instructions) => ipcRenderer.invoke('agent:sdkCompact', wsId, instructions),
  agentSkills: (wsId) => ipcRenderer.invoke('agent:skills', wsId),
  agentModels: (wsId) => ipcRenderer.invoke('agent:models', wsId),
  browserShow: (wsId) => ipcRenderer.invoke('browser:show', wsId),
  browserHide: (wsId) => ipcRenderer.invoke('browser:hide', wsId),
  browserNavigate: (wsId, url) => ipcRenderer.invoke('browser:navigate', wsId, url),
  browserBack: (wsId) => ipcRenderer.invoke('browser:back', wsId),
  browserForward: (wsId) => ipcRenderer.invoke('browser:forward', wsId),
  browserReload: (wsId) => ipcRenderer.invoke('browser:reload', wsId),
  browserSetBounds: (wsId, bounds) => ipcRenderer.invoke('browser:setBounds', wsId, bounds),
  browserState: (wsId) => ipcRenderer.invoke('browser:state', wsId),
  browserAgentBrowsing: () => ipcRenderer.invoke('browser:agentBrowsingList'),
  browserTabNew: (wsId, url) => ipcRenderer.invoke('browser:tabNew', wsId, url),
  browserTabActivate: (wsId, tabId) => ipcRenderer.invoke('browser:tabActivate', wsId, tabId),
  browserTabClose: (wsId, tabId) => ipcRenderer.invoke('browser:tabClose', wsId, tabId),
  // #1187: window preferences + the orders a command passes on to the window
  windowPrefs: () => ipcRenderer.invoke('window:prefs'),
  setWindowPref: (key, value) => ipcRenderer.invoke('window:setPref', key, value),
  windowCommandReply: (id, reply) => ipcRenderer.invoke('window:commandReply', id, reply),
  onWindowCommand: (cb) => {
    const listener = (_e: unknown, order: unknown) => cb(order as WindowCommandEnvelope);
    ipcRenderer.on('window:command', listener);
    return () => ipcRenderer.off('window:command', listener);
  },
  browserProfiles: () => ipcRenderer.invoke('browserProfiles:list'),
  browserProfileCreate: (name) => ipcRenderer.invoke('browserProfiles:create', name),
  browserProfileRename: (id, name) => ipcRenderer.invoke('browserProfiles:rename', id, name),
  browserProfileDelete: (id) => ipcRenderer.invoke('browserProfiles:delete', id),
  browserProfileAttach: (wsId, profileId) => ipcRenderer.invoke('browser:profileAttach', wsId, profileId),
  chromeSyncState: () => ipcRenderer.invoke('chromeSync:state'),
  chromeSyncSetEnabled: (enabled) => ipcRenderer.invoke('chromeSync:setEnabled', enabled),
  chromeSyncExclude: (site) => ipcRenderer.invoke('chromeSync:exclude', site),
  chromeSyncInclude: (site) => ipcRenderer.invoke('chromeSync:include', site),
  browserDesignArm: (wsId) => ipcRenderer.invoke('browser:designArm', wsId),
  browserDesignDisarm: (wsId) => ipcRenderer.invoke('browser:designDisarm', wsId),
  browserDesignPoll: (wsId) => ipcRenderer.invoke('browser:designPoll', wsId),

  getRepoScripts: (repoPath) => ipcRenderer.invoke('repos:getScripts', repoPath),
  setRepoScripts: (repoPath, scripts) => ipcRenderer.invoke('repos:setScripts', repoPath, scripts),
  retrySetup: (id) => ipcRenderer.invoke('scripts:retrySetup', id),
  readSetupLog: (id) => ipcRenderer.invoke('scripts:readSetupLog', id),
  noAgentPane: (id, phaseOnly) => ipcRenderer.invoke('noagent:pane', id, phaseOnly),
  onPtyData: (cb) => {
    const listener = (_e: unknown, id: string, data: string) => cb(id, data);
    ipcRenderer.on('pty:data', listener);
    return () => ipcRenderer.off('pty:data', listener);
  },
  onPtyExit: (cb) => {
    const listener = (_e: unknown, id: string, code: number) => cb(id, code);
    ipcRenderer.on('pty:exit', listener);
    return () => ipcRenderer.off('pty:exit', listener);
  },

  sandboxControlState: (id) => ipcRenderer.invoke('sandbox:controlState', id),
  takeSandboxControl: (id) => ipcRenderer.invoke('sandbox:takeControl', id),
  onSandboxControl: (cb) => {
    const listener = (_e: unknown, state: unknown) => cb(state as never);
    ipcRenderer.on('sandbox:control', listener);
    return () => ipcRenderer.off('sandbox:control', listener);
  },

  getDiffStats: (id) => ipcRenderer.invoke('git:stats', id),
  getWorktreeSizes: () => ipcRenderer.invoke('workspaces:sizes'),
  sampleResources: () => ipcRenderer.invoke('resources:sample'),
  findChecks: (id) => ipcRenderer.invoke('git:findChecks', id),
  fixChecks: (id) => ipcRenderer.invoke('git:fixChecks', id),
  listTickets: () => ipcRenderer.invoke('tickets:list'),
  modelDefaults: () => ipcRenderer.invoke('settings:modelDefaults'),
  setModelDefaults: (next) => ipcRenderer.invoke('settings:setModelDefaults', next),
  effortDefaults: () => ipcRenderer.invoke('settings:effortDefaults'),
  setEffortDefaults: (next) => ipcRenderer.invoke('settings:setEffortDefaults', next),
  listHumanWaits: () => ipcRenderer.invoke('waits:list'),
  settleHumanWait: (id, how) => ipcRenderer.invoke('waits:settle', id, how),
  onHumanWaitsUpdate: (cb) => {
    const listener = (_e: unknown, payload: { waits: HumanWait[] }) => cb(payload.waits);
    ipcRenderer.on('human-waits:update', listener);
    return () => ipcRenderer.off('human-waits:update', listener);
  },
  waitJudgeEnabled: () => ipcRenderer.invoke('settings:waitJudgeEnabled'),
  setWaitJudgeEnabled: (next) => ipcRenderer.invoke('settings:setWaitJudgeEnabled', next),
  setJudgingExcluded: (id, excluded) => ipcRenderer.invoke('waits:setJudgingExcluded', id, excluded),
  blocHtmlEnabled: () => ipcRenderer.invoke('settings:blocHtmlEnabled'),
  setBlocHtmlEnabled: (next) => ipcRenderer.invoke('settings:setBlocHtmlEnabled', next),
  vagueDelays: () => ipcRenderer.invoke('settings:vagueDelays'),
  setVagueDelays: (next) => ipcRenderer.invoke('settings:setVagueDelays', next),
  waitJudgeModel: () => ipcRenderer.invoke('settings:waitJudgeModel'),
  setWaitJudgeModel: (model) => ipcRenderer.invoke('settings:setWaitJudgeModel', model),
  markMissedWait: (workspaceId) => ipcRenderer.invoke('wait:missed', workspaceId),
  congeDelayHours: () => ipcRenderer.invoke('settings:congeDelayHours'),
  setCongeDelayHours: (hours) => ipcRenderer.invoke('settings:setCongeDelayHours', hours),
  vagueMarks: () => ipcRenderer.invoke('vague:marks'),
  onVagueMarks: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as WaveMarks);
    ipcRenderer.on('vague:update', listener);
    return () => ipcRenderer.off('vague:update', listener);
  },
  relanceVague: (runId) => ipcRenderer.invoke('vague:relance', runId),
  cleanupDelayDays: () => ipcRenderer.invoke('settings:cleanupDelayDays'),
  setCleanupDelayDays: (days) => ipcRenderer.invoke('settings:setCleanupDelayDays', days),
  workspaceCleanupReport: () => ipcRenderer.invoke('workspaces:cleanupReport'),
  memoryGuard: () => ipcRenderer.invoke('settings:memoryGuard'),
  setMemoryGuard: (next) => ipcRenderer.invoke('settings:setMemoryGuard', next),
  accesMobile: () => ipcRenderer.invoke('settings:accesMobile'),
  setAccesMobile: (next) => ipcRenderer.invoke('settings:setAccesMobile', next),
  regenerateAccesMobileToken: () => ipcRenderer.invoke('settings:regenerateAccesMobileToken'),
  slackBot: () => ipcRenderer.invoke('settings:slackBot'),
  setSlackBot: (next) => ipcRenderer.invoke('settings:setSlackBot', next),
  setSlackBotToken: (kind, token) => ipcRenderer.invoke('settings:setSlackBotToken', kind, token),
  slackEcoutes: () => ipcRenderer.invoke('slack:ecouteList'),
  onSlackEcoutes: (cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload as SlackListeningSnapshot);
    ipcRenderer.on('slack:ecoutes', listener);
    return () => ipcRenderer.off('slack:ecoutes', listener);
  },
  stopSlackEcoute: (id) => ipcRenderer.invoke('slack:ecouteStop', id),
  refreshTickets: () => ipcRenderer.invoke('tickets:refresh'),
  removeTicket: (identifier) => ipcRenderer.invoke('tickets:remove', identifier),
  spawnFromTicket: (identifier, repoPath) =>
    ipcRenderer.invoke('tickets:spawn', identifier, repoPath),
  listBranches: (id) => ipcRenderer.invoke('git:listBranches', id),
  switchBranch: (id, branch) => ipcRenderer.invoke('git:switchBranch', id, branch),

  onTicketsUpdate: (cb) => {
    const listener = (_e: unknown, tickets: unknown) => cb(tickets as never);
    ipcRenderer.on('tickets:update', listener);
    return () => ipcRenderer.off('tickets:update', listener);
  },
  onWorkspaceUpdate: (cb) => {
    const listener = (_e: unknown, w: unknown) => cb(w as never);
    ipcRenderer.on('workspace:update', listener);
    return () => ipcRenderer.off('workspace:update', listener);
  },
  onWorkspaceRemoved: (cb) => {
    const listener = (_e: unknown, id: string) => cb(id);
    ipcRenderer.on('workspace:removed', listener);
    return () => ipcRenderer.off('workspace:removed', listener);
  },
  onWorkspacesRemoved: (cb) => {
    const listener = (_e: unknown, ids: string[]) => cb(ids);
    ipcRenderer.on('workspaces:removed', listener);
    return () => ipcRenderer.off('workspaces:removed', listener);
  },
  onWorkspacesDeleteProgress: (cb) => {
    const listener = (_e: unknown, done: number, total: number) => cb(done, total);
    ipcRenderer.on('workspaces:deleteProgress', listener);
    return () => ipcRenderer.off('workspaces:deleteProgress', listener);
  },
  onWorkspaceFocus: (cb) => {
    const listener = (_e: unknown, id: string) => cb(id);
    ipcRenderer.on('workspace:focus', listener);
    return () => ipcRenderer.off('workspace:focus', listener);
  },
  onAgentFinished: (cb) => {
    const listener = (_e: unknown, id: string, focused: boolean) => cb(id, focused);
    ipcRenderer.on('agent:finished', listener);
    return () => ipcRenderer.off('agent:finished', listener);
  },
  onAgentNeedsInput: (cb) => {
    const listener = (_e: unknown, id: string, focused: boolean) => cb(id, focused);
    ipcRenderer.on('agent:needs-input', listener);
    return () => ipcRenderer.off('agent:needs-input', listener);
  },
  onAgentTool: (cb) => {
    const listener = (_e: unknown, id: string, tool: string | null) => cb(id, tool);
    ipcRenderer.on('agent:tool', listener);
    return () => ipcRenderer.off('agent:tool', listener);
  },
  onAgentContext: (cb) => {
    const listener = (_e: unknown, id: string, tokens: number) => cb(id, tokens);
    ipcRenderer.on('agent:context', listener);
    return () => ipcRenderer.off('agent:context', listener);
  },
  onAgentEvent: (cb) => {
    const listener = (_e: unknown, wsId: string, event: unknown) => cb(wsId, event as never);
    ipcRenderer.on('agent:event', listener);
    return () => ipcRenderer.off('agent:event', listener);
  },
  voiceAvailable: () => ipcRenderer.invoke('voice:available'),
  voiceStart: (wsId, opts) => ipcRenderer.invoke('voice:start', wsId, opts),
  voicePcm: (wsId, pcm) => ipcRenderer.invoke('voice:pcm', wsId, pcm),
  voiceStop: (wsId) => ipcRenderer.invoke('voice:stop', wsId),
  reportUsage: (batch) => ipcRenderer.invoke('usage:report', batch),
  onVoiceEvent: (cb) => {
    const listener = (_e: unknown, wsId: string, event: unknown) => cb(wsId, event as never);
    ipcRenderer.on('voice:event', listener);
    return () => ipcRenderer.off('voice:event', listener);
  },
  onBrowserEvent: (cb) => {
    const listener = (_e: unknown, wsId: string, state: unknown) => cb(wsId, state as never);
    ipcRenderer.on('browser:event', listener);
    return () => ipcRenderer.off('browser:event', listener);
  },
  onBrowserAgentBrowsing: (cb) => {
    const listener = (_e: unknown, list: unknown) => cb(list as never);
    ipcRenderer.on('browser:agentBrowsing', listener);
    return () => ipcRenderer.off('browser:agentBrowsing', listener);
  },
  onBrowserSignIn: (cb) => {
    const listener = (_e: unknown, notice: unknown) => cb(notice as never);
    ipcRenderer.on('browser:signin', listener);
    return () => ipcRenderer.off('browser:signin', listener);
  },
  onRepoSyncState: (cb) => {
    const listener = (_e: unknown, s: unknown) => cb(s as never);
    ipcRenderer.on('repo:syncState', listener);
    return () => ipcRenderer.off('repo:syncState', listener);
  },
  onUsageUpdate: (cb) => {
    const listener = (_e: unknown, snap: unknown) => cb(snap as never);
    ipcRenderer.on('usage:update', listener);
    return () => ipcRenderer.off('usage:update', listener);
  },
  onAccountUsageUpdate: (cb) => {
    const listener = (_e: unknown, byId: unknown) => cb(byId as never);
    ipcRenderer.on('accounts:usageUpdate', listener);
    return () => ipcRenderer.off('accounts:usageUpdate', listener);
  },
  onWorkspaceAccountsUpdate: (cb) => {
    const listener = (_e: unknown, byId: unknown) => cb(byId as never);
    ipcRenderer.on('accounts:workspaceAccounts', listener);
    return () => ipcRenderer.off('accounts:workspaceAccounts', listener);
  },
  onReposUpdate: (cb) => {
    const listener = (_e: unknown, repos: unknown) => cb(repos as never);
    ipcRenderer.on('repos:update', listener);
    return () => ipcRenderer.off('repos:update', listener);
  },
};

contextBridge.exposeInMainWorld('orchestra', api);
