// #1045 (spec #1044) — the CLI dispatch is where a command is counted, ONCE: neither `/call` nor the host handler it runs counts it.
// `runCli` starts one counter per process and finishes it with the exit status; a verb that waits by design is recorded with no duration.
import { performance } from 'node:perf_hooks';
import { WAIT_TIMEOUT_EXIT_CODE } from '../shared/cli-exit-codes.ts';
import { journalHome } from '../shared/call-journal-file.ts';
import { registryEntryForMethod } from '../shared/cli-registry.ts';
import { findSettingsKey } from '../shared/cli-settings-keys.ts';
import { partOf, type PartRef } from '../shared/feature-catalogue.ts';
import { WATCH_SUBSCRIPTIONS } from '../shared/watch-subscriptions.ts';
import type { UseOutcome, UseSource } from '../shared/feature-report.ts';
import { recordUse } from '../main/feature-store.ts';
import { wantsCommandHelp } from './help.ts';

/** Set by the generated hook scripts that run `orchestra` (their commands are not an emploi). */
export const HOOK_ENV = 'ORCHESTRA_FROM_HOOK';
/** Set by the host on a no-agent command: the workspace whose own commands (and the verbs they run) are the host's. */
export const FANOUT_LOOP_ENV = 'ORCHESTRA_BOUCLE_WS';

const WAITS_BY_DESIGN: ReadonlySet<string> = new Set(['agent wait', 'fanout run', 'fanout run-deferred', 'fanout plan', 'fanout contract-plan', 'fanout deliver', 'account login']);
const waits = (name: string): boolean => name.startsWith('watch ') || WAITS_BY_DESIGN.has(name);
/** Every browser command is the one part `browser *`: only its command word (after `--json`) tells that it waits. */
const browserWaits = (argv: readonly string[]): boolean => argv[0] === 'browser' && argv.slice(1).find((a) => a !== '--json') === 'wait';

export function useSource(env: NodeJS.ProcessEnv): UseSource | null {
  if (env[HOOK_ENV]) return null;
  const ws = (env.ORCHESTRA_WS_ID || env.ORCHESTRA_WS_ID_IDENTITY || '').trim();
  if (!ws) return 'human';
  return env[FANOUT_LOOP_ENV] === ws ? 'host' : 'agent';
}

/** The registry verb of the host method a settings key reads / writes; only catalogue words come back, never the typed key. */
function settingsVerb(verb: 'get' | 'set' | 'clear', typed: string | undefined): string | null {
  const k = typed === undefined ? undefined : findSettingsKey(typed);
  const method = !k ? null : verb === 'get' ? k.getMethod : verb === 'set' ? k.setMethod : !k.secret ? null : k.form === 'kind' ? k.setMethod : 'clearLinearKey';
  const entry = method ? registryEntryForMethod(method) : undefined;
  return entry ? `${entry.noun} ${entry.verb}` : null;
}

/** `watch` takes any number of words (CLI or host names) and `--ws` anywhere: ONE emploi, for the first word that names a feature. */
function watchCommand(args: readonly string[]): string | null {
  const names = args
    .filter((a, i) => !a.startsWith('-') && args[i - 1] !== '--ws')
    .map((w) => `watch ${WATCH_SUBSCRIPTIONS.find((s) => s.name === w || s.subscription === w)?.name ?? w}`);
  return names.find((n) => partOf('cli', n)?.kind === 'act') ?? names[0] ?? null;
}

/** `<noun> <verb>` as the catalogue spells it, or null for a help request / a call that names no verb. */
export function commandName(argv: readonly string[]): string | null {
  const [noun, second, ...rest] = argv;
  if (!noun || noun.startsWith('-') || noun === 'help') return null;
  const end = argv.indexOf('--');
  if (argv.slice(1, end < 0 ? argv.length : end).some((a) => a === '--help' || a === '-h') || wantsCommandHelp(argv.slice(1), noun)) return null;
  if (noun === 'watch') return watchCommand(argv.slice(1));
  // `account` / `repo` alone list.
  const verb = second === undefined || second.startsWith('-') ? (noun === 'account' || noun === 'repo' ? 'list' : null) : second;
  if (verb === null || verb === 'help') return null;
  if (noun === 'browser') return 'browser *';
  if (noun === 'settings' && (verb === 'get' || verb === 'set' || verb === 'clear')) return settingsVerb(verb, rest.find((a) => a !== '--json')) ?? `${noun} ${verb}`;
  if (noun === 'fanout' && verb === 'run' && rest.some((a) => /^--(not-before|after-closed)(=|$)/.test(a))) return 'fanout run-deferred';
  return `${noun} ${verb}`;
}

/** What the failing command last heard: a host / handler that broke (`failed`) or one that said no (`refused`). */
let heard: 'refused' | 'failed' | undefined;
export function noteCliOutcome(outcome: 'refused' | 'failed'): void {
  heard = outcome;
}

/** `thrown` = how the command ended: it returned, `fail()` refused it, it exited with a status, or an unexpected error. */
export function outcomeOf(name: string, code: number, thrown: 'none' | 'fail' | 'exit' | 'crash'): UseOutcome {
  if (code === 0) return 'ok';
  if (thrown === 'crash') return 'failed';
  if (code === WAIT_TIMEOUT_EXIT_CODE && name === 'agent wait') return 'ok'; // `--timeout` expired is the wait's answer
  if (code === 2) return name === 'workspace verify-landed' ? 'ok' : 'refused'; // NOT LANDED is an answer
  if (code === 3 && name.startsWith('fanout run')) return 'ok'; // the Boucle ran; tickets parked
  if (code === 4) return 'refused'; // paused
  return heard ?? (thrown === 'fail' ? 'refused' : 'failed');
}

export interface UseCounter {
  finish(code: number, thrown: 'none' | 'fail' | 'exit' | 'crash'): void;
}

const NOT_COUNTED: UseCounter = { finish: () => {} };

export function startUse(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): UseCounter {
  heard = undefined;
  const name = commandName(argv);
  const source = useSource(env);
  const ref: PartRef | undefined = name === null ? undefined : partOf('cli', name);
  if (name === null || source === null || ref?.kind !== 'act') return NOT_COUNTED;
  const startedAt = performance.now();
  const timed = !waits(name) && !browserWaits(argv);
  let done = false;
  const record = (outcome: UseOutcome): void => {
    if (done) return;
    done = true;
    recordUse(journalHome(env), { feature: ref.feature, part: ref.part, source, outcome, ...(timed ? { durationMs: performance.now() - startedAt } : {}) });
  };
  if (!timed) {
    // A wait ended by the caller is still one emploi. `watch` handles Ctrl-C itself and returns.
    for (const signal of name.startsWith('watch ') ? (['SIGTERM'] as const) : (['SIGINT', 'SIGTERM'] as const)) {
      process.once(signal, () => {
        record('ok');
        process.kill(process.pid, signal);
      });
    }
  }
  return { finish: (code, thrown) => record(outcomeOf(name, code, thrown)) };
}
