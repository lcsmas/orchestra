// The bus verbs of the `orchestra` CLI: send / check / ack / ask / gate (#115).
//
// WHY THESE DO NOT GO THROUGH THE SOCKET, unlike every other verb in
// src/cli/index.ts. Decision #108 Q2: a message must land while the app is
// DOWN or restarting. Every other verb asks the running app to do something to
// a workspace, so "Orchestra is not running" is a legitimate refusal. A bus
// message is different — the bus IS the source of truth
// (docs/adr/0002-fleet-bus-sqlite-source-of-truth.md), and an agent whose peer
// happens to be mid-restart must not lose what it said. So these verbs open
// `$ORCHESTRA_HOME/bus.sqlite` themselves and write it directly, concurrently
// with the app's own connection. WAL + the mandatory busy_timeout in
// bus.ts `open()` is what makes that safe (spike #109 arm 1: 1000/1000 with it,
// 7-27% silent loss without).
//
// RUNTIME. The packaged CLI runs INSIDE the Electron binary
// (`Orchestra.AppImage cli …`, ELECTRON_RUN_AS_NODE, ABI 150), so it shares
// main's native better-sqlite3 build. A `node dist-electron/cli.js send …` on
// system node (ABI 127) therefore CANNOT construct a database — and must say so
// in a sentence a human can act on, not a NODE_MODULE_VERSION stack trace. That
// is `describeBusOpenFailure()` below, and it is the reason every verb here
// opens through one helper.
//
// EXIT DISCIPLINE. Nothing here calls `process.exit()`. Under Electron a bare
// exit after an await does not terminate in that tick (issue #59), so refusals
// go through index.ts's `fail()` (throws CliFailure). These functions therefore
// take a `fail` callback rather than exiting themselves — which also makes them
// unit-testable without spawning a process.

import type {
  BusDb,
  BusBatch,
  BusMessageKind,
  BusMessage,
  BusDecisionGate,
  MintedCapability,
} from '../main/bus.ts';
import type { BusMutationKind, ReceiptOutcome } from '../main/bus-receipts.ts';
import type { RunHoldOutcome } from '../main/bus-runs.ts';
import type { RunPauseInfo, RunPauseOutcome } from '../main/bus-pause.ts';
import { actorText, SOFT_PAUSE_DEADLINE_MS, type PauseMode, type ResumeEntry, type ResumeOutcome } from '../shared/pause-lifecycle.ts';
import { summarizeReply } from '../shared/reply-segments.ts';
import { renderPauseRosterLine, type PauseStatusView } from '../shared/soft-pause.ts';
import type { ConfirmPauseOutcome } from '../main/soft-pause.ts';
import type { ConfirmResumeResult, ReleaseResult } from '../main/pause-resume.ts';
import { renderResumeStatus, type ResumeStatusView } from '../shared/pause-resume-view.ts';

/** The eight kinds `bus.send()` accepts. Duplicated as a VALUE here because
 *  bus.ts exports the list only as a type; keep in sync with MESSAGE_KINDS. */
export const BUS_KINDS: readonly string[] = [
  'status',
  'dispatch',
  'worker_done',
  'escalation',
  'handoff',
  'decision_gate',
  'question',
  'heartbeat',
];

/** #433 — the refusal when nothing names a run: there is NO fallback run id (the old `default` sentinel never had a row). */
export const NO_RUN_MESSAGE =
  'orchestra: no run to act on — $ORCHESTRA_RUN_ID is unset (it is set automatically inside an Orchestra ' +
  'agent) and no --run <id> was given';

/** The run a verb acts on: --run > $ORCHESTRA_RUN_ID, else null (the caller fails with NO_RUN_MESSAGE). */
export function resolveRunId(flag: string | undefined, env: { ORCHESTRA_RUN_ID?: string }): string | null {
  return flag?.trim() || env.ORCHESTRA_RUN_ID?.trim() || null;
}

/**
 * #155 — the refusal a `send` prints when its `run_id` names a run with NO row
 * in `runs`.
 *
 * THE BUG (canary-4 close-out, ledger #152 F-C4-2b): a send with a typo'd/stale
 * `$ORCHESTRA_RUN_ID` (there, a member's OWN ws id instead of its wave anchor)
 * landed a row under a run that never existed in `runs`. That mail is ORPHANED:
 * `readWakeSwitch(<unknown run>)` safe-defaults OFF so the recipient is never
 * woken, and the row is invisible to every run-scoped `check` — only a reader who
 * already knows the phantom id can retrieve it. Refusing here (same family as
 * #142's stale-marker pre-send gate and #144's refuse-ambiguous-recipient) keeps
 * a mistyped env from writing mail no wake path can reach.
 *
 * There is no `default` run any more (#433): every run id the verbs act on is a real one.
 * This message is for a run id that has no row — the F-C4-2b shape (a typo'd/stale env).
 *
 * The message NAMES the remedy (issue #155): restart so the anchor is re-derived,
 * or correct/unset the env. Keyed here (not inlined at the call site) so the gate
 * and its test read the same string.
 */
export function unknownRunRefusalMessage(runId: string): string {
  return (
    `refused: run ${JSON.stringify(runId)} has no row in the bus 'runs' table, so a message ` +
    `sent to it would be ORPHANED — never woken (the wake switch safe-defaults OFF for an ` +
    `unknown run) and invisible to every run-scoped 'check'.\n` +
    `  This usually means $ORCHESTRA_RUN_ID is stale or typo'd (it should be your wave ANCHOR ` +
    `= your nearest orchestrator's run, not your own workspace id).\n` +
    `  fix: run 'orchestra agent restart' to re-derive this workspace's run anchor, or correct/unset ` +
    `$ORCHESTRA_RUN_ID (or pass --run <anchor-run-id>) before sending.`
  );
}

/**
 * #496 — the refusal a `check` prints when `--run` names a run with NO row in `runs`. Reading a non-run used to succeed with an EMPTY batch
 * (count 0), indistinguishable from "nothing pending": a fresh context that polled a run NAME copied from its handoff summary never saw
 * the verdict sitting in the real run. `ownRunId` = the run a plain `check` reads (the remedy), when known.
 */
export function unknownRunReadRefusalMessage(runId: string, ownRunId?: string | null): string {
  return (
    `orchestra bus check: refused — run ${JSON.stringify(runId)} has no row in the bus 'runs' table (a run NAME or a stale id, not a run id), ` +
    `so reading it would report "nothing pending" while mail waits in the real run.\n` +
    (ownRunId && ownRunId !== runId
      ? `  fix: your run id is ${ownRunId} — run 'orchestra bus check' (it reads that run) or 'orchestra bus check --run ${ownRunId}'.`
      : `  fix: run 'orchestra bus check' with no --run (it reads your own run), or pass a run id printed by 'orchestra bus status'.`)
  );
}

/**
 * #437 — the refusal when a send / ask / gate names a run that is CLOSED (its coordinator was archived or deleted).
 * Names the run, says nothing was written (refused, not parked), and what the sender can do. Keyed here so the verbs
 * and their tests read one string.
 */
export function closedRunRefusalMessage(verb: string, runId: string, closedAt: number): string {
  return (
    `orchestra ${verb}: refused — run ${JSON.stringify(runId)} is CLOSED (since ${new Date(closedAt).toISOString()}): its coordinator was archived or deleted, ` +
    `so nobody reads it any more. Nothing was written.\n` +
    `  A run reopens only when its coordinator is unarchived. If you are a member of that run you have no live coordinator: ` +
    `say it in your own reply (the human reads your pane); to reach a live agent, address the run it belongs to.`
  );
}

export interface BusIdentity {
  runId: string;
  handle: string;
}

type BusEnv = { ORCHESTRA_RUN_ID?: string; ORCHESTRA_WS_ID?: string; ORCHESTRA_WS_ID_IDENTITY?: string };

/** Who the caller is: --as > $ORCHESTRA_WS_ID > $ORCHESTRA_WS_ID_IDENTITY, else ''. No default — an anonymous
 *  sender would make `check` unable to say whose lot it is, and a reader identified as `''` would collide with
 *  every other unidentified one on the `(run_id, reader)` unique index. */
export function resolveBusHandle(flagAs: string | undefined, env: BusEnv): string {
  return flagAs?.trim() || env.ORCHESTRA_WS_ID?.trim() || env.ORCHESTRA_WS_ID_IDENTITY?.trim() || '';
}

/**
 * Resolve `{ runId, handle }` from flags + env (pure; the unit tests drive it): explicit flag > env on both
 * axes, NO default on either (#433). Null when either is missing — the caller fails naming how to supply it.
 */
export function resolveBusIdentity(flags: { run?: string; as?: string }, env: BusEnv): BusIdentity | null {
  const runId = resolveRunId(flags.run, env);
  const handle = resolveBusHandle(flags.as, env);
  if (!handle || !runId) return null;
  return { runId, handle };
}

/**
 * Turn a failure to OPEN the bus into a sentence naming the cause and the fix.
 *
 * The ABI mismatch is the one that will actually happen, and its native message
 * (`… was compiled against a different Node.js version using NODE_MODULE_VERSION
 * 130. This version of Node.js requires NODE_MODULE_VERSION 127…`) is accurate
 * and useless: nothing in it says "you launched the CLI with system node instead
 * of through the app". Ticket #115 Boundaries: "a system-node launch must fail
 * loudly with a clear message, not silently."
 *
 * Deliberately keyed on the message TEXT, not on `process.versions.modules`:
 * the mismatch is between the runtime and whatever binding actually resolved,
 * and only the thrown error knows which one that was.
 */
export function describeBusOpenFailure(err: unknown, file: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const abi = /NODE_MODULE_VERSION|different Node\.js version|was compiled against/i.test(raw);
  if (abi) {
    return (
      `bus: cannot open ${file} — the better-sqlite3 native binding does not match this runtime ` +
      `(node ABI ${process.versions.modules}${process.versions.electron ? `, electron ${process.versions.electron}` : ', no electron'}).\n` +
      `  The bus verbs must run under the SAME runtime as the app: the packaged CLI is the Electron ` +
      `binary itself (Orchestra.AppImage cli …, ELECTRON_RUN_AS_NODE=1), which is ABI 150.\n` +
      `  Running dist-electron/cli.js under system node (ABI ${process.versions.modules}) cannot work — ` +
      `use the packaged 'orchestra' binary, or run 'pnpm run build:bus-abi' for a dev build at this ABI.\n` +
      `  Underlying error: ${raw}`
    );
  }
  return `bus: cannot open ${file} — ${raw}`;
}

