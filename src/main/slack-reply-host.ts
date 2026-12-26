// #850 — the host side of `orchestra slack reply "<text>"`: the fil lié agent posts ONE message in its own thread. Served on the hooks socket
// (every local agent reaches it), so it is safe only because identity is the host-resolved caller: `{id, key}` is verified against the
// session-key registry and the thread is the one the fil lié table links to `id` — an agent the fil lié workspace spawned, or any other
// workspace, is refused. No argument names a channel or a thread. The post itself goes through main's outbox (`routes.postFromAgent`).

export type SlackReplyReply =
  | { ok: true; ts?: string; queued?: true }
  | { ok: false; code: 'unregistered' | 'superseded' | 'unknown-workspace' | 'no-fil-lie' | 'unavailable' | 'bad-request'; error: string };

export interface SlackReplyDeps {
  /** The session-key registry's verdict for `{id, key}` (ADR 0008). */
  verify(id: string, key: string): 'ok' | 'superseded' | 'unregistered';
  /** A live (not archived) workspace of the store. */
  isLiveWorkspace(id: string): boolean;
  /** The fil lié key linked to this workspace, if any (an agent it spawned has none). */
  linkedThreadKeyOf(workspaceId: string): string | undefined;
  /** #1078: the workspace has an open écoute Slack. */
  listens?(workspaceId: string): boolean;
  /** Queue the post (refuses a place the workspace may not write in, the feature off, the Slack process down). */
  post(workspaceId: string, text: string, to?: string): Promise<{ ok: true; ts?: string; queued?: true } | { ok: false; error: string }>;
}

export async function slackReplyReply(msg: Record<string, unknown>, deps: SlackReplyDeps): Promise<SlackReplyReply> {
  const id = typeof msg.id === 'string' ? msg.id.trim() : '';
  const key = typeof msg.key === 'string' ? msg.key.trim() : '';
  if (!id || !key) return { ok: false, code: 'unregistered', error: "orchestra slack reply needs a live Orchestra session (no session key in this shell) — run it from the agent's own terminal" };
  const verdict = deps.verify(id, key);
  if (verdict === 'superseded') return { ok: false, code: 'superseded', error: 'this session was replaced by a newer one for the same workspace' };
  if (verdict !== 'ok') return { ok: false, code: 'unregistered', error: 'the host cannot vouch for this session — restart the workspace session' };
  if (!deps.isLiveWorkspace(id)) return { ok: false, code: 'unknown-workspace', error: `unknown or archived workspace ${id}` };
  // Only `text` and `to` are read from the message: a channel / thread / key sent by the caller is ignored; `to` only chooses among the caller's own places.
  if (typeof msg.text !== 'string' || !msg.text.trim()) return { ok: false, code: 'bad-request', error: 'nothing to post: the text is empty' };
  if (!deps.linkedThreadKeyOf(id) && !deps.listens?.(id)) return { ok: false, code: 'no-fil-lie', error: 'this workspace is not linked to a Slack thread — only the workspace a Slack demande started can post there (an agent it spawned reports to it with `orchestra bus send`)' };
  const to = typeof msg.to === 'string' && msg.to.trim() ? msg.to.trim() : undefined;
  const r = await deps.post(id, msg.text, to);
  return r.ok ? r : { ok: false, code: 'unavailable', error: r.error };
}

let deps: SlackReplyDeps | undefined;
/** The Slack host registers the real seam when the bot is enabled; unregistered = the bot is off. */
export function setSlackReplyDeps(d: SlackReplyDeps | undefined): void {
  deps = d;
}

export async function dispatchSlackReplyRequest(msg: Record<string, unknown>): Promise<SlackReplyReply> {
  if (!deps) return { ok: false, code: 'unavailable', error: 'the Slack bot is not running in this Orchestra' };
  return slackReplyReply(msg, deps);
}
