// PROTOTYPE (throwaway): floating variant switcher (←/→) + the moment replay.
import { useEffect } from 'react';
import { GROUPS, MOMENTS, ORDERS, VARIANTS, setParam, useProto } from './variant';

export function PrototypeSwitcher() {
  const p = useProto()!;
  const i = VARIANTS.findIndex((x) => x.key === p.variant);
  const go = (s: number) => setParam('variant', VARIANTS[(i + s + VARIANTS.length) % VARIANTS.length].key);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest?.('input, textarea, [contenteditable]')) return;
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <div className="proto-switcher">
      <button onClick={() => go(-1)} aria-label="Variante précédente">←</button>
      <div>
        <b>{VARIANTS[i].key} — {VARIANTS[i].name}</b>
        <small>{VARIANTS[i].note}</small>
        <span className="pn-moments">
          {MOMENTS.map((m, k) => <button key={m} aria-pressed={k === p.moment} onClick={() => setParam('moment', String(k))}>{m}</button>)}
        </span>
        <small style={{ marginTop: 10 }}><b>Ordre</b> — {ORDERS[p.order].note}</small>
        <span className="pn-moments">
          {ORDERS.map((o, k) => <button key={o.name} aria-pressed={k === p.order} onClick={() => setParam('order', String(k))}>{o.name}</button>)}
        </span>
        {p.order === 2 && <>
          <small style={{ marginTop: 10 }}><b>Tickets</b> — {GROUPS[p.group].note}</small>
          <span className="pn-moments">
            {GROUPS.map((o, k) => <button key={o.name} aria-pressed={k === p.group} onClick={() => setParam('group', String(k))}>{o.name}</button>)}
          </span>
        </>}
      </div>
      <button onClick={() => go(1)} aria-label="Variante suivante">→</button>
    </div>
  );
}
