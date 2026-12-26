// #815 — the host side of `orchestra slack read`: more of the thread of THIS workspace's fil lié, bounded. Served on the hooks socket
// (every local agent reaches it), so it is safe only because the thread is never an argument: `{id, key}` is verified against the
// session-key registry and the thread is the one the fil lié table links to `id` — a workspace without a fil lié gets a refusal.
// The Slack call itself is made by the Slack process (tokens never live here); `readThread` is the seam #813's host registers.

import { brokeFlag } from '../shared/feature-report.ts';
import { readThreadWindow, renderReadWindow, clampLimit, isSlackTs, type SlackThreadMessage } from '../shared/slack-thread-prompt.ts';

export type SlackReadReply = { ok: true; text: string } | { ok: false; code: 'unregistered' | 'superseded' | 'unknown-workspace' | 'no-fil-lie' | 'unavailable' | 'bad-request'; error: string };

export interface SlackReadDeps {
  /** The session-key registry's verdict for `{id, key}` (ADR 0008). */
  verify(id: string, key: string): 'ok' | 'superseded' | 'unregistered';
  /** A live (not archived) workspace of the store. */
  isLiveWorkspace(id: string): boolean;
  /** The fil lié key linked to this workspace, if any (the reverse of the fil lié table). */
  linkedThreadKeyOf(workspaceId: string): string | undefined;
  /** Every message of that fil lié's thread, oldest or newest first (Slack's own order), already bounded by the Slack process. */
  readThread(linkedThreadKey: string): Promise<SlackThreadMessage[]>;
  /** The configured owner Slack user id (roles in the output: owner / colleague). */
  ownerId(): string | undefined;
}

export async function slackReadReply(msg: Record<string, unknown>, deps: SlackReadDeps): Promise<SlackReadReply> {
  const id = typeof msg.id === 'string' ? msg.id.trim() : '';
  const key = typeof msg.key === 'string' ? msg.key.trim() : '';
  if (!id || !key) return { ok: false, code: 'unregistered', error: 'orchestra slack read needs a live Orchestra session (no session key in this shell) — run it from the agent\'s own terminal' };
  const verdict = deps.verify(id, key);
  if (verdict === 'superseded') return { ok: false, code: 'superseded', error: 'this session was replaced by a newer one for the same workspace' };
  if (verdict !== 'ok') return { ok: false, code: 'unregistered', error: 'the host cannot vouch for this session — restart the workspace session' };
  if (!deps.isLiveWorkspace(id)) return { ok: false, code: 'unknown-workspace', error: `unknown or archived workspace ${id}` };
  // NOTHING the caller sends names a channel or a thread: only `limit` and `before` are read from the message.
  if (msg.before !== undefined && !isSlackTs(msg.before)) return { ok: false, code: 'bad-request', error: '--before needs a Slack message ts' };
  if (msg.limit !== undefined && typeof msg.limit !== 'number') return { ok: false, code: 'bad-request', error: '--limit needs a number' };
  const linkedThread = deps.linkedThreadKeyOf(id);
  if (!linkedThread) return { ok: false, code: 'no-fil-lie', error: 'this workspace is not linked to a Slack thread — there is nothing to read' };
  const owner = deps.ownerId();
  if (!owner) return { ok: false, code: 'unavailable', error: 'the Slack bot is not configured' };
  let messages: SlackThreadMessage[];
  try {
    messages = await deps.readThread(linkedThread);
  } catch (e) {
    return { ok: false, code: 'unavailable', error: `Slack could not be read: ${e instanceof Error ? e.message : String(e)}`, ...brokeFlag(e) };
  }
  const win = readThreadWindow({ messages, ownerId: owner, ...(msg.before !== undefined ? { before: msg.before as string } : {}), limit: clampLimit(msg.limit as number | undefined) });
  return { ok: true, text: renderReadWindow(win) };
}

let deps: SlackReadDeps | undefined;
/** #813's Slack host registers the real seam when the bot is enabled; unregistered = the bot is off. */
export function setSlackReadDeps(d: SlackReadDeps | undefined): void {
  deps = d;
}

export async function dispatchSlackReadRequest(msg: Record<string, unknown>): Promise<SlackReadReply> {
  if (!deps) return { ok: false, code: 'unavailable', error: 'the Slack bot is not running in this Orchestra' };
  return slackReadReply(msg, deps);
}
