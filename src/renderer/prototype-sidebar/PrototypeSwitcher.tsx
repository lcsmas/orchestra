// PROTOTYPE (throwaway): floating variant switcher, arrows or ←/→.
import { useEffect, useState } from 'react';
import { VARIANTS, useVariant } from './variant';

export function PrototypeSwitcher() {
  const v = useVariant();
  const [said, setSaid] = useState('');
  const i = VARIANTS.findIndex((x) => x.key === v);
  useEffect(() => {
    const go = (step: number) => {
      const url = new URL(location.href);
      url.searchParams.set('variant', VARIANTS[(i + step + VARIANTS.length) % VARIANTS.length].key);
      history.replaceState(null, '', url);
      setSaid('');
      window.dispatchEvent(new Event('proto-variant'));
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest?.('input, textarea, [contenteditable]')) return;
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    const onStep = (e: Event) => go((e as CustomEvent).detail);
    const onSay = (e: Event) => setSaid((e as CustomEvent).detail);
    window.addEventListener('keydown', onKey);
    window.addEventListener('proto-step', onStep);
    window.addEventListener('proto-say', onSay);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('proto-step', onStep);
      window.removeEventListener('proto-say', onSay);
    };
  }, [i]);
  const step = (n: number) => window.dispatchEvent(new CustomEvent('proto-step', { detail: n }));
  return (
    <div className="proto-switcher">
      <button onClick={() => step(-1)} aria-label="Variante précédente">←</button>
      <div><b>{VARIANTS[i].key} — {VARIANTS[i].name}</b><small>{said || VARIANTS[i].note}</small></div>
      <button onClick={() => step(1)} aria-label="Variante suivante">→</button>
    </div>
  );
}
