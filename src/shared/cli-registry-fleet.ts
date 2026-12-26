// #901 (spec #890, ADR 0016) — the fleet and system nouns of the generated CLI grammar: run, gate, bus, resources, sandbox, app, log.
// One entry per host method; cli-registry.ts spreads this list. A write (`writes: true`) is journaled by the /call route.
import type { CliArg, CliRegistryEntry } from './cli-registry.ts';

const pos = (name: string, type: CliArg['type'] = 'string', required = true): CliArg => ({ name, type, required, positional: true });
const flag = (name: string, type: CliArg['type'] = 'string', def?: CliArg['default']): CliArg => ({ name, type, required: false, positional: false, ...(def !== undefined ? { default: def } : {}) });
const TARGET: CliArg = { name: 'target', type: 'workspace', required: true, positional: true };

const mk = (writes: boolean, target: boolean) => (noun: string, verb: string, method: string, help: string, args: CliArg[] = []): CliRegistryEntry => ({
  noun, verb, method, args: target ? [TARGET, ...args] : args, writes, secret: false, targetRequired: target, help,
});
const read = mk(false, false);
const write = mk(true, false);
const writeOn = mk(true, true);
const readOn = mk(false, true);

export const FLEET_REGISTRY_ENTRIES: CliRegistryEntry[] = [
  // run — the fleet Pause (the window's Pause / Reprise buttons, run as the human)
  writeOn('run', 'pause', 'pausePause', 'Pause the run of a coordinator workspace: soft (douce) or hard (dure)', [pos('mode')]),
  writeOn('run', 'resume', 'pauseResume', 'Start the structured Reprise of a paused run'),
  writeOn('run', 'release', 'pauseRelease', 'Release members during a Reprise: workspace ids, or `all` (the run of <target>)', [pos('members', 'string[]'), flag('carrierRunId', 'string', null)]),
  read('run', 'overview', 'pauseOverview', 'The pause state of the whole fleet: carriers, rosters, Bilan, per-workspace badges'),
  // gate — the human decision gates (the window's Asks)
  read('gate', 'list', 'busHumanGates', 'Every open human-directed gate, oldest first'),
  write('gate', 'resolve', 'resolveHumanGate', "Record the human's ruling on an open gate and re-wake its asker", [pos('gateId', 'number'), pos('resolution')]),
  // bus — the fleet bus
  read('bus', 'snapshot', 'busSnapshot', 'The bus pane projection for one run (the whole bus when no run is given)', [pos('runId', 'string', false)]),
  read('bus', 'runs', 'busListRuns', 'The mission -> wave tree, each run with its frozen switches'),
  read('bus', 'switches', 'busSwitches', 'The live bus switch values'),
  read('bus', 'cap', 'busCapSummary', 'The memory-cap activation: live default, open runs that froze it ON, host support'),
  read('bus', 'divergence', 'getBusDivergence', 'Where the bus and the store disagree'),
  // resources
  read('resources', 'sample', 'sampleResources', 'One live sample of CPU / memory / disk and the process trees'),
  read('resources', 'memory', 'memoryBanner', 'The memory banner state (memory guard)'),
  read('resources', 'watchers', 'watchersStatus', 'Every armed directory watcher and its health'),
  // sandbox
  writeOn('sandbox', 'import', 'importToSandbox', 'Import a workspace into a sandbox endpoint', [pos('endpoint')]),
  writeOn('sandbox', 'eject', 'ejectFromSandbox', 'Eject a workspace from its sandbox'),
  writeOn('sandbox', 'backup', 'backupSandbox', 'Back up a sandbox workspace; prints the backup path'),
  readOn('sandbox', 'control', 'sandboxControlState', 'Which machine holds control of a sandbox workspace'),
  writeOn('sandbox', 'take-control', 'takeSandboxControl', 'Take control of a sandbox workspace for this machine'),
  // app
  read('app', 'update', 'appUpdateState', 'The « new version installed » state, and the versions the daemon and the open window run'),
  write('app', 'relaunch', 'relaunchInstalled', 'Relaunch into the installed version: the daemon and the open window'),
  read('app', 'claude-update', 'claudeCodeUpdateState', 'The « Claude Code update available » state'),
  write('app', 'claude-update-run', 'runClaudeCodeUpdate', 'Run `claude update` (resolves when it ended)'),
  write('app', 'claude-update-ack', 'ackClaudeCodeUpdate', 'Dismiss the Claude Code update notice'),
  read('app', 'env', 'getEnvStatus', 'The environment status (tools the app needs)'),
  read('app', 'usage', 'getUsage', "The signed-in account's rolling 5h / 7d usage windows"),
  // log
  read('log', 'path', 'logPath', 'Absolute path of the diagnostic log file'),
  read('log', 'level', 'logLevel', 'The active minimum log level'),
];
