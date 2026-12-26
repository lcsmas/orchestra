// #904 (CLI 1/10, ADR 0016) — `POST /call` `{id, key, method, args, target?}`: the ONE route the generated `orchestra <noun> <verb>` grammar posts to.
// The host (never the CLI) resolves the caller ({id,key} vs the session-key registry, ADR 0008) and the target (id / branch / handle), checks the method is a
// CLI_REGISTRY entry, validates the args against the entry, calls the existing handler table (`apiHandlers`), and journals every WRITE (c-journal).
// Authority: any caller acts as the human — the two later refusals (self-approval, secret in argv) are added by their tickets at the `// REFUSALS` seam.
import { asAgentCall } from './call-author.ts';
import { registryEntryForMethod, type CliArg, type CliRegistryEntry } from '../shared/cli-registry.ts';
import { thrownIsRefusal } from '../shared/feature-report.ts';
import { resolveWorkspaceRef, type WorkspaceRefCandidate } from '../shared/workspace-ref.ts';
import { refuseAgentReadNow } from './cli-self-approval.ts';

export interface CallRefusalCtx { callerWs: string; target: string | null; method: string; entry: CliRegistryEntry; args: readonly unknown[] }
export type CallRefusal = (ctx: CallRefusalCtx) => string | null | Promise<string | null>;
const registeredRefusals: CallRefusal[] = [];
/** A method whose call is NOT the plain handler call (#897: `answerForHuman` adapts the CLI words and refuses self-approval before calling the window's handler). Returns null = not mine. An `{ok:false}` is journaled `refused` with its error. */
export type CallOverride = (ctx: CallRefusalCtx) => Promise<{ ok: true; result: unknown } | { ok: false; error: string } | null> | { ok: true; result: unknown } | { ok: false; error: string } | null;
const registeredOverrides: CallOverride[] = [];
/** The first override that answers (non-null) runs INSTEAD of the host handler; `callerWs` is '' only for a human (no workspace identity sent — an unresolved agent identity never reaches here). */
export function registerCallOverride(o: CallOverride): void {
  registeredOverrides.push(o);
}
/** A later ticket's refusal (e.g. #897's `answerForHuman` for agentSdkPermissionReply / agentSdkAnswerableReply); runs on EVERY `/call`, after the caller + target are resolved. */
export function registerCallRefusal(r: CallRefusal): void {
  registeredRefusals.push(r);
}

/** `failed` = the handler broke, as opposed to a call that was refused (#1045 counts them apart). */
export type CallReply = { ok: true; result: unknown } | { ok: false; error: string; failed?: true };

export interface CallRouteDeps {
  verify(id: string, key: string): 'ok' | 'superseded' | 'unregistered';
  /** Every workspace, archived ones included (`unarchive` names one). */
  workspaces(): readonly WorkspaceRefCandidate[];
  /** The host handler of a method (the table's or a registrar's, host-method-table.ts). */
  handlerFor(method: string): ((...a: unknown[]) => unknown) | undefined;
  /** The refusals of later tickets (self-approval #897, secret in argv): a reason = the call is refused, nothing runs. `callerWs` is '' ONLY for a human's shell (no workspace identity sent). */
  refusals?: readonly CallRefusal[];
  overrides?: readonly CallOverride[];
  journal(line: { at: number; caller: string | null; method: string; target: string | null; outcome: 'ok' | 'refused'; reason?: string }): void;
  now(): number;
  warn?(msg: string, err?: unknown): void;
}

const describe = (a: CliArg): string => `<${a.name}> (${a.type})`;