/** How a verb reports a refusal. index.ts passes `fail` (throws CliFailure). */
export type FailFn = (message: string) => never;

/** How a verb writes its output. index.ts passes stdout. */
export type OutFn = (text: string) => void;

/** What every bus verb needs. Injected so tests drive a real DB with no process. */
export interface BusVerbCtx {
  db: BusDb;
  id: BusIdentity;
  /** #436 — the run the CALLER is really in (host-resolved / baked env), never the overridable `--run`: dispatch and gate are judged against it. */
  ownRunId?: string;
  /** #435 — the DIRECT COORDINATOR's run id (= its workspace id) when the caller is a member of it AND owns a run of its own (spawned child that spawned in turn): where its reports to that coordinator are filed and its capability lives. Unset otherwise. */
  memberRunId?: string;
  out: OutFn;
  fail: FailFn;
  bus: BusModule;
  /**
   * FENCING (#128). The coordinator generation this writer presents, or null when
   * it did not opt into fencing (the v1 unfenced path — every existing caller).
   * Resolved by index.ts from `--generation` / `$ORCHESTRA_COORDINATOR_GENERATION`.
   */
  generation: number | null;
  /**
   * The `fencing` switch, frozen on this run's row (#128). Resolved by index.ts
   * via busSwitch — passed in so bus-verbs.ts needs no bus-runs import. While OFF
   * a stale write is COUNTED, not rejected (coexistence).
   */
  fencingOn: boolean;
  /**
   * #129 — is the `capability` switch ON for this run? (ledger #131 RULING D1:
   * one switch PER bus-v2 mechanism.) Reads the FROZEN
   * run-row flag (bus-runs.ts `busSwitch`), never the live store. Injected rather
   * than imported so the unit tests can drive both ON and OFF without a run row,
   * and so bus-verbs.ts stays free of a main-process import. Defaults to OFF (the
   * coexistence-safe direction) when the caller does not supply it — a build that
   * forgets to wire it keeps the old channel authoritative rather than firing a
   * half-adopted mechanism.
   *
   * COUNTED-not-FIRED (T129.3): a stale capability token is COUNTED whether this
   * is ON or OFF, but the completion is only REJECTED when it is ON. OFF = the
   * old channel accepts the completion as v1.
   */
  capabilityEnabled?: (runId?: string) => boolean;
  /** #129 — record that a would-be capability rejection was observed (shadow
   *  counter). Called on every stale/absent token regardless of the switch, so
   *  the counter moves in shadow mode. No-op if unwired (unit tests without a
   *  counter). */
  countCapabilityReject?: (runId?: string) => void;
  /** #589 (seatRecords=on) — the refusal text when `sender`'s completion filed in `runId` must wait: a recorded reviewer has not yet recorded the verdict of its head (null = nothing to refuse). Unwired = never refuses. */
  completionRefusal?: (sender: string, runId: string) => string | null;
  /** #724 — the star topology of a fanout run: the refusal text when this caller is a MEMBER of a fanout run and `to` (canonical id, null = broadcast) is not its loop coordinator (null = allowed). Unwired = never refuses. */
  memberSendRefusal?: (a: { kind: string; to: string | null }) => string | null;
  /** #724 — end the command with a NAMED refusal (exit 2) instead of `fail`'s exit 1. Unwired = `fail`. */
  refuse?: FailFn;
  /** #724 — does this reader's inbox admit a message from `sender`? A member of a fanout run reads only its loop coordinator's orders. Unwired = everything. */
  inboxAdmits?: (m: { sender: string }) => boolean;
  /** #351 — the line under a worker's `worker_done` in its launcher's `check` (null = none). Unwired = none. */
  workerReleaseReminder?: (m: { sender: string; kind: string }) => string | null;
}

/** The slice of src/main/bus.ts the verbs use (injected so a test can drive the
 *  real module without index.ts's socket/env machinery). */
export interface BusModule {
  send(db: BusDb, input: {
    runId: string;
    sender: string;
    kind: BusMessageKind;
    body: string;
    recipient?: string | null;
    threadId?: string | null;
  }): number;
  check(db: BusDb, runId: string, reader: string, limit?: number): BusBatch;
  ack(db: BusDb, runId: string, reader: string, batchId: number): boolean;
  openGate(
    db: BusDb,
    runId: string,
    askedBy: string,
    question: string,
    recipient?: string | null,
  ): number;
  resolveGate(db: BusDb, gateId: number, resolvedBy: string, resolution: string): boolean;
  /** Read one gate back (#158) — the resolve verb reads it to route the
   *  resolution reply back to the ASKER in the gate's run. */
  getGate(db: BusDb, gateId: number): BusDecisionGate | null;
  /** Re-wake the asker with a resolved gate's ruling (#158, shared at #161). ONE
   *  definition for the CLI resolve verb and the #161 UI resolve IPC — a gate
   *  carries no reply of its own, so this threads a `decision_gate` message to
   *  `asked_by` in the gate's run. Caller resolves FIRST and passes the pre-resolve
   *  gate row; never called on an idempotent replay. */
  sendGateResolutionRewake(
    db: BusDb,
    gate: BusDecisionGate,
    resolvedBy: string,
    ruling: string,
  ): void;
  /** Open gates addressed to `recipient` in a SINGLE run (#119) — the CLI's
   *  own-run resolution (`check --run <r>` / `gate list`). */
  openGatesForRecipient(db: BusDb, runId: string, recipient: string): BusDecisionGate[];
  /** Open gates addressed to `recipient` in ANY related run (#158) — the
   *  cross-run widening `check` (plain, own∪related) and the wake predicate use so
   *  an OPS→LEAD ruling gate opened in another run is visible to its recipient.
   *  The related-run set is computed with getRelatedRunIds, exactly like the lot
   *  half. */
  openGatesForRecipientInRuns(
    db: BusDb,
    runIds: readonly string[],
    recipient: string,
  ): BusDecisionGate[];
  /** The reader's related run set (own ∪ ancestors ∪ descendants) (#134/#158).
   *  `check` uses `.ids` to widen the gate lookup beyond the caller's own run. */
  getRelatedRunIds(db: BusDb, readerRunId: string): { ids: string[]; depth: Map<string, number> };
  /** One run row, or null when the id anchors no run (#175 — the reachability
   *  guard uses this to tell "recipient is a coordinator with its own read
   *  scope" from "plain member, no run of its own"). */
  getRun(db: BusDb, runId: string): { id: string; closed_at?: number | null } | null;
  /** FENCING (#128): run `write` behind the coordinator-generation fence, as ONE
   *  IMMEDIATE transaction (closes the TOCTOU window, review F1). Throws
   *  StaleGenerationError when the switch is ON and the write is stale (the write
   *  never runs); records a counted shadow event then runs the write when the
   *  switch is OFF; runs the write directly when the caller presented no
   *  generation or is not stale. See bus.ts fencedWrite(). */
  fencedWrite<T>(
    db: BusDb,
    input: {
      runId: string;
      verb: string;
      presented: number | null | undefined;
      fencingOn: boolean;
      actor: string;
    },
    write: () => T,
  ): T | undefined;
  /** #129 — mint a capability for the dispatch at `dispatchSeq`, returning the
   *  CLEAR token (printed once, never stored/logged). */
  mintCapability(
    db: BusDb,
    runId: string,
    dispatchSeq: number,
    recipient?: string | null,
  ): MintedCapability;
  /** #129 — is this clear token an ACTIVE capability for the run? Pure lookup. */
  verifyCapability(db: BusDb, runId: string, token: string): boolean;
  /** #167 — ROTATE-ON-RETRIEVE: re-mint the recipient's ACTIVE capability's clear
   *  token IN PLACE and return it, or null if the recipient has no active cap. The
   *  shipped surface a recipient uses to obtain a usable token (the clear token is
   *  never stored, so it cannot be re-read — only rotated). */
  rotateCapabilityForRecipient(db: BusDb, runId: string, recipient: string): string | null;
  /** Idempotent mutation wrapper (#130). Present so a `--request-id` retry of
   *  send/ack/gate-resolve short-circuits to the original receipt when the
   *  gating switch is ON, and merely COUNTS while it is OFF (coexistence). */
  withReceipt<T>(
    db: BusDb,
    input: {
      callerFingerprint: string;
      requestId: string;
      mutation: BusMutationKind;
      runId: string;
      switchOn: boolean;
    },
    exec: () => T,
  ): ReceiptOutcome<T>;
  /** The run's FROZEN gating flag for a mechanism (#118/#130). Reads the run
   *  row, never the live store. #130 gates receipts on the `receipts` switch
   *  (ledger #131 ruling D1 — a per-feature switch). */
  busSwitch(db: BusDb, runId: string, mechanism: string): boolean;
}

// ─── fencing (#128) ───────────────────────────────────────────────────────────

/**
 * Run `write` behind the coordinator-generation fence, as ONE transaction.
 *
 * The fence and the write are ONE atomic unit (review F1, ledger #131): a bump
 * landing between a separate fence-check and a separate write would let a
 * superseded coordinator write. `bus.fencedWrite` takes the write as a closure and
 * runs read-decide-write inside one IMMEDIATE transaction, so no concurrent bump
 * can interleave. This function only adds the CLI-side error routing.
 *
 * Coordinator-only (#222): `fencedWrite` fences just the run's coordinator (actor == runs.coordinator); a member's stale env generation passes.
 * `fencedWrite` THROWS a StaleGenerationError when the switch is ON and the write
 * is stale. That throw must become a CLI refusal, not an uncaught exception: under
 * Electron a bare throw of a non-CliFailure would escape runCli's catch and a bare
 * process.exit() cannot save it (issue #59). So we catch the typed error (by
 * `name`, which survives the boundaries `instanceof` does not) and route it
 * through `ctx.fail` (the CliFailure sentinel). Any OTHER error (a DB fault) is
 * re-thrown — it is not a fencing refusal and must not be disguised as one.
 */
