// The published shebang (#!/usr/bin/env node) is injected by the build via the
// rollup output banner in vite.cli.config.ts, not kept in source — esbuild's
// transpile step errors on an in-source shebang once the banner is also added.
import http from 'node:http';
import fs from 'node:fs';
import { checkSpaceName } from '../shared/space-name.ts';
import { resolveHandoffSummary } from './handoff.ts';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  parseReloadSkillsArgs,
  summarizeReload,
  reloadExitCode,
  type ReloadResult,
} from '../shared/reload-skills.ts';
import { formatCleanupReport, type DockerCleanupReport } from '../shared/docker-cleanup.ts';
import type { DivergenceCounters } from '../shared/bus-mirror.ts';
import {
  resolveBusIdentity,
  NO_RUN_MESSAGE,
  resolveBusHandle,
  resolveRunId,
  describeBusOpenFailure,
  verbSend,
  verbCheck,
  verbAck,
  verbAsk,
  verbToken,
  retrieveToken,
  verbGate,
  verbRunHold,
  verbRunPause,
  verbRunConfirmPause,
  verbRunRelease,
  verbRunConfirmResume,
  type RunPauseDeps,
  unknownRunRefusalMessage,
  unknownRunReadRefusalMessage,
  type BusVerbCtx,
} from './bus-verbs.ts';
import { ROUTE_NOUNS, VERB_ROUTES, renamedVerbMessage } from '../shared/cli-verb-routes.ts';
import { keyOf, parseAccountsArgs, printRefusal, printReply } from './accounts-cmd.ts';
import { runDeliver } from './fanout-deliver.ts';
import { runGate } from './fanout-gate.ts';
import { runOpenRoute } from './fanout-open.ts';
import { gatherRunStatus, renderRunStatus } from './run-status.ts';
import { parseAutoHeld } from '../shared/pause-auto.ts';
import { pauseLineCoversResume, renderResumeStatus, type ResumeStatusView } from '../shared/pause-resume-view.ts';
import { formatAsleepWavesLines, type AsleepWaveView } from '../shared/asleep-wave.ts';
import { composeBusVerbSlice } from './bus-verb-slice.ts';
import {
  BUS_MECHANISMS,
  mechanismFromWire,
  parseSwitches,
  mechanismToWire,
  switchStateWord,
} from '../shared/bus-switches.ts';
import { resolveHandle, type HandleCandidate } from './resolve-handle.ts';
import { runAgentWait, runWatch } from './watch-cmd.ts';
import { memberRunOf, runIdOf, type RunNode as WaveNode } from '../shared/run-position.ts';
import { renderPauseStatusLine, type PauseStatusView } from '../shared/soft-pause.ts';
import { formatMemoryGuardLine, type MemoryGuardSnapshot, type MemoryPausedRunView } from '../shared/memory-guard.ts';
import { formatMemoryCapLine, type MemoryCapStatusView } from '../shared/memory-scope.ts';
import { formatContainersLine, type ContainerAccountingView } from '../shared/container-accounting.ts';
import { formatLeftoversLine, formatRoomLine, type MemberMemoryReport } from '../shared/member-memory.ts';
import { formatBrowserTabsLine, type BrowserTabMemoryView } from '../shared/browser-tab-memory.ts';
import { peersExColumn } from '../shared/former-branch.ts';
import { formatWatchersLines, type WatchersStatus } from '../shared/watcher-status.ts';
import { formatClientsLine, type ParkedRequestView } from '../shared/host-clients-status.ts';
import { formatSidecarsLines, type HostSidecarsView } from '../shared/host-sidecars.ts';
import { getSocketPath } from './host-socket.ts';
import { appStoreFile } from './store-file.ts';
import { ensureHostd } from './ensure-hostd.ts';
import { runHostdCmd } from './hostd-cmd.ts';
import { runGrammarCommand } from './grammar-cmd.ts';
import { registryNounSet, routeInvocation, type DispatchTables, type Route } from '../shared/cli-dispatch.ts';
import { CLI_REGISTRY } from '../shared/cli-registry.ts';
import { journalHome } from '../shared/call-journal-file.ts';
import { formatDownLines, type DownItem } from '../shared/host-down.ts';
import { formatHeldStartsLine, formatRestartHeldReply, type HeldStartView } from '../shared/admission.ts';
import { formatDockerHoldsLine, type DockerHoldView } from '../shared/docker-hold.ts';
import type { BusDb } from '../main/bus.ts';
import type { RunPauseInfo } from '../main/bus-pause.ts';
import {
  COMMANDS,
  commandHelp,
  isHelpFlag,
  nounPage,
  ownTextNames,
  overview,
  roleFollowsPositionMessage,
  unknownCommandMessage,
  wantsCommandHelp,
} from './help.ts';
import {
  identityEnv,
  resolveHostIdentity,
  SESSION_KEY_ENV,
  SessionSupersededError,
  HostCannotVouchError,
  supersededRefusalMessage,
  type IdentityResolution,
} from '../shared/session-identity.ts';
import { noDisplayRefusal, runCommandRefusal } from '../shared/noagent.ts';
import { fenceRunForHold } from '../shared/bus-fencing.ts';
import { resolveBody, splitAtSeparator } from './body-args.ts';
import { checkSpawnName } from '../shared/naming-policy.ts';
import { parseSlackReadArgs } from '../shared/slack-thread-prompt.ts';
import { parseSlackChannelLink, slackChannelLinkOf } from '../shared/slack-listening-channel.ts';
import { unresolvedMentionWarning } from '../shared/slack-outbound-mentions.ts';
import { browserChildEnv, mapBrowserFailure, prepareBrowserCommand, redactEndpoint } from '../shared/browser-cli.ts';
import { SIGNIN_EXIT, type SignInOutcome } from '../shared/signin.ts';
import {
  annotateTabListJson,
  annotateTabListText,
  decideCloseThroughCli,
  parseAbTabList,
  annotateSwitchOutput,
  parseTabInvocation,
  resolveSwitchTarget,
  tabCloseRefusal,
  type AgentTabView,
} from '../shared/browser-agent-tabs.ts';
import { spawn as spawnChild } from 'node:child_process';
import { defaultRunner as fanoutRunner, homeOf as fanoutHomeOf, runFanout, switchVerbRun, type FanoutDeps } from './fanout-state.ts';
import { callerRefusal, CALLER_REFUSALS as CALLER_REFUSAL_NAMES, pausedVerbResult, ticketArgOf, resolveCaller as resolveFanoutCaller, type CallerVerb } from '../shared/fanout-caller.ts';
import { readState as readFanoutState, resolveFanoutRun, seatRecordsOn as fanoutSeatRecordsOn, stateFile as fanoutStateFile } from '../shared/fanout-state.ts';
import { pauseGateDecision } from '../shared/bus-pause.ts';
import { runStart } from './fanout-start.ts';
import { runPlan } from './fanout-plan.ts';
import { runContractPlan } from './fanout-contract-plan.ts';
import { runFanoutRun } from './fanout-run.ts';
import { mailSeqReader, mailSinceReader } from './fanout-mail-seq.ts';
import { runAudit } from './fanout-audit.ts';
import { runAcceptance } from './fanout-acceptance.ts';
import { runReview } from './fanout-review.ts';
import { runCloseout } from './fanout-closeout.ts';
import { runCheck } from './fanout-check.ts';
import { fanoutCompletionRefusal, runRecord, stateSetNeedsHost } from './fanout-record.ts';
import { runChoice } from './fanout-choice.ts';
import { runMemberVerb, runSubagentModelRefusedVerb, type MemberPing } from './fanout-member.ts';
import { workerReleaseReminder } from '../shared/worker-release-auto.ts';
import type { Workspace } from '../shared/types.ts';
import { fanoutCoordinatorOf, inboxAdmits, isLoopRun, journalMemberRefusal, memberSendRefusal, type FanoutNode } from '../shared/fanout-member.ts';
import { runOpenPoint } from './fanout-open-point.ts';
import { runNounCommand } from './settings-cmd.ts';
import { noteCliOutcome, startUse } from './feature-count.ts';
import { launcherOfSpawn, machineRefusal, namesAMachine, runOnMachine, spawned, splitMachine } from './remote-machine.ts';
import { runFeatureCommand } from './feature-cmd.ts';

// Standalone Node.js CLI client for the Orchestra Electron app. It speaks plain
// HTTP POST over the app's Unix socket using Node's `http.request` with the
// `{ socketPath }` option — no Electron, no extra npm deps, no `curl`.
//
// Every route answers JSON of shape `{ ok: boolean, ... }` or
// `{ ok: false, error }`. On `ok: false` (or a non-2xx status) we print the
// error to stderr and exit 1; on success we exit 0.

interface OrchestraResponse {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

/** One target's outcome in a broadcast reply (issue #86). Always carries `id`:
 * a per-target report that cannot say WHICH target a status belongs to is
 * indistinguishable from one status copied N times. */
interface BroadcastTargetResult {
  id: string;
  ok: boolean;
  branch?: string;
  delivery?: string;
  error?: string;
}

interface PeerInfo {
  id: string;
  branch: string;
  repo: string;
  status: string;
  lastTask?: string;
  /** Agent-authored one-line status note (`orchestra status`), if any. */
  statusText?: string;
  /** #384: the name before the latest rename — printed as `ex-<previous>`; absent = never renamed. */
  formerBranch?: string;
  /** #286: this member's automatic start is HELD for low memory (since-when). */
  heldForMemory?: { kind: string; since: number };
  /** #789: ERRORED since — its API-error turn was retried and failed; not idle. */
  errored?: { since: number; message: string };
  /** Present only when `--stats` was requested; null = not computable. */
  diff?: { files: number; insertions: number; deletions: number } | null;
}

/** POST `body` as JSON to `route` over the Unix socket and parse the JSON reply. When NO host answers (nothing listens), start one first — the systemd unit or the
 *  foreground mode (#460, ensureHostd) — then ask once more; a refusal to start leaves the original « not reachable » error. */
async function request(
  route: string,
  body: Record<string, unknown>,
  opts: { timeoutMs?: number } = {},
): Promise<OrchestraResponse> {
  try {
    return await noted(route, requestOnce(route, body, opts));
  } catch (e) {
    if (!(e instanceof Error) || !(e as Error & { hostUnreachable?: boolean }).hostUnreachable) throw e;
    let started: string;
    try {
      started = await ensureHostd();
    } catch (startErr) {
      throw new Error(`${e.message}\n${startErr instanceof Error ? startErr.message : String(startErr)}`);
    }
    if (started === 'none') throw e;
    return noted(route, requestOnce(route, body, opts));
  }
}

/** #1045: what the host answered decides `refused` vs `failed` for a command that then ends non-zero (the identity lookup says nothing about it). */
async function noted(route: string, reply: Promise<OrchestraResponse>): Promise<OrchestraResponse> {
  if (route === '/identity') return reply;
  try {
    const r = await reply;
    if (r.ok === false) noteCliOutcome(r.failed === true ? 'failed' : 'refused');
    return r;
  } catch (e) {
    noteCliOutcome('failed');
    throw e;
  }
}

function unreachable(message: string): Error {
  return Object.assign(new Error(message), { hostUnreachable: true });
}

function requestOnce(
  route: string,
  body: Record<string, unknown>,
  opts: { timeoutMs?: number } = {},
): Promise<OrchestraResponse> {
  let socketPath: string;
  try {
    socketPath = getSocketPath();
  } catch (e) {
    return Promise.reject(unreachable(e instanceof Error ? e.message : String(e)));
  }
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method: 'POST',
        path: route,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          let parsed: OrchestraResponse;
          try {
            parsed = JSON.parse(data) as OrchestraResponse;
          } catch {
            reject(new Error(`invalid JSON response (HTTP ${status}): ${data.slice(0, 200)}`));
            return;
          }
          // Surface a non-2xx status even if the body lacks an explicit error.
          if (status < 200 || status >= 300) {
            reject(new Error(parsed.error ?? `request failed (HTTP ${status})`));
            return;
          }
          resolve(parsed);
        });
      },
    );
    req.on('error', (err) => {
      const msg = `could not reach Orchestra socket at ${socketPath}: ${err.message}`;
      const code = (err as NodeJS.ErrnoException).code;
      reject(code === 'ECONNREFUSED' || code === 'ENOENT' ? unreachable(msg) : new Error(msg));
    });
    // A hung host must not hang a bus verb (#379: the identity lookup falls back to env after this).
    if (opts.timeoutMs) req.setTimeout(opts.timeoutMs, () => req.destroy(new Error(`no answer within ${opts.timeoutMs} ms`)));
    req.end(payload);
  });
}

/** Render an array of row objects as a simple left-aligned column table. */
function table(rows: Array<Record<string, string>>, columns: string[]): string {
  const widths = columns.map((col) =>
    Math.max(col.length, ...rows.map((r) => (r[col] ?? '').length)),
  );
  const pad = (cells: string[]): string =>
    cells.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd();
  const header = pad(columns);
  const sep = pad(columns.map((_, i) => '-'.repeat(widths[i])));
  const lines = rows.map((r) => pad(columns.map((col) => r[col] ?? '')));
  return [header, sep, ...lines].join('\n');
}

/** #144 — print the bus-status short-handle-recipient warning block. A row
 *  whose recipient is not a full workspace id (the canary's `0a5c25bb`) can
 *  never match the wake predicate, so an operator must SEE it. Prints nothing
 *  when the count is 0 (the healthy state) so a clean bus stays quiet. */
function printBadRecipients(res: OrchestraResponse): void {
  const count = typeof res.badRecipientCount === 'number' ? res.badRecipientCount : 0;
  if (count <= 0) return;
  const sample =
    (res.badRecipients as
      | Array<{ sequence: number; run_id: string; sender: string; recipient: string }>
      | undefined) ?? [];
  process.stdout.write(
    `\nWARNING: ${count} message(s) have a SHORT/invalid recipient (not a full workspace id) — ` +
      `these can never wake their reader (#144).\n`,
  );
  const rows = sample.map((r) => ({
    seq: String(r.sequence),
    run: r.run_id,
    sender: r.sender,
    recipient: r.recipient,
  }));
  process.stdout.write(`${table(rows, ['seq', 'run', 'sender', 'recipient'])}\n`);
  if (count > sample.length) {
    process.stdout.write(`… and ${count - sample.length} more.\n`);
  }
}

const USAGE = overview();

/**
 * The caller's own workspace id, when the CLI runs inside an Orchestra agent
 * PTY (orchestra sets $ORCHESTRA_WS_ID there). Routes use it as `from` to
 * exclude yourself from `peers`, attribute a `message` so the peer can reply
 * back, and nest a `spawn`ed worktree under its spawner. A plain human shell
 * has no such env var, so `from` is simply omitted — unchanged behaviour. The
 * route layer (hooks-server) treats a missing `from` as "no caller identity".
 */
/**
 * Resolve the caller's workspace id from an env bag (pure; exported for tests).
 *
 * ORCHESTRA_WS_ID is the primary identity source. The ORCHESTRA_WS_ID_IDENTITY fallback is KEPT
 * for a keeper born BEFORE #233: while an agent PTY owned the activity spool, buildSdkEnv
 * withheld ORCHESTRA_WS_ID, and a keeper-surviving CLI keeps that frozen env across an app
 * upgrade — without the fallback its `orchestra rename`/`peers`/`message`/`spawn` fail with the
 * empty-`$ORCHESTRA_WS_ID` → `usage:` error. buildSdkEnv still sets both (the spool hook never
 * reads the identity var). ORCHESTRA_WS_ID wins when both are present (they agree).
 */
export function resolveSelfWorkspaceId(env: {
  ORCHESTRA_WS_ID?: string;
  ORCHESTRA_WS_ID_IDENTITY?: string;
}): string | undefined {
  const id = env.ORCHESTRA_WS_ID || env.ORCHESTRA_WS_ID_IDENTITY;
  return id && id.trim() ? id.trim() : undefined;
}

function selfWorkspaceId(): string | undefined {
  return resolveSelfWorkspaceId(process.env);
}

/** #142 — report the run-reconcile side effects of a re-parent (attach/detach/
 *  adopt): which live sessions were restarted to pick up the new run, and which
 *  were left 'stale run' (bus sends refused until they restart) under
 *  `--no-restart`. Returns a trailing block (starting with a newline) or `''`. */
function reparentSuffix(res: Record<string, unknown>): string {
  const restarted = Array.isArray(res.restarted) ? (res.restarted as string[]) : [];
  const stale = Array.isArray(res.markedStale) ? (res.markedStale as string[]) : [];
  // #379: a live session the HOST answers per call — the new run is in effect at its next CLI call, nothing to restart.
  const hostResolved = Array.isArray(res.hostResolved) ? (res.hostResolved as string[]) : [];
  let out = '';
  if (hostResolved.length)
    out += `\n  new run in effect at the next CLI call (resolved by the host, no restart): ${hostResolved.join(', ')}`;
  if (restarted.length)
    out += `\n  restarted to pick up the new run: ${restarted.join(', ')}`;
  if (stale.length)
    out +=
      `\n  STALE RUN (live session still on the old run): ${stale.join(', ')}` +
      `\n  run \`orchestra agent restart <id>\` on each to activate the new run`;
  return out + '\n';
}

/** #379 — the host's answer for THIS invocation (null until settled, and for verbs that never read the run). */
let hostIdentity: IdentityResolution | null = null;
/** How long the identity lookup waits for the host before falling back to the baked env. */
const IDENTITY_TIMEOUT_MS = 3000;
/** The env the bus verbs read run + generation from: the HOST's answer over the baked values (ADR 0008); no other raw read (pinned by the binding test). */
function liveEnv(): NodeJS.ProcessEnv {
  return identityEnv(process.env, hostIdentity);
}
/** Ask the host who this session is (a keyless session or an unreachable host resolves to the env fallback);
 *  a SUPERSEDED session is refused here — it must not read or write the bus (#128). */
async function settleHostIdentity(): Promise<void> {
  try {
    hostIdentity = await resolveHostIdentity(process.env, (route, body) =>
      request(route, body, { timeoutMs: IDENTITY_TIMEOUT_MS }),
    );
  } catch (e) {
    if (e instanceof SessionSupersededError) fail(supersededRefusalMessage(e.message));
    if (e instanceof HostCannotVouchError) fail(`refused: ${e.message}`);
    throw e;
  }
}
/** The verbs whose run/generation come from the identity (everything that reads `$ORCHESTRA_RUN_ID`). */
const HOST_IDENTITY_VERBS: ReadonlySet<string> = new Set(['send', 'check', 'ack', 'ask', 'token', 'gate', 'run', 'bus-status']);

/** Pull `--flag value` out of args, returning the value and the leftover args. */
function takeFlag(args: string[], flag: string): { value?: string; rest: string[] } {
  const idx = args.indexOf(flag);
  if (idx === -1) return { rest: args };
  const value = args[idx + 1];
  const rest = [...args.slice(0, idx), ...args.slice(idx + 2)];
  return { value, rest };
}

/** Pull a valueless `--flag` out of args, returning its presence and the leftover args. */
function takeBoolFlag(args: string[], flag: string): { present: boolean; rest: string[] } {
  const idx = args.indexOf(flag);
  if (idx === -1) return { present: false, rest: args };
  return { present: true, rest: [...args.slice(0, idx), ...args.slice(idx + 1)] };
}

/** Does this spawn brief describe a top-level (detached) WORKSPACE?
 *
 *  Nesting is `orchestra spawn`'s default and `--detached` is opt-in, so a brief
 *  asking for a "standalone agent" without the flag silently produces the
 *  opposite — and nothing fails: the child works fine, it just lands in the
 *  wrong place, so only a human noticing the sidebar ever catches it.
 *
 *  Deliberately NARROW: the wording must describe the AGENT/WORKSPACE, not the
 *  code. "Refactor auth into a standalone module" and "extract an independent
 *  package" are legitimate briefs that must NOT trip this — an over-broad gate
 *  that blocks real work just teaches people to route around it. */
export function taskAsksForStandaloneWorkspace(task: string): boolean {
  return (
    /\b(standalone|independent|detached|separate|top-level)\s+(agent|workspace|session)\b/i.test(task) ||
    /\b(agent|workspace|session)\s+(?:should\s+be\s+|must\s+be\s+)?(standalone|independent|detached|top-level)\b/i.test(
      task,
    )
  );
}

/** Sentinel thrown by {@link fail} so a refusal genuinely stops the command.
 *  Caught only by {@link runCli}, which exits 1 without re-printing. */
class CliFailure extends Error {}

/** Sentinel thrown by {@link exitWith} to end the command with a SPECIFIC
 *  non-zero status after its output has already been written.
 *
 *  Same load-bearing reason as {@link CliFailure} (see `fail`'s docblock): a
 *  bare `process.exit(n)` does not terminate synchronously inside a socket
 *  response callback in the Electron main process, so execution ran on into
 *  `runCli`'s `process.exit(0)`. `fail()` cannot be used for these cases
 *  because it writes to STDERR and forces status 1, whereas a *verdict* is
 *  legitimate output on STDOUT that merely needs to be reportable via `$?`. */
class CliExit extends Error {
  // NOT a TypeScript parameter property: the test runner strips types only
  // (`node --test --experimental-strip-types`) and rejects `constructor(readonly
  // code: number)` with ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX, which breaks every
  // test file that imports this module.
  readonly code: number;
  constructor(code: number) {
    super(`exit ${code}`);
    this.code = code;
  }
}

/** `orchestra verify-landed` exit status for a NOT LANDED verdict — distinct
 *  from `1`, which every verb uses for "could not answer the question" (see
 *  the exit-code table in the `verify-landed` handler). */
const NOT_LANDED_EXIT = 2;