/** args (without the target) → the handler's argument list; resolves `workspace` / `workspace[]` args host-side. */
function buildArgs(entry: CliRegistryEntry, target: string | undefined, rawArgs: unknown[], cands: readonly WorkspaceRefCandidate[]): { ok: true; args: unknown[]; targetId: string | null } | { ok: false; error: string; targetId: string | null } {
  let targetId: string | null = null;
  const out: unknown[] = [];
  const rest = entry.targetRequired ? entry.args.slice(1) : entry.args;
  if (entry.targetRequired) {
    if (typeof target !== 'string' || !target.trim()) return { ok: false, error: `${entry.noun} ${entry.verb} needs a target (a workspace id, branch name or handle) — it never defaults to the caller`, targetId };
    const r = resolveWorkspaceRef(target, cands);
    if (!r.ok) return { ok: false, error: r.error, targetId: target.trim() };
    targetId = r.id;
    out.push(r.id);
  } else if (target !== undefined && target !== null) {
    return { ok: false, error: `${entry.noun} ${entry.verb} takes no target`, targetId };
  }
  if (rawArgs.length > rest.length) return { ok: false, error: `${entry.noun} ${entry.verb}: ${rawArgs.length} arguments given, at most ${rest.length} accepted`, targetId };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const v = rawArgs[i];
    if (v === undefined || v === null) {
      if (a.required) return { ok: false, error: `${entry.noun} ${entry.verb}: ${describe(a)} is required`, targetId };
      out.push(a.default !== undefined ? a.default : null);
      continue;
    }
    switch (a.type) {
      case 'string':
        if (typeof v !== 'string') return { ok: false, error: `${entry.noun} ${entry.verb}: ${describe(a)} must be a string`, targetId };
        out.push(v);
        break;
      case 'number':
        if (typeof v !== 'number' || !Number.isFinite(v)) return { ok: false, error: `${entry.noun} ${entry.verb}: ${describe(a)} must be a number`, targetId };
        out.push(v);
        break;
      case 'boolean':
        if (typeof v !== 'boolean') return { ok: false, error: `${entry.noun} ${entry.verb}: ${describe(a)} must be true or false`, targetId };
        out.push(v);
        break;
      case 'json':
        out.push(v);
        break;
      case 'string[]':
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return { ok: false, error: `${entry.noun} ${entry.verb}: ${describe(a)} must be a list of strings`, targetId };
        out.push(v);
        break;
      case 'workspace': {
        if (typeof v !== 'string') return { ok: false, error: `${entry.noun} ${entry.verb}: ${describe(a)} must be a workspace id, branch name or handle`, targetId };
        const r = resolveWorkspaceRef(v, cands);
        if (!r.ok) return { ok: false, error: `${entry.noun} ${entry.verb}: ${a.name}: ${r.error}`, targetId };
        out.push(r.id);
        break;
      }
      case 'workspace[]': {
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return { ok: false, error: `${entry.noun} ${entry.verb}: ${describe(a)} must be a list of workspaces`, targetId };
        const ids: string[] = [];
        for (const x of v as string[]) {
          const r = resolveWorkspaceRef(x, cands);
          if (!r.ok) return { ok: false, error: `${entry.noun} ${entry.verb}: ${a.name}: ${r.error}`, targetId };
          ids.push(r.id);
        }
        out.push(ids);
        break;
      }
    }
  }
  return { ok: true, args: out, targetId };
}

/** The reason when a handler's RESULT says it did not do what was asked, else null. */
export function reportedFailure(result: unknown): string | null {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const r = result as { ok?: unknown; reason?: unknown; error?: unknown; released?: unknown; remaining?: unknown };
  const left = typeof r.remaining === 'number' ? ` (${r.remaining} remaining)` : '';
  if (r.ok === false) return `${typeof r.reason === 'string' ? r.reason : typeof r.error === 'string' ? r.error : 'refused by the host'}${left}`;
  if (typeof r.error === 'string' && r.error) return `${typeof r.released === 'number' ? `released ${r.released}, then stopped: ` : ''}${r.error}${left}`;
  return null;
}

