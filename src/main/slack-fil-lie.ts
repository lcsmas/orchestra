// Fil lié table (#813, CONTEXT.md « Slack »): Slack team + channel + thread ts (a DM: the channel) → the ONE workspace the thread is
// linked to, plus the timestamp of the bot's last reply there. Persisted by main (a small 0600 JSON file, atomic rename); every
// lookup goes through `resolveFilLie`. Electron-free: `node --test` drives the real file.

import fs from 'node:fs';
import path from 'node:path';
import { filLieKeyOf, parseFilLieKey } from '../shared/slack-core.ts';

export interface FilLie {
  workspaceId: string;
  /** Slack ts of the bot's last reply in the thread — what « new messages since » is computed from (#814/#815). */
  lastReplyTs?: string;
}

interface FilLieFile {
  version: 1;
  entries: Record<string, FilLie>;
}

/** The key of the table: team + channel + thread ts; a direct message is one conversation, so channel only. */
export function filLieKey(p: { team: string; channel: string; threadTs?: string }): string {
  return filLieKeyOf(p);
}

let file: string | null = null;
let table: Map<string, FilLie> | null = null;

/** Point the table at its file (main: `$ORCHESTRA_HOME/slack/fil-lie.json`). Drops the in-memory copy. */
export function configureFilLie(filePath: string | null): void {
  file = filePath;
  table = null;
}

function load(): Map<string, FilLie> {
  if (table) return table;
  const m = new Map<string, FilLie>();
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<FilLieFile>;
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (!parseFilLieKey(k) || !v || typeof v !== 'object') continue;
          const e = v as Partial<FilLie>;
          if (typeof e.workspaceId !== 'string' || !e.workspaceId) continue;
          m.set(k, { workspaceId: e.workspaceId, ...(typeof e.lastReplyTs === 'string' && e.lastReplyTs ? { lastReplyTs: e.lastReplyTs } : {}) });
        }
      }
    } catch {
      /* missing or torn file ⇒ an empty table: the next demande of a thread simply starts a new workspace */
    }
  }
  table = m;
  return m;
}

function save(): void {
  if (!file || !table) return;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const body: FilLieFile = { version: 1, entries: Object.fromEntries(table) };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function resolveFilLie(key: string): FilLie | undefined {
  const e = load().get(key);
  return e ? { ...e } : undefined;
}

/** Link a thread to a workspace (a fresh link has no reply yet). */
export function recordFilLie(key: string, workspaceId: string): void {
  if (!parseFilLieKey(key)) throw new Error('bad fil lié key');
  load().set(key, { workspaceId });
  save();
}

/** The bot posted in the thread: remember its timestamp (the next demande reads what came after it). */
export function setFilLieReply(key: string, ts: string): void {
  const e = load().get(key);
  if (!e) return;
  e.lastReplyTs = ts;
  save();
}

/** Reverse lookup: the fil lié a workspace belongs to — the host posts only for these, never for agents they spawned. */
export function findFilLieByWorkspace(workspaceId: string): { key: string; filLie: FilLie } | undefined {
  for (const [key, e] of load()) if (e.workspaceId === workspaceId) return { key, filLie: { ...e } };
  return undefined;
}

/** Reverse lookup, key only: the fil lié a workspace belongs to; undefined for any other workspace (an agent it spawned has no entry). */
export function filLieKeyOfWorkspace(workspaceId: string): string | undefined {
  return findFilLieByWorkspace(workspaceId)?.key;
}

export function filLieWorkspaceIds(): Set<string> {
  return new Set([...load().values()].map((e) => e.workspaceId));
}
