// ADR 0021 — the Remote machines of this install: `<ORCHESTRA_HOME>/machines.json`, written by the host (`orchestra machine …`), read by the app.
// Its own file: an older build never reads it, the store is untouched. Pure node.
import fs from 'node:fs';
import path from 'node:path';
import { machineProblem, type Machine } from '../shared/machines.ts';

export const MACHINES_FILE = 'machines.json';

/** The valid machines of the file; none when it is absent or unreadable. */
export function readMachines(home: string): Machine[] {
  try {
    const list = (JSON.parse(fs.readFileSync(path.join(home, MACHINES_FILE), 'utf8')) as { machines?: unknown }).machines;
    return Array.isArray(list) ? (list as Machine[]).filter((m) => m && !machineProblem(m)) : [];
  } catch {
    return [];
  }
}

/** The list a change starts from. A file that cannot be read as it is, is never written over: its other entries would be lost. */
function readForWrite(home: string): Machine[] {
  const file = path.join(home, MACHINES_FILE);
  if (!fs.existsSync(file)) return [];
  let list: unknown;
  try {
    list = (JSON.parse(fs.readFileSync(file, 'utf8')) as { machines?: unknown }).machines;
  } catch {
    /* said below */
  }
  if (!Array.isArray(list) || list.some((m) => !m || machineProblem(m as Machine))) throw new Error(`${file} is not a valid machine list: fix it or delete it, then run this again`);
  return list as Machine[];
}

function write(home: string, machines: Machine[]): void {
  const file = path.join(home, MACHINES_FILE);
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ machines }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

export function addMachine(home: string, name: string, ssh: string, remoteHome?: string | null): Machine[] {
  const machine: Machine = { name, ssh, ...(remoteHome ? { home: remoteHome } : {}) };
  const problem = machineProblem(machine);
  if (problem) throw new Error(problem);
  const list = readForWrite(home);
  if (list.some((m) => m.name === name)) throw new Error(`a machine named « ${name} » exists already`);
  write(home, [...list, machine]);
  return readMachines(home);
}

export function removeMachine(home: string, name: string): Machine[] {
  const list = readForWrite(home);
  if (!list.some((m) => m.name === name)) throw new Error(`no machine named « ${name} »`);
  write(home, list.filter((m) => m.name !== name));
  return readMachines(home);
}
