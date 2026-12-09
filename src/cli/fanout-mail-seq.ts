// #823 — the loop's wake signal on the bus: the highest sequence of a message addressed to the coordinator (its own reader) in its run — the exact scope `check` reads (`ownRunRecipientSql`: addressed to it, or a broadcast NOT sent by it). Read-only, no lot taken, nothing acked.
export interface MailSeqDb { prepare(sql: string): { get(...a: unknown[]): unknown } }

export function mailSeqReader(db: MailSeqDb, ownRunRecipientSql: string, runId: string, handle: string): () => number {
  const q = db.prepare(`SELECT COALESCE(MAX(sequence),0) AS m FROM messages WHERE run_id=? AND ${ownRunRecipientSql}`);
  return () => (q.get(runId, handle, handle) as { m: number }).m;
}
