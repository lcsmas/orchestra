// Which machine answers each host method of an app attached to several hosts (ADR 0021). Pure.
// EVERY member of HOST_API_METHODS is listed here (machine-routes.test.ts): a new method is a decision, never a silent « local ».
import type { RepoEntry, Workspace } from './types.ts';
import { repoKey } from './machines.ts';

export type Route =
  /** argument `arg` is a workspace id (or a run id, which is its coordinator's): the machine that owns it. */
  | { kind: 'workspace'; arg: number }
  /** argument `arg` is a repository key: the machine it names, which receives the plain path. */
  | { kind: 'repo'; arg: number }
  /** `createWorkspace(input)`: by `input.repoPath` / `input.parentId`. */
  | { kind: 'create' }
  /** asked of every machine, the answers joined. */
  | { kind: 'merge' }
  /** argument 0 is a list, cut by owning machine. */
  | { kind: 'split'; of: 'workspaces' | 'repos' }
  /** argument 0 is a human-gate id (a number per machine, see `gateId`). */
  | { kind: 'gate' }
  /** argument 0 is a « T'attend » wait id. */
  | { kind: 'wait' }
  /** argument `arg` is a file path: a Remote machine's is keyed `<machine>:<path>` and never opened here. */
  | { kind: 'path'; arg: number }
  /** the open workspace: its machine is told, every other one is told « none ». */
  | { kind: 'active' }
  | { kind: 'local' };

const ws: Route = { kind: 'workspace', arg: 0 };
const repo: Route = { kind: 'repo', arg: 0 };
const merge: Route = { kind: 'merge' };
const local: Route = { kind: 'local' };

const group = (route: Route, names: string): Array<[string, Route]> => names.trim().split(/\s+/).map((n) => [n, route]);

export const ROUTES: ReadonlyMap<string, Route> = new Map<string, Route>([
  ...group(ws, `
    pausePause pauseResume pauseRelease relanceVague busSnapshot migrateWorkspaceAccount
    archiveWorkspace unarchiveWorkspace releaseWorkspace deleteWorkspace importToSandbox ejectFromSandbox backupSandbox markSeen noAgentPane
    setUnread setWorkspaceParent renameBranch setSpaceName queuePrompt removeQueuedPrompt flushQueuedPrompts
    listInbox releaseInboxMessage refuseInboxMessage releaseAllInboxMessages restartAgent
    agentSdkSend agentSdkSendNow agentSdkRunBash agentSdkStatus agentSdkInterrupt agentSdkQueueRemove agentSdkQueueEdit agentSdkClear
    agentSdkRewind agentSdkRewindPreview agentSdkFork agentSdkPermissionReply agentSdkAnswerableReply agentSdkSetModel agentSdkSetEffort
    agentSdkSetFastMode agentSdkSetPermissionMode agentSdkSetRemoteControl agentSdkMcpStatus agentSdkMcpToggle agentSdkMcpReconnect
    agentSdkMcpRefresh agentSdkMcpAuth agentSdkHistory agentSdkDefaultModel agentSdkStopTask agentSdkBackgroundTasks agentSdkQueueList
    agentSdkTaskList agentSdkCompact agentSkills agentModels sandboxControlState takeSandboxControl getDiffStats findChecks fixChecks
    markMissedWait setJudgingExcluded listBranches switchBranch retrySetup readSetupLog
  `),
  ...group(repo, `
    addRepo removeRepo syncRepoBase listRepoBranches setRepoDefaultBranch setRepoAccount setRepoSlackWaitMessages getRepoScripts setRepoScripts
  `),
  ['spawnFromTicket', { kind: 'repo', arg: 1 }],
  ['createWorkspace', { kind: 'create' }],
  ...group(merge, `listRepos listRepoSyncStates listWorkspaces getWorkspaceAccounts getWorktreeSizes busHumanGates pauseOverview vagueMarks listHumanWaits`),
  ['reorderWorkspaces', { kind: 'split', of: 'workspaces' }],
  ['deleteWorkspaces', { kind: 'split', of: 'workspaces' }],
  ['reorderRepos', { kind: 'split', of: 'repos' }],
  ['resolveHumanGate', { kind: 'gate' }],
  ['settleHumanWait', { kind: 'wait' }],
  ['setActiveWorkspace', { kind: 'active' }],
  ['agentSdkOpenTaskTranscript', { kind: 'path', arg: 0 }],
  // this computer's: its settings, accounts, tickets, Slack, phone access, resources, logs, and what is added or opened here
  ...group(local, `
    listMachines addMachine removeMachine updateMachine listMachineFamily setMachineParent getEnvStatus getBusDivergence getLinearKeySource checkLinearKey saveLinearKey clearLinearKey getUsage busListRuns busSwitches
    busCapSummary setBusSwitches memoryBanner appUpdateState relaunchInstalled claudeCodeUpdateState runClaudeCodeUpdate ackClaudeCodeUpdate
    watchersStatus listAccounts setAccounts isSecretStorageEncrypted getSecretsState listAccountApiKeyIds saveAccountApiKey
    listAccountBaseUrlIds saveAccountBaseUrl clearAccountApiKey getAccountUsage getAllAccountUsage refreshAccounts listGlobalInheritables
    logPath logLevel log createScratchWorkspace sampleResources listTickets modelDefaults setModelDefaults
    effortDefaults setEffortDefaults blocHtmlEnabled setBlocHtmlEnabled vagueDelays setVagueDelays congeDelayHours setCongeDelayHours
    waitJudgeModel setWaitJudgeModel memoryGuard setMemoryGuard cleanupDelayDays setCleanupDelayDays workspaceCleanupReport accesMobile
    setAccesMobile regenerateAccesMobileToken slackBot setSlackBot setSlackBotToken slackEcoutes stopSlackEcoute waitJudgeEnabled
    setWaitJudgeEnabled refreshTickets removeTicket
  `),
]);