function fenced<T>(ctx: BusVerbCtx, verb: string, write: () => T): T {
  try {
    return ctx.bus.fencedWrite(
      ctx.db,
      {
        runId: ctx.id.runId,
        verb,
        presented: ctx.generation,
        fencingOn: ctx.fencingOn,
        actor: ctx.id.handle,
      },
      write,
    ) as T;
  } catch (err) {
    if (err instanceof Error && err.name === 'StaleGenerationError') {
      ctx.fail(err.message);
    }
    throw err;
  }
}

// ─── mutation receipts (#130) ──────────────────────────────────────────────────

/**
 * The receipt-gating mechanism for #130 (ledger #131 §Decisions, ruling D1): a
 * NEW per-feature `receipts` switch, one per write-path v2 mechanism (#128
 * `fencing`, #129 `capability`, #130 `receipts`), so
 * receipts flip independently of every other mechanism. #118 contract: frozen on the
 * run row at wave start, COUNTED-not-FIRED while OFF. While `receipts=OFF` a
 * retry is COUNTED but the mutation re-executes (v1); while ON, a retry short-
 * circuits to the original receipt. One constant names the mechanism.
 */
export const RECEIPT_SWITCH = 'receipts';

/**
 * The caller's stable fingerprint for a receipt key: the bus handle.
 *
 * The handle already identifies the caller uniquely on the bus (it is the
 * reader/sender key on the unique delivery index), so it is the natural
 * fingerprint. Kept in one function so the two vocabularies — "handle" on the
 * identity and "caller_fingerprint" on the receipt — meet in exactly one place.
 */
export function callerFingerprint(id: BusIdentity): string {
  return id.handle;
}

/**
 * Run a mutation through a receipt IF the caller supplied a `--request-id`,
 * otherwise run it bare (v1). Returns the mutation's receipt value either way.
 *
 * WHY OPTIONAL: existing callers (and every pre-#130 script) pass no request id,
 * and a receipt with no key is meaningless — so the receipt path engages ONLY
 * when the caller opts in with `--request-id`. That keeps the verbs' default
 * behaviour byte-identical to v1, which is the coexistence-safe direction and
 * what the switch-OFF arm asserts.
 */
function runMutationOutcome<T>(
  ctx: BusVerbCtx,
  requestId: string | null | undefined,
  mutation: BusMutationKind,
  exec: () => T,
): { value: T; replayed: boolean } {
  if (!requestId?.trim()) return { value: exec(), replayed: false };
  const switchOn = ctx.bus.busSwitch(ctx.db, ctx.id.runId, RECEIPT_SWITCH);
  const out = ctx.bus.withReceipt(
    ctx.db,
    {
      callerFingerprint: callerFingerprint(ctx.id),
      requestId: requestId.trim(),
      mutation,
      runId: ctx.id.runId,
      switchOn,
    },
    exec,
  );
  return { value: out.value, replayed: out.replayed };
}

/** The common case: just the receipt value. */
function runMutation<T>(
  ctx: BusVerbCtx,
  requestId: string | null | undefined,
  mutation: BusMutationKind,
  exec: () => T,
): T {
  return runMutationOutcome(ctx, requestId, mutation, exec).value;
}

// ─── send ───────────────────────────────────────────────────────────────────

export interface SendArgs {
  kind?: string;
  to?: string | null;
  /** #221 — the recipient's wave run id (store-derived, see `routeMail`). */
  toRunId?: string | null;
  /** #350: `to` is archived on its Congé — its closed run(s) do not refuse the `dispatch` that brings it back. */
  toReleased?: boolean;
  thread?: string | null;
  body: string;
  /** #129 — the capability token a `worker_done` completion carries, minted by
   *  the dispatch it answers. Ignored for other kinds (a `status` may carry it
   *  for attribution but is never required to — #165). */
  cap?: string | null;
  /** #130: an idempotency key. A retry of `send` with the same `--request-id`
   *  from the same caller is a NO-OP returning the original sequence when the
   *  receipt switch is ON; absent, `send` behaves exactly as v1. */
  requestId?: string | null;
}

/** #129 — the completion kinds that a capability token gates. Only `worker_done`
 *  RESOLVES a dispatch; that is the single row a stale/absent token must not be
 *  able to forge. Every other kind carries NO capability and passes untokened:
 *  `dispatch` (mints the token), gates, questions, heartbeats, escalations,
 *  handoffs — and `status` (#165). `status` resolves no dispatch and is the
 *  fleet's highest-volume kind; most senders (LEAD, orchestrators, agents
 *  between dispatches) hold no token, so gating it made status unusable the
 *  moment `capability` flipped ON. A status FROM a token-holder MAY carry `--cap`
 *  for attribution, but it is never REQUIRED — an untokened status is accepted. */
export const CAPABILITY_COMPLETION_KINDS: readonly string[] = ['worker_done'];

/**
 * `orchestra send --type <kind> [--to <h>] [--thread <id>] [--cap <token>] <body...>`
 *
 * #129 capability tokens, two write-path hooks, both named:
 *
 *  - `--type dispatch`: after the row lands, MINT a `dcap_<32B>` for it (scoped
 *    to `--to`), store only its hash, and print the CLEAR token on a second line
 *    so the dispatcher can hand it to the worker. The token is NEVER in the
 *    message body, the log, or the pane (T129.2).
 *  - `--type worker_done` with `--cap <token>`: VERIFY the token. A stale token
 *    (superseded by a respawn, or from a failed dispatch) is COUNTED as a
 *    divergence always, and REJECTED only when the `capability` switch is ON
 *    (T129.1 / T129.3 COUNTED-not-FIRED). With the switch OFF the completion
 *    lands exactly as v1 — the old channel stays authoritative. `status` (#165)
 *    is NOT a completion — it resolves no dispatch, so it never enters this
 *    branch and passes untokened even under capability=ON.
 */
/**
 * #436 — where does a message to `--to` go, and may it go there? Shared by send / ask / gate-open.
 *
 * A recipient reads mail only in the runs related to ITS run (own ∪ ancestors ∪ descendants — the set `check` and the wake
 * sweep use; live incident 2026-09-21, #175: a send between two unrelated missions, filed in the sender's run, was delivered
 * to nobody). The recipient's run is `toRunId` (host-resolved), else `--to` itself when it anchors a run row.
 *  - the SENDER's run is related to the recipient's (or the recipient's run is unknown): unchanged — filed in the sender's run.
 *  - UNRELATED runs: `status` and `ask` (`question`) are filed in the RECIPIENT's run, which wakes it. A `dispatch`, a decision
 *    gate and every other kind are REFUSED: only a coordinator gives or withdraws the right to act. A recipient run with no
 *    row is refused too (nothing would ever wake it — #155/#221).
 * Returns the ctx the WRITE must use: the sender's own for a related recipient, else the recipient's run (not fenced — the
 * sender coordinates nothing there). `human` (#161 all-runs surface) and no `--to` are not judged.
 */
export const CROSS_RUN_KINDS: readonly string[] = ['status', 'question'];

function routeMail(
  ctx: BusVerbCtx,
  verb: string,
  kind: string,
  to: string,
  toRunId?: string | null,
): BusVerbCtx {
  if (to === 'human') return ctx;
  const recipientRun = toRunId || (ctx.bus.getRun(ctx.db, to) ? to : null);
  if (!recipientRun) return ctx; // the host could not place the recipient (older app) — not judgeable, as before
  // Judged against the sender's OWN run, not `--run` (which names where to file, and would let a stranger claim the recipient's run — review #436 M1).
  const own = ctx.ownRunId ?? ctx.id.runId;
  if (ctx.bus.getRelatedRunIds(ctx.db, recipientRun).ids.includes(own)) return ctx;
  const where =
    `${to} is outside your related runs (it is in run ${recipientRun}; your run ${own} is neither that run ` +
    `nor an ancestor or descendant of it)`;
  const label = kind === 'decision_gate' ? 'a decision gate' : kind === 'question' ? 'an ask' : `a ${kind}`;
  if (!CROSS_RUN_KINDS.includes(kind)) {
    ctx.fail(
      `orchestra ${verb}: ${label} to ${where} — refused. ` +
        (kind === 'dispatch' || kind === 'decision_gate'
          ? 'Only a coordinator gives or withdraws the right to act, so it never crosses unrelated runs. '
          : 'Only a status or an ask reaches an agent outside your related runs. ') +
        `Nothing was written. Reach it with: orchestra bus send --type status --to ${to} "<text>" or orchestra bus ask --to ${to} "<text>"`,
    );
  }
  if (!ctx.bus.getRun(ctx.db, recipientRun)) {
    ctx.fail(
      `orchestra ${verb}: ${where}, and run ${recipientRun} has no row on the bus yet — nothing would wake ${to} or surface ` +
        `this message (#155/#221). Nothing was written. The run is created when its agent's session starts or the app starts; retry then.`,
    );
  }
  return { ...ctx, id: { ...ctx.id, runId: recipientRun }, generation: null, fencingOn: false };
}

/** #437 — refuse BEFORE any write when the run this verb writes into, or the recipient's run, is closed. Order = the run the
 *  sender acts in first, then the recipient's own run, then the recipient as a run (it coordinates its own). check/ack are never
 *  refused (reading old mail is never blocked). */
function assertRunsOpen(ctx: BusVerbCtx, verb: string, ...runIds: Array<string | null | undefined>): void {
  for (const id of runIds) {
    if (!id) continue;
    const row = ctx.bus.getRun(ctx.db, id);
    if (row && row.closed_at !== null && row.closed_at !== undefined) ctx.fail(closedRunRefusalMessage(verb, id, row.closed_at));
  }
}

/** #435 — the kinds a member files in its direct coordinator's run even when it owns a run of its own: ONLY the completion (its capability lives there). A `status` keeps landing in the
 *  sender's own run, the coordinator woken naming it — what an OPS → LEAD status does today (pinned by #221 E2E / bus-identity tests, the unchanged-fleet arm). */
export const COORDINATOR_REPORT_KINDS: readonly string[] = ['worker_done'];

/** A completion from a member to its DIRECT COORDINATOR is filed in the coordinator's run (where the capability of its dispatch lives and where the
 *  coordinator reads), also when the sender owns a run too. An explicit `--run` (id.runId ≠ the caller's own run) is honoured as named. Not fenced: the sender coordinates nothing there. */
