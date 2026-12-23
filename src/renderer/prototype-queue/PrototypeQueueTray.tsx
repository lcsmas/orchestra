// PROTOTYPE: replaces QueueTray inside the real StructuredView (see vite.config.ts).
import { useEffect, useState } from 'react';
import { QueueTray as Current, turnCount, type QueueTrayProps } from '../components/agent/QueueTray';
import { digest } from './digest';
import { Actions, Detail, Icon } from './parts';
import { useVariant } from './PrototypeSwitcher';

const turnsText = (n: number) => `${n} turn${n > 1 ? 's' : ''}`;

/** A — one line per message; click a line to open it in place. */
function VariantA(p: QueueTrayProps) {
  const [open, setOpen] = useState<string | null>(null);
  const turns = turnCount(p.queued), n = p.queued.length;
  return (
    <div className="pq-a" role="region" aria-label="Queued messages">
      <div className="pq-a-head"><b>{n} queued</b><span>next, in {turnsText(turns)}</span>{turns > 1 && <button className="pq-link" onClick={p.onMergeAll}>Merge all</button>}</div>
      <div className="pq-a-list">
        {p.queued.map((q, i) => {
          const d = digest(q.text);
          return (
            <div key={q.id} className="pq-a-item" data-merged={q.coalesceWithNext || undefined}>
              <div className="pq-a-row">
                <button className="pq-a-main" aria-expanded={open === q.id} onClick={() => setOpen(open === q.id ? null : q.id)}>
                  <Icon kind={d.kind} /><span className="pq-src">{d.source}</span><span className="pq-title">{d.title}</span>{d.meta && <span className="pq-meta">{d.meta}</span>}
                </button>
                <Actions q={q} i={i} n={n} p={p} />
              </div>
              {open === q.id && <Detail d={d} id={q.id} onEdit={p.onEdit} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** B — one bar whatever the count; the list opens OVER the transcript. */
function VariantB(p: QueueTrayProps) {
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const ds = p.queued.map((q) => digest(q.text)), n = p.queued.length;
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [open]);
  return (
    <div className="pq-b" role="region" aria-label="Queued messages">
      {open && (
        <div className="pq-b-pop">
          {p.queued.map((q, i) => (
            <div key={q.id} className="pq-b-card">
              <div className="pq-b-top"><Icon kind={ds[i].kind} /><span className="pq-src">{ds[i].source}</span><span className="pq-meta">{ds[i].meta}</span><Actions q={q} i={i} n={n} p={p} /></div>
              {sel === q.id ? <Detail d={ds[i]} id={q.id} onEdit={p.onEdit} /> : <button className="pq-b-text" onClick={() => setSel(q.id)}>{ds[i].title}</button>}
            </div>
          ))}
        </div>
      )}
      <button className="pq-b-bar" aria-expanded={open} onClick={() => setOpen(!open)}>
        <b>{n} queued</b>
        <span className="pq-title">{ds[n - 1].title}</span>
        <span className="pq-b-icons">{ds.map((d, i) => <Icon key={i} kind={d.kind} />)}</span>
        <span className="pq-meta">{turnsText(turnCount(p.queued))}</span>
        <span aria-hidden>{open ? '▾' : '▴'}</span>
      </button>
    </div>
  );
}

/** C — a horizontal rail in delivery order, boxed by turn; picking a chip shows its content below. */
function VariantC(p: QueueTrayProps) {
  const [sel, setSel] = useState<string | null>(null);
  const n = p.queued.length;
  const groups: number[][] = [];
  p.queued.forEach((_, i) => { if (i > 0 && p.queued[i - 1].coalesceWithNext) groups[groups.length - 1].push(i); else groups.push([i]); });
  const si = p.queued.findIndex((q) => q.id === sel);
  return (
    <div className="pq-c" role="region" aria-label="Queued messages">
      {si >= 0 && (
        <div className="pq-c-detail">
          <div className="pq-b-top"><span className="pq-src">{digest(p.queued[si].text).source}</span><Actions q={p.queued[si]} i={si} n={n} p={p} /></div>
          <Detail key={sel} d={digest(p.queued[si].text)} id={sel!} onEdit={p.onEdit} />
        </div>
      )}
      <div className="pq-c-rail">
        <span className="pq-meta">Next</span>
        {groups.map((g, gi) => (
          <div className="pq-c-turn" key={gi} title={`Turn ${gi + 1}`}>
            {g.map((i) => {
              const q = p.queued[i], d = digest(q.text);
              return <button key={q.id} className="pq-c-chip" aria-pressed={sel === q.id} title={d.title} onClick={() => setSel(sel === q.id ? null : q.id)}><Icon kind={d.kind} /><span className="pq-title">{d.title}</span></button>;
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

export function QueueTray(p: QueueTrayProps) {
  const v = useVariant();
  if (p.queued.length === 0) return null;
  return v === 'A' ? <VariantA {...p} /> : v === 'B' ? <VariantB {...p} /> : v === 'C' ? <VariantC {...p} /> : <Current {...p} />;
}
