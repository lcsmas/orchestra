// #904 (CLI 1/10, spec #890, ADR 0016) — the ONE registry the `orchestra <noun> <verb> [target] [--flags]` grammar is generated from.
// One entry per host method / push subscription (`HOST_API_METHODS` / `HOST_PUSH_SUBSCRIPTIONS`, host-api-split.ts) and per window action
// (`FRONTEND_ONLY_COMMANDS`, #1187: served by the attached app); help, parsing and the host's `/call` route (src/main/call-route-host.ts) all read it.
// cli-registry.test.ts: every host member and every window action is registered (no pending list, #903), and no entry names a plumbing member.
import { MACHINE_ENTRIES, TOOLS_REGISTRY_ENTRIES } from './cli-registry-tools.ts'; // #900

import { AGENT_REGISTRY_ENTRIES } from './cli-registry-agent.ts';
import { CLOSURE_REGISTRY_ENTRIES } from './cli-registry-closure.ts';
import { FLEET_REGISTRY_ENTRIES } from './cli-registry-fleet.ts';
import { SETTINGS_ACCOUNT_REGISTRY_ENTRIES } from './cli-registry-settings.ts';
import { WATCH_REGISTRY_ENTRIES } from './cli-registry-agent-wait.ts';
import { WINDOW_REGISTRY_ENTRIES } from './cli-registry-window.ts';
import { AGENT_ANSWER_ENTRIES } from './cli-registry-agent-answer.ts';

/** `json` (#899) = any JSON value the handler takes as-is (a settings patch, an account list); the CLI parses it, the route does not check its shape. `workspace` / `workspace[]` are resolved by the HOST (id, branch name or handle), never by the CLI. */
export type CliArgType = 'string' | 'number' | 'boolean' | 'string[]' | 'json' | 'workspace' | 'workspace[]';

export interface CliArg {
  /** Flag name (`--name`) for a non-positional arg; the placeholder in help for a positional one. */
  name: string;
  type: CliArgType;
  required: boolean;
  positional: boolean;
  /** Value sent when an optional arg is absent (e.g. `unread` → true). */
  default?: boolean | number | string | null;
}

export interface CliRegistryEntry {
  noun: string;
  verb: string;
  /** A `HOST_API_METHODS` member, an `on*` member of `HOST_PUSH_SUBSCRIPTIONS`, or a `FRONTEND_ONLY_COMMANDS` member (the app serves it). */
  method: string;
  /** In HANDLER order. When `targetRequired`, args[0] is the target (positional, type `workspace`): the route fills it from the request's `target`. */
  args: readonly CliArg[];
  /** A write is journaled (`orchestra log calls`); a read leaves nothing. */
  writes: boolean;
  /** An argument is a secret: stdin only, never argv, never echoed (later tickets; false for every `workspace` verb). */
  secret: boolean;
  /** Acts on a session / workspace: refused without a target (never "myself by accident"). */
  targetRequired: boolean;
  help: string;
}

/** One line per noun for `orchestra --help`; a noun is listed once it has an entry. */
export const NOUN_HELP: Readonly<Record<string, string>> = {
  workspace: 'Create, archive, rename, re-parent, reorder workspaces; manage their inbox',
  agent: 'Drive an agent session: send, interrupt, rewind, history, queue, model',
  bus: 'The fleet bus: snapshot, runs, switches',
  watch: 'Stream host pushes as NDJSON: orchestra watch <word…> [--ws X]; agent wait is `agent wait`',
  run: 'A run: pause, resume, release',
  wait: 'What waits for you (« T\'attend »): list, settle, say one was missed',
  gate: 'Human decision gates',
  repo: 'Repos: add, remove, sync, branches, setup scripts',
  account: 'Accounts: list, set, migrate, usage',
  settings: 'Every setting: list, get, set',
  ticket: 'Pinned Linear tickets',
  review: 'Diffs, review patches, CI checks',
  sandbox: 'Sandbox import, eject, backup, control',
  browser: 'The embedded browser',
  slack: 'The Slack bot',
  fanout: 'The fanout loop',
  resources: 'CPU, memory, disk, watchers',
  hostd: 'The daemon host',
  machine: 'Other computers the app attaches to over SSH: list, add, remove, update, their workspaces filed here',
  app: 'The app: update state, relaunch, Claude Code update, environment, usage, open a URL',
  log: 'The host log and the call journal',
  profile: 'Browser profiles: list, create, rename, delete, attach',
  'chrome-sync': 'The synchro Chrome: state, on or off, excluded sites',
  panel: "A workspace's browser panel: open, close, navigate, tabs, design mode",
  bloc: "A Bloc HTML's pending link: read it, answer it",
};

const T = (): CliArg => ({ name: 'target', type: 'workspace', required: true, positional: true });

const e = (
  noun: string,
  verb: string,
  method: string,
  help: string,
  o: { args?: readonly CliArg[]; writes: boolean; target?: boolean },
): CliRegistryEntry => ({
  noun,
  verb,
  method,
  args: [...(o.target ? [T()] : []), ...(o.args ?? [])],
  writes: o.writes,
  secret: false,
  targetRequired: o.target === true,
  help,
});