function filedWithCoordinator(ctx: BusVerbCtx, a: SendArgs): BusVerbCtx {
  const m = ctx.memberRunId;
  if (!m || !a.to || a.to !== m || m === ctx.id.runId) return ctx;
  if (!COORDINATOR_REPORT_KINDS.includes(a.kind!)) return ctx;
  if (ctx.ownRunId === undefined || ctx.id.runId !== ctx.ownRunId) return ctx;
  return { ...ctx, id: { ...ctx.id, runId: m }, generation: null, fencingOn: false };
}

/** #350: a worker brought back alone under a still-released parent reports to its dispatcher in that dispatch's run — its own run is closed. */
function filedWhereDispatched(ctx: BusVerbCtx, a: SendArgs): BusVerbCtx {
  if (!a.to || (a.kind !== 'status' && a.kind !== 'worker_done') || ctx.ownRunId === undefined || ctx.id.runId !== ctx.ownRunId) return ctx;
  const own = ctx.bus.getRun(ctx.db, ctx.id.runId);
  if (!own || own.closed_at === null || own.closed_at === undefined) return ctx;
  const sent = ctx.db
    .prepare(`SELECT run_id FROM messages WHERE kind = 'dispatch' AND recipient = ? AND sender = ? ORDER BY sequence DESC LIMIT 1`)
    .get(ctx.id.handle, a.to) as { run_id: string } | undefined;
  return sent ? { ...ctx, id: { ...ctx.id, runId: sent.run_id }, generation: null, fencingOn: false } : ctx;
}

export function verbSend(ctx: BusVerbCtx, a: SendArgs): void {
  if (!a.kind) ctx.fail('usage: orchestra bus send --type <kind> [--to <handle>] [--thread <id>] [--cap <token>] [--request-id <id>] <body...>');
  // Validated HERE as well as in bus.send(), because the CLI can say what the
  // legal set IS. bus.send() refuses too — this is the message, not the guard.
  if (!BUS_KINDS.includes(a.kind!)) {
    ctx.fail(`orchestra bus send: unknown --type ${JSON.stringify(a.kind)} (one of: ${BUS_KINDS.join(', ')})`);
  }
  if (!a.body.trim()) ctx.fail('orchestra bus send: the message body is empty');
  // #437: a closed run is refused, not parked. #350: a released recipient's runs are closed by its release — the row lands in the
  // sender's (open) run, which the recipient's wake reads once it is back.
  const back = filedWhereDispatched(ctx, a);
  assertRunsOpen(ctx, 'send', back.id.runId, ...(a.toReleased ? [] : [a.toRunId, a.to]));
  const star = ctx.memberSendRefusal?.({ kind: a.kind!, to: a.to ?? null }); // #724: a fanout member writes to its loop and nobody else
  if (star) (ctx.refuse ?? ctx.fail)(star);
  // #436 — route by the recipient's run (cross-run status/ask → ITS run; dispatch/gate/other refused) BEFORE any write.
  const wctx = back !== ctx ? back : filedWithCoordinator(a.to ? routeMail(ctx, 'send', a.kind!, a.to, a.toRunId) : ctx, a);

  // #129 — capability verification BEFORE the write, so a rejected (fired)
  // completion never lands at all. Independent of #128's fence: fencing gates on
  // the WRITER's coordinator generation, capability on the DISPATCH the
  // completion answers. Both may apply to one worker_done.
  //
  // FAIL-CLOSED (review F1): the gate is on the KIND, not on the presence of
  // --cap. The ticket says a completion "must carry" its token, so an ABSENT cap
  // is as invalid as a stale one — otherwise a hung worker bypasses the whole
  // mechanism by simply omitting the flag, which is the exact threat #129 exists
  // to stop. A missing token and a stale token therefore take the SAME path:
  // COUNTED always, REJECTED when the switch is ON. Only `worker_done` is a
  // completion (#165) — a `status` (or any other kind) skips this branch and is
  // accepted untokened even under capability=ON; a `--cap` on it is ignored.
  const cap = a.cap?.trim() || null;
  if (CAPABILITY_COMPLETION_KINDS.includes(a.kind!)) {
    const unrecorded = ctx.completionRefusal?.(wctx.id.handle, wctx.id.runId); // #589: BEFORE the capability and the write — a recorded reviewer's completion waits for its record
    if (unrecorded) ctx.fail(unrecorded);
    const valid = cap !== null && ctx.bus.verifyCapability(ctx.db, wctx.id.runId, cap);
    if (!valid) {
      // COUNTED always (shadow counter moves in shadow mode) …
      ctx.countCapabilityReject?.(wctx.id.runId);
      // … FIRED only when the `capability` switch is ON. OFF => fall through and
      // land the completion as v1 (coexistence: old channel authoritative).
      const fired = ctx.capabilityEnabled?.(wctx.id.runId) === true;
      if (fired) {
        // Neutral wording (review F2): a rejected token may be a legitimate
        // completion whose dispatch was superseded by a newer dispatch to the
        // same recipient, not necessarily a "stale/hung" one. Name the two
        // real causes without accusing the sender.
        const why = cap === null
          ? 'no --cap token was presented, and a completion must carry the token minted by its dispatch'
          : 'the token is not an active capability — its dispatch was superseded by a newer dispatch to this recipient, or has been marked failed';
        ctx.fail(
          `orchestra bus send: ${a.kind} rejected — ${why}. The completion was NOT recorded.`,
        );
      }
    }
  }

  // Idempotency (#130) OUTERMOST, fencing (#128) INNER: a `--request-id` replay
  // short-circuits to the original sequence WITHOUT re-running the fence or the
  // write; a first call runs the fence + write as ONE transaction (a stale-
  // generation send is rejected with fencing ON, counted with it OFF, straight
  // write when no generation presented) and its sequence is what the receipt
  // stores. So a retried send is a no-op AND still respects the fence on its
  // first landing.
  const sent = runMutationOutcome(wctx, a.requestId, 'send', () =>
    fenced(wctx, 'send', () =>
      wctx.bus.send(wctx.db, {
        runId: wctx.id.runId,
        sender: wctx.id.handle,
        kind: a.kind as BusMessageKind,
        body: a.body,
        recipient: a.to ?? null,
        threadId: a.thread ?? null,
      }),
    ),
  );
  const seq = sent.value;

  // #129 — mint AFTER the dispatch row exists (the capability is keyed on its
  // sequence). The clear token goes to stdout only; the DB holds its hash.
  //
  // SEAM WITH #130 (receipts): a receipt REPLAY short-circuits the send WITHOUT
  // re-running it, so the dispatch row (and its capability) already exist from
  // the first call. Re-minting here would hit the (run_id, dispatch_seq) PK and
  // throw. So a replayed dispatch does NOT re-mint — it prints the original
  // sequence only. The clear token is unrecoverable (only its hash is stored),
  // which is correct: the dispatcher already received it on the first, non-replay
  // call; a retry that reprinted it would leak a token the caller already holds.
  if (a.kind === 'dispatch' && !sent.replayed) {
    const minted = ctx.bus.mintCapability(ctx.db, wctx.id.runId, seq, a.to ?? null);
    ctx.out(`${seq}\n${minted.token}\n`);
    return;
  }
  ctx.out(`${seq}\n`);
}

// ─── check ──────────────────────────────────────────────────────────────────

export interface CheckArgs {
  ackPrevious: boolean;
  markdown: boolean;
  limit: number;
}

/** The JSON `check` prints. Its SHAPE is a published contract (ledger #123) —
 *  #117's wake orders a reader to run `orchestra check` and parse this. */
export interface CheckOutput {
  run: string;
  reader: string;
  lot: number | null;
  replay: boolean;
  from: number;
  to: number;
  count: number;
  /** #774 rule 1 — how many of `messages` are NEW (first shown by this call); the rest are a replay of what an earlier `check` already showed. */
  newCount: number;
  messages: Array<{
    /** #774 rule 1 — true = first shown by this call, false = replayed from the outstanding lot. */
    new: boolean;
    sequence: number;
    kind: string;
    sender: string;
    recipient: string | null;
    thread_id: string | null;
    body: string;
    created_at: number;
    /** #351 — under a covered worker's `worker_done`: release it or give it more work. */
    reminder?: string;
  }>;
  /**
   * Open decision gates addressed to this reader (#119). Surfaced HERE because
   * the wake order is `orchestra check` and nothing else — a gate-woken reader
   * must see the gate it was woken for without a second verb. Carried alongside
   * the lot rather than folded into `messages`: a gate is not a lot message, it
   * is not acked by `orchestra ack`, and it stays visible across checks until it
   * is resolved (unlike a lot, which clears on ack). Always present (possibly
   * empty) so a parser never has to distinguish "no gates" from "old build".
   */
  gates: Array<{
    id: number;
    asked_by: string;
    question: string;
    opened_at: number;
  }>;
}

export function batchToOutput(
  id: BusIdentity,
  lot: BusBatch,
  gates: readonly BusDecisionGate[] = [],
  admits: (m: { sender: string }) => boolean = () => true,
  reminderOf: (m: { sender: string; kind: string }) => string | null = () => null,
): CheckOutput {
  const messages = lot.messages.filter((m: BusMessage) => admits(m)); // #724: a fanout member's inbox holds the loop's orders only (the lot itself is acked whole)
  return {
    run: id.runId,
    reader: id.handle,
    lot: lot.delivery ? lot.delivery.id : null,
    replay: lot.replay,
    from: lot.delivery ? lot.delivery.from_seq : 0,
    to: lot.delivery ? lot.delivery.to_seq : 0,
    count: messages.length,
    newCount: messages.filter((m) => m.sequence > lot.freshAbove).length,
    messages: messages.map((m: BusMessage) => ({
      new: m.sequence > lot.freshAbove,
      sequence: m.sequence,
      kind: m.kind,
      sender: m.sender,
      recipient: m.recipient,
      thread_id: m.thread_id,
      body: summarizeReply(m.body), // #420: the reader's context gets a bloc's title, not its markup
      created_at: m.created_at,
      ...((r) => (r ? { reminder: r } : {}))(m.sequence > lot.freshAbove ? reminderOf(m) : null), // #351: first showing only — one reminder per report
    })),
    gates: gates.map((g) => ({
      id: g.id,
      asked_by: g.asked_by,
      question: g.question,
      opened_at: g.opened_at,
    })),
  };
}

