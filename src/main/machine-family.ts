// ADR 0021 — a workspace of a Remote machine launched from a workspace HERE: the link lives on this computer only (`<ORCHESTRA_HOME>/machine-family.json`).
// It is a display fact and a notice address: it gives no authority, the other machine never gets an id of this one, and an older build never reads it.
import fs from 'node:fs';
import path from 'node:path';
import type { MachineChild } from '../shared/machines.ts';

export const FAMILY_FILE = 'machine-family.json';

const valid = (l: unknown): l is MachineChild => {
  const x = l as Partial<MachineChild> | null;
  return !!x && typeof x.machine === 'string' && typeof x.childId === 'string' && typeof x.parentId === 'string' && !!x.machine && !!x.childId && !!x.parentId;
};

/** The recorded links; none when the file is absent or unreadable. */
export function readFamily(home: string): MachineChild[] {
  try {
    const list = (JSON.parse(fs.readFileSync(path.join(home, FAMILY_FILE), 'utf8')) as { links?: unknown }).links;
    return Array.isArray(list) ? list.filter(valid) : [];
  } catch {
    return [];
  }
}

/** Record that `childId` of `machine` sits under `parentId` here, or (`parentId` null) forget it. A file that does not parse is never written over. */
export function setFamily(home: string, link: { machine: string; childId: string; parentId: string | null; branch?: string | null }): MachineChild[] {
  const file = path.join(home, FAMILY_FILE);
  let list: MachineChild[] = [];
  if (fs.existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = (JSON.parse(fs.readFileSync(file, 'utf8')) as { links?: unknown }).links;
    } catch {
      /* said below */
    }
    if (!Array.isArray(parsed)) throw new Error(`${file} is not a valid list: fix it or delete it, then run this again`);
    list = parsed.filter(valid);
  }
  const was = list.find((l) => l.machine === link.machine && l.childId === link.childId);
  const rest = list.filter((l) => l !== was);
  const branch = link.branch || was?.branch;
  if (link.parentId) rest.push({ machine: link.machine, childId: link.childId, parentId: link.parentId, ...(branch ? { branch } : {}), at: Date.now() });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ links: rest }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return rest;
}

/** Record what the end-notice watch saw of a link — only while it is still the same link (not moved or removed meanwhile). */
export function patchLink(home: string, link: MachineChild, patch: Partial<MachineChild>): void {
  const file = path.join(home, FAMILY_FILE);
  const list = readFamily(home);
  const i = list.findIndex((l) => l.machine === link.machine && l.childId === link.childId && l.parentId === link.parentId && l.at === link.at);
  if (i < 0) return;
  const next = { ...list[i], ...patch };
  if (JSON.stringify(next) === JSON.stringify(list[i])) return;
  list[i] = next;
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ links: list }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
