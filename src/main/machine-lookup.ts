// ADR 0021 — which Remote machine holds a workspace this computer does not: asked of each machine's own CLI over ssh. Used by `attach` / `detach`
// typed with the id (or branch) of a workspace of another machine. Pure node.
import { execFile } from 'node:child_process';
import { hostCliWord, type Machine } from '../shared/machines.ts';
import { SSH_OPTS } from './machine-tunnel.ts';

export interface RemoteWorkspace {
  machine: string;
  id: string;
  branch: string;
}

/** One machine's workspaces, or null when it does not answer. */
export function listOn(machine: Machine, ssh: string = process.env.ORCHESTRA_SSH || 'ssh'): Promise<Array<{ id: string; branch?: string }> | null> {
  const command = `${machine.home ? `ORCHESTRA_HOME='${machine.home}' ` : ''}ORCHESTRA_NO_AUTOSTART=1 ${hostCliWord(machine.home)} workspace list --json`;
  return new Promise((resolve) => {
    execFile(ssh, [...SSH_OPTS, '--', machine.ssh, command], { timeout: 20_000, maxBuffer: 32 << 20 }, (err, stdout) => {
      try {
        const list = err ? null : (JSON.parse(stdout) as unknown);
        resolve(Array.isArray(list) ? (list as Array<{ id: string; branch?: string }>) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** The one workspace of a Remote machine that `ref` (id or branch) names. Throws, saying why, when there is none or several. */
export async function findOnMachines(machines: readonly Machine[], ref: string, ssh?: string): Promise<RemoteWorkspace> {
  const lists = await Promise.all(machines.map(async (m) => ({ m, list: await listOn(m, ssh) })));
  const hits = lists.flatMap(({ m, list }) => (list ?? []).filter((w) => w.id === ref || w.branch === ref).map((w) => ({ machine: m.name, id: w.id, branch: w.branch ?? '' })));
  if (hits.length === 1) return hits[0];
  const silent = lists.filter((l) => !l.list).map((l) => l.m.name);
  if (hits.length) throw new Error(`« ${ref} » names ${hits.length} workspaces (${hits.map((h) => `${h.machine}: ${h.id}`).join(', ')}): use the id`);
  throw new Error(`unknown workspace: ${ref}${silent.length ? ` (not answering: ${silent.join(', ')})` : ''}`);
}
