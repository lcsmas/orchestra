// #896 (CLI 2/10, parent #890, ADR 0016) — the `agent` noun: another agent's session driven the way the window's Agent view drives it.
// One entry per host method; a targetRequired entry's args[0] is the target (`workspace`, filled by the /call route), the rest follow in handler order.
// permission-reply / answer (agentSdkPermissionReply / agentSdkAnswerableReply) are #897's (`answerForHuman`).
import type { CliArg, CliRegistryEntry } from './cli-registry.ts';

const a = (name: string, type: CliArg['type'], positional = true, required = true): CliArg => ({ name, type, required, positional });
const T = (): CliArg => ({ name: 'target', type: 'workspace', required: true, positional: true });
const entry = (verb: string, method: string, help: string, args: CliArg[] = [], o: { writes?: boolean; targetRequired?: boolean } = {}): CliRegistryEntry => ({
  noun: 'agent', verb, method, args: (o.targetRequired ?? true) ? [T(), ...args] : args, writes: o.writes ?? true, secret: false, targetRequired: o.targetRequired ?? true, help,
});
const read = { writes: false } as const;

export const AGENT_REGISTRY_ENTRIES: readonly CliRegistryEntry[] = [
  // the conversation
  entry('send', 'agentSdkSend', 'send a prompt to the agent, exactly as the window composer does (starts a turn, or queues behind the running one)', [a('text', 'string')]),
  entry('send-now', 'agentSdkSendNow', 'Ctrl/Cmd+Enter: the message is read at once (running work moves to the background), with the waiting messages; empty = the waiting ones alone. A human\'s shell only: refused to an agent', [a('text', 'string', true, false)]),
  entry('interrupt', 'agentSdkInterrupt', 'stop the agent\'s running turn (Escape): waiting messages are kept and read next'),
  entry('history', 'agentSdkHistory', 'the agent\'s conversation as events (what the window replays)', [], read),
  entry('rewind-preview', 'agentSdkRewindPreview', 'preview a rewind to before a message: files touched, +/- lines, caveats — changes nothing', [a('rewindId', 'string')], read),
  entry('rewind', 'agentSdkRewind', 'rewind the conversation to before a message (restores the files that turn touched); prevRewindId = the message before it, omitted for the first turn', [a('rewindId', 'string'), a('prevRewindId', 'string', false, false)]),
  entry('clear', 'agentSdkClear', 'clear the conversation (the composer\'s /clear)'),
  entry('fork', 'agentSdkFork', 'fork the conversation up to a message into a NEW workspace; this one keeps running', [a('upToMessageId', 'string'), a('title', 'string', false, false)]),
  entry('compact', 'agentSdkCompact', 'compact the agent\'s context (the composer\'s /compact [focus]); queued behind a running turn', [a('instructions', 'string', true, false)]),
  entry('run-bash', 'agentSdkRunBash', 'run a composer `!command` in the agent\'s worktree (output is context for its next turn)', [a('command', 'string')]),
  entry('status', 'agentSdkStatus', 'render /status in the agent\'s transcript (account, auth, model, session ids)'),
  // the prompt queue — the tray of prompts parked behind the running turn
  entry('queue-list', 'agentSdkQueueList', 'the prompts parked behind the running turn, in delivery order (what the queue tray shows)', [], read),
  entry('queue-remove', 'agentSdkQueueRemove', 'cancel a parked prompt (false = it already drained)', [a('id', 'string')]),
  entry('queue-edit', 'agentSdkQueueEdit', 'rewrite a parked prompt\'s text', [a('id', 'string'), a('text', 'string')]),
  entry('queue-move', 'agentSdkQueueMove', 'move a parked prompt one slot earlier (-1) or later (1)', [a('id', 'string'), a('dir', 'number')]),
  entry('queue-coalesce', 'agentSdkQueueCoalesce', 'merge (true) / unmerge (false) a parked prompt with the next one into a single turn', [a('id', 'string'), a('on', 'boolean')]),
  // the account-limit queue (prompts held while the account is usage-limited)
  entry('queue-add', 'queuePrompt', 'hold a prompt in the account\'s usage-limit queue (delivered when the limit lifts)', [a('text', 'string')]),
  entry('queue-drop', 'removeQueuedPrompt', 'remove a prompt from the usage-limit queue', [a('promptId', 'string')]),
  entry('queue-flush', 'flushQueuedPrompts', 'deliver the usage-limit queue now ("Send now")'),
  // session settings — they apply to the session's next turn
  entry('model', 'agentSdkSetModel', 'switch the session\'s model (omit = the session default)', [a('model', 'string', true, false)]),
  entry('default-model', 'agentSdkDefaultModel', 'the model a fresh session of this agent would start on', [], read),
  entry('effort', 'agentSdkSetEffort', 'set the reasoning effort (low | medium | high | xhigh | max)', [a('effort', 'string')]),
  entry('fast-mode', 'agentSdkSetFastMode', 'turn fast mode on / off (true | false): faster answers at a higher price, on the models that have it', [a('on', 'boolean')]),
  entry('permission-mode', 'agentSdkSetPermissionMode', 'set the permission mode (default | acceptEdits | plan | bypassPermissions)', [a('mode', 'string')]),
  entry('remote-control', 'agentSdkSetRemoteControl', 'enable / disable Remote Control for the session (on/off as true/false)', [a('enabled', 'boolean')]),
  // MCP
  entry('mcp-status', 'agentSdkMcpStatus', 'the session\'s MCP servers and their status', [], read),
  entry('mcp-toggle', 'agentSdkMcpToggle', 'enable / disable one MCP server on the live session', [a('serverName', 'string'), a('enabled', 'boolean')]),
  entry('mcp-reconnect', 'agentSdkMcpReconnect', 'reconnect one MCP server', [a('serverName', 'string')]),
  entry('mcp-refresh', 'agentSdkMcpRefresh', 'restart the CLI process to re-enumerate MCP servers (conversation kept; refused mid-turn)'),
  entry('mcp-auth', 'agentSdkMcpAuth', 'run the OAuth flow for a needs-auth MCP server (opens the browser on the attached client; long-running)', [a('serverName', 'string')]),
  // background tasks
  entry('tasks-list', 'agentSdkTaskList', 'the session\'s live background tasks', [], read),
  entry('tasks-stop', 'agentSdkStopTask', 'stop a background task', [a('taskId', 'string')]),
  entry('tasks-background', 'agentSdkBackgroundTasks', 'move in-flight foreground work into the background (Ctrl+B); optional tool-use id', [a('toolUseId', 'string', true, false)]),
  entry('tasks-open-transcript', 'agentSdkOpenTaskTranscript', 'open a finished task\'s transcript file on the attached client', [a('filePath', 'string')], { targetRequired: false }),
];
