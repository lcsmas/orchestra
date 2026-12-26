// Fil lié table (#813, GLOSSARY.md « Slack »): Slack team + channel + thread ts (a direct message with the bot included, #1080) → the ONE workspace the thread is
// linked to, plus the timestamp of the bot's last reply there. Persisted by main (a small 0600 JSON file, atomic rename); every
// lookup goes through `resolveLinkedThread`. Electron-free: `node --test` drives the real file.

import fs from 'node:fs';
import path from 'node:path';
import { linkedThreadKeyOf, parseLinkedThreadKey } from '../shared/slack-core.ts';

export interface LinkedThread {
  workspaceId: string;
  /** Slack ts of the bot's last reply in the thread — what « new messages since » is computed from (#814/#815). */
  lastReplyTs?: string;
  /** #1081: a thread the bot opened in the owner's direct messages to ask ONE question (the value: that request's id, so a question raised
   *  again after a restart finds its thread). Replies reach the workspace, but it is not ITS fil lié. */
  question?: string;
  /** #1138: a thread the bot opened for one wait of « T'attend ». Like a question thread, it is not the workspace's fil lié. */
  wait?: LinkedThreadWait;
}

export interface LinkedThreadWait {
  /** The {@link HumanWait} it was opened for: its id and opening time — one wait, one thread, also across restarts. */
  id: string;
  openedAt: number;
  /** The root as posted: what « Répondu dans Orchestra » is added under. */
  text: string;
  /** The expected line the thread shows now: a wait judged again with another one gets an update there. */
  line: string;
  /** Slack ts of the last such update: an approval written before it approved something else. */
  changedTs?: string;
  /** #1140: the wait was said in a thread that held an earlier one — the ts of its own message; absent = the root. */
  messageTs?: string;
  /** Answered in this thread (`slack`) or marked as answered in Orchestra (`orchestra`); absent = not yet. */
  settled?: 'slack' | 'orchestra';
}

/** A thread the bot opened itself (question or wait): replies reach the workspace, but it is not ITS fil lié. */
const botThread = (e: LinkedThread): boolean => !!e.question || !!e.wait;

function readWait(w: unknown): LinkedThreadWait | undefined {
  const v = w as Partial<LinkedThreadWait> | undefined;
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !v.id || typeof v.openedAt !== 'number') return undefined;
  return { id: v.id, openedAt: v.openedAt, text: typeof v.text === 'string' ? v.text : '', line: typeof v.line === 'string' ? v.line : '', ...(typeof v.changedTs === 'string' && v.changedTs ? { changedTs: v.changedTs } : {}), ...(typeof v.messageTs === 'string' && v.messageTs ? { messageTs: v.messageTs } : {}), ...(v.settled === 'slack' || v.settled === 'orchestra' ? { settled: v.settled } : {}) };
}

/** One Slack demande whose turn has not ended yet: the message whose 👀 the reply swaps, and when it arrived. */
export interface PendingSlackRequest {
  ts: string;
  at: number;
  /** #1078: the thread the reply goes to — a workspace may be linked to several (absent in a file written before: its one link). */
  key?: string;
  /** #1078: the prompt sent — set where private turns exist (a listening workspace): only the turn that carries it is posted. */
  prompt?: string;
  /** #1214: the prompt of an unbound demande — a turn that read it with an older one answers both. */
  text?: string;
}

/** #850: a message the fil lié agent asked to post (`orchestra slack reply`) and Slack has not confirmed — persisted so an app restart still delivers it (until `/slack/replied`). */
export interface StoredAgentPost {
  id: number;
  key: string;
  /** #873: the workspace that asked for the post (absent in a file written before): its confirmed ts is what only IT may later edit. */
  workspaceId?: string;
  channel: string;
  threadTs?: string;
  text: string;
  at: number;
}

/** #873: a message `orchestra slack reply` posted (Slack confirmed its ts) — the ONLY messages `orchestra slack edit` may change. */
export interface AgentPostedTs {
  workspaceId: string;
  key: string;
  ts: string;
}

/** Newest kept; an edit of an older message is refused with the same reason as a foreign one. */
export const AGENT_POSTED_TS_MAX = 200;

interface LinkedThreadFile {
  version: 1;
  entries: Record<string, LinkedThread>;
  /** workspace id → its demandes still owed a reply, oldest first — persisted so a turn that outlives an app restart still posts (#813 f2). */
  pending?: Record<string, PendingSlackRequest[]>;
  /** #850: agent posts not yet confirmed by Slack, oldest first. */
  agentPosts?: StoredAgentPost[];
  /** #873: the ts of the messages the fil lié agents posted themselves, oldest first. */
  postedTs?: AgentPostedTs[];
}

/** A demande older than this is dropped on load: its turn will never end (workspace gone) — never answer a day-old mention. */
export const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** The key of the table: team + channel + thread ts. */
export function linkedThreadKey(p: { team: string; channel: string; threadTs?: string }): string {
  return linkedThreadKeyOf(p);
}