/** Wait until everything already handed to stdout/stderr has actually reached
 *  the far side of the pipe, then terminate with `code`.
 *
 *  WHY THIS EXISTS (issue #62). `process.stdout.write()` to a PIPE is
 *  asynchronous: what the pipe will not accept immediately is buffered and
 *  flushed on later ticks. `process.exit()` called in the SAME TICK as a large
 *  write abandons whatever is still buffered, so the reader sees a truncated
 *  prefix and no error anywhere. Measured on the built bundle under real
 *  Electron with a 3000-commit `verify-landed` verdict (181945 bytes) piped:
 *
 *      write(payload); process.exit(2)   -> 146496 bytes  TRUNCATED
 *      await drained;  process.exit(2)   -> 181945 bytes  complete
 *
 *  146496 is the prefix that happened to survive; it is NOT a round buffer size
 *  (143*1024 = 146432, 64 bytes short) and no mechanism is asserted for it.
 *
 *  The defect is a RACE, not a threshold: the unfixed build truncated only
 *  4/20 runs, so a single run passes most of the time. See
 *  `scripts/verify-cli-pipe-flush.mjs`, which asserts on the rate.
 *
 *  Not socket-specific and not Electron-specific: the same truncation
 *  reproduces under plain `node` with no socket in the picture. The axis is
 *  same-tick-exit vs flushed-exit, so the drain belongs at the exit sites.
 *
 *  ───────────────────────────────────────────────────────────────────────────
 *  WHY THE DEADLINE IS RESET BY PROGRESS AND NOT A FIXED WALL-CLOCK.
 *
 *  Two failure modes pull in OPPOSITE directions, and a fixed timeout cannot
 *  serve both, because a slow reader and a dead reader look identical to a
 *  timer:
 *
 *    - DEAD reader (`… | head -1`): the reader closes mid-write. A drain that
 *      waits on a write callback that will never fire HANGS FOREVER.
 *    - SLOW reader (a slow parser, a loaded box, a slow sink): the reader is
 *      alive and consuming, just unhurried. A drain that gives up on a fixed
 *      deadline TRUNCATES it — and exits with the verb's SUCCESS status, so the
 *      caller cannot tell. That is issue #62's exact failure, reintroduced.
 *
 *  A fixed 2000 ms bound did exactly that: measured against a live reader
 *  draining one chunk per 2500 ms, it truncated 4/4 at 146496 bytes with RC=2 —
 *  byte-identical to the original defect — while the unbounded version
 *  delivered all 181945 bytes in 5266 ms. Truncating a verdict is WORSE than
 *  hanging: a hang is visible and gets investigated, a short commit list that
 *  exits 2 is acted on. `verify-landed`'s contract IS the complete list.
 *
 *  So the deadline bounds STALLED streams, not SLOW ones: every time the stream
 *  actually accepts bytes ('drain', or a completed write callback) the deadline
 *  is pushed out again. A live-but-slow reader therefore never trips it no
 *  matter how long the total transfer takes, while a dead reader — which makes
 *  no progress by definition — trips it once and lets the process exit. The
 *  'error'/'close' listeners cover the dead reader promptly; the timer is the
 *  backstop for a stall that reports neither. */
const FLUSH_STALL_MS = 10_000;

/** True once stdout/stderr has hung up (EPIPE / stream closed).
 *
 *  WHY THIS IS INSTALLED AT STARTUP AND NOT INSIDE {@link exitAfterFlush}
 *  (issue #62 R2). When the reader closes early — `orchestra verify-landed |
 *  head -1` — the EPIPE is delivered to the stream AS THE WRITE HAPPENS. By the
 *  time `exitAfterFlush` runs and attaches its own listeners, that event has
 *  already fired and been dropped, so those listeners wait for something that
 *  will never come again. Measured on the built bundle under real Electron: with
 *  the listeners attached only inside the drain, `| head -1` hung **5/5** (10 s
 *  timeout each); with the identical drain but these listeners installed BEFORE
 *  the first write, **0/5**, RC=2 in ~280 ms.
 *
 *  A late listener for an already-delivered event is indistinguishable from a
 *  correct one by reading the code — both look like "we handle EPIPE" — which is
 *  why this needs the comment and the gate, not just the fix.
 *
 *  Installing them here also keeps an unhandled 'error' on stdout from crashing
 *  the CLI, which is a real outcome of a hung-up pipe. */
let outputHungUp = false;
for (const stream of [process.stdout, process.stderr]) {
  const markHungUp = (): void => {
    outputHungUp = true;
  };
  // EPIPE/ERR_STREAM_DESTROYED are the EXPECTED result of a reader going away,
  // not an error worth reporting: swallow deliberately.
  stream.on('error', markHungUp);
  stream.on('close', markHungUp);
}

async function exitAfterFlush(code: number): Promise<never> {
  process.exitCode = code;
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) =>
        new Promise<void>((resolve) => {
          // Already gone: nothing can be flushed to it. `outputHungUp` covers
          // the case the stream flags do NOT: after `| head -1` the stream
          // still reports destroyed=false / writableEnded=false and
          // writableLength=0 indefinitely, so only the startup listeners know.
          if (outputHungUp || stream.destroyed || stream.writableEnded) return resolve();

          let done = false;
          let timer: NodeJS.Timeout;

          const finish = (): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            stream.off('error', finish);
            stream.off('close', finish);
            stream.off('drain', bump);
            resolve();
          };

          // PROGRESS, not elapsed time: every accepted chunk buys more time, so
          // a slow reader is never cut off. Deliberately NOT unref'd — an
          // unref'd timer does not hold the event loop open, so in exactly the
          // case it guards (nothing else pending) it may never fire at all.
          function bump(): void {
            if (done) return;
            clearTimeout(timer);
            timer = setTimeout(finish, FLUSH_STALL_MS);
          }

          timer = setTimeout(finish, FLUSH_STALL_MS);
          stream.on('drain', bump);
          // The reader hung up (`| head -1`). EPIPE/ERR_STREAM_DESTROYED are
          // the EXPECTED outcome of that, not an error worth reporting — and an
          // unhandled 'error' on stdout would itself crash us.
          stream.on('error', finish);
          stream.on('close', finish);
          stream.write('', finish);
        }),
    ),
  );
  process.exit(code);
  // Under Electron `process.exit` does not necessarily terminate in this tick.
  // Nothing after this may run and nothing may be printed. Park on a timer
  // rather than a never-resolving promise so that, if `process.exit` somehow
  // does not land, the process still ends instead of hanging forever. Not
  // unref'd, for the same reason as above.
  return new Promise<never>(() => {
    setTimeout(() => process.exit(code), FLUSH_STALL_MS);
  });
}

/** End the command with `code` after its output has already been written.
 *  Prints nothing — the caller owns the message and the stream it goes to.
 *
 *  Stays SYNCHRONOUS and `: never` on purpose. The throw is load-bearing (see
 *  {@link CliExit}) and making this `async` would turn every call site into an
 *  `await` that TypeScript no longer treats as unreachable-after, silently
 *  reopening issue #59. So it only throws; {@link runCli}'s catch does the
 *  actual flush-then-exit via {@link exitAfterFlush}. */
function exitWith(code: number): never {
  process.exitCode = code;
  throw new CliExit(code);
}

/** Abort the command with `message` on stderr and exit status 1.
 *
 * The `throw` is load-bearing, not belt-and-braces. `process.exit()` does NOT
 * reliably terminate synchronously when called from inside an HTTP/socket
 * response callback in the Electron main process — which is exactly where every
 * `if (!res.ok) fail(...)` runs, since the packaged binary doubles as the CLI
 * (`Orchestra.AppImage cli …`, see main/index.ts). Execution CONTINUED past the
 * bare `process.exit(1)`, fell into the success branch below the guard, and then
 * hit `runCli`'s own `process.exit(0)` — so every socket-level refusal printed
 * its error, printed a contradictory success line with `undefined` interpolated
 * for the id it never got, and exited 0. Measured on the shipped v0.5.209 build
 * for `promote`, `attach`, `set-base` and `set-repo` alike:
 *
 *     $ orchestra promote deadbeef-not-real
 *     unknown workspace: deadbeef-not-real
 *     Promoted undefined to coordinator     <-- unreachable in intent
 *     RC=0                                   <-- a refusal reported as success
 *
 * A `fail()` reached BEFORE any socket call (usage errors, unknown command)
 * exited 1 correctly, which is why this survived: the failure is specific to the
 * post-request callback context. Throwing makes the control-flow guarantee the
 * type signature already claims (`: never`) independent of `process.exit`'s
 * timing, so any script or agent gating on `$?` sees the refusal. */
/** The body of a body-taking verb, or fail() BEFORE any write: refuses an unknown
 *  `--option` (it used to be glued into the body, rc 0) and reads --body-file. */
function bodyOrFail(verb: string, flagArgs: string[], rest: string[], tail: string[], knownFlags: string[], bodyFile?: string): string {
  const r = resolveBody({
    verb,
    rest,
    tail,
    knownFlags,
    bodyFilePresent: flagArgs.includes('--body-file'),
    bodyFile,
    readFile: (p) => fs.readFileSync(p === '-' ? 0 : p, 'utf8'),
  });
  if ('error' in r) fail(r.error);
  return r.body;
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
  // No `process.exit(1)` here: exiting in the SAME TICK as the write above
  // abandons anything libuv has not yet pushed through the pipe (issue #62).
  // The throw already guarantees control flow stops; runCli's catch flushes
  // and exits via exitAfterFlush.
  throw new CliFailure(message);
}

/**
 * Open the fleet bus for a bus verb, or refuse with a sentence a human can act on.
 *
 * DIRECT, not over the socket — see the header of src/cli/bus-verbs.ts (#108
 * Q2: a message must land while the app is down). The app may hold the same
 * file open at the same instant; WAL plus the busy_timeout that bus.ts's
 * `open()` sets on EVERY connection is what makes that safe.
 *
 * The import is DYNAMIC and inside the try on purpose. src/main/bus.ts pulls in
 * better-sqlite3's native binding, and a top-level import would make EVERY
 * `orchestra` invocation — `peers`, `read`, `message` — pay for it and, worse,
 * die at load time on an ABI mismatch, turning a bus-only problem into a CLI
 * that cannot run at all. Loading it here confines the failure to the verb that
 * actually needs a database.
 *
 * `new Database()` is the ABI gate and `require()` is NOT: better-sqlite3 defers
 * the native load until the first construction, so a require-only probe passes
 * under the WRONG ABI (spike #109's headline finding, reproduced in #114). This
 * helper therefore returns only after openBus() has really constructed and
 * migrated — the same reason bus.ts's initBus() logs only after a real open.
 */
async function openBusForVerb(): Promise<{
  db: import('../main/bus.ts').BusDb;
  bus: BusVerbCtx['bus'];
  // #129 — the extra bus.ts helpers the capability seam needs, carried through
  // the same module so the dynamic import (and its ABI gate) happens once.
  capMod: {
    countCapabilityReject: (db: import('../main/bus.ts').BusDb, runId: string) => number;
    busSwitch: (db: import('../main/bus.ts').BusDb, runId: string, mechanism: string) => boolean;
  };
  // #155 — the run-row existence reader, surfaced so the `send` gate can refuse a
  // run absent from `runs`. Carried through the SAME dynamic import so no extra
  // native/ABI cost is paid.
  runExists: (db: import('../main/bus.ts').BusDb, runId: string) => boolean;
  // #204 — the per-run HOLD writer behind `run hold|resume` (same dynamic import).
  runHold: typeof import('../main/bus-runs.ts').setRunHold;
  runHoldInfo: typeof import('../main/bus-runs.ts').getRunHold;
  runHoldAuthority: typeof import('../main/bus-runs.ts').runHoldAuthority;
  // #252 — the fleet PAUSE seams behind `run pause|resume` (same dynamic import).
  runPause: RunPauseDeps;
  file: string;
}> {
  // Resolved BEFORE the try. It can itself fail(), and a CliFailure raised
  // inside the try would be caught below and re-wrapped by
  // describeBusOpenFailure — printing the refusal twice, the second time under
  // a "bus: cannot open" headline that names the wrong cause. Measured while
  // building the rig: a bogus ORCHESTRA_BUS_BUSY_TIMEOUT_MS printed its correct
  // message and then blamed the database file for it.
  const busyTimeoutMs = busyTimeoutOverride();
  let bus: typeof import('../main/bus.ts');
  let file = '<unresolved>';
  try {
    bus = await import('../main/bus.ts');
    file = bus.busPath();
    // #129 — bus-runs holds busSwitch (the FROZEN run-row flag reader). Imported
    // here, inside the same guarded block, so a bus-runs load failure surfaces
    // as a bus-open refusal rather than a bare stack trace.
    const busRuns = await import('../main/bus-runs.ts');
    const busPause = await import('../main/bus-pause.ts');
    const pauseResume = await import('../main/pause-resume.ts');
    // #255 (review M3): coordinators / member runs / release authority come from the LIVE workspace tree (the app's store.json off disk), the bus run tree only as the fallback.
    pauseResume.setLiveTreeSource(() => {
      // like the host: an archived workspace stays resolvable (`get`, chains walk through it) but is never enumerated as a live member (`ids`)
      const records = readOfflineRecords(appStoreFile());
      const nodes = toWaveNodes(records);
      const alive = new Set(records.filter((w) => w.archived !== true).map((w) => w.id));
      return { get: (id) => nodes.get(id), ids: () => [...nodes.keys()].filter((id) => alive.has(id)) };
    });
    // The CONSTRUCT, never a migrate (#459: only the lock holder migrates). Anything ABI-shaped throws here, not above.
    const db = bus.openBusNoMigrate(file, { busyTimeoutMs });
    // The verb slice injected into busCtx: the base bus.ts verbs, #128 fencing
    // (fencedWrite), #129 capability (mint/verify), and #130 receipts
    // (withReceipt) + the frozen-flag reader busSwitch. withReceipt lives in the
    // sibling bus-receipts.ts; pulled in through the same guarded dynamic import
    // (pure JS over the same `db`, no extra native cost). busRuns (busSwitch) is
    // already imported above for the capability seam.
    const receipts = await import('../main/bus-receipts.ts');
    const busSlice = composeBusVerbSlice(bus, busRuns, receipts);
    return {
      db,
      bus: busSlice,
      capMod: {
        countCapabilityReject: bus.countCapabilityReject,
        busSwitch: busRuns.busSwitch,
      },
      // #155 — getRun returns null for a run with no `runs` row (an UNKNOWN run
      // reads all-OFF, #123 F1); the send gate refuses on that.
      runExists: (d, runId) => busRuns.getRun(d, runId) !== null,
      runHold: busRuns.setRunHold,
      runHoldInfo: busRuns.getRunHold,
      runHoldAuthority: busRuns.runHoldAuthority,
      runPause: {
        setRunPause: busPause.setRunPause,
        getRunPause: busPause.getRunPause,
        coverFor: (d, runId) => coverFor(d, runId, busPause),
        // #255 — the structured Reprise (same dynamic import, same ABI gate).
        beginResume: busPause.beginResume,
        resumeView: pauseResume.resumeStatusView,
        releaseMembers: pauseResume.releaseMembers,
        confirmResume: pauseResume.confirmResume,
        resumingCarrier: (d, runId) => pauseResume.resumingCarrierFor(d, runId, liveChainIds(runId)),
        containersOwed: pauseResume.containersOwed, // #292
      },
      file,
    };
  } catch (err) {
    noteCliOutcome('failed');
    fail(describeBusOpenFailure(err, file));
  }
}

export { appStoreFile };

interface OfflineRecord {
  id?: unknown;
  name?: unknown;
  archived?: unknown;
  parentId?: unknown;
  kind?: unknown;
  delegates?: unknown;
  ownsRun?: unknown;
  noAgent?: unknown;
  conge?: { outcome?: unknown };
  worktreePath?: unknown;
}

/** #724 — the workspace tree with the no-agent mark of #612 (a fanout loop's coordinator), read off the store file; `get` is undefined for an unknown id and on any read failure (a member then reads as outside a fanout run: nothing is refused on a guess). */
function offlineFanoutLookup(file: string = appStoreFile()): (id: string) => FanoutNode | undefined {
  const records = readOfflineRecords(file);
  const nodes = toWaveNodes(records);
  const noAgent = new Set(records.filter((w) => w.noAgent === true && typeof w.id === 'string').map((w) => w.id as string));
  return (id) => { const n = nodes.get(id); return n ? { ...n, noAgent: noAgent.has(id) } : undefined; };
}

/** The persisted workspace records off the app's store file — `[]` on any read/parse failure. The ONE reader both offline consumers share. */
function readOfflineRecords(file: string): OfflineRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { workspaces?: OfflineRecord[] };
    return Array.isArray(parsed.workspaces) ? parsed.workspaces : [];
  } catch {
    return [];
  }
}

function toWaveNodes(ws: readonly OfflineRecord[]): Map<string, WaveNode> {
  const nodes = new Map<string, WaveNode>();
  for (const w of ws) {
    if (typeof w.id !== 'string' || !w.id) continue;
    nodes.set(w.id, {
      id: w.id,
      parentId: typeof w.parentId === 'string' ? w.parentId : undefined,
      delegates: w.delegates === true || w.kind === 'orchestrator', // run-position: non-run — marshals the persisted field (or the kind it replaced, before the first load by a new host)
      ownsRun: w.ownsRun === true, // run-position: non-run — marshals the persisted field into the RunNode the module reads (the app's store load migrated any older flag into it, #440)
    });
  }
  return nodes;
}

/** The persisted workspace tree (`id → {parentId, delegates, ownsRun}`) — empty on any read/parse failure. Used by `run resume` to ask the
 *  LIVE tree which ancestor still pauses a run (store-less verb: the app may be down). */
export function offlineWaveNodes(file: string = appStoreFile()): Map<string, WaveNode> {
  try {
    return toWaveNodes(readOfflineRecords(file));
  } catch {
    return new Map(); // a malformed record (e.g. a null entry) drops the whole tree, exactly as a parse failure does — never a thrown TypeError
  }
}

/** The live workspace-tree ids from `startId` up (self first) off the app's store file — what a store-less verb walks to find the carrier above a run. [] when unreadable. */
export function liveChainIds(startId: string, nodes: Map<string, WaveNode> = offlineWaveNodes()): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = nodes.get(startId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur.id);
    cur = cur.parentId ? nodes.get(cur.parentId) : undefined;
  }
  return out;
}

/** ONE resolver of "which pause covers this run" for every store-less reader (`run resume`, `run status`): the SAME live-tree walk the host gates use
 *  (the store file when readable — the app's own record of who is under whom), else the bus run tree. */
export function coverFor(
  d: BusDb,
  runId: string,
  busPause: Pick<typeof import('../main/bus-pause.ts'), 'pausedCarrierForWorkspace' | 'activePauseFor' | 'activePauseForCoordinator'>,
  nodes: Map<string, WaveNode> = offlineWaveNodes(),
  /** `includeReleased` (run status): report the carrier even when it already RELEASED this run's coordinator — a RESUMING run is still a carried pause for the reader. */
  opts?: { includeReleased?: boolean },
): RunPauseInfo | null {
  const node = nodes.get(runId);
  return node
    ? busPause.pausedCarrierForWorkspace(d, node, (id) => nodes.get(id), opts)
    : opts?.includeReleased
      ? busPause.activePauseFor(d, runId)
      : busPause.activePauseForCoordinator(d, runId);
}

/**
 * #612 — what `fanout open|gate|check|deliver` ask BEFORE they act. (1) Caller (open / gate / check; seatRecords=on runs only, host-vouched, fail closed): see `callerRefusal`.
 * (2) Pause (C5, open / gate / deliver): a paused run refuses with reason `run-paused`, exit 2, the text of a refused spawn — the same live-tree walk `run resume` / `run status` use.
 * An unreadable bus never refuses (the host's own pause gate is fail-open by design, bus.md §Fleet PAUSE) but says so. null = go ahead.
 */
async function fanoutVerbGate(verb: 'open' | 'gate' | 'check' | 'deliver', args: string[]): Promise<{ exit: number; stdout: string; stderr: string } | null> {
  if (args.includes('--help') || args.includes('-h')) return null;
  const ri = args.indexOf('--run');
  await settleHostIdentity(); // the run the host puts this session in (liveEnv) — never the baked $ORCHESTRA_RUN_ID (#379); a keyless caller resolves to the env at once, a superseded one is refused here
  // every run the caller may be acting in: --run, its OWN workspace's, and the run the host puts it in (a worker's is its coordinator's); a forged env is the accepted gap (ADR 0008)
  const own = resolveFanoutRun(ri >= 0 ? args[ri + 1] : undefined, liveEnv()).run;
  const runs = [...new Set([own, liveEnv().ORCHESTRA_RUN_ID?.trim() || null].filter((r): r is string => !!r))];
  if (runs.length === 0) return null; // no run to attribute (a human terminal, a store-less call): nothing to judge
  if (verb !== 'deliver') {
    const ticket = ticketArgOf(verb, args);
    for (const run of runs) {
      const file = fanoutStateFile(fanoutHomeOf(process.env), run);
      let state = null;
      try { state = readFanoutState(file); } catch {
        // a state file that EXISTS and cannot be read is not "no state": fail closed (an absent file = a run with no state = not judged)
        if (fs.existsSync(file)) return { exit: 2, stdout: '', stderr: `refused: [${CALLER_REFUSAL_NAMES[verb as CallerVerb]}] the fanout state of run ${run} exists but cannot be read (${file}) — the caller cannot be judged; fix or restore it\n` };
      }
      if (!state || !fanoutSeatRecordsOn(state)) continue;
      const refused = callerRefusal(verb as CallerVerb, state, true, resolveFanoutCaller(state, process.env, hostIdentity), ticket);
      if (refused) return { exit: 2, stdout: '', stderr: `refused: [${refused.name}] ${refused.detail}\n` };
    }
  }
  if (verb === 'check') return null; // a check records a result; only the three verbs that ACT on the run's PR are held by a Pause
  let text: string | null = null;
  let pausedRun = runs[0];
  const exitBefore = process.exitCode;
  try {
    const { db } = await openBusForVerb();
    try {
      const busPause = await import('../main/bus-pause.ts');
      for (const run of runs) {
        const info = coverFor(db, run, busPause);
        if (info) { text = pauseGateDecision({ runId: info.runId }); pausedRun = run; break; }
      }
    } finally {
      db.close();
    }
  } catch (e) {
    if (!(e instanceof CliFailure)) throw e;
    process.exitCode = exitBefore; // `fail` set rc 1 — an unreadable bus is a note here, not the verb's failure
    process.stderr.write('note: could not read the run\'s pause state (the bus did not open, above) — not refusing on a guess\n');
  }
  if (!text) return null;
  const r = pausedVerbResult(verb, pausedRun, text);
  return { exit: r.exit, stdout: r.stdout, stderr: r.stderr };
}

/** Read the persisted workspace list off disk when the app is DOWN (#144), from the file the RUNNING APP writes ({@link appStoreFile}:
 *  `$ORCHESTRA_HOME/userData/orchestra/` when ORCHESTRA_HOME is set, else Electron's default userData — NOT `~/.orchestra/userData`, which a
 *  default install never writes). Returns `[]` on any read/parse failure — the caller then refuses the send with "matches no workspace",
 *  which is correct: an unreadable store cannot canonicalize anything, and landing a short handle would reintroduce the bug. */