function renderGatesMarkdown(o: CheckOutput): string {
  if (o.gates.length === 0) return '';
  const head = `\n## Open decision gate(s) addressed to ${o.reader} — ${o.gates.length}\n`;
  const body = o.gates
    .map(
      (g) =>
        `\n### gate ${g.id} · from ${g.asked_by}\n${g.question}\n\nAnswer it (LEAD, after the human rules): orchestra gate resolve ${g.id} --resolution "<ruling>"\n`,
    )
    .join('');
  return `${head}${body}`;
}

export function renderBatchMarkdown(o: CheckOutput): string {
  const gatesMd = renderGatesMarkdown(o);
  if (o.count === 0) {
    // A gate is pending even when the lot is empty — a reader woken FOR a gate
    // arrives with no lot messages, so "no messages" must still print the gate.
    return `No pending messages for ${o.reader} in run ${o.run}.\n${gatesMd}`;
  }
  const replayed = o.count - o.newCount;
  const head = `## Lot ${o.lot}${o.replay ? ` (REPLAY — this lot was already outstanding: ${replayed} message(s) shown before, ${o.newCount} NEW since${o.newCount > 0 ? ' — read the NEW ones, they are not a repeat' : ''})` : ''} — ${o.count} message(s), seq ${o.from + 1}..${o.to}\n`;
  const body = o.messages
    .map(
      (m) =>
        `\n### ${m.sequence}${o.replay ? (m.new ? ' · NEW' : ' · replay') : ''} · ${m.kind} · from ${m.sender}${m.recipient ? ` → ${m.recipient}` : ''}${m.thread_id ? ` · thread ${m.thread_id}` : ''}\n${m.body}\n${m.reminder ? `${m.reminder}\n` : ''}`,
    )
    .join('');
  return `${head}${body}\nAck it when you have acted on it: orchestra bus ack ${o.lot}\n${gatesMd}`;
}

/**
 * `orchestra check [--ack-previous]` — the relève.
 *
 * THE ONE INVARIANT THIS VERB EXISTS TO KEEP (#115 Boundaries, ADR 0002): a
 * plain `check` NEVER acks. Only the reader acks, and only by saying so. So the
 * ack below is gated on `--ack-previous` and nothing else — no "we already
 * handed it over, close it" shortcut, which is precisely the design the spike's
 * must-FAIL control used and which permanently loses a SIGKILLed reader's lot.
 *
 * `--ack-previous` acks the OUTSTANDING lot first and then takes the next one,
 * so a reader in a loop does one call per turn instead of two.
 */
export function verbCheck(ctx: BusVerbCtx, a: CheckArgs): void {
  // Open gates addressed to this reader (#119) accompany EVERY check response —
  // the wake order is `orchestra check`, so this one verb must surface both the
  // lot and the gate a reader may have been woken for.
  //
  // #158: WIDENED to the reader's related run set (own ∪ ancestors ∪
  // descendants), symmetric with the lot half. A gate opened in the ASKER's run
  // with THIS reader as recipient (an OPS→LEAD ruling ask) sits in a related run,
  // never the caller's own. The pre-#158 own-run-only lookup made every such gate
  // invisible to its recipient's `check` — no surface, no staleness (ledger #157
  // F-C5-1). The wake order names the gate's run so `check --run <gateRun>` also
  // resolves it directly; this widening makes a PLAIN `check` (own run) surface it
  // too, so a recipient that checks on its own initiative is not blind to it.
  const related = ctx.bus.getRelatedRunIds(ctx.db, ctx.id.runId);
  const gates = ctx.bus.openGatesForRecipientInRuns(ctx.db, related.ids, ctx.id.handle);
  if (a.ackPrevious) {
    // The PREVIOUS lot = the one already outstanding, read WITHOUT calling `check` (#774: `check` now
    // extends an outstanding lot with newer mail, which the caller has not seen — acking that would
    // close messages never shown). No outstanding lot: nothing to close, the take below is fresh and unacked.
    const out = ctx.db
      .prepare('SELECT id FROM deliveries WHERE run_id=? AND reader=? AND acked_at IS NULL')
      .get(ctx.id.runId, ctx.id.handle) as { id: number } | undefined;
    if (out) ctx.bus.ack(ctx.db, ctx.id.runId, ctx.id.handle, out.id);
  }
  const lot = ctx.bus.check(ctx.db, ctx.id.runId, ctx.id.handle, a.limit);
  ctx.out(emit(ctx, a, batchToOutput(ctx.id, lot, gates, ctx.inboxAdmits, ctx.workerReleaseReminder)));
}

function emit(_ctx: BusVerbCtx, a: CheckArgs, o: CheckOutput): string {
  return a.markdown ? renderBatchMarkdown(o) : `${JSON.stringify(o)}\n`;
}

// ─── ack ────────────────────────────────────────────────────────────────────

/** `orchestra ack <lot-id> [--request-id <id>]` — the accusé. */
export function verbAck(
  ctx: BusVerbCtx,
  batchIdRaw: string | undefined,
  requestId?: string | null,
): void {
  if (!batchIdRaw) ctx.fail('usage: orchestra bus ack <lot-id> [--request-id <id>]');
  const batchId = Number(batchIdRaw);
  if (!Number.isInteger(batchId) || batchId <= 0) {
    ctx.fail(`orchestra bus ack: ${JSON.stringify(batchIdRaw)} is not a lot id (an integer, printed by 'orchestra bus check')`);
  }
  // Idempotency (#130) OUTERMOST wraps the fence (#128): a `--request-id` replay
  // returns the stored ack result WITHOUT re-running the fence or the ack; a
  // first call runs the fence + ack as ONE transaction — a stale coordinator's
  // ack is refused with fencing ON, leaving acked_at unchanged (T128.1's "row
  // unchanged"), the ack never runs.
  const closed = runMutation(ctx, requestId, 'ack', () =>
    fenced(ctx, 'ack', () => ctx.bus.ack(ctx.db, ctx.id.runId, ctx.id.handle, batchId)),
  );
  if (!closed) {
    // NOT silent: an ack that closes nothing means either a wrong id, someone
    // else's lot, or a double ack — all three are worth knowing about, and a
    // reader that treats "ack returned" as "cursor advanced" would otherwise
    // loop forever on the same lot with no signal.
    ctx.fail(
      `orchestra bus ack: lot ${batchId} is not an outstanding lot for ${ctx.id.handle} in run ${ctx.id.runId} ` +
        '(already acked, unknown id, or another reader\'s lot)',
    );
  }
  ctx.out(`acked ${batchId}\n`);
}

// ─── ask ────────────────────────────────────────────────────────────────────

/**
 * `orchestra ask --to <handle> "<question>"` — park a question and EXIT.
 *
 * NO BLOCKING WAIT, and that is the ticket's word (#115 Intent, decision #108):
 * an agent's Bash tool caps at 600s, so a verb that waited would be a verb that
 * times out and reports a false negative. The wait is HOST-driven — the answer
 * arrives as an ordinary bus message and the réveil (#117) starts a turn. So
 * this writes one `question` row, prints its sequence, and returns.
 */
export function verbAsk(
  ctx: BusVerbCtx,
  to: string | undefined,
  question: string,
  toRunId?: string | null,
): void {
  if (!to?.trim()) ctx.fail('usage: orchestra bus ask --to <handle> <question...>');
  if (!question.trim()) ctx.fail('orchestra bus ask: the question is empty');
  assertRunsOpen(ctx, 'ask', ctx.id.runId, toRunId, to); // #437
  const star = ctx.memberSendRefusal?.({ kind: 'question', to: to!.trim() }); // #724
  if (star) (ctx.refuse ?? ctx.fail)(star);
  // #436 — an ask to a recipient in an UNRELATED run is filed in ITS run (the wake + re-wake-until-answered arm there).
  const wctx = routeMail(ctx, 'ask', 'question', to!.trim(), toRunId);
  const seq = ctx.bus.send(ctx.db, {
    runId: wctx.id.runId,
    sender: ctx.id.handle,
    kind: 'question',
    body: question,
    recipient: to,
    // The question's own sequence cannot be its thread id (it does not exist
    // yet), so the answer threads by REPLYING to it: `send --thread <seq>`.
    threadId: null,
  });
  ctx.out(`${seq}\n`);
}

// ─── token (#167) ─────────────────────────────────────────────────────────────

/**
 * `orchestra token` — retrieve THIS workspace's CURRENT active capability token.
 *
 * THE SURFACE the recipient uses (canary-6 F-C6-2). Before this, a dispatch's
 * token printed to the DISPATCHER's stdout only; a member that never received the
 * relay, or whose first token was superseded by a re-dispatch mid-task, had NO
 * shipped way to obtain a valid token, and its legitimate `worker_done` was
 * refused. `token` reads the ONE active capability addressed to the caller and
 * prints a usable clear token, so the member can `--cap` it on its completion.
 *
 * ROTATE-ON-RETRIEVE, not read-back: the clear token is never stored (T129.2), so
 * it cannot be re-read from the hash. `rotateCapabilityForRecipient` re-mints a
 * fresh token for the caller's active dispatch IN PLACE (new hash, same seq/state/
 * recipient) and returns the clear form. This does NOT touch supersession or
 * fencing — it only ever rotates an ALREADY-active cap's secret. The pre-rotate
 * token (e.g. a stale one from a superseded dispatch, or the dispatcher's copy)
 * stops verifying, which is exactly C1: an OLD token at `worker_done` stays
 * rejected + counted.
 *
 * No active capability → a non-zero refusal naming the absence, never a silent
 * empty print: a member that reads "" as a token would `--cap ` an empty string
 * and be rejected with a confusing message. The caller identity is the `--as`
 * handle (default $ORCHESTRA_WS_ID), the same recipient the dispatch addressed.
 */
/** The caller's current capability token (rotated), or null when nothing was dispatched to it — what `orchestra token` prints and what `fanout nominate` / `fanout status done` present with their completion (#724). */
export function retrieveToken(ctx: BusVerbCtx): string | null {
  let token = ctx.bus.rotateCapabilityForRecipient(ctx.db, ctx.id.runId, ctx.id.handle);
  // #435: a spawned child that spawned in turn owns a run of its own, but its capability sits in its coordinator's run (no explicit --run).
  if (token === null && ctx.memberRunId && ctx.ownRunId !== undefined && ctx.id.runId === ctx.ownRunId && ctx.memberRunId !== ctx.id.runId) {
    token = ctx.bus.rotateCapabilityForRecipient(ctx.db, ctx.memberRunId, ctx.id.handle);
  }
  return token;
}