let file: string | null = null;
let table: Map<string, LinkedThread> | null = null;
let pendingTable: Map<string, PendingSlackRequest[]> = new Map();
let agentPostList: StoredAgentPost[] = [];
let postedTsList: AgentPostedTs[] = [];

/** Point the table at its file (main: `$ORCHESTRA_HOME/slack/fil-lie.json`). Drops the in-memory copy. */
export function configureLinkedThread(filePath: string | null): void {
  file = filePath;
  table = null;
  pendingTable = new Map();
  agentPostList = [];
  postedTsList = [];
}

function load(): Map<string, LinkedThread> {
  if (table) return table;
  const m = new Map<string, LinkedThread>();
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LinkedThreadFile>;
      // #1080 upgrade: the former single link of the bot's DM (`team:channel`, no thread) is dropped; the workspace itself is untouched.
      /** workspace → its first link as the file holds it: where a demande stored without a `key` was to be answered. */
      const firstKey = new Map<string, string>();
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        for (const [k, v] of Object.entries(parsed.entries)) {
          const at = parseLinkedThreadKey(k);
          if (!at || !v || typeof v !== 'object') continue;
          const e = v as Partial<LinkedThread>;
          if (typeof e.workspaceId !== 'string' || !e.workspaceId) continue;
          const wait = readWait(e.wait);
          // A question or wait thread is not a fil lié (#1081, #1138): no demande was ever owed there.
          if (!e.question && !wait && !firstKey.has(e.workspaceId)) firstKey.set(e.workspaceId, k);
          if (at.channel.startsWith('D') && !at.threadTs) continue;
          m.set(k, { workspaceId: e.workspaceId, ...(typeof e.lastReplyTs === 'string' && e.lastReplyTs ? { lastReplyTs: e.lastReplyTs } : {}), ...(typeof e.question === 'string' && e.question ? { question: e.question } : {}), ...(wait ? { wait } : {}) });
        }
      }
      if (parsed?.pending && typeof parsed.pending === 'object') {
        for (const [ws, list] of Object.entries(parsed.pending)) {
          if (!Array.isArray(list)) continue;
          const ok = list.filter((d): d is PendingSlackRequest => !!d && typeof d.ts === 'string' && !!d.ts && typeof d.at === 'number' && Date.now() - d.at < PENDING_MAX_AGE_MS);
          // A demande keeps the place it was to be answered in, even when that link is dropped above.
          if (ok.length) pendingTable.set(ws, ok.map((d) => {
            const key = typeof d.key === 'string' && parseLinkedThreadKey(d.key) ? d.key : firstKey.get(ws);
            return { ts: d.ts, at: d.at, ...(key ? { key } : {}), ...(typeof d.prompt === 'string' && d.prompt ? { prompt: d.prompt } : {}) };
          }));
        }
      }
      if (Array.isArray(parsed?.agentPosts)) {
        agentPostList = parsed.agentPosts.filter(
          (x): x is StoredAgentPost => !!x && typeof x.id === 'number' && typeof x.key === 'string' && typeof x.channel === 'string' && typeof x.text === 'string' && typeof x.at === 'number' && Date.now() - x.at < PENDING_MAX_AGE_MS,
        );
      }
      if (Array.isArray(parsed?.postedTs)) {
        postedTsList = parsed.postedTs
          .filter((x): x is AgentPostedTs => !!x && typeof x.workspaceId === 'string' && typeof x.key === 'string' && typeof x.ts === 'string' && !!x.ts)
          .map((x) => ({ workspaceId: x.workspaceId, key: x.key, ts: x.ts }))
          .slice(-AGENT_POSTED_TS_MAX);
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
  const body: LinkedThreadFile = { version: 1, entries: Object.fromEntries(table), pending: Object.fromEntries(pendingTable), agentPosts: agentPostList, postedTs: postedTsList };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function resolveLinkedThread(key: string): LinkedThread | undefined {
  const e = load().get(key);
  return e ? { ...e } : undefined;
}

/** Link a thread to a workspace (a fresh link has no reply yet). `question` (#1081) / `wait` (#1138): see {@link LinkedThread}. */
export function recordLinkedThread(key: string, workspaceId: string, opts?: { question?: string; wait?: LinkedThreadWait }): void {
  if (!parseLinkedThreadKey(key)) throw new Error('bad fil lié key');
  load().set(key, { workspaceId, ...(opts?.question ? { question: opts.question } : {}), ...(opts?.wait ? { wait: { ...opts.wait } } : {}) });
  save();
}

/** #1138: the threads opened for waits, oldest first. */
export function waitThreads(): { key: string; workspaceId: string; wait: LinkedThreadWait }[] {
  return [...load()].flatMap(([key, e]) => (e.wait ? [{ key, workspaceId: e.workspaceId, wait: { ...e.wait } }] : []));
}

/** #1140: the thread of an earlier wait now holds `wait`; what else is kept of it (the last reply) stays. */
export function setLinkedThreadWait(key: string, wait: LinkedThreadWait): void {
  const e = load().get(key);
  if (!e) return;
  e.wait = { ...wait };
  save();
}

/** #1138: how the wait of a thread was closed; undefined opens it again (a reply that could not be delivered). */
export function setLinkedThreadWaitSettled(key: string, settled: LinkedThreadWait['settled']): void {
  const e = load().get(key);
  if (!e?.wait) return;
  const { settled: _, ...wait } = e.wait;
  e.wait = settled ? { ...wait, settled } : wait;
  save();
}

/** #1138: the thread now shows `line`, said by the update posted as `changedTs`. */
export function setLinkedThreadWaitShown(key: string, line: string, changedTs: string): void {
  const e = load().get(key);
  if (!e?.wait) return;
  e.wait = { ...e.wait, line, changedTs };
  save();
}

/** The bot posted in the thread: remember its timestamp (the next demande reads what came after it). */
export function setLinkedThreadReply(key: string, ts: string): void {
  const e = load().get(key);
  if (!e) return;
  e.lastReplyTs = ts;
  save();
}

/** Reverse lookup: the fil lié a workspace belongs to — the host posts only for these, never for agents they spawned. */
export function findLinkedThreadByWorkspace(workspaceId: string): { key: string; linkedThread: LinkedThread } | undefined {
  for (const [key, e] of load()) if (e.workspaceId === workspaceId && !botThread(e)) return { key, linkedThread: { ...e } };
  return undefined;
}

/** Reverse lookup, key only: the fil lié a workspace belongs to; undefined for any other workspace (an agent it spawned has no entry). */
export function linkedThreadKeyOfWorkspace(workspaceId: string): string | undefined {
  return findLinkedThreadByWorkspace(workspaceId)?.key;
}

/** #1078: every fil lié of a workspace, oldest first (the mention it was born from, then the listened threads the owner mentioned the bot in). */
export function linkedThreadKeysOfWorkspace(workspaceId: string): string[] {
  return [...load()].filter(([, e]) => e.workspaceId === workspaceId && !botThread(e)).map(([key]) => key);
}

/** #1081: the threads the bot opened for a workspace in the owner's direct messages (questions, and #1138 waits), oldest first. */
export function questionKeysOfWorkspace(workspaceId: string): string[] {
  return [...load()].filter(([, e]) => e.workspaceId === workspaceId && botThread(e)).map(([key]) => key);
}

export function linkedThreadWorkspaceIds(): Set<string> {
  return new Set([...load().values()].map((e) => e.workspaceId));
}

/** The demandes of a workspace still owed a reply, oldest first. */
export function pendingSlackRequests(workspaceId: string): PendingSlackRequest[] {
  load();
  return (pendingTable.get(workspaceId) ?? []).map((d) => ({ ...d }));
}

/** Replace a workspace's pending demandes (empty ⇒ none) and persist them beside the table. */
export function setPendingSlackRequests(workspaceId: string, list: PendingSlackRequest[]): void {
  load();
  if (list.length) pendingTable.set(workspaceId, list.map((d) => ({ ...d })));
  else pendingTable.delete(workspaceId);
  save();
}

/** #850: the agent posts Slack has not confirmed yet (replayed to the Slack process, also after an app restart). */
export function storedAgentPosts(): StoredAgentPost[] {
  load();
  return agentPostList.map((p) => ({ ...p }));
}

/** Replace the unconfirmed agent posts and persist them beside the table. */
export function setStoredAgentPosts(list: StoredAgentPost[]): void {
  load();
  agentPostList = list.map((p) => ({ ...p }));
  save();
}

/** #873: Slack confirmed an agent post as `ts` — remember who posted it (workspace + thread). */
export function recordAgentPostedTs(p: AgentPostedTs): void {
  load();
  if (postedTsList.some((x) => x.workspaceId === p.workspaceId && x.key === p.key && x.ts === p.ts)) return;
  postedTsList = [...postedTsList, { workspaceId: p.workspaceId, key: p.key, ts: p.ts }].slice(-AGENT_POSTED_TS_MAX);
  save();
}

/** #1078: the places THIS workspace posted a message `ts` in (what `edit` looks the message up with). */
export function agentPostedKeys(workspaceId: string, ts: string): string[] {
  load();
  return postedTsList.filter((x) => x.workspaceId === workspaceId && x.ts === ts).map((x) => x.key);
}

/** #873: did THIS workspace post `ts` in THIS thread through `orchestra slack reply`? A human's message, the bot's turn reply, another workspace's post: no. */
export function wasPostedByAgent(workspaceId: string, key: string, ts: string): boolean {
  return agentPostedKeys(workspaceId, ts).includes(key);
}