export function offlineHandleCandidates(file: string = appStoreFile(), opts: { released?: boolean } = {}): HandleCandidate[] {
  try {
    return handleCandidatesOf(readOfflineRecords(file), opts.released === true);
  } catch {
    return []; // master semantics: ANY failure (incl. a malformed record) yields [] — the send is refused, never a thrown TypeError
  }
}

function handleCandidatesOf(ws: readonly OfflineRecord[], released: boolean): HandleCandidate[] {
  // #221 — the recipient's wave run (nearest coordinator, else itself) from the persisted
  // records, so the offline path proves reachability like the socket path does.
  const nodes = toWaveNodes(ws);
  return ws
    // EXCLUDE archived, to MATCH the online path (REVIEW-144 F1): the socket `dispatchResolveHandleRequest` filters `!w.archived`. Without
    // the same filter the two resolvers DISAGREE (a prefix hitting one live + one archived id falsely refuses offline; an archived-only hit
    // resolves to a DEAD id). `archived` is an optional boolean (types.ts), so `=== true` treats absent as not-archived.
    // #350: except a worker archived on its Congé, for a `dispatch` (`released`).
    .filter((w) => typeof w.id === 'string' && (w.id as string).length > 0 && (w.archived !== true || (released && w.conge?.outcome === 'archived')))
    .map((w) => ({
      id: w.id as string,
      name: typeof w.name === 'string' ? (w.name as string) : '',
      runId: runIdOf(nodes.get(w.id as string)!, (id) => nodes.get(id)),
      ...(w.archived === true ? { released: true as const } : {}),
    }));
}

/** Canonicalize a `send --to` handle to a FULL workspace id (#144).
 *
 *  Fetches the candidate workspaces (socket `/resolveHandle` when the app is up,
 *  else the offline store), then applies the pure `resolveHandle` rules. A
 *  refusal (ambiguous/unknown) goes through `fail()` — never silently through,
 *  because a silent short handle is exactly the canary defect. Returns the full
 *  id on success. */
async function canonicalizeRecipientOrFail(
  to: string,
  verb = 'send',
  /** #350: a `dispatch` also reaches a worker archived on its Congé. */
  dispatch = false,
): Promise<{ id: string; runId: string | null; released?: true }> {
  let candidates: HandleCandidate[];
  try {
    const res = await request('/resolveHandle', {});
    if (res.ok && Array.isArray(res.workspaces)) {
      candidates = (res.workspaces as Array<{ id: string; name?: string; runId?: string; released?: true }>).map(
        (w) => ({ id: w.id, name: w.name ?? '', runId: w.runId, ...(w.released ? { released: true as const } : {}) }),
      );
    } else {
      // App answered but without the route (older build) → fall back to disk so
      // canonicalization still happens rather than landing a raw handle.
      candidates = offlineHandleCandidates(appStoreFile(), { released: dispatch });
    }
  } catch {
    // Socket unreachable (app down/restarting — the exact case #108 Q2 keeps the
    // bus verbs working through). Resolve against the persisted store.
    candidates = offlineHandleCandidates(appStoreFile(), { released: dispatch });
  }
  // A live workspace wins: a released one is only looked for when no live one answers to `to`.
  let resolved = resolveHandle(to, candidates.filter((c) => !c.released), verb);
  if (!resolved.ok && dispatch) {
    const any = resolveHandle(to, candidates, verb);
    if (any.ok) resolved = any;
  }
  if (!resolved.ok) fail(resolved.error);
  const id = (resolved as { ok: true; id: string }).id;
  const hit = candidates.find((c) => c.id === id);
  return { id, runId: hit?.runId ?? null, ...(hit?.released ? { released: true as const } : {}) };
}

/** #435 — the DIRECT COORDINATOR's run id when this caller owns a run of its own AND is a member of that coordinator's run (a spawned child that spawned in
 *  turn); undefined otherwise or when `--as` names another handle. Read off the app's store file (the same record the host resolves the run from). */
function memberRunForCaller(handle: string): string | undefined {
  const self = selfWorkspaceId();
  if (!self || self !== handle) return undefined;
  const nodes = offlineWaveNodes();
  const me = nodes.get(self);
  if (!me) return undefined;
  const member = memberRunOf(me, (x) => nodes.get(x));
  return member && member !== runIdOf(me, (x) => nodes.get(x)) ? member : undefined;
}

/** #724 — the bus ping of `fanout nominate` / `fanout status`: the REAL `verbSend` (capability, fencing, receipts, the reviewer's [record-missing] gate — the worker_done accounting is not re-done here) to the loop coordinator.
 *  Built WITHOUT the member-send refusal (the verbs' own pings are the allowed channel); a refusal of the send itself is returned, never thrown, so the verb's fact stays written. */
const fanoutMemberPing: MemberPing = async ({ run, to, kind, body }) => {
  await settleHostIdentity();
  let id: { runId: string; handle: string };
  try { id = busIdentityOrFail({ run: undefined, as: undefined }); } catch (e) { if (e instanceof CliFailure) { process.exitCode = 0; return { ok: false, why: e.message }; } throw e; }
  const { db, bus, capMod } = await openBusForVerb();
  try {
    const ctx = { ...busCtx(db, bus, id, await resolveFencing(db, id.runId, undefined), capMod), memberRunId: memberRunForCaller(id.handle), memberSendRefusal: undefined };
    const cap = kind === 'worker_done' ? retrieveToken(ctx) : null;
    verbSend({ ...ctx, out: () => undefined }, { kind: cap === null && kind === 'worker_done' ? 'status' : kind, to, toRunId: null, cap, body }); // no dispatch capability to present: a plain status (the host task cannot be closed without one)
    return { ok: true };
  } catch (e) {
    if (e instanceof CliFailure) { process.exitCode = 0; return { ok: false, why: e.message }; } // `fail` already wrote it to stderr
    throw e;
  } finally { db.close(); }
};

/** Bind a bus verb to this process's stdout and this file's `fail()`.
 *
 *  `fail` is passed in rather than imported by bus-verbs.ts because the throw is
 *  load-bearing: a bare process.exit() inside the Electron main process does not
 *  terminate in that tick (issue #59), so every refusal must go through the
 *  CliFailure sentinel runCli catches. Injecting it also keeps bus-verbs.ts
 *  unit-testable with no process at all. */
function busCtx(
  db: import('../main/bus.ts').BusDb,
  bus: BusVerbCtx['bus'],
  id: { runId: string; handle: string },
  fencing: { generation: number | null; fencingOn: boolean },
  // #129 — the capability seam. Optional so callers that never touch
  // capabilities work without passing it.
  capMod?: {
    countCapabilityReject: (db: import('../main/bus.ts').BusDb, runId: string) => number;
    busSwitch: (db: import('../main/bus.ts').BusDb, runId: string, mechanism: string) => boolean;
  },
): BusVerbCtx {
  let lookupMemo: ((id: string) => FanoutNode | undefined) | undefined; // #724: the store file is read once per command, only when a hook needs it
  let recordsMemo: Map<string, Workspace> | undefined; // #351: same, for the Congé reminder
  const workspaceOf = (wsId: string): Workspace | undefined => (recordsMemo ??= new Map(readOfflineRecords(appStoreFile()).map((w) => [w.id as string, w as unknown as Workspace]))).get(wsId);
  const fanoutLookup = (): ((id: string) => FanoutNode | undefined) => (lookupMemo ??= offlineFanoutLookup());
  return {
    db,
    bus,
    id,
    ownRunId: resolveRunId(undefined, liveEnv()) ?? undefined, // #436: where dispatch/gate are judged — `--run` cannot move it
    out: (text: string) => {
      process.stdout.write(text);
    },
    fail,
    generation: fencing.generation,
    fencingOn: fencing.fencingOn,
    // #129 — the `capability` switch (ledger #131 RULING D1: ONE switch per
    // bus-v2 mechanism, distinct from `fencing`) gates whether a stale-token
    // completion is REJECTED (fired) or merely COUNTED. Reads the FROZEN run-row
    // flag; OFF for an unknown run, the coexistence-safe default.
    capabilityEnabled: capMod
      ? (runId?: string) => capMod.busSwitch(db, runId ?? id.runId, 'capability')
      : undefined,
    countCapabilityReject: capMod
      ? (runId?: string) => {
          capMod.countCapabilityReject(db, runId ?? id.runId);
        }
      : undefined,
    memberSendRefusal: (a) => { // #724: a member of a fanout run (its coordinator is the no-agent loop) writes to the loop only; the verbs' own pings are built without this hook
      const lookup = fanoutLookup();
      const why = memberSendRefusal({ sender: id.handle, kind: a.kind, recipient: a.to, lookup });
      if (why) journalMemberRefusal(fanoutHomeOf(process.env), fanoutCoordinatorOf(id.handle, lookup) ?? id.runId, { sender: id.handle, kind: a.kind, recipient: a.to }, new Date().toISOString());
      return why;
    },
    refuse: (message: string): never => { process.stderr.write(`${message}\n`); exitWith(2); },
    inboxAdmits: (m) => inboxAdmits({ reader: id.handle, sender: m.sender, lookup: fanoutLookup() }),
    workerReleaseReminder: (m) => workerReleaseReminder({ reader: id.handle, kind: m.kind, sender: m.sender, lookup: workspaceOf }),
    completionRefusal: (sender, runId) => fanoutCompletionRefusal(sender, runId) ?? (selfWorkspaceId() && selfWorkspaceId() !== sender ? fanoutCompletionRefusal(selfWorkspaceId()!, runId) : null), // #589: `--as <other handle>` does not shed the caller's own workspace
  };
}

/**
 * FENCING (#128) — resolve the coordinator generation a verb presents and whether
 * the `fencing` switch is ON for its run.
 *
 * The generation comes from `--generation <n>` or `$ORCHESTRA_COORDINATOR_GENERATION`;
 * absent = null = the unfenced v1 path (every existing caller). A present-but-not-
 * an-integer value is REFUSED rather than silently becoming null — a coordinator
 * that meant to fence and typo'd its generation must not slip through unfenced.
 *
 * The switch is READ from the run's FROZEN flags (busSwitch, from bus-runs.ts),
 * never the live store — the coexistence contract #118 froze. An unknown run or a
 * down read defaults OFF (counted, not fired), the coexistence-safe direction.
 */
async function resolveFencing(
  db: import('../main/bus.ts').BusDb,
  runId: string,
  generationFlag: string | undefined,
): Promise<{ generation: number | null; fencingOn: boolean }> {
  const raw = generationFlag ?? liveEnv().ORCHESTRA_COORDINATOR_GENERATION;
  let generation: number | null = null;
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) {
      fail(
        `orchestra: --generation / $ORCHESTRA_COORDINATOR_GENERATION must be a ` +
          `non-negative integer, got ${JSON.stringify(raw)}`,
      );
    }
    generation = n;
  }
  const runsMod = await import('../main/bus-runs.ts');
  let fencingOn = false;
  try {
    fencingOn = runsMod.busSwitch(db, runId, 'fencing');
  } catch {
    // A switch read that throws is treated as OFF — the coexistence-safe
    // direction; a defaulted-ON would fence real writes on an unreadable flag.
    fencingOn = false;
  }
  return { generation, fencingOn };
}

/**
 * `busy_timeout` for a bus verb's connection, in ms. Normally undefined, which
 * lets bus.ts's `open()` apply its own mandatory 5000ms default.
 *
 * `$ORCHESTRA_BUS_BUSY_TIMEOUT_MS` exists for exactly ONE caller:
 * scripts/verify-bus-cli-verbs.mjs's must-FAIL control arm, which needs to run
 * the SHIPPED binary with the timeout at 0 and watch it lose rows. Without it
 * that control would have to re-implement `send()` against a hand-rolled
 * connection — and a rig that re-implements its subject measures the
 * re-implementation, which is a real defect this repo has already been bitten
 * by (see scripts/verify-bus-contention.mjs's header: the first version of that
 * rig stayed green with open()'s busy_timeout line DELETED).
 *
 * A CLEAN control is a FAILURE of that script, so this override is what makes
 * the passing arm mean anything. It is deliberately NOT a CLI flag: it is not a
 * knob any agent should reach for, and spike #109 measured 7-27% silent loss
 * with the timeout off.
 */