export function verbToken(ctx: BusVerbCtx): void {
  const token = retrieveToken(ctx);
  if (token === null) {
    ctx.fail(
      `orchestra bus token: no active dispatch capability for ${ctx.id.handle} in run ${ctx.id.runId} ` +
        '(nothing was dispatched to you, or your dispatch has completed/been superseded). ' +
        'A completion needs a token minted by a live dispatch addressed to you.',
    );
  }
  ctx.out(`${token}\n`);
}

// ─── gate ───────────────────────────────────────────────────────────────────

/** Pull one `--flag value` out of a token list (first occurrence). Local to the
 *  gate verb so it stays unit-testable from a raw `rest` array with no index.ts
 *  machinery. `present` distinguishes "flag absent" from "flag with no value". */
function pullFlag(tokens: string[], flag: string): { value?: string; present: boolean; rest: string[] } {
  const idx = tokens.indexOf(flag);
  if (idx === -1) return { present: false, rest: tokens };
  const value = tokens[idx + 1];
  const rest = [...tokens.slice(0, idx), ...tokens.slice(idx + 2)];
  return { value, present: true, rest };
}

/**
 * `orchestra gate open [--to <recipient>] <question...>`
 * `orchestra gate resolve <id> --resolution <text...>`  (also accepts a
 *     positional ruling, for back-compat with the pre-#119 form)
 * `orchestra gate list`  — open gates addressed to the caller.
 *
 * A Ruling is the HUMAN's decision (GLOSSARY.md), recorded by the LEAD after the
 * human has ruled — so `resolve` is a recording verb, never a deciding one, and
 * it is idempotent-by-refusal: bus.resolveGate() returns false on an already
 * resolved gate and we report that rather than overwriting the first ruling.
 *
 * `--to` (#119): who the gate is addressed to. That reader is woken (via the
 * pending predicate) and sees the gate in `orchestra check` until it is resolved.
 * Omitting `--to` opens a gate addressed to nobody — recorded, but it wakes no
 * one; the coexistence-safe default.
 */
export function verbGate(
  ctx: BusVerbCtx,
  sub: string | undefined,
  rest: string[],
  toRunId?: string | null,
): void {
  if (sub === 'open') {
    const to = pullFlag(rest, '--to');
    if (to.present && !to.value?.trim()) {
      ctx.fail('orchestra gate open: --to needs a recipient handle');
    }
    const question = to.rest.join(' ');
    if (!question.trim()) ctx.fail('usage: orchestra gate open [--to <recipient>] <question...>');
    assertRunsOpen(ctx, 'gate open', ctx.id.runId, toRunId, to.value?.trim()); // #437
    // #436 — a gate (a ruling = the right to act) never crosses unrelated runs: refused with the reason. #158 widened gate
    // READS to related runs only. A gate with no --to wakes nobody by design and is not judged.
    if (to.value?.trim()) routeMail(ctx, 'gate open', 'decision_gate', to.value.trim(), toRunId);
    const gateId = ctx.bus.openGate(
      ctx.db,
      ctx.id.runId,
      ctx.id.handle,
      question,
      to.value?.trim() || null,
    );
    ctx.out(`${gateId}\n`);
    return;
  }
  if (sub === 'resolve') {
    // Pull --request-id (#130) BEFORE --resolution so its value is not mistaken
    // for the positional ruling tail.
    const req = pullFlag(rest, '--request-id');
    if (req.present && !req.value?.trim()) {
      ctx.fail('orchestra gate resolve: --request-id needs a value');
    }
    const res = pullFlag(req.rest, '--resolution');
    if (res.present && !res.value?.trim()) {
      ctx.fail('orchestra gate resolve: --resolution needs a ruling');
    }
    const positional = res.rest;
    const gateId = Number(positional[0]);
    if (!Number.isInteger(gateId) || gateId <= 0) {
      ctx.fail('usage: orchestra gate resolve <gate-id> --resolution <ruling...> [--request-id <id>]');
    }
    // Prefer --resolution; fall back to the positional tail so the pre-#119
    // `gate resolve <id> <ruling...>` form keeps working.
    const ruling = (res.present ? res.value! : positional.slice(1).join(' ')).trim();
    if (!ruling) ctx.fail('orchestra gate resolve: the ruling is empty');
    // Idempotency (#130) OUTERMOST wraps the fence (#128): a `--request-id`
    // replay returns the stored resolve result WITHOUT re-running the fence or
    // the resolve; a first call runs the fence + resolve as ONE transaction — a
    // superseded coordinator cannot resolve with fencing ON, the resolution never
    // runs and the gate's resolution stays unchanged.
    // Read the gate BEFORE resolving so we know the ASKER and the gate's run for
    // the resolution reply (#158 arm 4). Reading after would race an idempotent
    // replay path; the gate row's asked_by/run_id are immutable once opened.
    const gateBefore = ctx.bus.getGate(ctx.db, gateId);
    if (gateBefore) assertRunsOpen(ctx, 'gate resolve', gateBefore.run_id); // #437: a ruling re-wakes the asker IN the gate's run — a closed run takes none
    const ok = runMutation(ctx, req.value, 'gate_resolve', () =>
      fenced(ctx, 'gate-resolve', () =>
        ctx.bus.resolveGate(ctx.db, gateId, ctx.id.handle, ruling),
      ),
    );
    if (!ok) {
      ctx.fail(
        `orchestra gate resolve: gate ${gateId} is not open (already resolved, or unknown id) — ` +
          'the first ruling stands and was NOT overwritten',
      );
    }
    // #158 arm 4: re-wake the ASKER with the resolution. A gate carries no reply
    // message (unlike a `question`, whose answer threads back and wakes the asker
    // — T119.1), so pre-#158 a resolved gate left its opener idle with no signal;
    // for a CROSS-RUN gate the opener was never woken at all. Route the resolution
    // as a threaded message to `asked_by` IN THE GATE'S RUN (where the opener
    // authored it, so it lands in the opener's own-run lot), threaded to the gate
    // id. The normal lot wake path (own ∪ related, #134/#144) then delivers it —
    // one mechanism for both shapes. Sent only on the resolving call, never on an
    // idempotent replay (which returns without re-running this block).
    if (gateBefore && gateBefore.asked_by) {
      ctx.bus.sendGateResolutionRewake(ctx.db, gateBefore, ctx.id.handle, ruling);
    }
    ctx.out(`resolved ${gateId}\n`);
    return;
  }
  if (sub === 'list') {
    // #158 (F-R158-1): WIDENED to the caller's related run set, exactly like the
    // `check` gate surface. A gate opened in the ASKER's run addressed to this
    // caller (an OPS→LEAD ruling ask) sits in a related run, never the caller's
    // own — so an own-run `gate list` was blind to the same cross-run gate the
    // ticket makes visible to `check`. Same helper, same related set.
    const related = ctx.bus.getRelatedRunIds(ctx.db, ctx.id.runId);
    const gates = ctx.bus.openGatesForRecipientInRuns(ctx.db, related.ids, ctx.id.handle);
    ctx.out(`${JSON.stringify(gates.map((g) => ({
      id: g.id,
      asked_by: g.asked_by,
      question: g.question,
      opened_at: g.opened_at,
    })))}\n`);
    return;
  }
  ctx.fail(
    'usage: orchestra gate open [--to <recipient>] <question...> | ' +
      'orchestra gate resolve <gate-id> --resolution <ruling...> | ' +
      'orchestra gate list',
  );
}

// ─── run hold / resume (#204) ───────────────────────────────────────────────

/**
 * `orchestra run hold|resume [--run <id>]` — set/clear the per-run HOLD flag
 * (LEAD ruling D4 ii). Liveness skips every member of a held run. AUTHORIZED (D7):
 * only the run's coordinator or an ancestor run's coordinator; anyone else is refused
 * with a message naming who may. FENCED (review-A4 F7): the write goes through A6's
 * `fencedWrite` (coordinator-only), so a superseded coordinator cannot hold or resume
 * its successor's run. Idempotent (rc 0 both ways); REFUSES a run with no row.
 * `ctx.id` = { runId: the run the caller is FENCED against (its own — R1; see
 * `fenceRunForHold`), handle: the caller ('' = no identity) }; `runId` is the TARGET.
 * Takes the writers as callbacks so it is unit-testable without a process.
 */
