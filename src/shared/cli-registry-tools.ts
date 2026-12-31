// #900 (CLI 2/10, spec #890, ADR 0016) — the workspace-tools nouns of the CLI registry: `repo`, `review`, `ticket`. One entry per host method; the grammar, the help and the
// /call route's write journal (`writes`) are generated from these rows by #904's machinery (cli-registry.ts spreads `TOOLS_REGISTRY_ENTRIES` into CLI_REGISTRY; #903 reads it).
// Arg names are the `OrchestraAPI` parameter names (pinned by the test) except the OBJECT parameter `scripts` of setRepoScripts,
// which the registry's arg types cannot carry: it is flags here and `src/main/call-tools-overrides.ts` folds them back into the object the window's handler takes.
import type { CliArg, CliRegistryEntry } from './cli-registry.ts';

const arg = (name: string, type: CliArg['type'], required = true, positional = true): CliArg => ({ name, type, required, positional });
/** An optional `--flag <string>`: absent = null (the route fills the default). */
const flag = (name: string): CliArg => ({ name, type: 'string', required: false, positional: false, default: null });
const TARGET: CliArg = { name: 'target', type: 'workspace', required: true, positional: true };

/** A row. `target` rows act on a workspace: args[0] is the target (id, branch or handle, resolved by the host). */
const row = (noun: string, verb: string, method: string, help: string, o: { args?: CliArg[]; writes?: boolean; target?: boolean } = {}): CliRegistryEntry => ({
  noun,
  verb,
  method,
  args: [...(o.target ? [TARGET] : []), ...(o.args ?? [])],
  writes: o.writes ?? false,
  secret: false,
  targetRequired: o.target ?? false,
  help,
});

const REPO = arg('repoPath', 'string');

export const REPO_ENTRIES: readonly CliRegistryEntry[] = [
  row('repo', 'add', 'addRepo', 'Register a git repository (absolute path) with Orchestra', { args: [arg('absPath', 'string')], writes: true }),
  row('repo', 'remove', 'removeRepo', 'Un-register a repository (refused while it still has workspaces)', { args: [arg('absPath', 'string')], writes: true }),
  row('repo', 'list', 'listRepos', 'List the registered repositories, in sidebar order'),
  row('repo', 'reorder', 'reorderRepos', 'Set the repository order: the full list of repo paths, first to last', { args: [arg('orderedPaths', 'string[]')], writes: true }),
  row('repo', 'sync', 'syncRepoBase', "Fetch and fast-forward one repository's base branch now", { args: [REPO], writes: true }),
  row('repo', 'sync-states', 'listRepoSyncStates', "Every repository's base-branch sync state, as the sidebar pill shows it"),
  row('repo', 'branches', 'listRepoBranches', 'Local branches of a registered repository', { args: [REPO] }),
  row('repo', 'default-branch', 'setRepoDefaultBranch', 'Set the branch new workspaces of the repository are cut from', { args: [REPO, arg('branch', 'string')], writes: true }),
  row('repo', 'slack-wait-messages', 'setRepoSlackWaitMessages', 'Post (true) or never post (false) a Slack message for the waits of this repository; the global switch is settings slack.wait-messages', { args: [REPO, arg('on', 'boolean')], writes: true }),
  row('repo', 'scripts', 'getRepoScripts', "The repository's setup / archive scripts", { args: [REPO] }),
  row('repo', 'set-scripts', 'setRepoScripts', "Replace the repository's scripts with --setup / --archive (one left out is cleared)", { args: [REPO, flag('setup'), flag('archive')], writes: true }),
  row('repo', 'setup-retry', 'retrySetup', "Re-run the repository's setup script in the workspace's worktree", { writes: true, target: true }),
  row('repo', 'setup-log', 'readSetupLog', "The captured output of the workspace's last setup-script run", { target: true }),
];

// ADR 0021: the Remote machines the app attaches to
export const MACHINE_ENTRIES: readonly CliRegistryEntry[] = [
  row('machine', 'list', 'listMachines', 'The Remote machines the app attaches to over SSH'),
  row('machine', 'add', 'addMachine', 'Attach the app to another computer that runs an Orchestra host: a short name and its ssh destination (user@host); --home when its Orchestra home is not ~/.orchestra', { args: [arg('name', 'string'), arg('ssh', 'string'), flag('home')], writes: true }),
  row('machine', 'remove', 'removeMachine', 'Stop attaching to a Remote machine (nothing is changed on it)', { args: [arg('name', 'string')], writes: true }),
  row('machine', 'family', 'listMachineFamily', 'The workspaces of Remote machines filed under a workspace here'),
  row('machine', 'nest', 'setMachineParent', "File a workspace of a Remote machine under --parent (a workspace here), or take it out (no --parent). Display and end notices only: it gives no authority. 'workspace attach' and 'detach' do the same by id or branch", { args: [arg('machine', 'string'), arg('childId', 'string'), { name: 'parent', type: 'workspace', required: false, positional: false, default: null }, flag('branch')], writes: true }),
  row('machine', 'update', 'updateMachine', "Put a Remote machine on this computer's version (or --to x.y.z), over ssh: downloads the release there and restarts its host — agents and loops keep running; the previous version comes back if the new one does not answer. Takes a few minutes", { args: [arg('name', 'string'), flag('to')], writes: true }),
];

export const REVIEW_ENTRIES: readonly CliRegistryEntry[] = [
  row('review', 'stats', 'getDiffStats', "Additions / deletions / files of the workspace's diff against its base", { target: true }),
  row('review', 'sizes', 'getWorktreeSizes', 'On-disk size of every workspace worktree'),
  row('review', 'checks', 'findChecks', "The branch's latest CI run state", { target: true }),
  row('review', 'fix-checks', 'fixChecks', "Hand the branch's failing CI run to the workspace's agent to fix", { writes: true, target: true }),
  row('review', 'branches', 'listBranches', "Local branches of the workspace's repository", { target: true }),
  row('review', 'switch-branch', 'switchBranch', "Switch the workspace's worktree to another branch", { args: [arg('branch', 'string')], writes: true, target: true }),
];

export const TICKET_ENTRIES: readonly CliRegistryEntry[] = [
  row('ticket', 'list', 'listTickets', 'The pinned Linear tickets (the sidebar Tickets section)'),
  row('ticket', 'refresh', 'refreshTickets', 'Re-fetch every pinned ticket from Linear and return the list', { writes: true }),
  row('ticket', 'remove', 'removeTicket', 'Un-pin a ticket by identifier; never touches the issue in Linear', { args: [arg('identifier', 'string')], writes: true }),
  row('ticket', 'spawn', 'spawnFromTicket', 'Create a workspace + agent for a pinned ticket in the repository, as the Tickets button does', { args: [arg('identifier', 'string'), REPO], writes: true }),
];

/** Frozen v1 (#900): the registry rows of the `repo`, `review` and `ticket` nouns. */
export const TOOLS_REGISTRY_ENTRIES: readonly CliRegistryEntry[] = [...REPO_ENTRIES, ...REVIEW_ENTRIES, ...TICKET_ENTRIES];
