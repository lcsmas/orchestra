// STUB of #813's frozen interface (filLieKey / resolveFilLie / recordFilLie / setFilLieReply) — written by #815 only so its code
// compiles before #813 lands. REPLACED by #813's real file at CONNECT (take theirs).

export interface FilLie {
  workspaceId: string;
  lastReplyTs?: string;
}

const table = new Map<string, FilLie>();

/** DM = channel only (one conversation per DM channel). */
export function filLieKey(p: { team: string; channel: string; threadTs?: string }): string {
  return p.threadTs ? `${p.team}:${p.channel}:${p.threadTs}` : `${p.team}:${p.channel}`;
}
export function resolveFilLie(key: string): FilLie | undefined {
  return table.get(key);
}
export function recordFilLie(key: string, workspaceId: string): void {
  table.set(key, { workspaceId });
}
export function setFilLieReply(key: string, ts: string): void {
  const f = table.get(key);
  if (f) table.set(key, { ...f, lastReplyTs: ts });
}
