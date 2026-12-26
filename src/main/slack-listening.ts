// Écoute Slack (#1075): the host's table of OPEN écoutes, persisted in `$ORCHESTRA_HOME/slack/ecoutes.json` (0600, atomic rename, a
// torn file = no écoute + one log line). Every end of an écoute (command, archive, delete, the app's Stop later) goes through
// `closeSlackListening`; every change notifies `onSlackListeningsChanged`. Electron-free: `node --test` drives the real file.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { compareTs } from '../shared/slack-thread-prompt.ts';
import type { SlackAwaited, SlackListening } from '../shared/slack-listening.ts';

interface SlackListeningFile {
  version: 1;
  ecoutes: SlackListening[];
}

let configured: string | null = null;
let log: (line: string) => void = (line) => console.warn(line);
let table: SlackListening[] | null = null;
const listeners = new Set<() => void>();

const slackListeningFile = (): string => configured ?? path.join(process.env.ORCHESTRA_HOME || path.join(os.homedir(), '.orchestra'), 'slack', 'ecoutes.json');

/** Point the table at another file (tests) / hand it the host's logger. Drops the in-memory copy. */
export function configureSlackListenings(filePath: string | null, logger?: (line: string) => void): void {
  configured = filePath;
  if (logger) log = logger;
  table = null;
}

function valid(e: unknown): e is SlackListening {
  const x = e as Partial<SlackListening> | null;
  return (
    !!x && typeof x.id === 'string' && !!x.id && typeof x.workspaceId === 'string' && !!x.workspaceId && typeof x.team === 'string' && typeof x.channel === 'string' &&
    typeof x.link === 'string' && typeof x.openedAt === 'number' && Array.isArray(x.awaited) && x.awaited.length > 0 &&
    x.awaited.every((a) => !!a && typeof a.id === 'string' && typeof a.name === 'string')
  );
}

function load(): SlackListening[] {
  if (table) return table;
  let list: SlackListening[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(slackListeningFile(), 'utf8')) as Partial<SlackListeningFile>;
    if (!Array.isArray(parsed?.ecoutes)) throw new Error('no écoute list');
    list = parsed.ecoutes.filter(valid);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`slack écoutes: ${slackListeningFile()} is unreadable — read as empty (${e instanceof Error ? e.message.slice(0, 120) : String(e)})`);
  }
  table = list;
  return list;
}

/** Write first, then adopt: a failed write leaves the in-memory table as it was (and throws). */
function save(next: SlackListening[]): void {
  const file = slackListeningFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ecoutes: next } satisfies SlackListeningFile), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  table = next;
  for (const l of [...listeners]) {
    try {
      l();
    } catch (e) {
      log(`slack écoutes: a change listener failed (${e instanceof Error ? e.message.slice(0, 120) : String(e)})`);
    }
  }
}

const copy = (e: SlackListening): SlackListening => ({ ...e, awaited: e.awaited.map((a) => ({ ...a })) });

export function openSlackListening(input: { workspaceId: string; team: string; channel: string; threadTs?: string; awaited: SlackAwaited[]; link: string }): SlackListening {
  if (!input.awaited.length) throw new Error('an écoute needs at least one awaited person');
  const ecoute: SlackListening = {
    id: randomUUID().slice(0, 8),
    workspaceId: input.workspaceId,
    team: input.team,
    channel: input.channel,
    ...(input.threadTs ? { threadTs: input.threadTs } : {}),
    awaited: input.awaited.map((a) => ({ id: a.id, name: a.name })),
    link: input.link,
    openedAt: Date.now(),
  };
  save([...load(), ecoute]);
  return copy(ecoute);
}

/** Add awaited people to an open écoute (#1076): only `awaited` changes, so nothing already delivered or queued moves. */
export function addSlackListeningAwaited(id: string, people: SlackAwaited[]): SlackListening | undefined {
  const list = load();
  const e = list.find((x) => x.id === id);
  if (!e) return undefined;
  const added = people.filter((p) => !e.awaited.some((a) => a.id === p.id)).map((a) => ({ id: a.id, name: a.name, since: Date.now() }));
  const next = { ...e, awaited: [...e.awaited, ...added] };
  if (added.length) save(list.map((x) => (x.id === id ? next : x)));
  return copy(next);
}

/** The OPEN écoutes, of one workspace or of all. */
export function listSlackListenings(workspaceId?: string): SlackListening[] {
  return load()
    .filter((e) => workspaceId === undefined || e.workspaceId === workspaceId)
    .map(copy);
}

/** The ONE way an écoute ends. False when no open écoute has this id. */
export function closeSlackListening(id: string): boolean {
  const list = load();
  const next = list.filter((e) => e.id !== id);
  if (next.length === list.length) return false;
  save(next);
  return true;
}

/** Archive / delete: every écoute of the workspace ends. Never throws — a teardown must finish. */
export function closeSlackListeningsOf(workspaceId: string): void {
  try {
    for (const e of listSlackListenings(workspaceId)) closeSlackListening(e.id);
  } catch (e) {
    log(`slack écoutes: closing those of ${workspaceId} failed (${e instanceof Error ? e.message.slice(0, 120) : String(e)})`);
  }
}

/** The host accepted the turn that carried `ts`: move `lastDeliveredTs` (`dm`: `lastPrivateTs`, #1082) forward, never back. */
export function recordSlackListeningDelivered(id: string, ts: string, dm = false): void {
  const list = load();
  const e = list.find((x) => x.id === id);
  const field = dm ? 'lastPrivateTs' : 'lastDeliveredTs';
  if (!e || (e[field] && compareTs(ts, e[field]) <= 0)) return;
  save(list.map((x) => (x.id === id ? { ...x, [field]: ts } : x)));
}

/** Called after every open, change or close. Returns the unsubscribe. */
export function onSlackListeningsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
