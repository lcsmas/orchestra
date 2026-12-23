// PROTOTYPE: the few atoms the variants share (icon, detail, actions) — layouts are NOT shared.
import { useState } from 'react';
import type { QueueTrayProps } from '../components/agent/QueueTray';
import type { AgentQueuedPrompt } from '../../shared/types';
import type { Digest, Kind } from './digest';
const D: Record<Kind, string> = {
  slack: 'M6 2v12M10 2v12M2 6h12M2 10h12',
  wake: 'M8 2.5a3.5 3.5 0 0 1 3.5 3.5v3l1.2 2H3.3l1.2-2V6A3.5 3.5 0 0 1 8 2.5ZM6.8 13.5h2.4',
  you: 'M8 8a2.7 2.7 0 1 0 0-5.4A2.7 2.7 0 0 0 8 8ZM3 13.5c.6-2.4 2.5-3.5 5-3.5s4.4 1.1 5 3.5',
};
export const Icon = ({ kind }: { kind: Kind }) => (
  <svg className={`pq-icon pq-${kind}`} width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={D[kind]} /></svg>
);
export function Detail({ d, id, onEdit }: { d: Digest; id: string; onEdit: QueueTrayProps['onEdit'] }) {
  const [raw, setRaw] = useState(false);
  if (d.kind === 'you') return <textarea className="pq-edit" defaultValue={d.raw} aria-label="Edit queued message" rows={3} onKeyDown={(e) => e.stopPropagation()} onBlur={(e) => e.target.value.trim() && onEdit(id, e.target.value.trim())} />;
  return (
    <div className="pq-detail">
      {raw ? <pre>{d.raw}</pre> : (
        <>
          {d.thread.map((m, i) => <div className="pq-msg" key={i}><span>{m.who} {m.time}</span><p>{m.text}</p></div>)}
          <p className="pq-ask">{d.title}</p>
        </>
      )}
      <button className="pq-link" onClick={() => setRaw(!raw)}>{raw ? 'Show summary' : 'Show full prompt'}</button>
    </div>
  );
}
export function Actions({ q, i, n, p }: { q: AgentQueuedPrompt; i: number; n: number; p: QueueTrayProps }) {
  const last = i === n - 1;
  return (
    <span className="pq-actions" onClick={(e) => e.stopPropagation()}>
      <button disabled={last} aria-pressed={q.coalesceWithNext} title={q.coalesceWithNext ? 'Split from next' : 'Merge with next'} aria-label="Merge or split with next" onClick={() => p.onCoalesce(q.id, !q.coalesceWithNext)}>⧉</button>
      <button disabled={i === 0} title="Move earlier" aria-label="Move earlier" onClick={() => p.onMove(q.id, -1)}>↑</button>
      <button disabled={last} title="Move later" aria-label="Move later" onClick={() => p.onMove(q.id, 1)}>↓</button>
      <button title="Cancel" aria-label="Cancel message" onClick={() => p.onRemove(q.id)}>✕</button>
    </span>
  );
}
