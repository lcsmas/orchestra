// PROTOTYPE (throwaway): floating variant switcher (←/→) + sidebar width.
import { useEffect } from 'react';
import { VARIANTS, setParam, useProto } from './variant';

export function PrototypeSwitcher() {
  const p = useProto()!;
  const i = VARIANTS.findIndex((x) => x.key === p.variant);
  const go = (d: number) => setParam('variant', VARIANTS[(i + d + VARIANTS.length) % VARIANTS.length].key);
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
          {[420, 340, 280].map((w) => <button key={w} aria-pressed={w === p.width} onClick={() => setParam('width', String(w))}>{w} px</button>)}
        </span>
      </div>
      <button onClick={() => go(1)} aria-label="Variante suivante">→</button>
    </div>
  );
}