/** What a method answers with, when it names a workspace or a repository of the machine that answered. */
export const RESULT_KIND: Readonly<Record<string, 'workspace' | 'repo'>> = {
  addRepo: 'repo',
  createScratchWorkspace: 'workspace',
  createWorkspace: 'workspace',
  importToSandbox: 'workspace',
  ejectFromSandbox: 'workspace',
  setWorkspaceParent: 'workspace',
  renameBranch: 'workspace',
  setSpaceName: 'workspace',
  queuePrompt: 'workspace',
  removeQueuedPrompt: 'workspace',
  agentSdkFork: 'workspace',
  switchBranch: 'workspace',
  setRepoDefaultBranch: 'repo',
  setRepoAccount: 'repo',
  setRepoSlackWaitMessages: 'repo',
  setRepoScripts: 'repo',
};

/** A remote machine's workspace as the app shows it: named after its machine, its repository keyed by it. */
export function tagWorkspace<T extends Partial<Workspace>>(machine: string, w: T): T {
  if (!w || typeof w !== 'object') return w;
  return {
    ...w,
    machine,
    ...(w.repoPath ? { repoPath: repoKey(machine, w.repoPath) } : {}),
    ...(w.repoAssociation ? { repoAssociation: repoKey(machine, w.repoAssociation) } : {}),
  };
}

export function tagRepo<T extends Partial<RepoEntry>>(machine: string, r: T): T {
  if (!r || typeof r !== 'object' || !r.path) return r;
  return { ...r, machine, path: repoKey(machine, r.path) };
}

// ── human-gate ids ─────────────────────────────────────────────────────────
// Each bus numbers its gates from 1. In the app a remote one is `slot * GATE_SPAN + id` (slot ≥ 1, stable while the app runs); a local one keeps its id.

export const GATE_SPAN = 2 ** 32;
export const gateId = (slot: number, id: number): number => slot * GATE_SPAN + id;
export const gateOwner = (appId: number): { slot: number; id: number } => ({ slot: Math.floor(appId / GATE_SPAN), id: appId % GATE_SPAN });
