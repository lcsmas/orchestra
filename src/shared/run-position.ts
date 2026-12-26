// #432 — the ONE module that decides which run an agent is in and who coordinates it (ADR 0012).
// Platform-free (no Electron, no store): main, the CLI and the renderer import it. Only this file may
// read `ownsRun` / `delegates` to decide run membership or coordination — the
// grep gate `scripts/check-run-position-single-reader.mjs` enforces it. #434 changed the BODIES (a plain parent owns a
// run; membership = the DIRECT parent), never the four frozen signatures (ledger #443 §Frozen interface).
// "Who coordinates ws" is `coordinatorOf` — the five parentId-only picks (liveness roster, watchdog, vague roster,
// admission-wake, naming-migration) read it; the gate pins their files to it.

/** The minimal workspace shape the walks need: id, optional parent, and the two ownership fields. */
export interface RunNode {
  id: string;
  parentId?: string;
  /** A session told to delegate its work to agents it spawns (`Workspace.delegates`). */
  delegates?: boolean;
  /** #434 — this workspace OWNS a run (persisted: set at its first spawn and by the app-start migration of an older store). */
  ownsRun?: boolean;
}
export type RunLookup = (id: string) => RunNode | undefined;

/** Started with the brief to delegate (ADR 0020: an option of a scratch session, not a kind). Read where the behaviour follows
 *  that brief: the opening brief itself, the standing-role sentinel, owning a run before the first spawn. */
export function isDelegating(ws: Pick<RunNode, 'delegates'>): boolean {
  return ws.delegates === true;
}

/** #434 — does `ws` OWN a run, i.e. coordinate it? A top-level workspace owns its mission from birth (#433); a workspace
 *  with a parent owns a vague from its first spawn (`ownsRun`, persisted); a delegating session always. The old capability flag
 *  and its promote/demote verbs are gone (#440): roles follow position, and an older store is migrated into `ownsRun` at app start. */
export function coordinates(ws: Pick<RunNode, 'delegates' | 'parentId' | 'ownsRun'>): boolean {
  return isDelegating(ws) || ws.ownsRun === true || !ws.parentId;
}

/** The run id `ws`'s bus address belongs to: the run it OWNS (its own id), else its DIRECT parent's run (= the parent's id —
 *  a parent always owns the run its child is a member of). A workspace with no resolvable parent is its own run. Never throws. */
export function runIdOf(ws: RunNode, lookup: RunLookup): string {
  if (coordinates(ws)) return ws.id;
  const parent = ws.parentId ? lookup(ws.parentId) : undefined;
  return parent && parent.id !== ws.id ? parent.id : ws.id;
}

/** #434 — WHO coordinates `ws`: the owner of the run `ws` is a MEMBER of = its resolved direct parent; undefined for a
 *  top-level workspace (it answers to the human) or a dangling parent link. The ONE answer to "who do I escalate to /
 *  report to" — liveness, watchdog, vague roster, admission, naming hold all read it. */
export function coordinatorOf<T extends RunNode>(ws: RunNode, lookup: (id: string) => T | undefined): T | undefined {
  const parent = ws.parentId ? lookup(ws.parentId) : undefined;
  return parent && parent.id !== ws.id ? parent : undefined;
}

/** #434 — the run `ws` is a MEMBER of (the run it reports into), distinct from the one it owns: its direct parent's run. */
export function memberRunOf(ws: RunNode, lookup: RunLookup): string | null {
  return coordinatorOf(ws, lookup)?.id ?? null;
}

/** Parent-run pointer for a run owned by `ws` = the run `ws` is a member of (its direct parent's). `implicit` = that parent
 *  neither coordinates nor anchors a row yet (a pre-#434 plain parent): the caller gives it a mission row (#221). */
export function parentRunOf(
  ws: RunNode,
  lookup: RunLookup,
  anchorsRun?: (id: string) => boolean,
): { id: string | null; implicit: boolean } {
  const parent = coordinatorOf(ws, lookup);
  return parent ? { id: parent.id, implicit: !(coordinates(parent) || anchorsRun?.(parent.id)) } : { id: null, implicit: false };
}

/** #433 — top-level = no resolvable parent (none set, or a dangling link after a delete): it owns a mission from birth. */
export function isTopLevel(ws: Pick<RunNode, 'parentId'>, lookup: RunLookup): boolean {
  return !ws.parentId || !lookup(ws.parentId);
}

/** #440 — the ROLE of `ws` by POSITION in the tree (never by a flag): LEAD = no (resolvable) parent; OPS = has a parent and owns a run;
 *  worker = has a parent and owns none. The ONE answer `orchestra whoami` prints. */
export type RolePosition = 'LEAD' | 'OPS' | 'worker';
export function roleOf(ws: RunNode, lookup: RunLookup): RolePosition {
  if (isTopLevel(ws, lookup)) return 'LEAD';
  return coordinates(ws) ? 'OPS' : 'worker';
}

/** The nearest coordinating (or run-anchoring) ancestor id strictly above `ws`, or null — `parentRunOf` WITHOUT the implicit
 *  fallback: since #434 only the DIRECT parent counts. */
export function ancestorCoordinatorId(ws: RunNode, lookup: RunLookup, anchorsRun?: (id: string) => boolean): string | null {
  const p = parentRunOf(ws, lookup, anchorsRun);
  return p.implicit ? null : p.id;
}

/** #434 — which wording the standing-role reminder takes: a repo-less coordinator ('pure': never implements) or one that owns a
 *  repo checkout and so carries its own commits ('dual', the sentinel content). Every sentinel writer reads it here. */
export function coordinatorRoleOf(ws: { repoPath?: string }): 'pure' | 'dual' {
  return ws.repoPath ? 'dual' : 'pure';
}

/** #440-fu — does the standing-role sentinel (`.orchestra/.orchestrator`, the shell hook gate's cache of "owns a run") belong in `ws`'s worktree?
 *  A delegating session always; otherwise an owner that has children. An owner whose ownership was just dropped (attach of a childless link-only
 *  owner) answers false → the file is CLEARED; an older store's plain parent (children, no file) answers true → the app start WRITES it. */
export function coordinatorSentinelWanted(ws: Pick<RunNode, 'delegates' | 'ownsRun'>, hasChildren: boolean): boolean {
  return isDelegating(ws) || (ws.ownsRun === true && hasChildren);
}

/** The standing-role hook gate (shell): SessionStart reminder + PreToolUse edit guard run only for a
 *  coordinator = the sentinel file exists (written at a delegating session's creation, at an agent's first spawn, and re-checked at app start). */
export const COORDINATOR_SENTINEL_FILE = '.orchestrator';
export const COORDINATOR_HOOK_GATE =
  `sentinel="\${ORCHESTRA_WORKTREE:-.}/.orchestra/${COORDINATOR_SENTINEL_FILE}"\n` +
  `[ -f "\$sentinel" ] || exit 0`;

/** ADR 0020 — a record of the retired `kind: 'orchestrator'` becomes a scratch session that delegates (its adopted repo, if any, is kept).
 *  Called at store load; true = the record changed. */
export function migrateDelegatingKind(ws: { kind?: string; delegates?: boolean; name?: string }): boolean {
  if (ws.kind !== 'orchestrator') return false;
  ws.kind = 'scratch';
  ws.delegates = true;
  if (ws.name) ws.name = ws.name.replace(/^orchestrator · /, 'scratch · ');
  return true;
}
