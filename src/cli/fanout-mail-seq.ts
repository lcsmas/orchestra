// #823 — the loop's wake signal on the bus: the highest sequence of a message addressed to the coordinator (its own reader) in its run — the exact scope `check` reads (`ownRunRecipientSql`: addressed to it, or a broadcast NOT sent by it). Read-only, no lot taken, nothing acked.
export interface MailSeqDb { prepare(sql: string): { get(...a: unknown[]): unknown } }

/** epoch ms of the OLDEST message above `seq` in the coordinator's scope (`created_at`), null when none. */
export function mailSinceReader(db: MailSeqDb, ownRunRecipientSql: string, runId: string, handle: string): (seq: number) => number | null {
  const q = db.prepare(`SELECT MIN(created_at) AS t FROM messages WHERE run_id=? AND sequence>? AND ${ownRunRecipientSql}`);
  return (seq) => { const t = (q.get(runId, seq, handle, handle) as { t: number | null }).t; return typeof t === 'number' ? t : null; };
}

export function mailSeqReader(db: MailSeqDb, ownRunRecipientSql: string, runId: string, handle: string): () => number {
  const q = db.prepare(`SELECT COALESCE(MAX(sequence),0) AS m FROM messages WHERE run_id=? AND ${ownRunRecipientSql}`);
  return () => (q.get(runId, handle, handle) as { m: number }).m;
}
