// ADR 0021 — filing a workspace of a Remote machine under one of this computer: the host's write (`fileUnder`) and what `attach` / `detach` do
// when the id they are given is not held here. Nothing is ever written on the other machine.
import { store } from './store';
import { orchestraHome, platform } from './platform';
import { readMachines } from './machines-store';
import { readFamily, setFamily } from './machine-family';
import { findOnMachines } from './machine-lookup';
import { MACHINES_CONFIG_CHANNEL } from './machines-app';
import type { MachineChild } from '../shared/machines';

const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

export function fileUnder(machine: string, childId: string, parentId: string | null, branch?: string | null): MachineChild[] {
  const home = orchestraHome();
  if (parentId) {
    if (!readMachines(home).some((m) => m.name === machine)) throw new Error(`no machine named « ${machine} »`);
    if (!ID_RE.test(childId) || store.getWorkspace(childId)) throw new Error(`« ${childId} » is not a workspace of another machine`);
    const parent = store.getWorkspace(parentId);
    if (!parent) throw new Error(`unknown parent: ${parentId}`);
    if (parent.archived) throw new Error(`« ${parent.branch} » is archived: unarchive it first`);
  }
  const links = setFamily(home, { machine, childId, parentId, branch });
  platform.broadcast(MACHINES_CONFIG_CHANNEL);
  return links;
}

export async function attachElsewhere(ref: string, parentId: string): Promise<{ ok: boolean; id?: string; parentId?: string | null; branch?: string; error?: string }> {
  const home = orchestraHome();
  const machines = readMachines(home);
  const unknown = { ok: false, error: `unknown workspace: ${ref}` };
  if (!machines.length) return unknown;
  try {
    if (!parentId) {
      // taken out from what is recorded here: it works with the machine off
      const link = readFamily(home).find((l) => l.childId === ref || l.branch === ref);
      if (!link) return unknown;
      fileUnder(link.machine, link.childId, null);
      return { ok: true, id: link.childId, parentId: null, branch: link.branch };
    }
    const found = await findOnMachines(machines, ref);
    fileUnder(found.machine, found.id, parentId, found.branch);
    return { ok: true, id: found.id, parentId, branch: found.branch };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
