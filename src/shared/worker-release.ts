// Congé (#350, ADR 0018): a launcher releases its finished worker; the host archives it between turns. Pure rules only.
import { namedAtSpawn } from './naming-policy.ts';
import type { Workspace } from './types.ts';

/** Did an AGENT spawn this workspace? Read off its naming marks; `parentId` is no proof (a human can attach one). Unknown = false. */
export function isAgentSpawned(ws: Pick<Workspace, 'namedByParent' | 'namedByRename' | 'spawnRole' | 'formerBranch'>): boolean {
  if (!namedAtSpawn(ws)) return false;
  return !!ws.spawnRole || !ws.formerBranch; // pre-#489 record that was renamed: cannot tell who pinned it → unknown
}

export type WorkerReleaseLookup = (id: string) => Workspace | undefined;

/** The workspace whose Congé this is: the worker's live parent. */
export function launcherOf(ws: Workspace, lookup: WorkerReleaseLookup): Workspace | undefined {
  const p = ws.parentId && ws.parentId !== ws.id ? lookup(ws.parentId) : undefined;
  return p && !p.archived ? p : undefined;
}

/** Why `ws` cannot be given a Congé, or null. The ONE eligibility rule. */
export function workerReleaseRefusal(ws: Workspace | undefined, lookup: WorkerReleaseLookup): string | null {
  if (!ws) return 'unknown workspace';
  if (ws.host) return `${ws.branch} is a sandbox agent — a Congé covers local workers only`;
  if (!isAgentSpawned(ws)) return `${ws.branch} was not spawned by an agent — a Congé covers spawned workers only (archive it: orchestra workspace archive ${ws.id})`;
  if (ws.parentId && lookup(ws.parentId)?.noAgent === true) return `${ws.branch} is a member of a Boucle — its Boucle releases it when the run ends`;
  if (!launcherOf(ws, lookup)) return `${ws.branch} has no live launcher (detached, or its parent is archived or gone) — a Congé needs one`;
  if (ws.archived) return `${ws.branch} is already archived`;
  return null;
}

/** The turn is in flight (or about to be): the Congé waits. `waiting` = blocked on the user, mid-turn. */
export function inTurn(ws: Pick<Workspace, 'status' | 'sdkPendingPrompts'>): boolean {
  return ws.status === 'running' || ws.status === 'waiting' || !!ws.sdkPendingPrompts?.length;
}

/** Every non-archived workspace below `id` (the archive covers them). */
export function liveDescendants(id: string, all: readonly Workspace[]): Workspace[] {
  const out: Workspace[] = [];
  const seen = new Set([id]);
  const queue = [id];
  for (let i = 0; i < queue.length; i++) {
    for (const w of all) {
      if (w.parentId !== queue[i] || seen.has(w.id)) continue;
      seen.add(w.id);
      queue.push(w.id);
      if (!w.archived) out.push(w);
    }
  }
  return out;
}