export function verbRunHold(
  ctx: BusVerbCtx,
  hold: {
    setRunHold: (db: BusDb, runId: string, hold: boolean, actor: string | null) => RunHoldOutcome;
    getRunHold: (db: BusDb, runId: string) => { heldAt: number; heldBy: string | null } | null;
    runHoldAuthority: (db: BusDb, runId: string) => { coordinator: string; ancestors: string[] } | null;
    /** #252 — `resume` also LIFTS the run's PAUSE (one verb lifts both). Absent = hold-only (the
     *  pre-#252 shape). A run that was never paused prints exactly what `resume` always printed. */
    pause?: RunPauseDeps;
  },
  runId: string,
  isHold: boolean,
): void {
  const actor = ctx.id.handle.trim() || null;
  const verb = isHold ? 'hold' : 'resume';
  const { outcome, lifted } = fenced(ctx, `run-${verb}`, () => {
    // Pause first: same authority as the hold, so a `refused`/`no-run` here is the hold's too.
    // #255: `resume` starts the structured Reprise (`beginResume`) when the deps carry it — it does NOT lift a pause with a roster at once.
    const lifted: RunPauseOutcome | ResumeOutcome =
      !isHold && hold.pause
        ? hold.pause.beginResume
          ? hold.pause.beginResume(ctx.db, runId, actor, { reason: 'manual' })
          : hold.pause.setRunPause(ctx.db, runId, false, actor)
        : 'not-paused';
    return { lifted, outcome: hold.setRunHold(ctx.db, runId, isHold, actor) };
  });
  if (lifted === 'resuming' || lifted === 'already-resuming') {
    const left = hold.pause?.getRunPause(ctx.db, runId);
    const view = hold.pause?.resumeView?.(ctx.db, runId) ?? null;
    // An ANCESTOR run's pause still gates this run (descendants carry none of their own) — whether this run's Reprise is open or closed at once.
    const cover = hold.pause?.coverFor(ctx.db, runId);
    const covered = !!cover && cover.runId !== runId;
    if (lifted === 'resuming' && !left) {
      // Closed at once (a stale pause column on a switch-OFF run, or a trap-finished roster of coordinators only): the plain-lift text — unless an ancestor still pauses it.
      ctx.out(
        covered
          ? `Run ${runId}'s own pause is LIFTED, but it is still PAUSED by run ${cover!.runId} — lift that one: orchestra run resume --run ${cover!.runId}\n`
          : `Run ${runId} pause LIFTED — réveils, turns and spawns are allowed again. Queued turns and pending bus mail resume now.\n`,
      );
    } else {
      const owed = hold.pause?.containersOwed?.(ctx.db, runId) === true;
      ctx.out(
        `Run ${runId}: ${lifted === 'resuming' ? 'REPRISE STARTED' : 'already RESUMING'} — ` +
          (owed
            ? `the Pause stopped attributed Docker containers: the host restarts them FIRST (it must be running — a Reprise started with the app down waits for it), then releases ONLY the coordinators of its subtree (top-down) and sends each its Bilan de pause.`
            : `the host released ONLY the coordinators of its subtree (top-down) and sent each its Bilan de pause.`) +
          ` Workers stay BLOCKED (no réveil, no turn, no spawn) until their coordinator runs ` +
          `\`orchestra run release <workspace-id>|--all\` (each then gets its Consigne de reprise); the run is active again once every member is released. ` +
          `Nothing restarts on its own; killed commands are listed, never re-run.\n` +
          (view ? `${renderResumeStatus(view).join('\n')}\n` : ''),
      );
    }
    if (left && covered) {
      ctx.out(`Run ${runId} is still PAUSED by run ${cover!.runId} — its members stay blocked until that one resumes too: orchestra run resume --run ${cover!.runId}\n`);
    }
    if (outcome === 'resumed') ctx.out(`Its liveness hold was lifted too.\n`);
    return;
  }
  if (lifted === 'lifted') {
    // An ANCESTOR run's pause still gates this run (descendants carry none of their own): never claim it is free to start again.
    const cover = hold.pause?.coverFor(ctx.db, runId);
    ctx.out(
      cover
        ? `Run ${runId}'s own pause is LIFTED, but it is still PAUSED by run ${cover.runId} — lift that one: orchestra run resume --run ${cover.runId}\n`
        : `Run ${runId} pause LIFTED — réveils, turns and spawns are allowed again. ` +
            `Queued turns and pending bus mail resume now.\n`,
      );
    if (outcome === 'resumed') ctx.out(`Its liveness hold was lifted too.\n`);
    return;
  }
  switch (outcome) {
    case 'no-run':
      ctx.fail(
        `orchestra run ${verb}: run ${JSON.stringify(runId)} has no row in the bus 'runs' table — ` +
          `nothing to ${verb} (pass --run <id>; \$ORCHESTRA_RUN_ID is your run)`,
      );
    // eslint-disable-next-line no-fallthrough
    case 'refused': {
      const auth = hold.runHoldAuthority(ctx.db, runId);
      const may = auth ? [auth.coordinator, ...auth.ancestors] : [];
      ctx.fail(
        `orchestra run ${verb}: refused — run ${JSON.stringify(runId)} can only be ${isHold ? 'held' : 'resumed'} ` +
          `by its coordinator (${auth?.coordinator ?? '?'}) or by a coordinator of an ancestor run ` +
          `(${auth && auth.ancestors.length ? auth.ancestors.join(', ') : 'none'}). ` +
          (actor
            ? `You are ${JSON.stringify(actor)}, who is none of ${may.join(', ')}.`
            : `You have no identity (\$ORCHESTRA_WS_ID unset) — pass --as <handle> to act as one of them.`),
      );
    }
    // eslint-disable-next-line no-fallthrough
    case 'held':
      ctx.out(
        `Run ${runId} is now HELD — liveness will not escalate any member of it ` +
          `(undo with: orchestra run resume --run ${runId})\n`,
      );
      return;
    case 'already-held': {
      const h = hold.getRunHold(ctx.db, runId);
      ctx.out(
        `Run ${runId} was already held` +
          (h ? ` (since ${new Date(h.heldAt).toISOString()} by ${h.heldBy ?? 'unknown'})` : '') +
          ' — unchanged.\n',
      );
      return;
    }
    case 'resumed':
      ctx.out(`Run ${runId} resumed — liveness escalation is re-enabled for its members.\n`);
      return;
    case 'not-held': {
      // #252: a DESCENDANT run is paused by its ancestor's pause, which `resume` here cannot lift.
      const cover = !isHold ? hold.pause?.coverFor(ctx.db, runId) : null;
      ctx.out(
        `Run ${runId} was not held — unchanged.\n` +
          (cover
            ? `It is still PAUSED by run ${cover.runId} — lift that one: orchestra run resume --run ${cover.runId}\n`
            : ''),
      );
      return;
    }
  }
}

/** `ResumeEntry` WITHOUT the in-process `human` option (src/main/pause-ui.ts only): a CLI verb cannot pass it — the type says so (enumerated by pause-gates-wiring.test.ts). */
export type CliResumeEntry = (db: BusDb, carrierRunId: string, actor: string | null, opts?: Omit<NonNullable<Parameters<ResumeEntry>[3]>, 'human'>) => ResumeOutcome;

/** The pause seams `run pause|resume` take (injected like the hold's, so the verb unit-tests
 *  without a process). Production passes src/main/bus-pause.ts. */
export interface RunPauseDeps {
  setRunPause: (db: BusDb, runId: string, pause: boolean, actor: string | null, mode?: PauseMode) => RunPauseOutcome;
  getRunPause: (db: BusDb, runId: string) => RunPauseInfo | null;
  /** The pause (if any) that still GATES `runId` through an ancestor — the SAME live-tree walk the host gates use (follow-up: the
   *  write-once `runs.parent_run_id` misses a run re-parented after creation). Production: src/cli/index.ts `coverFor`. */
  coverFor: (db: BusDb, runId: string) => RunPauseInfo | null;
  /** #255 — the structured Reprise seams (src/main/bus-pause.ts / pause-resume.ts). Absent = the pre-wave-E plain lift (`setRunPause(…, false)`). */
  beginResume?: CliResumeEntry;
  resumeView?: (db: BusDb, runId: string) => ResumeStatusView | null;
  releaseMembers?: (db: BusDb, carrierRunId: string, actor: string, targets: readonly string[] | 'all') => ReleaseResult;
  confirmResume?: (db: BusDb, wsId: string) => ConfirmResumeResult;
  /** The RESUMING carrier governing `runId` through the live tree (or its roster), regardless of who is already released. */
  resumingCarrier?: (db: BusDb, runId: string) => string | null;
  /** #292 — does this carrier still owe a container restart (the Pause stopped attributed containers)? Then the host restarts them FIRST and releases the coordinators right after. */
  containersOwed?: (db: BusDb, carrierRunId: string) => boolean;
}

/**
 * `orchestra run pause [--hard] [--run <id>]` (#252/#254, ADR 0003) — put the run (and every descendant
 * run) in a PAUSE DURE (`--hard`) or a PAUSE DOUCE (default: members get 3 min to finish, commit, push and confirm;
 * the host then takes the stragglers to Pause dure). Same authority + fencing as `run hold` (the run's coordinator or an
 * ancestor run's coordinator; a worker is refused; `--as <handle>` acts as one of them — the human
 * path). Durable on the bus, store-less (works with the app down), idempotent, and REFUSED — never
 * accepted-and-inert — while the run's FROZEN `pause` switch is OFF. The host then enforces it:
 * no réveil / new turn / spawn into the run, liveness silenced; a member's composer prompt from a
 * HUMAN stays allowed and does NOT lift it. `run resume` lifts it (see `verbRunHold`).
 */
export function verbRunPause(
  ctx: BusVerbCtx,
  deps: RunPauseDeps & {
    runHoldAuthority: (db: BusDb, runId: string) => { coordinator: string; ancestors: string[] } | null;
  },
  runId: string,
  mode: PauseMode = 'hard',
): void {
  const actor = ctx.id.handle.trim() || null;
  const outcome = fenced(ctx, 'run-pause', () => deps.setRunPause(ctx.db, runId, true, actor, mode));
  switch (outcome) {
    case 'no-run':
      ctx.fail(
        `orchestra run pause: run ${JSON.stringify(runId)} has no row in the bus 'runs' table — ` +
          `nothing to pause (pass --run <id>; \$ORCHESTRA_RUN_ID is your run)`,
      );
    // eslint-disable-next-line no-fallthrough
    case 'refused': {
      const auth = deps.runHoldAuthority(ctx.db, runId);
      const may = auth ? [auth.coordinator, ...auth.ancestors] : [];
      ctx.fail(
        `orchestra run pause: refused — run ${JSON.stringify(runId)} can only be paused ` +
          `by its coordinator (${auth?.coordinator ?? '?'}) or by a coordinator of an ancestor run ` +
          `(${auth && auth.ancestors.length ? auth.ancestors.join(', ') : 'none'}). ` +
          (actor
            ? `You are ${JSON.stringify(actor)}, who is none of ${may.join(', ')}.`
            : `You have no identity (\$ORCHESTRA_WS_ID unset) — pass --as <handle> to act as one of them.`),
      );
    }
    // eslint-disable-next-line no-fallthrough
    case 'switch-off':
      ctx.fail(
        `orchestra run pause: the 'pause' switch is OFF for run ${JSON.stringify(runId)} (frozen at its wave start) — ` +
          `nothing paused. Turn 'Pause' on in Settings → Fleet bus switches and start a new wave ` +
          `(or \`orchestra run refreeze --run ${runId}\` for a mission run).`,
      );
    // eslint-disable-next-line no-fallthrough
    case 'paused':
      if (mode === 'soft') {
        ctx.out(
          `Run ${runId} is now in PAUSE DOUCE — no réveil, no new turn, no spawn into it (refused with "run en pause"), liveness silenced; ` +
            `the same holds for every descendant run. Each member with a turn running is told to finish its command, commit+push and run ` +
            `\`orchestra run confirm pause\`; idle members are confirmed by the host. At ${SOFT_PAUSE_DEADLINE_MS / 60_000} min — or as soon as everyone ` +
            `confirmed — the host takes over (Pause dure: snapshot to refs/orchestra/pause/…, interrupt, kill). Watch: orchestra bus status / run status. ` +
            `A prompt a HUMAN types in a member's composer is still allowed and does NOT lift the pause. Lift with: orchestra run resume --run ${runId}\n`,
        );
        return;
      }
      ctx.out(
        `Run ${runId} is now PAUSED (hard) — no réveil, no new turn, no spawn into it (refused with ` +
          `"run en pause"), liveness silenced; the same holds for every descendant run. ` +
          `A prompt a HUMAN types in a member's composer is still allowed and does NOT lift the pause. ` +
          `Lift with: orchestra run resume --run ${runId}\n`,
      );
      return;
    case 'escalated':
      ctx.out(
        `Run ${runId} was in a Pause douce — escalated to PAUSE DURE now: the host takes every member that has not confirmed ` +
          `(snapshot to refs/orchestra/pause/…, interrupt, kill). Watch: orchestra run status. Lift with: orchestra run resume --run ${runId}\n`,
      );
      return;
    case 'already-paused': {
      const p = deps.getRunPause(ctx.db, runId);
      ctx.out(
        `Run ${runId} was already paused` +
          (p ? ` (since ${new Date(p.pausedAt).toISOString()} by ${actorText(p.pausedBy) ?? 'unknown'})` : '') +
          ' — unchanged.\n',
      );
      return;
    }
    default:
      // 'lifted' / 'not-paused' cannot come back from a pause write.
      ctx.fail(`orchestra run pause: unexpected outcome ${outcome}`);
  }
}

