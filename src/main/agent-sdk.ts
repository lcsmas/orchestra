import { randomUUID } from 'node:crypto';
import { noteErrorRow, noteTurnEnd } from './feature-watch.ts';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import os from 'node:os';
import { applyArtifactEnv, isApiKeyAccount } from '../shared/accounts';
import { accountLaunchEnv } from './account-env-file';
import { attachmentContentBlock } from '../shared/attachments';
// TYPE-ONLY import: erased at compile time, so it emits NO runtime require().
// @anthropic-ai/claude-agent-sdk is a pure-ESM package (type:module, exports
// only ./sdk.mjs, no CJS entry). Because it's externalized, a static value
// import would become `require("…")` in the CJS main bundle and crash Electron
// at boot with ERR_REQUIRE_ESM. The `query` VALUE is loaded via a cached
// dynamic import() instead (see {@link loadSdk}) — the one form Node can use to
// pull ESM from CJS.
import type {
  Query,
  SDKUserMessage,
  PermissionResult,
  RewindFilesResult,
  ElicitationRequest,
  ElicitationResult,
  UserDialogRequest,
  UserDialogResult,
} from '@anthropic-ai/claude-agent-sdk';
import { platform } from './platform';
import { openOnClient, noteParked, noteSettled, parkedRequestIds } from './host-clients';
import { isPackaged } from './native-pin.ts';
import { store } from './store';
import { agentIsCalling } from './call-author.ts';
import { isLocalCommand } from '../shared/wait-judge.ts';
import { getAccountApiCredentials } from './secrets';
import { log, scoped } from './logger';
import { attachmentLabel, openerAmong, opensWithPath, pdfNote, readBy, takeBackOrder, type Waiting } from '../shared/in-flight.ts';
import { decideGateRelease, isProofOfLifeMessage, namedTurnUuids, resultEndsAnotherTurn, shouldRedriveInbox } from '../shared/session-wedge.ts';
import { awaitingCount, readInput, splitAtResult, turnIsHuman, turnUuids, type TurnMessages } from '../shared/turn-messages.ts';
import { resolveLaunchModel } from '../shared/model-defaults.ts';
import { nudgeActive } from '../shared/naming-policy.ts';
import { resolveResumeId, decideRestartGuard } from '../shared/resume-guard.ts';
import { sandboxPausedMessage } from '../shared/sandbox-pause.ts';
import { isRuntimeStale, runtimeServesLikeCurrent } from '../shared/cli-runtime.ts';
import { claudeBinaryVersion, resolveClaudeBinary } from './claude-binary';
import { ensureWorkspaceGitIdentity } from './git-identity';

/** SDK-scoped logger. The structured agent view spans two processes (events are
 *  produced here, folded in the renderer), so attributing a wrong pane to the
 *  producer or the consumer needs a record of what was actually emitted. */
const slog = scoped('sdk');
import {
  installOrchestraHooks,
  workspaceAccount,
  workspaceAccountConfigDir,
  mangleProjectDir,
  delegationBrief,
  createWorkspace,
  resolveWaveRunId,
  ensureTopLevelRun,
  ensureMemberRun,
  ensureRunOpen,
  maybeBumpCoordinatorOnReplacement,
} from './workspaces';
import { getBus, coordinatorGeneration } from './bus.ts';
import { dockerRelaySpecFor } from './docker-relay-switch.ts';
import { memoryCapSpecFor } from './memory-cap-switch.ts';
import { notePauseHumanTurn, pauseRefusalById } from './pause-gate.ts';
import { isPauseRefusal, type PauseOrigin } from '../shared/bus-pause.ts';
import { newSessionDebugLogPath, sweepSessionDebugLogs } from './session-debug-log-fs';
import { forkBranchName } from '../shared/fork-session';
import { withScriptDetails } from './background-task-detail';
import { transcriptToEvents, HISTORY_SEQ_BASE, rewindCutFromTranscript, readSendIds } from '../shared/agent-transcript';
import { scopeSessionsToWorktree, type SessionCandidate } from '../shared/session-discovery';
import {
  isPluginReloadFailure,
  summarizeReload,
  type ReloadResult,
} from '../shared/reload-skills';
import { withCrossSessionInboundPolicy } from '../shared/cross-session-inbound';
import { EFFORT_LEVELS, isEffortCommand } from '../shared/effort-defaults';
import { coalesceWakeOrderInto, isWakeOrder, wakeOrderRuns } from '../shared/bus-wake.ts';
import { rollbackWakeForWithdrawnTurn } from './bus-wake';
import { syncAccountInheritance } from './account-inherit';
import { agentCliBinDir } from './cli-shim';
import { applyAgentTmpEnv } from './agent-tmpdir';
import { getHookSocketPath } from './hooks-server';
import { getEventsDir } from './events-spool';
import {
  reconcileExited,
  settleInterruptedTurn,
  settleErroredTurn,
  fireNeedsInput,
  resumeRunning,
  markLooping,
  markStoppedOnMaxTurns,
  markStoppedOnUsageLimit,
  notifyTurnStart,
} from './activity';
import { makeKeeperSpawn, killKeeper, killKeeperIf, probeKeeper, readTrackedKeeperPid, keeperPidState } from './keeper-client';
import { mintSessionKey } from './session-identity.ts';
import { configureTurnErrorRetry, noteExternalSend, noteTurnError, noteTurnOk } from './turn-error-retry.ts';
import { noteTurnOver, noteTurnResumed, noteTurnStarted, noteTurnStopped, syncHumanWaits } from './human-wait-sources.ts';
import { permissionLine, oneLine, questionLine, type OpenAsk } from '../shared/human-waits-projection.ts';
import { registerSessionKey } from './session-identity-host.ts';
import { SESSION_KEY_ENV } from '../shared/session-identity.ts';
import { BLOC_HTML_ENV } from '../shared/bloc-html-setting.ts';
import { SLACK_LINKED_THREAD_ENV } from '../shared/slack-linked-thread-instruction.ts';
import { linkedThreadKeyOfWorkspace } from './slack-linked-thread.ts';
import { isBlocHtmlEnabled } from './bloc-html-setting.ts';
import { clearScopedMember, memberHasScope } from './scope-stop-host';
import { markPauseHumanTurn, markPauseHumanTurnEnd } from './pause-trap';
import { noteToolDetail } from './hibernation-activity';
import { applyToolEvent, type OpenTool } from '../shared/open-tools.ts';
import { DELIVERY_START_TIMEOUT_MS, registerSdkDelivery, type SdkFirstTurnOutcome } from './sdk-delivery';
import { owesOpeningTask, refusedResumeClearValue } from '../shared/opening-task.ts';
import { classifyTurnMessage, isIntentionalEnd } from '../shared/first-turn.ts';
import { interleaveStartErrors } from '../shared/start-errors.ts';
import { interleaveMemNotices, makeMemNotice, type MemNoticeEntry } from '../shared/mem-notice.ts';
import { readInbox, releaseInboxBlock } from './inbox-tray';
import { clearHibernated } from './hibernation.ts';
import {
  normalizeSdkMessage,
  makePermissionRequest,
  makeUserDialogRequest,
  makeElicitationRequest,
  describeMcpServer,
  firstHttpUrl,
  makeUserMessage,
  makeLocalCommand,
  shouldAutoApprovePermission,
  isBadResumeError,
  stamp,
  foldTaskEventForLiveness,
  hasRunningBackgroundTask,
  type NormalizeContext,
  type SdkMessage,
} from '../shared/agent-events';
import { ASK_USER_QUESTION, buildAskUserQuestionReply, parseAskUserQuestion } from '../shared/ask-user-question';
// Value import (.ts extension required — see the THINKING_TOOL_LABEL note in
// activity.ts): the epoch-SECONDS → epoch-MS conversion for a rate-limit
// notice's `resetsAt`, done in exactly one place on purpose (#74).
import { resetsAtMsFromNotice } from '../shared/usage-resume.ts';
import type { PeerOrigin } from '../shared/peer-messages.ts';
import {
  unreadPrompts,
  normalizePendingPrompts,
  partitionLivePrompts,
  pendingPromptKey,
  type PendingPrompt,
} from '../shared/pending-prompts.ts';
import { isUnacceptedSlackListeningTurn } from './slack-listening-catchup.ts';
import { findOversizedMemoryFiles } from './memory-files.ts';
import { contextWindowFromModelId } from '../shared/memory-size.ts';
import type {
  AgentEffortLevel,
  AgentEvent,
  BackgroundTask,
  AgentQueuedPrompt,
  AgentInitEvent,
  AgentImage,
  AgentMcpServer,
  AgentPermissionMode,
  AgentModelInfo,
  AgentPermissionReply,
  AgentAnswerableEvent,
  AgentAnswerableReply,
  AgentElicitationReply,
  AgentUserDialogReply,
  AgentSessionRewindEvent,
  AgentSkillInfo,
  AgentStopReason,
  RemoteControlState,
  RestartRecord,
  RestartTrigger,
  Workspace,
} from '../shared/types';
import { makeRestartNotice, classifyConsumeTermination } from '../shared/restart-notice.ts';
import { childEnv } from '../shared/child-env.ts';
import { notifyTurnEnd } from './handoff-seam.ts';
import { isDelegating } from '../shared/run-position.ts';
import {
  enabledPluginInstalls,
  firstSentenceOfDescription,
  pluginSkillName,
  pluginSkillRoots,
  type InstalledPlugins,
  type PluginManifest,
  type PluginSettings,
} from '../shared/plugin-skills';
import { isLoopRun } from '../shared/fanout-member';
import { loopMemberSkillsOf } from './loop-member-skills-scan';
import { closeMemberCommands, commandBatchOf, noteMemberCommand } from './member-commands.ts';
import { pollMcpAuth } from './mcp-auth-poll.ts';
import { rememberBuiltinCommands, rememberedBuiltinCommands } from './builtin-commands.ts';

// ─── Structured-agent-view session manager ───────────────────────────────────
//
// One long-lived Claude Agent SDK `query()` per workspace drives the structured
// agent view. This spawns the agent loop as a subprocess through the SDK and
// gets typed, structured messages back (no TUI, no ANSI scraping). We
// normalize each SDK message into Orchestra's own {@link AgentEvent} contract
// (src/shared/agent-events.ts — pure + tested) and broadcast it on the
// `agent:event` channel so the renderer can fold it into a live view.
//
// Design decisions, all grounded in the Phase 0 spike (docs/spikes/
// phase0-sdk-findings.md), which the plan's assumptions defer to:
//   • Multi-turn is STREAMING-INPUT (spike h): one `query()` per session, fed by
//     an async-generator prompt. Each follow-up turn is gated on the prior turn's
//     `result` message so the subprocess stays warm and `canUseTool` fires
//     in-loop. We implement the generator as a hand-rolled queue with a "turn
//     boundary" gate {@link Session.turnGate}.
//   • interrupt() makes the `for await` consume loop THROW (spike d,
//     `error_during_execution`). The loop is wrapped in try/catch and an
//     interrupt is treated as an expected terminal state, not a crash.
//   • Transient API 500s arrive as normal `result` messages with `is_error:true`
//     (spike note 6), NOT thrown — the manager surfaces them and lets the user
//     re-send. (Full auto-retry/backoff is a Phase-6 refinement; here we surface
//     gracefully and keep the session alive.)
//   • Env: the pinned account's CLAUDE_CONFIG_DIR, the hook install and the
//     account-inheritance sync run at session start, so the session behaves
//     like an interactive `claude` in the same worktree.
//
// Lifecycle: lazy — a session starts only when the renderer first sends a turn
// (or explicitly starts one) to a workspace. It stays alive across turns until
// stopped, interrupted, or the workspace is removed.

/** The SDK's `query` factory signature (mirrors the module's export). Declared
 *  locally so nothing here depends on a runtime import of the ESM package. */
type QueryFactory = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Record<string, unknown>;
}) => Query;

/** The SDK's `listSessions` signature (mirrors the module's export). Declared
 *  locally for the same reason as {@link QueryFactory}: no runtime import of
 *  the ESM package leaks into this CJS module's type graph.
 *
 *  NOTE the option bag has NO `configDir` — session discovery reads
 *  `process.env.CLAUDE_CONFIG_DIR` instead. See {@link withAccountConfigDir}. */
type ListSessionsFn = (options?: {
  dir?: string;
  limit?: number;
  offset?: number;
  includeWorktrees?: boolean;
  includeProgrammatic?: boolean;
}) => Promise<SessionCandidate[]>;

/** The SDK's `forkSession` signature (mirrors the module's export). Declared
 *  locally for the same reason as {@link QueryFactory}. Like `listSessions` the
 *  option bag has NO `configDir` — it resolves the Claude home from
 *  `process.env.CLAUDE_CONFIG_DIR`, so calls are wrapped in
 *  {@link withAccountConfigDir}. */
type ForkSessionFn = (
  sessionId: string,
  options?: { dir?: string; upToMessageId?: string; title?: string },
) => Promise<{ sessionId: string }>;

/** Cached dynamic import of the pure-ESM SDK. `import()` is the only construct
 *  that can pull an ESM package from this CJS bundle; a static import would
 *  compile to `require()` and crash Electron at boot (ERR_REQUIRE_ESM). Cached
 *  so the subprocess-heavy module loads exactly once. */
let sdkModule: {
  query: QueryFactory;
  listSessions: ListSessionsFn;
  forkSession: ForkSessionFn;
} | null = null;
async function loadSdk(): Promise<{
  query: QueryFactory;
  listSessions: ListSessionsFn;
  forkSession: ForkSessionFn;
}> {
  if (!sdkModule) {
    sdkModule = (await import('@anthropic-ai/claude-agent-sdk')) as unknown as {
      query: QueryFactory;
      listSessions: ListSessionsFn;
      forkSession: ForkSessionFn;
    };
  }
  return sdkModule;
}

/** Test seam: override the SDK's `forkSession` so unit/e2e tests can exercise
 *  the fork wiring without a real transcript on disk. */
let forkSessionOverride: ForkSessionFn | null = null;
export function __setForkSessionForTests(fn: ForkSessionFn | null): void {
  forkSessionOverride = fn;
}

/** Test seam: override the SDK's `listSessions` (so unit tests can exercise the
 *  discovery/fallback logic without a real `~/.claude` on disk). */
let listSessionsOverride: ListSessionsFn | null = null;
export function __setListSessionsForTests(fn: ListSessionsFn | null): void {
  listSessionsOverride = fn;
}

/** Test seam: override the SDK `query` factory (so e2e/tests can inject a fake
 *  that yields canned SDK messages without spawning a real `claude`). When set,
 *  {@link ensureSession} uses it instead of the dynamically-imported real one. */
let queryOverride: QueryFactory | null = null;
export function __setQueryFactoryForTests(factory: QueryFactory | null): void {
  queryOverride = factory;
}

/** Test seam: observe {@link sdkStop}'s D3 fall-through kill without a real
 *  keeper. A queryOverride rig has no keeper daemon, so the real
 *  {@link killKeeper} is a no-op there — this lets a rig assert WHETHER the
 *  no-first-result branch fired (the decision S3 makes), separately from the
 *  real-keeper harness that proves `killKeeper` actually terminates the pids.
 *  Null (the default) uses the real `killKeeper`. Only sdkStop's teardown kill
 *  reads this override — other killKeeper sites keep the real one. */
let killKeeperOverride: ((wsId: string) => Promise<void>) | null = null;
export function __setKillKeeperForTests(fn: ((wsId: string) => Promise<void>) | null): void {
  killKeeperOverride = fn;
}

interface Session {
  wsId: string;
  q: Query;
  /** The seq/clock cursor threaded through every normalize call for this
   *  session, so events carry a monotonic seq. */
  ctx: NormalizeContext;
  /** Pending user turns not yet yielded to the SDK. The async-generator prompt
   *  drains this; {@link Session.pump} wakes it when a new turn arrives. */
  queue: SDKUserMessage[];
  /** #1214: messages sent and not yet read (no frame named their uuid), in order — the tray. Some are still in `queue`,
   *  the CLI holds the others (`handed`). */
  waiting: WaitingEntry[];
  /** > 0 while an edit / cancel takes messages back: {@link promptStream} hands nothing, so their order holds. */
  holdHanding: number;
  /** Edits and cancels of one session run one after the other. */
  queueOps: Promise<unknown>;
  /** Uuids the CLI has said it received (`command_lifecycle queued`): a take-back before that finds nothing. */
  cliReceived: Set<string>;
  /** Uuids Orchestra is taking back itself: their `cancelled` lifecycle frame is not news. */
  takingBack: Set<string>;
  /** The running turn already has the message that opened it: a later read is mid-turn (no rewind target). */
  turnHasOpener: boolean;
  /** Set only by {@link __detachSessionForTests}: a quit app handles no more frames. */
  detached?: boolean;
  /** Every uuid a CLI frame has named: a late restore must not list a message read meanwhile. */
  namedUuids: Set<string>;
  /** #1216: the reattach putting back what the CLI holds ({@link restoreHanded}). */
  restoring?: Promise<void>;
  /** #252 fleet PAUSE: queue entries the HUMAN typed (composer / Send now / toolbar). While the
   *  session's run is paused {@link promptStream} drains only these; AUTO turns wait for the lift.
   *  Pruned in emitQueueUpdate. */
  humanTurns: Set<string>;
  /** #1135: queued prompts that answer the agent (a person's); and whether the running turn is a built-in command's. */
  answerTurns: Set<string>;
  localTurn: boolean;
  /** Resolver for the generator's current await — called to hand it the next
   *  queued message (or signal shutdown). */
  pump: (() => void) | null;
  /** Resolves when the in-flight turn's `result` message is observed, so the
   *  generator gates the next turn on turn completion (spike h). Null between
   *  turns. */
  turnGate: (() => void) | null;
  /** Parked `canUseTool` calls keyed by requestId; the renderer resolves each
   *  via {@link permissionReply}. */
  pending: Map<string, (result: PermissionResult) => void>;
  /** #339: the ORIGINAL input of each parked AskUserQuestion, so a reply built away from the renderer (the Accès mobile phone)
   *  uses the same builder on the same input as the desktop card. Cleared with its `pending` entry. */
  pendingAsks: Map<string, Record<string, unknown>>;
  /** #337 review: every parked answerable's request event, keyed `<kind>:<requestId>` — the AUTHORITATIVE « what is the agent
   *  waiting on » for a surface that was not listening when it was asked (the phone). Entries leave with their settle. */
  liveAnswerables: Map<string, AgentAnswerableEvent>;
  /** Parked `onUserDialog` calls keyed by requestId (#21); the renderer
   *  resolves each via {@link sdkAnswerableReply} with kind 'user-dialog'.
   *  A SEPARATE map from {@link Session.pending} — the SDK issues requestIds
   *  per control-request channel, so an id can be live in two maps at once and
   *  a single shared map would let one answer settle the wrong callback. */
  pendingDialogs: Map<string, (result: UserDialogResult) => void>;
  /** Parked `onElicitation` calls keyed by requestId (#21); resolved via
   *  {@link sdkAnswerableReply} with kind 'elicitation'. Separate map for the
   *  same reason as {@link Session.pendingDialogs}. */
  pendingElicitations: Map<string, (result: ElicitationResult) => void>;
  /** Set once stop()/removal is requested so the generator ends cleanly. */
  stopping: boolean;
  /** The live permission mode, echoed into new-turn behavior. */
  permissionMode: AgentPermissionMode;
  /** The SDK session id last persisted to `ws.sdkSessionId`, to avoid rewriting
   *  the store on every message (the id is stable across a session's turns). */
  persistedSessionId?: string;
  /** Background tasks this session owns, folded from its `task` events (same fold as
   *  the panel). Session-scoped so it dies with the CLI; read by the hibernation sweep. */
  bgTasks: Record<string, BackgroundTask>;
  /** `tool_use` blocks of the CURRENT turn that have no `tool_result` yet (toolUseId → what it is): the hook-independent answer to "which calls did a Pause interrupt" — read by
   *  `sdkPauseActivity` for the Bilan de pause (#255 review M2). Cleared at the turn boundary; bounded. */
  openToolUses: Map<string, OpenTool>;
  /** Set by sdkStop when the idle-hibernate sweep stops THIS session; read by consume()'s catch. */
  hibernating?: boolean;
  /** Last Remote Control state emitted for this session, so a fresh `ensureSession`
   *  (e.g. after the view re-mounts and re-sends) can re-broadcast it and the
   *  toggle survives. Undefined until the user first enables it. */
  remoteControl?: RemoteControlState;
  /** Output from `!command` bash-mode runs (composer bash mode) not yet handed to
   *  the model. Parity with Claude Code: a local command runs immediately and its
   *  command+output are added to the conversation as CONTEXT, seen by the agent on
   *  its NEXT real turn (never a turn of their own). {@link sdkSend} drains this and
   *  prepends it (as `<local-command-stdout>` blocks) to the next user message. */
  pendingLocalContext: string[];
  /** Epoch ms of the last message observed on the SDK stream for this session,
   *  and the id of the turn the gate is currently held for (issue #90).
   *
   *  ## Why a PROGRESS stamp and not an elapsed-time bound
   *
   *  `session.turnGate` is released on the normal path in exactly ONE place —
   *  {@link consume}'s `msg.type === 'result'` branch. A turn that is yielded
   *  but whose stream never produces a `result` therefore parks
   *  {@link promptStream} at `await turnInFlight` FOREVER: `session.pump` is
   *  null (the generator is at the gate, not the pump), so every later
   *  `sdkSend` push is a no-op wake, every `sdkDeliverConfirmed` times out and
   *  is withdrawn unstarted, and the messages park in the durable inbox — which
   *  only drains on a turn that can never start. That is the self-sustaining
   *  freeze issue #90 exists to kill; both 2026-08-25 field captures match it
   *  observable-for-observable (see docs/research/issue-90-session-wedge.md).
   *
   *  The bound is on PROGRESS, never on elapsed time, and that distinction is
   *  load-bearing rather than stylistic. A wall-clock bound cannot tell a DEAD
   *  turn from a SLOW-BUT-LIVE one — they look identical to a timer — so it
   *  would cut off exactly the legitimate long turn (a full build, a test
   *  suite, a headless E2E boot) that this codebase runs constantly. Issue #62
   *  shipped precisely that mistake in a different subsystem and made a live
   *  reader truncate at the byte-identical length of the original bug. So the
   *  stamp is refreshed by EVERY stream message, and the gate is only ever
   *  force-released after a long silence with no stream activity at all — a
   *  turn that is still emitting is never touched, however long it runs. */
  lastStreamAt: number;
  /** REAL-STREAM progress clock (issue #174 clock-pollution) — bumped ONLY by a
   *  message actually arriving on the SDK stream (consume()'s per-message stamp),
   *  NEVER by `promptStream` arming a turn.
   *
   *  ## Why this is separate from `lastStreamAt`
   *
   *  `lastStreamAt` is reset at BOTH real stream output AND turn-ARM time
   *  (promptStream, just before `yield`) — the arm reset is correct for the
   *  gate-release watchdog (`decideGateRelease`), which must not release a
   *  freshly-armed healthy turn. But the BOOT-WEDGE detector (`decideBootWedge`)
   *  needs a clock that turn-arming cannot touch: a boot-wedged session
   *  (`firstMessageSeen === false`) that keeps receiving bus-wake DELIVERIES has
   *  a new turn armed on each one → `lastStreamAt` reset → the boot-wedge silence
   *  window never elapses, so the wedge never self-heals (field 2026-09-21, ws
   *  1a9ffb75 + ba1040aa: repeated wake, zero self-heal). Keying the boot-wedge
   *  clock on THIS field — which only real CLI output resets — closes that hole
   *  without weakening the gate-release path. Stamped at spawn like `lastStreamAt`
   *  so a boot that never emits ages from spawn. */
  lastStreamMessageAt: number;
  /** PROOF OF LIFE (issue #174): set true the first time ANY message lands on
   *  this session's SDK stream — the one observable that proves the CLI got past
   *  session init and started consuming its opening turn.
   *
   *  A burst-spawned child on a heavy repo can wedge in CLI init
   *  (`getContextUsage` times out) BEFORE it ever consumes the spawn's opening
   *  prompt. That turn is accepted by `promptStream` (shifted off the queue,
   *  gate armed, yielded) but the CLI never processes it, so consume() never
   *  runs and `firstMessageSeen` stays false forever. The boot-wedge watchdog
   *  (`decideBootWedge`) keys on exactly this — false + silent-for-the-window =
   *  wedged — and NEVER on "a pending prompt is live" (the #174 recovery guard's
   *  false positive: the wedged session HELD live prompts, reading as alive).
   *
   *  Set inside consume()'s loop, not at session start: session start only
   *  proves the subprocess spawned, which a wedged one also did. Only a message
   *  on the stream proves it got past init. */
  firstMessageSeen: boolean;
  /** The `uuid` of the turn {@link Session.turnGate} is currently held for — the
   *  identity of the turn: its first message, stable while others join it — so
   *  a force-release can prove it is releasing the turn it observed going
   *  silent rather than a later, healthy one that reused the gate slot. Null
   *  whenever no turn is in flight. */
  gateTurnUuid: string | null;
  /** #1212: EVERY message the held turn is for (`gateTurnUuid` is one of them). Empty when no turn is held. */
  gateTurnMessages: TurnMessages;
  /** #252 D1b (round-2 F3): the turn the gate is held for contains a HUMAN-typed prompt (any message of the set). Set/cleared WITH `gateTurnUuid` — `humanTurns` itself is pruned to the queue at
   *  every `emitQueueUpdate` (the entry has left it by the time the gate opens), so it cannot answer "is the turn in flight human". */
  gateTurnHuman: boolean;
  /** #789: the text of the turn last handed to the SDK — what the host re-sends when a transient API error ended it. */
  lastTurnInput?: string;
  /** #747: when this session handed a turn to the CLI (`promptStream`'s yield; #1212: or when the running turn READ a later message) / when that turn's `result` landed (`releaseTurnGate`) — the host's OWN knowledge of a turn, independent of the hook spool (`sdkTurnClock`). */
  turnStartedAt: number | null;
  turnEndedAt: number | null;
  /** Set by {@link sdkInterrupt} just before calling the SDK's `interrupt()`, so
   *  the consume loop's catch can label the resulting throw "interrupted" from
   *  OUR OWN action instead of pattern-matching /abort/ against arbitrary error
   *  text (which relabeled genuine crashes as interrupts). */
  interruptRequested?: boolean;
  /** #1215: the Ctrl/Cmd+Enter message handed to a turn already running. With no tool to background, the CLI cuts the reply being
   *  written: that turn ends `error_during_execution` without naming it. Cleared at every result. */
  readNowUuid?: string;
  /** #1215: that message's text — what the #789 retry re-sends if this turn errors, never the prompt it superseded. Cleared with the turn. */
  readNowInput?: string;
  /** Latched when a `rate-limit` notice is seen during the CURRENT turn (#74),
   *  carrying the reset time in epoch MS (null = reported without one).
   *
   *  A latch is needed because the two structural signals arrive at DIFFERENT
   *  points and neither alone says "the turn died of this": the SDK's
   *  `rate_limit_event` lands mid-turn (and also fires for a mere
   *  `allowed_warning`, which must NOT pause anything), while the fact that
   *  the turn actually ENDED only becomes known at `turn-end`. So the notice
   *  records the evidence and `turn-end` decides. Cleared at every turn
   *  boundary, so a limit hit on one turn can never mark a later, healthy turn
   *  as limit-killed. */
  rateLimitHit?: { resetsAtMs: number | null };
  /** The last few user texts sdkSend fed the generator, so emitFrom can drop a
   *  hypothetical stream replay of a LOCALLY-sent prompt (the spike says the
   *  stream never replays them; this is the belt-and-braces for a future SDK
   *  that does). Externally-originated user text (Remote Control, channel) is
   *  never in here and always renders. */
  recentEchoes: string[];
  /** Set once the oversized-memory warning has been emitted for this session.
   *  The CLI re-sends `system/init` at the start of EVERY request, so without
   *  this the banner would re-announce on every turn — the same noise that got
   *  per-init MCP notices rejected (see the init branch in agent-events.ts). */
  memoryWarned?: boolean;
  /** Protocol capabilities the CLI advertised on `system/init`, so control
   *  requests can be feature-detected instead of assumed. Measured at CLI
   *  2.1.241: `["interrupt_receipt_v1","interrupt_cancel_queued_v1",
   *  "msg_lifecycle_v1"]`. Undefined until the first init lands — treat that
   *  as "no capabilities", never as "assume supported". */
  capabilities?: string[];
  /** `session/init`'s `slash_commands`, latched like `capabilities` — the phone's `/` menu reads it (sdkSlashCommands). */
  slashCommands?: string[];
  /** Last effort read from the CLI ({@link refreshAppliedEffort}); null = the model takes none. */
  appliedEffort?: AgentEffortLevel | null;
  /** Reads started, so an overtaken one is dropped. */
  effortReads?: number;
  /** `claude_code_version` from the latest `system/init`. The process keeps the
   *  binary it was spawned from (keeper survives app restarts), so this can lag
   *  the `claude` on PATH — see {@link sdkListModels}. */
  cliVersion?: string;
  /** Set by {@link sdkClear}: the user cleared the conversation, so the dying
   *  session's tail events (interrupt error, synthetic turn-end, stray stream
   *  messages) must NOT be emitted — they'd land AFTER the `session/clear`
   *  reset and dirty the fresh transcript. */
  cleared?: boolean;
  /** Set by {@link sdkRestart} JUST BEFORE it tears the session down for an
   *  INTENTIONAL restart (issue #148). The teardown makes the keeper synthesize
   *  an `exit(-1)`, thrown by the SDK as `Claude Code process exited with code
   *  -1`; the consume-loop catch reads THIS marker to render a neutral restart
   *  row instead of the red error box. The DISCRIMINATOR is this explicit flag,
   *  never the exit code or timing (a genuine crash exits -1 too, with the flag
   *  UNSET → the error box still renders). Carries the trigger so the row's
   *  detail names the producer. */
  restartRequested?: RestartTrigger;
  /** Pending boot-stall check armed with the opening turn (see scheduleBootStallCheck). */
  bootStallTimer?: ReturnType<typeof setTimeout>;
  /** Inbox blocks (by trimmed text) whose #124-D4 turn-boundary re-drive is
   *  IN FLIGHT — dispatched via `releaseInboxBlock` but not yet reflected in
   *  `session.queue`. `session.queue.length` stays 0 in the delivery-start
   *  window between the fire-and-forget dispatch and the new turn's queue push,
   *  so a SECOND `result` in that window would re-dispatch the SAME block and
   *  deliver it as two turns. Guarding on this set makes the re-drive
   *  at-most-once per block until its delivery settles. */
  inboxRedriveInFlight: Set<string>;
  /** #227 — the retained opening task this session was handed ahead of its first send; cleared once its first message lands
   *  (delivered) or the session dies before one (unwound: the brief is owed again). */
  openingBrief?: string;
  /** #227 — the opening task this session was CREATED owing (snapshot taken before `consume` can run, so a fast CLI's init cannot
   *  retire the "owed" state before the first send claims it). */
  owedBrief?: string;
  /** How the claimed brief's FIRST TURN went (#227 D7): unset while undecided; 'ok' at the first non-error output; 'failed' on an errored turn
   *  (unwound: owed again). Init alone decides nothing — a bad --model / no auth inits, then errors. */
  briefOutcome?: 'ok' | 'failed';
  /** #230 — the id this session RESUMED when it came from a terminal-transcript ADOPTION (not from a session that ever ran); see consume. */
  adoptedResume?: string;
  /** #227 D7 — `sdkAwaitFirstTurn` callers waiting for this session's first turn outcome. */
  turnWaiters: Array<(o: SdkFirstTurnOutcome) => void>;
  turnSettled?: boolean;
  /** #227 F2/F5 — pending while the claimant queues the brief: every other send waits, so the brief is FIRST and never twice. */
  briefGate?: Promise<void>;
  /** The claimed brief's turn uuid — what a same-text duplicate send (Restart racing a composer send) is answered with. */
  briefUuid?: string;
  /** When this session object was created; start errors older than it are stale once it produces healthy output (#227 F7). */
  createdAt: number;
  /** True once the CLI produced its first NON-ERROR output on this session (#227 F7). */
  firstOutputSeen?: boolean;
  /** True once ANY `result` message has been seen on this query's stream (D3).
   *
   *  The SDK ends stdin only after the prompt iterator finishes AND its
   *  `waitForFirstResult()` resolves; `interrupt()` is a control request the CLI
   *  does not service before init completes. So a graceful {@link sdkStop} on a
   *  CLI that has never produced a `result` reaches the keeper with NOTHING —
   *  no `stdinEnd`, no `kill` — and the CLI lives on inside a since-removed
   *  worktree until its own ~600 s deadline (measured: 26/26 of the exit-1
   *  cluster). Current master's bounded interrupt (STOP_INTERRUPT_TIMEOUT_MS)
   *  closes the interrupt-HANGS case after 5 s; this flag lets {@link sdkStop}
   *  kill IMMEDIATELY when no result was ever seen (and covers the case where
   *  interrupt resolves fast but the CLI never serviced it). Set in consume()'s
   *  `result` branch; a fresh session starts `false`. */
  sawResult: boolean;
  /** #252 D1b: a CLI-started turn (no app-yielded turn in flight) was already reported to the pause
   *  observer — once per turn, reset at its `result`. */
  unexplainedTurnSeen?: boolean;
  /** #1136: a CLI-started turn's first MAIN-thread message was seen (a background sub-agent's sets only the flag above). */
  mainTurnSeen?: boolean;
  /** #1078: the CLI has named the sent message a frame answers; and, while consume() handles one, the `result` ends another turn than the gated one. */
  cliNamesTurns?: boolean;
  resultOfAnotherTurn?: boolean;
}

/** Silence after a turn is armed, with no proof of life, before the workspace
 *  shows "la CLI ne répond pas" (a healthy metarepo boot is ~3 s, p90 ~10 s). */
export const BOOT_STALL_NOTICE_MS = 30_000;

function scheduleBootStallCheck(session: Session, armedAt: number): void {
  if (session.bootStallTimer) clearTimeout(session.bootStallTimer);
  session.bootStallTimer = setTimeout(() => {
    session.bootStallTimer = undefined;
    if (sessions.get(session.wsId) !== session || session.stopping) return;
    if (session.firstMessageSeen || session.turnGate === null) return;
    log.warn(`agent-sdk: ${session.wsId} — no proof of life ${BOOT_STALL_NOTICE_MS / 1000}s after the turn was sent`);
    void persistWorkspacePatch(session.wsId, { bootStallSince: armedAt });
  }, BOOT_STALL_NOTICE_MS);
  session.bootStallTimer.unref?.();
}

/** Drop the boot-stall timer and, if the flag is up, clear it (proof of life
 *  arrived, or the session is going away). */
function clearBootStall(session: Session): void {
  if (session.bootStallTimer) {
    clearTimeout(session.bootStallTimer);
    session.bootStallTimer = undefined;
  }
  // A late-unwinding predecessor must not clear its successor's flag.
  const owner = sessions.get(session.wsId);
  if (owner && owner !== session) return;
  if (store.getWorkspace(session.wsId)?.bootStallSince != null) {
    void persistWorkspacePatch(session.wsId, { bootStallSince: null });
  }
}

const sessions = new Map<string, Session>();

/** #227 D7 — the settled first-turn outcome of each workspace's most recent session, so a waiter arriving after a fast failure still learns it. */
const turnOutcomes = new Map<string, SdkFirstTurnOutcome>();

function settleTurn(session: Session, outcome: SdkFirstTurnOutcome): void {
  if (session.turnSettled) return;
  session.turnSettled = true;
  // Identity guard (the D2 class): a predecessor's late settle must not overwrite a live successor's outcome.
  const cur = sessions.get(session.wsId);
  if (!cur || cur === session) turnOutcomes.set(session.wsId, outcome);
  for (const w of session.turnWaiters.splice(0)) w(outcome);
}

/** Resolve when the workspace's session settles its first turn (non-error output / errored turn / death first) or `timeoutMs` passes (#227 D7). */
export function sdkAwaitFirstTurn(wsId: string, timeoutMs: number): Promise<SdkFirstTurnOutcome> {
  const session = sessions.get(wsId);
  if (!session || session.turnSettled) return Promise.resolve(turnOutcomes.get(wsId) ?? { state: 'unknown' });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const i = session.turnWaiters.indexOf(waiter);
      if (i >= 0) session.turnWaiters.splice(i, 1);
      resolve({ state: 'timeout' });
    }, timeoutMs);
    const waiter = (o: SdkFirstTurnOutcome) => {
      clearTimeout(timer);
      resolve(o);
    };
    session.turnWaiters.push(waiter);
  });
}

/** Per-workspace event cursors, kept ALIVE across session teardown.
 *
 *  `seq` is not just gap-detection bookkeeping: every RenderMessage id the fold
 *  mints is derived from it (`user:<seq>`, `error:<seq>`, `notice:<seq>`,
 *  `<sessionId>:<seq>:<index>`), and those ids are the renderer's React keys,
 *  measured-height cache keys and scroll-anchor keys.
 *
 *  A Session object dies on every teardown — hibernation sweep, `sdkStop`, a
 *  crashed subprocess — while the RENDERER's folded transcript survives (it is
 *  store state, not pane state). Minting a fresh `{seq: 0}` per Session
 *  therefore restarted id numbering in the middle of a transcript that still
 *  held the earlier rows: waking a hibernated workspace and sending one message
 *  produced a second `user:0` at the bottom of a list whose top was already
 *  `user:0`. `AgentView`'s anchor lookup resolves an id to its FIRST
 *  occurrence, so scrolling up a little from the bottom jumped to the very
 *  beginning of the transcript.
 *
 *  Keeping ONE cursor per workspace for the app's lifetime makes seq monotonic
 *  across session restarts, so ids stay unique for as long as the transcript
 *  they key does. It is never reset — not even on `sdkClear`: reuse only ever
 *  risks collisions, and a monotonic counter also makes the renderer's
 *  `lastSeq` gap detection meaningful across a restart. */
const seqCursors = new Map<string, NormalizeContext>();

/** The (monotonic, never-reset) event cursor for a workspace. */
function cursorFor(wsId: string): NormalizeContext {
  let ctx = seqCursors.get(wsId);
  if (!ctx) {
    ctx = { seq: 0 };
    seqCursors.set(wsId, ctx);
  }
  return ctx;
}

/** Broadcast one normalized event to the renderer. */
function emit(wsId: string, event: AgentEvent): void {
  // Single choke point for the whole structured-view event stream. Tracing here
  // gives an exact, ordered record of what the renderer's fold was fed — which
  // is the only way to tell a BACKEND bug (never emitted) from a RENDERER bug
  // (emitted, mis-folded) when the agent pane shows something wrong. Those two
  // are otherwise indistinguishable from the UI, and they live in different
  // processes. Errors are always logged: they are low-volume and load-bearing.
  if (event.type === 'error') {
    slog.warn(
      `emit error event ws=${wsId} seq=${event.seq}: ${(event as { message?: string }).message ?? ''}`,
    );
  } else if (slog.traceEnabled()) {
    slog.trace(`emit ${event.type} ws=${wsId} seq=${(event as { seq?: number }).seq ?? '?'}`);
  }
  // #1048: how the turn ended, for a Veille's come-back and a resume's « goes on ».
  // A CLI that dies mid-turn reads `interrupted` like a human's Stop: only an interrupt or a stop that was asked for is one.
  if (event.type === 'turn-end') noteTurnEnd(wsId, !event.isError ? (event.stopReason === 'interrupted' ? 'interrupted' : 'ok') : sessions.get(wsId)?.interruptRequested || sessions.get(wsId)?.stopping ? 'interrupted' : 'error');
  else if (event.type === 'error' && !event.willRetry) noteErrorRow(wsId);
  platform.broadcast('agent:event', wsId, event);
}

/** #1135: what the wait judge watches of a session. `agentMessage` = the turn's final text; `superseded` = a newer turn is already pending. */
export interface TurnWatcher {
  humanWrote(wsId: string, text: string): void;
  turnStarted(wsId: string): void;
  turnEnded(wsId: string, turn: { agentMessage: string; superseded: boolean; answerQueued: boolean }): void;
}
let turnWatcher: TurnWatcher | null = null;
export function setTurnWatcher(watcher: TurnWatcher | null): void {
  turnWatcher = watcher;
}
/** A person answered `wsId` (composer, phone, Slack, the usage-limit queue): not an agent's `agent send`, not a built-in command. */
export function noteHumanAnswer(wsId: string, text: string): boolean {
  if (agentIsCalling() || isLocalCommand(text)) return false;
  turnWatcher?.humanWrote(wsId, text);
  return true;
}

function stampTurnEnd(wsId: string): void {
  const ws = store.getWorkspace(wsId);
  if (ws) void store.upsertWorkspace({ ...ws, lastTurnEndAt: Date.now() });
}

/** Normalize an SDK message and broadcast every event it produces. The sidebar status dot is driven by
 *  this session's own spool hooks (`ORCHESTRA_WS_ID`, see buildSdkEnv) and the tailer, never from here. */
function emitFrom(session: Session, msg: SdkMessage): AgentEvent[] {
  const emitted: AgentEvent[] = []; // what actually reached the view (consume reads the error row the normalizer already rendered — #227 D7)
  // A cleared session's tail must stay silent — the transcript was reset.
  if (session.cleared) return emitted;
  if (msg.type === 'system' && msg.subtype === 'init' && typeof msg.claude_code_version === 'string') {
    session.cliVersion = msg.claude_code_version;
  }
  for (const ev of normalizeSdkMessage(msg, session.ctx)) {
    // Drop a stream replay of a LOCALLY-sent prompt: sdkSend already echoed it
    // (the transcript's record), so re-rendering it would duplicate the bubble.
    // Normalize only surfaces stream user TEXT for externally-originated turns
    // (Remote Control, channel, CLI-injected) — this guard is for the case
    // where a future SDK starts replaying local input too.
    if (ev.type === 'user-message' && !ev.origin) {
      const i = session.recentEchoes.indexOf(ev.text);
      if (i !== -1) {
        session.recentEchoes.splice(i, 1);
        continue;
      }
    }
    // A USER-requested interrupt ends the turn with an `is_error` result
    // (subtype error_during_execution) whose normalized error read "agent turn
    // errored (error_during_execution)" — a red banner for the routine mechanics
    // of the stop the user just asked for. The stream's own interrupt marker
    // (rendered as an `interrupted` notice) is the transcript's record, so drop
    // the redundant error. A genuine EDE crash (no interrupt requested) still
    // renders; the flag resets at the result boundary in consume().
    if (
      ev.type === 'error' &&
      session.interruptRequested &&
      /error_during_execution|ede_diagnostic/i.test(ev.message)
    ) {
      continue;
    }
    emit(session.wsId, ev);
    emitted.push(ev);
    noteMemberCommand(session, session.wsId, ev, commandBatchOf(msg)); // #1156: what a Boucle member's shell commands cost
    // Loop tracking: the SDK path is the only one that sees a tool call's full
    // INPUT, so it alone can catch `ScheduleWakeup({stop: true})` — the /loop
    // skill's own termination. The SET side ('ScheduleWakeup' fired at all)
    // rides the shared `pretool` chokepoint in activity.ts, which this event
    // also reaches via the spool; markLooping is idempotent (the loop flag is
    // a store field with its own no-change guard), so the paths can overlap safely.
    if (ev.type === 'tool-use' && ev.name === 'ScheduleWakeup') {
      void markLooping(session.wsId, ev.input?.stop !== true);
    }
    // #255 (review M2): remember WHAT the call is (the Bash command…) so a Pause interrupting it can name it in the Bilan de pause — the hook's `pretool` carries only the tool name.
    if (ev.type === 'tool-use') noteToolDetail(session.wsId, ev.toolUseId, applyToolEvent(session.openToolUses, ev));
    else applyToolEvent(session.openToolUses, ev);
    // ── #69: the turn-limit REASON ──
    // MEASURED (docs/research/issue-69-maxturns-findings.md, third correction):
    // a turn that dies on `error_max_turns` is the ONLY thing #69 actually
    // reports, and the SDK's own shell hooks carry no reason field at all
    // (8 consecutive exhaustions wrote NO reason anywhere, leaving only the
    // [WARN] in the app log — verbatim the bug in the issue). Written here:
    // a store field with its own no-change guard (`setStatus` returns
    // `changed:false` when neither status nor reason moved).
    //
    // Note this is the BENIGN, self-recovering exhaustion — the queue keeps
    // being consumed (measured: 4 of 4 prompts ran, alternating exhaust/
    // succeed). Nothing is being recovered here; the human is being TOLD.
    if (ev.type === 'turn-end' && ev.stopReason === 'max_turns') {
      void markStoppedOnMaxTurns(session.wsId);
      noteTurnStopped(session.wsId, 'max_turns');
    }
    // ── #74: latch a usage-limit REJECTION seen during this turn ──
    // Structural only: `ev.rejected` is the SDK's own
    // `rate_limit_info.status === 'rejected'` (or a 429 turn result) carried
    // through normalization. An `allowed_warning` notice shares this same
    // `kind` and is excluded here by that bit alone — never by its prose,
    // which is UI copy and free to change.
    //
    // Latched rather than acted on immediately because a rejection mid-turn
    // does not by itself mean the turn DIED: the decision belongs at the
    // turn-end boundary below, where the outcome is actually known.
    if (ev.type === 'notice' && ev.kind === 'rate-limit' && ev.rejected === true) {
      session.rateLimitHit = { resetsAtMs: resetsAtMsFromNotice(ev.resetsAt) };
    }
    // ── #74: the turn ENDED and a rejection was latched → it died on the limit ──
    // Ordered AFTER the max_turns branch and made mutually exclusive with it:
    // a turn cannot meaningfully be both, and `usage_limit` is the reason that
    // resolves by itself, so mislabelling either way breaks auto-resume.
    //
    // Requires `isError`: a turn that hit the limit, recovered and still
    // completed normally is not a stopped session and must not be marked as
    // one (the SDK can emit a rejection the CLI then retries through).
    // `'interrupted'` is excluded for the same reason as `max_turns`, and the
    // omission was a real defect (found while settling review-74 R3 by
    // enumerating the reachable (stopReason, isError) pairs): a turn that hits
    // the limit and is then INTERRUPTED BY THE USER normalizes to
    // `stopReason: 'interrupted', isError: true` — which the previous gate
    // admitted. That marked the session `usage_limit` and auto-resumed it
    // against the human's explicit stop.
    if (
      ev.type === 'turn-end' &&
      ev.stopReason !== 'max_turns' &&
      ev.stopReason !== 'interrupted' &&
      ev.isError &&
      session.rateLimitHit
    ) {
      void markStoppedOnUsageLimit(session.wsId, session.rateLimitHit.resetsAtMs);
    }
    // Clear the latch at EVERY turn boundary, whatever the outcome — including
    // the healthy ones above that deliberately ignored it. Without this a
    // rejection survives into later turns and marks a perfectly healthy one as
    // limit-killed, which would auto-resume a session nobody stopped.
    if (ev.type === 'turn-end') session.rateLimitHit = undefined;
    if (ev.type === 'task') session.bgTasks = foldTaskEventForLiveness(session.bgTasks, ev);
    if (ev.type === 'session/init') {
      // Feature-detection state for control requests. `system/init` repeats on
      // EVERY request, so this re-latches each turn — deliberately, since a
      // reconnect/keeper-reattach can land on a different CLI build than the
      // one that started the session.
      session.capabilities = ev.capabilities ?? [];
      session.pump?.(); // a message typed before this init can go now (#1214)
      if (ev.slashCommands) {
        // init repeats every request: relearn only when the list moved.
        if (session.slashCommands?.join() !== ev.slashCommands.join()) {
          void learnBuiltinCommands(session.wsId, ev.slashCommands).catch((err) => log.warn('[sdk] built-in commands not remembered', err));
        }
        session.slashCommands = ev.slashCommands; // the phone's `/` menu (sdkSlashCommands)
      }
      emitMemoryWarning(session, ev);
      // Re-told every turn: a window opened since (daemon alive) rebuilt its session without it.
      if (session.effortReads) emitAppliedEffort(session);
      else void refreshAppliedEffort(session);
    }
  }
  // A typed `/effort` or `/model` moves the effort behind Orchestra's back.
  if (msg.type === 'assistant' && typeof msg.local_command_source === 'string') void refreshAppliedEffort(session, isEffortCommand(session.lastTurnInput));
  return emitted;
}

/** Read the effort the CLI really applies (`get_settings`, answered locally — matrix row in structured-agent-view.md § Control
 *  requests) and show it. `typed` = a typed `/effort` just ran: a pinned workspace follows it. Silent on a CLI without it. */
async function refreshAppliedEffort(session: Session, typed = false): Promise<void> {
  const read = (session.effortReads = (session.effortReads ?? 0) + 1);
  const q = session.q as unknown as { getSettings?: () => Promise<{ applied?: { effort?: unknown } }> };
  if (typeof q.getSettings !== 'function') return;
  let raw: unknown;
  try {
    const reply = await Promise.race([
      q.getSettings(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('getSettings timed out')), 3000).unref()),
    ]);
    raw = reply.applied?.effort;
  } catch (err) {
    log.info(`agent-sdk: applied effort unreadable for ${session.wsId}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (raw === undefined || sessions.get(session.wsId) !== session) return;
  const applied = EFFORT_LEVELS.find((l) => l === raw) ?? null;
  const pin = store.getWorkspace(session.wsId)?.sdkEffort;
  if (typed && pin && applied && applied !== pin) await persistWorkspacePatch(session.wsId, { sdkEffort: applied });
  if (read !== session.effortReads) return; // a later read answers for the newer state
  session.appliedEffort = applied;
  emitAppliedEffort(session);
}

function emitAppliedEffort(session: Session): void {
  if (session.appliedEffort !== undefined) emit(session.wsId, stamp(session.ctx, { type: 'session/update', effort: session.appliedEffort }));
}

/** Emit the oversized-memory warning the CLI shows in its startup banner but
 *  never puts on the wire (see src/shared/memory-size.ts for why we recompute
 *  it). Fires at most ONCE per session: `system/init` repeats on every request,
 *  and a per-turn re-announcement is the noise that got per-init MCP notices
 *  rejected. Measuring is a few small file reads, so it stays on this path. */
function emitMemoryWarning(session: Session, ev: AgentInitEvent): void {
  if (session.memoryWarned) return;
  session.memoryWarned = true;
  const paths = ev.memoryPaths ?? [];
  if (!paths.length) return;
  let over: ReturnType<typeof findOversizedMemoryFiles>;
  try {
    over = findOversizedMemoryFiles(paths, contextWindowFromModelId(ev.model));
  } catch (e) {
    // A warning about context is never worth breaking the session for.
    slog.warn(`memory-size check failed: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  if (!over.length) return;
  emit(
    session.wsId,
    stamp(session.ctx, {
      type: 'session/memory-size',
      // Shorten paths under $HOME the way the CLI relativizes against cwd —
      // the full path is noise in a one-line banner.
      files: over.map((f) => ({ path: tildePath(f.path), chars: f.chars, limit: f.limit })),
    }),
  );
}

/** `/home/x/.claude/LESSONS.md` -> `~/.claude/LESSONS.md`. */
function tildePath(p: string): string {
  const home = os.homedir();
  return home && p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

/** Point `env` (CLAUDE_CONFIG_DIR unset) at the workspace's account — shared by the session and the wait judge (#1135), so content never crosses
 *  accounts. `withheld` = the account's stored key could not be used. */
export async function applyAccountEnv(env: Record<string, string>, ws: Workspace): Promise<{ withheld?: string }> {
  let withheld: string | undefined;
  const configDir = workspaceAccountConfigDir(ws, undefined);
  if (configDir) {
    env.CLAUDE_CONFIG_DIR = configDir;
    // Drop the ambient auth vars, inject the account's (including the stored key
    // when the account authenticates with one).
    const account = workspaceAccount(ws);
    const useKey = account && isApiKeyAccount(account);
    // One accessor for the pair: a key whose base URL cannot be decrypted is WITHHELD (fail closed), never sent to the default host.
    const creds = useKey ? await getAccountApiCredentials(account.id) : {};
    withheld = creds.withheld;
    if (creds.withheld) log.warn(`API key for account ${account?.id} withheld (${creds.withheld}): the agent starts without it`);
    const { apiKey, baseUrl } = creds;
    const acct = accountLaunchEnv(account, os.homedir(), process.env, apiKey, baseUrl, (m) => log.warn(m)); // #762: env file feeds the `${VAR}` templates, fails closed
    for (const k of acct.strip) delete env[k];
    Object.assign(env, acct.set);
  }
  applyArtifactEnv(env, workspaceAccount(ws)); // #700: after the account env, so an explicit value (ambient or account) wins
  return withheld ? { withheld } : {};
}

/** Build the SDK subprocess env for a workspace: the pinned account's CLAUDE_CONFIG_DIR (so the agent
 *  logs in as that account), with CLAUDE_CONFIG_DIR otherwise UNSET so a leftover value from Orchestra's
 *  own environment can't silently retarget the session. */
async function buildSdkEnv(ws: Workspace, opts: { sessionKey?: string } = {}): Promise<{ env: Record<string, string> }> {
  const env = childEnv();
  delete env.CLAUDE_CONFIG_DIR;
  // Orchestra-launched-from-Orchestra (or from any agent shell) inherits the
  // PARENT session's ORCHESTRA_WS_ID / ORCHESTRA_EVENTS_DIR through process.env.
  // These are spool-ownership vars we assign deliberately below (local workspaces
  // only), so a stale inherited value must NOT survive: the `orchestra`
  // CLI resolves the caller via ORCHESTRA_WS_ID FIRST (resolveSelfWorkspaceId),
  // so a leaked parent id makes `whoami`/`peers`/`rename`/`message`/`spawn`
  // resolve to the WRONG workspace (the parent's) — observed live as
  // `orchestra whoami` printing `id  <parent-id>` (→ empty record) from an
  // coordinator's structured session. Delete them up front (like
  // CLAUDE_CONFIG_DIR) so ONLY the explicit assignment below governs them.
  delete env.ORCHESTRA_WS_ID;
  delete env.ORCHESTRA_EVENTS_DIR;
  // #379: the session key is minted per SESSION START (ensureSessionInner) and handed in; an inherited one (Orchestra launched from an agent
  // shell) would be ANOTHER workspace's secret — never let it through. Every other caller (probe, /status, `!cmd`) gets no key.
  delete env[SESSION_KEY_ENV];
  // #418: an inherited flag would speak for ANOTHER session; the switch, read now, decides for THIS CLI and stays frozen with it.
  delete env[BLOC_HTML_ENV];
  if (isBlocHtmlEnabled()) env[BLOC_HTML_ENV] = '1';
  // #850: the `orchestra slack reply` notice is for a Slack-started workspace only — flagged at its creation, or already linked in the fil lié table (older ones).
  delete env[SLACK_LINKED_THREAD_ENV];
  if (ws.slackFilLie || linkedThreadKeyOfWorkspace(ws.id)) env[SLACK_LINKED_THREAD_ENV] = '1';
  // Same hygiene for the hook socket: a stale inherited path must not leak
  // into a child whose own assignment below is the source of truth. (The
  // value set below is durable across app restarts — hooks-server binds a
  // STABLE per-ORCHESTRA_HOME socket precisely so a keeper-surviving CLI's
  // frozen env keeps resolving the CURRENT app instance.)
  delete env.ORCHESTRA_SOCK;
  await applyAccountEnv(env, ws);
  env.ORCHESTRA_BRANCH = ws.branch;
  env.ORCHESTRA_KIND = ws.kind ?? 'worktree';
  // #134 — the WAVE run id (own-or-parent anchor). The STRUCTURED session
  // is the only agent surface (sdkStartAndDeliver), so without this its CLI
  // verbs (send/check/ack/ask/gate) and the mirror resolve ORCHESTRA_RUN_ID →
  // 'default'/host- instead of the wave — the same G9-class miss as the run row,
  // one env var over. Set unconditionally (independent of the spool gate below).
  await ensureMemberRun(ws); // #434: a member launched under a parent that owns no run yet (attach, pre-#434 data) gives it one before this env names it
  await ensureTopLevelRun(ws); // #433: a workspace that became top-level after creation gets its mission before this env names it
  ensureRunOpen(ws); // #437: a live coordinator never sits on a closed run (an unarchive whose reopen was dropped is repaired at its next start)
  env.ORCHESTRA_RUN_ID = resolveWaveRunId(ws);
  // #166 — FENCING: present the wave run's current
  // coordinator generation so this session's CLI bus verbs (`resolveFencing`
  // reads $ORCHESTRA_COORDINATOR_GENERATION) can be fenced. Set ONLY when bumped
  // past 0 — absent/0 is the unfenced v1 path (coexistence-safe). A structured
  // coordinator restart bumps in sdkRestart BEFORE this env is built, so the
  // successor presents the new one. Best-effort: a bus read failure omits it.
  try {
    const db = getBus();
    const gen = db ? coordinatorGeneration(db, env.ORCHESTRA_RUN_ID) : 0;
    if (gen > 0) env.ORCHESTRA_COORDINATOR_GENERATION = String(gen);
  } catch (e) {
    log.warn(`agent-sdk: could not read coordinator generation for ${env.ORCHESTRA_RUN_ID}`, e);
  }
  // Auto-rename gate: the SessionStart
  // /UserPromptSubmit rename-instruction hook hard-gates on
  // `ORCHESTRA_BRANCH_AUTO=1` and reads `ORCHESTRA_AUTO_RENAME_COUNT` to pick the
  // stage-appropriate wording. Without these the nudge self-suppresses (defaults
  // to 0/off) even once the `'local'` hooks load — so a structured session's
  // branch would never get auto-renamed. nudgeActive() (naming-policy) is the single source
  // of truth (a human-pinned name or a spent rename budget turns it off).
  env.ORCHESTRA_BRANCH_AUTO = nudgeActive(ws) ? '1' : '0';
  env.ORCHESTRA_AUTO_RENAME_COUNT = String(ws.autoRenameCount ?? 0);

  // The activity hook writes `<wsId>.jsonl` for any process where ORCHESTRA_WS_ID is set (its ONLY gate), so the SDK
  // session owns the spool for a LOCAL workspace — no agent PTY can share it any more (#233) — and CLI identity rides both vars.
  const remote = ws.host?.kind === 'sandbox';
  if (!remote) {
    env.ORCHESTRA_WORKTREE = ws.worktreePath;
    applyAgentTmpEnv(env, ws.id); // disk TMPDIR, not the tmpfs /tmp (src/shared/agent-tmpdir.ts)
    const binDir = agentCliBinDir();
    env.PATH = env.PATH ? `${binDir}${path.delimiter}${env.PATH}` : binDir;
    const sock = getHookSocketPath();
    if (sock) env.ORCHESTRA_SOCK = sock;
    // CLI identity: selfWorkspaceId() (cli/index.ts) reads ORCHESTRA_WS_ID, then ORCHESTRA_WS_ID_IDENTITY. The fallback var is
    // KEPT (#378) for a keeper born before #233, whose frozen env withheld ORCHESTRA_WS_ID while an agent PTY owned the spool.
    env.ORCHESTRA_WS_ID_IDENTITY = ws.id;
    // SPOOL OWNERSHIP: the activity hook writes `<wsId>.jsonl` whenever ORCHESTRA_WS_ID is set
    // (ORCHESTRA_EVENTS_DIR merely picks the dir), so the SDK session claims both.
    env.ORCHESTRA_WS_ID = ws.id;
    env.ORCHESTRA_EVENTS_DIR = getEventsDir();
    // #379 / ADR 0008: the session's key — the CLI sends it with its workspace id on every bus call and the HOST answers with the
    // current run + generation (a promotion takes effect at the next call). Local sessions only; the host learns it at a fresh keeper spawn.
    if (opts.sessionKey) env[SESSION_KEY_ENV] = opts.sessionKey;
  }
  return { env };
}

/** The canUseTool bridge: park the call, emit a permission-request event, and
 *  wait for the renderer's reply (or the turn/session ending).
 *
 *  In `bypassPermissions` mode we auto-allow here rather than parking a prompt
 *  — EXCEPT for `AskUserQuestion`, which is interactive by nature and always
 *  parks for a real answer (see the note inside). The SDK requires
 *  `allowDangerouslySkipPermissions` for the CLI to honor bypass at all, but
 *  `canUseTool` — once supplied — is still invoked per tool, so without this
 *  short-circuit a "bypass" session would silently fall back to prompting (the
 *  reported "behaves like auto-accept" symptom). Reading `session.permissionMode`
 *  (not a captured value) means a *live* switch to bypass via
 *  `sdkSetPermissionMode` takes effect on the very next tool call. */
function makeCanUseTool(session: Session) {
  return (
    toolName: string,
    input: Record<string, unknown>,
    opts: { toolUseID: string; requestId: string; title?: string; signal: AbortSignal },
  ): Promise<PermissionResult> => {
    // AskUserQuestion must ALWAYS park for a real human reply, in every mode —
    // it is NOT a permission to bypass. Grounded in the SDK's OWN documented
    // intent for the two mechanisms that collide here:
    //   • bypassPermissions (SDK warning text): "auto-approves every tool call
    //     … before the callback is consulted" — i.e. skip approval of the AGENT's
    //     dangerous ACTIONS (writes, Bash) so it runs unattended.
    //   • askUserQuestionTimeout (SDK setting): "Idle time before Claude's
    //     questions auto-continue with any answers selected so far. Defaults to
    //     never." So a question is INTENDED to WAIT for the human indefinitely by
    //     default; auto-continuing with nothing is opt-in, not the default.
    // In a normal interactive CLI these never collide — the CLI renders the
    // question in its own UI and waits regardless of bypass. But Orchestra runs
    // the SDK HEADLESS with no interactive question renderer, so if bypass
    // auto-approves the AskUserQuestion *tool call*, it resolves instantly with
    // the original input (no `answers`) → the harness returns "The user did not
    // answer the questions" and the prompt appears to close by itself (the
    // reported bug — reproduced live). Orchestra provides the question UI
    // (AskUserQuestionCard), so AskUserQuestion has to stay OUT of the bypass
    // auto-approve path and park for the user, matching the CLI's wait-for-human
    // default. (Verified against SDK 0.3.216: bypass auto-approval yields the
    // "did not answer" tool_result; parking + real answer records the choice.)
    // The decision is the pure `shouldAutoApprovePermission` — unit-tested in
    // agent-events.test.ts as the regression guard for this auto-close bug.
    if (shouldAutoApprovePermission(session.permissionMode, toolName)) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    const requestId = opts.requestId || randomUUID();
    const permissionEvent = makePermissionRequest(session.ctx, requestId, toolName, input, {
      toolUseId: opts.toolUseID ?? null,
      title: opts.title,
    });
    session.liveAnswerables.set(`permission:${requestId}`, permissionEvent);
    emit(session.wsId, permissionEvent);
    // The agent is now blocked on the user: flip the sidebar dot to `waiting`
    // (orange) and — if the window is unfocused — raise the "needs input"
    // toast/chime, as Claude Code's Notification hook does. The
    // structured view's parked question rides a renderer-only `agent:event`
    // channel that never reaches the events spool, so activity.ts wouldn't
    // otherwise know the turn stopped to ask. Restored to `running` the moment
    // the promise settles (reply, interrupt-abort, or turn-end).
    fireNeedsInput(session.wsId);
    return new Promise<PermissionResult>((resolve) => {
      // Wrap resolve so EVERY exit from the parked state (renderer reply,
      // abort, or the turn-end sweep in consume()) restores the dot to
      // `running` — a live PTY owner is respected by resumeRunning's guard.
      const settle = (result: PermissionResult) => {
        session.pendingAsks.delete(requestId);
        session.liveAnswerables.delete(`permission:${requestId}`);
        noteSettled(session.wsId, requestId);
        syncHumanWaits(); // #1136: answered anywhere → its row goes
        resumeRunning(session.wsId);
        resolve(result);
      };
      session.pending.set(requestId, settle);
      noteParked(session.wsId, requestId); // #458: written down, so a request parked across a host restart is re-raised when a client attaches
      if (toolName === ASK_USER_QUESTION) session.pendingAsks.set(requestId, input);
      syncHumanWaits();
      // If the turn is aborted (interrupt) the parked promise must not dangle:
      // deny on abort so the SDK unwinds.
      const onAbort = () => {
        if (session.pending.delete(requestId)) {
          settle({ behavior: 'deny', message: 'interrupted' });
        }
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    });
  };
}

/** Dialog kinds Orchestra's structured view can actually RENDER and answer
 *  (SDK `supportedDialogKinds`, #21).
 *
 *  This is a hard opt-in, not a hint: the CLI FAILS CLOSED on absence — a kind
 *  not listed here is never emitted to this session at all, and the flow behind
 *  it degrades to its no-dialog behaviour (for 'refusal_fallback_prompt', the
 *  classic refusal error ends the turn). So wiring `onUserDialog` alone changes
 *  NOTHING; the callback would simply never fire. Conversely, declaring a kind
 *  we cannot really render is worse than not declaring it — the CLI would route
 *  a dialog here that the user then can't answer meaningfully.
 *
 *  `payload` is opaque per kind and `dialogKind` is an OPEN union (new kinds
 *  ship without a protocol bump), so the card renders the payload GENERICALLY.
 *  That is what makes this list safe to grow: the renderer does not switch on
 *  the kind, so adding one here is a decision about intent, not new UI code.
 *
 *  'refusal_fallback_prompt' is the one kind the SDK 0.3.241 d.ts names. */
const SUPPORTED_DIALOG_KINDS = ['refusal_fallback_prompt'];

/** The `onUserDialog` bridge (#21): park the call, emit an answerable card
 *  event, and wait for the renderer's reply (or the turn/session ending).
 *
 *  Mirrors {@link makeCanUseTool}, with one contract difference that matters:
 *  there is NO safe auto-answer. `{behavior:'cancelled'}` is a REAL settlement
 *  — the CLI treats it as the user dismissing the dialog and applies the
 *  dialog's default behaviour — so it must never be used as a stand-in for
 *  "we can't render this". Declining to answer means returning nothing, and the
 *  CLI's own park deadline settles it. Because `supportedDialogKinds` already
 *  guarantees we only receive kinds we declared, the unknown-kind path should
 *  be unreachable; it is handled defensively anyway (the union is open, and a
 *  multi-client session can see kinds another client declared). */
function makeOnUserDialog(session: Session) {
  return (
    request: UserDialogRequest,
    opts: { signal: AbortSignal; requestId: string },
  ): Promise<UserDialogResult | null> => {
    // A kind we never declared must be left UNANSWERED — see the note above:
    // answering 'cancelled' here would settle a dialog another attached client
    // may be the declared renderer for. Resolving `null` tells the SDK to skip
    // its transport write, i.e. send nothing.
    if (!SUPPORTED_DIALOG_KINDS.includes(request.dialogKind)) {
      log.warn(
        `agent-sdk: undeclared dialog kind '${request.dialogKind}' for ${session.wsId} — leaving unanswered`,
      );
      return Promise.resolve(null);
    }
    const requestId = opts.requestId || randomUUID();
    const dialogEvent = makeUserDialogRequest(session.ctx, requestId, request.dialogKind, request.payload, {
      toolUseId: request.toolUseID ?? null,
    });
    session.liveAnswerables.set(`user-dialog:${requestId}`, dialogEvent);
    emit(session.wsId, dialogEvent);
    // Same "the agent is blocked on the user" signalling as a permission: flip
    // the sidebar dot to `waiting` and raise the needs-input toast/chime.
    fireNeedsInput(session.wsId);
    return new Promise<UserDialogResult | null>((resolve) => {
      const settle = (result: UserDialogResult) => {
        session.liveAnswerables.delete(`user-dialog:${requestId}`);
        noteSettled(session.wsId, `user-dialog:${requestId}`);
        syncHumanWaits();
        resumeRunning(session.wsId);
        resolve(result);
      };
      session.pendingDialogs.set(requestId, settle);
      noteParked(session.wsId, `user-dialog:${requestId}`); // #1136: its row must survive a restart
      syncHumanWaits();
      // An interrupt kills the turn the dialog belongs to. `cancelled` is the
      // right answer HERE (unlike the undeclared-kind path): the dialog really
      // is being dismissed without a user choice, and the CLI applying the
      // dialog's default is exactly the desired unwind.
      const onAbort = () => {
        if (session.pendingDialogs.delete(requestId)) settle({ behavior: 'cancelled' });
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    });
  };
}

/** The `onElicitation` bridge (#21): park the MCP server's request for user
 *  input, emit an answerable card, and wait for the renderer's reply.
 *
 *  Unlike dialogs there is no opt-in list — the SDK documents that without this
 *  callback, elicitations "that aren't handled by hooks will be declined
 *  automatically", which is precisely today's silent-block/auto-decline
 *  behaviour this ticket removes. */
function makeOnElicitation(session: Session) {
  return (
    request: ElicitationRequest,
    opts: { signal: AbortSignal; requestId: string },
  ): Promise<ElicitationResult | null> => {
    const requestId = opts.requestId || randomUUID();
    const elicitationEvent = makeElicitationRequest(session.ctx, requestId, request);
    session.liveAnswerables.set(`elicitation:${requestId}`, elicitationEvent);
    emit(session.wsId, elicitationEvent);
    fireNeedsInput(session.wsId);
    return new Promise<ElicitationResult | null>((resolve) => {
      const settle = (result: ElicitationResult) => {
        session.liveAnswerables.delete(`elicitation:${requestId}`);
        noteSettled(session.wsId, `elicitation:${requestId}`);
        syncHumanWaits();
        resumeRunning(session.wsId);
        resolve(result);
      };
      session.pendingElicitations.set(requestId, settle);
      noteParked(session.wsId, `elicitation:${requestId}`); // #1136: its row must survive a restart
      syncHumanWaits();
      // On abort, `cancel` is the MCP-level "dismissed without answering" —
      // the shape the server expects when the user never got to decide.
      const onAbort = () => {
        if (session.pendingElicitations.delete(requestId)) settle({ action: 'cancel' });
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    });
  };
}

/** #252: how often a PAUSED session re-checks whether its run is still paused before draining a queued turn. */
const PAUSE_DRAIN_POLL_MS = 2_000;

/** A message sent and not yet read, with what its conversation row needs. */
type WaitingEntry = Waiting<SDKUserMessage> & {
  images?: AgentImage[];
  peerOrigin?: PeerOrigin;
  /** The `!command` output prepended to the SDK message, kept across an edit. */
  prefix: string;
  /** Set by {@link takeWaiting}: the successor re-marks a person's message as typed. */
  typed?: boolean;
  /** Set by {@link takeWaiting}: a sender was waiting on its receipt. */
  watched?: boolean;
  /** Messages joined into this one ({@link sdkQueueParts}): each shows as its own bubble, with no Rewind. */
  parts?: Array<{ text: string; images?: AgentImage[] }>;
};

const waitingById = (session: Session, id: string | undefined): WaitingEntry | undefined =>
  id === undefined ? undefined : session.waiting.find((w) => w.id === id);
const waitingByUuid = (session: Session, uuid: string | undefined): WaitingEntry | undefined =>
  uuid === undefined ? undefined : session.waiting.find((w) => w.uuid === uuid);

/** The CLI says it queues, names and takes back messages (2.1.355). Without it (older CLI, before the first init)
 *  nothing is handed mid-turn: a message waits for the turn's end and is read as it opens the next one. */
const readsMidTurn = (session: Session): boolean =>
  session.capabilities === undefined ? session.unexplainedTurnSeen === true : session.capabilities.includes('msg_lifecycle_v1');
// (unknown + a turn running = a keeper reattach: the CLI Orchestra launched supports it, and its init is a turn away)

/** A message's attachments as files in the worktree's git-ignored `.orchestra/attachments/`, named by its uuid. */
function writeAttachments(wsId: string, uuid: string | undefined, images: AgentImage[] | undefined): Array<{ path: string; mediaType: string }> {
  const cwd = store.getWorkspace(wsId)?.worktreePath;
  if (!images?.length || !cwd) return [];
  try {
    const dir = path.join(cwd, '.orchestra', 'attachments');
    fs.mkdirSync(dir, { recursive: true });
    const ignore = path.join(cwd, '.orchestra', '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
    let pdf = 0;
    let picture = 0;
    return images.map((a) => {
      const isPdf = a.mediaType === 'application/pdf';
      const file = path.join(dir, isPdf ? `${uuid}-${++pdf}.pdf` : `${uuid}-${++picture}.${a.mediaType.split('/')[1] ?? 'img'}`);
      fs.writeFileSync(file, Buffer.from(a.dataBase64, 'base64'));
      return { path: file, mediaType: a.mediaType };
    });
  } catch (err) {
    log.warn(`agent-sdk: could not write the attachments of a message of ${wsId}`, err);
    return [];
  }
}

/** The files of {@link writeAttachments} read back; a missing one is skipped. */
function readAttachments(files: PendingPrompt['files']): AgentImage[] {
  return (files ?? []).flatMap((f) => {
    try {
      return [{ mediaType: f.mediaType, dataBase64: fs.readFileSync(f.path).toString('base64') }];
    } catch {
      return [];
    }
  });
}

/** CLI 2.1.355 drops a PDF from a message it reads MID-TURN (an image passes; measured #1214): each one is written to
 *  disk and named in the message, so the model can Read it. */
function namingPdfFiles(wsId: string, msg: SDKUserMessage, images: AgentImage[] | undefined): SDKUserMessage {
  const pdfs = (images ?? []).filter((i) => i.mediaType === 'application/pdf');
  if (pdfs.length === 0) return msg;
  const files = writeAttachments(wsId, msg.uuid, pdfs);
  if (files.length === 0) return msg;
  const note = files.map((f) => pdfNote(f.path)).join('\n');
  const copy: SDKUserMessage = { ...msg, message: { ...msg.message } };
  const blocks = contentBlocks(msg.message.content);
  const last = blocks.map((b) => b.type).lastIndexOf('text');
  // A joined message (#1215) keeps one text block per message: the note goes on the last one.
  if (blocks.filter((b) => b.type === 'text').length > 1) {
    copy.message.content = blocks.map((b, i) => (i === last && b.type === 'text' ? { ...b, text: `${b.text}\n\n${note}` } : b));
  } else setQueueEntryText(copy, [queueEntryText(msg), note].filter(Boolean).join('\n\n'));
  return copy;
}

/** What the CLI gets for a message it may read mid-turn. It holds any text opening with `/` until the turn ends, as a command: a file
 *  path is sent as literal text (#1228). Only here: at a turn's opening the flag also drops the context the CLI attaches. */
function forRunningTurn(session: Session, msg: SDKUserMessage, w: WaitingEntry): SDKUserMessage {
  const out = namingPdfFiles(session.wsId, msg, w.images);
  return opensWithPath(queueEntryText(out), session.slashCommands) ? { ...out, client_composed: true } : out;
}

/** The CLI holds it now. Recorded on its pending prompt, attachments included: the CLI's keeper outlives the app (`restoreHanded`). */
function markHanded(session: Session, w: WaitingEntry): void {
  w.handed = true;
  const files = writeAttachments(session.wsId, w.uuid, w.images);
  const held = { handed: true, ...(session.humanTurns.has(w.uuid) ? {} : { auto: true }), ...(files.length ? { files } : {}) };
  // A message with no text has no pending prompt yet (`sdkSend`): it gets one, for the reattach and the recovery.
  void mutatePendingPrompts(session.wsId, (pending) =>
    pending.some((p) => p.id === w.uuid)
      ? pending.map((p) => (p.id === w.uuid ? { ...p, ...held } : p))
      : files.length ? [...pending, { id: w.uuid, key: pendingPromptKey({ text: w.text }), text: w.text, at: Date.now(), ...held }] : null,
  );
}

/** After an app relaunch the reattached CLI may still hold what it was handed: what the transcript does not show as read is
 *  back in the tray, attachments included; what it read while the app was away is in the history, not above the composer. */
function restoreHanded(session: Session): Promise<void> {
  return (session.restoring = restoreHandedNow(session)); // #1216: a Pause right after the reattach waits for it
}

async function restoreHandedNow(session: Session): Promise<void> {
  const handed = normalizePendingPrompts(store.getWorkspace(session.wsId)?.sdkPendingPrompts).filter((p) => p.handed);
  if (handed.length === 0) return;
  for (const p of handed) sentThisRun.add(p.id); // before any await: opening the pane forgets older prompts
  const read = new Set(await sentIdsOnDisk(session.wsId, handed.map((p) => p.id)));
  if (sessions.get(session.wsId) !== session) return;
  for (const p of handed) {
    if (read.has(p.id) || session.namedUuids.has(p.id)) {
      void dropPendingPromptById(session.wsId, p.id);
      continue;
    }
    if (waitingByUuid(session, p.id)) continue;
    session.cliReceived.add(p.id);
    if (!p.auto) session.humanTurns.add(p.id);
    const images = readAttachments(p.files);
    const content = images.length ? [...images.map(attachmentContentBlock), ...(p.text ? [{ type: 'text' as const, text: p.text }] : [])] : p.text;
    const msg: SDKUserMessage = { type: 'user', parent_tool_use_id: null, uuid: p.id as ReturnType<typeof randomUUID>, message: { role: 'user', content: content as SDKUserMessage['message']['content'] } };
    const peerOrigin: PeerOrigin | undefined = p.peer ? { kind: 'peer', ...p.peer } : undefined;
    session.waiting.push({ id: p.id, uuid: p.id, text: p.text, handed: true, byPerson: !p.auto && !p.peer, msg, prefix: '', ...(peerOrigin ? { peerOrigin } : {}), ...(images.length ? { images } : {}) });
  }
  emitQueueUpdate(session);
}

/** A read message leaves the tray and enters the conversation at this point (#1212's `markMessagesRead` has settled its receipt). */
function showRead(session: Session, w: WaitingEntry, opensTurn: boolean): void {
  session.waiting.splice(session.waiting.indexOf(w), 1);
  // `sourceUuids` (#1213): the uuid the transcript records it under, so reopening does not show it twice beside the live row.
  if (w.parts) {
    // The parts' own uuids are in no transcript line: no rewind target on any of them.
    for (const p of w.parts) emit(session.wsId, { ...makeUserMessage(session.ctx, p.text, p.images, undefined, true, w.peerOrigin), sourceUuids: [w.uuid] });
  } else emit(session.wsId, { ...makeUserMessage(session.ctx, w.text, w.images, opensTurn ? w.uuid : undefined, !opensTurn, w.peerOrigin), ...(opensTurn ? {} : { sourceUuids: [w.uuid] }) });
  if (!opensTurn) void dropPendingPromptById(session.wsId, w.uuid); // read mid-turn: never sent again
}

/** A CLI frame named these messages: the model has them. */
function noteRead(session: Session, named: readonly string[]): void {
  const read = readBy(session.waiting, named);
  if (read.length === 0) return;
  const opener = session.turnGate === null ? null : openerAmong(read, session.turnHasOpener);
  if (opener) session.turnHasOpener = true;
  for (const w of read) showRead(session, w, w === opener);
  emitQueueUpdate(session);
}

/** The async-generator prompt: yields queued user turns, gating each follow-up
 *  turn on the prior turn's `result` (spike h) so the SDK never has two turns in
 *  flight. Ends when the session stops.
 *
 *  The gate is a single promise per turn: `turnInFlight` resolves when the
 *  consume loop sees this turn's `result` message (it calls `session.turnGate`).
 *  The next iteration awaits it before yielding, keeping the subprocess warm and
 *  the turns strictly sequential. */
async function* promptStream(session: Session): AsyncGenerator<SDKUserMessage> {
  let turnInFlight: Promise<void> | null = null;

  for (;;) {
    // Gate: don't yield the next turn until the previous one's result landed.
    if (turnInFlight) {
      // #1212: a message carrying an SDK `priority` is handed to the RUNNING turn instead (none does outside the tests yet).
      const joined = await nextForRunningTurn(session, turnInFlight);
      if (joined) {
        yield joined;
        continue;
      }
      turnInFlight = null;
    }
    if (session.stopping) return;

    // Wait for a queued turn to arrive (nothing goes while an edit / cancel takes messages back, #1214).
    while (session.queue.length === 0 || session.holdHanding > 0) {
      if (session.stopping) return;
      await new Promise<void>((res) => {
        session.pump = res;
      });
      session.pump = null;
    }
    if (session.stopping) return;

    // #252 fleet PAUSE (ledger #261 row 24): a turn queued BEFORE the pause must not drain. While
    // this session's run is paused an AUTO entry waits (re-checked every PAUSE_DRAIN_POLL_MS — the
    // lift is a bus write this process is not told about); a HUMAN-typed entry goes first, since
    // the human prompt is allowed and un-pauses nothing. `pump` wakes us the instant a prompt lands.
    while (!session.stopping && session.queue.length > 0 && pauseRefusalById(session.wsId, 'auto') !== null) {
      const hi = session.queue.findIndex((m) => !!m.uuid && session.humanTurns.has(m.uuid));
      if (hi >= 0) {
        if (hi > 0) {
          session.queue.unshift(...session.queue.splice(hi, 1));
          emitQueueUpdate(session);
        }
        break;
      }
      await new Promise<void>((res) => {
        session.pump = res;
        setTimeout(res, PAUSE_DRAIN_POLL_MS).unref?.();
      });
      session.pump = null;
    }
    if (session.stopping) return;
    if (session.queue.length === 0 || session.holdHanding > 0) continue; // emptied while held (tray cancel)

    // #1215: a Ctrl/Cmd+Enter that found the turn over still goes before anything parked.
    const nowAt = session.queue.findIndex((m) => m.priority === 'now');
    if (nowAt > 0) session.queue.unshift(...session.queue.splice(nowAt, 1));
    let msg = session.queue.shift()!;
    // #252 D1b (review F2): is a HUMAN-typed prompt part of the turn about to start? Marked at the YIELD below (the turn's real start), so a prompt
    // parked behind a running turn — or a second one typed during the first — is allowed when IT starts, however late.
    let humanTurn = !!msg.uuid && session.humanTurns.has(msg.uuid);
    // #1214: a message the CLI folds into a turn IT started waits to be read, like one sent during a turn of ours.
    const w = waitingByUuid(session, msg.uuid);
    const midCliTurn = session.unexplainedTurnSeen === true && !!w && readsMidTurn(session);
    // Arm the gate for THIS turn before yielding: consume() resolves it on the
    // turn's `result` (or stop()/interrupt() resolves it to unblock shutdown).
    turnInFlight = new Promise<void>((res) => {
      session.turnGate = res;
    });
    // Remember WHICH turn the gate is held for (issue #90) so a force-release
    // can prove it is releasing the turn it watched go silent, never a later
    // healthy turn that reused the slot.
    session.gateTurnUuid = msg.uuid ?? null;
    session.gateTurnHuman = humanTurn;
    session.gateTurnMessages = new Map(msg.uuid ? [[msg.uuid, { byHuman: humanTurn, input: queueEntryText(msg), absorbed: [], awaiting: midCliTurn }]] : []);
    session.turnHasOpener = true;
    session.lastStreamAt = Date.now();
    if (!session.firstMessageSeen) scheduleBootStallCheck(session, session.lastStreamAt);
    // This entry is now genuinely the session's turn — tell anyone who is
    // holding a delivery receipt for it (issue #57 fault b). Settled BEFORE the
    // yield: the yield hands control to the SDK and does not return until the
    // NEXT turn is requested, so settling after it would strand the sender for
    // the whole duration of the turn it just started.
    if (!midCliTurn) settleDelivery(msg.uuid, true);
    if (humanTurn) markPauseHumanTurn(session.wsId); // the pause trap's turn-start observer lets exactly this start through
    session.lastTurnInput = queueEntryText(msg); // #789
    session.localTurn = isLocalCommand(session.lastTurnInput); // #1135: a built-in's turn is neither a newer turn nor a message to judge
    if (!session.localTurn) {
      noteTurnStarted(session.wsId); // #1136: the agent goes on — its stop wait is over
      turnWatcher?.turnStarted(session.wsId);
    }
    if (w && midCliTurn) {
      markHanded(session, w);
      if (msg.priority === 'now') noteReadNow(session, msg); // #1215: it cuts a CLI-started turn
      msg = { ...forRunningTurn(session, msg, w), priority: msg.priority ?? 'next' };
    } else if (w) {
      // A waiting message that opens a turn is read as it goes (an idle CLI takes it at once).
      showRead(session, w, true);
      emitQueueUpdate(session);
    }
    session.turnStartedAt = Date.now(); // #747: the turn really starts here — read by the Boucle's turn reading (`sdkTurnClock`), whatever the spool says
    yield msg;
  }
}

/** #1215: a Ctrl/Cmd+Enter message goes to a running turn. */
function noteReadNow(session: Session, msg: SDKUserMessage): void {
  session.readNowUuid = msg.uuid;
  session.readNowInput = queueEntryText(msg);
}

/** Release the turn gate so `promptStream` can proceed to the next queued turn.
 *
 *  The ONE place the gate transitions from held→open on a live session, shared
 *  by consume()'s `result` branch (normal turn end) and its `conversation_reset`
 *  branch (issue #90 root-cause: a reset abandons the in-flight turn, whose
 *  `result` can never come). Kept as one function so the two callers cannot
 *  drift — a second copy is exactly how the reset path would silently stop
 *  matching the result path. Non-destructive: it only unblocks the generator,
 *  the same effect a normal turn boundary has. The force-release watchdog path
 *  (`sdkReleaseStrandedGate`) performs the identical effect but gated on its own
 *  silence/turn-uuid decision, so it is intentionally NOT routed through here. */
function releaseTurnGate(session: Session): void {
  const openNext = session.turnGate;
  if (session.turnGate !== null) session.turnEndedAt = Date.now(); // #747: a held gate released = a turn ended
  forgetTurnMessages(session);
  session.turnGate = null;
  session.gateTurnUuid = null;
  if (session.gateTurnHuman) markPauseHumanTurnEnd(session.wsId); // closes the window the trap shields (round-3 F3i)
  session.gateTurnHuman = false;
  session.turnHasOpener = true;
  session.readNowInput = undefined;
  openNext?.();
}

/** #1212: the held turn is over or abandoned — a message it never read gets a 'dropped' receipt. */
function forgetTurnMessages(session: Session): void {
  for (const [uuid, m] of session.gateTurnMessages) {
    if (!m.awaiting) continue;
    rollbackWakeForWithdrawnTurn(session.wsId, m.input); // #172: a wake order dropped unread fires again
    settleDelivery(uuid, false);
  }
  session.gateTurnMessages.clear();
}

/** #1212: the next queued message to hand to the running turn — one carrying an SDK `priority` — or null once the turn is over.
 *  A paused run hands over only the human's (#252). */
async function nextForRunningTurn(session: Session, turnEnded: Promise<void>): Promise<SDKUserMessage | null> {
  let over = false;
  void turnEnded.then(() => (over = true));
  while (!over && session.turnGate !== null && !session.stopping) {
    const paused = session.queue.some((m) => m.priority) && pauseRefusalById(session.wsId, 'auto') !== null;
    // #1214: only to a CLI that can name and take it back, and never while an edit / cancel is under way.
    const i = session.holdHanding > 0 || !readsMidTurn(session) ? -1 : session.queue.findIndex((m) => !!m.priority && !!m.uuid && (!paused || session.humanTurns.has(m.uuid)));
    if (i >= 0) {
      const [msg] = session.queue.splice(i, 1);
      const w = waitingByUuid(session, msg.uuid);
      if (w) markHanded(session, w);
      joinRunningTurn(session, msg, msg.uuid!);
      if (msg.priority === 'now') noteReadNow(session, msg); // #1215
      return w ? forRunningTurn(session, msg, w) : msg;
    }
    await Promise.race([
      turnEnded,
      new Promise<void>((res) => {
        session.pump = res;
        if (paused) setTimeout(res, PAUSE_DRAIN_POLL_MS).unref?.();
      }),
    ]);
    session.pump = null;
  }
  return null;
}

function joinRunningTurn(session: Session, msg: SDKUserMessage, uuid: string): void {
  const byHuman = session.humanTurns.has(uuid);
  session.gateTurnMessages.set(uuid, { byHuman, input: queueEntryText(msg), absorbed: [], awaiting: true });
  if (byHuman) {
    // Re-opened at the join: the Pause trap anchors on the LAST human start, and keeps one window open at a time.
    if (session.gateTurnHuman) markPauseHumanTurnEnd(session.wsId);
    session.gateTurnHuman = true;
    markPauseHumanTurn(session.wsId);
  }
  emitQueueUpdate(session);
}

/** #1212: a CLI frame names the messages its turn has consumed — an awaited one is now READ. */
function markMessagesRead(session: Session, named: readonly string[], at: number): void {
  for (const uuid of named) {
    const m = session.gateTurnMessages.get(uuid);
    if (!m?.awaiting) continue;
    m.awaiting = false;
    settleDelivery(uuid, true);
    session.turnStartedAt = at; // the fanout loop reads "a turn took the order" off this stamp
    session.lastTurnInput = readInput(session.gateTurnMessages);
  }
}

/** #1212: the result did not name every message of the turn — the CLI opens its next turn for the others by itself, so the gate stays
 *  held for them. False = none left (the caller releases). */
function carryUnreadMessages(session: Session, unread: TurnMessages): boolean {
  if (unread.size === 0) return false;
  session.turnEndedAt = Date.now();
  if (session.gateTurnHuman) markPauseHumanTurnEnd(session.wsId);
  session.gateTurnMessages = unread;
  session.turnHasOpener = false; // #1214: the first message the CLI names in that turn opened it
  session.gateTurnUuid = unread.keys().next().value!;
  session.gateTurnHuman = turnIsHuman(unread);
  if (session.gateTurnHuman) markPauseHumanTurn(session.wsId);
  session.lastTurnInput = [...unread.values()].map((m) => m.input).join('\n\n');
  session.localTurn = isLocalCommand(session.lastTurnInput);
  if (!session.localTurn) {
    noteTurnStarted(session.wsId);
    turnWatcher?.turnStarted(session.wsId);
  }
  session.turnStartedAt = Date.now();
  showHeldTurnRunning(session);
  return true;
}

/** #1212: the last `result` closed the view's turn (`turn-end`) while the CLI still owes one: put `running` and its elapsed clock back. */
function showHeldTurnRunning(session: Session): void {
  emit(session.wsId, stamp(session.ctx, { type: 'session/attach' as const, turnInFlight: true }));
}

/** #1135: a person's answer is still to be read — queued, or handed to the running turn (#1212). */
function hasPendingAnswer(session: Session): boolean {
  return session.queue.some((m) => !!m.uuid && session.answerTurns.has(m.uuid)) || [...session.gateTurnMessages].some(([u, m]) => m.awaiting && session.answerTurns.has(u));
}

/** Take a message the CLI holds back. `taken` = the model will never read it; `read` = the CLI had it already;
 *  `unanswered` = no answer (hung CLI). */
async function takeBackFromCli(session: Session, id: string, timeoutMs = 5_000): Promise<'taken' | 'read' | 'unanswered'> {
  const q = session.q as Query & { cancelAsyncMessage?: (uuid: string) => Promise<boolean> };
  if (typeof q.cancelAsyncMessage !== 'function') return 'unanswered';
  // The SDK writes the message after `promptStream` yields it: a cancel that overtakes it answers « not queued ».
  const deadline = Date.now() + 2_000;
  while (!session.cliReceived.has(id) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  session.takingBack.add(id);
  let answer: 'taken' | 'read' | 'unanswered' = 'unanswered';
  try {
    answer = (await withTimeout(q.cancelAsyncMessage(id), timeoutMs, 'cancelAsyncMessage')) === true ? 'taken' : 'read';
  } catch (err) {
    log.warn(`agent-sdk: could not take back message ${id} for ${session.wsId}`, err);
  }
  if (answer !== 'taken') session.takingBack.delete(id);
  return answer;
}

/** Run one edit / cancel with nothing handed to the CLI meanwhile. */
function queueOp<T>(session: Session, fn: () => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    session.holdHanding++;
    try {
      return await fn();
    } finally {
      session.holdHanding--;
      session.pump?.();
    }
  };
  const result = session.queueOps.then(run, run);
  session.queueOps = result.catch(() => {});
  return result;
}

/** #1212 holds the message for the running turn: take it out of that set (settles it 'dropped', drops its pending
 *  prompt, releases a turn left with nothing). False = it was not there. */
function detachFromTurn(session: Session, uuid: string, resent = false): boolean {
  if (!session.gateTurnMessages.has(uuid)) return false;
  releaseCancelledTurn(session, { cancelled: [uuid] }, resent);
  return true;
}

/** A waiting message leaves the session unread: never run, never re-sent. */
function discardWaiting(session: Session, w: WaitingEntry): void {
  const qi = session.queue.findIndex((m) => m.uuid === w.uuid);
  if (qi >= 0) session.queue.splice(qi, 1);
  session.waiting.splice(session.waiting.indexOf(w), 1);
  if (!detachFromTurn(session, w.uuid)) {
    settleDelivery(w.uuid, false); // a sender holding a delivery receipt is told (issue #57 fault b)
    rollbackWakeForWithdrawnTurn(session.wsId, queueEntryText(w.msg)); // #172
    void dropPendingPromptById(session.wsId, w.uuid);
  }
  emitQueueUpdate(session);
}

/** An agent's message keeps its sender in its pending prompt: a recovery re-sends it tagged. */
const peerTag = (w: WaitingEntry): Pick<PendingPrompt, 'peer'> => (w.peerOrigin ? { peer: { from: w.peerOrigin.from, name: w.peerOrigin.name } } : {});

/** A re-sent message has a new uuid: the sender waiting on its receipt follows it. */
function moveDeliveryWatcher(from: string, to: string): void {
  const watcher = deliveryWatchers.get(from);
  if (!watcher) return;
  deliveryWatchers.delete(from);
  deliveryWatchers.set(to, watcher);
}

/** Where a carried message's watcher waits while a restart holds the message. */
const carryKey = (uuid: string): string => `carry:${uuid}`;

/** The automatic messages the pending prompts say the CLI holds. */
const heldAutoPrompts = (wsId: string): PendingPrompt[] => normalizePendingPrompts(store.getWorkspace(wsId)?.sdkPendingPrompts).filter((p) => p.handed && p.auto);

/** After an app relaunch the kept CLI holds what it was handed and no session is here: a Pause attaches (starting no turn) to take it back. */
async function reattachForHeld(wsId: string): Promise<Session | undefined> {
  if (heldAutoPrompts(wsId).length === 0) return undefined;
  const probe = await probeKeeper(wsId);
  if (!probe?.running || probe.turnInFlight !== true || probe.everStarted === false || probe.shuttingDown === true) return undefined;
  await sdkAttachIfDetached(wsId);
  return sessions.get(wsId);
}

/** Waits (bounded) for a reattach to put back in `waiting` what the CLI holds ({@link restoreHanded}). */
async function restoredHeld(session: Session): Promise<void> {
  const missing = (): boolean => heldAutoPrompts(session.wsId).some((p) => !waitingByUuid(session, p.id));
  for (let i = 0; i < 200 && !session.restoring && !session.stopping && missing(); i++) await new Promise((r) => setTimeout(r, 25));
  await session.restoring;
}

/** #1216: entering a Pause takes back every AUTOMATIC message the CLI holds unread, before the interrupt — an interrupted CLI starts a
 *  turn for what is still waiting. They stay listed and queued (the pause hold keeps them until the lift); a person's are left alone. */
export async function sdkPauseTakeBack(wsId: string): Promise<void> {
  const session = sessions.get(wsId) ?? (await reattachForHeld(wsId));
  if (!session || session.stopping) return;
  await restoredHeld(session);
  await queueOp(session, async () => {
    const back: WaitingEntry[] = [];
    for (const w of session.waiting.filter((x) => x.handed && !session.humanTurns.has(x.uuid)).reverse()) {
      if ((await takeBackFromCli(session, w.uuid)) === 'taken' && session.waiting.includes(w)) back.unshift(w);
    }
    if (back.length) requeue(session, back);
  });
}

/** Put messages taken back from the CLI at the head of the queue, in order, under FRESH uuids: the CLI silently drops a
 *  uuid it has cancelled (measured, 2.1.355). */
function requeue(session: Session, back: WaitingEntry[]): void {
  for (const w of back) {
    const old = w.uuid;
    const id = randomUUID();
    const watcher = deliveryWatchers.get(old);
    deliveryWatchers.delete(old); // it is sent again, not dropped
    detachFromTurn(session, old, true);
    if (watcher) deliveryWatchers.set(id, watcher);
    w.uuid = id;
    w.handed = false;
    w.msg = { ...w.msg, uuid: id };
    if (session.humanTurns.delete(old)) session.humanTurns.add(id);
    if (session.answerTurns.delete(old)) session.answerTurns.add(id);
    sentThisRun.add(id);
    void dropPendingPromptById(session.wsId, old);
    void appendPendingPrompt(session.wsId, { id, key: pendingPromptKey({ text: w.text }), text: w.text, at: Date.now(), ...peerTag(w) });
  }
  session.queue.unshift(...back.map((w) => w.msg));
  emitQueueUpdate(session);
  session.pump?.();
}

/** Uuids of messages a restart is carrying over: their pending prompts are live, not to be recovered. */
const restartCarrying = new Set<string>();

/** A restart that fails puts the messages it took in the conversation, as not delivered; their pending prompts stay. */
async function carrying(wsId: string, carried: WaitingEntry[], restart: () => Promise<void>): Promise<void> {
  try {
    await restart();
  } catch (err) {
    for (const w of carried) {
      if (!restartCarrying.delete(w.uuid)) continue;
      settleDelivery(carryKey(w.uuid), false);
      emit(wsId, makeUserMessage(cursorFor(wsId), w.text, w.images, undefined, true, w.peerOrigin));
    }
    throw err;
  }
}

/** A restart replaces the process: take the unread messages out of the old session, to hand them to the new one. */
function takeWaiting(session: Session): Promise<WaitingEntry[]> {
  return queueOp(session, async () => {
    const carried: WaitingEntry[] = [];
    for (const w of session.waiting.filter((x) => x.handed).reverse()) {
      // Unanswered = a hung CLI the restart is about to kill: it cannot deliver it.
      if ((await takeBackFromCli(session, w.uuid)) !== 'read') carried.unshift(w);
    }
    carried.push(...session.waiting.filter((x) => !x.handed));
    for (const w of carried) {
      const qi = session.queue.findIndex((m) => m.uuid === w.uuid);
      if (qi >= 0) session.queue.splice(qi, 1);
      session.waiting.splice(session.waiting.indexOf(w), 1);
      restartCarrying.add(w.uuid); // its pending prompt stays until the successor holds it: a failed restart loses nothing
      w.typed = session.humanTurns.has(w.uuid);
      // #1216: a sender waiting on the receipt follows the message to the successor, and is not told « dropped » here.
      w.watched = deliveryWatchers.has(w.uuid);
      moveDeliveryWatcher(w.uuid, carryKey(w.uuid));
      // #1212's detach forgets the pending prompt with the turn membership: record it again, in order.
      if (detachFromTurn(session, w.uuid, true)) void appendPendingPrompt(session.wsId, { id: w.uuid, key: pendingPromptKey({ text: w.text }), text: w.text, at: Date.now(), ...peerTag(w) });
    }
    emitQueueUpdate(session);
    return carried;
  });
}

/** The successor's half of {@link takeWaiting}: the same messages, sent once. */
async function giveWaiting(session: Session, carried: WaitingEntry[]): Promise<void> {
  if (carried.length === 0) return;
  const turnRunning = session.turnGate !== null;
  for (const w of carried) {
    const old = w.uuid;
    if (w.watched && !deliveryWatchers.has(carryKey(old))) {
      // #1216: its sender timed out during the restart and took the inbox path.
      await dropPendingPromptById(session.wsId, old);
      restartCarrying.delete(old);
      continue;
    }
    const uuid = randomUUID();
    moveDeliveryWatcher(carryKey(old), uuid);
    w.uuid = uuid;
    w.handed = false;
    w.msg = { ...w.msg, uuid };
    session.waiting.push(w);
    if (w.typed) session.humanTurns.add(uuid);
    sentThisRun.add(uuid);
    await appendPendingPrompt(session.wsId, { id: uuid, key: pendingPromptKey({ text: w.text }), text: w.text, at: Date.now(), ...peerTag(w) });
    await dropPendingPromptById(session.wsId, old);
    restartCarrying.delete(old);
    session.queue.push(w.msg);
  }
  if (turnRunning) log.info(`agent-sdk: ${carried.length} unread message(s) join the running turn after the restart of ${session.wsId}`);
  emitQueueUpdate(session);
  session.pump?.();
}

/** #230: ws id → the terminal-transcript id an adoption last wrote, until the next session start stamps `session.adoptedResume`
 *  (sdkWake/sdkWakeRestart adopt BEFORE ensureSession, whose own adoption is then a no-op). */
const adoptedTranscripts = new Map<string, string>();

/** Consume the SDK message stream for a session until it ends or throws. */
async function consume(session: Session): Promise<void> {
  let endedByInterrupt = false;
  let diedMessage: string | undefined; // #227: the throw that ended the loop (if any) — the reason a pre-init death is reported
  let diedAt: number | undefined;
  try {
    for await (const raw of session.q) {
      const msg = raw as unknown as SdkMessage;
      if (session.detached) continue;
      // Progress stamp (issue #90): refreshed by EVERY message, so a turn that
      // is still emitting anything at all is provably alive and the gate
      // watchdog will never touch it. See Session.lastStreamAt.
      const streamNow = Date.now();
      session.lastStreamAt = streamNow;
      // REAL-STREAM progress clock (issue #174 clock-pollution): bumped ONLY
      // HERE (a genuine stream message), never at turn-arm in promptStream. The
      // boot-wedge detector reads THIS, so repeated bus-wake deliveries (which
      // arm turns and bump lastStreamAt) can no longer hold the silence window
      // open forever on a session that never actually emitted. See
      // Session.lastStreamMessageAt.
      session.lastStreamMessageAt = streamNow;
      // PROOF OF LIFE (issue #174): the first message on the stream proves the
      // CLI got past session init and is consuming its opening turn. Set once;
      // the boot-wedge watchdog stands down forever after this. Placed here, at
      // the SAME point as the progress stamp, because "a message arrived" is
      // exactly what both facts record. SessionStart hook events precede init,
      // so they are NOT proof of life (isProofOfLifeMessage).
      if (!session.firstMessageSeen && isProofOfLifeMessage(msg)) {
        session.firstMessageSeen = true;
        clearBootStall(session);
        // F6: a CLI that speaks before ANY brief was claimed is already running this conversation (a keeper REATTACH — a fresh CLI
        // inits only after its first user message, MEASURED on claude 2.1.284): nothing is owed to it, so the snapshot must not be re-sent.
        if (session.openingBrief === undefined) session.owedBrief = undefined;
      }
      // #252 D1b (rows 29/30): model output with NO app-yielded turn in flight = the CLI started a turn
      // itself (cron, /loop, a task-notification). The pause trap interrupts it when this member is paused.
      if (session.turnGate === null && !session.unexplainedTurnSeen && !session.stopping && (msg.type === 'assistant' || msg.type === 'stream_event')) {
        session.unexplainedTurnSeen = true;
        notifyTurnStart(session.wsId);
      }
      if (session.turnGate === null && !session.mainTurnSeen && !session.stopping && (msg.type === 'assistant' || msg.type === 'stream_event') && !msg.parent_tool_use_id) {
        session.mainTurnSeen = true;
        noteTurnStarted(session.wsId); // #1136: once per CLI-started turn
      }
      // #1135: main-thread output with no turn of ours in flight = a newer turn (a background sub-agent's messages are not one).
      if (session.turnGate === null && !session.stopping && (msg.type === 'assistant' || msg.type === 'stream_event') && !msg.parent_tool_use_id) {
        session.localTurn = false;
        turnWatcher?.turnStarted(session.wsId);
      }
      // #1078: read BEFORE emitting — the turn-end's subscribers ask `sdkCliTurn` synchronously.
      const named = namedTurnUuids(msg as Parameters<typeof namedTurnUuids>[0]);
      if (named.length) session.cliNamesTurns = true;
      // #1212: a result naming ANY message of the held turn ends that turn.
      session.resultOfAnotherTurn = msg.type === 'result' && resultEndsAnotherTurn({ gateUuid: named.find((u) => session.gateTurnMessages.has(u)) ?? session.gateTurnUuid, named, cliNamesTurns: session.cliNamesTurns === true, originKind: (msg as { origin?: { kind?: string } }).origin?.kind });
      // #1215: a reply cut by Ctrl/Cmd+Enter is no failure. The turn goes on for the message it left unread (`carryUnreadMessages`).
      let cutByReadNow = false;
      if (msg.type === 'result' && session.readNowUuid) {
        cutByReadNow = (msg as { subtype?: string }).subtype === 'error_during_execution' && !named.includes(session.readNowUuid);
        if (cutByReadNow) session.interruptRequested = true; // no error row, no retry
        session.readNowUuid = undefined;
      }
      markMessagesRead(session, named, streamNow);
      // A CLI that turned out not to name what it read (reattached, older): what it holds is read when its turn ends.
      if (msg.type === 'result' && !readsMidTurn(session)) noteRead(session, session.waiting.filter((w) => w.handed).map((w) => w.uuid));
      for (const u of named) session.namedUuids.add(u);
      if (named.length) noteRead(session, named); // #1214: BEFORE the frame is emitted — the message sits above the reply to it
      // A message the CLI cancelled on its own (a cancel-pending mark) will never be read.
      const life = msg as { type?: string; state?: string; command_uuid?: string };
      if (life.type === 'command_lifecycle' && life.state === 'queued' && life.command_uuid) session.cliReceived.add(life.command_uuid);
      if (life.type === 'command_lifecycle' && life.state === 'cancelled' && life.command_uuid && !session.takingBack.has(life.command_uuid)) {
        const gone = waitingByUuid(session, life.command_uuid);
        if (gone?.handed) discardWaiting(session, gone);
      }
      const emitted = emitFrom(session, msg);
      // #227 D7: init is proof of LIFE, not of delivery. While the claimed brief's first turn is undecided this message may decide it:
      // the first non-error output delivers the brief; the turn's ERRORED END (`result is_error` — the synthetic API-error assistant
      // message before it is neither output nor the end) leaves it owed. A user-requested interrupt is not a failed start.
      const briefUndecided = session.openingBrief !== undefined && session.briefOutcome === undefined;
      // #1136: read before failFirstTurn — its own stop of a failed first turn is not the app cutting the turn.
      const appStop = session.stopping;
      if (briefUndecided || !session.firstOutputSeen) {
        const sig = classifyTurnMessage(msg as unknown as Parameters<typeof classifyTurnMessage>[0]);
        if (sig.kind === 'output') {
          if (!session.firstOutputSeen) {
            session.firstOutputSeen = true;
            clearStaleStartErrors(session); // F7: a healthy session ends the story of failures that predate it
          }
          if (briefUndecided) confirmOpeningTask(session);
        } else if (briefUndecided && sig.kind === 'error' && sig.terminal && !intentionalEnd(session)) {
          const rendered = emitted.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
          failFirstTurn(session, rendered ?? sig.text);
        }
      }
      // Persist the SDK session id the first time the stream reports it, so
      // re-opening the structured view resumes THIS conversation (see the
      // `resume` option in ensureSession). The id is stable across a session's
      // turns; only write on change to avoid needless store saves.
      const sid = (msg as { session_id?: string }).session_id;
      if (sid && sid !== session.persistedSessionId) {
        session.persistedSessionId = sid;
        void persistSessionId(session.wsId, sid);
      }
      // #1137: every turn end, errored or interrupted included (one miss per turn); a built-in command is no turn.
      if (msg.type === 'result' && !session.localTurn) stampTurnEnd(session.wsId);
      if (msg.type === 'result') {
        // #1135: a turn that ended on its own (no error, no turn limit, no Stop) — read BEFORE the gate opens for the next one.
        const end = msg as { subtype?: string; is_error?: boolean; result?: unknown };
        if (end.subtype === 'success' && end.is_error !== true && !session.interruptRequested && !session.localTurn && typeof end.result === 'string' && end.result.trim()) {
          const answerQueued = hasPendingAnswer(session);
          turnWatcher?.turnEnded(session.wsId, { agentMessage: end.result, superseded: session.resultOfAnotherTurn === true, answerQueued });
        }
        // D3: a `result` means the CLI has finished its first turn, so a
        // graceful stop can now reach the keeper through the SDK's stdin-end.
        // Latched (never reset): once ANY result has landed, the query's stdin
        // is serviceable and sdkStop's graceful close terminates without the
        // no-result fall-through kill. See Session.sawResult.
        session.sawResult = true;
        session.unexplainedTurnSeen = false;
        session.mainTurnSeen = false;
        // #1212: the messages this result settles, and those of the turn it left unread.
        const { settled, unread } = splitAtResult(session.gateTurnMessages, named);
        if (cutByReadNow) session.interruptRequested = false; // not a Stop: the row stays `running` for the message's turn
        // Turn boundary — the interrupt (if any) is fully accounted for, so
        // reset the flag: it must not linger and mislabel/suppress a FUTURE
        // turn's genuine error as interrupt fallout. (emitFrom already ran for
        // this result, so its suppression saw the flag still set.)
        // The CLI fires no Stop hook for a user interrupt (its transcript has no stop_hook_summary after « [Request interrupted
        // by user] »), so this result is the ONLY turn end the dot hears of — without it the row stayed `running` for good.
        if (session.interruptRequested) settleInterruptedTurn(session.wsId);
        session.interruptRequested = false;
        // The turn ran to a boundary — the pending-prompt insurance (sdkSend)
        // has served its purpose; drop it so a later reopen can't replay.
        // Only what this session no longer holds: a blanket clear also deleted
        // the insurance for turns STILL queued behind this one, unrun (#112).
        if (store.getWorkspace(session.wsId)?.sdkPendingPrompts?.length) {
          const stillQueued = new Set<string>();
          for (const m of session.queue) if (m.uuid) stillQueued.add(m.uuid);
          for (const u of turnUuids(session.resultOfAnotherTurn ? session.gateTurnMessages : unread)) stillQueued.add(u); // handed over, not run yet
          for (const w of session.waiting) stillQueued.add(w.uuid); // still in the tray (a restored one is in no turn set) — #1214
          if (stillQueued.size === 0) {
            void clearPendingPrompts(session.wsId);
          } else {
            // Filtered INSIDE the write chain: a list read here and written later would restore an entry withdrawn in between (#1075).
            void mutatePendingPrompts(session.wsId, (pending) => partitionLivePrompts(pending, stillQueued).live);
          }
        }
        // Resolve any parked permission (belt & suspenders) and
        // open the gate so the next queued turn can proceed.
        for (const [id, resolve] of session.pending) {
          resolve({ behavior: 'deny', message: 'turn ended' });
          session.pending.delete(id);
        }
        // Same sweep for the #21 answerables — a turn cannot end with one of
        // these still parked, and leaving a promise dangling would wedge the
        // SDK's control channel. `cancelled`/`cancel` are each mechanism's
        // "dismissed without a user choice", so the CLI/MCP server applies its
        // own default rather than waiting on a card nobody will answer.
        for (const [id, resolve] of session.pendingDialogs) {
          resolve({ behavior: 'cancelled' });
          session.pendingDialogs.delete(id);
        }
        for (const [id, resolve] of session.pendingElicitations) {
          resolve({ action: 'cancel' });
          session.pendingElicitations.delete(id);
        }
        // #1136: the turn is over, so nothing of it is parked (one parked before a restart and never re-sent included), and its formal-question mark goes.
        for (const key of parkedRequestIds(session.wsId)) if (SIDE_REQUEST.test(key) && !session.liveAnswerables.has(key)) noteSettled(session.wsId, key);
        noteTurnOver(session.wsId);
        syncHumanWaits();
        // #69: an `error_max_turns` result needs no special handling HERE —
        // MEASURED, the cap is per-TURN and the session recovers on its own
        // (4 of 4 queued prompts ran, alternating exhaust/succeed). The turn
        // is already normalized to a `turn-end` with stopReason 'max_turns';
        // what was missing was telling the HUMAN, which emitFrom now does.
        // See the third correction in docs/research/issue-69-maxturns-findings.md.
        // #789: the CLI fires NO Stop (nor StopFailure) hook for a turn an API error ended — the dot stayed `running` (liveness skips it) for 29 h. Settle it, then
        // retry / mark errored; a clean result ends the failure run. A 429 is the usage-limit path's (it owns the status), an interrupt left no error row.
        {
          const errEv = emitted.find((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error');
          if ((msg as { is_error?: boolean }).is_error === true && errEv) {
            if (errEv.apiErrorStatus !== 429) {
              settleErroredTurn(session.wsId);
              noteTurnError(session.wsId, { message: errEv.message, apiErrorStatus: errEv.apiErrorStatus, input: session.resultOfAnotherTurn ? null : (session.readNowInput ?? session.lastTurnInput ?? null), appStop });
            }
          } else if ((msg as { is_error?: boolean }).is_error !== true) {
            noteTurnOk(session.wsId);
            if (!session.localTurn) noteTurnResumed(session.wsId);
          }
        }
        // #1078: the gated turn has not ended — releasing it would hand the next one over early and bind a reply to the wrong turn.
        if (session.resultOfAnotherTurn) {
          session.resultOfAnotherTurn = false;
          // #1212: a turn that slipped in before a carried one closed the view again.
          if (session.gateTurnMessages.size > 0 && [...session.gateTurnMessages.values()].every((m) => m.awaiting)) {
            session.turnHasOpener = false; // #1214: that turn read none of them — the first one the CLI names next opens its own
            showHeldTurnRunning(session);
          }
          continue;
        }
        for (const [u, m] of settled) {
          m.awaiting = false;
          settleDelivery(u, true);
        }
        if (carryUnreadMessages(session, unread)) continue;
        releaseTurnGate(session);
        // #317: no getContextUsage() here — its count_tokens burst holds the NEXT prompt in the CLI
        // (rig: scripts/session-budget/turn-boundary.mjs). The gauge reads per-call usage; `/context` gives the breakdown.
        // #466: tell the handoff host a turn ended (bound nudge; a scheduled handoff runs here, with nothing queued).
        notifyTurnEnd({ wsId: session.wsId, sessionId: session.persistedSessionId, queueLen: session.queue.length });
        // #124 D4: re-drive parked inbox mail at the turn boundary. A peer
        // delivery that timed out waiting for a running turn to START was
        // withdrawn and parked in the durable inbox; nothing starts a new turn
        // when this one ends, so the mail sat unseen until the watchdog
        // "recycled" a healthy idle session (into D1/D2 — the user-visible "not
        // responding"). When this session has nothing queued of its own and the
        // inbox holds blocks, release the FIRST through the exactly-once path
        // (`releaseInboxBlock`, the ONLY remover). One block per boundary: the
        // turn it starts produces its own `result`, which re-drives the next.
        // Fire-and-forget: the gate
        // is already open (releaseTurnGate ran above), so releaseInboxBlock's
        // sendAwaitingStart can start the new turn; awaiting it here would block
        // the consume loop on a full delivery round-trip.
        // Skip entirely while a re-drive is already in flight (F2): the queue
        // does not yet reflect a just-dispatched re-drive (queue.length stays 0
        // in the delivery-start window), so a second result in that window would
        // otherwise re-dispatch — releasing the SAME block twice (two turns for
        // one message) or a DIFFERENT block out of order. One in-flight re-drive
        // at a time keeps the "one block per boundary, in order" contract; the
        // in-flight release's own turn produces the next boundary.
        {
          // ONE owner of the decision: `shouldRedriveInbox`. (An earlier draft pre-filtered
          // the disk read on the same conditions — a second copy of the guard that masked
          // every mutant of the first. A once-per-turn read of a tiny file is not worth it.)
          const parked = readInbox(session.wsId);
          if (
            shouldRedriveInbox({
              queueLen: session.queue.length,
              cleared: session.cleared === true,
              parkedCount: parked.length,
              inFlightCount: session.inboxRedriveInFlight.size,
              // #252 (ledger #261 row 23): a re-drive starts a turn — parked mail stays parked while paused.
              paused: pauseRefusalById(session.wsId, 'auto') !== null,
            })
          ) {
            const key = parked[0].text.trim();
            session.inboxRedriveInFlight.add(key);
            void releaseInboxBlock(session.wsId, parked[0].text)
              .catch((e) => log.warn(`agent-sdk: inbox re-drive failed for ${session.wsId}`, e))
              .finally(() => session.inboxRedriveInFlight.delete(key));
          }
        }
      } else if (msg.type === 'conversation_reset') {
        // #90 root-cause: a reset (/clear, plan-mode exit, CLI "loop detected")
        // abandons the in-flight turn — its `result` belongs to a defunct
        // conversation and can never come — so release the gate here or it
        // strands forever on a still-live session. Non-destructive (same effect
        // as a normal turn end); layer-2 watchdog remains the cause-agnostic
        // backstop. Rig: scripts/wedge90-rigs/upstream-cause.mjs.
        releaseTurnGate(session);
      }
    }
  } catch (err) {
    // interrupt() surfaces here as a throw (spike d) — expected terminal state,
    // not a crash. Emit a normal error event; the session is done. "Interrupted"
    // is keyed on OUR OWN interrupt request first — a bare /abort/ text match
    // relabeled genuine crashes "Turn interrupted." and skipped their log line.
    const message = err instanceof Error ? err.message : String(err);
    const interrupted =
      session.interruptRequested || /error_during_execution|ede_diagnostic/i.test(message);
    // D1: a session we are already STOPPING whose socket is preempted by a
    // legitimate new client surfaces the SDK's synthetic `exited with code -1`
    // here (a restart's fresh hello destroys the old facade's socket → close
    // handler emits exit -1 → consume() throws). That is the stop we asked for,
    // not a crash — painting a red `exited with code -1` row on the conversation
    // the user just replaced is the false alarm the audit flagged. Scoped to
    // stopping AND a -1 exit so a genuine crash of a live session still errors.
    const preemptedWhileStopping = session.stopping && /exited with code -1\b/.test(message);
    // #148: an INTENTIONAL restart tore this session down, which makes the
    // keeper synthesize exit(-1), thrown here as "Claude Code process exited
    // with code -1". The DISCRIMINATOR is the explicit `restartRequested`
    // marker set by sdkRestart, NEVER the exit code or timing — a genuine crash
    // (kill -9) also exits -1 but leaves the marker UNSET, so it still renders
    // the red error box (the #148 look-alike must-FAIL arm). The pure
    // `classifyConsumeTermination` owns this decision so a unit test drives the
    // SAME code (agent-sdk itself can't be imported under strip-types, #132).
    // The restart marker WINS over `interrupted` deterministically (D-H2): a
    // restart rides the SDK interrupt, so the label must not depend on whether
    // the throw looked interrupt-shaped.
    const outcome = classifyConsumeTermination({
      cleared: session.cleared === true,
      interrupted,
      restartRequested: session.restartRequested,
      preemptedWhileStopping,
      hibernating: session.hibernating === true,
    });
    // A restart is NOT an interrupt for the downstream turn-end/usage-limit
    // bookkeeping — it is intentional teardown. Only a genuine interrupt (the
    // `interrupted` outcome) marks the ended turn as interrupt-ended.
    endedByInterrupt = outcome.kind === 'interrupted';
    switch (outcome.kind) {
      case 'suppress':
        break;
      case 'interrupted':
        // An interrupt is the user's own action, not a failure — a quiet
        // `interrupted` notice (the fold collapses it into the stream's
        // "[Request interrupted by user]" marker when that already rendered).
        emit(session.wsId, {
          type: 'notice',
          kind: 'interrupted',
          seq: session.ctx.seq++,
          at: (session.ctx.now ?? Date.now)(),
          text: 'Interrupted by user',
        });
        break;
      case 'restarted':
        // Neutral restart row (#148), built by the ONE shared builder both the
        // live path (here) and the backfill (sdkHistory) call — so the live row
        // and the reopened row are byte-identical (#57). No red, no ERROR level.
        emit(session.wsId, makeRestartNotice(session.ctx, outcome.trigger));
        break;
      case 'stopped':
        // D1: a legitimate new client preempted this already-stopping session's
        // socket → synthetic exit -1. Surface the stop it is (quiet notice), not
        // the red error banner. No warn log (below): it is not a failure.
        emit(session.wsId, {
          type: 'notice',
          kind: 'interrupted',
          seq: session.ctx.seq++,
          at: (session.ctx.now ?? Date.now)(),
          text: 'Session stopped',
        });
        break;
      case 'error':
        diedAt = (session.ctx.now ?? Date.now)();
        diedMessage = message;
        // #227 D7: a first turn that already ERRORED was reported (failFirstTurn) — the CLI's exit that follows is the same failure, one row.
        if (session.briefOutcome !== 'failed') {
          emit(session.wsId, {
            type: 'error',
            seq: session.ctx.seq++,
            at: diedAt,
            message,
            apiErrorStatus: null,
            willRetry: false,
          });
        }
        break;
    }
    if (outcome.kind === 'error') {
      // Only a genuine failure is logged — a restart is intentional teardown, not
      // a crash (logging it would read as a spurious failure on every restart).
      log.warn(`agent-sdk: session ${session.wsId} consume loop errored`, err);
    }
    // A stream-surfaced BAD-RESUME error (the transcript for ws.sdkSessionId is
    // gone / the id is malformed) would otherwise wedge EVERY future send into
    // the same failure: ensureSession never awaits the subprocess, so the resume
    // failure surfaces HERE, not in sdkSend's catch where the original guard
    // lived (silent-failure audit H3). Clear the id on the positive signal only;
    // transient failures keep it so a later send resumes the same conversation.
    // #232: a refused id clears to '' (never undefined — a hasInput ws would re-adopt the same transcript at the next first action; `refusedResumeClearValue` — a kept
    // child still OWING its brief keeps `undefined`, so Restart re-delivers it). Real refusal shape
    // (MEASURED, SDK 0.3.241 + CLI 2.1.291): a `result/error_during_execution` message, then "returned an error result: No conversation found".
    if (isBadResumeError(message)) {
      const wsNow = store.getWorkspace(session.wsId);
      if (wsNow?.sdkSessionId) {
        const wasAdopted = session.adoptedResume !== undefined && wsNow.sdkSessionId === session.adoptedResume;
        if (wasAdopted) log.warn(`agent-sdk: ${session.wsId} adopted terminal transcript ${session.adoptedResume} did not resume (the CLI refused it) — cleared, the next start is fresh`);
        void persistWorkspacePatch(session.wsId, { sdkSessionId: refusedResumeClearValue(wsNow) });
      }
    }
  } finally {
    closeMemberCommands(session, endedByInterrupt || session.interruptRequested === true); // #1156
    clearBootStall(session);
    // #227: a session that ended before its claimed brief's first turn produced anything is a FAILED START — unwind the brief (owed
    // again); unless it was stopped on purpose, persist the reason (the Agent view row re-renders after reload); tell spawn's wait.
    const intentional = intentionalEnd(session, endedByInterrupt);
    if (session.openingBrief !== undefined && session.briefOutcome === undefined) {
      // F1: an INTENTIONAL end (stop / Restart / boot-wedge recycle / hibernate / interrupt) KEEPS the pending-prompt copy — Restart-fresh and
      // the recycle re-read it to redeliver the opening prompt; only a crash drops it (the next claim drops stale copies itself).
      unwindOpeningTask(session, { keepPending: intentional });
      if (!intentional) {
        const reason = diedMessage ?? 'the agent process exited before producing any output';
        if (diedMessage === undefined) {
          diedAt = (session.ctx.now ?? Date.now)();
          emit(session.wsId, { type: 'error', seq: session.ctx.seq++, at: diedAt, message: reason, apiErrorStatus: null, willRetry: false });
        }
        void persistStartError(session.wsId, diedAt ?? Date.now(), reason);
        settleTurn(session, { state: 'failed', reason, cause: 'exit' });
      } else {
        settleTurn(session, { state: 'failed', reason: 'the session was stopped before its first turn', cause: 'exit' });
      }
    } else {
      settleTurn(session, { state: 'unknown' }); // nothing was waiting on a brief; a no-op once settled
    }
    // ── Close the ledger BEFORE dropping the session (silent-failure audit
    // H1/H2). Without this, an iterator that ends mid-turn (subprocess died,
    // worker shutdown, kill) left the folded view `running` forever — elapsed
    // timer counting up, composer stuck on "Queue", interrupt a dead button.
    const hadOpenTurn = session.turnGate !== null && !session.cleared;
    const undelivered = session.cleared ? 0 : session.queue.length + awaitingCount(session.gateTurnMessages); // #1212: handed over and never read, too
    if (undelivered > 0) {
      // Queued turns that never reached the model: their user-message echoes
      // are already in the transcript, so say plainly that they were dropped —
      // a transcript that LOOKS sent but never was is the worst kind of lie.
      // The same truth is owed to the SENDER of an inter-agent message, who
      // otherwise holds a 'Delivered (live)' receipt for a message that died
      // here and is never told (issue #57 fault b).
      settleQueuedAsDropped(session);
      showDropped(session);
      session.queue.length = 0;
      emit(
        session.wsId,
        stamp(session.ctx, {
          type: 'error',
          message: `${undelivered} queued message${undelivered === 1 ? ' was' : 's were'} not delivered because the session ended — send again.`,
          apiErrorStatus: null,
          willRetry: false,
        }),
      );
    }
    if (hadOpenTurn || undelivered > 0) {
      const turnEnd = stamp(session.ctx, {
        type: 'turn-end' as const,
        isError: !endedByInterrupt,
        stopReason: (endedByInterrupt ? 'interrupted' : 'error') as AgentStopReason,
        numTurns: 0,
        costUsd: null,
        usage: null,
        resultText: null,
        sessionId: session.persistedSessionId ?? '',
        durationMs: null,
      });
      emit(session.wsId, turnEnd);
      // #74 (review-74 R2): this synthetic turn-end BYPASSES `emitFrom`, where
      // the usage-limit latch lives — `emitFrom`'s only call site is the stream
      // loop, and this path builds and emits its own event directly. Without
      // this check the sequence
      //     rate_limit_event{rejected} → subprocess DIES before any `result`
      // is never marked `usage_limit` and is therefore never auto-resumed. It
      // satisfies every gate in the feature; it simply never reaches them.
      //
      // That is plausibly the ACTUAL wave-6 shape this ticket exists to fix:
      // the coordinator's CLI exited rather than returning a result, so the
      // motivating incident may be exactly the case the first cut missed.
      //
      // `endedByInterrupt` is excluded deliberately: a user-requested stop is
      // not a limit death, and auto-resuming it would restart a session the
      // human just interrupted.
      if (!endedByInterrupt && session.rateLimitHit) {
        void markStoppedOnUsageLimit(session.wsId, session.rateLimitHit.resetsAtMs);
      } else if (!intentional) {
        noteTurnStopped(session.wsId); // #1136: the CLI died mid-turn, nothing retries it
      }
      session.rateLimitHit = undefined;
    }
    // Release any waiter and drop the session; the renderer can restart it.
    session.stopping = true;
    session.pump?.();
    session.turnGate?.();
    // D2: remove ONLY ourselves. `sessions` is keyed by wsId, not by identity,
    // so an unconditional `delete(wsId)` here deletes whatever session currently
    // owns the slot — which, after a stop→restart, is the SUCCESSOR (session B):
    // `sdkStop` removed A and A's still-unwinding consume loop would then evict
    // B. B keeps running but `sdkHasSession` reads false, peer deliveries return
    // `'none'` (the only path to it, sdk-delivery.ts) and the next send spawns a
    // rival third session. Delete + reconcile only while WE still own the slot.
    if (sessions.get(session.wsId) === session) {
      sessions.delete(session.wsId);
      // Status-dot reconciliation floor: once the SDK subprocess is gone — natural end, interrupt, crash,
      // or kill — the agent can't be `running`, so self-heal a dot the activity `stop` hook may not have
      // flipped (a crash never fires it). reconcileExited itself no-ops unless status is currently
      // `running`. Inside the identity guard: a live successor's dot must not be floored by the
      // predecessor's teardown.
      reconcileExited(session.wsId);
      if (diedMessage !== undefined) dropParkedAsks(session); // its CLI is gone: nothing can answer
    }
  }
}

/** Start (lazily) the SDK session for a workspace and return it. Idempotent —
 *  returns the existing session if one is live. */
/** In-flight ensureSession promises, keyed by wsId. The sessions map is only
 *  populated at the END of a (multi-await) start, so two near-simultaneous
 *  callers — a send racing the lazy keeper reattach (sdkAttachIfDetached), or
 *  a peer delivery racing a user send — would BOTH pass the `sessions.get`
 *  check and spawn two rival query()/keeper clients (the second's hello
 *  preempts the first's socket). Coalesce them onto one start instead. */
const ensuring = new Map<string, Promise<Session>>();

function ensureSession(wsId: string): Promise<Session> {
  const existing = sessions.get(wsId);
  if (existing && !existing.stopping) return Promise.resolve(existing);
  const inFlight = ensuring.get(wsId);
  if (inFlight) return inFlight;
  const p = ensureSessionInner(wsId).finally(() => ensuring.delete(wsId));
  ensuring.set(wsId, p);
  return p;
}

async function ensureSessionInner(wsId: string): Promise<Session> {
  const existing = sessions.get(wsId);
  if (existing && !existing.stopping) return existing;

  let ws = store.getWorkspace(wsId);
  if (!ws) throw new Error(`unknown workspace: ${wsId}`);

  // #226: sandbox agents are PAUSED pending #220 — refuse at THE funnel every start/resume/wake
  // shares, before any side effect (rewind cut, hibernation clear, env, spawn), naming the pause.
  const paused = sandboxPausedMessage(ws);
  if (paused) throw new Error(paused);

  // A pending rewind cut (ws.sdkRewindCut, see sdkRewind), consumed EXACTLY ONCE.
  // A rewind can't truncate a running session — the cut is a `query()` START
  // option — so it is parked and applied lazily by the next start. Cleared
  // before any `await` (the store updates in memory synchronously) so a later,
  // unrelated resume never re-truncates the conversation.
  const pendingRewindAt = ws.sdkRewindCut || undefined;
  if (pendingRewindAt) void persistWorkspacePatch(wsId, { sdkRewindCut: undefined });

  // A structured session is about to (re)start — the single funnel for every
  // SDK start, resume and wake — so this workspace is no longer hibernated.
  // Clearing here rather than at each call site (sdkSend/sdkWake/sdkDeliver)
  // means no restore path can forget to drop the chip.
  clearHibernated(wsId);
  turnOutcomes.delete(wsId); // #227 D6: a new session starts unsettled

  // #230 (#228 O1/F1): a legacy terminal-only ws (hasInput, no sdkSessionId) adopts its terminal transcript at THIS funnel, so any first
  // action (composer, `!cmd`, MCP popover) resumes it; after the sandbox refusal, and `ws` is re-read for resolveResumeId below.
  await adoptTerminalTranscript(wsId);
  ws = store.getWorkspace(wsId) ?? ws;

  // Env parity with the terminal spawn (installOrchestraHooks + account inheritance +
  // CLAUDE_CONFIG_DIR). `remote` is always false here while sandbox agents are PAUSED (#226,
  // refused above) — the remote branches below are dead until #220 restores them.
  const remote = ws.host?.kind === 'sandbox';

  // Validate the worktree BEFORE the SDK spawns `claude` there. The SDK's
  // spawnLocalProcess passes this as cwd; a missing/non-directory path throws a
  // cryptic `spawn ENOTDIR` deep in the SDK that our old silent catch hid ("send
  // does nothing"). Throw a clear, actionable
  // error the caller surfaces. Remote worktrees live in the container — skip.
  if (!remote) {
    let ok = false;
    try {
      ok = fs.statSync(ws.worktreePath).isDirectory();
    } catch {
      ok = false;
    }
    if (!ok) {
      throw new Error(
        `Workspace directory not found: ${ws.worktreePath}. The worktree may have been removed — recreate it or delete this workspace from the sidebar.`,
      );
    }
  }
  if (!remote) {
    await installOrchestraHooks(ws.worktreePath).catch((err) =>
      log.warn(`agent-sdk: hook install failed for ${wsId}`, err),
    );
    await ensureWorkspaceGitIdentity(ws); // #513: every session start (spawn, restart, wake, restore) — idempotent, never throws
    if (ws.accountId) {
      const account = store.accounts.find((a) => a.id === ws.accountId);
      if (account) {
        await syncAccountInheritance(account, { caller: 'spawn-sdk' }).catch((err) =>
          log.warn(`agent-sdk: account-inherit sync failed for ${wsId}`, err),
        );
      }
    }
  }

  // Honor the workspace's chosen permission mode (set by the Permissions
  // dropdown, persisted so a pre-session choice sticks). Defaults to BYPASS:
  // Orchestra's whole model is autonomous agents in isolated worktrees — full
  // permissions matter more than a per-tool prompt wall (explicit user decision, 2026-07-21).
  const permissionMode: AgentPermissionMode = ws.sdkPermissionMode ?? 'bypassPermissions';
  // #379: a NEW key for every session start; it only becomes THE live key if this start actually spawns a CLI (the facade registers it at a
  // fresh keeper spawn) — an attach to a surviving keeper keeps that CLI's own key, and this one is dropped unused.
  const sessionKey = remote ? undefined : mintSessionKey();
  const { env: sdkEnv } = await buildSdkEnv(ws, { sessionKey });
  const session: Session = {
    wsId,
    // q is assigned right after — the generator/canUseTool close over `session`,
    // not over `q`, so the forward reference is safe.
    q: undefined as unknown as Query,
    // Shared, monotonic across session restarts — see `seqCursors`. NOT a fresh
    // `{seq: 0}`: the renderer's transcript outlives this Session, and restarting
    // the counter mints ids that collide with rows already in it.
    ctx: cursorFor(wsId),
    queue: [],
    waiting: [],
    holdHanding: 0,
    queueOps: Promise.resolve(),
    takingBack: new Set(),
    cliReceived: new Set(),
    turnHasOpener: true,
    namedUuids: new Set(),
    humanTurns: new Set(),
    answerTurns: new Set(),
    localTurn: false,
    pump: null,
    turnGate: null,
    lastStreamAt: Date.now(),
    // Stamped at spawn like lastStreamAt: a boot that NEVER emits ages from
    // spawn, so decideBootWedge's silence window elapses even if no stream
    // message ever arrives (issue #174 clock-pollution).
    lastStreamMessageAt: Date.now(),
    firstMessageSeen: false,
    gateTurnUuid: null,
    gateTurnMessages: new Map(),
    gateTurnHuman: false,
    turnStartedAt: null,
    turnEndedAt: null,
    pending: new Map(),
    pendingAsks: new Map(),
    liveAnswerables: new Map(),
    pendingDialogs: new Map(),
    pendingElicitations: new Map(),
    stopping: false,
    permissionMode,
    bgTasks: {},
    openToolUses: new Map(),
    pendingLocalContext: [],
    recentEchoes: [],
    sawResult: false,
    inboxRedriveInFlight: new Set(),
    turnWaiters: [],
    createdAt: Date.now(),
  };

  // Resolve the query factory: a test override, else the dynamically-imported
  // real ESM SDK (never a static require — that crashes Electron at boot).
  const query = queryOverride ?? (await loadSdk()).query;

  // #178 seam (a) — the ONLY query({resume}) in the codebase. PROACTIVELY
  // validate the resume id against the on-disk transcript before handing it to
  // the SDK: a phantom id (one whose transcript is gone — minted by an earlier
  // partial or by sdkWake adoption, never by this wedged session, which emitted
  // no system/init) would otherwise dead-end the consume loop on "No
  // conversation found with session ID". `resolveResumeId` returns undefined
  // (start FRESH) for a missing id, the '' cleared marker, OR a phantom id, and
  // the real id (resume) only when its transcript exists. Everything downstream
  // that meant "resuming?" now reads THIS resolved value, not raw truthiness, so
  // a phantom fresh-start also gets the coordinator brief a fresh session is due.
  //
  // REMOTE/SANDBOX (reviewer-restart F1): the transcript-exists probe is a
  // LOCAL-disk check (`transcriptDir` = local account config dir + mangled
  // worktree). A sandbox session's CLI runs IN THE CONTAINER and writes its
  // transcript there — there is NO local `.jsonl`, so the local probe would
  // ALWAYS say "phantom" and silently discard a real remote conversation on
  // every reopen/restart. The phantom dead-end this seam defends against is a
  // LOCAL failure mode only; a remote id is not locally-provable, so the safe
  // direction for remote is the OPPOSITE — TRUST the id. Feed a probe that
  // returns true for remote, so `resolveResumeId` still drops undefined/'' (fresh)
  // but keeps a real remote id (resume). Local keeps the on-disk discriminator.
  const resumeId = resolveResumeId(ws.sdkSessionId, (id) =>
    remote ? true : transcriptExistsFor(ws, id),
  );
  // #230 F1: was the id we are about to resume the one an ADOPTION wrote (read once — the next start is judged on its own)?
  const adoptedId = adoptedTranscripts.get(wsId);
  adoptedTranscripts.delete(wsId);
  session.adoptedResume = adoptedId !== undefined && resumeId === adoptedId ? adoptedId : undefined;
  if (!remote && ws.sdkSessionId && !resumeId && ws.sdkSessionId !== '') {
    log.warn(
      `agent-sdk: ${wsId} sdkSessionId ${ws.sdkSessionId} has no transcript on disk — ` +
        `starting fresh instead of resuming a phantom conversation (issue #178)`,
    );
  }
  // The SDK's DEFAULT executable path resolves relative to its own module —
  // which, in the packaged app, is a bundled chunk inside app.asar. Spawning
  // through the asar (a file, not a directory) fails with `spawn ENOTDIR`,
  // invisible in dev where there is no asar. Drive the user's real `claude`
  // (the same binary the user's shell runs from PATH) instead. The packaged app
  // ships no SDK binary (excluded in package.json build.files), so no fallback there.
  const claudeBin = resolveClaudeBinary(sdkEnv);
  if (!claudeBin && !remote && isPackaged()) {
    throw new Error(
      '`claude` (Claude Code CLI) not found on PATH. Install it (curl -fsSL https://claude.ai/install.sh | bash), then restart Orchestra.',
    );
  }
  // Per-session debug black box (#177): every LOCAL session — HEADLESS included
  // — writes the CLI's verbose debug/stderr to a file under
  // `<ORCHESTRA_HOME>/logs/sessions/`, which OUTLIVES workspace deletion (unlike
  // the keeper's `keepers/<id>.log`, swept when the keeper dies, or anything in
  // the worktree). The SDK maps `debugFile` → the CLI `--debug-file <path>` flag
  // (the same surface the #176 rig used) — the arg flows through the keeper
  // spawn to the child. REMOTE/SANDBOX is excluded: its CLI runs in the
  // container, so a host path would resolve there, not on this host — the
  // measured gap (#177 incident 2026-09-21) was local headless spawns anyway.
  const debugFile = remote ? null : newSessionDebugLogPath(wsId);
  // Bound the black box the moment a new capture appears: age + total-bytes +
  // file-count caps, oldest evicted first, never the file we're about to write.
  if (debugFile) sweepSessionDebugLogs(debugFile);
  // #741: a member of a run the LOOP leads sees only the skills whose text does not point at verified-fanout / a ledger / a raw send (content, not names: user skills ride the config dir)
  const loopSkills = remote || !isLoopRun(resolveWaveRunId(ws), (id) => store.getWorkspace(id)) ? null : await (async () => { const cfg = workspaceAccountConfigDir(ws, undefined) || path.join(os.homedir(), '.claude'); return loopMemberSkillsOf(ws.worktreePath, cfg, await pluginSkillDirs(cfg)); })();
  session.q = query({
    prompt: promptStream(session),
    options: {
      ...(loopSkills ? { skills: loopSkills } : {}),
      // #177 — set BEFORE the rest so a future edit can't accidentally drop it
      // behind a conditional. `debugFile` implicitly enables debug mode.
      ...(debugFile ? { debugFile } : {}),
      cwd: remote ? '/workspace' : ws.worktreePath,
      includePartialMessages: true,
      // Emit periodic AI-generated one-line progress summaries for running
      // subagents (SDK `task_progress.summary`, e.g. "Analyzing auth module").
      // Drives the summary line on the "Background tasks" panel cards. The fork
      // reuses the subagent's model + prompt cache, so cost is typically
      // minimal (sdk.d.ts). The default `task_started`/`task_progress`/
      // `task_notification` heartbeats (usage + tool count) fire regardless —
      // this only adds the human-readable summary.
      agentProgressSummaries: true,
      // MUST include 'local': Orchestra writes ALL its per-workspace hooks
      // (auto-rename nudge, inbox delivery, comms-resurface, coordinator
      // reminder, field-guide, activity spool) into
      // `<worktree>/.claude/settings.local.json` — the SDK's `'local'` setting
      // source (sdk.d.ts: "'local' - Local settings (.claude/settings.local.json)").
      // A bare `claude` has NO source restriction, so it
      // loads all three by default and those hooks fire. Passing only
      // ['user','project'] here silently EXCLUDED the file every Orchestra hook
      // lives in — so in structured mode the branch was never auto-renamed, peer
      // messages were never delivered into context, and the coordinator brief
      // reminder never re-surfaced. Matching the terminal path means loading all
      // three. (Skills are `.claude/skills/` — project-discovered — so they load
      // regardless; only the settings-file hooks needed 'local'.)
      settingSources: ['user', 'project', 'local'],
      permissionMode,
      // Required by the SDK whenever permissionMode is (or is switched to)
      // 'bypassPermissions' — without it the CLI ignores bypass and falls back
      // to prompting/accept-edits. Safe to always set: it only *enables* bypass
      // to be honored; the active mode is still governed by `permissionMode`
      // (and live changes via `setPermissionMode`).
      allowDangerouslySkipPermissions: true,
      // Never let an UNSOLICITED cross-session peer message auto-run a paid
      // turn on an Orchestra-managed session. Any local Claude session can
      // address this one by peer name (ListAgents -> SendMessage) over the
      // CLI's messaging socket; with no policy set the CLI delivers it with no
      // hold and starts a model turn on its own ($0.13 measured, #13/#25).
      // Orchestra runs bypassPermissions by design, which is exactly the case
      // the CLI's unset "mode parity" default auto-delivers (bypass<->bypass).
      // 'hold' parks such a message for review without letting Claude act; it
      // does NOT touch `orchestra message`, which is a different channel
      // entirely (sdkDeliver / PTY / inbox file, never the peer socket).
      // Inline `settings` lands in the SDK's highest-priority "flag settings"
      // layer, so a stale value in the user's settings.json cannot override it,
      // and `settingSources` above (which carries every Orchestra hook) is
      // unaffected. See src/shared/cross-session-inbound.ts for the measurement.
      // `showThinkingSummaries` only changes what a thinking block SHOWS (empty by default since Opus 4.7), never
      // whether the model thinks — unlike `options.thinking`, which would override the user's own setting.
      // `fastMode` is asked for only when the human turned it on: an SDK session never runs fast without that opt-in.
      settings: withCrossSessionInboundPolicy({ showThinkingSummaries: true, ...(ws.sdkFastMode ? { fastMode: true } : {}) }),
      // Pinned: a later SDK defaults to 'initialize', and a CLI older than 2.1.327 exits at startup on it.
      settingsDelivery: 'argv',
      canUseTool: makeCanUseTool(session) as never,
      // #21 — the other two ways the CLI blocks on a human. Without these a
      // session that hits a dialog or an MCP elicitation stalls with no UI:
      // the dialog parks until the CLI's deadline, and the elicitation is
      // auto-declined. Both now park in the manager and surface as answerable
      // cards, exactly like a permission.
      //
      // `supportedDialogKinds` is REQUIRED for onUserDialog to ever fire (the
      // CLI only emits kinds declared here) and throws at option intake if
      // passed non-empty WITHOUT the callback — so the two are set together.
      onUserDialog: makeOnUserDialog(session),
      supportedDialogKinds: SUPPORTED_DIALOG_KINDS,
      onElicitation: makeOnElicitation(session),
      env: sdkEnv,
      ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}),
      // LOCAL sessions run the CLI behind the detached session KEEPER
      // (src/keeper/index.ts via keeper-client.ts): the subprocess belongs to
      // a tiny daemon instead of Electron main, so quitting Orchestra only
      // drops the socket (detach) and an in-flight turn keeps running; the
      // next ensureSession transparently REATTACHES to the live CLI (the
      // SDK's initialize handshake works mid-session and even redelivers
      // parked canUseTool permission requests — measured in
      // docs/spikes/keeper-findings.md). Remote/sandbox sessions keep the
      // SDK's own spawn (their process lives in the container). Typed `as
      // never` like canUseTool: the local SpawnedProcess mirror is
      // structurally identical but not nominally the SDK's.
      ...(remote
        ? {}
        : {
            spawnClaudeCodeProcess: makeKeeperSpawn(wsId, (pid, turnInFlight) => {
              log.info(
                `agent-sdk[${wsId}] reattached to detached keeper session (cli pid=${pid ?? '?'}, turnInFlight=${turnInFlight})`,
              );
              // Restore the turn state this app never saw the start of: the
              // fold flips running/turnStartedAt so the Working indicator and
              // interrupt affordance come back with the reattached turn.
              const live = sessions.get(wsId);
              if (live && !live.cleared) {
                const attachEv = stamp(live.ctx, { type: 'session/attach' as const, turnInFlight });
                emit(wsId, attachEv);
                // #252 D1b: a turn this app never yielded is RUNNING in the reattached CLI — the same "CLI-started turn" as consume()'s
                // detector (no app turnGate), so the pause interrupt must not read it as idle, and the observer must see it.
                if (turnInFlight) {
                  live.unexplainedTurnSeen = true;
                  live.mainTurnSeen = true; // the turn is the one running before: not a new start
                  notifyTurnStart(wsId);
                  void restoreHanded(live); // #1214
                }
              }
            }, dockerRelaySpecFor(sdkEnv.ORCHESTRA_RUN_ID, remote, ws),
            // #320: a FLEET MEMBER's keeper starts in its own memory scope when its run froze `memory_cap` ON. Read at THIS session start; a keeper
            // that is already running is attached to as it is (the facade only launches a keeper when none lives) — running sessions are never migrated.
            memoryCapSpecFor({ wsId, runId: sdkEnv.ORCHESTRA_RUN_ID, ws, remote, settings: store.getMemoryGuardSettings() }),
            // #379: registered by the facade just before it sends the `spawn` frame (a fresh CLI), never on an attach — the superseded session's key stops matching there.
            sessionKey ? () => registerSessionKey(wsId, sessionKey) : undefined) as never,
          }),
      // The workspace's model (frozen at creation / picked in the dropdown);
      // undefined = account default. `sdkSetModel`
      // switches it live.
      model: resolveLaunchModel(ws.model, store.getModelDefaults()),
      // Start on the workspace's chosen reasoning effort (the deck bar's Effort
      // slider, persisted like the model). Undefined falls back to the model's
      // own default. `options.effort` accepts 'max' (unlike the
      // persisted Settings.effortLevel, which is why Orchestra stores the choice
      // in ITS OWN store). `sdkSetEffort` switches it live.
      ...(ws.sdkEffort ? { effort: ws.sdkEffort } : {}),
      // Resume the workspace's prior structured session so re-opening the view
      // continues the conversation with its memory intact, instead of starting
      // blank. The captured session id is persisted on `ws.sdkSessionId` as the
      // stream reports it (see consume()). Absent → a fresh session.
      ...(resumeId ? { resume: resumeId } : {}),
      // Coordinator brief: an
      // coordinator's standing delegation brief is appended to the Claude Code
      // system prompt on a FRESH session only — on resume the persisted session
      // already carries it, so re-appending would duplicate it. Keyed on the RESOLVED `resumeId`, not
      // raw `ws.sdkSessionId`: a phantom-id fresh-start (#178) IS a fresh session
      // and must get the brief, so `!resumeId` (not `!ws.sdkSessionId`) is the
      // correct "is this fresh?" test. The `preset: 'claude_code'` keeps the full
      // default system prompt and only APPENDS the brief. Durable enforcement
      // across compaction is still the orchestrator-instruction SessionStart hook
      // (now loaded via the 'local' source above); this is the richer one-time
      // onboarding.
      ...(!resumeId && isDelegating(ws)
        ? {
            systemPrompt: {
              type: 'preset' as const,
              preset: 'claude_code' as const,
              append: delegationBrief(ws),
            },
          }
        : {}),
      // Track per-user-message file snapshots so `sdkRewind` can restore the
      // files a turn touched (`Query.rewindFiles` REQUIRES this — without it it
      // returns canRewind:false). Checkpoints only cover edits made AFTER the
      // flag is on, so sessions predating this feature rewind the conversation
      // only; the UI says so rather than implying a full restore. Note this is
      // incompatible with the SDK's `sessionStore` option (backup blobs aren't
      // mirrored) — Orchestra doesn't use one. See docs/spikes/rewind-sdk-findings.md.
      enableFileCheckpointing: true,
      // Truncate the resumed conversation to just before the message the user
      // rewound to. Set for exactly ONE restart (consumed below) — a rewind
      // tears the session down and the next send rebuilds it with this cut.
      ...(pendingRewindAt && resumeId ? { resumeSessionAt: pendingRewindAt } : {}),
      // A large cap: real turns end on their own; this only backstops runaways.
      maxTurns: 200,
    },
  });

  sessions.set(wsId, session);
  const wsAtStart = store.getWorkspace(wsId);
  if (wsAtStart && owesOpeningTask(wsAtStart)) session.owedBrief = wsAtStart.lastTask;
  // Fire-and-forget the consume loop; it self-cleans on end/throw.
  void consume(session);
  // No context-gauge seed here (#176): a boot-time getContextUsage() makes the CLI
  // burst ~90 API connections and wedged 5/7 metarepo first turns. Nor at turn end (#317).
  return session;
}

/** Max transcript bytes read for a history backfill — tail window; transcripts
 *  reach 10MB+ and the fold shouldn't balloon on them. */
const HISTORY_MAX_BYTES = 4 * 1024 * 1024;

/** The workspace's on-disk Claude Code transcript directory — the PINNED
 *  account's config dir (falling back to ~/.claude) + the mangled worktree
 *  path. Same resolution as `claude --continue` (see workspaces.ts). */
function transcriptDir(ws: Workspace): string {
  const base = workspaceAccountConfigDir(ws, undefined) || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects', mangleProjectDir(ws.worktreePath));
}
/** #614 — the same directory for the host's `transcripts` op (the Boucle's cost per ticket). */
export const transcriptDirOfWorkspace = transcriptDir;

/** Does the on-disk transcript `.jsonl` for `sessionId` exist under `ws`'s
 *  transcript dir? The PROACTIVE resume discriminator (#178): the exact test
 *  `sdkWake` uses to gate adoption (fs.existsSync of `<dir>/<id>.jsonl`), reused
 *  here so a resume never hands `query({resume})` a phantom id whose transcript
 *  is gone (the field "No conversation found" dead-end). Best-effort: a probe
 *  error is treated as "absent" (start fresh) — the safe direction. */
function transcriptExistsFor(ws: Workspace, sessionId: string): boolean {
  try {
    return fs.existsSync(path.join(transcriptDir(ws), `${sessionId}.jsonl`));
  } catch {
    return false;
  }
}

/** Run `fn` with `CLAUDE_CONFIG_DIR` pinned to a workspace's ACCOUNT config dir,
 *  restoring the previous value afterwards.
 *
 *  ## Why this exists (measured, SDK 0.3.241)
 *
 *  `listSessions` has no `configDir` option — it resolves the Claude home from
 *  `process.env.CLAUDE_CONFIG_DIR`, falling back to `~/.claude`. Orchestra pins
 *  every workspace to an ACCOUNT (`~/.claude-mc`, `~/.claude-perso`, …), and on
 *  a real multi-account home the default dir holds **nothing**: measured across
 *  31 workspaces with transcripts, listing with the var unset returned 0 for
 *  every one, and pinning it returned exactly the on-disk set (41/41, no
 *  asymmetry either way). So this pin is load-bearing, not cosmetic.
 *
 *  Mutating `process.env` is safe here despite the SDK memoizing its resolved
 *  home: the memo is keyed on the env value itself
 *  (`memoize(() => env.CLAUDE_CONFIG_DIR ?? ~/.claude, () => env.CLAUDE_CONFIG_DIR)`),
 *  so a changed value is a cache MISS, never a stale hit. Verified by
 *  alternating both accounts 60+ times in one process with no bleed.
 *
 *  Restored in a `finally` because main-process env is global: leaking a pinned
 *  value would silently re-home every LATER session lookup — including other
 *  workspaces on other accounts. */
async function withAccountConfigDir<T>(ws: Workspace, fn: () => Promise<T>): Promise<T> {
  const configDir = workspaceAccountConfigDir(ws, undefined);
  if (!configDir) return fn();
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
}

/** Session ids for a workspace's worktree, newest-first, via the SDK's own
 *  session index — the replacement for hand-rolled transcript-dir mtime
 *  scanning. Returns `[]` (never throws) so history stays fail-open.
 *
 *  Two non-default options, both measured and both load-bearing:
 *
 *  • **`includeWorktrees: false`** — the SDK DEFAULTS this to `true`, which
 *    walks every git worktree of the same repo. Orchestra runs ~24 agents in
 *    sibling worktrees of ONE repo, so the default pulled 24 sessions into a
 *    workspace that owns 8: every workspace's history would be contaminated
 *    with other agents' conversations. Scope is this worktree, exactly.
 *  • **`includeProgrammatic: true`** (the SDK default, pinned explicitly so a
 *    future default flip can't silently truncate us) — Orchestra's structured
 *    sessions are `sdk-ts` entrypoints, which is precisely what the
 *    "IDE session picker" spelling (`false`) filters OUT: measured 8 → 4 on a
 *    real workspace. */
async function sdkListSessionIds(ws: Workspace): Promise<SessionCandidate[]> {
  try {
    const listSessions = listSessionsOverride ?? (await loadSdk()).listSessions;
    const sessions = await withAccountConfigDir(ws, () =>
      listSessions({
        dir: ws.worktreePath,
        includeWorktrees: false,
        includeProgrammatic: true,
      }),
    );
    // Order newest-first — that ordering IS the newest-transcript fallback, so
    // it is asserted rather than assumed (tested in shared/session-discovery).
    // Scoping is done by the QUERY above (`dir` + includeWorktrees:false) and
    // deliberately NOT by filtering on each session's `cwd`: a workspace
    // promoted from scratch to a worktree records the OLD path there, and
    // filtering on it drops that workspace's entire history.
    return scopeSessionsToWorktree(sessions, ws.worktreePath);
  } catch (err) {
    log.warn(`agent-sdk: listSessions failed for ${ws.id}`, err);
    return [];
  }
}

/** Read a workspace's persisted on-disk session transcript and convert it into
 *  an AgentEvent stream for the structured view's history backfill. Returns []
 *  when there is nothing to backfill (no persisted id, file missing/empty).
 *  Fail-open: an unreadable transcript is a blank history, never an error.
 *
 *  ## Why discovery is SDK-backed but the READ is still raw JSONL
 *
 *  `getSessionMessages()` is the obvious counterpart to `listSessions()`, and
 *  it is deliberately NOT used: it returns a PARSED conversation chain that
 *  drops envelope fields this fold depends on. Measured on real transcripts
 *  (SDK 0.3.241), with positive controls — i.e. transcripts that actually
 *  contain the frames in question, so these are observed losses, not the
 *  vacuous "0 on a transcript that had none":
 *
 *  • **`origin` is stripped** (6/6 origin-bearing frames survived as messages,
 *    0 kept the field). That silently drops the claude.ai / peer / task-
 *    notification badge on every reopened externally-originated turn.
 *  • **`isCompactSummary` is stripped** (1/1 survived, flag gone). The fold
 *    turns that frame into a quiet `compact-boundary` notice; without the flag
 *    it renders as the full "This session is being continued from a previous
 *    conversation…" wall-of-text bubble.
 *
 *  It does correctly drop `isMeta` frames (5 on disk → 0 emitted), so the
 *  phantom-skill-bubble class is handled — but two of three envelope
 *  behaviours regress, so the raw read stays until the SDK preserves them.
 *  The multi-account win (finding the RIGHT session across per-account config
 *  dirs) is entirely in discovery, which is what moved to the SDK. */
export async function sdkHistory(wsId: string): Promise<AgentEvent[]> {
  const ws = store.getWorkspace(wsId);
  if (!ws?.worktreePath) return [];
  const dir = transcriptDir(ws);

  // `''` is sdkClear's explicit "conversation cleared" marker — no backfill
  // until a new session mints a fresh id (the newest-session fallback below
  // would otherwise resurrect the cleared conversation on remount).
  //
  // `''` (cleared) and `undefined` (never had a structured session) are
  // DIFFERENT states and must stay that way: `undefined` falls through to the
  // newest-session fallback, `''` short-circuits to a blank history. Collapsing
  // them into a single falsy check re-opens "/clear then reopen shows the
  // cleared conversation again".
  if (ws.sdkSessionId === '') return [];
  // Prefer the persisted structured-session transcript; workspaces that have
  // only ever run the TERMINAL agent have no sdkSessionId but DO have
  // transcripts — fall back to the newest session, which is exactly the one
  // `claude --continue` (both drivers) resumes.
  //
  // Discovery goes through the SDK's session index (`listSessions`, scoped to
  // this worktree and this workspace's ACCOUNT config dir); the transcript is
  // then READ off disk. That split is deliberate — see the note below on why
  // `getSessionMessages` cannot back the fold.
  let file: string | null = null;
  if (ws.sdkSessionId) {
    const candidate = path.join(dir, `${ws.sdkSessionId}.jsonl`);
    if (fs.existsSync(candidate)) file = candidate;
  }
  if (!file) {
    for (const info of await sdkListSessionIds(ws)) {
      const candidate = path.join(dir, `${info.sessionId}.jsonl`);
      if (fs.existsSync(candidate)) {
        file = candidate;
        break;
      }
    }
  }
  if (!file) {
    const ctx0: NormalizeContext = { seq: HISTORY_SEQ_BASE };
    return interleaveMemNotices(interleaveStartErrors([], ws.sdkStartErrors ?? [], ctx0), ws.sdkMemNotices ?? [], ctx0);
  }
  let text: string;
  let truncated = false;
  try {
    const stat = await fs.promises.stat(file);
    if (stat.size > HISTORY_MAX_BYTES) {
      const fh = await fs.promises.open(file, 'r');
      try {
        const buf = Buffer.alloc(HISTORY_MAX_BYTES);
        await fh.read(buf, 0, HISTORY_MAX_BYTES, stat.size - HISTORY_MAX_BYTES);
        // Drop the first (almost certainly partial) line of the tail window.
        const s = buf.toString('utf8');
        text = s.slice(s.indexOf('\n') + 1);
        truncated = true;
      } finally {
        await fh.close();
      }
    } else {
      text = await fs.promises.readFile(file, 'utf8');
    }
  } catch (err) {
    // Fail-open (a blank history, never an error) — but not SILENTLY: an
    // unreadable transcript used to vanish with no log at all (audit M5).
    log.warn(`agent-sdk: history backfill read failed for ${wsId} (${file})`, err);
    return [];
  }
  // History gets its OWN seq space, based far above any live cursor
  // (HISTORY_SEQ_BASE). Message identity is derived from seq, and a backfill is
  // merged into the SAME transcript array as live messages — a shared origin at
  // 0 made history's first row and the live session's first row the same id.
  const ctx: NormalizeContext = { seq: HISTORY_SEQ_BASE };
  const events: AgentEvent[] = [];
  if (truncated) {
    // A tail-cut backfill used to render with no marker — the missing early
    // history read as "that's the whole conversation".
    events.push(
      stamp(ctx, {
        type: 'notice',
        kind: 'info',
        text: 'Earlier history not shown (transcript too large — showing the most recent part).',
      }),
    );
  }
  // Pass the WORKSPACE's model: it is the only place the `[1m]` long-context
  // alias survives (the transcript records the base id), and without it the
  // gauge sizes a 1M session against 200k and reports >100%.
  const transcriptEvents = transcriptToEvents(text, ctx, ws.model, ws.sdkRewindCut);
  // #148: interleave the persisted intentional-restart rows into the transcript
  // events by `at`. The exit(-1) that drives the LIVE restart row is never
  // written to the CLI transcript, so the backfill has nothing in `text` to key
  // on — the marker lives in the store (ws.sdkRestarts) and the row is rebuilt
  // HERE with the SAME shared builder the live catch uses, so live == backfill
  // (#57). Scoped to the resumed session id so a cleared/forked conversation's
  // restarts never leak. Interleaved (not global-sorted) so every OTHER event
  // keeps its exact relative order — a global sort would scramble same-`at`
  // block triplets and push the reload-stamped truncation banner to the end.
  const restarts = restartRecordsForBackfill(ws, file);
  events.push(...interleaveRestartRows(transcriptEvents, restarts, ctx));
  // #322: what the Plafond mémoire did to this member (a command killed / the warning level crossed) — the same shared builder as the live emit, so the reopened row == the live row.
  return interleaveMemNotices(interleaveStartErrors(events, ws.sdkStartErrors ?? [], ctx), ws.sdkMemNotices ?? [], ctx);
}

/** Merge intentional-restart rows (#148) into a backfilled transcript's events
 *  by timestamp. Each restart row is inserted BEFORE the first transcript event
 *  whose `at` is strictly greater than the restart's `at`, so it lands between
 *  the turn it followed and the next one. Ties keep the transcript event first
 *  (the restart happened after that turn was written). Transcript events keep
 *  their exact relative order (no global sort). Records with no matching gap
 *  land at the end (a restart after the last recorded turn). */
function interleaveRestartRows(
  transcriptEvents: AgentEvent[],
  restarts: RestartRecord[],
  ctx: NormalizeContext,
): AgentEvent[] {
  if (restarts.length === 0) return transcriptEvents;
  const rows = [...restarts]
    .sort((a, b) => a.at - b.at)
    .map((r) => ({ at: r.at, trigger: r.trigger }));
  const out: AgentEvent[] = [];
  let ri = 0;
  for (const ev of transcriptEvents) {
    const evAt = ev.at ?? Number.MAX_SAFE_INTEGER;
    // Flush every restart row strictly older than this event before it.
    while (ri < rows.length && rows[ri].at < evAt) {
      out.push(makeRestartNotice(ctx, rows[ri].trigger, rows[ri].at));
      ri++;
    }
    out.push(ev);
  }
  // Any restart after the last transcript event.
  while (ri < rows.length) {
    out.push(makeRestartNotice(ctx, rows[ri].trigger, rows[ri].at));
    ri++;
  }
  return out;
}

/** The intentional-restart records (issue #148) that belong to the transcript
 *  `sdkHistory` is backfilling. Scoped to the resumed session id when known —
 *  the backfill file is `<sessionId>.jsonl`, so a record whose `sessionId`
 *  matches the file being read belongs; records from a different (cleared /
 *  forked) conversation are dropped so they never render on an unrelated
 *  transcript. When the file is the newest-session FALLBACK (no persisted
 *  `sdkSessionId`), match on that file's basename. */
function restartRecordsForBackfill(ws: Workspace, file: string): RestartRecord[] {
  const all = ws.sdkRestarts ?? [];
  if (all.length === 0) return [];
  const fileSessionId = path.basename(file, '.jsonl');
  return all.filter((r) => r.sessionId === fileSessionId);
}

/** The model this workspace's structured session WILL start on, so the Model
 *  dropdown shows the real value before the first turn. Same resolver as the
 *  session-start path (never Claude Code's settings.json, or the badge would
 *  disagree with what runs); '' = account default (placeholder). */
export function sdkDefaultModel(wsId: string): string {
  const ws = store.getWorkspace(wsId);
  if (!ws) return '';
  return resolveLaunchModel(ws.model, store.getModelDefaults()) ?? '';
}

/** Model lists keyed by ACCOUNT config dir + CLI VERSION (availability is an
 *  account/CLI property, not a workspace one), filled from a current-version
 *  live session or a probe of the current binary. Version in the key so an
 *  old session can never overwrite the current list. In-memory only; [] →
 *  the renderer's static MODEL_CHOICES fallback. */
const modelListCache = new Map<string, AgentModelInfo[]>();
const modelProbeInflight = new Map<string, Promise<AgentModelInfo[]>>();

/** List the models the CURRENT `claude` on PATH offers (`supportedModels()`,
 *  same source as Claude Code's /model picker): from the live session when it
 *  runs that version, else a cached/probed list for that version, else the
 *  live session's own (possibly older) list, then []. */
export async function sdkListModels(wsId: string): Promise<AgentModelInfo[]> {
  const ws = store.getWorkspace(wsId);
  const configDir =
    (ws && workspaceAccountConfigDir(ws, undefined)) || path.join(os.homedir(), '.claude');
  // The picker follows the `claude` on PATH NOW, not the binary a long-lived
  // session was spawned from (a 2.1.278 session hid Opus 5.5 after an update).
  const current = ws ? await currentClaudeRuntime(ws).catch(() => null) : null;
  const keyFor = (version: string | undefined) => `${configDir}\0${version ?? ''}`;
  const cacheKey = keyFor(current?.version);

  const session = sessions.get(wsId);
  // Only trust the live session's list when it is PROVEN to run the current
  // CLI (or when the current one is unknowable, e.g. dev without `claude`).
  const sessionIsCurrent =
    !!session && (!current || (session.cliVersion !== undefined && !isRuntimeStale(session.cliVersion, current.version)));
  if (session && sessionIsCurrent) {
    const mapped = await sessionModels(wsId, session);
    if (mapped.length) {
      modelListCache.set(cacheKey, mapped);
      return mapped;
    }
  }
  const cached = modelListCache.get(cacheKey);
  if (cached) return cached;
  if (current && ws) {
    let inflight = modelProbeInflight.get(cacheKey);
    if (!inflight) {
      inflight = probeRuntimeModels(ws, current.bin)
        .catch((err) => {
          log.warn(`agent-sdk: model probe of ${current.bin} failed: ${err instanceof Error ? err.message : String(err)}`);
          return [] as AgentModelInfo[];
        })
        .finally(() => modelProbeInflight.delete(cacheKey));
      modelProbeInflight.set(cacheKey, inflight);
    }
    const probed = await inflight;
    if (probed.length) {
      modelListCache.set(cacheKey, probed);
      return probed;
    }
  }
  // Last resort: whatever the (possibly older) live session offers.
  return session ? sessionModels(wsId, session) : [];
}

function toModelInfo(m: AgentModelInfo): AgentModelInfo {
  return {
    value: m.value,
    resolvedModel: m.resolvedModel,
    displayName: m.displayName,
    description: m.description,
    ...(m.supportsFastMode ? { supportsFastMode: true } : {}),
  };
}

async function sessionModels(wsId: string, session: Session): Promise<AgentModelInfo[]> {
  try {
    const models = await Promise.race([
      session.q.supportedModels(),
      // A control request to a dying subprocess can park forever; the menu
      // must still open, so time-box and fall back to the cache.
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('supportedModels timed out')), 3000),
      ),
    ]);
    return models.map(toModelInfo);
  } catch (err) {
    log.warn(
      `agent-sdk: supportedModels failed for ${wsId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
}

/** The `claude` a NEW session for this workspace would spawn, and its version (the session env's PATH: the shim dir it prepends
 *  holds only the `orchestra` CLI, so this lands on the user's real install). */
async function currentClaudeRuntime(ws: Workspace): Promise<{ bin: string; version: string } | null> {
  const { env } = await buildSdkEnv(ws);
  const bin = resolveClaudeBinary(env);
  if (!bin) return null;
  const version = await claudeBinaryVersion(bin);
  return version ? { bin, version } : null;
}

/** Ask a throwaway CLI of the CURRENT binary for its model list (initialize
 *  handshake only — no prompt is ever sent, so no API call and no transcript).
 *  No setting sources: the probe must not run the worktree's hooks. */
async function probeRuntimeModels(ws: Workspace, bin: string): Promise<AgentModelInfo[]> {
  const { query } = await loadSdk();
  const { env } = await buildSdkEnv(ws);
  const abort = new AbortController();
  // A prompt stream that never yields: the CLI initializes and waits.
  const idle = (async function* () {
    await new Promise<void>((resolve) => abort.signal.addEventListener('abort', () => resolve()));
  })() as AsyncIterable<SDKUserMessage>;
  const q = query({
    prompt: idle,
    options: {
      cwd: os.tmpdir(),
      env,
      pathToClaudeCodeExecutable: bin,
      settingSources: [],
      abortController: abort,
    },
  });
  try {
    const models = await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('model probe timed out')), 15_000),
      ),
    ]);
    return models.map(toModelInfo);
  } finally {
    abort.abort();
  }
}

/** Read a skill dir's SKILL.md and pull the first sentence of its frontmatter
 *  `description`. Returns null when the dir has no readable SKILL.md — i.e.
 *  it isn't a skill dir at all, so the caller skips it. */
async function readSkillDescription(skillDir: string): Promise<string | null> {
  try {
    const head = (await fs.promises.readFile(path.join(skillDir, 'SKILL.md'), 'utf8')).slice(
      0,
      2000,
    );
    const m = /^description:\s*(.+)$/m.exec(head);
    return m ? firstSentenceOfDescription(m[1]) : '';
  } catch {
    return null;
  }
}

/** The skill dirs contributed by the config dir's ENABLED plugins, as
 *  `{dir, name}` pairs where `name` is the CLI's namespaced invocation form
 *  `<plugin>:<skill>`.
 *
 *  Why this exists: plugin skills live under
 *  `<configDir>/plugins/cache/<marketplace>/<plugin>/<version>/skills/...`,
 *  which is NEITHER of sdkListSkills' two plain roots — so before this they
 *  reached the composer ONLY via `session/init`'s `slash_commands`, which the
 *  SDK emits when the first request starts. That made every plugin skill
 *  invisible in the `/` menu until the user had already sent a message, even
 *  though the runtime could invoke it from the very first turn.
 *
 *  Enablement is read from settings.json's `enabledPlugins` (the same gate the
 *  CLI uses); a plugin present in installed_plugins.json but not enabled there
 *  is skipped, so the menu matches what the runtime will actually accept. */
export async function pluginSkillDirs(configDir: string): Promise<{ dir: string; name: string }[]> {
  const readJson = async <T>(...segments: string[]): Promise<T | null> => {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(...segments), 'utf8')) as T;
    } catch {
      return null;
    }
  };

  const settings = await readJson<PluginSettings>(configDir, 'settings.json');
  const installed = await readJson<InstalledPlugins>(
    configDir,
    'plugins',
    'installed_plugins.json',
  );
  const out: { dir: string; name: string }[] = [];
  for (const { pluginName, installPath } of enabledPluginInstalls(settings, installed)) {
    const manifest = await readJson<PluginManifest>(installPath, '.claude-plugin', 'plugin.json');
    const source = pluginSkillRoots(installPath, manifest, path.join);
    let dirs: string[];
    if (source.mode === 'manifest') {
      dirs = source.rels.map((rel) => path.resolve(installPath, rel));
    } else {
      // No `skills` key in the manifest (the slack plugin's shape) — fall back
      // to the conventional dir. readdir failures mean "no skills here".
      try {
        const entries = await fs.promises.readdir(source.dir, { withFileTypes: true });
        dirs = entries.filter((e) => e.isDirectory()).map((e) => path.join(source.dir, e.name));
      } catch {
        dirs = [];
      }
    }
    for (const dir of dirs) {
      out.push({ dir, name: pluginSkillName(pluginName, path.basename(dir)) });
    }
  }
  return out;
}

/** List the skills (slash commands) available to a workspace: the worktree's
 *  `.claude/skills/*`, the pinned account config dir's (default ~/.claude)
 *  `skills/*`, and the enabled plugins' declared skill dirs. Project shadows
 *  user shadows plugin on a name clash. Cheap directory scan, invoked when the
 *  composer's autocomplete opens. */
export async function sdkListSkills(wsId: string): Promise<AgentSkillInfo[]> {
  const ws = store.getWorkspace(wsId);
  if (!ws) return [];
  const configDir = workspaceAccountConfigDir(ws, undefined) || path.join(os.homedir(), '.claude');
  return withRememberedBuiltins(await listSkillsIn(ws.worktreePath || undefined, configDir), configDir);
}

/** The skills a NEW workspace of a registered repo would see (the phone's launch form `/` menu): the repo checkout's project skills +
 *  the repo's Compte (the account a new workspace pins — workspaces.ts createWorkspace). Unknown repo ⇒ []. */
export async function sdkListRepoSkills(repoPath: string): Promise<AgentSkillInfo[]> {
  const repo = store.repos.find((r) => r.path === repoPath);
  if (!repo) return [];
  const configDir = workspaceAccountConfigDir({ accountId: repo.accountId } as Workspace, repo) || path.join(os.homedir(), '.claude');
  return withRememberedBuiltins(await listSkillsIn(repo.path, configDir), configDir);
}

async function listSkillsIn(projectDir: string | undefined, configDir: string): Promise<AgentSkillInfo[]> {
  const roots: { dir: string; source: AgentSkillInfo['source'] }[] = [];
  if (projectDir) {
    roots.push({ dir: path.join(projectDir, '.claude', 'skills'), source: 'project' });
  }
  roots.push({ dir: path.join(configDir, 'skills'), source: 'user' });

  const byName = new Map<string, AgentSkillInfo>();
  for (const { dir, source } of roots) {
    let entries: string[] = [];
    try {
      entries = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (byName.has(name)) continue;
      const description = await readSkillDescription(path.join(dir, name));
      if (description === null) continue; // not a skill dir
      byName.set(name, { name, description, source });
    }
  }

  // Plugin skills last: a same-named project/user skill shadows them, matching
  // the precedence above.
  for (const { dir, name } of await pluginSkillDirs(configDir)) {
    if (byName.has(name)) continue;
    const description = await readSkillDescription(dir);
    if (description === null) continue;
    byName.set(name, { name, description, source: 'plugin' });
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `skills` + the CLI's built-ins remembered for the account, so the `/` menu is complete before the first message. */
function withRememberedBuiltins(skills: AgentSkillInfo[], configDir: string): AgentSkillInfo[] {
  const have = new Set(skills.map((s) => s.name));
  return [...skills, ...rememberedBuiltinCommands(configDir).filter((b) => !have.has(b.name))];
}

/** Remember this session's built-ins for the next fresh composer. Best-effort. */
async function learnBuiltinCommands(wsId: string, slashCommands: string[]): Promise<void> {
  const ws = store.getWorkspace(wsId);
  // A loop member runs with a restricted skill list: its report is not the CLI's full one.
  if (!ws || ws.host?.kind === 'sandbox' || isLoopRun(resolveWaveRunId(ws), (id) => store.getWorkspace(id))) return;
  const configDir = workspaceAccountConfigDir(ws, undefined) || path.join(os.homedir(), '.claude');
  const projectDir = ws.worktreePath || undefined;
  rememberBuiltinCommands(configDir, projectDir, slashCommands, await listSkillsIn(projectDir, configDir));
}

/** Enqueue a user turn (text) to a workspace's session, starting it lazily.
 *  If starting the session fails (missing worktree, SDK spawn error, bad
 *  resume), EMIT an error event so the structured view shows it — the old
 *  behavior rejected silently and the composer swallowed it ("send does
 *  nothing"). Still rethrows so the IPC caller can react too. */
/** The user-visible text of a queued entry. `sdkSend` builds content as either
 *  a bare string (the common path) or an array of content blocks when images
 *  rode along — pull the text block out of the latter so the tray shows the
 *  prompt rather than `[object Object]`. */
function queueEntryText(msg: SDKUserMessage): string {
  const content = msg.message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => {
      const t = b as { type?: unknown; text?: unknown };
      return t.type === 'text' && typeof t.text === 'string';
    })
    .map((b) => b.text)
    .join('\n');
}

/** Rewrite a queued entry's text in place, preserving any image blocks. */
function setQueueEntryText(msg: SDKUserMessage, text: string): void {
  const content = msg.message.content;
  if (typeof content === 'string' || !Array.isArray(content)) {
    msg.message.content = text as SDKUserMessage['message']['content'];
    return;
  }
  const blocks = content.filter((b) => (b as { type?: unknown }).type !== 'text');
  msg.message.content = [
    ...blocks,
    ...(text ? [{ type: 'text' as const, text }] : []),
  ] as SDKUserMessage['message']['content'];
}

/** Remove ONE occurrence of `text` from the workspace's crash-recovery prompt
 *  insurance (`sdkPendingPrompts`), used when a parked prompt is cancelled.
 *  One occurrence, not all: the same text queued twice is two real prompts, and
 *  cancelling one must not silently discard the other. */
async function dropPendingPrompt(wsId: string, text: string): Promise<void> {
  await mutatePendingPrompts(wsId, (pending) => {
    // Match on IDENTITY, not raw text (issue #57): entries are keyed, and the
    // key normalizes a peer envelope to its inner body so a cancel still finds
    // the entry it belongs to.
    const key = pendingPromptKey({ text });
    const i = pending.findIndex((p) => p.key === key);
    if (i < 0) return null;
    return [...pending.slice(0, i), ...pending.slice(i + 1)];
  });
}

/** Rewrite one occurrence of a pending prompt after a tray edit, so a crash
 *  replays what the user MEANT rather than the superseded text. */
async function replacePendingPrompt(wsId: string, before: string, after: string): Promise<void> {
  await mutatePendingPrompts(wsId, (pending) => {
    const key = pendingPromptKey({ text: before });
    const i = pending.findIndex((p) => p.key === key);
    if (i < 0) return null;
    const next = [...pending];
    // Re-key: the edited text is a DIFFERENT prompt, and leaving the old key
    // would make the recovery pass match the superseded body.
    next[i] = { ...next[i], key: pendingPromptKey({ text: after }), text: after };
    return next;
  });
}

/** Read-modify-write `ws.sdkPendingPrompts` through the same per-workspace chain
 *  the appends use, so a tray edit/cancel cannot race a concurrent send (issue
 *  #57). `mutate` returns the new list, or null to leave the store untouched. */
function mutatePendingPrompts(
  wsId: string,
  mutate: (pending: PendingPrompt[]) => PendingPrompt[] | null,
): Promise<void> {
  const prev = pendingPromptWrites.get(wsId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const pending = normalizePendingPrompts(store.getWorkspace(wsId)?.sdkPendingPrompts);
      if (!pending.length) return;
      const updated = mutate(pending);
      if (!updated) return;
      await persistWorkspacePatch(wsId, {
        sdkPendingPrompts: updated.length ? updated : undefined,
      });
    })
    .catch((err) => log.warn(`agent-sdk: pending-prompt mutate failed for ${wsId}`, err));
  pendingPromptWrites.set(wsId, next);
  void next.then(() => {
    if (pendingPromptWrites.get(wsId) === next) pendingPromptWrites.delete(wsId);
  });
  return next;
}

/** The waiting messages as every surface shows them (window, CLI, phone). */
const waitingRows = (session: Session): AgentQueuedPrompt[] =>
  session.waiting.map((w) => ({ id: w.id, text: w.text || attachmentLabel((w.images ?? []).map((i) => i.mediaType)), typedByUser: w.byPerson }));

/** Publish the messages sent and not yet read. Called after every change to them, so the tray cannot drift. */
function emitQueueUpdate(session: Session): void {
  const live = new Set<string>([...session.queue.flatMap((m) => (m.uuid ? [m.uuid as string] : [])), ...session.waiting.map((w) => w.uuid)]);
  for (const id of session.humanTurns) if (!live.has(id)) session.humanTurns.delete(id);
  emit(
    session.wsId,
    stamp(session.ctx, {
      type: 'queue-update',
      queued: waitingRows(session),
    }),
  );
}

/** Messages thrown away unrun (Stop, session end) stay readable in the conversation: their text is not lost. */
function showDropped(session: Session): void {
  const dropped = session.waiting.splice(0);
  for (const w of dropped) emit(session.wsId, makeUserMessage(session.ctx, w.text, w.images, undefined, true, w.peerOrigin));
  if (dropped.length > 0) emitQueueUpdate(session);
}

/** #1214: take a waiting message back — the agent never receives it. False = unknown, or already read. */
export async function sdkQueueRemove(wsId: string, id: string): Promise<boolean> {
  const session = sessions.get(wsId);
  if (!session) return false;
  return queueOp(session, async () => {
    const w = waitingById(session, id);
    if (!w) return false;
    if (w.handed && (await takeBackFromCli(session, w.uuid)) !== 'taken') return false;
    if (!session.waiting.includes(w)) return false; // read while we asked
    discardWaiting(session, w);
    return true;
  });
}

/** Replace a waiting message's text, keeping the order. False = already read (or unknown): nothing is sent. */
export async function sdkQueueEdit(wsId: string, id: string, text: string): Promise<boolean> {
  const session = sessions.get(wsId);
  if (!session) return false;
  return queueOp(session, async () => {
    const w = waitingById(session, id);
    if (!w) return false;
    const rewrite = (): void => {
      void replacePendingPrompt(wsId, w.text, text);
      w.text = text;
      delete w.parts; // the edited text replaces the joined ones
      w.msg = { ...w.msg, message: { ...w.msg.message } };
      setQueueEntryText(w.msg, w.prefix + text);
      const qi = session.queue.findIndex((m) => m.uuid === w.uuid);
      if (qi >= 0) session.queue[qi] = w.msg;
    };
    if (!w.handed) {
      rewrite();
      emitQueueUpdate(session);
      return true;
    }
    // The CLI cannot edit in place: take back it and all after it, then hand them again in order.
    const back: WaitingEntry[] = [];
    for (const x of takeBackOrder(session.waiting, id)) {
      if ((await takeBackFromCli(session, x.uuid)) !== 'taken') break;
      back.unshift(x);
    }
    const got = back[0] === w;
    if (got) rewrite();
    requeue(session, back);
    return got;
  });
}

/** Test/rig seam: how many messages Orchestra has not handed to the CLI yet (the waiting list also holds the handed, unread ones). */
export function __unhandedCountForTests(wsId: string): number {
  return sessions.get(wsId)?.queue.length ?? 0;
}

/** A waiting message that carries SEVERAL messages (#1215 joins the waiting ones with the draft): once read, each part is
 *  its own bubble, without Rewind. Call right after the `sdkSend` that returned `id`. False = it is not waiting. */
export function sdkQueueParts(wsId: string, id: string, parts: Array<{ text: string; images?: AgentImage[] }>): boolean {
  const session = sessions.get(wsId);
  const w = session && waitingById(session, id);
  if (!w) return false;
  w.parts = parts;
  return true;
}

/** Test/rig seam: the app goes away without its session stopping — the keeper and the CLI live on, as at a quit. */
export function __detachSessionForTests(wsId: string): void {
  const session = sessions.get(wsId);
  if (!session) return;
  session.stopping = true;
  session.cleared = true;
  session.detached = true;
  for (const w of session.waiting) sentThisRun.delete(w.uuid);
  sessions.delete(wsId);
}

/** #896 — the waiting messages as the tray shows them (the CLI's `agent queue-list`). [] with no live session. */
export function sdkQueueList(wsId: string): AgentQueuedPrompt[] {
  const session = sessions.get(wsId);
  return session ? waitingRows(session) : [];
}

/** #896 — the session's live background tasks (the `bgTasks` the window's tasks panel folds); [] with no live session. */
export function sdkBackgroundTaskList(wsId: string): BackgroundTask[] {
  const s = sessions.get(wsId);
  return s && !s.stopping ? Object.values(s.bgTasks) : [];
}

/** The same list, each running script completed off disk (command, real start, output tail). */
export async function sdkBackgroundTaskDetails(wsId: string): Promise<BackgroundTask[]> {
  const tasks = sdkBackgroundTaskList(wsId);
  const ws = tasks.length > 0 ? store.getWorkspace(wsId) : undefined;
  return withScriptDetails(tasks, ws?.sdkSessionId ? path.join(transcriptDir(ws), `${ws.sdkSessionId}.jsonl`) : null);
}

/** #162 + #1216: fold a wake order into the one this reader has not read yet, so it has at most ONE outstanding. An order the CLI
 *  holds is taken back first (refused = already read: the new one goes on its own). Returns the surviving message's uuid, else null.
 *  Nothing is handed to the CLI meanwhile (`queueOp`). */
function coalesceIntoUnreadWake(session: Session, sendText: string, onTurnQueued?: (uuid: string) => void): Promise<string | null> {
  return queueOp(session, async () => {
    const isUnreadWake = (w: WaitingEntry): boolean => !session.humanTurns.has(w.uuid) && isWakeOrder(queueEntryText(w.msg));
    if (!session.queue.some((m) => isWakeOrder(queueEntryText(m)))) {
      const held = session.waiting.find((w) => w.handed && isUnreadWake(w));
      if (held && (await takeBackFromCli(session, held.uuid)) === 'taken' && session.waiting.includes(held)) requeue(session, [held]);
    }
    const coalesce = coalesceWakeOrderInto(
      sendText,
      session.queue.map((m) => queueEntryText(m)),
    );
    if (!coalesce) return null;
    const existing = session.queue[coalesce.mergeIndex];
    if (!existing.uuid) return null;
    setQueueEntryText(existing, coalesce.mergedText);
    const shown = waitingByUuid(session, existing.uuid);
    if (shown) shown.text = coalesce.mergedText;
    // The incoming order is folded into the surviving message — that is this send's delivery, so return ITS uuid and
    // settle any watcher against it (no-op on the wake path, which arms none).
    onTurnQueued?.(existing.uuid);
    settleDelivery(existing.uuid, true);
    // No new user bubble and no second pending-prompt entry: the durable inbox already holds every named run's mail.
    emitQueueUpdate(session);
    log.info(
      `agent-sdk: coalesced wake order into unread ${existing.uuid} for ${session.wsId} — runs [${wakeOrderRuns(coalesce.mergedText).join(', ')}]`,
    );
    return existing.uuid;
  });
}

/** #1212: the SDK priority a message is sent with — what hands it to the running turn. `next` for every sender (#1216); the seam overrides it. */
let midTurnPriority: (origin: PauseOrigin) => 'now' | 'next' | undefined = () => undefined;
export function __setMidTurnPriorityForTests(fn: typeof midTurnPriority | null): void {
  midTurnPriority = fn ?? (() => undefined);
}

/** #1215: what a Ctrl/Cmd+Enter adds to a send: the waiting messages taken back, joined in FRONT of the draft in one `now` message. */
interface ReadNow {
  taken: WaitingEntry[];
}

type ContentBlock = Extract<SDKUserMessage['message']['content'], unknown[]>[number];
const IMAGE_ONLY_PART = '(image)';

function contentBlocks(content: SDKUserMessage['message']['content']): ContentBlock[] {
  if (typeof content !== 'string') return content;
  return content ? [{ type: 'text', text: content }] : [];
}

/** One message of a joined one. An image-only message gets a text block: history splits the joined message at its text blocks. */
function joinedPart(content: SDKUserMessage['message']['content']): ContentBlock[] {
  const blocks = contentBlocks(content);
  if (!blocks.length || blocks.some((b) => b.type === 'text')) return blocks;
  return [...blocks, { type: 'text', text: IMAGE_ONLY_PART }];
}

/** Ctrl/Cmd+Enter (#1215): the HUMAN's message is read at once — running work that can continue moves to the background. The waiting
 *  messages a person typed are taken back and sent with the draft as ONE `now` message; one already read is left alone (never sent
 *  twice). Not taken: an agent's or a host's (not `byPerson`), and a slash command (it runs when the turn ends).
 *  The ONLY producer of `priority: 'now'`: an agent is refused at the CLI route (`refuseAgentReadNow`), host prompts never come here.
 *  Resolves to null when there was nothing to send. */
export async function sdkSendNow(wsId: string, text: string, images?: AgentImage[]): Promise<string | null> {
  const draft = text.trim() !== '' || !!images?.length;
  const session = sessions.get(wsId);
  // Nothing runs: there is nothing to cut in on; a slash command runs when the turn ends. Both are a plain send.
  if (!session || sdkRunningTurn(wsId) === null || text.trimStart().startsWith('/')) return draft ? sdkSend(wsId, text, images, undefined, undefined, false, false, 'human') : null;
  const taken: WaitingEntry[] = [];
  // From the LAST one back: whatever the CLI reads meanwhile is then a prefix, and the order holds.
  for (const w of session.waiting.filter((x) => x.byPerson && !x.text.trimStart().startsWith('/')).reverse()) {
    if (await sdkQueueRemove(wsId, w.id)) taken.unshift(w);
  }
  if (!draft && !taken.length) return null;
  return sendTurn(wsId, text, images, undefined, undefined, false, false, 'human', { taken });
}

export async function sdkSend(
  wsId: string,
  text: string,
  images?: AgentImage[],
  /** Set ONLY when this turn is an inter-agent delivery rather than a human
   *  prompt (issue #56) — Orchestra's peer channel reaches the session through
   *  this same function, so the tag is what lets the view tell the two apart and
   *  render peer traffic as a compact row. See sdk-delivery.ts's `send`. */
  peerOrigin?: PeerOrigin,
  /** Called with the minted turn uuid the instant it exists, BEFORE the entry is
   *  pushed onto the queue — the hook {@link sdkSendAwaitingStart} uses to arm a
   *  delivery watcher for exactly this turn (issue #57 b).
   *
   *  A PARAMETER, deliberately, and this is load-bearing. It was first written
   *  as a module-level `pendingWatcherResolve` global that `sdkSendAwaitingStart`
   *  set and this function read — but there is an `await ensureSession` between
   *  those two points, and `/message` is served per-connection with no mutex
   *  (hooks-server.ts). Two concurrent senders therefore interleaved: A armed,
   *  B overwrote the global during A's suspension, A's uuid registered B's
   *  resolver, and A's `finally` nulled the slot so B's uuid registered nothing.
   *  Measured: A ran / B was Escaped → A reported `inbox`, B reported **`live`
   *  while dropped** — the exact fault this ticket exists to kill, reachable
   *  through the fix meant to close it. Passing the registrar down the call
   *  stack gives each send its own binding, so no two sends can alias. */
  onTurnQueued?: (uuid: string) => void,
  /** INTERNAL (#227): set only by the brief claimant's own nested send of the retained opening task — it bypasses the gate/duplicate checks below. */
  fromClaim = false,
  /** INTERNAL (#227 F5): true only for spawn / Restart's own send of `lastTask` — the ONLY callers whose same-text send while the brief is in
   *  flight is the SAME delivery. A user's identical message is never swallowed. */
  dedupeOpeningBrief = false,
  /** #252 fleet PAUSE: who is asking. 'human' (composer, Send now, toolbar Restart) is ALLOWED while
   *  the workspace's run is paused and un-pauses nothing; the default 'auto' (wake, peer message,
   *  recovery, re-drive, spawn brief) is refused. Ledger #261 rows 1/2 — the origin rides to THIS gate. */
  origin: PauseOrigin = 'auto',
  /** Resolves to the minted turn uuid — the handle a caller uses to await
   *  whether this turn actually STARTED (issue #57 b, sdkSendAwaitingStart). */
): Promise<string> {
  return sendTurn(wsId, text, images, peerOrigin, onTurnQueued, fromClaim, dedupeOpeningBrief, origin);
}

/** {@link sdkSend}'s body; `readNow` is {@link sdkSendNow}'s alone. */
async function sendTurn(
  wsId: string,
  text: string,
  images: AgentImage[] | undefined,
  peerOrigin: PeerOrigin | undefined,
  onTurnQueued: ((uuid: string) => void) | undefined,
  fromClaim: boolean,
  dedupeOpeningBrief: boolean,
  origin: PauseOrigin,
  readNow?: ReadNow,
): Promise<string> {
  noteExternalSend(wsId); // #789: any send but the retry ladder's own supersedes a pending retry and clears ERRORED (synchronous — the ladder's own send is told apart by its flag)
  // #252: the COMMIT-POINT pause gate for every AUTO start (a site gate upstream can be raced by a pause
  // landing after it). Before ensureSession's error path so a refused start leaves NO red error row, queue
  // entry or pending prompt. The brief claimant's nested send (`fromClaim`) rides its caller's decision.
  if (!fromClaim) {
    const pausedRun = pauseRefusalById(wsId, origin);
    if (pausedRun) throw new Error(pausedRun);
  }
  let session: Session;
  try {
    session = await ensureSession(wsId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`agent-sdk: could not start session for ${wsId}: ${message}`);
    const failedAt = Date.now();
    emit(wsId, {
      type: 'error',
      // Unique even with no live Session: the workspace cursor outlives
      // sessions, so two failed sends can't both mint id `error:0`.
      seq: cursorFor(wsId).seq++,
      at: failedAt,
      message: `Couldn't start the agent: ${message}`,
      apiErrorStatus: null,
      willRetry: false,
    });
    void persistStartError(wsId, failedAt, `Couldn't start the agent: ${message}`); // #227: re-rendered by sdkHistory after a reload
    // If we were trying to RESUME, a genuinely BAD resume id (its transcript is
    // gone or the id is malformed) can wedge every future send — clear it so the
    // next attempt starts a fresh session instead of repeating the same failure.
    // But clear ONLY on that positive signal: a TRANSIENT failure (network loss
    // on reboot/internet drop, API 500, spawn hiccup, interrupt/abort) leaves the
    // on-disk transcript intact, so preserving the id lets a later send resume the
    // SAME conversation. The old rule cleared on any error but "directory not
    // found", which silently discarded a good session id on exactly the
    // internet-loss case this resume exists to survive (isBadResumeError guards it).
    const wsNow = store.getWorkspace(wsId);
    if (wsNow?.sdkSessionId && isBadResumeError(message)) {
      await persistWorkspacePatch(wsId, { sdkSessionId: refusedResumeClearValue(wsNow) }).catch(() => {}); // #232: '' not undefined (see consume) — undefined lets the funnel re-adopt the refused transcript
    }
    throw err;
  }
  // #227: the retained opening task rides ahead of the FIRST send of any session start (composer, wake, peer, bus wake), so no
  // other first start can retire it. Claimed per session; when the caller's own text IS the brief (spawn / Restart) that send is it.
  if (!fromClaim) {
    // F5: a claim is queueing the brief — wait, so the brief is FIRST. F2: a send that IS the claimed brief while it is still in
    // flight (Restart's / spawn's `sdkSend(lastTask)` racing a composer send) is the SAME delivery — answer with its turn, never send it twice.
    if (session.briefGate) await session.briefGate;
    if (dedupeOpeningBrief && session.openingBrief !== undefined && session.briefOutcome === undefined && session.briefUuid !== undefined && text.trim() === session.openingBrief.trim()) {
      return session.briefUuid;
    }
  }
  const claim = claimOwedOpeningTask(session, text);
  if (claim) {
    try {
      await dropPendingText(wsId, claim.brief);
      if (!claim.callerIsBrief) session.briefUuid = await sdkSend(wsId, claim.brief, undefined, undefined, undefined, true, false, origin);
    } finally {
      claim.release(); // waiters resume AFTER this synchronous run reaches its own queue push (no await in between)
    }
  }
  // Bash-mode parity (Claude Code `!command`): any local-command output run since
  // the last turn is prepended to THIS message as `<local-command-stdout>` context
  // so the agent sees what the user ran. Drained once — it belongs to exactly one
  // turn. The blocks precede the user's own text, matching CC's ordering.
  // #1215: an empty composer adds nothing of its own — the message is the taken-back ones, and the `!command` output stays owed.
  const drafted = !readNow || text.trim() !== '' || !!images?.length;
  const localContext = drafted ? session.pendingLocalContext : [];
  if (drafted) session.pendingLocalContext = [];
  const contextPrefix = localContext.length > 0 ? localContext.join('\n') + (text ? '\n\n' : '') : '';
  const sendText = contextPrefix + text;
  // #162: coalesce a fresh WAKE ORDER into an UNSTARTED wake-order turn already
  // queued for this reader, instead of appending a second turn.
  //
  // During a long turn an ack mid-turn re-arms the ack-based re-wake (T117.2);
  // new mail arriving meanwhile fires a fresh, individually-justified wake order
  // that parks behind the running turn — so identical orders pile up ('2 queued',
  // the canary-5 screenshot). Each queued order is correct (it runs a check; a
  // drained inbox acks nothing) but the turns are burned for nothing and the tray
  // confuses the human.
  //
  // Every entry in `session.queue` is UNSTARTED by construction — the running
  // turn was `shift()`ed off it in promptStream — so merging into the FIRST
  // (existing) queued wake order can never touch a started turn (acceptance
  // arm 2); `coalesceWakeOrderInto` picks it by `findIndex`, not the newest. The
  // merge is the UNION of named runs (buildWakeOrder dedups + sorts), which is a
  // superset of each order: the reader checks/acks every run either way, so the
  // single coalesced turn is behaviourally identical to running both.
  //
  // Keyed strictly on `isWakeOrder` for BOTH sides (inside the pure decision), so
  // an ordinary prompt (or a peer message) never coalesces with a wake order and
  // #112's duplicate-prompt guard is untouched (acceptance arm 3). The engine-side
  // ledger dedup in bus-wake.ts is unchanged — it governs FIRING; this QUEUEING.
  const merged = isWakeOrder(sendText) ? await coalesceIntoUnreadWake(session, sendText, onTurnQueued) : null;
  if (merged) return merged;
  // With pasted images, the SDK message content becomes an ARRAY of content
  // blocks — image blocks (base64 source, per the Messages API vision shape)
  // followed by the text block. Plain text stays a bare string (the common path).
  const own =
    images && images.length > 0
      ? [
          ...images.map(attachmentContentBlock), // image, or `document` for a PDF
          ...(sendText ? [{ type: 'text' as const, text: sendText }] : []),
        ]
      : sendText;
  const taken = readNow?.taken ?? [];
  const content = taken.length
    ? [
        ...taken.flatMap((w) => joinedPart(w.msg.message.content)),
        ...(drafted ? joinedPart(own as SDKUserMessage['message']['content']) : []),
      ]
    : own;
  // #1215: the joined message as the conversation shows it — one bubble per message, and every message's attachments.
  // A taken-back message may itself be a joined one (Ctrl/Cmd+Enter twice): its own messages, never its joined text.
  const takenParts = taken.flatMap((w) => w.parts ?? [{ text: w.text, images: w.images }]);
  const parts = taken.length ? [...takenParts, ...(drafted ? [{ text, images }] : [])] : undefined;
  const shownText = parts ? parts.map((p) => p.text).filter(Boolean).join('\n\n') : text;
  const shownImages = parts ? parts.flatMap((p) => p.images ?? []) : images;
  // Mint this turn's message uuid OURSELVES — the rewind target. `uuid` is an
  // optional *input* on SDKUserMessage that the CLI persists verbatim to the
  // on-disk transcript (verified, with a uuid-omitted negative control, in
  // docs/spikes/rewind-sdk-findings.md). Minting it here is what makes the id
  // known synchronously: the SDK never echoes user messages back, so there is
  // NO stream path to learn a CLI-assigned uuid, and reading it off disk would
  // be racy. It rides the echo below so the bubble is rewindable immediately.
  const rewindId = randomUUID();
  if (claim?.callerIsBrief) session.briefUuid = rewindId;
  // Arm the delivery watcher HERE (issue #57 fault b) — before the entry is
  // pushed, so `promptStream` cannot shift and settle it in the window between
  // the push and the caller learning the id. See sdkSendAwaitingStart.
  //
  // DISPROVED HYPOTHESIS, recorded at the site so it is not re-derived: this
  // arming was first done by reading a MODULE-LEVEL `pendingWatcherResolve`
  // global, and the comment here claimed that "closed rather than raced" the
  // window. That was false, and measurably so. The global is written by
  // sdkSendAwaitingStart and read HERE — with `await ensureSession` in between,
  // and `/message` served per-connection with no mutex. Two concurrent senders
  // interleaved (A arms → B clobbers during A's suspension → A's uuid registers
  // B's resolver → A's `finally` nulls the slot so B registers nothing),
  // yielding a sender told `Delivered (live)` for a message that was Escaped.
  // Being local to the call is what actually closes it; nothing about the
  // ordering here ever did.
  onTurnQueued?.(rewindId);
  const msg: SDKUserMessage = {
    type: 'user',
    parent_tool_use_id: null,
    uuid: rewindId,
    // The SDK's content-block union is wider than our narrowed shape; the base64
    // image + text blocks match the Messages API vision contract exactly.
    message: { role: 'user', content: content as SDKUserMessage['message']['content'] },
    // The human origin is what makes the CLI background a running command instead of waiting for it (measured, #1211).
    ...(readNow ? { origin: { kind: 'human' as const } } : {}),
  };
  const typed = origin === 'human';
  // A person's message goes to a working agent at once (#1214); an agent's or host one keeps today's timing.
  const byPerson = typed && !peerOrigin && !onTurnQueued && !agentIsCalling(); // the tray's « typed by the user »
  // #1214 + #1216: whatever its sender, it goes to a working agent at once (`nextForRunningTurn`); Ctrl/Cmd+Enter (#1215) goes `now`.
  msg.priority = readNow ? ('now' as const) : (session.turnGate !== null ? midTurnPriority(origin) : undefined) ?? 'next';
  if (typed) {
    session.humanTurns.add(rewindId);
    notePauseHumanTurn(wsId); // D1b: the trap's turn-start observer lets a turn with a fresh HUMAN mark through
    if (noteHumanAnswer(wsId, text)) session.answerTurns.add(rewindId); // #1135
  }
  // A turn running (ours, or one the CLI started) or messages ahead: this one WAITS until it is read. Read the state
  // BEFORE pushing; a non-empty queue also counts: two prompts fired between turns both wait behind the first.
  const waits = session.turnGate !== null || session.queue.length > 0 || session.waiting.length > 0 || session.unexplainedTurnSeen === true;
  if (waits) session.waiting.push({ id: rewindId, uuid: rewindId, text: shownText, handed: false, byPerson, msg, images: shownImages, peerOrigin, prefix: contextPrefix });
  if (waits && parts) sdkQueueParts(wsId, rewindId, parts); // #1215: once read, one bubble per message, no Rewind
  const sentAt = Date.now(); // before the CLI can write its transcript line (`PendingPrompt.at`)
  session.queue.push(msg);
  // The SDK stream never repeats plain user content, so this event is the transcript's only record: at send for a
  // message that opens a turn, at READ for one that waits (`showRead`).
  if (waits) emitQueueUpdate(session);
  else if (parts) {
    // #1215: the turn ended while the messages were taken back — the joined message opens the next one, which has one rewind target.
    parts.forEach((p, i) => emit(session.wsId, makeUserMessage(session.ctx, p.text, p.images, i === 0 ? rewindId : undefined, false, peerOrigin)));
  } else emit(session.wsId, makeUserMessage(session.ctx, text, images, rewindId, false, peerOrigin));
  // Remember what we fed the generator so emitFrom can drop a stream replay of
  // this exact text (see the guard there). `sendText` is what a replay would
  // carry (context prefix included). Bounded — this is a dedupe window, not a log.
  session.recentEchoes.push(...taken.map((w) => queueEntryText(w.msg)), sendText);
  while (session.recentEchoes.length > 8) session.recentEchoes.shift();
  // Insurance for a wedged start: until this turn COMPLETES (cleared in
  // consume() at the result), the raw prompt is persisted on the workspace, so
  // a restart of the wedged session (recoverPendingPrompts) can re-send it. Raw `text`, not sendText: a replay must not carry a
  // stale local-command context prefix.
  //
  // The entry carries a STABLE KEY (issue #57): consumption is decided by
  // identity, never by text-matching the transcript — the store holds a peer
  // message's full envelope while the backfill strips it to the bare body, so
  // the old `includes()` predicate re-sent consumed messages on every reopen.
  // The `peerOrigin` rides along so a recovery re-enters TAGGED rather than
  // impersonating a human turn.
  //
  // AWAITED, and appended through a serialized read-modify-write (issue #57):
  // the old `void` fire-and-forget read `sdkPendingPrompts` synchronously and
  // wrote it after an await, so two sends racing this window each appended to
  // the SAME base array and the first entry was LOST (measured: two concurrent
  // sends → one surviving entry). Losing the insurance silently is exactly the
  // silent-drop class fault (b) is about, so it is fixed here too.
  // #1215: taking them back dropped their recovery copy; one entry PER message, since history shows one bubble per message.
  for (const part of takenParts) {
    if (!part.text.trim()) continue;
    sentThisRun.add(rewindId);
    await appendPendingPrompt(wsId, { id: rewindId, key: pendingPromptKey({ text: part.text }), text: part.text, at: sentAt });
  }
  if (text.trim()) {
    const entry: PendingPrompt = {
      // Per-SEND id (review finding F2): two senders posting the same body are
      // two distinct prompts, and the body-derived `key` alone cannot tell them
      // apart — which silently dropped one of them.
      // It is the turn's `rewindId` — the same uuid as the queue entry — so
      // `livePromptIds` can match it exactly. A fresh uuid disarms #112.
      id: rewindId,
      key: pendingPromptKey({ text }),
      text,
      at: sentAt,
      ...(peerOrigin ? { peer: { from: peerOrigin.from, name: peerOrigin.name } } : {}),
    };
    sentThisRun.add(entry.id);
    await appendPendingPrompt(wsId, entry);
  }
  session.pump?.();
  return rewindId;
}

/** #1216: the longest a sender waits for a message the running turn can still read (above a foreground command's 10 min). */
const DELIVERY_READABLE_CAP_MS = 11 * 60_000;

/** The CLI holds `uuid` unread in a turn that will read it: nothing asks the human, and a tool is running or the turn is streaming. */
function readableInRunningTurn(wsId: string, uuid: string | undefined, quietMs: number): boolean {
  const s = sessions.get(wsId);
  if (!s || s.stopping || s.turnGate === null || !uuid || !s.gateTurnMessages.get(uuid)?.awaiting) return false;
  if (s.liveAnswerables.size > 0) return false;
  return s.openToolUses.size > 0 || Date.now() - s.lastStreamMessageAt < quietMs;
}

/** How a delivery to a live structured session actually ended (issue #57 b). */
export type SdkDeliveryOutcome = 'started' | 'dropped';

/** Enqueue a turn AND wait to learn whether it really became the session's turn.
 *
 *  ── Why this exists ─────────────────────────────────────────────────────────
 *  `sdkDeliver` used to report success the instant `sdkSend` pushed onto
 *  `session.queue`, and `dispatchMessageRequest` turned that into the CLI's
 *  `Delivered (live).` But a queued entry is not a delivered one: the target's
 *  user can press Escape (`interruptCancellingQueued` wipes the queue), the
 *  session can end with turns still queued (`consume`'s finally), the user can
 *  cancel the prompt from the tray, or the session can be stopped. In every one
 *  of those cases the sender had already been told 'live' and was never
 *  corrected — the silent drop half of issue #57.
 *
 *  So the queue push is now only the START of the delivery. This resolves
 *  'started' when `promptStream` yields the entry to the SDK (or absorbs it
 *  into a coalesced turn), and 'dropped' when any path discards it.
 *
 *  ── Why it is bounded ───────────────────────────────────────────────────────
 *  A turn can legitimately sit queued for a long time behind a running turn, so
 *  waiting forever would hang the sender's CLI. On timeout the caller does NOT
 *  get to claim 'live': it falls back to the durable inbox, which is the only
 *  branch that proves a file write. Reporting a weaker TRUE status beats
 *  reporting a stronger false one. */
export async function sdkSendAwaitingStart(
  wsId: string,
  text: string,
  peerOrigin: PeerOrigin | undefined,
  timeoutMs: number,
  origin: PauseOrigin = 'auto', // #252: 'human' = the inbox tray's release click
  /** Runs at the instant the queued turn is thrown away unrun, before any recovery can read the pending prompts. */
  onDropped?: (uuid: string) => void,
): Promise<SdkDeliveryOutcome | 'timeout'> {
  // The registrar is passed DOWN to sdkSend rather than parked in a module
  // global: concurrent senders must not be able to alias each other's watcher.
  // See the long note on sdkSend's `onTurnQueued` parameter — the global
  // version measurably reported 'live' for an Escaped message.
  let uuid: string | undefined;
  let settled = false;
  let watcher: ((started: boolean) => void) | undefined;
  const outcome = new Promise<SdkDeliveryOutcome>((resolve) => {
    const register = (id: string) => {
      watcher = (started) => {
        if (!started) onDropped?.(id);
        settled = true;
        resolve(started ? 'started' : 'dropped');
      };
      deliveryWatchers.set(id, watcher);
    };
    // Kick the send from inside the executor so `register` is bound before any
    // await can interleave another sender.
    void sdkSend(wsId, text, undefined, peerOrigin, register, false, false, origin).then(
      (id) => {
        uuid = id;
      },
      () => {
        // A send that threw never queued anything, so there is nothing to wait
        // for; surface it as a drop rather than hanging until the timeout.
        settled = true;
        resolve('dropped');
      },
    );
  });
  const timed = (): Promise<'timeout'> =>
    new Promise((resolve) => {
      const t = setTimeout(() => resolve('timeout'), timeoutMs);
      t.unref?.();
    });
  const currentUuid = (): string | undefined => [...deliveryWatchers].find(([, w]) => w === watcher)?.[0] ?? uuid;
  let result = await Promise.race([outcome, timed()]);
  // #1216: a sender waiting the standard bound or longer keeps waiting while the running turn can still read it — a tool
  // may run for minutes. A shorter bound is kept as asked.
  const giveUpAt = Date.now() + (timeoutMs >= DELIVERY_START_TIMEOUT_MS ? DELIVERY_READABLE_CAP_MS : 0);
  while (result === 'timeout' && !settled && Date.now() < giveUpAt && readableInRunningTurn(wsId, currentUuid(), timeoutMs)) {
    result = await Promise.race([outcome, timed()]);
  }
  if (result === 'timeout' && !settled) {
    // TIMEOUT MUST NOT DOUBLE-DELIVER (issue #57, review finding F3). Deleting
    // only the watcher left the entry ON `session.queue`, so the turn still ran
    // — while the caller, seeing 'timeout', ALSO wrote the message to the
    // durable inbox, which the UserPromptSubmit hook drains into the target's
    // context. One live turn plus one inbox drain is the very redelivery this
    // ticket's other half exists to kill. So give up the turn as well as the
    // watcher: dequeue it, and only then may the caller park it in the inbox.
    // (workspaces.ts:2828-2834 already guards this same race on the wake path;
    // this is the equivalent guarantee for the live path.)
    // #1216: a message re-sent meanwhile (Pause, restart, merged wake) sits under another uuid: the watcher says which.
    const current = currentUuid();
    if (current) {
      deliveryWatchers.delete(current);
      dequeueUnstartedTurn(wsId, current);
      if (!(await takeBackFromRunningTurn(wsId, current))) return 'started';
    }
  }
  return result;
}

// #172 — every unstarted-turn discard site below calls
// `rollbackWakeForWithdrawnTurn(wsId, text)` (src/main/bus-wake.ts): the wake sweep
// marks the ledger on the QUEUE PUSH, not the turn START (#57), so a wake order
// queued-then-withdrawn (delivery timeout / #90 wedge, tray cancel, Escape,
// session-end wipe) would otherwise starve the reader on `already-woken`. The
// gate (roll back ONLY when the withdrawn text is a wake order) lives in bus-wake.ts
// — the strip-types-importable module the acceptance test can drive directly — so
// the changed rule is covered rather than re-implemented in a private helper the
// test runner cannot import (the #132/#134 seam lesson). The residual not covered
// by any importable seam is only that these three sites INVOKE it (dir-import wall).

/** Remove a turn that is still QUEUED (never yielded to the SDK) so it cannot
 *  run after its sender has already been told it was not delivered.
 *
 *  Safe by construction: `promptStream` shifts an entry off `session.queue`
 *  before yielding it, so anything still IN the queue provably has not started.
 *  A turn that already started is simply not found and is left alone. */
function dequeueUnstartedTurn(wsId: string, uuid: string): void {
  const session = sessions.get(wsId);
  if (!session) return;
  const i = session.queue.findIndex((m) => m.uuid === uuid);
  if (i < 0) return; // already started (or already gone) — nothing to withdraw
  const withdrawnText = queueEntryText(session.queue[i]);
  session.queue.splice(i, 1);
  const w = waitingByUuid(session, uuid);
  if (w) session.waiting.splice(session.waiting.indexOf(w), 1);
  // #172: if this withdrawn turn was a bus wake order, roll back its ledger mark
  // so the next sweep re-fires — the sweep marked it woken on the QUEUE PUSH, and
  // it never started.
  rollbackWakeForWithdrawnTurn(wsId, withdrawnText);
  // Drop the crash-recovery insurance for this turn as well, exactly as a tray
  // cancel does. The caller is about to park this message in the durable inbox;
  // leaving it in `sdkPendingPrompts` too would replay it at a restart —
  // a THIRD copy of a message we just decided not to deliver once.
  void dropPendingPrompt(wsId, withdrawnText);
  emitQueueUpdate(session);
  log.info(`agent-sdk: withdrew unstarted turn ${uuid} for ${wsId} after delivery timeout`);
}

/** #1212: a message handed to the running turn and still unread is taken back from the CLI before its sender falls back to the inbox.
 *  False = the CLI had already taken it (it IS delivered). A CLI that cannot answer leaves it 'timeout' (a duplicate beats a loss). */
async function takeBackFromRunningTurn(wsId: string, uuid: string): Promise<boolean> {
  const session = sessions.get(wsId);
  if (!session?.gateTurnMessages.get(uuid)?.awaiting) return true;
  const q = session.q as unknown as { cancelAsyncMessage(id: string): Promise<boolean> };
  try {
    if (!(await q.cancelAsyncMessage(uuid))) return false;
  } catch (err) {
    log.warn(`agent-sdk: could not take back ${uuid} for ${wsId}`, err);
    return true;
  }
  releaseCancelledTurn(session, { cancelled: [uuid] });
  const w = waitingByUuid(session, uuid);
  if (w) {
    session.waiting.splice(session.waiting.indexOf(w), 1); // #1214: out of the tray too
    emitQueueUpdate(session);
  }
  return true;
}

/** ── Issue #90: the stranded-turn-gate watchdog ─────────────────────────────
 *
 *  Read `src/shared/session-wedge.ts`'s module header for the full mechanism.
 *  The short version: `session.turnGate` is released on the normal path in
 *  exactly ONE place — consume()'s `result` branch — so a turn whose stream
 *  never produces a `result` parks `promptStream` at `await turnInFlight`
 *  forever, and every later send is silently no-op'd because `session.pump` is
 *  null (the generator is parked at the GATE, not at the pump).
 *
 *  This is the ONE-SHOT observation half: it reports what the gate looks like
 *  right now, so the caller can compare two observations separated in time and
 *  prove the SAME turn was silent across both. A single sample cannot
 *  distinguish "wedged" from "between messages", which is why the decision
 *  function demands a matching turn uuid. */
/** #1075: the text of the turn the live session last started — what a `turn-end` closes (read by the Slack host's reply rule). */
export function sdkLastTurnInput(wsId: string): string | undefined {
  return sessions.get(wsId)?.lastTurnInput;
}

/** #747 — the live session's own turn clock (epoch ms; null = no live session / none yet): what the Boucle reads beside the spool-fed `lastTurnStartAt` and idle clock (shared/turn-clock.ts). */
export function sdkTurnClock(wsId: string): { startedAt: number | null; endedAt: number | null } | null {
  const session = sessions.get(wsId);
  return session ? { startedAt: session.turnStartedAt, endedAt: session.turnEndedAt } : null;
}

export function sdkGateProbe(
  wsId: string,
): {
  gateHeld: boolean;
  turnUuid: string | null;
  lastStreamAt: number;
  /** REAL-STREAM progress clock (issue #174 clock-pollution): reset only by an
   *  actual stream message, never by a turn-arm. The boot-wedge detector keys on
   *  THIS, so repeated wake-deliveries cannot hold its silence window open. */
  lastStreamMessageAt: number;
  queuedCount: number;
  /** PROOF OF LIFE (issue #174): whether the stream has ever produced a message
   *  for this session. False for a session still wedged in CLI init. */
  firstMessageSeen: boolean;
  /** Opening prompts still owed a turn (`ws.sdkPendingPrompts.length`), read from
   *  the store so the boot-wedge predicate can require outstanding work without a
   *  second store lookup in the watchdog. */
  pendingPromptCount: number;
} | null {
  const session = sessions.get(wsId);
  if (!session) return null;
  return {
    gateHeld: session.turnGate !== null,
    turnUuid: session.gateTurnUuid,
    lastStreamAt: session.lastStreamAt,
    lastStreamMessageAt: session.lastStreamMessageAt,
    queuedCount: session.queue.length + awaitingCount(session.gateTurnMessages),
    firstMessageSeen: session.firstMessageSeen,
    pendingPromptCount: normalizePendingPrompts(store.getWorkspace(wsId)?.sdkPendingPrompts).length,
  };
}

/** The transcript size, in bytes, of this workspace's current SDK conversation
 *  (`ws.sdkSessionId`.jsonl under the account's transcript dir), or 0 when there
 *  is no id / no file / the probe errors. Best-effort and NON-THROWING: it is a
 *  diagnostic read on the boot-heal escalation path (issue #197), never a control
 *  flow gate.
 *
 *  Why the boot-heal escalation carries this (D2, ledger #198): the 2026-09-28
 *  field wedge (metarepo W6b) rode a 16.5 MB transcript, and D5 asks whether
 *  resume/init time scales with transcript size — so the size is the single most
 *  actionable number a coordinator can read off the escalation to tell a
 *  genuinely-huge-transcript wedge apart from a transient init failure. */
export function sdkTranscriptBytes(wsId: string): number {
  const ws = store.getWorkspace(wsId);
  if (!ws?.sdkSessionId) return 0;
  try {
    return fs.statSync(path.join(transcriptDir(ws), `${ws.sdkSessionId}.jsonl`)).size;
  } catch {
    return 0;
  }
}

/** Force-release a stranded turn gate so the queued turns can drain.
 *
 *  Returns true iff a gate was actually released. The decision itself lives in
 *  the pure `decideGateRelease`; this function only supplies live state and
 *  performs the effect, so the policy stays unit- and mutation-testable without
 *  an Electron session.
 *
 *  NON-DESTRUCTIVE BY DESIGN: releasing the gate does not kill the turn, touch
 *  the transcript, or discard anything. It lets `promptStream` proceed to the
 *  next queued turn — exactly what happens when a turn ends normally. No
 *  message is lost by this path, which is what makes it safe to run
 *  automatically without a human in the loop. */
/** Test/rig seam: age this session's stream-progress stamp by `ms`, so a rig
 *  can exercise the REAL {@link sdkReleaseStrandedGate} silence bound without
 *  waiting out ten real minutes. Returns false when there is no session.
 *
 *  Deliberately moves the CLOCK STAMP rather than shortening the window: the
 *  rig then drives the same comparison, against the same constant, that ships. */
/** Test seam (#227 F9a): the drop-vs-append interleave — an append already in the serialized chain when the stale-brief drop runs. */
export async function __dropPendingRaceForTests(wsId: string, briefText: string, entry: PendingPrompt): Promise<void> {
  const a = appendPendingPrompt(wsId, entry);
  const d = dropPendingText(wsId, briefText);
  await Promise.all([a, d]);
}

export function __backdateStreamForTests(wsId: string, ms: number): boolean {
  const session = sessions.get(wsId);
  if (!session) return false;
  session.lastStreamAt -= ms;
  // Age the real-stream clock too, so a rig can drive the REAL boot-wedge
  // silence bound (which keys on lastStreamMessageAt) as well as the gate-release
  // bound — both against the same shipped constant (issue #174 clock-pollution).
  session.lastStreamMessageAt -= ms;
  return true;
}

export function sdkReleaseStrandedGate(wsId: string, observedTurnUuid: string | null): boolean {
  const session = sessions.get(wsId);
  if (!session) return false;
  const now = Date.now();
  const release = decideGateRelease({
    gateHeld: session.turnGate !== null,
    observedTurnUuid,
    currentTurnUuid: session.gateTurnUuid,
    lastStreamAt: session.lastStreamAt,
    stopping: session.stopping,
    queuedCount: session.queue.length + awaitingCount(session.gateTurnMessages), // #1212: an unread message of the turn waits on the gate too
    now,
  });
  if (!release) return false;
  log.warn(
    `agent-sdk: releasing STRANDED turn gate for ${wsId} (turn=${observedTurnUuid}, ` +
      `silent ${Math.round((now - session.lastStreamAt) / 1000)}s, ` +
      `${session.queue.length} turn(s) queued) — issue #90`,
  );
  const openNext = session.turnGate;
  session.turnEndedAt = Date.now(); // #747: a stranded gate released = that turn is over
  forgetTurnMessages(session);
  session.turnGate = null;
  session.gateTurnUuid = null;
  if (session.gateTurnHuman) markPauseHumanTurnEnd(session.wsId);
  session.gateTurnHuman = false;
  session.turnHasOpener = true;
  session.readNowInput = undefined;
  openNext?.();
  return true;
}

/** Start (or reuse) a structured session for `wsId` and deliver `text` as its
 *  next turn — the spawn/wake entry point behind the sdk-delivery seam
 *  (`sdkStartAndDeliver`). Unlike `sdkDeliver` this does NOT require a live
 *  session: {@link sdkSend} lazy-starts one, resuming `ws.sdkSessionId` when
 *  present. A workspace that has only ever run the TERMINAL agent (`hasInput`
 *  set but no `sdkSessionId`) first ADOPTS its newest on-disk transcript as the
 *  resume id, so a structured wake continues the same conversation the old PTY
 *  wake's `claude --continue` would have — instead of silently starting blank.
 *  (`sdkSessionId === ''` is sdkClear's explicit "cleared" marker and starts
 *  fresh; ANY id the CLI refuses ("No conversation found"), adopted or not, is
 *  cleared to that marker by `consume` (#230/#232), so a corrupt transcript
 *  can't wedge future starts or be re-adopted.) */
export async function sdkWake(
  wsId: string,
  text: string,
  opts?: {
    openingBrief?: boolean;
    /** #252: 'human' = a person asked (toolbar Restart, Send now) — allowed while paused. */ origin?: PauseOrigin;
    /** Files attached to the opening task (accès mobile launch): the same content blocks as a composer paste. */ images?: AgentImage[];
  },
): Promise<void> {
  await adoptTerminalTranscript(wsId);
  await sdkSend(wsId, text, opts?.images?.length ? opts.images : undefined, undefined, undefined, false, opts?.openingBrief === true, opts?.origin ?? 'auto');
}

/** The terminal-only → SDK adoption step shared by {@link sdkWake} and the legacy
 *  restart ({@link sdkWakeRestart}, #228): a workspace with input but no
 *  `sdkSessionId` and no live session persists its newest on-disk transcript as
 *  the resume id. A no-op otherwise (an id, the `''` cleared marker, a live
 *  session, or no transcript on disk all leave the record untouched). */
async function adoptTerminalTranscript(wsId: string): Promise<string | undefined> {
  const ws = store.getWorkspace(wsId);
  if (ws?.worktreePath && ws.hasInput && ws.sdkSessionId === undefined && !sessions.has(wsId)) {
    // Newest session for THIS worktree under THIS workspace's account config
    // dir, via the SDK's session index (see sdkListSessionIds). Requiring the
    // transcript to exist on disk keeps the adopted id resumable.
    const dir = transcriptDir(ws);
    const adopted =
      (await sdkListSessionIds(ws)).find((info) =>
        fs.existsSync(path.join(dir, `${info.sessionId}.jsonl`)),
      )?.sessionId ?? '';
    if (adopted) {
      // Neutral wording: this fires for every start that adopts (wake, restart, composer send, `!cmd`, the MCP popover), not only a wake.
      log.info(`agent-sdk: ${wsId} adopting terminal transcript ${adopted} as resume id`);
      adoptedTranscripts.set(wsId, adopted);
      await persistWorkspacePatch(wsId, { sdkSessionId: adopted });
      return adopted;
    }
  }
  return undefined;
}

/** Reattach to a DETACHED keeper session, if one is live for this workspace.
 *
 *  A structured session's CLI survives app quit inside the detached keeper
 *  (keeper-client.ts); after a relaunch the app has no in-memory session but
 *  the turn may still be running. This lazily rebuilds the session AROUND the
 *  live CLI — ensureSession's keeper spawn facade finds the live keeper and
 *  attaches instead of spawning, so the in-flight turn's stream flows into
 *  consume() again (and any parked permission request is redelivered by the
 *  attach handshake — docs/spikes/keeper-findings.md). Called fire-and-forget
 *  when a workspace's structured view loads (api-handlers sdkHistory), keeping
 *  attach LAZY per the no-mass-resume-at-startup philosophy (index.ts).
 *  Returns true when an attach was started. */
export async function sdkAttachIfDetached(wsId: string): Promise<boolean> {
  if (sessions.has(wsId)) return false;
  const ws = store.getWorkspace(wsId);
  if (!ws || ws.host?.kind === 'sandbox') return false;
  const probe = await probeKeeper(wsId);
  if (!probe?.running) return false;
  if (probe.everStarted === false) {
    // The CLI never ran a turn — it's still in (likely orphaned) session init,
    // which a dead client wedges for ~60s (docs/spikes/keeper-findings.md
    // follow-up). Attaching would only inherit the wedge: kill it, the next send
    // starts a FRESH session. AWAITED — a send racing a dying keeper bridged a
    // fresh query onto the SIGTERM'd child in testing.
    log.info(`agent-sdk: keeper for ${wsId} holds a never-started CLI — killing instead of attaching`);
    await killKeeper(wsId);
    return false;
  }
  log.info(`agent-sdk: live detached keeper found for ${wsId} (cli pid=${probe.pid ?? '?'}) — reattaching`);
  try {
    await ensureSession(wsId);
    return true;
  } catch (err) {
    log.warn(`agent-sdk: reattach failed for ${wsId}`, err);
    return false;
  }
}

/** Entries sent by THIS process: only an older one is a leftover of a previous app run. */
const sentThisRun = new Set<string>();

/** Opening a pane never re-sends a prompt: the leftovers of a previous run are forgotten (they would keep the workspace
 *  « active » and come back at a later restart). A turn still running in a reattached CLI already has its prompt. */
export async function forgetPreviousRunPrompts(wsId: string): Promise<void> {
  await mutatePendingPrompts(wsId, (pending) => {
    const keep = pending.filter((p) => sentThisRun.has(p.id) || p.handed); // handed: a reattached CLI may still hold it (`restoreHanded`)
    if (keep.length === pending.length) return null;
    log.info(`agent-sdk: forgot ${pending.length - keep.length} prompt(s) of a previous run for ${wsId}`);
    return keep;
  });
}

/** Re-send prompts whose turn never RAN, for a RESTART of a wedged / stalled session only (sdkRestart, the watchdog's
 *  recycle) — opening a pane never re-sends (`forgetPreviousRunPrompts`).
 *
 *  `ws.sdkPendingPrompts` holds every prompt whose turn hasn't completed (set
 *  in sdkSend, cleared at the result in consume()). Any entry the on-disk
 *  transcript does NOT contain as user text is re-sent so the user's message
 *  reappears, with the normal echo restoring the bubble, the Working
 *  indicator, and the status dot. Entries the transcript DOES contain simply
 *  clear (the turn ran — possibly to completion while the app was closed).
 *
 *  Entries the LIVE session still holds are skipped (issue #112) — see
 *  `partitionLivePrompts`. */
/** In-flight recoverPendingPrompts promises, keyed by wsId (reviewer-restart F3).
 *  Two callers can race the same recovery — the watchdog's recycleSession and
 *  sdkRestart's never-started 'fresh' path.
 *  Each reads `ws.sdkPendingPrompts` (line below) then drains it via
 *  `keepOnlyPendingPrompts`; if both read BEFORE either drain persists, both
 *  resend the same opening prompt (a TOCTOU double-delivery). Coalesce concurrent
 *  calls onto ONE run — the same idiom as `ensuring` — so the second awaits the
 *  first (which has drained the list) rather than re-reading stale state. */
const recovering = new Map<string, Promise<void>>();

export function recoverPendingPrompts(wsId: string, history: AgentEvent[]): Promise<void> {
  const inFlight = recovering.get(wsId);
  if (inFlight) return inFlight;
  const p = recoverPendingPromptsInner(wsId, history).finally(() => recovering.delete(wsId));
  recovering.set(wsId, p);
  return p;
}

async function recoverPendingPromptsInner(wsId: string, history: AgentEvent[]): Promise<void> {
  // #1075: read with the write chain DRAINED (no await between here and the write-back): a withdrawal still queued would be replayed, a queued append erased.
  for (let w = pendingPromptWrites.get(wsId); w; w = pendingPromptWrites.get(wsId)) await w;
  const ws = store.getWorkspace(wsId);
  const pending = normalizePendingPrompts(ws?.sdkPendingPrompts);
  if (pending.length === 0) return;
  // #252 fleet PAUSE (ledger #261 row 4): a recovery re-SENDS the prompt — a turn start — and DROPS the
  // recoverable entries from `sdkPendingPrompts` before it does (`keepOnlyPendingPrompts` below). Held
  // here, before that drop, the pending prompts stay durable and recover once the pause lifts.
  const pausedRun = pauseRefusalById(wsId, 'auto');
  if (pausedRun) {
    log.info(`agent-sdk: pending-prompt recovery for ${wsId} held — ${pausedRun}`);
    return;
  }
  // "Absent from the transcript" != "lost": a prompt still queued behind
  // session init is absent too. Ask the live session (#112, session-keeper.md).
  const split = partitionLivePrompts(pending, livePromptIds(wsId));
  // #1214: a restart under way holds its carried messages itself — recovering them too would send them twice.
  const live = [...split.live, ...split.recoverable.filter((p) => restartCarrying.has(p.id))];
  const recoverable = split.recoverable.filter((p) => !restartCarrying.has(p.id));
  if (live.length > 0) {
    log.info(
      `agent-sdk: ${live.length} pending prompt(s) for ${wsId} are still live in this session — not recovering`,
    );
  }
  if (recoverable.length === 0) return;
  // IDENTITY first (#1213: the send uuid, whether it opened a turn or was read in flight), else the normalized body (#57: the
  // store holds a peer envelope the backfill strips) — `unreadPrompts` in shared/pending-prompts.ts.
  const read = history.flatMap((e) => (e.type === 'user-message' ? [e] : []));
  // The history is the transcript's TAIL (HISTORY_MAX_BYTES): a long turn pushes a read message out of it, so the send uuids are looked up in the whole file.
  const onDisk = await sentIdsOnDisk(wsId, recoverable.map((p) => p.id));
  if (onDisk.length) read.push({ type: 'user-message', seq: 0, at: 0, text: '', sourceUuids: onDisk });
  // #1077: never an écoute turn the host had not accepted.
  const missing = unreadPrompts(recoverable, read, pending.map((p) => p.id)).filter((p) => !isUnacceptedSlackListeningTurn(wsId, p.text));
  // Drop the recoverable ones first (the resend re-appends via sdkSend); KEEP
  // the live ones — their session clears them at its own turn boundary (#112).
  await keepOnlyPendingPrompts(wsId, live);
  if (missing.length === 0) return;
  log.info(`agent-sdk: re-sending ${missing.length} pending prompt(s) lost to a quit for ${wsId}`);
  // ONE TURN PER PROMPT (issue #57). This used to `missing.join('\n')`, fusing N
  // recovered prompts into a single turn — two orders from two different senders
  // arrived as one blob, and both lost their peer origin because the joined text
  // re-entered untagged, rendering as a human bubble. Each entry is re-sent
  // separately and re-tagged with the origin it was delivered under, so a
  // recovered peer message is still a peer message. They queue in order behind
  // one another (sdkSend pushes; promptStream drains sequentially).
  // #252 (review D1a F1): a pause can land AFTER the top gate and before a later send — sdkSend's commit-point gate then throws, and the
  // entries were already dropped above. A refused entry (and every one after it) is put BACK, so a pause never loses a pending prompt.
  const unsent: PendingPrompt[] = [];
  for (let i = 0; i < missing.length; i++) {
    const p = missing[i];
    try {
      // #227 r4 F1: an intentional stop keeps the brief's pending copy, so THIS is the redelivery of the opening task while it is still
      // owed — it must be the SAME delivery as a racing wake's claim (deduped), never a second copy.
      const cur = store.getWorkspace(wsId);
      const isOwedBrief = !!cur?.lastTask && p.text.trim() === cur.lastTask.trim();   // dedupe only bites while a claimed brief is in flight, so a delivered brief is unaffected
      await sdkSend(wsId, p.text, p.files ? readAttachments(p.files) : undefined, p.peer ? { kind: 'peer', ...p.peer } : undefined, undefined, false, isOwedBrief);
    } catch (err) {
      if (isPauseRefusal(err)) {
        unsent.push(...missing.slice(i));
        break;
      }
      log.warn(`agent-sdk: pending-prompt recovery send failed for ${wsId}`, err);
    }
  }
  for (const p of unsent) await appendPendingPrompt(wsId, p);
  if (unsent.length > 0) log.info(`agent-sdk: pause landed mid-recovery for ${wsId} — ${unsent.length} pending prompt(s) restored`);
}

/** Which of `ids` the whole transcript of this workspace's session records as read (`readSendIds`); [] when there is none. */
async function sentIdsOnDisk(wsId: string, ids: readonly string[]): Promise<string[]> {
  const ws = store.getWorkspace(wsId);
  if (!ws?.sdkSessionId || ids.length === 0) return [];
  const found = new Set<string>();
  try {
    const input = fs.createReadStream(path.join(transcriptDir(ws), `${ws.sdkSessionId}.jsonl`), 'utf8');
    await once(input, 'open'); // a missing file throws here, not inside the iteration
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!ids.some((id) => line.includes(id))) continue;
      for (const id of readSendIds(line)) if (ids.includes(id)) found.add(id);
    }
  } catch (err) {
    log.warn(`agent-sdk: transcript of ${wsId} unreadable for pending-prompt recovery`, err);
  }
  return [...found];
}

/** Cap on captured bash output so a runaway command (e.g. `yes`, `cat bigfile`)
 *  can't blow up the transcript or the context we feed the model. Matches the
 *  spirit of Claude Code's own bash-output truncation. */
const BASH_OUTPUT_CAP = 30_000;

/** Hard wall-clock limit for a `!command` bash-mode run. Bash mode is
 *  non-interactive (stdin closed) and has no cancel affordance, so without a
 *  timeout a never-exiting command (`tail -f`, a prompt waiting on stdin, a hung
 *  login shell) left the spinner row running forever and the child alive
 *  (silent-failure audit H7). */
const BASH_TIMEOUT_MS = 5 * 60_000;

/** Total chars of pending `<local-command-stdout>` context queued for the next
 *  turn. N back-to-back bash runs used to accumulate unbounded (30k each) and
 *  all prepend to one send — a silent context blowout. Oldest entries drop
 *  first; the transcript rows still show everything. */
const LOCAL_CONTEXT_CAP = 60_000;

/** Answer `/status` from ORCHESTRA, because the Agent SDK has no such built-in:
 *  `claude -p /status` replies "isn't available in this environment" (measured
 *  2026-09-09), so a structured session would otherwise get nothing. Renders as
 *  one `local-command` row, the same channel bash mode uses.
 *
 *  The auth line is READ FROM THE REAL BINARY (`claude auth status --json`, run
 *  with this session's exact env) rather than inferred from config: an ambient
 *  ANTHROPIC_API_KEY silently overrides an OAuth login, so only asking the tool
 *  that owns the semantics can report which credential a turn would actually use. */
export async function sdkStatus(wsId: string): Promise<void> {
  const session = await ensureSession(wsId);
  const ws = store.getWorkspace(wsId);
  const commandId = randomUUID();
  emit(wsId, makeLocalCommand(session.ctx, { commandId, command: '/status', running: true }));

  const lines: string[] = [];
  try {
    const { env } = await buildSdkEnv(ws!);
    const account = ws ? workspaceAccount(ws) : undefined;
    const configDir = env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude');

    lines.push(`Account          ${account ? account.label : 'default login'}`);
    lines.push(`Config dir       ${configDir}`);
    lines.push(`Auth             ${await describeAuth(env)}`);
    if (env.ANTHROPIC_BASE_URL) {
      lines.push(`Base URL         ${env.ANTHROPIC_BASE_URL}`);
      lines.push(`Endpoint         ${await probeEndpoint(env.ANTHROPIC_BASE_URL)}`);
    }
    lines.push(`Model            ${ws?.model ?? 'default'}`);
    lines.push(`Workspace        ${ws?.branch ?? wsId} (${ws?.kind ?? 'worktree'})`);
    if (ws?.worktreePath) lines.push(`Worktree         ${ws.worktreePath}`);
    if (ws?.sdkSessionId) lines.push(`Session          ${ws.sdkSessionId}`);
  } catch (err) {
    lines.push(`Could not read status: ${err instanceof Error ? err.message : String(err)}`);
  }

  emit(
    wsId,
    makeLocalCommand(session.ctx, {
      commandId,
      command: '/status',
      running: false,
      output: lines.join('\n'),
      exitCode: 0,
    }),
  );
}

/** One-line summary of what `claude` reports for a given env, e.g.
 *  `API key (ANTHROPIC_API_KEY)` or `Claude login — me@example.com (max)`. */
async function describeAuth(env: Record<string, string>): Promise<string> {
  const bin = resolveClaudeBinary(env) ?? 'claude';
  const raw = await new Promise<string>((resolve) => {
    let out = '';
    const child = spawn(bin, ['auth', 'status'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, 10_000);
    child.stdout?.on('data', (c: Buffer) => (out += c.toString('utf8')));
    child.on('error', () => {
      clearTimeout(timer);
      resolve('');
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
  try {
    const j = JSON.parse(raw) as {
      loggedIn?: boolean;
      authMethod?: string;
      apiKeySource?: string;
      email?: string | null;
      subscriptionType?: string | null;
    };
    if (!j.loggedIn) return 'not logged in';
    if (j.authMethod === 'api_key') return `API key (${j.apiKeySource ?? 'unknown source'})`;
    const who = [j.email, j.subscriptionType].filter(Boolean).join(' · ');
    return who ? `Claude login — ${who}` : 'Claude login';
  } catch {
    return 'unknown (could not read `claude auth status`)';
  }
}

/** Liveness of a custom endpoint, so a dead proxy is visible here rather than as
 *  a failed turn. Never sends credentials — a plain GET of the origin root. */
async function probeEndpoint(baseUrl: string): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5_000);
  const started = Date.now();
  try {
    const res = await fetch(new URL('/', baseUrl), { signal: ctrl.signal });
    return `HTTP ${res.status} in ${Date.now() - started}ms`;
  } catch (err) {
    return `unreachable (${err instanceof Error ? err.message : String(err)})`;
  } finally {
    clearTimeout(timer);
  }
}

/** Run a `!command` bash-mode command (composer bash mode — parity with Claude
 *  Code). The command runs LOCALLY in the workspace's worktree (never the model),
 *  its command+output render inline in the transcript, and the pair is queued as
 *  context for the agent's NEXT real turn (drained by {@link sdkSend}). Returns
 *  when the command has exited.
 *
 *  Lazily ensures the session so the context has somewhere to live and the
 *  transcript echo reaches every attached UI — but does NOT start a model turn. */
export async function sdkRunBash(wsId: string, command: string): Promise<void> {
  const cmd = command.trim();
  if (!cmd) return;
  let session: Session;
  try {
    session = await ensureSession(wsId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`agent-sdk: could not start session for bash run ${wsId}: ${message}`);
    emit(wsId, {
      type: 'error',
      // Unique even with no live Session: the workspace cursor outlives
      // sessions, so two failed sends can't both mint id `error:0`.
      seq: cursorFor(wsId).seq++,
      at: Date.now(),
      message: `Couldn't run the command: ${message}`,
      apiErrorStatus: null,
      willRetry: false,
    });
    throw err;
  }

  const ws = store.getWorkspace(wsId);
  const remote = ws?.host?.kind === 'sandbox';
  if (remote) {
    // Bash mode runs on the LOCAL machine; a sandbox worktree lives in a remote
    // container we don't have a shell into here. Surface a clear message rather
    // than silently running against the wrong filesystem.
    const startEv = makeLocalCommand(session.ctx, { commandId: randomUUID(), command: cmd, running: false, output: 'Bash mode is not available for sandbox workspaces.', exitCode: null });
    emit(wsId, startEv);
    return;
  }

  const commandId = randomUUID();
  // Start event — renders the command row with a running spinner immediately.
  emit(wsId, makeLocalCommand(session.ctx, { commandId, command: cmd, running: true }));

  const { env } = await buildSdkEnv(ws!);
  const cwd = ws!.worktreePath;
  const shell = process.env.SHELL || '/bin/bash';

  const output = await new Promise<{ text: string; exitCode: number | null }>((resolve) => {
    let buf = '';
    let capped = false;
    let child: ReturnType<typeof spawn> | null = null;
    const kill = () => {
      try {
        child?.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    };
    const append = (chunk: Buffer) => {
      if (capped) return;
      buf += chunk.toString('utf8');
      if (buf.length > BASH_OUTPUT_CAP) {
        buf = buf.slice(0, BASH_OUTPUT_CAP) + '\n… (output truncated; command killed)';
        capped = true;
        // A command that blew the cap is a runaway — capturing more is pointless
        // and letting it run leaks a live child behind a "truncated" row.
        kill();
      }
    };
    // Hard timeout: no cancel affordance exists, so this is the only way a hung
    // command's spinner row ever resolves.
    const timer = setTimeout(() => {
      if (!capped) buf += `\n… (timed out after ${BASH_TIMEOUT_MS / 60_000} minutes; command killed)`;
      kill();
    }, BASH_TIMEOUT_MS);
    try {
      // `-l -c` so the user's login shell config (aliases, PATH) is honored,
      // matching the user's own shell. stdin closed (bash mode is
      // non-interactive).
      child = spawn(shell, ['-l', '-c', cmd], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      clearTimeout(timer);
      resolve({ text: err instanceof Error ? err.message : String(err), exitCode: null });
      return;
    }
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err) => {
      clearTimeout(timer);
      append(Buffer.from(`\n${err instanceof Error ? err.message : String(err)}`));
      resolve({ text: buf, exitCode: null });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ text: buf, exitCode: code });
    });
  });

  // Completion event — replaces the running row with the captured output.
  emit(
    wsId,
    makeLocalCommand(session.ctx, {
      commandId,
      command: cmd,
      running: false,
      output: output.text,
      exitCode: output.exitCode,
    }),
  );

  // Queue the command+output as context for the agent's NEXT real turn — the
  // Claude Code `<local-command-stdout>` mechanism. The agent never sees a turn
  // of its own from this; it just gains awareness of what the user ran.
  const exitLine =
    output.exitCode !== null && output.exitCode !== 0 ? ` (exit ${output.exitCode})` : '';
  session.pendingLocalContext.push(
    `<local-command-stdout command=${JSON.stringify(cmd)}${exitLine}>\n${output.text}\n</local-command-stdout>`,
  );
  // Bound the queued context (oldest-first drop): the transcript rows keep the
  // full record; only what's prepended to the NEXT model turn is capped.
  let total = session.pendingLocalContext.reduce((n, s) => n + s.length, 0);
  while (total > LOCAL_CONTEXT_CAP && session.pendingLocalContext.length > 1) {
    total -= session.pendingLocalContext.shift()!.length;
  }
}

/** Interrupt the in-flight turn (spike d: the consume loop will throw and the
 *  session ends). When NO live session exists but the folded view still reads
 *  `running` (a wedged state — e.g. the consume loop died without a result
 *  before the H1 ledger-close existed, or a history backfill ended mid-turn),
 *  the click used to be a silent no-op; now it emits a synthetic turn-end so
 *  the view self-heals (silent-failure audit M4). */
/** #1078: a prompt the interrupt cancelled inside the CLI never runs and gets no `result` of its own (the CLI turn's names none): drop it from the
 *  turn, and end the turn here when nothing is left of it. */
function releaseCancelledTurn(session: Session, receipt: unknown, resent = false): void {
  const cancelled = (receipt as { cancelled?: string[] } | undefined)?.cancelled ?? [];
  const gone = new Set<string>();
  let neverStarted = true; // only a carried turn is made of awaiting messages alone: an opener is never awaiting
  for (const uuid of cancelled) {
    const m = session.gateTurnMessages.get(uuid);
    if (!m) continue;
    neverStarted &&= m.awaiting;
    for (const id of [uuid, ...m.absorbed]) gone.add(id);
    if (m.awaiting && !resent) rollbackWakeForWithdrawnTurn(session.wsId, m.input); // #172: a wake order cancelled unread fires again
    settleDelivery(uuid, false);
    session.gateTurnMessages.delete(uuid);
  }
  if (gone.size === 0) return;
  void mutatePendingPrompts(session.wsId, (pending) => {
    const keep = pending.filter((p) => !gone.has(p.id));
    return keep.length === pending.length ? null : keep;
  });
  // #1212: the last human message may have left the set — then this is no longer a human turn for the Pause.
  const byHuman = turnIsHuman(session.gateTurnMessages);
  if (session.gateTurnHuman && !byHuman) markPauseHumanTurnEnd(session.wsId);
  session.gateTurnHuman = byHuman;
  const [head] = session.gateTurnMessages.keys();
  if (head) {
    session.gateTurnUuid = head;
    return;
  }
  session.lastTurnInput = undefined; // none of them ran: neither a Slack reply's input nor a retry's
  releaseTurnGate(session);
  if (neverStarted) {
    // the view was told it runs (`carryUnreadMessages`) and no `result` will ever come
    emit(session.wsId, stamp(session.ctx, { type: 'turn-end' as const, isError: false, stopReason: 'interrupted' as AgentStopReason, numTurns: 0, costUsd: null, usage: null, resultText: null, sessionId: session.persistedSessionId ?? '', durationMs: null }));
  }
}

/** #1078: the turn about to end was started by the CLI itself (background task, /loop), not by a queued prompt. */
/** #1216: the live session's CLI reads a message during its turn — a host prompt is sent at once instead of waiting the turn out. */
export function sdkReadsMidTurn(wsId: string): boolean {
  const s = sessions.get(wsId);
  return !!s && !s.stopping && readsMidTurn(s);
}

export function sdkCliTurn(wsId: string): boolean {
  const s = sessions.get(wsId);
  return s?.unexplainedTurnSeen === true || s?.resultOfAnotherTurn === true;
}

/** #1078: the texts of the turns not run yet: the queued ones, plus the one handed over when another turn's result is ending. */
export function sdkQueuedTexts(wsId: string): string[] {
  const s = sessions.get(wsId);
  if (!s) return [];
  const unread = [...s.gateTurnMessages.values()].filter((m) => m.awaiting).map((m) => m.input); // #1212
  return [...(s.resultOfAnotherTurn && s.lastTurnInput ? [s.lastTurnInput] : []), ...unread, ...s.queue.map(queueEntryText)];
}

/** #1046: the human's queued prompts that Interrupt / Clear would throw away unrun — read BEFORE calling either. */
export function sdkQueuedHumanPrompts(wsId: string): number {
  const session = sessions.get(wsId);
  if (!session) return 0;
  const unread = [...session.gateTurnMessages.values()].filter((m) => m.awaiting && m.byHuman).length; // #1212
  return unread + session.queue.filter((m) => m.uuid && session.humanTurns.has(m.uuid)).length;
}

export async function sdkInterrupt(wsId: string): Promise<void> {
  const session = sessions.get(wsId);
  if (!session) {
    emit(wsId, {
      type: 'turn-end',
      // Unique even with no live Session: the workspace cursor outlives
      // sessions, so two failed sends can't both mint id `error:0`.
      seq: cursorFor(wsId).seq++,
      at: Date.now(),
      isError: false,
      stopReason: 'interrupted',
      numTurns: 0,
      costUsd: null,
      usage: null,
      resultText: null,
      sessionId: '',
      durationMs: null,
    });
    return;
  }
  // Mark BEFORE calling: the consume loop's catch reads this to label the
  // resulting throw an interrupt (not a crash) without text-matching /abort/.
  session.interruptRequested = true;
  try {
    // #1215: a PLAIN interrupt — nothing waiting is thrown away (Orchestra's queue and the CLI's keep it), so it is read next.
    releaseCancelledTurn(session, await session.q.interrupt());
  } catch (err) {
    log.warn(`agent-sdk: interrupt failed for ${wsId}`, err);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'error',
        message: `Couldn't interrupt the turn: ${err instanceof Error ? err.message : String(err)}`,
        apiErrorStatus: null,
        willRetry: false,
      }),
    );
  }
}

/** #1075: wake with `text` and resolve once it BECAME the session's turn; false = refused, or thrown away unrun (Escape, session end, stop). */
export async function sdkWakeUntilStarted(wsId: string, text: string): Promise<boolean> {
  await adoptTerminalTranscript(wsId);
  // The écoute retries a thrown-away turn itself: its pending-prompt copy must go, or a Restart / recycle would replay it on top.
  const withdraw = (uuid: string): void =>
    void mutatePendingPrompts(wsId, (pending) => {
      const keep = pending.filter((p) => p.id !== uuid);
      return keep.length === pending.length ? null : keep;
    });
  return (await sdkSendAwaitingStart(wsId, text, undefined, 2 ** 31 - 1, 'auto', withdraw)) === 'started';
}

/** #1075: identity of the turn in flight in the live session (the app's turn uuid, or a CLI-started one), null when idle. */
export function sdkRunningTurn(wsId: string): string | null {
  const s = sessions.get(wsId);
  if (!s || s.stopping) return null;
  if (s.turnGate !== null) return s.gateTurnUuid ?? 'gate';
  return s.unexplainedTurnSeen ? 'cli' : null;
}

/** #252 D1b — read-only view of a live structured session for the Bilan de pause (null = no live
 *  session object in THIS app run). Reads only; never starts or stops anything. */
export function sdkPauseActivity(
  wsId: string,
): { turnRunning: boolean; queued: number; bgTasks: BackgroundTask[]; openTools: Array<{ tool: string; toolUseId: string; input: string | null; sinceMs: number }> } | null {
  const s = sessions.get(wsId);
  if (!s || s.stopping) return null;
  const now = Date.now();
  return {
    turnRunning: s.turnGate !== null || s.unexplainedTurnSeen === true,
    queued: s.queue.length + awaitingCount(s.gateTurnMessages),
    bgTasks: Object.values(s.bgTasks),
    openTools: [...s.openToolUses].map(([toolUseId, t]) => ({ tool: t.tool, toolUseId, input: t.input, sinceMs: now - t.startedAt })),
  };
}

/** #252 D1b (round-2 F3): is the turn in flight RIGHT NOW one a human typed? Exact and TTL-free (a cold-started paused member can take far longer than any timer between the
 *  yield and the CLI's turn-start hook). The pause trap's turn-start observer lets such a turn through. */
export function sdkHumanTurnInFlight(wsId: string): boolean {
  const s = sessions.get(wsId);
  return !!s && !s.stopping && s.turnGate !== null && s.gateTurnHuman === true;
}

export type PauseInterruptOutcome = 'interrupted' | 'idle' | 'no-session' | 'attached-then-interrupted' | 'failed' | 'unresponsive';

/**
 * #252 D1b — interrupt the running turn of a PAUSED member. Unlike {@link sdkInterrupt} it never fabricates a
 * `turn-end` for a missing session, never touches an idle one (a stale `interruptRequested` would relabel a later
 * crash) and — the point — NEVER drops the queue: prompts queued behind the running turn (a human follow-up, a peer
 * message) stay queued and {@link promptStream}'s pause hold keeps them until the lift, so a pause loses no input.
 * A turn still running in a DETACHED keeper this app run never attached to (the app was down when the pause
 * landed) is attached first — attaching starts no turn (ledger D5 row 3). Never stops the CLI session or the keeper.
 */
export async function sdkInterruptForPause(wsId: string): Promise<PauseInterruptOutcome> {
  let attached = false;
  if (!sessions.has(wsId)) {
    const probe = await probeKeeper(wsId);
    if (!probe) {
      // UNKNOWN is not NONE (review F4): a tracked keeper that is alive but did not answer is 'unresponsive' (the trap retries), not 'idle'.
      const kp = readTrackedKeeperPid(wsId);
      const ks = kp === null ? 'gone' : keeperPidState(kp, wsId);
      return ks === 'keeper' || ks === 'unknown' ? 'unresponsive' : 'idle'; // 'unknown' (alive, argv unreadable) is UNKNOWN, not "no keeper" (pre-review M8)
    }
    if (!probe.running || probe.turnInFlight !== true) return 'idle';
    try {
      attached = await sdkAttachIfDetached(wsId);
    } catch {
      attached = false;
    }
    if (!attached) return 'no-session';
  }
  await sdkPauseTakeBack(wsId); // #1216: BEFORE the interrupt, or the CLI starts a turn for what it still holds
  const session = sessions.get(wsId);
  if (!session) return 'no-session';
  // `unexplainedTurnSeen`: a CLI-started turn (cron, task-notification) runs with no app-yielded turn in flight. A non-empty
  // queue is NOT a reason to interrupt: nothing is running, and the pause hold keeps the queue parked.
  if (!attached && session.turnGate === null && session.unexplainedTurnSeen !== true) return 'idle';
  session.interruptRequested = true;
  try {
    const receipt = await session.q.interrupt(); // plain interrupt: no cancel_queued, no queue clearing
    releaseCancelledTurn(session, receipt);
    return attached ? 'attached-then-interrupted' : 'interrupted';
  } catch (err) {
    log.warn(`agent-sdk: pause interrupt failed for ${wsId}`, err);
    return 'failed';
  }
}

/** Resolve a parked canUseTool call with the renderer's decision. */
export function sdkPermissionReply(
  wsId: string,
  requestId: string,
  reply: AgentPermissionReply,
): boolean {
  const session = sessions.get(wsId);
  if (!session) return false;
  const resolve = session.pending.get(requestId);
  if (!resolve) return false; // already answered (another surface) or gone with its turn: never applied twice
  session.pending.delete(requestId);
  if (reply.behavior === 'allow') {
    resolve({ behavior: 'allow', updatedInput: reply.updatedInput });
  } else {
    resolve({ behavior: 'deny', message: reply.message });
  }
  emitAnswerableResolved(session, 'permission', requestId);
  return true;
}

/** #458: how many answerables each live session has parked right now (what `parkedRequests` counts when no client is attached). */
export function sdkParkedByWorkspace(): Array<{ wsId: string; requests: number }> {
  return [...sessions.values()].map((s) => ({ wsId: s.wsId, requests: s.liveAnswerables.size })).filter((r) => r.requests > 0);
}

/** #458: allow / deny a parked PERMISSION request (not an AskUserQuestion: that has `sdkAnswerAskUserQuestion`) from outside the
 *  renderer — the phone's buttons and a Slack reply. The same `sdkPermissionReply` as the desktop dialog: first answer wins, a second is
 *  refused, and `allow` runs the tool on its ORIGINAL input. */
export function sdkAnswerPermission(wsId: string, requestId: string, behavior: 'allow' | 'deny'): { ok: true } | { ok: false; error: string } {
  const live = sessions.get(wsId)?.liveAnswerables.get(`permission:${requestId}`);
  if (!live || live.type !== 'permission-request' || !sessions.get(wsId)?.pending.has(requestId)) return { ok: false, error: 'already answered, or no longer pending' };
  if (live.name === ASK_USER_QUESTION) return { ok: false, error: 'a question is answered with its options, not allow / deny' };
  const applied =
    behavior === 'allow'
      ? sdkPermissionReply(wsId, requestId, { behavior: 'allow', updatedInput: live.input })
      : sdkPermissionReply(wsId, requestId, { behavior: 'deny', message: 'Denied from the phone or Slack.' });
  return applied ? { ok: true } : { ok: false, error: 'already answered, or no longer pending' };
}

/** #337 review: what the agent is waiting on RIGHT NOW (parked, unanswered), or null when the workspace has no live session. */
/** The CLI's slash commands for `wsId`'s live session (last `session/init`); undefined without a session or before its init. */
export function sdkSlashCommands(wsId: string): string[] | undefined {
  return sessions.get(wsId)?.slashCommands;
}

/** `liveAnswerables` keys that are also their parked-record id (a permission's is its bare requestId). */
const SIDE_REQUEST = /^(elicitation|user-dialog):/;

/** #1136: the formal questions and permission requests parked in every live session, as « T'attend » rows. */
export function sdkOpenAsks(): OpenAsk[] {
  const fallback = "Répondre à la question de l'agent";
  return [...sessions.values()].flatMap((s) =>
    [...s.liveAnswerables.values()].map((e): OpenAsk => {
      const base = { workspaceId: s.wsId, requestId: e.requestId, openedAt: e.at };
      if (e.type === 'elicitation-request') return { ...base, kind: 'formal-question', line: oneLine(e.message) || fallback };
      if (e.type === 'user-dialog-request') return { ...base, kind: 'formal-question', line: fallback };
      if (e.name === ASK_USER_QUESTION) return { ...base, kind: 'formal-question', line: questionLine(e.input) };
      return { ...base, kind: 'permission', line: permissionLine(e.name, e.input, e.title) };
    }),
  );
}

/** A session that ends takes its parked requests with it (its CLI is stopped): forget them. Never called on a detach (the CLI waits on). */
function dropParkedAsks(session: Session): void {
  for (const requestId of session.pending.keys()) noteSettled(session.wsId, requestId);
  for (const key of session.liveAnswerables.keys()) if (SIDE_REQUEST.test(key)) noteSettled(session.wsId, key);
  session.liveAnswerables.clear();
  noteTurnOver(session.wsId);
  syncHumanWaits();
}

export function sdkLiveAnswerables(wsId: string): AgentAnswerableEvent[] | null {
  const session = sessions.get(wsId);
  return session ? [...session.liveAnswerables.values()] : null;
}

/** #339: tell EVERY surface (desktop renderers, the phone feed) that a parked answerable is settled, so its card goes away
 *  everywhere — not only on the surface that answered. */
function emitAnswerableResolved(session: Session, kind: 'permission' | 'user-dialog' | 'elicitation', requestId: string): void {
  emit(session.wsId, stamp(session.ctx, { type: 'answerable-resolved', kind, requestId }));
}

/** #339: answer a parked AskUserQuestion from outside the renderer (the Accès mobile phone). `answers` maps question text →
 *  chosen label(s); a label that is not an option is a free-text « other » answer, as on the desktop card. Every question must be
 *  answered; a single-select question takes exactly one. The reply is the desktop's: `buildAskUserQuestionReply` on the ORIGINAL
 *  input. Refused — never applied twice — when the question was already answered or died with its turn. */
export function sdkAnswerAskUserQuestion(
  wsId: string,
  requestId: string,
  answers: Record<string, string[]>,
): { ok: true } | { ok: false; error: string } {
  const session = sessions.get(wsId);
  const input = session?.pendingAsks.get(requestId);
  if (!session || !input || !session.pending.has(requestId)) return { ok: false, error: 'already answered, or no longer pending' };
  const parsed = parseAskUserQuestion(ASK_USER_QUESTION, input);
  if (!parsed) return { ok: false, error: 'not an answerable question' };
  const selections: Record<string, string[]> = {};
  for (const q of parsed.questions) {
    const picked = (answers[q.question] ?? []).map((l) => (typeof l === 'string' ? l.trim() : '')).filter(Boolean);
    if (picked.length === 0) return { ok: false, error: `unanswered: ${q.question.slice(0, 80)}` };
    if (!q.multiSelect && picked.length !== 1) return { ok: false, error: `one answer only: ${q.question.slice(0, 80)}` };
    if (picked.some((l) => l.length > 2000)) return { ok: false, error: 'answer too long' };
    selections[q.question] = picked;
  }
  const extra = Object.keys(answers).filter((k) => !parsed.questions.some((q) => q.question === k));
  if (extra.length) return { ok: false, error: 'answer to a question that was not asked' };
  const applied = sdkPermissionReply(wsId, requestId, {
    behavior: 'allow',
    updatedInput: buildAskUserQuestionReply(input, parsed.questions, selections),
  });
  return applied ? { ok: true } : { ok: false, error: 'already answered, or no longer pending' };
}

// ---------- Background tasks (#19) ----------
//
// Two distinct SDK capabilities, easy to conflate because both are named for
// "background tasks" — they are opposites:
//
//  • `Query.stopTask(taskId)` KILLS a task that is already running in the
//    background. The CLI answers with a `task_notification` carrying
//    `status: 'stopped'`, which the normal event path folds onto the card — so
//    this function deliberately does NOT patch `session.tasks` itself. The card
//    flipping to "Stopped" is therefore evidence the CLI actually killed the
//    task, not evidence the button was clicked (an optimistic local flip would
//    make those two indistinguishable, which is exactly the failure the gate
//    for this issue is written to catch).
//
//  • `Query.backgroundTasks(toolUseId?)` MOVES in-flight FOREGROUND work
//    (a blocking Bash call or subagent) INTO the background — the SDK's Ctrl+B
//    parity. It returns a boolean, NOT state: there is no state-returning
//    background-task method anywhere on the `Query` interface at SDK 0.3.241
//    (verified by enumerating it). Anything that needs the live set reads the
//    ORGANIC `background_tasks_changed` level signal, which the fold already
//    reconciles with replace-semantics (see foldTaskEvent in
//    shared/agent-events.ts).

/** Kill a running background task via the SDK's `Query.stopTask`.
 *
 *  Resolves `true` when the request was accepted by the CLI. The card does NOT
 *  flip here: the CLI's own `task_notification { status: 'stopped' }` (or the
 *  `background_tasks_changed` level signal dropping the id) is what finalizes
 *  it through the normal fold, so a green button and a dead task stay separable.
 *
 *  Returns `false` when there is no live session — a task cannot outlive the
 *  CLI process that owns it, so there is nothing to stop and nothing to warn
 *  about. A genuine SDK failure surfaces as a `warning` notice (matching
 *  {@link sdkSetModel}'s rule that a UI must never silently lie about what the
 *  running session did) and also resolves `false`. */
export async function sdkStopTask(wsId: string, taskId: string): Promise<boolean> {
  const session = sessions.get(wsId);
  if (!session) return false;
  if (!taskId) return false;
  try {
    await session.q.stopTask(taskId);
    return true;
  } catch (err) {
    log.warn(`agent-sdk: stopTask failed for ${wsId} (${taskId})`, err);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'warning',
        text: `Couldn't stop the background task: ${err instanceof Error ? err.message : String(err)}`,
      }),
    );
    return false;
  }
}

/** #282 — end ONE background task of a PAUSED member through the CLI's own `stop_task` control request. The CLI marks a task it stopped itself as notified, so it
 *  enqueues no `<task-notification>` turn: an external SIGTERM makes it enqueue one and an idle CLI then starts a turn BY ITSELF (a model request on a paused member, measured
 *  on claude 2.1.289 — pause-trap.md §Rows 29/30). Unlike {@link sdkStopTask} it is silent (no UI notice) and reports why it could not. */
export async function sdkStopTaskForPause(wsId: string, taskId: string): Promise<{ ok: boolean; note?: string }> {
  const session = sessions.get(wsId);
  if (!session || session.stopping) return { ok: false, note: 'no live SDK session in this app run — stop_task unavailable' };
  try {
    await session.q.stopTask(taskId);
    return { ok: true };
  } catch (err) {
    log.warn(`agent-sdk: pause stopTask failed for ${wsId} (${taskId})`, err);
    return { ok: false, note: err instanceof Error ? err.message : String(err) };
  }
}

/** Move in-flight FOREGROUND work into the background — the SDK's Ctrl+B
 *  parity (`Query.backgroundTasks`). Without `toolUseId` it backgrounds every
 *  foreground task; with one it targets just that tool_use block.
 *
 *  Resolves the SDK's own boolean: `true` when at least one task was
 *  backgrounded, `false` when a given `toolUseId` matched no foreground task.
 *  That `false` is a real contract outcome ("nothing to background"), not an
 *  error — the caller renders it as a no-op rather than a failure, so this
 *  function does not emit a notice for it. Only a thrown SDK/transport error
 *  gets a warning notice. */
export async function sdkBackgroundForegroundTasks(
  wsId: string,
  toolUseId?: string,
): Promise<boolean> {
  const session = sessions.get(wsId);
  if (!session) return false;
  try {
    return await session.q.backgroundTasks(toolUseId);
  } catch (err) {
    log.warn(`agent-sdk: backgroundTasks failed for ${wsId}`, err);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'warning',
        text: `Couldn't move the running work to the background: ${err instanceof Error ? err.message : String(err)}`,
      }),
    );
    return false;
  }
}
/** Resolve a parked ANSWERABLE (#21) — permission, user dialog, or MCP
 *  elicitation — with the renderer's answer.
 *
 *  Routes on `kind`, not on requestId: the three parked-callback maps are keyed
 *  independently by the SDK, so the same requestId can be live in two of them
 *  and a search-all-maps lookup would settle the wrong callback. A reply for a
 *  requestId that is not parked under that kind is a no-op (already answered,
 *  or swept by turn-end), matching {@link sdkPermissionReply}. */
export function sdkAnswerableReply(
  wsId: string,
  requestId: string,
  answer: AgentAnswerableReply,
): void {
  const session = sessions.get(wsId);
  if (!session) return;
  switch (answer.kind) {
    case 'permission':
      // Delegate so the permission path keeps ONE implementation — the older
      // `agent:sdkPermissionReply` channel still calls it directly.
      sdkPermissionReply(wsId, requestId, answer.reply);
      return;
    case 'user-dialog': {
      const resolve = session.pendingDialogs.get(requestId);
      if (!resolve) return;
      session.pendingDialogs.delete(requestId);
      resolve(toUserDialogResult(answer.reply));
      emitAnswerableResolved(session, 'user-dialog', requestId);
      return;
    }
    case 'elicitation': {
      const resolve = session.pendingElicitations.get(requestId);
      if (!resolve) return;
      session.pendingElicitations.delete(requestId);
      resolve(toElicitationResult(answer.reply));
      emitAnswerableResolved(session, 'elicitation', requestId);
      return;
    }
  }
}

/** Map Orchestra's dialog reply onto the SDK `UserDialogResult`. Kept as a
 *  named function (not an inline cast) because the two shapes are only
 *  incidentally identical — the SDK's `result` is `unknown` per dialogKind. */
function toUserDialogResult(reply: AgentUserDialogReply): UserDialogResult {
  return reply.behavior === 'completed'
    ? { behavior: 'completed', result: reply.result }
    : { behavior: 'cancelled' };
}

/** Map Orchestra's elicitation reply onto the MCP `ElicitResult`. `content` is
 *  only meaningful on `accept` (form values); the SDK/MCP contract has no
 *  content on decline/cancel. */
function toElicitationResult(reply: AgentElicitationReply): ElicitationResult {
  if (reply.action === 'accept') {
    return reply.content ? { action: 'accept', content: reply.content } : { action: 'accept' };
  }
  return { action: reply.action };
}

/** Persist a partial workspace change and broadcast it so the renderer's store
 *  updates. Used to make the Model/Permissions dropdowns and the resume
 *  session-id stick even when no live session exists. */
async function persistWorkspacePatch(
  wsId: string,
  patch: Partial<Workspace>,
): Promise<void> {
  const ws = store.getWorkspace(wsId);
  if (!ws) return;
  const updated = { ...ws, ...patch };
  await store.upsertWorkspace(updated).catch((err) =>
    log.warn(`agent-sdk: persist workspace patch failed for ${wsId}`, err),
  );
  platform.broadcast('workspace:update', updated);
}

/** Start failures kept per workspace for the Agent view (#227 F3). */
const START_ERRORS_CAP = 5;

async function persistStartError(wsId: string, at: number, message: string): Promise<void> {
  const ws = store.getWorkspace(wsId);
  if (!ws) return;
  const next = [...(ws.sdkStartErrors ?? []), { at, message }].slice(-START_ERRORS_CAP);
  await persistWorkspacePatch(wsId, { sdkStartErrors: next });
}

/** Claim the workspace's owed opening task for THIS session (#227): once per session however many first sends race. */
function claimOwedOpeningTask(session: Session, text: string): { brief: string; callerIsBrief: boolean; release: () => void } | null {
  if (session.openingBrief !== undefined || session.owedBrief === undefined) return null;
  const brief = session.owedBrief;
  session.openingBrief = brief;
  session.briefUuid = undefined;
  session.briefOutcome = undefined; // a fresh first turn to judge (also after an errored one on this same live session)
  session.turnSettled = false;
  turnOutcomes.delete(session.wsId);
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  session.briefGate = gate;
  return {
    brief,
    callerIsBrief: text.trim() === brief.trim(),
    release: () => { if (session.briefGate === gate) session.briefGate = undefined; open(); },
  };
}

/** The claimed brief's first turn produced a non-error output: it is DELIVERED (never at enqueue, never at init) (#227 D7). */
function confirmOpeningTask(session: Session): void {
  if (session.openingBrief === undefined || session.briefOutcome !== undefined) return;
  session.briefOutcome = 'ok';
  // A live session that errored its first turn and is now delivering the brief again has no resume id (failFirstTurn cleared it): restore it.
  const restoreSid = session.persistedSessionId && !store.getWorkspace(session.wsId)?.sdkSessionId ? { sdkSessionId: session.persistedSessionId } : {};
  void persistWorkspacePatch(session.wsId, { openingTaskDelivered: true, hasInput: true, ...restoreSid });
  settleTurn(session, { state: 'ok' });
}

/** The first turn ERRORED (bad --model / no auth: the CLI inits, then errors — #227 D7): the brief never reached a working agent, so it
 *  is owed again. The session id the init persisted is dropped too — an errored first turn is no conversation to resume, and a set id
 *  would read as "already ran" (no claim, no owed-task Restart). `persistedSessionId` is left alone so consume does not re-persist it. */
function failFirstTurn(session: Session, rendered: { at: number; message: string } | string): void {
  if (session.openingBrief === undefined || session.briefOutcome !== undefined) return;
  session.briefOutcome = 'failed';
  unwindOpeningTask(session);
  void persistWorkspacePatch(session.wsId, { sdkSessionId: undefined });
  // The normalizer already put this turn's error row in the view (`result is_error` → an `error` event): persist THAT row (same at+text,
  // so the reload backfill and the live row dedupe to one). Only when nothing was rendered do we emit our own.
  let at: number, text: string;
  if (typeof rendered === 'string') {
    at = (session.ctx.now ?? Date.now)();
    text = rendered;
    emit(session.wsId, { type: 'error', seq: session.ctx.seq++, at, message: text, apiErrorStatus: null, willRetry: false });
  } else ({ at, message: text } = rendered);
  void persistStartError(session.wsId, at, text);
  // F2: an errored first turn leaves the CLI ALIVE (it exits only at stdin EOF) — the kept child must be STOPPED. A waiter (spawn's wait)
  // stops it itself right after; with none (a failure past the bound, a wake) nobody else would, so do it here.
  const heldByWaiter = session.turnWaiters.length > 0;
  settleTurn(session, { state: 'failed', reason: text, cause: 'turn-error' });
  if (!heldByWaiter) void sdkStop(session.wsId).catch(() => {});
}

/** Start errors that predate this session (`at` < its creation) are stale once it produces healthy output — a transient failure must
 *  not render on a healthy workspace forever (#227 F7). This session's own errors (an errored first turn) are kept. */
function clearStaleStartErrors(session: Session): void {
  const list = store.getWorkspace(session.wsId)?.sdkStartErrors;
  if (!list?.length) return;
  const keep = list.filter((e) => e.at >= session.createdAt);
  if (keep.length !== list.length) void persistWorkspacePatch(session.wsId, { sdkStartErrors: keep.length ? keep : undefined });
}

/** Drop pending-prompt insurance entries carrying exactly `text` (a stale copy of the brief from a start that never landed). */
async function dropPendingText(wsId: string, text: string): Promise<void> {
  // Through the serialized per-workspace chain: the read happens INSIDE it, so a concurrent append cannot be overwritten (F9a).
  await mutatePendingPrompts(wsId, (pending) => {
    const keep = pending.filter((p) => p.text !== text);
    return keep.length !== pending.length ? keep : null;
  });
}

/** The queued opening task never reached a working agent (errored first turn / death before output): owed again (#227). */
function unwindOpeningTask(session: Session, opts: { keepPending?: boolean } = {}): void {
  const brief = session.openingBrief;
  session.openingBrief = undefined;
  if (brief !== undefined && !opts.keepPending) void dropPendingText(session.wsId, brief);
}

/** The ONE predicate for "this session's end / interruption is on purpose" — see shared/first-turn.ts `isIntentionalEnd` (#227 F3). */
function intentionalEnd(session: Session, endedByInterrupt = false): boolean {
  return isIntentionalEnd(session, endedByInterrupt);
}

function persistSessionId(wsId: string, sessionId: string): Promise<void> {
  return persistWorkspacePatch(wsId, { sdkSessionId: sessionId });
}

/** Watchers waiting to learn whether a specific queued turn actually STARTED
 *  (issue #57 fault b).
 *
 *  Keyed by the turn's minted `uuid` (the same id `sdkSend` puts on the
 *  SDKUserMessage). `promptStream` settles the watcher `true` when it shifts the
 *  entry and yields it to the SDK — the first moment the message is genuinely
 *  the target's turn rather than a hope. Every path that DESTROYS a queued entry
 *  without running it settles `false`:
 *    • `interruptCancellingQueued` — the target's user pressed Escape
 *    • `consume`'s finally — the session ended with turns still queued
 *    • `sdkClear` / `sdkStop`
 *  so the sender is told, instead of holding a 'Delivered (live)' receipt for a
 *  message that was thrown away.
 *
 *  A coalesced entry counts as STARTED: its text is absorbed into the turn that
 *  does run, so the message really does reach the model. */
const deliveryWatchers = new Map<string, (started: boolean) => void>();

/** Settle a queued turn's delivery watcher, if anyone is waiting on it. */
function settleDelivery(uuid: string | undefined, started: boolean): void {
  if (!uuid) return;
  const w = deliveryWatchers.get(uuid);
  if (!w) return;
  deliveryWatchers.delete(uuid);
  w(started);
}

/** Settle every watcher for turns still sitting in a session's queue as DROPPED.
 *  Called by each path that discards the WHOLE queue unstarted — Escape
 *  (`interruptCancellingQueued`) and session-end (`consume`'s finally).
 *
 *  #172: those same entries are being thrown away unstarted, so any that is a bus
 *  wake order must roll back its ledger mark (the sweep marked it woken on the
 *  queue push; it never ran). One rollback per WSID suffices — the fire ledger is
 *  keyed by reader, so even if several wake orders were queued (coalesced or not)
 *  the single per-reader entry covers the union of their runs (acceptance arm 3).
 *  Gated on {@link isWakeOrder} so an ordinary queued prompt never touches the
 *  ledger. */
function settleQueuedAsDropped(session: Session): void {
  for (const m of session.queue) {
    settleDelivery(m.uuid, false);
    rollbackWakeForWithdrawnTurn(session.wsId, queueEntryText(m));
  }
  // #1212: handed to the running turn and not read — thrown away with it.
  for (const [uuid, m] of session.gateTurnMessages) {
    if (!m.awaiting) continue;
    settleDelivery(uuid, false);
    rollbackWakeForWithdrawnTurn(session.wsId, m.input);
  }
}

/** Per-workspace tail of in-flight pending-prompt writes, so concurrent sends
 *  append to the SAME list instead of racing (issue #57).
 *
 *  {@link persistWorkspacePatch} is a read-modify-write with an `await` in the
 *  middle: it reads the workspace synchronously, then awaits the store write.
 *  Two `sdkSend`s landing inside that window both read the pre-append array and
 *  the second write clobbers the first — measured, two concurrent sends left ONE
 *  entry. Chaining every append for a workspace onto its predecessor makes the
 *  read happen after the previous write has landed. Keyed per workspace so
 *  unrelated workspaces never serialize against each other. */
const pendingPromptWrites = new Map<string, Promise<void>>();

/** Forget the pending prompt of one send (it was read, or withdrawn). */
function dropPendingPromptById(wsId: string, id: string): Promise<void> {
  return mutatePendingPrompts(wsId, (pending) => {
    const keep = pending.filter((p) => p.id !== id);
    return keep.length === pending.length ? null : keep;
  });
}

/** Append one entry to `ws.sdkPendingPrompts`, serialized per workspace.
 *  Re-reads the workspace INSIDE the chain — reading before awaiting the tail
 *  would reintroduce the very race this exists to close. */
function appendPendingPrompt(wsId: string, entry: PendingPrompt): Promise<void> {
  const prev = pendingPromptWrites.get(wsId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const wsNow = store.getWorkspace(wsId);
      const existing = normalizePendingPrompts(wsNow?.sdkPendingPrompts);
      await persistWorkspacePatch(wsId, { sdkPendingPrompts: [...existing, entry] });
    })
    .catch((err) => log.warn(`agent-sdk: pending-prompt append failed for ${wsId}`, err));
  pendingPromptWrites.set(wsId, next);
  // Drop the tail once it settles so the map can't grow without bound across a
  // long-lived app run (only if we are still the tail — a later append owns it).
  void next.then(() => {
    if (pendingPromptWrites.get(wsId) === next) pendingPromptWrites.delete(wsId);
  });
  return next;
}

/** Clear `ws.sdkPendingPrompts`, serialized against in-flight appends so a
 *  clear can never be overtaken by an append that read the pre-clear array.
 *  Used at the turn result and by the recovery pass. */
function clearPendingPrompts(wsId: string): Promise<void> {
  const prev = pendingPromptWrites.get(wsId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() => persistWorkspacePatch(wsId, { sdkPendingPrompts: undefined }))
    .catch((err) => log.warn(`agent-sdk: pending-prompt clear failed for ${wsId}`, err));
  pendingPromptWrites.set(wsId, next);
  void next.then(() => {
    if (pendingPromptWrites.get(wsId) === next) pendingPromptWrites.delete(wsId);
  });
  return next;
}

/** Replace `ws.sdkPendingPrompts` with exactly `keep` — the partial form of
 *  {@link clearPendingPrompts} the #112 recovery needs. Serialized on the same
 *  chain, or a racing append would resurrect what we just resolved. */
function keepOnlyPendingPrompts(wsId: string, keep: readonly PendingPrompt[]): Promise<void> {
  const prev = pendingPromptWrites.get(wsId) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(() =>
      persistWorkspacePatch(wsId, { sdkPendingPrompts: keep.length ? [...keep] : undefined }),
    )
    .catch((err) => log.warn(`agent-sdk: pending-prompt replace failed for ${wsId}`, err));
  pendingPromptWrites.set(wsId, next);
  void next.then(() => {
    if (pendingPromptWrites.get(wsId) === next) pendingPromptWrites.delete(wsId);
  });
  return next;
}

/** Pending-prompt ids the live session still holds: queued turns PLUS
 *  `gateTurnUuid` — a yielded turn has left the queue but may not have flushed
 *  its user line yet. Empty when no session is live = the quit case (#112). */
function livePromptIds(wsId: string): Set<string> {
  const session = sessions.get(wsId);
  if (!session) return new Set();
  const ids = new Set<string>();
  for (const m of session.queue) if (m.uuid) ids.add(m.uuid);
  if (session.gateTurnUuid) ids.add(session.gateTurnUuid);
  for (const uuid of turnUuids(session.gateTurnMessages)) ids.add(uuid);
  for (const w of session.waiting) ids.add(w.uuid);
  return ids;
}

/** Set the workspace's model. Persists to `ws.model` so the Model dropdown
 *  sticks and the choice applies when the session (re)starts, AND switches a
 *  live session immediately if one exists. Works before the first message. */
export async function sdkSetModel(wsId: string, model: string | undefined): Promise<void> {
  // Fast mode is an opt-in for ONE model: switching away ends it, or it would bill again, unseen, on the way back.
  const wasFast = store.getWorkspace(wsId)?.sdkFastMode === true;
  await persistWorkspacePatch(wsId, { model, sdkFastMode: undefined });
  const session = sessions.get(wsId);
  if (!session) return; // choice is persisted; it applies on next start
  // The live CLI may predate `claude update` (e.g. a 2.1.278 session rejects
  // Opus 5.5, and maps `opus[1m]` to Opus 5). If it can't serve the model the way
  // the current binary would, restart onto the current binary (conversation kept).
  if (model) {
    const own = await sessionModels(wsId, session);
    if (own.length && !runtimeServesLikeCurrent(own, await sdkListModels(wsId), model)) {
      try {
        await sdkRestart(wsId, { fresh: false, trigger: 'toolbar' });
      } catch (err) {
        emit(
          wsId,
          stamp(session.ctx, {
            type: 'notice',
            kind: 'warning',
            text: `This session's Claude Code (${session.cliVersion ?? 'older build'}) doesn't offer ${model} — restart the session after this turn to switch.`,
          }),
        );
        log.info(`agent-sdk: model switch needs a runtime restart for ${wsId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
  }
  // Reflect the switch in the folded session — session/init (the only other
  // source of session.model) fires once, so without this the dropdown snaps
  // back to the init value. '' conveys "session default".
  emit(wsId, stamp(session.ctx, { type: 'session/update', model: model ?? '' }));
  try {
    await session.q.setModel(model);
    if (wasFast) await sdkSetFastMode(wsId, false);
    void refreshAppliedEffort(session); // the new model may have another default
  } catch (err) {
    log.warn(`agent-sdk: setModel failed for ${wsId}`, err);
    // The dropdown already shows the NEW value (persisted; applies on restart) —
    // say out loud that the LIVE session kept the old model instead of letting
    // the UI silently lie about what's running (silent-failure audit M3).
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'warning',
        text: 'Model switch could not be applied to the running session — it will apply on the next session start.',
      }),
    );
  }
}

/** Set the workspace's reasoning-effort level. Persists to `ws.sdkEffort` so
 *  the Effort slider sticks and the level applies when the session (re)starts
 *  (ensureSession's `options.effort`), AND switches a live session immediately
 *  via the SDK's `applyFlagSettings({effortLevel})` — the mid-session
 *  equivalent of the inline settings option, which accepts 'max'
 *  (session-scoped in CC's own settings; Orchestra re-applies it from its own
 *  store on restart). Works before the first message. The renderer shows
 *  `ws.sdkEffort` (broadcast by persistWorkspacePatch) when set, else the
 *  applied level read by {@link refreshAppliedEffort}. */
export async function sdkSetEffort(wsId: string, effort: AgentEffortLevel): Promise<void> {
  await persistWorkspacePatch(wsId, { sdkEffort: effort });
  const session = sessions.get(wsId);
  if (!session) return; // choice is persisted; it applies on next start
  try {
    await session.q.applyFlagSettings({ effortLevel: effort });
    void refreshAppliedEffort(session);
  } catch (err) {
    // An older installed `claude` CLI may not know apply_flag_settings; the
    // persisted choice still applies on the next session start.
    log.warn(`agent-sdk: setEffort failed for ${wsId}`, err);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'warning',
        text: 'Effort change could not be applied to the running session — it will apply on the next session start.',
      }),
    );
  }
}

/** Turn fast mode on or off. Persists to `ws.sdkFastMode` (re-applied at the next start) and switches a live session, from its next
 *  turn. What the CLI then serves comes back on that turn's init (`fast_mode_state`). */
export async function sdkSetFastMode(wsId: string, on: boolean): Promise<void> {
  await persistWorkspacePatch(wsId, { sdkFastMode: on || undefined });
  const session = sessions.get(wsId);
  if (!session) return;
  try {
    await session.q.applyFlagSettings({ fastMode: on });
  } catch (err) {
    log.warn(`agent-sdk: setFastMode failed for ${wsId}`, err);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'warning',
        text: 'Fast mode change could not be applied to the running session — it will apply on the next session start.',
      }),
    );
  }
}

/** Set the workspace's permission mode. Persists to `ws.sdkPermissionMode` so
 *  the dropdown sticks and the mode applies when the session (re)starts, AND
 *  switches a live session immediately. Works before the first message. */
export async function sdkSetPermissionMode(
  wsId: string,
  mode: AgentPermissionMode,
): Promise<void> {
  await persistWorkspacePatch(wsId, { sdkPermissionMode: mode });
  const session = sessions.get(wsId);
  if (!session) return; // choice is persisted; it applies on next start
  session.permissionMode = mode;
  emit(wsId, stamp(session.ctx, { type: 'session/update', permissionMode: mode }));
  try {
    await session.q.setPermissionMode(mode as never);
  } catch (err) {
    // Orchestra's own canUseTool bridge honors the new mode regardless (it reads
    // session.permissionMode live), but the CLI-side mode (plan-mode read-only
    // enforcement, edit auto-accept) did NOT switch — surface it.
    log.warn(`agent-sdk: setPermissionMode failed for ${wsId}`, err);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'warning',
        text: 'Permission-mode switch could not be fully applied to the running session — it will apply on the next session start.',
      }),
    );
  }
}

// ---------- Skill / plugin hot-reload ----------
//
// Skills and plugins installed OUT OF BAND (a `git pull` in ~/.claude/skills, a
// plugin marketplace install, another agent writing a SKILL.md) are invisible to
// a session that is already running: the CLI resolved its skill and plugin set
// at startup. Restarting the session to pick them up costs the conversation's
// warm context, which is exactly the thing a long-lived agent is holding.
//
// The SDK exposes two control requests for this — `reloadSkills()` and
// `reloadPlugins()` — and Orchestra retains the `Query` handle per workspace
// (`session.q`), so both are reachable mid-session for every live agent at once.
//
// What each one covers is NOT the same, and the difference decides whether you
// need this verb at all:
//   - plain `~/.claude/skills`, `commands/` and `agents/` are WATCHED by the
//     CLI itself (a chokidar watch over `.md`, depth 2) and hot-reload on their
//     own. `reloadSkills()` is the explicit nudge for when that watch didn't
//     fire — a skill added outside the watched depth, or a project-level
//     `.claude/skills` the watch never covered.
//   - the PLUGIN cache (`~/.claude/plugins/cache/…`) is NOT watched. A plugin
//     install is invisible to a running session until something calls
//     `reloadPlugins()`, which is why `--plugins` exists as an explicit opt-in.
//
// Both are TRANSIENT runtime actions: nothing is persisted (contrast
// {@link sdkSetModel}, which writes `ws.model` so the choice survives a
// restart). There is nothing to persist — a reload has no state, only an
// effect on the process that is running right now, and a session that starts
// later reads the new skills at startup anyway.

/** How long to wait before issuing `reloadPlugins()`, to let the CLI's settings
 *  cache turn over.
 *
 *  MEASURED, and the reason this constant exists at all: immediately after an
 *  out-of-band plugin install, the FIRST `reloadPlugins()` returns
 *  `plugins: []` — the settings file carrying `enabledPlugins` sits behind a
 *  ~2s cache, so the reload re-reads a stale view and finds nothing enabled.
 *  Two back-to-back immediate calls both came back empty; a single call issued
 *  after ~5s picked the plugin up. So the wait is not politeness, it is what
 *  makes the FIRST call the one that works.
 *
 *  Only paid on the `--plugins` path, and only once per fan-out (not per
 *  workspace) — see {@link dispatchReloadSkillsRequest}. */
const PLUGIN_RELOAD_SETTLE_MS = 2_500;

/** Reload the skill set of a workspace's LIVE session.
 *
 *  Returns `'skipped'` when the workspace has no live session — deliberately
 *  NOT `ensureSession`. Booting a session in order to reload its skills would
 *  be backwards (a fresh session reads the new skills at startup regardless),
 *  and on the `--all` fan-out it would cold-start every idle workspace in the
 *  sidebar, spawning ~20 CLI processes as a side effect of a refresh. "No live
 *  session" is the normal state for most workspaces and is reported as such
 *  rather than as an error.
 *
 *  Emits an `info` notice into the transcript on success so the agent's own
 *  view records that its capabilities changed underneath it — otherwise a skill
 *  appears mid-conversation with no explanation of where it came from — and a
 *  `warning` notice on failure, matching {@link sdkSetModel}'s rule that the
 *  UI never silently lies about what the running session actually has. */
export async function sdkReloadSkills(wsId: string): Promise<ReloadResult> {
  const ws = store.getWorkspace(wsId);
  const label = ws?.branch ?? ws?.name ?? wsId;
  const session = sessions.get(wsId);
  if (!session) return { id: wsId, label, outcome: 'skipped' };
  try {
    const res = await session.q.reloadSkills();
    const skills = res?.skills?.length ?? 0;
    slog.info(`reload-skills ${wsId}: session reports ${skills} skill(s)`);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'info',
        text: `Skills reloaded — ${skills} available to this session.`,
      }),
    );
    return { id: wsId, label, outcome: 'reloaded', skills };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`agent-sdk: reloadSkills failed for ${wsId}`, err);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'warning',
        text: `Skills could not be reloaded into the running session (${message}) — restart the session to pick them up.`,
      }),
    );
    return { id: wsId, label, outcome: 'failed', error: message };
  }
}

/** Reload the plugin set (and, with it, the commands/agents/MCP servers plugins
 *  contribute) of a workspace's LIVE session. Same skip/notice contract as
 *  {@link sdkReloadSkills}.
 *
 *  An EMPTY `plugins` array is NOT a failure — see {@link isPluginReloadFailure}
 *  for the measured reasoning. It is reported as a plain count so the caller can
 *  see it, and the caller waits out {@link PLUGIN_RELOAD_SETTLE_MS} before
 *  getting here so the count is usually the real one. */
export async function sdkReloadPlugins(wsId: string): Promise<ReloadResult> {
  const ws = store.getWorkspace(wsId);
  const label = ws?.branch ?? ws?.name ?? wsId;
  const session = sessions.get(wsId);
  if (!session) return { id: wsId, label, outcome: 'skipped' };
  try {
    const res = await session.q.reloadPlugins();
    const plugins = res?.plugins?.length ?? 0;
    // Deliberately not branched on: the predicate always answers "not a
    // failure". It is called anyway so the rule is expressed in code at the one
    // place a future edit would be tempted to add `if (!plugins) throw`.
    if (isPluginReloadFailure(res ?? {})) {
      throw new Error('plugin reload reported no usable plugin set');
    }
    slog.info(`reload-plugins ${wsId}: session reports ${plugins} plugin(s)`);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'info',
        text: `Plugins reloaded — ${plugins} active in this session.`,
      }),
    );
    return { id: wsId, label, outcome: 'reloaded', plugins };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`agent-sdk: reloadPlugins failed for ${wsId}`, err);
    emit(
      wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'warning',
        text: `Plugins could not be reloaded into the running session (${message}) — restart the session to pick them up.`,
      }),
    );
    return { id: wsId, label, outcome: 'failed', error: message };
  }
}

/** Reload skills (and optionally plugins) for one workspace, merging both
 *  results into the single row the caller reports.
 *
 *  Merge rule: a failure on EITHER half fails the row. A row that said
 *  "reloaded" because skills succeeded while plugins threw would be the silent
 *  half-success this repo keeps paying for — the user installed a plugin, the
 *  report said reloaded, and the session never saw it. */
async function reloadOne(wsId: string, withPlugins: boolean): Promise<ReloadResult> {
  const skills = await sdkReloadSkills(wsId);
  if (!withPlugins || skills.outcome === 'skipped') return skills;
  const plugins = await sdkReloadPlugins(wsId);
  return {
    ...skills,
    outcome: plugins.outcome === 'failed' ? 'failed' : skills.outcome,
    plugins: plugins.plugins,
    error: skills.error ?? plugins.error,
  };
}

/** The `/reloadSkills` socket route behind `orchestra reload-skills`.
 *
 *  Fan-out (`all: true`) iterates the LIVE `sessions` map rather than the
 *  workspace store: the store lists every workspace that has ever existed
 *  (archived ones included), and only a live session can be reloaded at all, so
 *  iterating sessions is both the correct set and the cheap one. One
 *  out-of-band install therefore reaches every running agent in a single call,
 *  which is the point — a 20-workspace sidebar is not somewhere you re-run a
 *  command per row.
 *
 *  The snapshot (`[...sessions.keys()]`) is taken UP FRONT and deliberately:
 *  the awaits below yield, and a session that dies mid-fan-out would otherwise
 *  mutate the map we are iterating. A workspace that ends between snapshot and
 *  call simply reports `skipped`, which is already a first-class outcome. */
export async function dispatchReloadSkillsRequest(input: {
  id?: string;
  all?: boolean;
  plugins?: boolean;
}): Promise<{ ok: boolean; results?: ReloadResult[]; error?: string }> {
  const withPlugins = input.plugins === true;
  if (!input.all && !input.id) return { ok: false, error: 'missing id (or pass --all)' };
  // Pay the settings-cache wait ONCE for the whole fan-out, before any call —
  // the cache is per-CLI-install, not per-session, so waiting per workspace
  // would multiply a 2.5s wait by the number of live agents for no benefit.
  if (withPlugins) await new Promise((r) => setTimeout(r, PLUGIN_RELOAD_SETTLE_MS));
  if (input.all) {
    const ids = [...sessions.keys()];
    const results: ReloadResult[] = [];
    for (const id of ids) results.push(await reloadOne(id, withPlugins));
    slog.info(`reload-skills --all: ${summarizeReload(results)}`);
    return { ok: true, results };
  }
  const ws = store.getWorkspace(input.id!);
  if (!ws) return { ok: false, error: 'unknown workspace' };
  return { ok: true, results: [await reloadOne(input.id!, withPlugins)] };
}

/** The shape of the SDK worker's `remote_control` control-request response. The
 *  `Query.enableRemoteControl(enabled, name?)` method exists on the concrete
 *  query object (sdk.mjs) but is not in the public `Query` d.ts, so we type it
 *  locally. On enable the worker returns `{ session_url, connect_url,
 *  environment_id }` (the claude.ai/code link to drive the session from another
 *  device); disable resolves with no payload. */
interface RemoteControlResponse {
  session_url?: string;
  connect_url?: string;
  environment_id?: string;
}
type QueryWithRemoteControl = Query & {
  enableRemoteControl?: (enabled: boolean, name?: string) => Promise<RemoteControlResponse | void>;
};

/** Emit (and remember on the session) a Remote Control state change, folded into
 *  `AgentSession.remoteControl`. */
function emitRemoteControl(session: Session, state: RemoteControlState): void {
  session.remoteControl = state;
  emit(session.wsId, stamp(session.ctx, { type: 'session/remote-control', state }));
}

/** Enable or disable Remote Control for a workspace's structured session —
 *  Orchestra's parity with Claude Code's `/remote-control`. Starts the session
 *  lazily (enabling before the first turn is valid, matching CC's
 *  `remoteControlAtStartup`). On enable, calls the SDK's `enableRemoteControl(true)`
 *  control request; the worker opens a bridge to Anthropic's relay and returns
 *  the `session_url` (claude.ai/code/<id>) the user opens on another device / the
 *  Claude mobile app. Failures (org policy, rollout-not-enabled, network) surface
 *  as `state.error` instead of silently staying off. */
export async function sdkSetRemoteControl(wsId: string, enabled: boolean): Promise<void> {
  let session: Session;
  try {
    session = await ensureSession(wsId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`agent-sdk: could not start session for remote control ${wsId}: ${message}`);
    emit(wsId, {
      type: 'error',
      // Unique even with no live Session: the workspace cursor outlives
      // sessions, so two failed sends can't both mint id `error:0`.
      seq: cursorFor(wsId).seq++,
      at: Date.now(),
      message: `Couldn't start the agent: ${message}`,
      apiErrorStatus: null,
      willRetry: false,
    });
    throw err;
  }
  const q = session.q as QueryWithRemoteControl;
  if (typeof q.enableRemoteControl !== 'function') {
    emitRemoteControl(session, {
      active: false,
      error: 'Remote Control is not available in this Claude Code version.',
    });
    return;
  }
  // Optimistic pending state so the toggle disables itself against double-clicks.
  emitRemoteControl(session, {
    ...(session.remoteControl ?? { active: false }),
    pending: true,
    error: undefined,
  });
  try {
    const res = (await q.enableRemoteControl(enabled)) || {};
    if (enabled) {
      emitRemoteControl(session, {
        active: true,
        sessionUrl: res.session_url,
        connectUrl: res.connect_url,
        environmentId: res.environment_id,
        pending: false,
      });
    } else {
      emitRemoteControl(session, { active: false, pending: false });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`agent-sdk: enableRemoteControl(${enabled}) failed for ${wsId}`, err);
    // On a failed ENABLE the bridge did not come up → stay inactive with the
    // reason. A failed DISABLE leaves the prior state but surfaces the error.
    emitRemoteControl(session, {
      ...(enabled ? { active: false } : (session.remoteControl ?? { active: false })),
      pending: false,
      error: message || 'Remote Control request failed.',
    });
  }
}

// ─── MCP server tracking + control (`/mcp` popover, Option-D design) ─────────

/** The SDK's `McpServerStatus` shape, read loosely (see SdkMessage's rationale:
 *  optional everywhere so a missing field degrades, never throws). */
interface RawMcpServerStatus {
  name?: string;
  status?: string;
  error?: string;
  tools?: { name?: string }[];
}

/** Map one SDK `McpServerStatus` onto Orchestra's {@link AgentMcpServer}. */
function toAgentMcpServer(s: RawMcpServerStatus): AgentMcpServer {
  return {
    name: s?.name ?? '',
    status: s?.status ?? '',
    ...(Array.isArray(s?.tools) && s.tools.length > 0 ? { toolCount: s.tools.length } : {}),
    ...(typeof s?.error === 'string' && s.error ? { error: s.error } : {}),
  };
}

/** Fetch the live MCP server list from the session's query and broadcast it as
 *  a `session/mcp` full-list event (folded into `AgentSession.mcpServers`, so
 *  every attached client — and a later replay — agrees with the popover). */
async function emitMcpServers(session: Session): Promise<AgentMcpServer[]> {
  const q = session.q as Query & { mcpServerStatus?: () => Promise<RawMcpServerStatus[]> };
  if (typeof q.mcpServerStatus !== 'function') {
    throw new Error('MCP server status is not available in this Claude Code version.');
  }
  const raw = await q.mcpServerStatus();
  const servers = (Array.isArray(raw) ? raw : []).map(toAgentMcpServer);
  emit(session.wsId, stamp(session.ctx, { type: 'session/mcp', servers }));
  return servers;
}

/** Current MCP server statuses for the `/mcp` popover. Lazily starts the
 *  session (like Remote Control): CC's `/mcp` also runs in-session, and the
 *  status/toggle/reconnect control requests all need a live query. */
export async function sdkMcpStatus(wsId: string): Promise<AgentMcpServer[]> {
  const session = await ensureSession(wsId);
  return emitMcpServers(session);
}

/** Enable/disable one MCP server on the LIVE session (SDK `toggleMcpServer` —
 *  no session restart; the CLI persists the toggle for future sessions). Emits
 *  a quiet transcript notice with the outcome plus a `session/mcp` refresh, and
 *  returns the refreshed list so the popover can render it without a second
 *  round-trip. */
export async function sdkMcpToggle(
  wsId: string,
  serverName: string,
  enabled: boolean,
): Promise<AgentMcpServer[]> {
  const session = await ensureSession(wsId);
  const q = session.q as Query & {
    toggleMcpServer?: (name: string, enabled: boolean) => Promise<void>;
  };
  if (typeof q.toggleMcpServer !== 'function') {
    throw new Error('MCP server toggling is not available in this Claude Code version.');
  }
  try {
    await q.toggleMcpServer(serverName, enabled);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`agent-sdk: toggleMcpServer(${serverName}, ${enabled}) failed for ${wsId}`, err);
    emit(
      session.wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'mcp-error',
        text: `Couldn't ${enabled ? 'enable' : 'disable'} ${serverName} — ${message}`,
      }),
    );
    throw err;
  }
  const servers = await emitMcpServers(session);
  // Announce the outcome in the transcript (Option D: connection history lives
  // in the conversation flow). Enabling reports the resulting connection state
  // ("connected · N tools" / "failed to connect"); disabling is user intent,
  // announced at info prominence rather than as an error.
  const changed = servers.find((s) => s.name === serverName);
  const text = enabled
    ? changed
      ? describeMcpServer(changed)
      : `${serverName} enabled`
    : `${serverName} disabled`;
  if (text) {
    emit(
      session.wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: !enabled ? 'info' : changed && changed.status !== 'connected' ? 'mcp-error' : 'mcp',
        text,
      }),
    );
  }
  return servers;
}

/** Re-enumerate MCP servers from scratch by RESTARTING the CLI process —
 *  the popover's "refresh" action, and the only way to pick up account-level
 *  changes.
 *
 *  ## Why a restart is the mechanism
 *
 *  The set of `claude.ai` connectors (and their `mcpsrv_…` ids) is resolved by
 *  the CLI ONCE, at process start. Nothing in the SDK re-fetches it:
 *  `mcpServerStatus()` re-reads the CLI's existing view, `reconnectMcpServer()`
 *  re-dials one already-known server. So if the account's connectors change
 *  (a connector added/removed/re-connected on claude.ai — which mints a NEW
 *  `mcpsrv_` id), a long-lived CLI keeps serving the stale set indefinitely,
 *  and its auth URLs 404 with "Server not found" against ids that no longer
 *  exist. Observed 2026-08-13: a CLI ~2.5h old still offering a dead Slack id.
 *
 *  Crucially, the DETACHED KEEPER (session-keeper.md) means "restart the app"
 *  does NOT fix this — the app reattaches to the same surviving CLI, so the
 *  stale enumeration outlives every relaunch. Before this, the only real
 *  remedy was `/clear` (destroys the conversation) or killing the process by
 *  hand. Hence an explicit action.
 *
 *  ## Conversation safety
 *
 *  {@link sdkStop} deliberately does NOT touch the persisted `sdkSessionId`
 *  (only {@link sdkClear} does) — so the next `ensureSession` RESUMES the same
 *  conversation in a brand-new process. The transcript survives; only the OS
 *  process is replaced.
 *
 *  Refuses while a turn is in flight rather than killing the agent mid-answer:
 *  the caller surfaces that as an inline popover error.
 *
 *  ## Why NOT `setMcpServers()` (#23 — measured, do not re-litigate)
 *
 *  The SDK's `Query.setMcpServers()` looks like the obvious replacement for
 *  this restart, and its own documentation reads like a drop-in upgrade. It is
 *  not. Measured live 2026-08-24 against the installed CLI (SDK 0.3.241, real
 *  `query()` on an isolated CLAUDE_CONFIG_DIR, toy stdio servers stamping their
 *  pid on boot so a restart is observed at PROCESS level, not inferred from the
 *  return shape):
 *
 *    • reconnect scope is DELTA ONLY — an already-live server named again in
 *      the payload is NOT restarted (same pid, one line in its start log),
 *      though the returned `added` list over-reports and claims otherwise;
 *    • the SESSION SURVIVES — identical `session_id` across add and remove;
 *    • IN-FLIGHT TOOL CALLS ARE UNHARMED — the call returned in ~108ms while an
 *      8s MCP tool call ran, and that call completed normally on the same pid;
 *    • but SETTINGS-FILE SERVERS ARE INVISIBLE TO IT — a server written into
 *      `<configDir>/.claude.json` mid-session was never added, never spawned,
 *      and never appeared in `mcpServerStatus()`. CONTROL: a fresh `query()`
 *      over that same file booted it `connected`, so the config was valid and
 *      the negative is a property of the API, not the fixture.
 *
 *  That last bullet is disqualifying: account-level `claude.ai` connectors and
 *  settings changes — the ONLY reason this function exists — are exactly the
 *  class `setMcpServers` cannot see. Swapping it in would turn the popover's ↻
 *  into a silent no-op for its whole purpose, with no error and no failing
 *  test. Orchestra adds no MCP server of its own to a session (the in-process
 *  `browser` one was removed by #399: agents use `orchestra browser`), so
 *  `setMcpServers` has nothing useful to do here today.
 *  Guarded by src/main/mcp-refresh-mechanism.test.ts. */
export async function sdkMcpRefresh(wsId: string): Promise<AgentMcpServer[]> {
  const live = sessions.get(wsId);
  // `turnGate` is non-null exactly while a turn is in flight (same idiom as
  // the reattach path's `hadOpenTurn`).
  if (live && live.turnGate !== null) {
    throw new Error('The agent is working — interrupt it first, then refresh.');
  }
  // Tear down (graceful: lets the CLI flush its transcript), then make sure
  // the keeper's process is really gone before booting a replacement. Without
  // the killKeeper backstop, ensureSession below could reattach to the very
  // process we are trying to replace and the refresh would be a no-op.
  await sdkStop(wsId);
  await killKeeper(wsId).catch(() => {
    /* already gone — the common case after a graceful stop */
  });
  const session = await ensureSession(wsId);
  // A just-booted CLI reports every server as `pending` for a few seconds while
  // it dials them. Returning that first snapshot would leave the popover
  // showing "connecting…" for all of them FOREVER: the popover has no polling,
  // and the next `session/mcp` broadcast would otherwise only arrive on the
  // next turn's init. So settle here — each emitMcpServers() also broadcasts,
  // so an open popover updates live as servers land rather than jumping at the
  // end. Bounded: a server that never leaves `pending` must not hang the IPC.
  let servers = await emitMcpServers(session);
  const settleBy = Date.now() + MCP_REFRESH_SETTLE_MS;
  while (servers.some((s) => s.status === 'pending') && Date.now() < settleBy) {
    await new Promise((r) => setTimeout(r, MCP_REFRESH_SETTLE_POLL_MS));
    servers = await emitMcpServers(session);
  }
  const stillPending = servers.filter((s) => s.status === 'pending').length;
  slog.info(
    `mcp refresh ${wsId}: re-enumerated ${servers.length} server(s) on a fresh CLI` +
      (stillPending ? ` (${stillPending} still connecting after settle window)` : ''),
  );
  emit(
    session.wsId,
    stamp(session.ctx, {
      type: 'notice',
      kind: 'mcp',
      text: `MCP servers re-enumerated on a fresh session — ${servers.length} server(s)`,
    }),
  );
  return servers;
}

/** Restart a STRUCTURED (SDK) session — issue #111's `orchestra restart <id>`,
 *  structured branch. Relaunches the workspace's `claude` process so a fresh
 *  boot re-reads CLAUDE.md/settings, WITHOUT touching worktree/branch/commits.
 *
 *  Two modes, mirroring the composer surfaces the ticket names:
 *   - default (`fresh` false): CONVERSATION PRESERVED. Reuses the internal
 *     recipe `sdkMcpRefresh` already relies on — `sdkStop` (graceful, lets the
 *     CLI flush its transcript) → `killKeeper` (so `ensureSession` can't
 *     reattach the very process we are replacing) → `ensureSession` (resumes
 *     `ws.sdkSessionId` via query({resume}) — the agent keeps its memory). No
 *     MCP settle / notice: that coupling is `sdkMcpRefresh`'s job, not a
 *     general restart's.
 *   - `fresh` true: CONVERSATION CLEARED. Delegates to `sdkClear`, which stops
 *     the session and blanks `sdkSessionId` to `''` (the explicit cleared
 *     marker); the NEXT send starts a brand-new conversation in the same
 *     worktree. Vierge — the CLI restart's `--fresh`.
 *
 *  Refuses while a turn is in flight (same guard as `sdkMcpRefresh`): tearing a
 *  session down mid-turn would discard the running work.
 *
 *  #124 BOUNDARY: this CALLS `sdkStop`/`ensureSession`/`killKeeper`/`sdkClear`
 *  through their existing behaviour and modifies none of them (issue #124 owns
 *  `sdkStop`/`consume`). It adds no schema and no new lifecycle semantics — only
 *  a named composition of the existing restart recipe. */
export async function sdkRestart(
  wsId: string,
  opts: { fresh: boolean; trigger?: RestartTrigger },
): Promise<void> {
  // #166 — a structured restart REPLACES the coordinator process on the same
  // run, so bump the coordinator generation so the successor's buildSdkEnv
  // presents the new one and the old process's in-flight writes are fenced.
  // Gated (in the helper) on the ws being its own coordinator anchor — a plain
  // member restart no-ops, never fencing the live anchor. Done here, past every
  // early return, so a refused restart (mid-turn guard below) does NOT bump.
  const bumpCoordinatorIfSelf = () => {
    const restartingWs = store.getWorkspace(wsId);
    if (restartingWs) maybeBumpCoordinatorOnReplacement(restartingWs);
  };
  if (opts.fresh) {
    // sdkClear = sdkStop + persist sdkSessionId:'' + broadcast session/clear.
    // The next send spawns a vierge session in the same worktree. A `--fresh`
    // restart drops the conversation, so there is no "conversation préservée"
    // row to render — the /clear reset is the surface, not a restart notice.
    // A fresh restart still replaces the coordinator process → bump first, so
    // the vierge session's buildSdkEnv presents the new generation.
    bumpCoordinatorIfSelf();
    await sdkClear(wsId);
    return;
  }
  const live = sessions.get(wsId);
  // #179 — the mid-turn guard, but a NEVER-STARTED opening turn is not "working".
  // `turnGate !== null` is true both for a genuine in-flight turn AND for a
  // boot-wedged session that armed its opening gate and yielded to a CLI stuck in
  // init (firstMessageSeen === false, no stream message ever). The old guard
  // refused BOTH forever — the field loop (2026-09-21) that killed the wedged
  // session. `decideRestartGuard` splits them: 'refuse' only when the session
  // actually started; 'fresh' when a never-started turn holds the gate (tear it
  // down and start fresh, redelivering the opening prompt per #178); 'resume'
  // otherwise (the ordinary conversation-preserving restart, unchanged).
  const guard = decideRestartGuard({
    hasLiveSession: live !== undefined,
    turnInFlight: live?.turnGate != null,
    firstMessageSeen: live?.firstMessageSeen === true,
    silentForMs: live ? Date.now() - live.lastStreamAt : undefined,
  });
  if (guard === 'refuse') {
    throw new Error('The agent is working — interrupt it first, then restart.');
  }
  // #1214: the person's unread messages follow the restart, sent once.
  const carried = live ? await takeWaiting(live) : [];
  await carrying(wsId, carried, async () => {
    if (guard === 'stalled') {
      // Started turn, stream silent ≥ RESTART_STALL_MS: tear down (conversation
      // kept), then redeliver still-owed prompts against the real transcript so
      // one that did run is not re-sent. Same recipe as the watchdog recycle.
      bumpCoordinatorIfSelf();
      const trigger: RestartTrigger = opts.trigger ?? 'cli';
      if (live) {
        live.restartRequested = trigger;
        live.interruptRequested = false;
      }
      log.info(`agent-sdk: restart of stalled turn for ${wsId} — tearing down and redelivering pending prompts`);
      await recordRestart(wsId, trigger);
      await sdkStop(wsId).catch((e) => log.warn(`agent-sdk: stop failed during stalled restart for ${wsId}`, e));
      await killKeeper(wsId).catch(() => {
        /* already gone */
      });
      const history = await sdkHistory(wsId).catch(() => [] as AgentEvent[]);
      await recoverPendingPrompts(wsId, history).catch((e) =>
        log.warn(`agent-sdk: pending-prompt recovery failed during stalled restart for ${wsId}`, e),
      );
      await giveWaiting(await ensureSession(wsId), carried);
      return;
    }
    if (guard === 'fresh') {
      // A never-started session wedged on its opening turn. CONVERGE (#179 D2):
      // tear it down and route through the EXISTING #174 redelivery seam
      // (recoverPendingPrompts) so the opening prompt is redelivered EXACTLY once —
      // the same recipe recycleSession uses (session-watchdog.ts). seam (a) above
      // has already dropped any phantom id, so the fresh session does not resume a
      // corpse. This replaces the process, so bump the coordinator generation.
      bumpCoordinatorIfSelf();
      // #148 intent marker: the teardown makes the keeper synthesize exit(-1); mark
      // it as an intentional restart so the wedged session's consume-loop catch
      // renders a NEUTRAL row, not the red error box. `live` is non-null here (the
      // 'fresh' verdict requires a live session).
      if (live) live.restartRequested = opts.trigger ?? 'cli';
      log.info(
        `agent-sdk: restart of never-started session ${wsId} — tearing down the wedged ` +
          `opening turn and redelivering fresh (issue #179)`,
      );
      await sdkStop(wsId).catch((e) =>
        log.warn(`agent-sdk: stop failed during never-started restart for ${wsId}`, e),
      );
      await killKeeper(wsId).catch(() => {
        /* already gone — the common case after a graceful stop */
      });
      // Redeliver the opening prompt through the honest, exactly-once seam. With
      // no live session after the stop, `livePromptIds` is empty and the boot
      // wedge consumed no transcript, so the opening prompt is re-sent once (it
      // lazy-starts a FRESH session via sdkSend → ensureSession). A message the
      // transcript records was read and is not re-sent (#1213).
      await recoverPendingPrompts(wsId, await sdkHistory(wsId).catch(() => [])).catch((e) =>
        log.warn(`agent-sdk: opening-prompt recovery failed during restart for ${wsId}`, e),
      );
      if (carried.length > 0) await giveWaiting(await ensureSession(wsId), carried);
      return;
    }
    // Past the mid-turn guard: this restart WILL replace the process → bump now,
    // before the teardown + ensureSession that rebuilds the env.
    bumpCoordinatorIfSelf();
    // #148: mark the intent BEFORE the teardown that makes the keeper synthesize
    // exit(-1). The consume-loop catch reads `restartRequested` to render a
    // neutral row instead of the red error box. Set it on the live session (if
    // any) so the catch sees it; if there is no in-memory session (a detached
    // keeper), there is no consume loop to catch anything and no error row to
    // suppress — the persisted record below still gives the reopened pane its row.
    const trigger: RestartTrigger = opts.trigger ?? 'cli';
    if (live) {
      live.restartRequested = trigger;
      // D-H2: deterministic precedence. The teardown below rides the SDK
      // `interrupt()` (sdkStop), so a racing user interrupt could otherwise leave
      // `interruptRequested` set and make the rendered label depend on timing.
      // Clear it HERE — scoped to the restart path (a genuine standalone interrupt
      // never enters sdkRestart, so it keeps its flag and still renders
      // "Interrupted by user"). The classifier's restart-before-interrupted order
      // is the primary guard; this keeps the session flag itself consistent.
      live.interruptRequested = false;
    }
    // Persist the record NOW (before teardown), scoped to the session being
    // resumed, so a REOPENED pane rebuilds the same neutral row (backfill==live,
    // #57). `sdkHistory` interleaves it by `at`. The live catch will ALSO emit the
    // row into the running pane, but a remount rebuilds the transcript from
    // history, so the two never double (same as #145's live-vs-backfill wake).
    await recordRestart(wsId, trigger);
    await sdkStop(wsId);
    await killKeeper(wsId).catch(() => {
      /* already gone — the common case after a graceful stop */
    });
    // Resumes ws.sdkSessionId (query({resume})) → same transcript, fresh CLI that
    // re-reads CLAUDE.md/settings. A workspace that only ever ran the terminal
    // agent (hasInput, no sdkSessionId) is not routed here — see classifyRestartMode;
    // it goes through sdkWakeRestart, which adopts its terminal transcript first.
    await giveWaiting(await ensureSession(wsId), carried);
  });
}

/** Restart a LEGACY terminal-only workspace (`hasInput`, no `sdkSessionId`) into
 *  the Agent view — issue #228 (wave "Agent view only" #219), `classifyRestartMode`'s
 *  `'wake'` mode. `sdkRestart` alone would resume nothing (no id) and start blank, so
 *  the SDK wake path's adoption runs first: the newest terminal transcript becomes
 *  `ws.sdkSessionId`, then the ordinary structured restart resumes it (default) or
 *  clears it (`fresh`, which never adopts — the conversation is being dropped). No PTY. */
export async function sdkWakeRestart(
  wsId: string,
  opts: { fresh: boolean; trigger?: RestartTrigger },
): Promise<void> {
  if (!opts.fresh) await adoptTerminalTranscript(wsId);
  await sdkRestart(wsId, opts);
}

/** Mark an AUTOMATIC (watchdog) restart before its teardown, so the dying
 *  session renders the neutral "relancée automatiquement" row instead of a red
 *  exit box, and a reopened pane rebuilds it from the persisted record. */
export async function sdkMarkAutoRestart(wsId: string, trigger: RestartTrigger): Promise<void> {
  const live = sessions.get(wsId);
  if (live) {
    live.restartRequested = trigger;
    live.interruptRequested = false;
  }
  await recordRestart(wsId, trigger);
}

/** #322: emit one Plafond mémoire notice row into the workspace's LIVE event stream (src/main/memory-notice.ts). No live session ⇒ nothing to emit into: the persisted entry
 *  (`Workspace.sdkMemNotices`) is what the next backfill shows. */
export function sdkEmitMemNotice(wsId: string, entry: MemNoticeEntry): void {
  const session = sessions.get(wsId);
  if (!session) return;
  emit(wsId, makeMemNotice(session.ctx, entry));
}

/** #322: persist a patch on the workspace record (the memory-notice sink's store seam). */
export function sdkPatchWorkspace(wsId: string, patch: Partial<Workspace>): Promise<void> {
  return persistWorkspacePatch(wsId, patch);
}

/** Max intentional-restart records kept on a workspace (oldest dropped). A pane
 *  restarted many times over a long conversation would otherwise grow the store
 *  record unbounded; the backfill only needs the ones still in the visible
 *  transcript window, and the cap is generous relative to any realistic session. */
const MAX_RESTART_RECORDS = 200;

/** Persist one {@link RestartRecord} onto the workspace, scoped to the session
 *  currently being resumed. Best-effort and additive: a failure to record never
 *  blocks the restart itself (the live row still renders; only the reopened row
 *  is lost). Capped to {@link MAX_RESTART_RECORDS}, oldest dropped. */
async function recordRestart(wsId: string, trigger: RestartTrigger): Promise<void> {
  const ws = store.getWorkspace(wsId);
  // Only conversation-preserving restarts get a record: a `''` (cleared) or
  // absent id has no transcript to anchor the row into.
  const sessionId = ws?.sdkSessionId;
  if (!ws || !sessionId) return;
  const rec: RestartRecord = { at: Date.now(), sessionId, trigger };
  const next = [...(ws.sdkRestarts ?? []), rec];
  const capped = next.length > MAX_RESTART_RECORDS ? next.slice(-MAX_RESTART_RECORDS) : next;
  await persistWorkspacePatch(wsId, { sdkRestarts: capped }).catch((err) => {
    log.warn(`agent-sdk: could not record restart for ${wsId}`, err);
  });
}

/** Reconnect one MCP server (SDK `reconnectMcpServer`) — the popover's retry
 *  action for a `failed` / `needs-auth` server. Emits the outcome notice and a
 *  `session/mcp` refresh; returns the refreshed list. */
export async function sdkMcpReconnect(wsId: string, serverName: string): Promise<AgentMcpServer[]> {
  const session = await ensureSession(wsId);
  const q = session.q as Query & { reconnectMcpServer?: (name: string) => Promise<void> };
  if (typeof q.reconnectMcpServer !== 'function') {
    throw new Error('MCP server reconnect is not available in this Claude Code version.');
  }
  let reconnectError: string | null = null;
  try {
    await q.reconnectMcpServer(serverName);
  } catch (err) {
    // Keep going: the status refresh below is the source of truth either way.
    reconnectError = err instanceof Error ? err.message : String(err);
    log.warn(`agent-sdk: reconnectMcpServer(${serverName}) failed for ${wsId}`, err);
  }
  const servers = await emitMcpServers(session);
  const server = servers.find((s) => s.name === serverName);
  const text = reconnectError
    ? `${serverName} failed to reconnect — ${reconnectError}`
    : server
      ? describeMcpServer(server)
      : null;
  if (text) {
    emit(
      session.wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: !reconnectError && server?.status === 'connected' ? 'mcp' : 'mcp-error',
        text,
      }),
    );
  }
  return servers;
}

/** How long the OAuth flow may take end-to-end (user switches to the browser,
 *  logs in, approves). Claude Code's own flow is similarly patient. */
const MCP_AUTH_TIMEOUT_MS = 180_000;
/** Status-poll cadence while waiting for the fresh token to land. */
const MCP_AUTH_POLL_MS = 2_000;
/** Per-call bound on a single `mcpServerStatus()` control request. Some
 *  providers (observed with claude.ai connectors like Slack/Datadog) leave the
 *  CLI's mcp subsystem wedged on that ONE server mid-handshake — the request
 *  never rejects, it just never comes back. Without this, that single stuck
 *  await silently defeats {@link MCP_AUTH_TIMEOUT_MS}: the deadline is only
 *  ever re-checked *between* completed status calls, so one hung call means
 *  the popover spins forever (and every retry click just piles on another
 *  permanently-pending promise, still spinning). */
const MCP_STATUS_TIMEOUT_MS = 10_000;
/** How long {@link sdkMcpRefresh} waits for a freshly-booted CLI's servers to
 *  finish connecting before returning. Only a bound, not a target: it returns
 *  as soon as nothing is `pending`. */
const MCP_REFRESH_SETTLE_MS = 30_000;
/** Re-poll cadence inside that settle window. Each poll also broadcasts
 *  `session/mcp`, so an open popover ticks from "connecting…" to the real
 *  status as each server lands. */
const MCP_REFRESH_SETTLE_POLL_MS = 1_000;
/** NOT taken: actively nudging `reconnectMcpServer()` every N seconds WHILE
 *  the poll loop runs. A live cross-workspace probe (2026-08-13) showed the
 *  underlying connection for a `claude.ai`-account connector (Slack) can go
 *  fully functional — real tool calls succeeding — while `mcpServerStatus()`
 *  keeps reporting `needs-auth`, which made an active nudge look attractive.
 *  A periodic version shipped (v0.5.226) and was reverted (v0.5.228): the
 *  only signal available to gate it is `mcpAuthenticate()`'s own request
 *  settling, and for exactly this provider class that request resolves
 *  almost immediately (URL handed back) — long before the user finishes the
 *  consent step in the browser. So the nudge would fire every ~15s *during*
 *  the user's browser step, and whether `mcp_reconnect` can rotate/invalidate
 *  an in-flight PKCE exchange for the same server is undocumented
 *  CLI-internal behavior with no way to verify from here. No confirmed
 *  benefit for the case it targeted, and an unruled-out chance of breaking
 *  every such auth deterministically, was not a trade worth taking.
 *
 *  TAKEN instead (v0.5.230): a SINGLE `reconnectMcpServer()` call at the
 *  timeout boundary, after the loop gives up — see its call site below. By
 *  then MCP_AUTH_TIMEOUT_MS has fully elapsed, so the browser step is either
 *  finished or abandoned; there's no live exchange left to interleave with,
 *  which is precisely what made the periodic version unsafe. This recovers
 *  most of the periodic nudge's value (reconciling a connection that's
 *  already live) in the one spot a false negative is most expensive, without
 *  reintroducing the risk.
 *
 *  If a claude.ai connector auth ever starts failing outright despite this:
 *  that failure mode is INDISTINGUISHABLE BY SYMPTOM from the bug this file
 *  originally fixed — both look like "popover row spins, auth never
 *  completes". Don't assume a regression in the status-poll fix above; the
 *  discriminator is timing, not appearance. Stale status resolves on ITS OWN
 *  if you wait, or on a later MANUAL reconnect — the connection was live the
 *  whole time (this is what the boundary call above already tries once). A
 *  genuinely broken exchange never resolves no matter how long you wait or
 *  how many times you reconnect after the fact, because the server-side
 *  authorization itself failed. One question — "does it come good on a later
 *  manual reconnect?" — separates the two in a single step, and saves a
 *  session spent debugging the wrong file. (h/t a sibling agent's review,
 *  2026-08-13, for the original nudge's evidence, this discriminator, and
 *  the boundary-call design that replaced the periodic version.) */

/** Run the OAuth flow for a `needs-auth` MCP server — Claude Code's `/mcp`
 *  authenticate, as the popover's ↻ action:
 *
 *  1. `mcpAuthenticate(serverName)` (internal control request, typed locally
 *     like `enableRemoteControl`) asks the CLI to start the flow. Its response
 *     shape is undocumented, so {@link firstHttpUrl} deep-scans it for the
 *     authorization link; if one surfaces, it opens in the SYSTEM browser
 *     (existing login cookies live there, and some providers refuse webviews).
 *     If none does, the CLI may have opened/completed the flow itself — either
 *     way the poll below is the source of truth.
 *  2. Poll `mcpServerStatus()` until the server leaves `needs-auth` (fresh
 *     token landed → the CLI reconnects it) or the timeout hits. The
 *     renderer's row shows "waiting for authentication…" while this IPC
 *     promise is pending.
 *  2b. If step 2 hits the timeout still needing auth, ONE last-ditch
 *     `reconnectMcpServer()` before giving up — see the comment at its call
 *     site for why this single boundary call is safe where a mid-loop nudge
 *     was not.
 *  3. Broadcast the final `session/mcp` + an outcome notice, and resolve with
 *     the refreshed list.
 *
 *  The authenticate promise itself may resolve fast (URL handed back) or only
 *  after the callback completes — both are handled: it is raced against the
 *  poll loop, and whichever signals completion first wins. */
export async function sdkMcpAuth(wsId: string, serverName: string): Promise<AgentMcpServer[]> {
  const session = await ensureSession(wsId);
  const q = session.q as Query & {
    mcpAuthenticate?: (serverName: string, redirectUri?: string) => Promise<unknown>;
    mcpServerStatus?: () => Promise<RawMcpServerStatus[]>;
  };
  const { mcpAuthenticate, mcpServerStatus, reconnectMcpServer } = q;
  if (typeof mcpAuthenticate !== 'function' || typeof mcpServerStatus !== 'function') {
    throw new Error('MCP authentication is not available in this Claude Code version.');
  }
  // Bound: these are class methods on the concrete Query (they use `this`).
  const bound = {
    mcpAuthenticate: mcpAuthenticate.bind(q),
    mcpServerStatus: mcpServerStatus.bind(q),
    // Optional: older SDKs may lack it. Used ONLY once, at the timeout
    // boundary — see MCP_STATUS_TIMEOUT_MS's neighboring comment for why a
    // mid-loop nudge was rejected but this single call is safe.
    reconnectMcpServer: typeof reconnectMcpServer === 'function' ? reconnectMcpServer.bind(q) : undefined,
  };
  try {
    try {
      return await runMcpAuthFlow(session, bound, serverName);
    } catch (err) {
      // Clicking ↻ seconds after a cold /mcp open races the subprocess boot —
      // control requests throw "ProcessTransport is not ready for writing"
      // until the transport opens. That is the EXPECTED first interaction for
      // a user who opened /mcp to fix auth, so retry once after a beat rather
      // than making them click again.
      const m = err instanceof Error ? err.message : String(err);
      if (!/not ready/i.test(m)) throw err;
      slog.info(`mcp auth ${serverName}: transport not ready, retrying once`);
      await new Promise((r) => setTimeout(r, 3_000));
      return await runMcpAuthFlow(session, bound, serverName);
    }
  } catch (err) {
    // A thrown flow (e.g. a control request racing the session boot —
    // "ProcessTransport is not ready") must STILL write its outcome into the
    // transcript, like every other MCP op; the popover additionally shows the
    // rejection inline.
    const message = err instanceof Error ? err.message : String(err);
    emit(
      session.wsId,
      stamp(session.ctx, {
        type: 'notice',
        kind: 'mcp-error',
        text: `${serverName} authentication failed — ${message}`,
      }),
    );
    throw err;
  }
}

async function runMcpAuthFlow(
  session: Session,
  q: {
    mcpAuthenticate: (serverName: string, redirectUri?: string) => Promise<unknown>;
    mcpServerStatus: () => Promise<RawMcpServerStatus[]>;
    reconnectMcpServer?: (serverName: string) => Promise<void>;
  },
  serverName: string,
): Promise<AgentMcpServer[]> {
  const deadline = Date.now() + MCP_AUTH_TIMEOUT_MS;
  let opened = false;
  let authError: string | null = null;

  // Kick off the flow. Do NOT await to completion before polling — the promise
  // may only resolve after the user finishes in the browser.
  const authPromise = q
    .mcpAuthenticate(serverName)
    .then((res) => {
      const url = firstHttpUrl(res);
      if (url && !opened) {
        opened = true;
        slog.info(`mcp auth ${serverName}: opening authorization URL`);
        void openOnClient({ kind: 'external', url }).then((r) => {
          if (!r.ok) slog.warn(`mcp auth ${serverName}: authorization URL not opened — ${r.error}`);
        });
      }
    })
    .catch((err) => {
      authError = err instanceof Error ? err.message : String(err);
      slog.warn(`mcp auth ${serverName} failed for ${session.wsId}: ${authError}`);
    });
  // Give a fast URL-carrying response a moment to surface before polling.
  await Promise.race([authPromise, new Promise((r) => setTimeout(r, 1_500))]);

  const stillNeedsAuth = (servers: AgentMcpServer[]) => {
    const s = servers.find((x) => x.name === serverName);
    // A server MISSING from the status list is terminal, not pending — it was
    // removed from config (or never existed); polling can't make it appear,
    // so waiting the full timeout would just hold the popover row for 3 min.
    return s !== undefined && (s.status === 'needs-auth' || s.status === 'pending');
  };

  // Bounded status check: on timeout, return null rather than hanging — the
  // caller keeps its last-known list and the outer while's Date.now() check
  // still fires next iteration, so a wedged control request degrades to "stale
  // reading, deadline still enforced" instead of "stuck forever".
  const pollStatus = async (): Promise<AgentMcpServer[] | null> => {
    const STUCK = Symbol('mcp-status-timeout');
    const result = await Promise.race([
      q.mcpServerStatus().catch(() => STUCK),
      new Promise<typeof STUCK>((r) => setTimeout(() => r(STUCK), MCP_STATUS_TIMEOUT_MS)),
    ]);
    if (result === STUCK) {
      slog.warn(`mcp auth ${serverName}: mcpServerStatus() stuck/failed for ${session.wsId}`);
      return null;
    }
    return (Array.isArray(result) ? result : []).map(toAgentMcpServer);
  };

  // A null reading (stuck call) means "no data yet", never "server removed".
  // The poll stops once the session is stopped/replaced (see mcp-auth-poll.ts).
  const isLive = () => sessions.get(session.wsId) === session && !session.stopping;
  const finalReading = await pollMcpAuth({
    first: await pollStatus(),
    poll: pollStatus,
    stillPending: stillNeedsAuth,
    authPromise,
    authFailed: () => authError !== null,
    isLive,
    deadline,
    intervalMs: MCP_AUTH_POLL_MS,
  });
  let servers: AgentMcpServer[] = finalReading ?? [];

  // ONE last-ditch reconnect right at the timeout boundary, before reporting
  // failure — NOT a mid-loop nudge (see the "NOT taken" comment above
  // MCP_STATUS_TIMEOUT_MS for why that was reverted). This is a different,
  // narrower move: by the time we're here, MCP_AUTH_TIMEOUT_MS (3 minutes)
  // has already elapsed, so the user's browser step is either finished or
  // abandoned — there is no live PKCE exchange left for a reconnect to
  // interrupt. If mcpServerStatus() has simply been lagging a connection
  // that's ACTUALLY already live (the exact staleness this file's poll loop
  // was diagnosed with), this is the one call that can still catch it before
  // the user is told "it didn't work" — precisely where a false negative is
  // most expensive. Best-effort and silent on failure: worst case, nothing
  // changes and the existing timeout message still fires below.
  if (authError === null && isLive() && stillNeedsAuth(servers) && q.reconnectMcpServer) {
    await q.reconnectMcpServer(serverName).catch((err) => {
      slog.info(
        `mcp auth ${serverName}: timeout-boundary reconnect failed for ${session.wsId} — ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    const finalRead = await pollStatus();
    if (finalRead !== null) servers = finalRead;
  }

  // Broadcast whatever we ended on (even a timeout leaves fresher state than
  // the popover's seed) and write the outcome into the transcript.
  emit(session.wsId, stamp(session.ctx, { type: 'session/mcp', servers }));
  const server = servers.find((s) => s.name === serverName);
  const connected = server?.status === 'connected';
  const text = connected
    ? describeMcpServer(server)
    : authError
      ? `${serverName} authentication failed — ${authError}`
      : `${serverName} authentication timed out — finish the flow in your browser, then retry`;
  if (text) {
    emit(
      session.wsId,
      stamp(session.ctx, { type: 'notice', kind: connected ? 'mcp' : 'mcp-error', text }),
    );
  }
  return servers;
}

/** Tear down a workspace's session (stop/interrupt + drop). Called on explicit
 *  stop and on workspace removal so a deleted workspace never leaks a query. */
export async function sdkStop(wsId: string, opts?: { hibernate?: boolean }): Promise<void> {
  const session = sessions.get(wsId);
  if (!session) {
    // No in-memory session — but a DETACHED KEEPER may still be running this
    // workspace's CLI (app relaunched while a turn survived the quit). Every
    // explicit-stop path (/clear, rewind, archive, delete, hibernate, branch
    // switch, account migration) funnels through here and must not leave an
    // orphan CLI running a conversation the app just discarded. Best-effort:
    // instant no-op when no keeper exists.
    //
    // AWAITED (audit D1, same family): a fire-and-forget `void killKeeper` let
    // an immediate restart (sdkClear → send, a peer delivery) race the dying
    // keeper — the new hello preempts the old socket, attaches to the SIGTERM'd
    // child, and the wake prompt is lost. Resolving before returning means the
    // caller's own `await sdkStop` sees the process actually gone (mirrors
    // sdkMcpRefresh's `await sdkStop → await killKeeper` ordering).
    await killKeeper(wsId).catch(() => {
      /* no keeper / already gone */
    });
    return;
  }
  session.stopping = true;
  // Session-scoped (a successor is a new object): this stop is the idle-hibernate sweep's, not a crash.
  if (opts?.hibernate) session.hibernating = true;
  clearBootStall(session);
  // Latch BEFORE any await (D3): `session.sawResult` can flip on a late `result`
  // that lands between here and the interrupt, and the decision below must be
  // "had this CLI produced a result by the time the user asked to stop?" — a
  // result racing in after the stop request does not retroactively make the
  // graceful close reach the keeper in time.
  const sawResult = session.sawResult;
  // #1214: what the CLI holds unread must not run while it unwinds (the interrupt would start a turn for it).
  await Promise.all(session.waiting.filter((w) => w.handed).reverse().map((w) => takeBackFromCli(session, w.uuid, 2_000)));
  // Anything still queued when the session is torn down will never run, so any
  // sender holding a delivery receipt for it is told now (issue #57 fault b).
  // Done here as well as in consume()'s finally because an explicit stop can
  // beat the consume loop's unwind, and a watcher that is never settled would
  // hang the sender rather than fail it.
  settleQueuedAsDropped(session);
  // Wake any waiters so the generator returns, then interrupt to unwind the SDK.
  session.pump?.();
  session.turnGate?.();
  let interruptHung = false;
  try {
    // Bounded: interrupt() is a control request a hung CLI never answers
    // (measured: pending >40s vs a silent CLI), which parked every teardown.
    await withTimeout(session.q.interrupt(), STOP_INTERRUPT_TIMEOUT_MS, 'interrupt');
  } catch (err) {
    // interrupt on an already-ended query throws; ignore. A timeout is the hung CLI.
    interruptHung = err instanceof Error && /interrupt timed out/.test(err.message);
  }
  // D2 (symmetric to consume()'s finally): delete ONLY while WE still own the
  // slot. `interrupt()` above is awaited, and a peer delivery / user send can
  // register a SUCCESSOR B under this wsId in that window (ensureSession sets it
  // at the end of its own start). An unconditional delete here would evict B —
  // the verbatim D2 symptom (B live but sdkHasSession false, deliveries →
  // 'none'). killKeeper below is still driven by THIS session's state.
  if (sessions.get(wsId) === session) sessions.delete(wsId);
  dropParkedAsks(session);
  if (interruptHung || !sawResult) {
    // Kill outright — the graceful close cannot terminate this CLI:
    //  • interruptHung: it ignores stdin, so stdinEnd never escalates in time.
    //  • !sawResult (audit D3): a CLI that has NEVER emitted a `result` cannot
    //    be stopped gracefully. The SDK ends stdin only after
    //    `waitForFirstResult()` resolves and `interrupt()` is unserviced before
    //    init completes, so the graceful attempt above reached the keeper with
    //    nothing (no `stdinEnd`, no `kill`) and the CLI would live on inside a
    //    since-removed worktree until its own ~600 s deadline (26/26 of the
    //    exit-1 cluster). Fall through to killKeeper — the same terminate path
    //    sdkMcpRefresh uses — so delete/archive/hibernate/migrate/branch-switch
    //    never orphan a CLI. killKeeper AWAITS the process's death (bounded,
    //    then SIGKILL), so the caller (deleteWorkspace &c.) can safely rm the
    //    worktree after this returns.
    if (interruptHung) {
      log.warn(`agent-sdk: interrupt unanswered for ${wsId} — killing the keeper/CLI`);
    }
    await (killKeeperOverride ?? killKeeper)(wsId).catch(() => {
      /* already gone */
    });
  }
  // NOTE: for a session that HAS produced a result and answered interrupt, no
  // killKeeper — the SDK's graceful close ends stdin (mid-turn: once the turn has unwound), which the bridge forwards
  // as a stdinEnd frame; the keeper then EOF→SIGTERM→SIGKILL escalates on its
  // own clock. That preserves the CLI's clean shutdown (transcript flush) where
  // an immediate SIGTERM would race it.
}

/** Clear the conversation (composer `/clear` — parity with Claude Code): tear
 *  down any live session WITHOUT letting its tail events dirty the view, drop
 *  the persisted resume id, and broadcast `session/clear` so every attached
 *  client resets its folded transcript. The next send starts a brand-new
 *  conversation in the same worktree.
 *
 *  The resume id is set to `''` (not `undefined`): `''` is the explicit
 *  "cleared" marker that also disables sdkHistory's newest-.jsonl fallback —
 *  otherwise a remount after /clear would backfill the just-cleared
 *  conversation right back. Both values are falsy where it matters
 *  (ensureSession's `resume` gate), and the next live session overwrites it
 *  with the fresh id. */
export async function sdkClear(wsId: string): Promise<void> {
  // #226: a paused sandbox ws keeps its session id — this is the chokepoint of UI /clear and `restart --fresh`.
  const paused = sandboxPausedMessage(store.getWorkspace(wsId));
  if (paused) throw new Error(paused);
  const session = sessions.get(wsId);
  noteTurnResumed(wsId); // #1136: the conversation is dropped, its stop with it
  // #327: a member WITH a kernel scope also loses what the old conversation left in it (the old keeper, its detached jobs, the unit).
  const scoped = memberHasScope(wsId);
  const keeperBefore = readTrackedKeeperPid(wsId);
  if (session) {
    session.cleared = true;
    await sdkStop(wsId);
    // Since SDK 0.3.355 a stop mid-turn ends stdin only once the turn has unwound (~1.5 s measured): a send in that window
    // attached to the old CLI and kept the cleared conversation.
    if (!scoped) await killKeeperIf(wsId, keeperBefore, 'clear');
  }
  const announce = async (): Promise<void> => {
    await persistWorkspacePatch(wsId, { sdkSessionId: '' });
    emit(wsId, {
      type: 'session/clear',
      seq: cursorFor(wsId).seq++,
      at: Date.now(),
    });
  };
  if (!scoped) return announce();
  // The announce runs FIRST inside the keeper lock (no wake can launch a keeper meanwhile, and `session/clear` can never erase a successor's lines), then the old keeper and the scope go.
  await clearScopedMember(wsId, keeperBefore, announce);
}

/** `rewindFiles` is a CLI control request: a wedged CLI never answers, and an
 *  unbounded await parked the rewind for minutes, then truncated the
 *  conversation whenever the CLI died (2026-09-23 bloc2). Files stay best-effort. */
const REWIND_FILES_TIMEOUT_MS = 10_000;
const REWIND_PREVIEW_TIMEOUT_MS = 5_000;
/** {@link sdkStop}'s bound on the SDK `interrupt()` control request. */
const STOP_INTERRUPT_TIMEOUT_MS = 5_000;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${what} timed out after ${ms / 1000}s — the agent did not respond`)),
      ms,
    );
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** Rewind the conversation to a previous user message — Claude Code's
 *  double-Esc restore, as an explicit per-message action (parity feature).
 *
 *  `rewindId` is the {@link AgentUserMessageEvent.rewindId} of the message being
 *  UNDONE: it and everything after it leave the conversation, and the files that
 *  turn touched are restored. `prevRewindId` (the user message BEFORE it) is only
 *  a fallback for an unreadable transcript.
 *
 *  ## Two targets
 *
 *    • `rewindFiles(rewindId)` — restores files to their state AT that message.
 *    • `resumeSessionAt(cut)` — keeps the chain up to and INCLUDING `cut`, so the
 *      cut is the entry the undone prompt was appended to (its `parentUuid`, read
 *      off the transcript): the previous turn's LAST entry, reply included.
 *      Cutting at the previous user PROMPT dropped that prompt's reply — the model
 *      then saw the old prompt merged with the new one (rig: `pnpm run test:rewind`;
 *      docs/spikes/rewind-sdk-findings.md). A null parent = the first turn: the
 *      next send starts a fresh session (`sdkSessionId: ''`, the cleared marker).
 *
 *  ## Ordering
 *
 *  `rewindFiles` runs on the LIVE query object BEFORE teardown — checkpoints are
 *  session-scoped, so a stopped (or forked) session can no longer restore them.
 *  Files first, then stop, then park the conversation cut for the next start.
 *
 *  The file restore is best-effort and NEVER blocks the conversation rewind: a
 *  session that predates `enableFileCheckpointing` has no snapshots and the SDK
 *  reports `canRewind:false` (or throws "No file checkpoint found for this
 *  message"). That is surfaced as `filesError` on the event so the UI can say
 *  "conversation rewound, files untouched" instead of implying a full restore. */
export async function sdkRewind(
  wsId: string,
  rewindId: string,
  prevRewindId?: string,
): Promise<AgentSessionRewindEvent> {
  // 1. Files FIRST, on a live query (`rewindFiles` is a control request). The
  //    checkpoints are on disk and survive a stop, so a hibernated session is
  //    woken for it rather than skipping the restore (rig arm `rewind-cold`).
  const session = await wakeForRewind(wsId);
  let files: RewindFilesResult | undefined;
  let filesError: string | undefined;
  if (session && !session.stopping) {
    try {
      files = await withTimeout(session.q.rewindFiles(rewindId), REWIND_FILES_TIMEOUT_MS, 'rewindFiles');
      if (!files.canRewind) {
        filesError = files.error || 'No file checkpoint exists for this message.';
      }
    } catch (err) {
      // Thrown for an unknown/uncheckpointed message ("No file checkpoint found
      // for this message.") — expected for pre-feature sessions, so it is a
      // reported caveat, not a failure of the rewind.
      filesError = err instanceof Error ? err.message : String(err);
    }
  } else {
    filesError = 'The agent session could not be started, so file changes were left as they are.';
  }
  if (filesError) {
    log.info(`agent-sdk: rewind ${wsId}: files not restored — ${filesError}`);
  }

  // 2. Tear the session down. `cleared` suppresses its tail events so the dying
  //    subprocess can't append rows to a transcript we are about to truncate.
  if (session) {
    session.cleared = true;
    const keeperBefore = readTrackedKeeperPid(wsId);
    await sdkStop(wsId);
    // A graceful stop leaves the CLI exiting on the keeper's own clock; the next send then
    // attached to that dying CLI (no cut applied) and its prompt died with it. Wait it out.
    await killKeeperIf(wsId, keeperBefore, 'rewind');
  }

  // 3. Park the conversation cut for the next lazy start (ws.sdkRewindCut),
  //    read AFTER the stop so the target's line is on disk. No parent ⇒ the
  //    whole conversation goes: the next send opens a brand-new session.
  //    'keep' = the turn never reached the CLI: nothing on disk to drop.
  const cut = await rewindCut(wsId, rewindId, prevRewindId);
  await persistWorkspacePatch(
    wsId,
    cut === 'keep' ? { sdkRewindCut: undefined } : cut ? { sdkRewindCut: cut } : { sdkRewindCut: undefined, sdkSessionId: '' },
  ).catch(() => {});

  const event: AgentSessionRewindEvent = {
    type: 'session/rewind',
    seq: cursorFor(wsId).seq++,
    at: Date.now(),
    rewindId,
    ...(files?.filesChanged ? { filesChanged: files.filesChanged } : {}),
    ...(typeof files?.insertions === 'number' ? { insertions: files.insertions } : {}),
    ...(typeof files?.deletions === 'number' ? { deletions: files.deletions } : {}),
    ...(files?.skippedLinks ? { skippedLinks: files.skippedLinks } : {}),
    ...(filesError ? { filesError } : {}),
  };
  emit(wsId, event);
  // The turn the rewind killed leaves the dot stuck `running`; settle it the
  // same way the consume loop's exit floor does.
  reconcileExited(wsId);
  return event;
}

/** The live session, started (resumed) if it was asleep — null when it cannot be
 *  (paused fleet, no conversation yet, start failure): the restore is then skipped. */
async function wakeForRewind(wsId: string): Promise<Session | null> {
  const live = sessions.get(wsId);
  if (live && !live.stopping) return live;
  if (!store.getWorkspace(wsId)?.sdkSessionId) return null;
  try {
    return await ensureSession(wsId);
  } catch (err) {
    log.info(`agent-sdk: rewind ${wsId}: session not woken — ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Where {@link sdkRewind} resumes: the undone prompt's `parentUuid` on disk;
 *  null = first turn (fresh session); 'keep' = the prompt is not on disk. An
 *  unreadable transcript falls back to the pre-fix cut (the previous prompt),
 *  which still drops the undone turns but also that prompt's reply. */
async function rewindCut(wsId: string, rewindId: string, prevRewindId?: string): Promise<string | null | 'keep'> {
  const ws = store.getWorkspace(wsId);
  try {
    if (!ws?.sdkSessionId) throw new Error('no session id');
    const text = await fs.promises.readFile(path.join(transcriptDir(ws), `${ws.sdkSessionId}.jsonl`), 'utf8');
    const r = rewindCutFromTranscript(text, rewindId);
    if (!r.found) {
      log.warn(`agent-sdk: rewind ${wsId}: ${rewindId} is not in the transcript — conversation left whole`);
      return 'keep';
    }
    return r.cut;
  } catch (err) {
    log.warn(`agent-sdk: rewind ${wsId}: transcript unreadable (${err instanceof Error ? err.message : String(err)}) — cutting at the previous prompt`);
    return prevRewindId ?? null;
  }
}

/** **Resume from here** (#18) — fork this workspace's conversation at a chosen
 *  point into a **NEW workspace**, leaving THIS one intact and still running.
 *
 *  This is the NON-DESTRUCTIVE sibling of {@link sdkRewind}. Nothing here stops,
 *  truncates or mutates the source session: the fork is a COPY on disk and the
 *  original transcript is untouched. That is the whole premise of the feature.
 *
 *  `upToMessageId` is the id computed by `forkTargetId()` in
 *  `src/shared/fork-session.ts` — the PREDECESSOR of the message the user
 *  resumed from, because the SDK's cut is INCLUSIVE. Measured 2026-08-25
 *  against the real binary (rig + controls in
 *  `docs/spikes/fork-session-findings.md`): forking at a message copies the
 *  transcript up to and INCLUDING it, so passing the resumed-from message's own
 *  id would copy that user turn WITHOUT its reply and the fork would answer the
 *  dangling turn as its first act.
 *
 *  ## Why a new workspace can resume a fork written into the SOURCE's dir
 *
 *  `forkSession` writes the fork's `.jsonl` into the SOURCE session's project
 *  directory (source-read of `sdk.mjs`, and confirmed on disk), and the copied
 *  entries keep the SOURCE `cwd`. The new workspace has a DIFFERENT worktree,
 *  hence a different project dir — which looks fatal. It is not: `--resume
 *  <uuid>` resolves by searching all project directories, not by cwd. Measured
 *  both ways on 2026-08-25 — resuming the fork from a different cwd through
 *  Orchestra's own option set succeeded, while a bogus session id from the same
 *  cwd failed with `error_during_execution` (so the probe could fail), and the
 *  SOURCE session resumed from that same foreign cwd recalled its full history
 *  (so the probe could see more than it reported).
 *
 *  ## Declared v1 gaps (see the PR body and docs — never silent)
 *
 *  • **No file-checkpoint/undo history in the fork.** Inherent to `forkSession`
 *    ("Forked sessions start without undo history"), and directly observed: a
 *    fresh never-resumed fork carries ZERO `file-history-snapshot` lines while
 *    the source carries several. Immaterial here — the new workspace has its own
 *    git worktree as the safety net.
 *  • **Conversation/file skew.** The forked conversation truncates at the fork
 *    point while the new worktree's FILES are cut from the original branch's
 *    CURRENT tip. That skew is inherent (checkpoints are exactly what forking
 *    discards); v1 makes NO attempt to reconstruct historical file state.
 *  • **Uuids are REMAPPED, but affordances still work.** `forkSession` gives
 *    every copied entry a fresh uuid, so no SOURCE uuid survives verbatim —
 *    which is immaterial, because `agent-transcript.ts` mints `rewindId` from
 *    whatever uuid a user line carries, remapped or not (measured: 3/3 of a
 *    fork's user lines carry one). An earlier version of this comment claimed
 *    the fork has no `rewindId`s and therefore no affordances; that was the
 *    right observation with the wrong consequence attached — the affordances
 *    were missing because the transcript was UNREACHABLE (see the relocation
 *    below), not because of the remap.
 *
 *  Returns the new workspace, whose `sdkSessionId` is pre-seeded with the fork
 *  so opening its structured view resumes the branched conversation. */
export async function sdkFork(
  wsId: string,
  upToMessageId: string,
  title?: string,
): Promise<Workspace> {
  const ws = store.getWorkspace(wsId);
  if (!ws) throw new Error(`sdkFork: unknown workspace ${wsId}`);
  if (!ws.sdkSessionId) {
    // '' is sdkClear's explicit cleared marker and undefined means "never ran a
    // structured session" — neither has a transcript to fork. Fail loudly here
    // rather than letting `forkSession(undefined)` throw an opaque UUID error.
    throw new Error('This workspace has no structured conversation to fork yet.');
  }
  if (!ws.repoPath) {
    // A scratch session has no repo, so there is no worktree to cut a fork's
    // branch from. Explicit, because `createWorkspace` would reject it anyway
    // with a message about git rather than about forking.
    throw new Error('Resume from here needs a repo-backed workspace (scratch sessions have no branch).');
  }

  // Q1c: the fork's worktree is cut from the ORIGINAL workspace's current
  // branch tip, not from the repo's default branch — the user is branching off
  // THIS line of work. NOTE this is the last COMMIT on that branch:
  // `createWorktree` does `git branch <new> <base>`, so uncommitted and
  // untracked work in the source worktree is NOT carried (measured — the UI
  // copy says so explicitly).
  //
  // Created BEFORE the fork on purpose: `createWorkspace` is the step that can
  // fail (a missing base branch exits 128), and forking first would leave an
  // ORPHANED fork transcript behind in the source's project dir with nothing
  // pointing at it.
  const forked = await createWorkspace({
    repoPath: ws.repoPath,
    baseBranch: ws.branch,
    branch: forkBranchName(title),
    ...(ws.parentId ? { parentId: ws.parentId } : {}),
    ...(ws.model ? { model: ws.model } : {}),
    accountFrom: ws.id, // #480: the fork inherits its source's pin (resolveChildAccount)
  });

  const { forkSession } = await loadSdk();
  const fork = forkSessionOverride ?? forkSession;
  // Pinned to the SOURCE workspace's account: the fork is written next to the
  // source transcript, under that account's config dir. Without the pin the SDK
  // resolves ~/.claude, which on a multi-account home holds nothing.
  const { sessionId: forkedSessionId } = await withAccountConfigDir(ws, () =>
    fork(ws.sdkSessionId as string, {
      upToMessageId,
      ...(title ? { title } : {}),
    }),
  );

  // RELOCATE the fork transcript into the FORK workspace's own project dir.
  //
  // This is load-bearing, not tidiness — without it the feature silently fails
  // its own success criterion. `forkSession` always writes next to the SOURCE
  // transcript (the SDK's `dir` option only LOCATES the source; the write goes
  // to the source's `projectDir` — source-read of `sdk.mjs`, and measured). Two
  // separate defects follow from leaving it there:
  //
  //  1. The fork opens BLANK, permanently and silently. `sdkHistory` does not
  //     use `--resume`; it reads `transcriptDir(ws)/<sdkSessionId>.jsonl`, keyed
  //     on `ws.worktreePath`. A different worktree is a different mangled
  //     project dir, so BOTH its lookups miss (`existsSync` false; the
  //     `listSessions` fallback returns 0) and `sdkHistory` returns `[]` — which
  //     the renderer treats as "nothing to backfill" with no error, because the
  //     failure notice only fires on a THROW.
  //  2. The fork would be the NEWEST session in the SOURCE's project dir, so
  //     a `claude --continue` run in the SOURCE worktree and
  //     `newestResumeTokenCount` would resume the FORK's branch — breaking the
  //     "original stays intact" premise.
  //
  // Moving it fixes both at once. Measured: after the move the primary lookup
  // hits, `listSessions({dir: forkWorktree})` goes 0 -> 1, the source's dir no
  // longer contains it, and the fork is STILL resumable from the fork worktree
  // (recalled its codeword correctly).
  //
  // ORDERING TRAP: the destination is computed from a workspace record that
  // ALREADY carries the inherited `accountId`. `transcriptDir` resolves the
  // account config dir from `ws.accountId` and falls back to `~/.claude` when
  // it is absent — and `createWorkspace` pins from the REPO, which may leave it
  // unset. Computing the destination off the raw `forked` record would move the
  // transcript into the DEFAULT account's tree, where the fork workspace (once
  // pinned to the source's account) still cannot see it. So build the pinned
  // record first and derive the path from THAT.
  const forkedPinned: Workspace = { ...forked, ...(ws.accountId ? { accountId: ws.accountId } : {}) };
  const from = path.join(transcriptDir(ws), `${forkedSessionId}.jsonl`);
  const to = path.join(transcriptDir(forkedPinned), `${forkedSessionId}.jsonl`);
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  await fs.promises.rename(from, to);

  // Seed the resume id AND inherit the SOURCE workspace's account.
  //
  // The account pin is load-bearing, not cosmetic: `forkSession` wrote the fork
  // next to the SOURCE transcript, i.e. under the SOURCE workspace's account
  // config dir. `createWorkspace` pins from the REPO's `accountId`, which can be
  // a different account (or absent entirely — measured in the e2e rig, where the
  // fork came out with no `accountId` at all and its badge read "default"). A
  // fork pinned to the wrong account resolves a different `~/.claude*` home and
  // CANNOT SEE the session it was just given, so it would silently open blank.
  await persistWorkspacePatch(forked.id, {
    sdkSessionId: forkedSessionId,
    ...(ws.accountId ? { accountId: ws.accountId } : {}),
  });
  log.info(
    `agent-sdk: forked ${wsId} session ${ws.sdkSessionId} at ${upToMessageId} -> ` +
      `workspace ${forked.id} (session ${forkedSessionId}, branch ${forked.branch} off ${ws.branch})`,
  );
  // Return the record as PERSISTED, not the pre-patch one from createWorkspace:
  // `forkedPinned` already carries the inherited accountId, and the caller uses
  // this to select the new workspace. Returning the un-pinned record made the
  // fork's account badge read "<NONE>" in the e2e drive even though the store
  // was correct — a returned value that disagrees with persisted state.
  return { ...forkedPinned, sdkSessionId: forkedSessionId };
}

/** Preview a rewind WITHOUT changing anything — the SDK's `dryRun`, so the
 *  confirmation can state exactly which files would be restored (and whether
 *  any can be) before the user commits. Never throws: an un-checkpointed
 *  session reports `canRewind:false` with the reason. */
export async function sdkRewindPreview(
  wsId: string,
  rewindId: string,
): Promise<RewindFilesResult> {
  const session = await wakeForRewind(wsId);
  if (!session || session.stopping) {
    return {
      canRewind: false,
      error: 'The agent session could not be started, so file changes cannot be restored.',
    };
  }
  try {
    return await withTimeout(
      session.q.rewindFiles(rewindId, { dryRun: true }),
      REWIND_PREVIEW_TIMEOUT_MS,
      'rewindFiles preview',
    );
  } catch (err) {
    return { canRewind: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Whether a workspace currently has a live SDK session. */
export function sdkHasSession(wsId: string): boolean {
  const s = sessions.get(wsId);
  return !!s && !s.stopping;
}

/** True while the workspace's live session still owns a RUNNING background task. */
export function sdkHasBackgroundTask(wsId: string): boolean {
  const s = sessions.get(wsId);
  return !!s && hasRunningBackgroundTask(s.bgTasks);
}

/** Tear down the SDK sessions for a set of workspaces (best-effort, fire &
 *  forget). Called from the workspace delete/archive paths so a removed
 *  workspace never leaks its `query()` subprocess. Exposed as a plain function
 *  rather than importing agent-sdk into workspaces.ts to keep the delete path
 *  from having to know about the SDK when no session was ever started. */
export function sdkStopMany(wsIds: readonly string[]): void {
  for (const wsId of wsIds) {
    if (sessions.has(wsId)) void sdkStop(wsId);
    // The workspace is being deleted/archived — no transcript can reference its
    // message ids any more, so its seq cursor can go. (Hibernation goes through
    // sdkStopIfLive, NOT here: a hibernated workspace comes back and MUST keep
    // its cursor, or the wake re-mints ids its transcript already holds.)
    seqCursors.delete(wsId);
  }
}

// Register the delivery seam so the lifecycle dispatchers in workspaces.ts /
// prompt-queue.ts can route a peer message, a usage-limit-parked prompt, or an
// account migration to a LIVE structured session — instead of blindly starting a
// second session (a stray agent that never receives the message). The
// seam breaks the import cycle (workspaces.ts can't import agent-sdk.ts back).
// `send` maps to sdkSend (enqueues a live turn); the echo it emits also renders
// the delivered text in the structured transcript, exactly like a typed turn.
// `start` maps to sdkWake — the structured-FIRST spawn/wake entry: it lazy-starts
// a session (resuming prior context) when none is live, so `orchestra spawn` and
// wake-on-message run the agent in the structured view instead of a raw PTY.
registerSdkDelivery({
  hasSession: sdkHasSession,
  hasBackgroundTask: sdkHasBackgroundTask,
  send: async (wsId, text, peerOrigin, origin) => {
    await sdkSend(wsId, text, undefined, peerOrigin, undefined, false, false, origin ?? 'auto');
  },
  sendAwaitingStart: (wsId, text, peerOrigin, timeoutMs, origin) =>
    sdkSendAwaitingStart(wsId, text, peerOrigin, timeoutMs, origin ?? 'auto'),
  start: (wsId, text, opts) => sdkWake(wsId, text, opts),
  awaitFirstTurn: sdkAwaitFirstTurn,
  firstTurnFailed: (wsId) => sessions.get(wsId)?.briefOutcome === 'failed',
  stop: sdkStop,
});

// #789: the retry ladder re-sends a failed turn's input through the ordinary automatic send (a Pause refuses it like any wake).
configureTurnErrorRetry({ resend: (wsId, text) => sdkSend(wsId, text) });