export const CLI_REGISTRY: readonly CliRegistryEntry[] = [
  ...FLEET_REGISTRY_ENTRIES, // #901 — run, gate, bus, resources, sandbox, app, log
  ...SETTINGS_ACCOUNT_REGISTRY_ENTRIES, // #899: nouns `settings` + `account`
  e('workspace', 'list', 'listWorkspaces', 'List every workspace (id, name, branch, status)', { writes: false }),
  e('workspace', 'create-scratch', 'createScratchWorkspace', 'Create a scratch workspace (no repo, no branch); --delegates: its agent hands its work to agents it spawns', { args: [{ name: 'delegates', type: 'boolean', required: false, positional: false }], writes: true }),
  e('workspace', 'cleanup-report', 'workspaceCleanupReport', 'Dry run of the automatic delete: what would be deleted, what is kept and why (changes nothing)', { writes: false }),
  e('workspace', 'archive', 'archiveWorkspace', 'Archive a workspace and its subtree (kept, hidden, session stopped)', { writes: true, target: true }),
  e('workspace', 'unarchive', 'unarchiveWorkspace', 'Restore an archived workspace and its subtree', { writes: true, target: true }),
  e('workspace', 'release', 'releaseWorkspace', "Give a finished worker its Congé: the host archives it once it is between turns (a later dispatch brings it back)", { writes: true, target: true }), // #350
  e('workspace', 'rename', 'renameBranch', 'Rename a workspace (its git branch)', {
    writes: true,
    target: true,
    args: [{ name: 'name', type: 'string', required: true, positional: true }],
  }),
  e('workspace', 'name', 'setSpaceName', "Set the name the human reads (the git branch stays); only when the human asks", {
    writes: true,
    target: true,
    args: [
      { name: 'name', type: 'string', required: true, positional: true },
      { name: 'ticket', type: 'string', required: false, positional: false, default: null },
    ],
  }),
  e('workspace', 'reorder', 'reorderWorkspaces', 'Set the sidebar order: the listed workspaces, first to last', {
    writes: true,
    args: [{ name: 'workspaces', type: 'workspace[]', required: true, positional: true }],
  }),
  e('workspace', 'reparent', 'setWorkspaceParent', 'Move a workspace under --parent (omit --parent: make it top-level)', {
    writes: true,
    target: true,
    args: [{ name: 'parent', type: 'workspace', required: false, positional: false, default: null }],
  }),
  e('workspace', 'exclude-judging', 'setJudgingExcluded', 'Keep a workspace\'s messages from the « T\'attend » judge (--excluded=false lets them through)', {
    writes: true,
    target: true,
    args: [{ name: 'excluded', type: 'boolean', required: false, positional: false, default: true }],
  }),
  e('wait', 'list', 'listHumanWaits', 'What waits for you (« T\'attend »), oldest first', { writes: false }),
  e('wait', 'settle', 'settleHumanWait', 'End a wait: « rien à faire » (--how dismissed) or answered', {
    writes: true,
    args: [
      { name: 'id', type: 'string', required: true, positional: true },
      { name: 'how', type: 'string', required: false, positional: false, default: 'dismissed' },
    ],
  }),
  e('wait', 'missed', 'markMissedWait', '« Il m\'attendait »: list a workspace the judge missed, and count one miss for its last turn', { writes: true, target: true }),
  e('workspace', 'seen', 'markSeen', 'Mark a workspace seen (clears its unread bell)', { writes: true, target: true }),
  e('workspace', 'unread', 'setUnread', 'Mark a workspace unread (--unread=false clears it)', {
    writes: true,
    target: true,
    args: [{ name: 'unread', type: 'boolean', required: false, positional: false, default: true }],
  }),
  e('workspace', 'inbox', 'listInbox', 'List the messages held in a workspace inbox', { writes: false, target: true }),
  e('workspace', 'inbox-release', 'releaseInboxMessage', 'Release one held inbox message (addressed by its exact text)', {
    writes: true,
    target: true,
    args: [{ name: 'text', type: 'string', required: true, positional: true }],
  }),
  e('workspace', 'inbox-refuse', 'refuseInboxMessage', 'Refuse one held inbox message (addressed by its exact text)', {
    writes: true,
    target: true,
    args: [{ name: 'text', type: 'string', required: true, positional: true }],
  }),
  e('workspace', 'inbox-release-all', 'releaseAllInboxMessages', 'Release every message held in a workspace inbox', { writes: true, target: true }),
  ...AGENT_REGISTRY_ENTRIES, // #896: the `agent` noun
  ...WATCH_REGISTRY_ENTRIES, // #898: one `watch <word>` per host push subscription (run by `/watch`, not `/call`)
  ...AGENT_ANSWER_ENTRIES, // #897: answering for the human
  ...TOOLS_REGISTRY_ENTRIES, // #900: repo / review / ticket
  ...MACHINE_ENTRIES, // ADR 0021: the Remote machines
  ...CLOSURE_REGISTRY_ENTRIES, // #903: the last host members no other ticket claimed
  ...WINDOW_REGISTRY_ENTRIES, // #1187: the window's own actions
];

const byMethod = new Map(CLI_REGISTRY.map((x) => [x.method, x]));
export const registryEntryForMethod = (method: string): CliRegistryEntry | undefined => byMethod.get(method);
export const registryEntry = (noun: string, verb: string): CliRegistryEntry | undefined => CLI_REGISTRY.find((x) => x.noun === noun && x.verb === verb);
export const registryNouns = (): string[] => [...new Set(CLI_REGISTRY.map((x) => x.noun))];