/** The member-side seam of `orchestra run confirm pause` (#254): resolves the caller's carrier (live-tree walk, like `run resume`) and records its accusé. */
export interface RunConfirmPauseDeps {
  confirmPause: (db: BusDb, who: string) => { outcome: ConfirmPauseOutcome; view: PauseStatusView | null; carrierRunId: string | null };
  /** Drop the member's undelivered pause order (the tool-result hook would now inject a stale one). Best effort. */
  dropOrder?: (who: string) => void;
}

/**
 * `orchestra run confirm pause` (#254) — the member's PAUSE ACCUSÉ: "my running command is finished, my work is committed and pushed".
 * Identity = `$ORCHESTRA_WS_ID` / `--as` (caller-asserted, like every bus verb); store-less. Idempotent: the first accusé keeps its time.
 * Never refused for a missing pause — it says so (a late confirm after the lift is harmless).
 */
export function verbRunConfirmPause(ctx: BusVerbCtx, deps: RunConfirmPauseDeps): void {
  const who = ctx.id.handle.trim();
  if (!who) ctx.fail('orchestra run confirm pause: you have no identity ($ORCHESTRA_WS_ID unset) — pass --as <your workspace id>');
  const r = deps.confirmPause(ctx.db, who);
  try {
    deps.dropOrder?.(who);
  } catch {
    /* best effort */
  }
  if (r.outcome === 'not-a-member') {
    ctx.fail(
      `orchestra run confirm pause: ${JSON.stringify(who)} is not a member of run ${r.carrierRunId}'s pause roster — nothing recorded ` +
        `(a pause accusé is a member's own: identity = $ORCHESTRA_WS_ID, in the paused run's tree)`,
    );
  }
  if (r.outcome === 'not-paused') {
    ctx.out(`No active pause covers ${who} — nothing to confirm (the pause was lifted, or its 'pause' switch is OFF).\n`);
    return;
  }
  const line = r.view ? renderPauseRosterLine(r.view.summary) : '';
  ctx.out(
    (r.outcome === 'confirmed' ? `Pause accusée for ${who} on run ${r.carrierRunId}.` : `Pause already confirmed for ${who} on run ${r.carrierRunId} — unchanged.`) +
      (line ? ` ${line}.` : '') +
      ` Stop here: start no new command; the host takes it from now. Reprise is the coordinator's call (never automatic).\n`,
  );
}

/**
 * `orchestra run release <ws>… | --all [--run <id>]` (#255) — during a Reprise, a COORDINATOR releases members of its wave: each is unblocked
 * (the gate) and sent its Consigne de reprise as a `reprise` bus row built from its Bilan de pause. Authority = the coordinator of the member's run
 * or of an ancestor run; the host already released the coordinators themselves. Store-less. `carrierRunId` = the RESUMING carrier the caller's run
 * falls under (resolved by the caller through the live tree). `--all` releases only the unreleased members of the caller's OWN run (a worker of a run below it is named as `below`, left to its own OPS or an explicit id).
 */
export function verbRunRelease(
  ctx: BusVerbCtx,
  deps: Pick<RunPauseDeps, 'releaseMembers' | 'coverFor'>,
  carrierRunId: string | null,
  runId: string,
  targets: readonly string[] | 'all',
): void {
  const actor = ctx.id.handle.trim();
  if (!actor) ctx.fail(`orchestra run release: you have no identity ($ORCHESTRA_WS_ID unset) — pass --as <handle> (a coordinator)`);
  if (!deps.releaseMembers) ctx.fail('orchestra run release: not available in this build');
  if (!carrierRunId) {
    ctx.fail(
      `orchestra run release: run ${JSON.stringify(runId)} is not under a RESUMING pause — nothing to release ` +
        `(a run is released after \`orchestra run resume\`; \`orchestra run status --run ${runId}\` says where it stands)`,
    );
  }
  const res = fenced(ctx, 'run-release', () => deps.releaseMembers!(ctx.db, carrierRunId, actor, targets));
  if (res.error === 'no-run') ctx.fail(`orchestra run release: run ${JSON.stringify(carrierRunId)} has no row in the bus 'runs' table`);
  if (res.error === 'not-paused') ctx.fail(`orchestra run release: run ${carrierRunId} is not paused — nothing to release`);
  if (res.error === 'not-resuming') {
    ctx.fail(`orchestra run release: run ${carrierRunId} is still PAUSED, not resuming — start the Reprise first: orchestra run resume --run ${carrierRunId}`);
  }
  const lines: string[] = [];
  let failAfter: string | null = null;
  if (res.released.length) {
    lines.push(`Released ${res.released.length} member(s): ${res.released.join(', ')} — each was sent its Consigne de reprise (bus kind 'reprise') and may start again.`);
  }
  if (res.already.length) lines.push(`Already released: ${res.already.join(', ')}.`);
  if (res.finished) {
    const cover = deps.coverFor?.(ctx.db, carrierRunId);
    lines.push(
      cover && cover.runId !== carrierRunId
        ? `Run ${carrierRunId}: every member is released — its own pause is LIFTED, but it is still PAUSED by run ${cover.runId} — lift that one: orchestra run resume --run ${cover.runId}`
        : `Run ${carrierRunId}: every member is released — the pause is LIFTED, the run is ACTIVE. Track the accusés: orchestra bus status.`,
    );
  }
  else if (res.released.length === 0 && targets === 'all' && res.refused.length === 0 && res.below.length === 0) lines.push('Nothing left for you to release.');
  if (res.below.length) {
    lines.push(
      `${res.below.length} member(s) belong to a run BELOW yours — \`--all\` leaves them to their own coordinator (or release them by explicit id): ${res.below.slice(0, 10).join(', ')}${res.below.length > 10 ? `, +${res.below.length - 10} more` : ''}`,
    );
  }
  if (res.refused.length) {
    const msg =
      `${res.refused.length} member(s) belong to another coordinator's wave — not released: ` +
      res.refused.slice(0, 10).map((r) => `${r.wsId} (may be released by ${r.mayBe.join(' / ') || 'nobody'})`).join('; ') +
      (res.refused.length > 10 ? `; +${res.refused.length - 10} more` : '');
    if (targets === 'all') lines.push(msg);
    else failAfter = `orchestra run release: ${actor} may not release them — ${msg}`;
  }
  if (res.unknown.length) {
    const unknownMsg = `orchestra run release: no member of the Reprise of run ${carrierRunId} matches: ${res.unknown.join(', ')} (full ids, or a unique prefix of ≥ 6 characters; \`orchestra run status --run ${carrierRunId}\` lists them)`;
    failAfter = failAfter ? `${failAfter}\n${unknownMsg}` : unknownMsg; // never let one failure hide the other
  }
  // what WAS released is committed: say so BEFORE failing (a partial release must never read as "nothing happened")
  if (lines.length) ctx.out(`${lines.join('\n')}\n`);
  if (failAfter) ctx.fail(failAfter);
}

/**
 * `orchestra run confirm reprise` (#255) — the member's reprise accusé: recorded on the roster of every Reprise that released it. Tracking only
 * (`orchestra bus-status` "N/M repris — manquent : …"); it gates nothing. Store-less; keyed on the caller's workspace id, so it also works after
 * the run went active (the last worker confirms once its coordinator released it).
 */
export function verbRunConfirmResume(ctx: BusVerbCtx, deps: Pick<RunPauseDeps, 'confirmResume'>): void {
  const who = ctx.id.handle.trim();
  if (!who) ctx.fail(`orchestra run confirm reprise: you have no identity ($ORCHESTRA_WS_ID unset) — pass --as <handle>`);
  if (!deps.confirmResume) ctx.fail('orchestra run confirm reprise: not available in this build');
  const res = deps.confirmResume(ctx.db, who);
  if (res.confirmed.length) {
    ctx.out(`Reprise accusé recorded for ${who} (${res.confirmed.map((c) => `run ${c.runId}`).join(', ')}).\n`);
    return;
  }
  if (res.already.length) {
    ctx.out(`Your reprise accusé was already recorded (${res.already.map((c) => `run ${c.runId}`).join(', ')}) — unchanged.\n`);
    return;
  }
  if (res.notReleased.length) {
    ctx.fail(
      `orchestra run confirm reprise: you are not released yet (run ${res.notReleased.map((c) => c.runId).join(', ')}) — ` +
        `your coordinator releases you with \`orchestra run release\`; wait for your Consigne de reprise`,
    );
  }
  ctx.fail(`orchestra run confirm reprise: ${who} is in no Reprise roster — nothing to confirm (no fleet Pause covered you, or it was lifted another way)`);
}