/** The route's logic over injected deps (the product wires the real ones in `dispatchCallRequest`; call-route-host.test.ts and the rig drive both). */
export async function callRouteReply(msg: Record<string, unknown>, deps: CallRouteDeps): Promise<CallReply> {
  const method = typeof msg.method === 'string' ? msg.method : '';
  const entry = registryEntryForMethod(method);
  if (!entry) return { ok: false, error: `unknown method "${method}" — not a CLI registry entry (orchestra --help lists the grammar)` };

  let caller: string | null = null;
  let target: string | null = null;
  const finish = (reply: CallReply, targetId: string | null): CallReply => {
    // c-journal: EVERY write leaves exactly one line, ok or refused; a read leaves none. A journal that cannot be written is logged, never silent.
    if (entry.writes) {
      try {
        deps.journal({ at: deps.now(), caller, method, target: targetId ?? target, outcome: reply.ok ? 'ok' : 'refused', ...(reply.ok ? {} : { reason: reply.error }) });
      } catch (e) {
        deps.warn?.(`call journal write failed for ${method}`, e);
      }
    }
    return reply;
  };

  // Caller: resolved by the HOST. A call with NO workspace identity at all (a human's shell) has no caller; a call that sends an id and/or a key the host cannot vouch for
  // (an agent session whose identity is unresolved) is REFUSED — never treated as the human (#897 point: the self-approval check keys on this).
  const id = typeof msg.id === 'string' ? msg.id.trim() : '';
  const key = typeof msg.key === 'string' ? msg.key.trim() : '';
  if (id || key) {
    if (!id || !key) return finish({ ok: false, error: 'the host cannot vouch for this session (workspace id and session key must come together) — restart the workspace session' }, null);
    const verdict = deps.verify(id, key);
    if (verdict === 'superseded') return finish({ ok: false, error: 'this session was replaced by a newer one for the same workspace' }, null);
    if (verdict !== 'ok') return finish({ ok: false, error: 'the host cannot vouch for this session — restart the workspace session' }, null);
    caller = id;
  }

  const rawArgs = msg.args === undefined ? [] : msg.args;
  if (!Array.isArray(rawArgs)) return finish({ ok: false, error: 'args must be a list' }, null);
  const built = buildArgs(entry, typeof msg.target === 'string' ? msg.target : undefined, rawArgs, deps.workspaces());
  if (!built.ok) return finish({ ok: false, error: built.error }, built.targetId);
  target = built.targetId;

  // REFUSALS: the self-approval and secret-in-argv checks of later tickets run here, over `caller` ('' = a human), `target` and `entry`.
  for (const refuse of deps.refusals ?? []) {
    const why = await refuse({ callerWs: caller ?? '', target, method, entry, args: built.args });
    if (why) return finish({ ok: false, error: why }, target);
  }

  for (const override of deps.overrides ?? []) {
    const out = await override({ callerWs: caller ?? '', target, method, entry, args: built.args });
    if (!out) continue;
    return out.ok ? finish({ ok: true, result: out.result === undefined ? null : JSON.parse(JSON.stringify(out.result)) }, target) : finish({ ok: false, error: out.error }, target);
  }

  const handler = deps.handlerFor(method);
  if (typeof handler !== 'function') return finish({ ok: false, error: `the host has no handler for ${method}` }, target);
  try {
    const result = await (caller ? asAgentCall(() => handler(...built.args)) : handler(...built.args));
    // A handler that REPORTS a failure instead of throwing (the inbox actions: `{ok:false, reason}`, `{released, remaining, error}`) is a refusal — exit non-zero, a `refused` journal line.
    const failure = reportedFailure(result);
    if (failure) return finish({ ok: false, error: failure }, target);
    return finish({ ok: true, result: result === undefined ? null : JSON.parse(JSON.stringify(result)) }, target);
  } catch (e) {
    return finish({ ok: false, error: e instanceof Error ? e.message : String(e), ...(thrownIsRefusal(e) ? {} : { failed: true as const }) }, target);
  }
}

/** The `/call` route body → reply, over the real session-key registry, store, handler table and journal. */
export async function dispatchCallRequest(msg: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  // Lazy: api-handlers imports hooks-server (which imports this module).
  const [{ apiHandlers }, { workerReleaseCallOverride }, { sdkLiveAnswerables }, { answerCallOverride }, { resolveHostHandler }, { sessionKeys }, { store }, { appendCallJournal }, { log }] = await Promise.all([
    import('./api-handlers.ts'),
    import('./worker-release.ts'),
    import('./agent-sdk.ts'),
    import('./cli-answer.ts'),
    import('./host-method-table.ts'),
    import('./session-identity-host.ts'),
    import('./store.ts'),
    import('./call-journal.ts'),
    import('./logger.ts'),
  ]);
  return callRouteReply(msg, {
    verify: (id, key) => sessionKeys().verify(id, key),
    workspaces: () => store.workspaces,
    handlerFor: (m) => resolveHostHandler(m, apiHandlers as unknown as Record<string, unknown>),
    refusals: [refuseAgentReadNow, ...registeredRefusals],
    overrides: [...registeredOverrides, workerReleaseCallOverride, answerCallOverride({ liveOf: sdkLiveAnswerables, handlers: apiHandlers })], // #897: answering for the human
    journal: appendCallJournal,
    now: () => Date.now(),
    warn: (m, e) => log.warn(m, e),
  });
}
