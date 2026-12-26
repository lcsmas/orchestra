// #873 — the host side of `orchestra slack edit <ts> "<text>"`: the fil lié agent corrects ONE message it posted with `orchestra slack reply`.
// Same identity rule as the reply (slack-reply-host.ts): `{id, key}` is verified against the session-key registry, the thread is the one the fil lié
// table links to `id`, no argument names a channel; only `ts` and `text` are read. Whether `ts` is a message THIS workspace posted is routes' check.

export type SlackEditReply =
  | { ok: true }
  | { ok: false; code: 'unregistered' | 'superseded' | 'unknown-workspace' | 'no-fil-lie' | 'unavailable' | 'bad-request'; error: string };

export interface SlackEditDeps {
  verify(id: string, key: string): 'ok' | 'superseded' | 'unregistered';
  isLiveWorkspace(id: string): boolean;
  linkedThreadKeyOf(workspaceId: string): string | undefined;
  /** #1078: the workspace has an open écoute Slack. */
  listens?(workspaceId: string): boolean;
  /** Edit the message (refuses a ts the workspace did not post, the feature off, the Slack process down). */
  edit(workspaceId: string, ts: string, text: string, to?: string): Promise<{ ok: true } | { ok: false; error: string }>;
}

export async function slackEditReply(msg: Record<string, unknown>, deps: SlackEditDeps): Promise<SlackEditReply> {
  const id = typeof msg.id === 'string' ? msg.id.trim() : '';
  const key = typeof msg.key === 'string' ? msg.key.trim() : '';
  if (!id || !key) return { ok: false, code: 'unregistered', error: "orchestra slack edit needs a live Orchestra session (no session key in this shell) — run it from the agent's own terminal" };
  const verdict = deps.verify(id, key);
  if (verdict === 'superseded') return { ok: false, code: 'superseded', error: 'this session was replaced by a newer one for the same workspace' };
  if (verdict !== 'ok') return { ok: false, code: 'unregistered', error: 'the host cannot vouch for this session — restart the workspace session' };
  if (!deps.isLiveWorkspace(id)) return { ok: false, code: 'unknown-workspace', error: `unknown or archived workspace ${id}` };
  const ts = typeof msg.ts === 'string' ? msg.ts.trim() : '';
  if (!ts) return { ok: false, code: 'bad-request', error: 'which message? pass the ts `orchestra slack reply` printed after "posted"' };
  if (typeof msg.text !== 'string' || !msg.text.trim()) return { ok: false, code: 'bad-request', error: 'nothing to post: the text is empty' };
  if (!deps.linkedThreadKeyOf(id) && !deps.listens?.(id)) return { ok: false, code: 'no-fil-lie', error: 'this workspace is not linked to a Slack thread — only the workspace a Slack demande started can edit there' };
  const to = typeof msg.to === 'string' && msg.to.trim() ? msg.to.trim() : undefined;
  const r = await deps.edit(id, ts, msg.text, to);
  return r.ok ? r : { ok: false, code: 'unavailable', error: r.error };
}

let deps: SlackEditDeps | undefined;
/** The Slack host registers the real seam when the bot is enabled; unregistered = the bot is off. */
export function setSlackEditDeps(d: SlackEditDeps | undefined): void {
  deps = d;
}

export async function dispatchSlackEditRequest(msg: Record<string, unknown>): Promise<SlackEditReply> {
  if (!deps) return { ok: false, code: 'unavailable', error: 'the Slack bot is not running in this Orchestra' };
  return slackEditReply(msg, deps);
}