function busyTimeoutOverride(): number | undefined {
  const raw = process.env.ORCHESTRA_BUS_BUSY_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  // A non-numeric value must not silently become the 5000ms default: that would
  // make the control arm pass while measuring the ordinary configuration.
  if (!Number.isFinite(n) || n < 0) {
    fail(`ORCHESTRA_BUS_BUSY_TIMEOUT_MS must be a non-negative number, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/** The run an admin verb acts on (--run > $ORCHESTRA_RUN_ID); no fallback id exists (#433). */
function runOrFail(flag?: string): string {
  const r = resolveRunId(flag, liveEnv());
  if (!r) fail(NO_RUN_MESSAGE);
  return r;
}

/** `{ runId, handle }` for a bus verb, or a refusal naming both ways to set it. */
function busIdentityOrFail(flags: { run?: string; as?: string }): {
  runId: string;
  handle: string;
} {
  if (!resolveRunId(flags.run, liveEnv())) fail(NO_RUN_MESSAGE);
  const id = resolveBusIdentity(flags, liveEnv());
  if (!id) {
    fail(
      'orchestra: cannot tell who you are on the bus — set $ORCHESTRA_WS_ID (automatic inside an ' +
        'Orchestra agent) or pass --as <handle>',
    );
  }
  return id;
}

/** #901: `run` and `gate` predate the grammar's nouns of the same name (`run pause|resume|release|status|hold|confirm`, `gate open|resolve --resolution|…`). A call shaped like the old verb (no target, a legacy flag, a help request, a verb the grammar lacks) keeps the old code; the grammar's shapes are `run pause <ws> <mode>`, `run resume <ws>`, `run release <ws> <members…> --json`, `run overview`, `gate list`, `gate resolve <id> <ruling…>` (positionals only, `--json` the one flag). */
function isLegacyRunVerb(noun: string, args: string[]): boolean {
  if (noun !== 'run' && noun !== 'gate') return false;
  const [verb, ...rest] = args;
  if (verb === undefined || verb === '--help' || verb === '-h' || verb === 'help' || rest.includes('--help') || rest.includes('-h')) return verb === undefined || verb.startsWith('-') || verb === 'help' || ownTextNames(noun, verb); // the old, richer help text — only for a verb it documents
  const positionals = rest.filter((a) => !a.startsWith('--'));
  const otherFlags = rest.some((a) => a.startsWith('--') && a !== '--json');
  if (noun === 'gate') return !(verb === 'list' || (verb === 'resolve' && !otherFlags && positionals.length >= 2));
  if (verb === 'overview') return false;
  if (!['pause', 'resume', 'release'].includes(verb)) return true;
  if (otherFlags && !rest.every((a) => !a.startsWith('--') || ['--json', '--carrierRunId', '--carrier-run-id'].includes(a))) return true;
  if (verb === 'release') return !rest.includes('--json');
  return positionals.length === 0; // legacy pause/resume take no positional: the run is the caller's own
}

/** The dispatch tables: the registry, the verb routes (#905: the old top-level names are refused), and every top-level command the verb switch owns. */
const DISPATCH_TABLES: DispatchTables = { registry: CLI_REGISTRY, routes: VERB_ROUTES, legacyCommands: new Set(COMMANDS.map((c) => c.name)) };

const isGrammarNounOrRoute = (w: string): boolean => registryNounSet(CLI_REGISTRY).has(w) || ROUTE_NOUNS.includes(w);

async function main(rawArgv: string[]): Promise<void> {
  // ADR 0021: `--machine <name>`, wherever it stands, = the same command run by that machine's own CLI over ssh. FIRST: no verb below may see it.
  const refused = machineRefusal(rawArgv);
  if (refused) fail(refused);
  let elsewhere: ReturnType<typeof splitMachine> = null;
  try {
    elsewhere = splitMachine(rawArgv);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  if (elsewhere) {
    const launcher = launcherOfSpawn(elsewhere.rest);
    let printed = '';
    const code = await runOnMachine(elsewhere.name, elsewhere.rest, launcher ? { onStdout: (d) => void (printed += d) } : {}).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
    const child = launcher && !code ? spawned(printed) : null;
    if (child) {
      // ADR 0021: filed under its launcher HERE — the other machine never gets an id of this computer
      const why = await request('/call', { id: launcher, key: process.env.ORCHESTRA_SESSION_KEY ?? '', method: 'setMachineParent', args: [elsewhere.name, child.id, launcher, child.branch] }).then((r) => (r.ok ? null : (r.error ?? 'refused')), (e: unknown) => (e instanceof Error ? e.message : String(e)));
      if (why) process.stderr.write(`orchestra: spawned there, but not filed under you here (${why}). Run: orchestra workspace attach ${child.id} ${launcher}\n`);
    }
    if (code) throw new CliExit(code);
    return;
  }
  // `help <noun> <verb>` of a registry verb = `<noun> <verb> --help`.
  if (rawArgv[0] === 'help' && rawArgv.length === 3 && routeInvocation(rawArgv.slice(1), DISPATCH_TABLES).route === 'registry') return main([rawArgv[1], rawArgv[2], '--help']);
  // #902 / #905 / ADR 0016: `orchestra <noun> <verb>` is the one spelling; an old top-level name (`spawn`, `check`…) is an unknown command naming the new form.
  // `settings` / `account` (#899) are registry nouns with their OWN front (list/get/set over the key table, secrets from stdin, clear verbs): they skip the generic routing and run in the switch below — unless a route claims the spelling.
  // #901: an OLD-shaped `run` / `gate` call (no target, a legacy flag, `gate open`…) keeps the legacy switch — see isLegacyRunVerb.
  const routed0: Route = isLegacyRunVerb(rawArgv[0] ?? '', rawArgv.slice(1)) ? { route: 'legacy', argv: rawArgv } : routeInvocation(rawArgv, DISPATCH_TABLES);
  const ownFront = (rawArgv[0] === 'settings' || rawArgv[0] === 'account') && routed0.route !== 'legacy';
  const routed: Route = ownFront ? { route: 'none' } : routed0;
  const argv = routed.route === 'legacy' ? routed.argv : rawArgv;
  const [command, ...args] = argv;

  // #905: an old name is refused before anything runs — `--help` included.
  if (routed.route === 'renamed') fail(renamedVerbMessage(routed.old, routed.args));

  if (!command || isHelpFlag(command)) {
    process.stdout.write(USAGE);
    return;
  }
  // The ONE noun page, before any front of its own (`run`, `settings`, `account`…): `<noun> --help`, `help <noun>`, and a bare registry noun.
  const pageOf = command === 'help' ? (rawArgv.length === 2 ? rawArgv[1] : undefined) : args.length === 0 ? (routed.route === 'noun-help' || ownFront ? command : undefined) : isHelpFlag(args[0]) || (args[0] === 'help' && args.length === 1) ? command : undefined;
  if (pageOf && isGrammarNounOrRoute(pageOf)) {
    process.stdout.write(nounPage(pageOf, DISPATCH_TABLES) ?? USAGE);
    return;
  }
  // #904 / ADR 0016: `orchestra <noun> <verb> [target] [--flags]` — generated from the registry, ONE host route (`/call`); help included.
  // #898: `watch` streams the host's pushes over POST /watch (watch-cmd.ts) — served before the grammar's `watch` noun (its registry entries document the words, `/call` never runs them).
  if (command === 'watch' && !args.some(isHelpFlag)) {
    const ac = new AbortController();
    process.once('SIGINT', () => ac.abort());
    const code = await runWatch(args, { out: (t) => void process.stdout.write(t), err: (t) => void process.stderr.write(t), refused: () => noteCliOutcome('refused') }, ac.signal);
    if (code !== 0) throw new CliExit(code);
    return;
  }
  // #898: `agent wait` streams over POST /watch (not a /call host method) — served before the grammar's `agent` noun.
  if (command === 'agent' && args[0] === 'wait' && !wantsCommandHelp(args.slice(1), 'agent wait')) {
    const code = await runAgentWait(args.slice(1), { out: (t) => void process.stdout.write(t), err: (t) => void process.stderr.write(t), refused: () => noteCliOutcome('refused') });
    if (code !== 0) throw new CliExit(code);
    return;
  }
  // #904 open point 4: the registry wins over any legacy / alias spelling of the same `<noun> <verb>` (cli-dispatch.ts); an unclaimed verb of a legacy command (`run status`) falls through to the switch.
  if (routed.route === 'unknown') {
    // the dispatch error lists the registry verbs AND the verbs the noun still serves the older way (the generated parser knows the registry's only)
    process.stderr.write(`${routed.error}\n`);
    throw new CliExit(2);
  }
  if (routed.route === 'registry') {
    const r = await runGrammarCommand(routed.noun, routed.rest, { post: (route, body) => request(route, body), env: process.env, now: () => Date.now(), home: journalHome() });
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.exit !== 0) throw new CliExit(r.exit);
    return;
  }
  // `help <cmd>` and `<cmd> --help` print that command's help and NEVER run it
  // (before this, `status --help` set the status note to "--help").
  if (command === 'help' || wantsCommandHelp(args, command)) {
    // `help workspace spawn` = `help spawn`; `help workspace` = the noun page.
    const helped = command === 'help' ? routeInvocation(args, DISPATCH_TABLES) : undefined;
    if (helped?.route === 'renamed') fail(renamedVerbMessage(helped.old, helped.args));
    const target = helped ? (helped.route === 'legacy' ? helped.argv[0] : args[0]) : command;
    if (!target) {
      process.stdout.write(USAGE);
      return;
    }
    const text = commandHelp(target);
    if (!text) fail(unknownCommandMessage(target));
    process.stdout.write(text);
    return;
  }

  // #379 / ADR 0008: the bus verbs' run + generation come from the HOST (per call), not from the env baked at session start.
  if (HOST_IDENTITY_VERBS.has(command)) await settleHostIdentity();

  switch (command) {
    case 'peers': {
      const { present: stats, rest } = takeBoolFlag(args, '--stats');
      void rest;
      const res = await request('/peers', { from: selfWorkspaceId(), stats });
      if (!res.ok) fail(res.error ?? 'failed to list peers');
      const peers = (res.peers as PeerInfo[] | undefined) ?? [];
      if (args.includes('--json')) { // #933: one JSON array, [] when there is no peer
        process.stdout.write(`${JSON.stringify(peers)}\n`);
        return;
      }
      if (peers.length === 0) {
        process.stdout.write('No peer workspaces.\n');
        return;
      }
      // `note` (the agent-authored `orchestra status` one-liner) only appears
      // when at least one peer set one — a permanently-empty column would just
      // widen the table for everyone.
      const anyNote = peers.some((p) => p.statusText);
      // #384: an `ex` column (`ex-<previous name>`) beside the branch — only when some peer was renamed, so a fleet
      // without renames prints byte-identical to before; a never-renamed peer's cell stays blank.
      const exCells = peersExColumn(peers);
      const rows = peers.map((p, i) => ({
        id: p.id,
        branch: p.branch,
        ...(exCells ? { ex: exCells[i] } : {}),
        repo: p.repo,
        // #286: a member whose automatic start is held for memory says so, with since-when — a stall to NOT mistake for a hang.
        status: p.errored ? `errored since ${new Date(p.errored.since).toISOString().slice(11, 19)}Z (API error)` : p.heldForMemory ? `${p.status} · ${p.heldForMemory.kind} HELD for memory since ${new Date(p.heldForMemory.since).toISOString().slice(11, 19)}Z` : p.status,
        // `--stats` columns: committed diff vs the peer's base. '?' = not
        // computable (non-git peer or missing ref) — distinct from real zeros.
        ...(stats
          ? {
              files: p.diff ? String(p.diff.files) : '?',
              '+/-': p.diff ? `+${p.diff.insertions}/-${p.diff.deletions}` : '?',
            }
          : {}),
        ...(anyNote
          ? {
              note: p.statusText
                ? p.statusText.length > 48
                  ? `${p.statusText.slice(0, 47)}…`
                  : p.statusText
                : '',
            }
          : {}),
      }));
      const idCols = exCells ? ['id', 'branch', 'ex', 'repo', 'status'] : ['id', 'branch', 'repo', 'status'];
      const baseColumns = stats ? [...idCols, 'files', '+/-'] : idCols;
      const columns = anyNote ? [...baseColumns, 'note'] : baseColumns;
      process.stdout.write(`${table(rows, columns)}\n`);
      return;
    }

    case 'message': {
      // THE BRANCH IS CHOSEN FROM args[0] ALONE, BEFORE ANY FLAG SCANNING.
      //
      // This ordering is load-bearing, not stylistic. `takeBoolFlag`/`takeFlag`
      // scan the WHOLE argv, so scanning first and branching after let a flag
      // token sitting INSIDE THE MESSAGE BODY hijack the routing:
      //
      //     orchestra message ws1 pass --to bob
      //       -> {"to":["bob"], "text":"ws1 pass"}   delivered to the WRONG
      //          workspace, the real target swallowed into the text, RC=0.
      //
      // That shipped in the first cut of this ticket and is the mirror image of
      // the defect #86 exists to fix: there a broadcast reached nobody and
      // reported success; here a single-target send reaches the wrong agent and
      // reports success. It is a LIKELY body of text, too — `--to` and
      // `--children` are now this command's documented vocabulary, so "use
      // --children for this, not --to" is an ordinary sentence to send a peer.
      //
      // A message body is DATA. The only way it can never be parsed as flags is
      // to stop looking at it: everything after the leading token belongs to the
      // payload, so `message <id> …` never flag-scans at all.
      // #169 — the surviving out-of-band escape (the liveness poke when a
      // member's bus reader is wedged). Recognised ONLY as the LEADING token, for
      // the same body-hijack reason the routing below is chosen from args[0]
      // before any flag scanning: a full argv scan would let a `--emergency`
      // sitting inside the message body silently upgrade an ordinary send to the
      // escape. `orchestra message --emergency <id> <text...>` — the flag, then
      // the ordinary positional form, whose body is still used RAW after it.
      const emergency = args[0] === '--emergency';
      const bodyArgs = emergency ? args.slice(1) : args;
      const leading = bodyArgs[0];
      const isBroadcast = leading === '--children' || leading === '--to';

      if (isBroadcast) {
        // Flag parsing is confined to the broadcast branch, where bodyArgs[0] has
        // already proven this is not a positional send. `--emergency` (parsed as
        // the LEADING token above, before this split) threads into the request
        // body below: a broadcast is gated like the single-target path (F3 /
        // D-W8-1), so ONLY `orchestra message --emergency --to …`/`--children …`
        // bypasses the #441 refusal — a bare `--to <peer>` of text is refused
        // per target, each with its own equivalent `orchestra send`.
        const { present: children, rest: m1 } = takeBoolFlag(bodyArgs, '--children');
        const { value: toList, rest: m2 } = takeFlag(m1, '--to');
        if (children && toList !== undefined) {
          // KNOWN RESIDUAL, documented so it is not rediscovered as a bug
          // (F-A, raised in review 2026-08-25). Inside a BROADCAST invocation
          // the body is still flag-scanned, so an UNQUOTED flag token in the
          // message text trips this refusal:
          //
          //   orchestra message --children use --to bob    -> RC=1, nothing sent
          //   orchestra message --children "use --to bob"  -> delivered, text intact
          //
          // This is a shell-quoting distinction, not a parser defect: unquoted,
          // `--to` genuinely IS its own argv element and nothing can tell it
          // apart from a real flag. It is deliberately left as a REFUSAL — the
          // safe direction, never a misdelivery — and it cannot affect the
          // positional single-target form, which is chosen from args[0] before
          // any flag scanning and never flag-strips its body at all.
          fail('--children and --to are mutually exclusive: pass one or the other');
        }
        const text = m2.join(' ').trim();
        if (!text) {
          fail('usage: orchestra bus message (--children | --to <id,id,...>) <text...>');
        }
        // `--to` takes a COMMA-separated list. Blank entries are dropped here so
        // a trailing comma (`--to a,b,`) is a typo, not a phantom empty target.
        // Blanks dropped so a trailing comma (`--to a,b,`) is a typo rather than
        // a phantom empty target, and DUPLICATES collapsed so `--to a,b,a`
        // messages `a` once: delivering the same halt twice is not harmless, it
        // becomes two separate turns for that agent. (The server dedupes too —
        // it must, since the socket is callable without this CLI — but sending
        // work we already know is redundant is its own bug.)
        const ids =
          toList === undefined
            ? undefined
            : [
                ...new Set(
                  toList
                    .split(',')
                    .map((t) => t.trim())
                    .filter(Boolean),
                ),
              ];
        if (ids !== undefined && ids.length === 0) {
          fail('--to needs at least one workspace id');
        }
        const res = await request('/message', {
          from: selfWorkspaceId(),
          ...(children ? { children: true } : { to: ids }),
          text,
          // #169 P4 (F3 / D-W8-1): a broadcast is gated like the single-target
          // path — only an EXPLICIT leading `--emergency` (the #86 group-stop)
          // bypasses the refusal.
          ...(emergency ? { emergency: true } : {}),
        });
        const results = res.results as BroadcastTargetResult[] | undefined;
        // No `results`, OR AN EMPTY ONE = the broadcast could not be ATTEMPTED
        // (no caller id, no children, empty list). Nothing per-target to show,
        // so this is the ordinary whole-command refusal.
        //
        // The `.length === 0` half matters even though today's server returns
        // before ever building an empty `results` (all three zero-target paths
        // answer `{ok:false,error}` instead). `[]` is TRUTHY, so a bare
        // `if (!results)` would sail past it and print an empty table followed
        // by `Delivered to 0 target(s).` at RC=0 — "reached nobody, reported
        // success", which is the precise defect this whole ticket exists to
        // eliminate. The client half is what decides the exit code an
        // emergency-halt script gates on, so it refuses on its own terms rather
        // than trusting the server to never hand it an empty list.
        if (!results || results.length === 0) {
          fail(res.error ?? 'failed to deliver message');
        }

        // ONE LINE PER TARGET. Each carries its OWN outcome: a report where
        // every line says the same thing cannot distinguish a real per-target
        // result from one status copied N times, which is precisely what this
        // command exists to make visible.
        const rows = results.map((r) => ({
          id: r.id,
          branch: r.branch ?? '',
          delivery: r.ok ? (r.delivery ?? 'ok') : 'FAILED',
          detail: r.ok ? '' : (r.error ?? 'unknown error'),
        }));
        const anyDetail = rows.some((r) => r.detail);
        const columns = anyDetail
          ? ['id', 'branch', 'delivery', 'detail']
          : ['id', 'branch', 'delivery'];
        process.stdout.write(`${table(rows, columns)}\n`);

        const failed = results.filter((r) => !r.ok);
        if (failed.length > 0) {
          // The summary goes to STDERR and the exit is NON-ZERO: a partial
          // failure must be visible both to a human reading the report and to a
          // script gating on `$?`. An all-or-nothing 0 would hide the targets
          // that never received an emergency halt behind the ones that did.
          fail(
            `${failed.length} of ${results.length} target(s) failed: ${failed
              .map((r) => r.id)
              .join(', ')}`,
          );
        }
        process.stdout.write(`Delivered to ${results.length} target(s).\n`);
        return;
      }

      // POSITIONAL SINGLE-TARGET FORM. `bodyArgs` is used RAW — deliberately
      // never flag-stripped — so the message text is passed through verbatim
      // however many `--to`/`--children`/`--emergency` tokens it happens to
      // contain. (`--emergency` was already consumed above, and ONLY as the
      // leading token, so a `--emergency` here is part of the message body.)
      const id = bodyArgs[0];
      const text = bodyArgs.slice(1).join(' ');
      if (!id || !text)
        fail(
          'usage: orchestra bus message [--emergency] <id> <text...>\n' +
            '   or: orchestra bus message --children <text...>\n' +
            '   or: orchestra bus message --to <id,id,...> <text...>',
        );
      const res = await request('/message', {
        from: selfWorkspaceId(),
        to: id,
        text,
        ...(emergency ? { emergency: true } : {}),
      });
      if (!res.ok) fail(res.error ?? 'failed to deliver message');
      const delivery = (res.delivery as string | undefined) ?? 'ok';
      process.stdout.write(`Delivered (${delivery}).\n`);
      return;
    }

    case 'spawn': {
      const { value: task, rest: r1 } = takeFlag(args, '--task');
      const { value: repo, rest: r2 } = takeFlag(r1, '--repo');
      const { value: base, rest: r3 } = takeFlag(r2, '--base');
      const { value: model, rest: r4 } = takeFlag(r3, '--model');
      const { value: effort, rest: r4b } = takeFlag(r4, '--effort');
      const { value: rawName, rest: r4c } = takeFlag(r4b, '--name');
      const { value: profile, rest: r4d } = takeFlag(r4c, '--profile');
      const { value: account, rest: r4e } = takeFlag(r4d, '--account');
      const { present: detached, rest: r4f } = takeBoolFlag(r4e, '--detached');
      const { present: noAgent, rest: r4g } = takeBoolFlag(r4f, '--no-agent'); // #612
      const { value: runCommand, rest: r4h } = takeFlag(r4g, '--run-command'); // #612
      const { value: spaceName, rest: r4i } = takeFlag(r4h, '--space-name');
      const { value: ticket, rest: r5 } = takeFlag(r4i, '--ticket');
      if (account !== undefined && !account.trim()) fail('refusing to spawn: --account needs a value (an account id or label, or `default`).\nNothing was created.');
      if (noAgent) {
        // #612 — a no-agent workspace: its command (started by the host, detached) owns a fan-out run; no agent ever reads a task, a model, a profile or an account.
        const stray = ['--task', '--model', '--effort', '--profile', '--account'].filter((f) => args.includes(f));
        if (stray.length) fail(`refusing to spawn: ${stray.join(', ')} mean nothing with --no-agent (no agent session is ever started; the command is --run-command).\nNothing was created.`);
        const bad = runCommandRefusal(runCommand);
        if (bad) fail(`refusing to spawn: ${bad}`);
      } else if (runCommand !== undefined) fail('refusing to spawn: --run-command belongs to --no-agent (a normal workspace\'s agent takes --task).\nNothing was created.');
      else if (!task)
        fail(
          'usage: orchestra workspace spawn --name <name> --task <text> [--repo <path>] [--base <branch>] [--model <model>] [--effort <level>] [--profile <id|name>] [--account <id|label|default>] [--space-name <words>] [--ticket <id>] [--detached]\n       orchestra workspace spawn --no-agent --name boucle-<object> --run-command "<cmd>" [--repo <path>] [--base <branch>] [--space-name <words>] [--detached]   (#612: no agent session; the command owns the run)',
        );
      // A value option with no value (last on the line) or whose "value" is exactly the NEXT option was swallowed by the parser: `--repo` last silently
      // spawned in the caller's repo, `--model --detached` lost the detach. Refused before the socket. A value that merely STARTS with `--` (a brief
      // beginning `--- notes`) is still a value. (`--name` has its own, convention-restating refusal.)
      const SPAWN_OPTIONS = ['--task', '--repo', '--base', '--model', '--effort', '--name', '--profile', '--account', '--detached', '--no-agent', '--run-command', '--space-name', '--ticket'];
      for (const f of ['--task', '--repo', '--base', '--model', '--effort', '--profile', '--account', '--run-command', '--space-name', '--ticket']) {
        const i = args.indexOf(f);
        if (i !== -1 && (args[i + 1] === undefined || SPAWN_OPTIONS.includes(args[i + 1])))
          fail(`refusing to spawn: ${f} needs a value (got ${args[i + 1] === undefined ? 'nothing' : JSON.stringify(args[i + 1])}).\nNothing was created.`);
      }
      // A stray token is never silently dropped: `--name impl-sidebar lent 123` used to become the permanent name `impl-sidebar` (rc 0), and
      // `--task do a thing` the task `do`. Also catches `--name=x` / unknown options. Refused before the socket, nothing created.
      if (r5.length)
        fail(
          `refusing to spawn: unexpected argument(s) ${r5.map((a) => JSON.stringify(a)).join(' ')} — quote any value that contains spaces, ` +
            'and give an option its value as the NEXT word (--name impl-sidebar-lent-123, not --name=…).\nNothing was created.',
        );
      // #382 — the child's name is REQUIRED and checked HERE, before the socket: a refusal creates nothing (the
      // route re-checks, for an old CLI/skill that sends no name). The convention lives in naming-policy.ts.
      const named = checkSpawnName(rawName, { noAgent }); // #976: --no-agent → boucle-<objet> only; an agent spawn refuses boucle-
      if (!named.ok) fail(`refusing to spawn: ${named.error}\nNothing was created.`);
      // Catch the intent/flag mismatch mechanically. Nesting is the default, so
      // an agent briefing a child as "standalone"/"independent"/"separate" while
      // omitting --detached silently gets the OPPOSITE of what was asked, and
      // nothing downstream fails — the child works fine, it just shows up in the
      // wrong place, so the error is only ever caught by a human noticing the
      // sidebar. Knowing the rule demonstrably isn't enough (this shipped wrong
      // by an agent that had just read the rule), so the tool checks instead of
      // trusting the caller to remember.
      if (!noAgent && !detached && taskAsksForStandaloneWorkspace(task!)) {
        fail(
          'refusing to spawn: the task text asks for a STANDALONE/independent agent, ' +
            'but --detached was not passed, so this child would nest under you instead.\n' +
            'Pass --detached to make it top-level, or reword the task if you really do want it nested.',
        );
      }
      // `from` is always sent (it also drives repo inheritance server-side);
      // `detached` tells the server to skip only the parent nesting.
      const body: Record<string, unknown> = noAgent ? { noAgent: true, runCommand: runCommand!.trim(), name: named.name, from: selfWorkspaceId() } : { task, from: selfWorkspaceId(), name: named.name };
      if (spaceName !== undefined) {
        const checked = checkSpaceName(spaceName);
        if (!checked.ok) fail(`refusing to spawn: ${checked.error}\nNothing was created.`);
        body.spaceName = checked.name;
      }
      if (ticket !== undefined) body.ticket = ticket;
      if (repo !== undefined) body.repoPath = path.resolve(repo);
      if (base !== undefined) body.baseBranch = base;
      if (model !== undefined) body.model = model;
      if (effort !== undefined) body.effort = effort;
      if (account !== undefined) body.account = account; // #480: omitted → the host gives the child the CALLER's account
      if (profile !== undefined) body.profile = profile; // #401/#1160: the host only answers it
      if (detached) body.detached = true;
      let res: OrchestraResponse;
      try {
        res = await request('/spawn', body, noAgent ? { timeoutMs: 60_000 } : {});
      } catch (e) {
        // #612: a host with NO display cannot run Orchestra (Electron aborts before any of our code) — when the app does not answer, say THAT, not a bare socket error.
        const nd = noAgent ? noDisplayRefusal(process.env) : null;
        if (nd && /could not reach|not running|no Orchestra/i.test(e instanceof Error ? e.message : String(e))) fail(`refusing to spawn: ${nd}`);
        throw e;
      }
      // #401: what became of the pass is told in EVERY outcome — the worker WAS created either way (a refused pass says so on stderr, an honoured one on stdout);
      // an app that predates --profile ignores it and answers no decision: said too, never a silence.
      const reportProfile = (): void => {
        const passed = res.profile as { applied?: unknown; message?: unknown } | undefined;
        if (passed && typeof passed.message === 'string') {
          if (passed.applied === true) process.stdout.write(`${passed.message}\n`);
          else process.stderr.write(`warning: ${passed.message}\n`);
        } else if (profile !== undefined) {
          process.stderr.write('warning: --profile not applied: this Orchestra did not report a profile decision (it may predate --profile).\n');
        }
      };
      if (!res.ok) {
        if (typeof res.id === 'string') reportProfile(); // a kept child (its start failed) still exists: say what became of its profile
        fail(res.error ?? 'failed to spawn workspace');
      }
      // `ok` alone is not proof: a spawn that failed partway (e.g. the git
      // worktree add collided with a stale checkout) has come back ok:true
      // with both fields undefined, and this printed
      // "Spawned undefined on branch undefined" — a SUCCESS line for a failed
      // spawn, which reads as fine in a log and sends nobody looking.
      if (typeof res.id !== 'string' || typeof res.branch !== 'string') {
        fail(
          `spawn reported success but returned no workspace (id=${String(res.id)}, ` +
            `branch=${String(res.branch)}) — check for a stale git worktree with that branch name`,
        );
      }
      process.stdout.write(`Spawned ${res.id} on branch ${res.branch}\n`);
      // #435: the task was recorded as YOUR dispatch to the child (bus sequence + run) — its end-of-work report (`worker_done --cap "$(orchestra token)"`) is accepted.
      const dispatched = res.dispatch as { runId?: unknown; seq?: unknown } | undefined;
      if (dispatched && typeof dispatched.seq === 'number' && typeof dispatched.runId === 'string')
        process.stdout.write(`Task recorded as your dispatch #${dispatched.seq} to ${res.id} (run ${dispatched.runId}).\n`);
      if (typeof res.note === 'string') process.stdout.write(`${res.note}\n`);
      reportProfile();
      return;
    }

    case 'rename': {
      const { value: spaceName, rest: renameArgs } = takeFlag(args, '--space-name');
      const [id, branch] = renameArgs;
      if (!id || !branch) fail('usage: orchestra workspace rename <id> <branch> [--space-name "<name the human reads>"]');
      // `from` = the caller (#383 authority human > parent > child). A plain shell has none -> an unknown caller.
      const res = await request('/rename', { id, branch, from: selfWorkspaceId(), ...(spaceName !== undefined ? { spaceName } : {}) });
      if (!res.ok) fail(res.error ?? 'failed to rename workspace');
      process.stdout.write(`Renamed to ${res.branch as string}\n`);
      if (typeof res.spaceName === 'string') process.stdout.write(`The human reads: ${res.spaceName}\n`);
      return;
    }

    case 'set-base': {
      const id = args[0];
      const baseBranch = args[1];
      if (!id || !baseBranch) fail('usage: orchestra workspace set-base <id> <branch>');
      // Retargets what the Diff view, diff stats and "merge into X" prompt
      // compute against. Stored state only — does NOT rebase the worktree.
      const res = await request('/setBase', { id, baseBranch });
      if (!res.ok) fail(res.error ?? 'failed to set base branch');
      process.stdout.write(`Base branch set to ${res.baseBranch as string}\n`);
      return;
    }

    case 'handoff': {
      // #466: end THIS context and continue in a fresh one that opens with the written summary (code: ./handoff.ts, host: main/handoff-host.ts).
      const resolved = resolveHandoffSummary({ args, readFile: (p) => fs.readFileSync(p === '-' ? 0 : p, 'utf8') });
      if ('error' in resolved) fail(resolved.error);
      const id = selfWorkspaceId();
      if (!id) fail('handoff-unvouched: no ORCHESTRA_WS_ID — run `orchestra agent handoff` from the agent itself. Nothing was ended.');
      const res = await request('/handoff', { id, key: process.env[SESSION_KEY_ENV]?.trim() ?? '', summary: resolved.summary });
      if (!res.ok) fail(res.error ?? 'handoff failed');
      process.stdout.write(`${res.note as string}\nsummary saved: ${res.file as string}\n`);
      return;
    }

    case 'restart': {
      // Relaunch a workspace's claude process so a fresh boot re-reads
      // CLAUDE.md/settings, WITHOUT touching worktree/branch/commits (issue
      // #111). A rule added to ~/.claude/CLAUDE.md is read only at startup; a
      // live session never re-reads it — restart is how an agent (or a peer)
      // picks it up by script. Handled main-side. Defaults to THIS workspace,
      // like `status`/`reload-skills`: the common caller is an agent
      // restarting itself.
      const { present: fresh, rest } = takeBoolFlag(args, '--fresh');
      const target = rest[0] ?? selfWorkspaceId();
      if (!target) {
        fail(
          'could not determine which workspace to restart (no ORCHESTRA_WS_ID) — ' +
            'pass an <id>\nusage: orchestra agent restart [<id>] [--fresh]',
        );
      }
      const res = await request('/restart', { id: target, fresh });
      if (!res.ok) fail(res.error ?? 'failed to restart workspace');
      if (res.held && typeof res.note === 'string') {
        // #286: accepted, but HELD for low memory — nothing was stopped; it runs when memory recovers.
        process.stdout.write(`${formatRestartHeldReply(target, res.note)}\n`);
        return;
      }
      if (res.noAgent && typeof res.noAgent === 'object') {
        // #640: a no-agent workspace — its detached command, started or already alive (idempotent)
        const na = res.noAgent as { pid: number; reused: boolean; log: string };
        process.stdout.write(na.reused ? `${target}: its command is already running (pid ${na.pid}) — nothing restarted\n` : `Started ${target}'s command (pid ${na.pid}, log ${na.log})\n`);
        return;
      }
      if (res.openingTask === true) {
        // #227 F8: a start whose first turn was not confirmed within the wait says so — never "delivered" for a start nothing confirmed.
        process.stdout.write(
          res.note ? `Started ${target} — ${res.note as string}\n` : `Started ${target} — its opening task was delivered\n`,
        );
        return;
      }
      // Report whether the conversation survived (default keeps it, --fresh
      // clears it). There is one agent view, so the reply names no surface (#228).
      const conv = res.fresh ? 'fresh (conversation cleared)' : 'conversation preserved';
      process.stdout.write(`Restarted ${target} (${conv})\n`);
      return;
    }

    case 'reload-skills': {
      // Make skills/plugins installed out of band visible to sessions that are
      // ALREADY RUNNING, without restarting them (which would cost the agent
      // its warm context). Defaults to THIS workspace: the overwhelmingly
      // common caller is an agent that just installed something for itself.
      const parsed = parseReloadSkillsArgs(args);
      if (parsed.error) {
        fail(`${parsed.error}\nusage: orchestra workspace reload-skills [<id>|--all] [--plugins]`);
      }
      // No id and no --all → self, matching `orchestra status`.
      const target = parsed.all ? undefined : (parsed.id ?? selfWorkspaceId());
      if (!parsed.all && !target) {
        fail(
          'could not determine which workspace to reload (no ORCHESTRA_WS_ID) — ' +
            'pass an <id> or --all',
        );
      }
      const res = await request('/reloadSkills', {
        ...(target ? { id: target } : {}),
        all: parsed.all,
        plugins: parsed.plugins,
      });
      if (!res.ok) fail(res.error ?? 'failed to reload skills');
      const results = (res.results as ReloadResult[] | undefined) ?? [];
      // Report PER WORKSPACE, not just a total: the user needs to see which
      // sessions actually picked the install up. A session that was not live
      // is called out explicitly rather than omitted — an absent row reads as
      // "handled" when it means "never touched".
      for (const r of results) {
        const detail =
          r.outcome === 'reloaded'
            ? [
                r.skills !== undefined ? `${r.skills} skills` : '',
                r.plugins !== undefined ? `${r.plugins} plugins` : '',
              ]
                .filter(Boolean)
                .join(', ')
            : r.outcome === 'skipped'
              ? 'no live session'
              : (r.error ?? 'failed');
        process.stdout.write(`${r.outcome.padEnd(8)} ${r.label}${detail ? `  (${detail})` : ''}\n`);
      }
      process.stdout.write(`${summarizeReload(results)}\n`);
      // A failed reload must exit non-zero, and getting there via `fail()` is
      // deliberate: a bare `process.exit(1)` in THIS position does not reliably
      // terminate — we are inside the socket response callback, the exact
      // context whose measured non-termination is documented on `fail()` below.
      // Falling through from a bare exit would land on `runCli`'s
      // `process.exit(0)` and report success for a reload that failed.
      const failed = results.filter((r) => r.outcome === 'failed');
      if (reloadExitCode(results) !== 0) {
        fail(`${failed.length} workspace(s) failed to reload`);
      }
      return;
    }

    case 'promote':
    case 'demote': {
      // #440 — both verbs are gone: a role follows POSITION in the tree. Answered BEFORE any socket call (store-less, nothing is touched).
      fail(roleFollowsPositionMessage(command));
    }

    case 'attach': {
      // #142 --no-restart: re-parent WITHOUT restarting the live session; the
      // workspace is marked 'stale run' and its bus sends are refused until it
      // restarts (default is a conversation-preserving restart that re-derives
      // the run id).
      const { present: noRestart, rest } = takeBoolFlag(args, '--no-restart');
      const id = rest[0];
      const parentId = rest[1];
      if (!id || !parentId) fail('usage: orchestra workspace attach <id> <parentId> [--no-restart]');
      const res = await request('/attach', { id, parentId, noRestart });
      if (!res.ok) fail(res.error ?? 'failed to attach workspace');
      process.stdout.write(
        `Attached ${res.id as string} under ${res.parentId as string}` +
          reparentSuffix(res),
      );
      return;
    }

    case 'detach': {
      const { present: noRestart, rest } = takeBoolFlag(args, '--no-restart');
      const id = rest[0];
      if (!id) fail('usage: orchestra workspace detach <id> [--no-restart]');
      // Omitting parentId tells /attach to clear it (detach to own section).
      const res = await request('/attach', { id, noRestart });
      if (!res.ok) fail(res.error ?? 'failed to detach workspace');
      process.stdout.write(`Detached ${res.id as string}` + reparentSuffix(res));
      return;
    }

    case 'set-repo': {
      const id = args[0];
      // Optional: omitting the path clears the association (same shape as
      // detach clearing a parent).
      const repoPath = args[1];
      if (!id) fail('usage: orchestra workspace set-repo <id> [<path>]');
      const res = await request('/setRepoAssociation', { id, ...(repoPath ? { repoPath } : {}) });
      if (!res.ok) fail(res.error ?? 'failed to set repo association');
      const assoc = res.repoAssociation as string | null | undefined;
      process.stdout.write(
        assoc
          ? `Grouped ${res.id as string} under ${assoc}\n`
          : `Cleared repo grouping for ${res.id as string}\n`,
      );
      return;
    }

    case 'adopt-repo': {
      // Gives a repo-LESS coordinator a real checkout, so its agent can read
      // the repo's docs/scripts and its git-tracked project skills. Unlike
      // set-repo (a display-only grouping preference) this creates a worktree.
      const { present: noRestart, rest: afterNoRestart } = takeBoolFlag(args, '--no-restart');
      const { value: base, rest } = takeFlag(afterNoRestart, '--base');
      const id = rest[0];
      const repoPath = rest[1];
      if (!id || !repoPath)
        fail('usage: orchestra workspace adopt-repo <id> <repoPath> [--base <branch>] [--no-restart]');
      const res = await request('/adoptRepo', {
        id,
        repoPath,
        noRestart,
        ...(base ? { baseBranch: base } : {}),
      });
      if (!res.ok) fail(res.error ?? 'failed to adopt repo');
      process.stdout.write(
        `Adopted ${res.repoPath as string} on branch ${res.branch as string}\n` +
          `  checkout: ${res.worktreePath as string}\n` +
          (res.previousDir
            ? `  previous scratch dir left in place: ${res.previousDir as string}\n`
            : '') +
          reparentSuffix(res).replace(/^\n/, ''),
      );
      return;
    }

    case 'verify-landed': {
      // The coordinator close-out check: a child's "done"/"merged" report is a
      // claim, not a state (agents keep committing after they report), so this
      // asks git the only question that matters at close — is every commit on
      // the child's branch TIP reachable from the target branch?
      //
      // EXIT CODES (documented in docs/codebase-map/hooks-cli-socket.md):
      //   0 — LANDED: 0 unmerged commits.
      //   1 — ERROR: the question could not be answered (missing/unknown id,
      //       workspace has no git branch, no target branch, different repos,
      //       git failed). Emitted by `fail()` on stderr, as for every verb.
      //   2 — NOT LANDED: the question was answered and the answer is no.
      // The 1/2 split matters because a coordinator gating close-out must
      // distinguish "this branch has unmerged work" from "I never actually
      // checked" — collapsing them lets a broken invocation read as a verdict.
      //
      // The NOT-LANDED verdict stays on STDOUT (`fail()` writes stderr and
      // forces 1, so it is deliberately NOT used here) and its wording is
      // unchanged; only the status differs. The throw inside `exitWith` is
      // load-bearing — a bare `process.exit(2)` here runs inside the socket
      // response callback, which does not terminate synchronously in the
      // Electron main process, so it fell through to `runCli`'s
      // `process.exit(0)` and reported NOT LANDED with RC=0 (issue #59).
      const { value: into, rest: afterInto } = takeFlag(args, '--into');
      const jsonFlag = takeBoolFlag(afterInto, '--json'); // #967: ONE JSON object, same exit codes (0 landed · 2 not landed · 1 error)
      const rest = jsonFlag.rest;
      const id = rest[0];
      if (!id) fail('usage: orchestra workspace verify-landed <id> [--into <branch>] [--json]');
      const res = await request('/verifyLanded', { id, from: selfWorkspaceId(), into });
      if (!res.ok) fail(res.error ?? 'failed to verify');
      const unmerged = (res.unmerged as number | undefined) ?? 0;
      const branch = res.branch as string;
      const target = res.target as string;
      if (jsonFlag.present) {
        const jsonCommits = (res.commits as string[] | undefined) ?? [];
        process.stdout.write(`${JSON.stringify({ landed: unmerged === 0, id: res.id ?? id, branch, target, unmerged, commits: jsonCommits })}\n`);
        if (unmerged !== 0) exitWith(NOT_LANDED_EXIT);
        return;
      }
      if (unmerged === 0) {
        process.stdout.write(
          `LANDED: every commit on ${branch} is on ${target} (0 unmerged)\n`,
        );
        return;
      }
      const commits = (res.commits as string[] | undefined) ?? [];
      process.stdout.write(
        `NOT LANDED: ${unmerged} commit(s) on ${branch} missing from ${target}:\n` +
          `${commits.map((c) => `  ${c}`).join('\n')}\n`,
      );
      exitWith(NOT_LANDED_EXIT);
    }

    // ─── Fleet-bus verbs (#115) ─────────────────────────────────────────
    // These five write $ORCHESTRA_HOME/bus.sqlite DIRECTLY instead of asking
    // the app — the ONLY verbs in this file that do. See openBusForVerb().

    case 'send': {
      const sendSplit = splitAtSeparator(args);
      const t = takeFlag(sendSplit.flagArgs, '--type');
      const to = takeFlag(t.rest, '--to');
      const th = takeFlag(to.rest, '--thread');
      const gen = takeFlag(th.rest, '--generation'); // #128 hunk (fencing)
      // #129 — extract --cap BEFORE the body join so a token never lands in the
      // message body (and never in the pane/log, which render the body verbatim).
      const capf = takeFlag(gen.rest, '--cap');
      const reqId = takeFlag(capf.rest, '--request-id'); // #130 hunk (receipts)
      const run = takeFlag(reqId.rest, '--run');
      const as = takeFlag(run.rest, '--as');
      const sendBf = takeFlag(as.rest, '--body-file');
      const sendBody = bodyOrFail('send', sendSplit.flagArgs, sendBf.rest, sendSplit.tail,
        ['--type', '--to', '--thread', '--cap', '--request-id', '--generation', '--run', '--as', '--body-file'], sendBf.value);
      const id = busIdentityOrFail({ run: run.value, as: as.value });
      // #144 — canonicalize the recipient to a FULL workspace id BEFORE the row
      // is written. The bus never stores a short handle: the wake predicate and
      // `check` both compare recipient against the reader's full uuid, so a
      // stored 8-char handle (the canary's `--to 0a5c25bb`) never matches and the
      // reader is never woken. Unknown/ambiguous → fail() here (rc≠0), never a
      // silent land. Done BEFORE openBusForVerb so a resolution refusal does not
      // pay the native bus-open cost.
      const canonTo = to.value != null ? await canonicalizeRecipientOrFail(to.value, 'send', t.value === 'dispatch') : null;
      const { db, bus, capMod, runExists } = await openBusForVerb();
      try {
        // #155 — REFUSE a send whose run_id has NO row in `runs`: that mail is
        // ORPHANED (wake safe-defaults OFF for an unknown run, invisible to every
        // run-scoped `check`). This is a DISTINCT gate from #142's stale-marker
        // refusal above (which fires from a marker FILE before any bus is opened)
        // — both can be present, and neither clobbers the other. The `default`
        // sentinel is EXEMPTED: it never gets a `runs` row (rows are created only
        // at coordinator anchors, #134) and is the documented manual/standalone
        // fallback, so refusing it would break every unanchored send. This is only
        // for a run id that looks anchored (a uuid) but has no row — the F-C4-2b
        // shape (a typo'd/stale $ORCHESTRA_RUN_ID). Done AFTER openBusForVerb (it
        // needs the db) but BEFORE verbSend, so no row is ever written.
        if (!runExists(db, id.runId)) {
          fail(unknownRunRefusalMessage(id.runId));
        }
        const fencing = await resolveFencing(db, id.runId, gen.value); // #128 hunk
        verbSend({ ...busCtx(db, bus, id, fencing, capMod), memberRunId: memberRunForCaller(id.handle) }, {
          kind: t.value,
          to: canonTo?.id ?? null,
          toRunId: canonTo?.runId ?? null,
          toReleased: canonTo?.released,
          thread: th.value ?? null,
          cap: capf.value ?? null,
          requestId: reqId.value ?? null,
          body: sendBody,
        });
      } finally {
        db.close();
      }
      return;
    }

    case 'check': {
      const ackPrev = takeBoolFlag(args, '--ack-previous');
      const md = takeBoolFlag(ackPrev.rest, '--markdown');
      const json = takeBoolFlag(md.rest, '--json');
      void json;
      const lim = takeFlag(json.rest, '--limit');
      const run = takeFlag(lim.rest, '--run');
      const as = takeFlag(run.rest, '--as');
      const limit = lim.value === undefined ? 100 : Number(lim.value);
      if (!Number.isInteger(limit) || limit <= 0) {
        fail(`orchestra bus check: --limit must be a positive integer, got ${JSON.stringify(lim.value)}`);
      }
      const id = busIdentityOrFail({ run: run.value, as: as.value });
      const { db, bus, runExists } = await openBusForVerb();
      try {
        // #496 — a run id with no row reads as an EMPTY batch (== "nothing pending"): refuse it, naming the run a plain `check` reads.
        if (!runExists(db, id.runId)) fail(unknownRunReadRefusalMessage(id.runId, resolveRunId(undefined, liveEnv())));
        // `check` is a read (plus the reader's OWN ack) — not a coordinator
        // mutation, so it is never fenced (#128): no generation, switch off.
        // `--markdown` opts IN to the human render; JSON is the default because
        // the réveil (#117) orders an agent to run this and parse it.
        verbCheck(busCtx(db, bus, id, { generation: null, fencingOn: false }), {
          ackPrevious: ackPrev.present,
          markdown: md.present,
          limit,
        });
      } finally {
        db.close();
      }
      return;
    }

    case 'ack': {
      const gen = takeFlag(args, '--generation'); // #128 hunk (fencing)
      const reqId = takeFlag(gen.rest, '--request-id'); // #130 hunk (receipts)
      const run = takeFlag(reqId.rest, '--run');
      const as = takeFlag(run.rest, '--as');
      const id = busIdentityOrFail({ run: run.value, as: as.value });
      const { db, bus, capMod } = await openBusForVerb();
      try {
        const fencing = await resolveFencing(db, id.runId, gen.value); // #128 hunk
        verbAck(busCtx(db, bus, id, fencing, capMod), as.rest[0], reqId.value ?? null);
      } finally {
        db.close();
      }
      return;
    }

    case 'ask': {
      const askSplit = splitAtSeparator(args);
      const to = takeFlag(askSplit.flagArgs, '--to');
      const run = takeFlag(to.rest, '--run');
      const as = takeFlag(run.rest, '--as');
      const askBf = takeFlag(as.rest, '--body-file');
      const askBody = bodyOrFail('ask', askSplit.flagArgs, askBf.rest, askSplit.tail,
        ['--to', '--run', '--as', '--body-file'], askBf.value);
      const id = busIdentityOrFail({ run: run.value, as: as.value });
      // #221 — same canonicalize as `send` (full id + the recipient's wave run) so an unreachable
      // recipient is refused loudly instead of parking a question nobody reads. `human` is a surface.
      const askTo =
        to.value?.trim() && to.value.trim() !== 'human'
          ? await canonicalizeRecipientOrFail(to.value, 'ask')
          : null;
      const { db, bus } = await openBusForVerb();
      try {
        // `ask` parks a question and is not one of the three fenced coordinator
        // mutations (#128 scope: send/ack/gate-resolve) — never fenced.
        // Writes the row, prints the id, RETURNS. No wait — the Bash tool caps
        // at 600s, so a blocking ask would report a false timeout (#108).
        verbAsk(
          busCtx(db, bus, id, { generation: null, fencingOn: false }),
          askTo?.id ?? to.value,
          askBody,
          askTo?.runId ?? null,
        );
      } finally {
        db.close();
      }
      return;
    }

    case 'token': {
      // #167 — retrieve THIS workspace's current active capability token. A pure
      // recipient-side rotate: no generation, never fenced (it does not write a
      // message row and cannot invalidate another coordinator; it only re-mints
      // the caller's OWN active cap's secret). ROTATE-ON-RETRIEVE, so the clear
      // token is never at rest (T129.2). --run/--as select the identity, same as
      // check/ack.
      const run = takeFlag(args, '--run');
      const as = takeFlag(run.rest, '--as');
      const id = busIdentityOrFail({ run: run.value, as: as.value });
      const { db, bus } = await openBusForVerb();
      try {
        verbToken({ ...busCtx(db, bus, id, { generation: null, fencingOn: false }), memberRunId: memberRunForCaller(id.handle) });
      } finally {
        db.close();
      }
      return;
    }

    case 'gate': {
      // `gate open` body: options only before a `--`; `resolve` keeps its own parsing.
      const gateSplit = args[0] === 'open' ? splitAtSeparator(args) : { flagArgs: args, tail: [] as string[] };
      const gen = takeFlag(gateSplit.flagArgs, '--generation'); // #128 hunk (fencing gate-resolve)
      const run = takeFlag(gen.rest, '--run');
      const as = takeFlag(run.rest, '--as');
      const id = busIdentityOrFail({ run: run.value, as: as.value });
      // #221 — `gate open --to <handle>`: canonicalize like `send`/`ask` (skip `human`, a surface).
      let gateArgs = as.rest.slice(1);
      let gateToRunId: string | null = null;
      if (as.rest[0] === 'open') {
        const gt = takeFlag(gateArgs, '--to');
        const gbf = takeFlag(gt.rest, '--body-file');
        const question = bodyOrFail('gate open', gateSplit.flagArgs, gbf.rest, gateSplit.tail,
          ['--to', '--generation', '--run', '--as', '--body-file'], gbf.value);
        // The question travels as ONE element so verbGate's own --to scan never
        // re-reads a word inside it.
        gateArgs = gt.value !== undefined ? ['--to', gt.value, question] : [question];
        if (gt.value?.trim() && gt.value.trim() !== 'human') {
          const c = await canonicalizeRecipientOrFail(gt.value, 'gate open');
          gateArgs = ['--to', c.id, question];
          gateToRunId = c.runId;
        }
      }
      const { db, bus } = await openBusForVerb();
      try {
        const fencing = await resolveFencing(db, id.runId, gen.value); // #128 hunk
        verbGate(busCtx(db, bus, id, fencing), as.rest[0], gateArgs, gateToRunId);
      } finally {
        db.close();
      }
      return;
    }

    case 'slack': {
      // #815: `orchestra slack read` — more of THIS workspace's fil lié thread. No argument names a channel or thread: the host resolves
      // the workspace from {id, session key} and reads the thread its fil lié table links (shared/slack-thread-prompt.ts, main/slack-read-host.ts).
      if (args[0] === 'reply') {
        // #850: `orchestra slack reply "<text>"` — ONE message where this workspace may write. Same identity rule as `read`: the host resolves the places
        // from {id, session key}; `--to` (#1078) only chooses among its fil lié and its open écoutes, refused host-side otherwise.
        const rySplit = splitAtSeparator(args.slice(1));
        const ryTo = takeFlag(rySplit.flagArgs, '--to');
        if (rySplit.flagArgs.includes('--to') && !ryTo.value) fail('orchestra slack reply: --to needs a place (a Slack message link or an écoute id)');
        const ryBf = takeFlag(ryTo.rest, '--body-file');
        const text = bodyOrFail('slack reply', rySplit.flagArgs, ryBf.rest, rySplit.tail, ['--body-file', '--to'], ryBf.value).trim();
        if (!text) fail('orchestra slack reply: nothing to post — usage: orchestra slack reply "<text>"');
        const ryId = selfWorkspaceId();
        if (!ryId) fail('not inside an Orchestra workspace ($ORCHESTRA_WS_ID is not set)');
        const ryRes = await request('/slackReply', { id: ryId, key: process.env.ORCHESTRA_SESSION_KEY ?? '', text, ...(ryTo.value ? { to: ryTo.value } : {}) }, { timeoutMs: 45_000 });
        if (!ryRes.ok) fail(`orchestra slack reply: ${ryRes.error ?? 'this Orchestra app does not serve the Slack bot (an older build answers unknown routes with an empty reply) — update the app'}`);
        process.stdout.write(
          ryRes.ts
            ? `posted ${String(ryRes.ts)}\n`
            : 'queued — Slack has not confirmed yet; it will be posted (do NOT run the command again)\n',
        );
        if (Array.isArray(ryRes.unresolved)) process.stderr.write(`${unresolvedMentionWarning(ryRes.unresolved.map(String), `fix it with \`orchestra slack edit ${String(ryRes.ts)} "…"${ryTo.value ? ` --to ${ryTo.value}` : ''}\`, not a second reply`)}\n`);
        return;
      }
      if (args[0] === 'edit') {
        // #873: `orchestra slack edit <ts> "<text>"` — correct ONE message this workspace posted with `reply` (chat.update, same token). Same identity rule as `reply`;
        // the host refuses a ts this workspace did not post.
        const edSplit = splitAtSeparator(args.slice(1));
        const edTo = takeFlag(edSplit.flagArgs, '--to');
        if (edSplit.flagArgs.includes('--to') && !edTo.value) fail('orchestra slack edit: --to needs a place (a Slack message link or an écoute id)');
        const edBf = takeFlag(edTo.rest, '--body-file');
        const fromRest = edBf.rest.length > 0; // the ts is the first word: before any `--` when there is one, else the first word after it
        const edTs = (fromRest ? edBf.rest[0] : edSplit.tail[0]) ?? '';
        if (!/^\d{1,12}\.\d{1,9}$/.test(edTs)) fail('orchestra slack edit: the first argument is the message ts `orchestra slack reply` printed after "posted" — usage: orchestra slack edit <ts> "<text>" (or --body-file <path|->)');
        const edRest = fromRest ? edBf.rest.slice(1) : [];
        const edTail = fromRest ? edSplit.tail : edSplit.tail.slice(1);
        const edText = bodyOrFail('slack edit', edSplit.flagArgs, edRest, edTail, ['--body-file', '--to'], edBf.value).trim();
        if (!edText) fail('orchestra slack edit: nothing to post — usage: orchestra slack edit <ts> "<text>"');
        const edId = selfWorkspaceId();
        if (!edId) fail('not inside an Orchestra workspace ($ORCHESTRA_WS_ID is not set)');
        const edRes = await request('/slackEdit', { id: edId, key: process.env.ORCHESTRA_SESSION_KEY ?? '', ts: edTs, text: edText, ...(edTo.value ? { to: edTo.value } : {}) }, { timeoutMs: 45_000 });
        if (!edRes.ok) fail(`orchestra slack edit: ${edRes.error ?? 'this Orchestra app does not serve the Slack bot or predates slack edit (an older build answers unknown routes with an empty reply) — update the app'}`);
        process.stdout.write(`edited ${edTs}\n`);
        if (Array.isArray(edRes.unresolved)) process.stderr.write(`${unresolvedMentionWarning(edRes.unresolved.map(String), 'edit the message again')}\n`);
        return;
      }
      if (args[0] === 'open' || args[0] === 'add' || args[0] === 'list' || args[0] === 'close') {
        // #1075: écoute Slack — wake me when an awaited person writes in a thread. The host resolves the caller from {id, session key}: an agent
        // opens, lists and closes its own écoutes only (main/slack-listening-host.ts).
        const usage = 'usage: orchestra slack open <thread link> [--whole-channel] --await <Slack id or name> [--await …] | orchestra slack add <id> --await <who> | orchestra slack list | orchestra slack close <id>';
        const verb = args[0];
        const awaited: string[] = [];
        const words: string[] = [];
        let wholeChannel = false;
        for (let i = 1; i < args.length; i++) {
          if (args[i] === '--whole-channel' && verb === 'open') { wholeChannel = true; continue; }
          const eq = args[i].startsWith('--await=');
          if (args[i] === '--await' || eq) {
            const value = eq ? args[i].slice('--await='.length) : args[++i];
            if ((verb !== 'open' && verb !== 'add') || !value?.trim() || value.startsWith('--')) fail(`orchestra slack ${verb}: ${usage}`);
            awaited.push(value);
          } else if (args[i].startsWith('--')) fail(`orchestra slack ${verb}: unknown flag ${args[i]} — ${usage}`);
          else words.push(args[i]);
        }
        if (words.length !== (verb === 'list' ? 0 : 1)) fail(`orchestra slack ${verb}: ${usage}`);
        // #1076: the whole channel is asked for, never guessed — `--whole-channel` sends the channel link, a bare one is refused.
        let link = words[0];
        if (verb === 'open' && wholeChannel) link = slackChannelLinkOf(words[0]) ?? fail(`orchestra slack open: not a Slack channel or message link — ${usage}`);
        else if (verb === 'open' && parseSlackChannelLink(words[0])) fail('orchestra slack open: that is a channel link — add --whole-channel to hear the whole channel, or pass the link of a message to hear one thread');
        const lsId = selfWorkspaceId();
        if (!lsId) fail('not inside an Orchestra workspace ($ORCHESTRA_WS_ID is not set)');
        const lsRes = await request(
          '/slackListen',
          { id: lsId, key: process.env.ORCHESTRA_SESSION_KEY ?? '', action: verb === 'add' ? 'open' : verb, ...(verb === 'open' ? { link, awaited } : {}), ...(verb === 'add' ? { ecouteId: words[0], awaited } : {}), ...(verb === 'close' ? { ecouteId: words[0] } : {}) },
          { timeoutMs: 150_000 }, // an open reads the thread and the team's people through Slack
        );
        if (!lsRes.ok) fail(`orchestra slack ${verb}: ${lsRes.error ?? 'this Orchestra app does not serve écoutes (an older build answers unknown routes with an empty reply) — update the app'}`);
        process.stdout.write(`${String(lsRes.text ?? '')}\n`);
        return;
      }
      if (args[0] !== 'read') fail('usage: orchestra slack read [--limit N] [--before <ts>] | orchestra slack reply [--to <place>] "<text>" | orchestra slack edit <ts> "<text>" | orchestra slack open <thread link> [--whole-channel] --await <who> | orchestra slack add <id> --await <who> | orchestra slack list | orchestra slack close <id>');
      const parsed = parseSlackReadArgs(args.slice(1));
      if (!parsed.ok) fail(`orchestra slack read: ${parsed.error}`);
      const id = selfWorkspaceId();
      if (!id) fail('not inside an Orchestra workspace ($ORCHESTRA_WS_ID is not set)');
      const res = await request(
        '/slackRead',
        { id, key: process.env.ORCHESTRA_SESSION_KEY ?? '', limit: parsed.limit, ...(parsed.before ? { before: parsed.before } : {}) },
        { timeoutMs: 30_000 },
      );
      if (!res.ok) fail(`orchestra slack read: ${res.error ?? 'this Orchestra app does not serve the Slack bot (an older build answers unknown routes with an empty reply) — update the app'}`);
      process.stdout.write(`${String(res.text ?? '')}\n`);
      return;
    }

    case 'browser': {
      // #395 / ADR 0009: drive THIS workspace's Browser panel through the bundled agent-browser. The host resolves the workspace from
      // {id, session key} on every call and answers with the proxy URL; no argument names another workspace, and flags that re-point the client are refused.
      const plan = prepareBrowserCommand(args, process.cwd()); // rewrite first, validate the FINAL argv last
      if (!plan.ok) fail(plan.error);
      const id = selfWorkspaceId();
      if (!id) fail('not inside an Orchestra workspace ($ORCHESTRA_WS_ID is not set)');
      if (plan.signIn) {
        // #1163: the connexion assistée. The app fills the page; this command never sees a secret. It waits for the human's approval.
        const signRes = await request(
          '/browser',
          { id, key: process.env.ORCHESTRA_SESSION_KEY ?? '', op: 'sign-in', ...(plan.signIn.item !== undefined ? { item: plan.signIn.item } : {}) },
          { timeoutMs: 300_000 },
        );
        const outcome = signRes.signIn as SignInOutcome | undefined;
        if (!signRes.ok || !outcome) fail(`orchestra browser sign-in: ${signRes.error ?? 'this Orchestra app does not serve sign-in (an older build) — update the app'}`);
        const exit = SIGNIN_EXIT[outcome.status] ?? 1;
        if (plan.signIn.json) process.stdout.write(`${JSON.stringify(outcome)}\n`);
        else if (exit === 0) process.stdout.write(`${outcome.message}\n`);
        else process.stderr.write(`orchestra browser sign-in: ${outcome.message}\n`);
        exitWith(exit);
      }
      const shotRoot = process.env.ORCHESTRA_AGENT_TMPDIR;
      const res = await request(
        '/browser',
        { id, key: process.env.ORCHESTRA_SESSION_KEY ?? '', ...(shotRoot ? { shotDir: path.join(shotRoot, 'browser') } : {}) },
        { timeoutMs: 45_000 },
      );
      if (!res.ok) fail(`orchestra browser: ${res.error ?? 'this Orchestra app does not serve the browser CLI (an older build answers unknown routes with an empty reply) — update the app'}`);
      const binary = res.binary as string;
      const env = browserChildEnv(process.env, res.env as Record<string, string>);
      const runAb = (argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
        new Promise((resolve, reject) => {
          const child = spawnChild(binary, argv, { env, stdio: ['inherit', 'pipe', 'pipe'] }); // the proxy URL rides env.AGENT_BROWSER_CDP (from the host), never argv
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
          child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
          // #1165: a long command that sends the page nothing (`wait 60000`) is still browsing — tell the host, or the sidebar mark drops mid-command.
          const beat = setInterval(() => void requestOnce('/browser', { id, key: process.env.ORCHESTRA_SESSION_KEY ?? '', op: 'tabs' }, { timeoutMs: 5_000 }).catch(() => {}), 10_000);
          child.once('error', (e) => (clearInterval(beat), reject(e)));
          child.once('close', (code, signal) => (clearInterval(beat), resolve({ code: code ?? (signal ? 1 : 0), stdout, stderr })));
        });
      // #397: `tab list` says who opened each tab; `tab close` of a tab the user opened is refused HERE — agent-browser prints
      // "Tab closed" and drops the tab from its own list whatever the proxy answers (measured, 0.39.2). Both fail OPEN to the
      // native command if the host or agent-browser cannot say (the proxy refuses a forbidden close regardless).
      const tab = parseTabInvocation(plan.args);
      let run: { code: number; stdout: string; stderr: string };
      if (tab && (tab.op === 'list' || tab.op === 'close' || tab.op === 'switch')) {
        const abList = await runAb(['--json', 'tab', 'list']);
        const abTabs = abList.code === 0 ? parseAbTabList(abList.stdout) : null;
        const hostRes = abTabs ? await request('/browser', { id, key: process.env.ORCHESTRA_SESSION_KEY ?? '', op: 'tabs' }, { timeoutMs: 15_000 }) : null;
        const hostTabs: AgentTabView[] = hostRes?.ok && Array.isArray(hostRes.tabs) ? (hostRes.tabs as AgentTabView[]) : [];
        const verdict = tab.op === 'close' && abTabs && hostTabs.length > 0 ? decideCloseThroughCli(abTabs, tab.refs, hostTabs) : { run: true as const };
        if (!verdict.run) {
          run = tabCloseRefusal(verdict.message, tab.json);
        } else {
          run = await runAb(plan.args);
          if (tab.op === 'list' && run.code === 0 && abTabs && hostTabs.length > 0) {
            run = { ...run, stdout: tab.json ? annotateTabListJson(run.stdout, hostTabs) : annotateTabListText(run.stdout, abTabs, hostTabs) };
          } else if (tab.op === 'switch' && run.code === 0 && abTabs && hostTabs.length > 0) {
            run = { ...run, stdout: annotateSwitchOutput(run.stdout, resolveSwitchTarget(abTabs, tab.refs), hostTabs, tab.json) };
          }
        }
      } else {
        run = await runAb(plan.args);
      }
      const wsUrl = res.wsUrl as string;
      const out = mapBrowserFailure({ ...run, stdout: redactEndpoint(run.stdout, wsUrl), stderr: redactEndpoint(run.stderr, wsUrl) }, plan.refs, plan.args.includes('--json'));
      if (out.stdout) process.stdout.write(out.stdout);
      if (out.stderr) process.stderr.write(out.stderr);
      exitWith(out.code);
    }

    case 'whoami': {
      // A workspace's view of its own record. Notably `parent`: an agent has
      // no other in-band way to learn it (peers excludes the caller) — this is what
      // makes tree-shape rules like "at most one OPS level"
      // checkable by the agent they address. #440: `role` is by POSITION.
      const id = selfWorkspaceId();
      if (!id) fail('not inside an Orchestra workspace ($ORCHESTRA_WS_ID is not set)');
      // #401: the session key lets the host vouch for us — it shows the held profile row only to a vouched self.
      const whoamiKey = process.env[SESSION_KEY_ENV]?.trim();
      const res = await request('/whoami', { id, ...(whoamiKey ? { key: whoamiKey } : {}) });
      if (!res.ok) fail(res.error ?? 'failed to look up this workspace');
      const kind = (res.kind as string | undefined) ?? 'worktree';
      const role = res.role as string | undefined;
      const runId = res.runId as string | undefined;
      const memberOf = res.memberOfRunId as string | undefined;
      // #933: `--json` = ONE JSON object (null where the text says « (not reported) » / « none » / « (none) »), the same fields as the table.
      if (args.includes('--json')) {
        process.stdout.write(`${JSON.stringify({
          id: res.id, name: (res.name as string | undefined) ?? '', branch: (res.branch as string | undefined) ?? '', kind, role: role ?? null, run: runId ?? null, memberOf: memberOf ?? null,
          parent: (res.parentId as string | null | undefined) ?? null, repo: (res.repoPath as string | undefined) || null, base: (res.baseBranch as string | undefined) || null,
          browser: (res.browserProfile as { id: string; name: string } | null | undefined) ?? null,
        })}\n`);
        return;
      }
      const lines = [
        ['id', res.id as string],
        ['name', (res.name as string | undefined) ?? ''],
        ['branch', (res.branch as string | undefined) ?? ''],
        ['kind', kind],
        ['role', role ?? '(not reported)'],
        ['run', runId ? `${runId}${role === 'worker' ? ' (member: owned by its parent)' : ' (owns it)'}` : '(not reported)'],
        ...(memberOf ? [['member of', memberOf]] : []),
        ['parent', (res.parentId as string | null | undefined) ?? 'none (top-level)'],
        ['repo', (res.repoPath as string | undefined) || '(none)'],
        ['base', (res.baseBranch as string | undefined) || '(none)'],
        // #401/#1160: the profil navigateur this workspace carries (`ephemeral` = navigation éphémère). (Key kept ≤ the widest one: no re-pad.)
        ['browser', ((p) => (p === undefined ? '(not vouched)' : p ? `${p.name} (${p.id})` : 'ephemeral'))(res.browserProfile as { id: string; name: string } | null | undefined)],
      ];
      const w = Math.max(...lines.map(([k]) => k.length));
      process.stdout.write(lines.map(([k, v]) => `${k.padEnd(w)}  ${v}`).join('\n') + '\n');
      return;
    }

    case 'status': {
      // Self-targeted by design: each agent narrates its OWN workspace. The id
      // comes from the session env, so there is nothing to pass or mistype.
      const stSplit = splitAtSeparator(args);
      const { present: clear, rest } = takeBoolFlag(stSplit.flagArgs, '--clear');
      const stBf = takeFlag(rest, '--body-file');
      const stBody = bodyOrFail('status', stSplit.flagArgs, stBf.rest, stSplit.tail, ['--clear', '--body-file'], stBf.value);
      const id = selfWorkspaceId();
      if (!id) fail('not inside an Orchestra workspace ($ORCHESTRA_WS_ID is not set)');
      const text = clear ? '' : stBody.trim();
      if (!text && !clear) {
        fail('usage: orchestra workspace status <text...> | orchestra workspace status --clear');
      }
      const res = await request('/status', { id, text });
      if (!res.ok) fail(res.error ?? 'failed to set status');
      process.stdout.write(
        res.statusText ? `Status set: ${res.statusText as string}\n` : 'Status cleared.\n',
      );
      return;
    }

    case 'run': {
      // #156 — ADMIN run subcommands. `refreeze` is routed to the app (NOT the
      // store-less bus path) because the live-child gate needs the store's
      // `isRunning` ground truth; the CLI is a thin wrapper that resolves the run
      // and prints the typed outcome.
      const sub = args[0];

      if (sub === 'status') {
        // #252 D1b — the Bilan de pause reader: is the run paused, has the host trap finished, and
        // what did it record per member (snapshot ref, dirty tree, commands killed). STORE-LESS.
        const stJson = takeBoolFlag(args.slice(1), '--json');
        const stRun = takeFlag(stJson.rest, '--run');
        const stTarget = runOrFail(stRun.value);
        const { db: stDb } = await openBusForVerb();
        try {
          const busPause = await import('../main/bus-pause.ts');
          const records = await import('../main/bus-pause-records.ts');
          const busRuns = await import('../main/bus-runs.ts');
          const softPauseMod = await import('../main/soft-pause.ts');
          const st = gatherRunStatus(stDb, stTarget, {
            getRunPause: busPause.getRunPause,
            activePauseFor: (d, id) => coverFor(d, id, busPause, undefined, { includeReleased: true }),
            listPauseRecordsForRun: records.listPauseRecordsForRun,
            runExists: (d, id) => busRuns.getRun(d, id) !== null,
            latestPauseRecord: records.latestPauseRecordFor,
            pauseStatus: (d, id) => softPauseMod.pauseStatusView(d, id),
            resumeView: (await import('../main/pause-resume.ts')).resumeStatusView,
            gatePauseFor: (d, id) => coverFor(d, id, busPause),
            // #256: the HELD auto-Reprise of the carrier (store-less: one column read + the shared parser)
            autoHeld: (d, id) => {
              const r = d.prepare('SELECT paused_at, pause_auto FROM runs WHERE id = ?').get(id) as { paused_at: number | null; pause_auto: string | null } | undefined;
              return r ? parseAutoHeld(r.pause_auto, r.paused_at === null || r.paused_at === undefined ? null : Number(r.paused_at)) : null;
            },
          });
          process.stdout.write(stJson.present ? `${JSON.stringify(st, null, 2)}\n` : renderRunStatus(st));
        } finally {
          stDb.close();
        }
        return;
      }
      if (sub === 'confirm') {
        if (args[1] === 'reprise') {
          // #255 — the member's reprise accusé. STORE-LESS; keyed on the caller's workspace id (works after the run went active). Never fenced: a member is not a coordinator.
          const cfAs = takeFlag(args.slice(2), '--as');
          if (cfAs.rest.length > 0) fail(`orchestra run confirm reprise: unexpected argument ${JSON.stringify(cfAs.rest[0])} — usage: orchestra run confirm reprise [--as <handle>]`);
          const cfActor = resolveBusHandle(cfAs.value, liveEnv());
          const cf = await openBusForVerb();
          try {
            const cfRun = resolveRunId(undefined, liveEnv()) ?? ''; // the verb keys on the CALLER's roster, never on a run id
            verbRunConfirmResume(busCtx(cf.db, cf.bus, { runId: cfRun, handle: cfActor }, { generation: null, fencingOn: false }), cf.runPause);
          } finally {
            cf.db.close();
          }
          return;
        }
        // #254 — the member's PAUSE ACCUSÉ (`run confirm pause`). STORE-LESS: it writes the bus roster directly, so it lands while the app is down too.
        if (args[1] !== 'pause') fail('usage: orchestra run confirm pause [--run <id>] [--as <handle>] | orchestra run confirm reprise [--as <handle>]');
        const cfRun = takeFlag(args.slice(2), '--run');
        const cfAs = takeFlag(cfRun.rest, '--as');
        const cfActor = resolveBusHandle(cfAs.value, liveEnv());
        const cfEnvRun = cfRun.value?.trim() || liveEnv().ORCHESTRA_RUN_ID?.trim() || '';
        const { db: cfDb, bus: cfBus } = await openBusForVerb();
        try {
          const busPause = await import('../main/bus-pause.ts');
          const softPause = await import('../main/soft-pause.ts');
          const nodes = offlineWaveNodes();
          const cfCtx = busCtx(cfDb, cfBus, { runId: cfEnvRun, handle: cfActor }, { generation: null, fencingOn: false });
          verbRunConfirmPause(cfCtx, {
            confirmPause: (d, who) => {
              // The carrier by the SAME live-tree walk the gates use, from the CALLER's own workspace (fallback: the run id the env names).
              const node = nodes.get(who);
              // no readable store: the run the caller named / its env run, else the pause whose roster (written by the host before it sent the order) holds the caller
              const carrier = node
                ? busPause.pausedCarrierForWorkspace(d, node, (id) => nodes.get(id))
                : (cfEnvRun ? coverFor(d, cfEnvRun, busPause, nodes) : null) ?? softPause.carrierFromRoster(d, who);
              const memberRun = node ? runIdOf(node, (id) => nodes.get(id)) : null; // never guess: a wrong run would overwrite what the host enrolled
              return { ...softPause.confirmPauseFor(d, carrier, { wsId: who, memberRun }, Date.now(), { proven: !!node }), carrierRunId: carrier?.runId ?? null };
            },
            // an order the member's hook has not injected yet would now be stale (the sibling dir of $ORCHESTRA_EVENTS_DIR, as the hook derives it)
            dropOrder: (who) => {
              const ev = process.env.ORCHESTRA_EVENTS_DIR?.trim();
              if (ev) softPause.pauseOrderFiles(path.join(path.dirname(ev), 'pause-orders')).remove(who);
            },
          });
        } finally {
          cfDb.close();
        }
        return;
      }
      if (sub === 'hold' || sub === 'resume' || sub === 'pause' || sub === 'release') {
        // #204 — the per-run HOLD flag. STORE-LESS like send/ack: it writes the bus
        // directly, so a hold lands while the app is down (before a relaunch).
        // Authorized (D7) + fenced (F7): the caller is --as > $ORCHESTRA_WS_ID.
        const holdGen = takeFlag(args.slice(1), '--generation');
        const holdRunArg = takeFlag(holdGen.rest, '--run');
        const holdAsArg = takeFlag(holdRunArg.rest, '--as');
        const holdTarget = runOrFail(holdRunArg.value);
        const holdActor = resolveBusHandle(holdAsArg.value, liveEnv());
        // #252/#254 — `pause` takes the SAME flags as hold/resume plus `--hard` (Pause dure); without it the pause is DOUCE.
        const hardFlag = takeBoolFlag(holdAsArg.rest, '--hard');
        // #255 — `release <ws>… | --all`: the positionals are workspace ids.
        const releaseAll = takeBoolFlag(hardFlag.rest, '--all');
        if (sub !== 'release' && releaseAll.present) fail(`orchestra run ${sub}: --all only applies to \`run release\``);
        const releaseTargets = releaseAll.rest;
        if (sub === 'release') {
          const bad = releaseTargets.find((a) => a.startsWith('-'));
          if (bad) fail(`orchestra run release: unknown option ${JSON.stringify(bad)} — usage: orchestra run release <workspace-id>... | --all [--run <id>] [--as <handle>]`);
          if (!releaseAll.present && releaseTargets.length === 0) fail('usage: orchestra run release <workspace-id>... | --all [--run <id>] [--as <handle>]');
          if (releaseAll.present && releaseTargets.length > 0) fail('orchestra run release: give workspace ids OR --all, not both');
        }
        if (sub !== 'pause' && hardFlag.present) {
          fail(`orchestra run ${sub}: --hard only applies to \`run pause\``);
        }
        const { db, bus, runHold, runHoldInfo, runHoldAuthority, runPause } = await openBusForVerb();
        try {
          // Fenced as the coordinator of the FIRST run in [target, ...ancestors] it
          // coordinates (R1): its own generation + that run's `fencing` switch (R3 —
          // never the caller's $ORCHESTRA_RUN_ID). A non-coordinator falls back to the target.
          const fenceRun =
            fenceRunForHold(runHoldAuthority(db, holdTarget)?.chain ?? [], holdActor) ?? holdTarget;
          const fencing = await resolveFencing(db, fenceRun, holdGen.value);
          const holdCtx = busCtx(db, bus, { runId: fenceRun, handle: holdActor }, fencing);
          if (sub === 'release') {
            verbRunRelease(holdCtx, runPause, runPause.resumingCarrier?.(db, holdTarget) ?? null, holdTarget, releaseAll.present ? 'all' : releaseTargets);
          } else if (sub === 'pause') {
            const pauseCallAt = Date.now();
            verbRunPause(holdCtx, { ...runPause, runHoldAuthority }, holdTarget, hardFlag.present ? 'hard' : 'soft');
            // #252 D1b (review F5): record WHO called — this process's ancestry — so the host trap can spare the tool tree that issued the pause
            // (the member whose CLI is an ancestor) and exempt nobody for a human typing `--as <coordinator>` in a plain shell. Best-effort.
            try {
              const made = runPause.getRunPause(db, holdTarget);
              if (made && made.pausedAt >= pauseCallAt) {
                const records = await import('../main/bus-pause-records.ts');
                const origin = await import('../main/pause-origin.ts');
                records.recordPauseOrigin(db, holdTarget, made.pausedAt, origin.readProcessChain(process.pid));
              }
            } catch {
              /* no origin recorded ⇒ nobody is spared by the trap: the safe direction */
            }
          } else {
            verbRunHold(
              holdCtx,
              { setRunHold: runHold, getRunHold: runHoldInfo, runHoldAuthority, pause: runPause },
              holdTarget,
              sub === 'hold',
            );
          }
        } finally {
          db.close();
        }
        return;
      }
      if (sub !== 'refreeze') {
        fail('usage: orchestra run refreeze|hold|resume|pause [--hard]|release|confirm pause|confirm reprise|status [--run <id>]');
      }
      const { value: runFlag, rest: afterRun } = takeFlag(args.slice(1), '--run');
      const { value: onlyFlag } = takeFlag(afterRun, '--only');
      // Same resolution as bus-status: --run > $ORCHESTRA_RUN_ID. An admin re-freezing a specific
      // mission from outside its wave passes --run.
      const targetRun = runOrFail(runFlag);
      const res = await request('/runRefreeze', { runId: targetRun, ...(onlyFlag ? { only: onlyFlag } : {}) });
      if (!res.ok) fail(res.error ?? 'failed to refreeze run');
      const outcome = res.outcome as string | undefined;
      const echoed = (res.runId as string | undefined) ?? targetRun;
      switch (outcome) {
        case 'refrozen': {
          // Print the flags now frozen, so the operator sees the regime they
          // just pinned — the whole point of the verb.
          const frozen = parseSwitches(
            typeof res.frozenFlags === 'string' ? res.frozenFlags : null,
          );
          process.stdout.write(`Re-froze mission run ${echoed} to the current live switches:\n`);
          const rows = BUS_MECHANISMS.map((m) => ({
            mechanism: mechanismToWire(m),
            frozen: switchStateWord(frozen[m]),
          }));
          process.stdout.write(`${table(rows, ['mechanism', 'frozen'])}\n`);
          return;
        }
        case 'refrozen-one': {
          const frozen = parseSwitches(typeof res.frozenFlags === 'string' ? res.frozenFlags : null);
          const key = mechanismFromWire(String(onlyFlag));
          process.stdout.write(
            `Re-froze ${onlyFlag} on paused run ${echoed}: ${key ? switchStateWord(frozen[key]) : '?'} ` +
              '(every other switch unchanged; members pick it up at their next session start)\n',
          );
          return;
        }
        case 'not-refreezable':
          fail(`orchestra run refreeze: '${onlyFlag}' is frozen for the run's life — only a switch read at session start may be re-frozen (docker_relay, memory_cap)`);
        // eslint-disable-next-line no-fallthrough
        case 'not-paused':
          fail(`orchestra run refreeze --only: run ${echoed} is not paused — pause it first (orchestra run pause), then re-freeze, then resume`);
        // eslint-disable-next-line no-fallthrough
        case 'no-run':
          fail(`orchestra run refreeze: no run row for ${echoed} — nothing to refreeze`);
        // eslint-disable-next-line no-fallthrough
        case 'not-mission':
          fail(
            `orchestra run refreeze: run ${echoed} is not a MISSION (only mission rows re-freeze) — refused`,
          );
        // eslint-disable-next-line no-fallthrough
        case 'live-child':
          fail(
            `orchestra run refreeze: mission ${echoed} has a live child mid-turn — refused ` +
              '(the freeze keeps an in-flight wave stable; retry when children are idle)',
          );
        // eslint-disable-next-line no-fallthrough
        case 'no-flags':
          fail(
            `orchestra run refreeze: mission ${echoed} has no frozen-flags row to update — refused ` +
              '(never late-inserted; the run reads all-OFF)',
          );
        // eslint-disable-next-line no-fallthrough
        default:
          fail(`orchestra run refreeze: unexpected outcome ${JSON.stringify(outcome)}`);
      }
      return;
    }

    case 'bus-status': {
      // #116/#134. READ-ONLY: the shadow mirror's divergence counters, plus
      // (#134) the WAVE run this CLI belongs to and its FROZEN switch flags
      // beside the LIVE ones. It has no write path — /busStatus mutates nothing;
      // `runFlags`/`getLiveSwitches` on the app side are pure reads.
      //
      // The counters come from the app's own builder over the socket rather than
      // being re-derived here from the DB. Re-deriving them would give a SECOND
      // implementation of the same aggregate, and T116.4 requires the CLI and
      // the pane to print the SAME numbers -- two assemblers is how they drift.
      //
      // The run id we PRINT is our own resolved wave run (--run > $ORCHESTRA_RUN_ID
      // > default), NOT the report's `runId` — that is the MAIN process's mirror
      // id, a per-boot `host-…` (D1), which is exactly the value #134 replaces on
      // this surface. We pass it to the app so it can read THAT run's frozen row.
      const { value: runFlag, rest: bsRest } = takeFlag(args, '--run');
      const displayRunId = runOrFail(runFlag);
      void bsRest;
      const res = await request('/busStatus', { runId: displayRunId });
      if (!res.ok) fail(res.error ?? 'failed to read bus status');
      if (args.includes('--json')) { // #933: the host's report as ONE JSON object (the text lines below are derived from it), `runId` = the run asked for
        const { ok: _ok, ...report } = res;
        process.stdout.write(`${JSON.stringify({ ...report, displayRunId: (res.displayRunId as string | undefined) ?? displayRunId })}\n`);
        return;
      }
      const counters = (res.counters as DivergenceCounters[] | undefined) ?? [];
      // #134 — the WAVE run, not the host mirror run. `res.displayRunId` echoes
      // what we asked for; fall back to our own resolution if an older app did
      // not echo it (never to the host `res.runId`).
      const shownRunId = (res.displayRunId as string) ?? displayRunId;
      // #206: no run row -> nothing is frozen; never print that as "frozen OFF".
      const noRun = res.runExists === false;
      process.stdout.write(
        noRun
          ? `run: ${shownRunId} — no such run (no row in the bus 'runs' table)\n`
          : `run: ${shownRunId}\n`,
      );
      // #437: a CLOSED run says so (its coordinator was archived or deleted; mail to it is refused). No line when open.
      if (typeof res.closedAt === 'number') {
        process.stdout.write(`closed: CLOSED since ${new Date(res.closedAt).toISOString()} — its coordinator was archived or deleted; send / ask / gate to it are refused\n`);
      }
      // #204 F3: a HELD run says so (a forgotten hold must be visible). No line when
      // not held, so existing output is unchanged.
      if (typeof res.heldAt === 'number') {
        process.stdout.write(
          `hold: HELD since ${new Date(res.heldAt).toISOString()} by ${
            typeof res.heldBy === 'string' ? res.heldBy : 'unknown'
          } — liveness skips this run's members (undo: orchestra run resume --run ${shownRunId})\n`,
        );
      }
      // #254: a PAUSED run says so, with the roster ("N/M en pause — manquent : …"). No line when not paused, so existing output is unchanged.
      if (res.pause && typeof res.pause === 'object') {
        const labels = (res.pauseLabels ?? {}) as Record<string, string>;
        process.stdout.write(
          `pause: ${renderPauseStatusLine(res.pause as PauseStatusView, { label: (id) => labels[id] ?? id, now: Date.now() })} (run ${(res.pause as PauseStatusView).carrierRunId}; lift: orchestra run resume --run ${(res.pause as PauseStatusView).carrierRunId})\n`,
        );
      }
      // #255: an open Reprise says who is back and who is still missing / blocked. No line when there is none, so existing output is unchanged.
      if (res.reprise && typeof res.reprise === 'object') {
        process.stdout.write(`${renderResumeStatus(res.reprise as ResumeStatusView, { countShownAbove: pauseLineCoversResume(res.reprise as ResumeStatusView, res.pause as PauseStatusView | undefined) }).join('\n')}\n`);
      }
      // #351: finished workers still waiting for a Congé. Absent from an older app → no line.
      if (res.conge && typeof res.conge === 'object') {
        const c = res.conge as { total: number; inRun: number };
        process.stdout.write(`conge: ${c.total} finished worker(s) waiting for a Congé (${c.inRun} in this run)\n`);
      }
      // Printed unconditionally, not only when it is false: an operator reading
      // a row of zeros must be able to tell "nothing diverged" from "nothing
      // could be written" without going to the log (D1).
      process.stdout.write(`bus: ${res.busAvailable ? 'available' : 'UNAVAILABLE'}\n`);
      // #285: the host's memory guard (admission / memory Pause / MemAvailable). Absent from an older app → no line, output unchanged.
      if (res.memoryGuard && typeof res.memoryGuard === 'object') {
        process.stdout.write(`${formatMemoryGuardLine(res.memoryGuard as MemoryGuardSnapshot, Array.isArray(res.memoryPausedRuns) ? (res.memoryPausedRuns as MemoryPausedRunView[]) : undefined)}\n`);
      }
      // #320: the Plafond mémoire — on/off for THIS run (frozen) + the levels. Absent from an older app → no line, output unchanged.
      if (res.memoryCap && typeof res.memoryCap === 'object') {
        const mc = res.memoryCap as Omit<MemoryCapStatusView, 'switchOn'>;
        const frozenForCap = parseSwitches(typeof res.frozenFlags === 'string' ? res.frozenFlags : null);
        process.stdout.write(`${formatMemoryCapLine({ ...mc, switchOn: res.runExists === false ? null : frozenForCap.memoryCap })}\n`);
      }
      // #293: container memory per workspace + unattributed containers (host-wide). Absent from an older app → no line.
      if (res.containers && typeof res.containers === 'object') {
        const clabels = (res.containerLabels ?? {}) as Record<string, string>;
        process.stdout.write(`${formatContainersLine(res.containers as ContainerAccountingView, (id) => clabels[id] ?? id)}\n`);
      }
      // #328: each member's live Reliquats (leftover processes in its kernel scope); « Reliquats not tracked » when no scope exists. Absent from an older app → no line.
      if (res.members && typeof res.members === 'object') {
        const mlabels = (res.memberLabels ?? {}) as Record<string, string>;
        process.stdout.write(`${formatLeftoversLine(res.members as MemberMemoryReport, (id) => mlabels[id] ?? id)}\n`);
        // #343: how close keeper + CLI are to the room under the scope's backstop (the cap's one remaining way to end a session). Same report, one more line.
        process.stdout.write(`${formatRoomLine(res.members as MemberMemoryReport, (id) => mlabels[id] ?? id)}\n`);
      }
      // #394: browser tabs per workspace (renderer memory, counted in each workspace's memory figure). Absent from an older app → no line.
      if (res.browserTabs && typeof res.browserTabs === 'object' && Array.isArray((res.browserTabs as BrowserTabMemoryView).byWorkspace)) {
        const blabels = (res.browserTabLabels ?? {}) as Record<string, string>;
        process.stdout.write(`${formatBrowserTabsLine(res.browserTabs as BrowserTabMemoryView, (id) => blabels[id] ?? id)}\n`);
      }
      // #330: the app's directory watchers (one summary line + one line per DEGRADED watcher: since when, last error, what keeps working meanwhile). Absent from an older app → no line.
      if (res.watchers && typeof res.watchers === 'object' && Array.isArray((res.watchers as WatchersStatus).watchers)) {
        process.stdout.write(`${formatWatchersLines(res.watchers as WatchersStatus, Date.now()).join('\n')}\n`);
      }
      // #458: attached clients + the requests parked with none of them (an agent waits, nobody can answer). Absent from an older app → no line.
      if (Array.isArray(res.clients)) {
        process.stdout.write(`${formatClientsLine(res.clients as string[], Array.isArray(res.parked) ? (res.parked as ParkedRequestView[]) : [], Array.isArray(res.slackUnreachable) ? (res.slackUnreachable as ParkedRequestView[]) : [])}\n`);
      }
      // #844: the opt-in sidecars the host runs (Slack bot, phone, Claude Code update) — a « jetons Slack manquants » (locked keyring) shows here. Absent from an older host → no block.
      if (res.sidecars && typeof res.sidecars === 'object' && (res.sidecars as HostSidecarsView).slack) {
        process.stdout.write(`${formatSidecarsLines(res.sidecars as HostSidecarsView).join('\n')}\n`);
      }
      // #460: what the host cannot do (Slack, accounts with a stored secret / `${VAR}`) after a boot with nobody logged in, and why. Absent from an older host → no line.
      if (Array.isArray(res.down)) {
        process.stdout.write(`${formatDownLines(res.down as DownItem[]).join('\n')}\n`);
      }
      // #286: starts HELD for low memory (the OPS must not mistake them for a stall). No line when nothing is held — output unchanged.
      if (Array.isArray(res.heldStarts)) {
        const held = formatHeldStartsLine(res.heldStarts as HeldStartView[]);
        if (held) process.stdout.write(`${held}\n`);
      }
      // #321: container create/start HELD at a member's Docker relay for low memory (the member sees its docker command WAIT; this says which, why, since when). No line when none — output unchanged.
      if (Array.isArray(res.dockerHolds)) {
        const dh = formatDockerHoldsLine(res.dockerHolds as DockerHoldView[], Date.now());
        if (dh) process.stdout.write(`${dh}\n`);
      }
      // #428: a Vague endormie (unfinished tasks, nothing can wake anyone) says so, since when, and whether its coordinator was Relancé. No line when none — output unchanged.
      if (Array.isArray(res.asleepWaves)) {
        for (const l of formatAsleepWavesLines(res.asleepWaves as AsleepWaveView[], Date.now(), shownRunId)) process.stdout.write(`${l}\n`);
      }
      // #134 — frozen (run row) vs live (store) flags, one row per mechanism.
      // No run row → the frozen column prints "—" (#206), never OFF. WIRE names
      // (`ask_gate`), never the camel key, to match the notice and the verbs.
      const frozen = parseSwitches(
        typeof res.frozenFlags === 'string' ? res.frozenFlags : null,
      );
      const live = parseSwitches(typeof res.liveFlags === 'string' ? res.liveFlags : null);
      const flagRows = BUS_MECHANISMS.map((m) => ({
        mechanism: mechanismToWire(m),
        frozen: noRun ? '—' : switchStateWord(frozen[m]),
        live: switchStateWord(live[m]),
      }));
      process.stdout.write(`${table(flagRows, ['mechanism', 'frozen', 'live'])}\n`);
      if (counters.length === 0) {
        process.stdout.write('No mechanisms mirroring.\n');
        printBadRecipients(res);
        return;
      }
      const rows = counters.map((c) => ({
        mechanism: c.mechanism,
        missed: String(c.missed),
        duplicate: String(c.duplicate),
        'lost-wake': String(c.lostWake),
      }));
      process.stdout.write(
        `${table(rows, ['mechanism', 'missed', 'duplicate', 'lost-wake'])}\n`,
      );
      printBadRecipients(res);
      return;
    }

    case 'linear': {
      // Noun-first namespace: Linear is a second noun with several verbs, so
      // nesting keeps `orchestra --help` legible. Every other CLI verb acts on
      // workspaces.
      const [sub, ...subArgs] = args;
      switch (sub) {
        case 'add': {
          const { value: repo, rest: r1 } = takeFlag(subArgs, '--repo');
          const { value: model, rest: r2 } = takeFlag(r1, '--model');
          const { present: spawn, rest: r3 } = takeBoolFlag(r2, '--spawn');
          const ref = r3[0];
          if (!ref) {
            fail(
              'usage: orchestra ticket add <ticket-url|TEAM-123> [--repo <path>] [--spawn] [--model <m>]',
            );
          }
          const body: Record<string, unknown> = { ref, from: selfWorkspaceId() };
          if (repo !== undefined) body.repoPath = path.resolve(repo);
          if (model !== undefined) body.model = model;
          if (spawn) body.spawn = true;
          const res = await request('/linearAdd', body);
          if (!res.ok) fail(res.error ?? 'failed to pin ticket');
          const ticket = res.ticket as { identifier?: string; title?: string } | undefined;
          process.stdout.write(
            `Pinned ${ticket?.identifier ?? ref}${ticket?.title ? ` — ${ticket.title}` : ''}\n`,
          );
          if (res.workspaceId && res.error) {
            // #227: the child was created and KEPT but its agent failed to start — never a success line, and a non-zero exit.
            fail(res.error as string);
          } else if (res.workspaceId) {
            process.stdout.write(
              `Spawned ${res.workspaceId as string} on branch ${res.branch as string}\n`,
            );
          } else if (res.error) {
            // Pinned, but the requested spawn did not happen — surface the
            // reason instead of printing an unqualified success.
            process.stderr.write(`${res.error as string}\n`);
          }
          return;
        }
        case 'list': {
          const { present: mine, rest } = takeBoolFlag(subArgs, '--mine');
          void rest;
          const res = await request('/linearList', { mine });
          if (!res.ok) fail(res.error ?? 'failed to list tickets');
          if (mine) {
            const issues =
              (res.issues as Array<{
                identifier: string;
                title: string;
                state?: { name?: string };
              }> | undefined) ?? [];
            if (issues.length === 0) {
              process.stdout.write('No open Linear issues assigned to you.\n');
              return;
            }
            const rows = issues.map((i) => ({
              id: i.identifier,
              state: i.state?.name ?? '',
              title: i.title,
            }));
            process.stdout.write(`${table(rows, ['id', 'state', 'title'])}\n`);
            return;
          }
          const tickets =
            (res.tickets as Array<{
              identifier: string;
              title: string;
              state?: { name?: string };
              workspaceId?: string;
            }> | undefined) ?? [];
          if (tickets.length === 0) {
            process.stdout.write('No pinned tickets.\n');
            return;
          }
          const rows = tickets.map((t) => ({
            id: t.identifier,
            state: t.state?.name ?? '',
            // A graduated ticket (one with a workspace) is not in the sidebar
            // queue any more — say so rather than showing it as pending.
            workspace: t.workspaceId ? t.workspaceId.slice(0, 8) : '-',
            title: t.title,
          }));
          process.stdout.write(`${table(rows, ['id', 'state', 'workspace', 'title'])}\n`);
          return;
        }
        case 'rm': {
          const ref = subArgs[0];
          if (!ref) fail('usage: orchestra ticket rm <ticket-url|TEAM-123>');
          const res = await request('/linearRemove', { ref });
          if (!res.ok) fail(res.error ?? 'failed to un-pin ticket');
          process.stdout.write(`Un-pinned ${res.identifier as string}\n`);
          return;
        }
        case 'pin': {
          const { value: workspaceId, rest } = takeFlag(subArgs, '--workspace');
          const ref = rest[0];
          if (!ref) fail('usage: orchestra ticket pin <ticket-url|TEAM-123> [--workspace <id>]');
          const res = await request('/linearPin', {
            ref,
            workspaceId,
            from: selfWorkspaceId(),
          });
          if (!res.ok) fail(res.error ?? 'failed to pin ticket to workspace');
          process.stdout.write(
            `Pinned ${res.identifier as string} to workspace ${res.workspaceId as string}\n`,
          );
          return;
        }
        default:
          fail(
            `unknown linear subcommand: ${sub ?? '(none)'}\n\n` +
              'usage: orchestra ticket <add|list|rm|pin> …',
          );
      }
    }

    case 'fanout': {
      // #612 — caller + Pause checks BEFORE open / gate / check / deliver act (`deliver --open-only` is `open`).
      if (args[0] === 'open' || args[0] === 'gate' || args[0] === 'check' || args[0] === 'deliver') {
        const held = await fanoutVerbGate(args[0] === 'deliver' && args.includes('--open-only') ? 'open' : args[0], args);
        if (held) {
          if (held.stdout) process.stdout.write(held.stdout);
          if (held.stderr) process.stderr.write(held.stderr);
          exitWith(held.exit);
        }
      }
      // #467 — `fanout deliver` (src/cli/fanout-deliver.ts): store-less gh; exit 0 merged · 2 refused · 1 could-not-check.
      // #479 — `fanout open` / `deliver --open-only` (src/cli/fanout-open.ts): open or reuse the PR at nomination, never merges; same exits.
      const o = await runOpenRoute(args);
      if (o) {
        if (o.error !== undefined) fail(o.error);
        if (o.stdout) process.stdout.write(o.stdout);
        if (o.exit !== 0) exitWith(o.exit);
        return;
      }
      if (args[0] === 'gate') { // #495 — read-only: is the target's PR CI green on the verified head (the verifier's derived checklist)
        const g = await runGate(args.slice(1));
        if (g.error !== undefined) fail(g.error);
        if (g.stdout) process.stdout.write(g.stdout);
        if (g.exit !== 0) exitWith(g.exit);
        return;
      }
      if (args[0] === 'deliver') {
        const d = await runDeliver(args.slice(1));
        if (d.error !== undefined) fail(d.error);
        if (d.stdout) process.stdout.write(d.stdout);
        if (d.exit !== 0) exitWith(d.exit);
        return;
      }
      // #510 — frozen acceptance tests (src/cli/fanout-acceptance.ts): `fanout acceptance freeze|amend|show`; same exits (0 ok · 2 refused · 1 usage/could-not-check).
      // #469 — vague state file + resume (src/cli/fanout-state.ts owns argv, reconcile and the git/gh runner).
      // #515 review M1: a freeze is made on the word of the HOST — a keyed session the host cannot vouch (superseded / unknown / unreachable) freezes nothing; no key = the env id, as for every bus verb.
      if (args[0] === 'acceptance' && args[1] === 'freeze') {
        await settleHostIdentity();
        if (process.env.ORCHESTRA_SESSION_KEY?.trim() && hostIdentity?.source !== 'host') fail('refusing to freeze: the host could not vouch this session (is Orchestra running, and is this the live session of the workspace?). Nothing was frozen.');
      }
      const fanoutDeps: FanoutDeps = { env: process.env, cwd: process.cwd(), runner: fanoutRunner, now: () => new Date().toISOString(), readStdin: () => fs.readFileSync(0, 'utf8') };
      if (args[0] === 'review') { await settleHostIdentity(); fanoutDeps.identity = hostIdentity; } // #588: `fanout review` is the coordinator's, proven by the host's /identity (src/shared/fanout-caller.ts)
      if (args[0] === 'record') { // #589 — `fanout record` is the REVIEWER's: the host's /identity is the caller proof, and a keyed session the host cannot vouch records nothing
        await settleHostIdentity();
        fanoutDeps.identity = hostIdentity;
        if (process.env.ORCHESTRA_SESSION_KEY?.trim() && hostIdentity?.source !== 'host') fail('refusing to record: the host could not vouch this session (is Orchestra running, and is this the live session of the reviewer?). Nothing was recorded.');
      }
      if (args[0] === 'open-point' && !args.includes('--help') && !args.includes('-h')) { // #676 — an implementer's / reviewer's open point (or the coordinator's --decide): the host's /identity is the caller proof; a keyed session the host cannot vouch records nothing
        await settleHostIdentity();
        fanoutDeps.identity = hostIdentity;
        if (process.env.ORCHESTRA_SESSION_KEY?.trim() && hostIdentity?.source !== 'host') fail('refusing to record an open point: the host could not vouch this session (is Orchestra running, and is this the live session of the ticket\'s implementer or reviewer?). Nothing was recorded.');
      }
      if (args[0] === 'choice' && !args.includes('--help') && !args.includes('-h')) { // #641 — the implementer's choice: the host's /identity is the caller proof; a keyed session the host cannot vouch records nothing
        await settleHostIdentity();
        fanoutDeps.identity = hostIdentity;
        if (process.env.ORCHESTRA_SESSION_KEY?.trim() && hostIdentity?.source !== 'host') fail('refusing to record a choice: the host could not vouch this session (is Orchestra running, and is this the live session of the implementer?). Nothing was recorded.');
      }
      if (stateSetNeedsHost(args, process.env)) { await settleHostIdentity(); fanoutDeps.identity = hostIdentity; } // #589: a `--decide` on a seatRecords=on run is the coordinator's, proven by the host
      if (args[0] === 'state' && args[1] === 'set' && args.includes('--run-decision')) { // #587: a run decision is the coordinator's on the word of the HOST (like a freeze): fail closed when it cannot vouch
        await settleHostIdentity();
        fanoutDeps.vouchedCaller = hostIdentity?.source === 'host' ? (process.env.ORCHESTRA_WS_ID || process.env.ORCHESTRA_WS_ID_IDENTITY || '').trim() || null : null;
      }
      if (args[0] === 'run') { // #605 — the Boucle: `fanout run` (src/cli/fanout-run.ts); exit 0 merged · 3 parked ≥1 · 4 paused · 2 refusal · 1 could not run
        if (!args.includes('--scenario') && !args.includes('--help') && !args.includes('-h')) { // #614: the LIVE loop leads on the word of the HOST (a session it cannot vouch leads nothing), like `fanout start`
          await settleHostIdentity();
          if (hostIdentity?.source !== 'host') fail('refusing to run: the host could not vouch this session (is Orchestra running, and is this the live session of the run\'s no-agent workspace? an ORCHESTRA_WS_ID in the env is not proof). Nothing was started.');
          fanoutDeps.vouchedCaller = (process.env.ORCHESTRA_WS_ID || process.env.ORCHESTRA_WS_ID_IDENTITY || '').trim() || null;
          // #823: the loop wakes on new mail — its own reader's highest sequence, read off the bus (a bus that cannot be opened = the plain poll sleep, said once)
          const exitBefore = process.exitCode;
          try {
            const who = fanoutDeps.vouchedCaller; // the host-vouched coordinator: its run is its own id (`fanout run` refuses any other)
            const ri = args.indexOf('--run');
            if (!who || (ri >= 0 && args[ri + 1] !== who)) throw new CliFailure('no vouched coordinator'); // a `--run` that is not the caller is refused by the verb itself
            const { db } = await openBusForVerb();
            const scope = (await import('../main/bus.ts')).ownRunRecipientSql();
            fanoutDeps.mailSeq = mailSeqReader(db, scope, who, who);
            fanoutDeps.mailSince = mailSinceReader(db, scope, who, who);
          } catch (e) { if (!(e instanceof CliFailure)) throw e; process.exitCode = exitBefore; process.stderr.write('fanout run: the bus could not be opened for the wake signal — the loop polls every 60 s\n'); }
        }
        const rr = await runFanoutRun(args.slice(1), fanoutDeps, (body) => request('/fanoutAcceptance', body, { timeoutMs: 600_000 }));
        if (rr.stdout) process.stdout.write(rr.stdout);
        if (rr.code === 1) fail(rr.stderr.trimEnd());
        if (rr.stderr) process.stderr.write(rr.stderr);
        if (rr.code !== 0) throw new CliExit(rr.code);
        return;
      }
      if (args[0] === 'start') { // #587 PR B: launch the implementers of the plan — on the word of the HOST, like a freeze (a session it cannot vouch launches nothing)
        const helpOnly = args.includes('--help') || args.includes('-h'); // a `--help` start is not a start: usage, rc 0, host never asked
        if (!helpOnly) await settleHostIdentity();
        if (!helpOnly && hostIdentity?.source !== 'host') fail('refusing to start: the host could not vouch this session (is Orchestra running, and is this the live session of the workspace? an ORCHESTRA_WS_ID in the env is not proof). Nothing was started.');
        fanoutDeps.vouchedCaller = (process.env.ORCHESTRA_WS_ID || process.env.ORCHESTRA_WS_ID_IDENTITY || '').trim() || null;
        const sr = await runStart(args.slice(1), fanoutDeps, (body) => request('/fanoutAcceptance', body, { timeoutMs: 600_000 }));
        if (sr.stdout) process.stdout.write(sr.stdout);
        if (sr.code === 1) fail(sr.stderr.trimEnd());
        if (sr.stderr) process.stderr.write(sr.stderr);
        if (sr.code !== 0) throw new CliExit(sr.code);
        return;
      }
      if (args[0] === 'contract-plan') { // #733: the plan step re-run for ONE contract — the loop asks, the contract plan agent submits; both on the word of the HOST
        const cpOffline = args.includes('--help') || args.includes('-h') || args.includes('--print');
        if (!cpOffline) await settleHostIdentity();
        fanoutDeps.vouchedCaller = !cpOffline && hostIdentity?.source === 'host' ? (process.env.ORCHESTRA_WS_ID || process.env.ORCHESTRA_WS_ID_IDENTITY || '').trim() || null : null;
        const cp = await runContractPlan(args.slice(1), fanoutDeps, (body) => request('/fanoutAcceptance', body, { timeoutMs: 180_000 }));
        if (cp.stdout) process.stdout.write(cp.stdout);
        if (cp.code === 1) fail(cp.stderr.trimEnd());
        if (cp.stderr) process.stderr.write(cp.stderr);
        if (cp.code !== 0) throw new CliExit(cp.code);
        return;
      }
      if (args[0] === 'plan') { // #604: the plan step — the coordinator asks for it, the plan agent submits; both on the word of the HOST (a session it cannot vouch asks / submits nothing)
        const noHost = args.includes('--help') || args.includes('-h') || args.includes('--print');
        if (!noHost) await settleHostIdentity();
        fanoutDeps.vouchedCaller = !noHost && hostIdentity?.source === 'host' ? (process.env.ORCHESTRA_WS_ID || process.env.ORCHESTRA_WS_ID_IDENTITY || '').trim() || null : null;
        const pr = await runPlan(args.slice(1), fanoutDeps, (body) => request('/fanoutAcceptance', body, { timeoutMs: 180_000 }));
        if (pr.stdout) process.stdout.write(pr.stdout);
        if (pr.code === 1) fail(pr.stderr.trimEnd());
        if (pr.stderr) process.stderr.write(pr.stderr);
        if (pr.code !== 0) throw new CliExit(pr.code);
        return;
      }
      // #554 (review T3 m1): a switch write asks the HOST whether the run owner already spawned — the state alone cannot see a hand-spawned agent not yet recorded.
      const switchRun = args[0] === 'acceptance' ? null : switchVerbRun(args, process.env);
      if (switchRun) {
        try {
          const q = await request('/fanoutAcceptance', { op: 'children', run: switchRun, from: (process.env.ORCHESTRA_WS_ID || process.env.ORCHESTRA_WS_ID_IDENTITY || '').trim() || undefined }, { timeoutMs: 15_000 });
          fanoutDeps.spawned = q.ok && Array.isArray(q.children) ? (q.children as string[]) : null;
        } catch { fanoutDeps.spawned = null; }
      }
      fanoutDeps.isLoopRun = (run) => isLoopRun(run, offlineFanoutLookup()); // #724
      fanoutDeps.worktreeOf = (id) => { const w = readOfflineRecords(appStoreFile()).find((x) => x.id === id)?.worktreePath; return typeof w === 'string' && fs.existsSync(w) ? w : null; }; // #1154
      if ((args[0] === 'nominate' || args[0] === 'status') && !args.includes('--help') && !args.includes('-h')) { // #724 — the member verbs: write the fact + ping the loop (the host vouches for the caller; a keyed session it cannot vouch writes nothing)
        await settleHostIdentity();
        fanoutDeps.identity = hostIdentity;
        if (process.env.ORCHESTRA_SESSION_KEY?.trim() && hostIdentity?.source !== 'host') fail(`refusing to ${args[0]}: the host could not vouch this session (is Orchestra running, and is this the live session of the ticket's agent?). Nothing was recorded.`);
      }
      if (args[0] === 'subagent-model-refused') { // #728 — the member's Agent hook journals the subagent model it denied
        const sr = runSubagentModelRefusedVerb(args.slice(1), fanoutDeps);
        if (sr.stdout) process.stdout.write(sr.stdout);
        if (sr.code === 1) fail(sr.stderr.trimEnd());
        return;
      }
      if (args[0] === 'nominate' || args[0] === 'status') {
        const mr = await runMemberVerb(args[0], args.slice(1), fanoutDeps, fanoutMemberPing);
        if (mr.stdout) process.stdout.write(mr.stdout);
        if (mr.code === 1) fail(mr.stderr.trimEnd());
        if (mr.stderr) process.stderr.write(mr.stderr);
        if (mr.code !== 0) exitWith(mr.code);
        return;
      }
      const r = args[0] === 'acceptance' ? runAcceptance(args.slice(1), fanoutDeps) : args[0] === 'review' ? runReview(args.slice(1), fanoutDeps) : args[0] === 'closeout' ? runCloseout(args.slice(1), fanoutDeps) : args[0] === 'check' ? runCheck(args.slice(1), fanoutDeps) : args[0] === 'record' ? runRecord(args.slice(1), fanoutDeps) : args[0] === 'choice' ? runChoice(args.slice(1), fanoutDeps) : args[0] === 'open-point' ? runOpenPoint(args.slice(1), fanoutDeps) : args[0] === 'audit' ? runAudit(args.slice(1), fanoutDeps) : runFanout(args, fanoutDeps); // #553: closeout is read-only
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.code !== 1 && r.stderr) process.stderr.write(r.stderr); // #486: the "using your parent's run" note rides rc 0/2 too
      if (r.code === 1) fail(r.stderr.trimEnd());
      if (r.code !== 0) throw new CliExit(r.code);
      // #515 — what the state write owes the HOST (spawn the ticket's `accept-` writer / post the freeze status): the state is on disk first, then the app acts.
      for (const call of r.hostCalls ?? []) {
        const ticket = String(call.body.ticket);
        let res: OrchestraResponse;
        try { res = await request(call.route, call.body, { timeoutMs: 180_000 }); } catch (e) { res = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
        if (call.body.op === 'skills') { // #554: best effort — the state is the truth, the skill re-render is a courtesy
          if (!res.ok) process.stderr.write(`note: the host did not re-render the verified-fanout skill (${String(res.error ?? 'refused')}): it follows the switches at the next session start\n`);
          else if (((res.refreshed as string[] | undefined) ?? []).length) process.stdout.write('verified-fanout skill re-rendered from the switches\n');
        } else if (call.body.op === 'review') { // #588
          if (!res.ok) fail(`${ticket}: the reviewer was NOT spawned or woken: ${String(res.error ?? 'the host refused')}\nretry: orchestra fanout review ${ticket}`);
          process.stdout.write(res.action === 'noop' ? `${ticket}: nothing to do — ${String(res.note)}\n` : `${ticket}: ${res.action === 'wake' ? 'woke its reviewer' : res.action === 'replace' ? 'replaced its reviewer with' : 'spawned its reviewer'} ${String(res.name)} (${String(res.id)}) — brief ${String(res.hash).slice(0, 12)}\n`);
        } else if (call.body.op === 'spawn') {
          if (!res.ok) fail(`ticket ${ticket} is registered but its test writer was NOT spawned: ${String(res.error ?? 'the host refused')}\nretry: orchestra fanout acceptance spawn ${ticket}`);
          process.stdout.write(`${ticket}: Orchestra spawned its test writer ${String(res.name)} (${String(res.id)}) — it freezes the tests to the shared acceptance branch\n`);
        } else if (!res.ok) {
          process.stderr.write(`WARNING: ${ticket} is ${call.body.op === 'amended' ? 'amended' : 'frozen'}, but the host did not post the status: ${String(res.error ?? 'refused')} — tell the implementer and verifier yourself (orchestra fanout acceptance show ${ticket} --brief)\n`);
        } else {
          const failed = (res.failed as Array<{ id: string; error: string }> | undefined) ?? [];
          process.stdout.write(`${ticket}: told ${(res.notified as string[] | undefined)?.join(', ') || 'nobody'} (bus status: path + command)\n`);
          if (typeof res.note === 'string') process.stderr.write(`WARNING: ${res.note}\n`);
          for (const f of failed) process.stderr.write(`WARNING: could not tell ${f.id}: ${f.error}\n`);
        }
      }
      return;
    }

    case 'add-repo': {
      const target = args[0];
      if (!target) fail('usage: orchestra repo add <path>');
      // Resolve to an absolute path before sending so the app receives an
      // unambiguous location regardless of the caller's cwd.
      const abs = path.resolve(target);
      const res = await request('/addRepo', { path: abs });
      if (!res.ok) fail(res.error ?? 'failed to add repo');
      // The app nests the added repo under a `repo` key:
      // { ok: true, repo: { path, name, defaultBranch, ... } }.
      const repo = (res.repo as Record<string, unknown> | undefined) ?? {};
      const name = (repo.name as string | undefined) ?? '';
      const repoPath = (repo.path as string | undefined) ?? abs;
      const defaultBranch = (repo.defaultBranch as string | undefined) ?? '';
      process.stdout.write(`Added repo ${name} (${defaultBranch}) at ${repoPath}\n`);
      return;
    }

    case 'delete': {
      const yes = args.includes('--yes') || args.includes('-y');
      const volumes = args.includes('--volumes'); // #696: also remove the NAMED volumes the member's containers mounted
      const id = args.find((a) => a !== '--yes' && a !== '-y' && a !== '--volumes');
      if (!id) fail('usage: orchestra workspace delete <id> [--yes] [--volumes]');
      // Deleting is destructive — it removes the git worktree (not the branch). Require
      // an explicit --yes so a stray `delete <id>` can't tear down a workspace,
      // while staying scriptable (no interactive prompt).
      if (!yes) {
        fail(
          `Refusing to delete workspace ${id} without confirmation.\n` +
            `This removes the git worktree (the branch is kept). Re-run with --yes to proceed:\n` +
            `  orchestra workspace delete ${id} --yes`,
        );
      }
      const res = await request('/deleteWorkspace', { id, ...(volumes ? { removeVolumes: true } : {}) });
      if (!res.ok) fail(res.error ?? 'failed to delete workspace');
      const branch = (res.branch as string | undefined) ?? '';
      process.stdout.write(`Deleted workspace ${res.id as string}${branch ? ` (${branch})` : ''}\n`);
      const docker = res.docker as DockerCleanupReport | undefined;
      if (docker) for (const line of formatCleanupReport(docker)) process.stdout.write(`${line}\n`);
      return;
    }

    case 'accounts':
    case 'repos': {
      // #762: every accounts/repos action is a command; all of them act on the RUNNING app over the socket (`/accountsAdmin`), never on store.json.
      const parsed = parseAccountsArgs(command, args, process.cwd(), os.homedir());
      const printed = parsed.ok
        ? printReply(keyOf(parsed.request.body), (await request('/accountsAdmin', parsed.request.body)) as Record<string, unknown>, parsed.output)
        : printRefusal(parsed.refusal, parsed.output);
      if (printed.stdout) process.stdout.write(`${printed.stdout}\n`);
      if (printed.stderr) process.stderr.write(`${printed.stderr}\n`);
      if (printed.exit !== 0) throw new CliExit(printed.exit);
      return;
    }

    case 'settings':
    case 'account': {
      // #899: settings / account = registry entries called through the host's /call route (#904), with the human's authority; a secret comes from stdin only.
      const done = await runNounCommand(command, args, {
        readStdin: () => fs.readFileSync(0, 'utf8'),
        call: async (method, callArgs, target) => {
          // Same caller rule as the generated grammar: {id, key} vouched by the host per call; neither = a human's shell.
          const id = process.env.ORCHESTRA_WS_ID?.trim();
          const key = process.env[SESSION_KEY_ENV]?.trim();
          const r = await request('/call', {
            ...(id ? { id } : {}),
            ...(key ? { key } : {}),
            method,
            args: callArgs,
            ...(target ? { target } : {}),
          });
          return { ok: r.ok === true, result: r.result, error: typeof r.error === 'string' ? r.error : undefined };
        },
      });
      if (done.stdout) process.stdout.write(`${done.stdout}\n`);
      if (done.stderr) process.stderr.write(`${done.stderr}\n`);
      if (done.exit !== 0) throw new CliExit(done.exit);
      return;
    }

    case 'hostd': {
      // #460: the daemon's lifecycle — never a request to the host (it may not be running: that is what `install` / `start` / `run` are for).
      const r = await runHostdCmd(args);
      if (r.stdout) process.stdout.write(`${r.stdout}\n`);
      if (r.stderr) process.stderr.write(`${r.stderr}\n`);
      if (r.exit !== 0) throw new CliExit(r.exit);
      return;
    }

    case 'feature': { // #1045: reads the store file itself — answers with the host down
      const r = runFeatureCommand(args, { home: journalHome(), now: () => Date.now() });
      if (r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      if (r.exit !== 0) throw new CliExit(r.exit);
      return;
    }

    case 'migrate-account': {
      const id = args[0];
      // `--default` (or a bare `-`) clears the pin → default login. Otherwise the
      // second positional is the target account id.
      const toDefault = args.includes('--default');
      const accountId = toDefault ? '' : args[1];
      if (!id || (!toDefault && !accountId)) {
        fail('usage: orchestra account migrate <id> <accountId|-> (`-` = the default login)');
      }
      const res = await request('/migrateAccount', { id, accountId: accountId ?? '' });
      if (!res.ok) fail(res.error ?? 'failed to migrate account');
      const target = (res.accountId as string | null | undefined) ?? null;
      const label = target ?? 'default login';
      process.stdout.write(`Migrated ${res.id as string} to ${label}\n`);
      return;
    }

    case 'login-url': {
      // Internal: invoked by the xdg-open/open shim inside an account login
      // PTY (see main/cli-shim.ts installLoginBrowserShim). The account id
      // rides on the env the login PTY was spawned with.
      const url = args[0];
      const accountId = process.env.ORCHESTRA_LOGIN_ACCOUNT;
      if (!url) fail('usage: orchestra login-url <url>');
      if (!accountId) fail('ORCHESTRA_LOGIN_ACCOUNT is not set (not inside an account login PTY)');
      const res = await request('/loginUrl', { accountId, url });
      if (!res.ok) fail(res.error ?? 'failed to route login url');
      // Silent on success — this runs behind claude's browser-open, where any
      // stdout would leak into the login TUI.
      return;
    }

    default:
      fail(unknownCommandMessage(command));
  }
}

