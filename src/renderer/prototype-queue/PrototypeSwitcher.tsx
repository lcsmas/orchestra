// PROTOTYPE: floating bar, ?variant= in the URL, arrow keys outside inputs.
/// <reference types="vite/client" />
import { useEffect, useState, useSyncExternalStore } from 'react';
const V = { A: 'A · One line each', B: 'B · Single bar', C: 'C · Rail by turn', current: 'Current' } as const;
type K = keyof typeof V;
const keys = Object.keys(V) as K[];
const subs = new Set<() => void>();
const get = (): K => { const v = new URLSearchParams(location.search).get('variant') as K; return keys.includes(v) ? v : 'A'; };
const step = (d: number) => {
  history.replaceState(null, '', `?variant=${keys[(keys.indexOf(get()) + d + keys.length) % keys.length]}`);
  subs.forEach((f) => f());
};
export const useVariant = () => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, get);
export function PrototypeSwitcher({ onReset }: { onReset: () => void }) {
  const v = useVariant();
  const [h, setH] = useState(0);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input,textarea,[contenteditable]')) return;
      if (e.key === 'ArrowLeft') step(-1);
      if (e.key === 'ArrowRight') step(1);
    };
    window.addEventListener('keydown', k);
    const t = setInterval(() => setH(Math.round(document.querySelector('.pq-a,.pq-b,.pq-c,.av-queue')?.getBoundingClientRect().height ?? 0)), 200);
    return () => { window.removeEventListener('keydown', k); clearInterval(t); };
  }, []);
  if (!import.meta.env.DEV) return null;
  return (
    <div className="pq-switch">
      <button onClick={() => step(-1)} aria-label="Previous variant">←</button>
      <span>{V[v]} <small>{h}px tall</small></span>
      <button onClick={() => step(1)} aria-label="Next variant">→</button>
      <button onClick={onReset}>Reset</button>
    </div>
  );
}
