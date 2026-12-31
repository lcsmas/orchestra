// ADR 0021 — filing a workspace of a Remote machine under one of this computer: the write (`fileUnder`) and what `attach` / `detach` do when the
// ref they are given is not a workspace held here. Nothing is ever written on the other machine. Pure: the host gives the ports (machine-attach.ts).
import type { Machine, MachineChild } from '../shared/machines.ts';
import type { RemoteWorkspace } from './machine-lookup.ts';

const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

export interface AttachDeps {
  machines: () => Machine[];
  links: () => MachineChild[];
  /** A workspace of the Local machine. */
  workspace: (id: string) => { archived?: boolean; branch: string } | undefined;
  /** Is `ref` the branch of a workspace of the Local machine? */
  localBranch: (ref: string) => boolean;
  save: (link: { machine: string; childId: string; parentId: string | null; branch?: string | null }) => MachineChild[];
  find: (machines: Machine[], ref: string) => Promise<RemoteWorkspace>;
}

export function fileUnder(d: AttachDeps, machine: string, childId: string, parentId: string | null, branch?: string | null): MachineChild[] {
  if (parentId) {
    if (!d.machines().some((m) => m.name === machine)) throw new Error(`no machine named « ${machine} »`);
    if (!ID_RE.test(childId) || d.workspace(childId)) throw new Error(`« ${childId} » is not a workspace of another machine`);
    const parent = d.workspace(parentId);
    if (!parent) throw new Error(`unknown parent: ${parentId}`);
    if (parent.archived) throw new Error(`« ${parent.branch} » is archived: unarchive it first`);
  }
  return d.save({ machine, childId, parentId, branch });
}

/** The recorded link `ref` names: by id, else by branch when only one has it. */
export function linkFor(links: readonly MachineChild[], ref: string): MachineChild | undefined {
  const byId = links.find((l) => l.childId === ref);
  if (byId) return byId;
  const byBranch = links.filter((l) => l.branch === ref);
  if (byBranch.length > 1) throw new Error(`« ${ref} » names ${byBranch.length} attached workspaces (${byBranch.map((l) => `${l.machine}: ${l.childId}`).join(', ')}): use the id`);
  return byBranch[0];
}

export async function attachElsewhere(d: AttachDeps, ref: string, parentId: string): Promise<{ ok: boolean; id?: string; parentId?: string | null; branch?: string; error?: string }> {
  const machines = d.machines();
  const unknown = { ok: false, error: `unknown workspace: ${ref}` };
  if (!machines.length) return unknown;
  // the branch of a workspace HERE never reaches over there: these verbs take its id
  if (d.localBranch(ref) && !d.links().some((l) => l.childId === ref)) return unknown;
  try {
    if (!parentId) {
      // taken out from what is recorded here: it works with the machine off
      const link = linkFor(d.links(), ref);
      if (!link) return unknown;
      fileUnder(d, link.machine, link.childId, null);
      return { ok: true, id: link.childId, parentId: null, branch: link.branch };
    }
    const found = await d.find(machines, ref);
    fileUnder(d, found.machine, found.id, parentId, found.branch);
    return { ok: true, id: found.id, parentId, branch: found.branch };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