/**
 * Run the CLI against `argv` (the command + its args, WITHOUT the node/script
 * prefix). On success the process exits 0; `fail()` exits 1 on any error. This
 * is the entry point both the standalone `bin` and the Electron main process
 * (dual-mode: `Orchestra.AppImage cli …`) call, so the CLI logic lives in one
 * place and the shipped AppImage and a raw `node cli.js` behave identically.
 */
export async function runCli(argv: string[]): Promise<void> {
  const emploi = startUse(namesAMachine(argv) ? [] : argv); // #1045: a command is counted here and nowhere else (one sent to a machine counts there)
  try {
    await main(argv);
    emploi.finish(0, 'none');
    await exitAfterFlush(0);
  } catch (err: unknown) {
    emploi.finish(err instanceof CliExit ? err.code : 1, err instanceof CliExit ? 'exit' : err instanceof CliFailure ? 'fail' : 'crash');
    // A CliFailure has ALREADY printed its message and set status 1 — it is the
    // sentinel `fail()` throws so a refusal stops the command even where
    // `process.exit` does not terminate synchronously (see fail's docblock).
    // Re-printing it here would duplicate the error, and falling through to the
    // `process.exit(0)` above is precisely the bug that made every socket-level
    // refusal exit 0 on the packaged build.
    if (err instanceof CliExit) {
      // A verdict that already printed its own message on its own stream —
      // exit with the status it asked for, printing nothing. Flushed first:
      // a NOT-LANDED verdict can run to hundreds of KB and exiting in the same
      // tick as its write truncates it on a pipe (issue #62).
      await exitAfterFlush(err.code);
      return;
    }
    if (err instanceof CliFailure) {
      await exitAfterFlush(1);
      return;
    }
    // An UNEXPECTED error. Not `fail()`: since #62 that only throws, and a
    // throw escaping runCli becomes an unhandled rejection whose exit status
    // is the runtime's, not ours. Write and flush here instead.
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    await exitAfterFlush(1);
  }
}

// Auto-run only as the standalone `bin` (plain Node, `node cli.js …`). When
// this module is bundled into the Electron main process, `runCli()` is called
// explicitly from there instead — and `process.versions.electron` is set, so we
// must NOT also auto-run here (that would fire the CLI on every GUI launch).
//
// The `typeof require` guard keeps this inert under a raw-ESM loader (node
// --test --experimental-strip-types, where `require` is undefined and a bare
// reference would ReferenceError at import) so this module — and its exported
// pure helpers like resolveSelfWorkspaceId — stay unit-testable. Production
// ships as CJS (vite.cli.config.ts formats:['cjs']), where `require` exists and
// this fires exactly as before.
if (
  typeof require !== 'undefined' &&
  !process.versions.electron &&
  require.main === module
) {
  void runCli(process.argv.slice(2));
}
