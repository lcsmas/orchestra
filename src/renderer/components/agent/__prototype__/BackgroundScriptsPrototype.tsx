// PROTOTYPE — throwaway. Never merge.
//
// Question: an agent watches something with a background script (`Bash run_in_background`);
// where does Orchestra show it? Variants on the real sidebar + agent view, `?variant=`:
//   0  Aujourd'hui            — nothing (what a session shows after a host restart)
//   A  Ligne dans la sidebar  — each script is its own line under the agent's row
//   B  Bandeau au composer    — a strip above the input, last output line; count on the row
//   C  Colonne « Scripts »    — a right column with the live output; its own row glyph
// Data = fixtures (the HelpTech watch.sh of 2026-12-22). Stop only changes local state.
import { useEffect, useState, useSyncExternalStore } from 'react';
import './background-scripts-prototype.css';

const VARIANTS = [
  { key: '0', name: "Aujourd'hui" },
  { key: 'A', name: 'Ligne dans la sidebar' },
  { key: 'B', name: 'Bandeau au composer' },
  { key: 'C', name: 'Colonne Scripts' },
] as const;
type Key = (typeof VARIANTS)[number]['key'];

interface Script { id: string; title: string; command: string; startedAt: number; every: number; line: string; tail: string[] }
const T0 = Date.now();
const hms = (t: number) => new Date(t).toLocaleTimeString('fr-FR');
const tailOf = (every: number, line: string) => Array.from({ length: 14 }, (_, i) => `${hms(T0 - (13 - i) * every * 1000 - 9000)} ${line}`);
const script = (id: string, title: string, command: string, min: number, every: number, line: string): Script =>
  ({ id, title, command, startedAt: T0 - min * 60_000, every, line, tail: tailOf(every, line) });
const FIXTURES: Record<string, Script[]> = {
  'ws-helptech': [script('b7e7boqnt', 'Watch HelpTech tickets the console could not resolve', '.ht-loop/watch.sh', 52, 120, 'ok open=9')],
  'ws-deploy': [
    script('b1', 'Wait for the staging deploy', 'until gh run view 8812 --exit-status; do sleep 30; done', 6, 30, 'in_progress'),
    script('b2', 'Tail api-v2 errors', 'kubectl logs -f deploy/api-v2 | grep -i error', 21, 15, 'no error'),
  ],
};

// ── shared in-memory state ──
const subs = new Set<() => void>();
const stopped = new Set<string>();
let version = 0;
const bump = () => { version++; subs.forEach((f) => f()); };
const useVersion = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => version);
const variantNow = (): Key => {
  const v = new URLSearchParams(location.search).get('variant');
  return VARIANTS.some((x) => x.key === v) ? (v as Key) : 'A';
};
const setVariant = (v: Key) => { const u = new URL(location.href); u.searchParams.set('variant', v); history.replaceState(null, '', u); bump(); };
function useScripts(wsId: string): { v: Key; list: Script[] } {
  useVersion();
  return { v: variantNow(), list: (FIXTURES[wsId] ?? []).filter((s) => !stopped.has(s.id)) };
}
const stop = (s: Script) => (e: React.MouseEvent) => { e.stopPropagation(); stopped.add(s.id); bump(); };
function useTick() { const [, set] = useState(0); useEffect(() => { const t = setInterval(() => set((n) => n + 1), 1000); return () => clearInterval(t); }, []); }
const age = (s: Script) => { const m = Math.floor((Date.now() - s.startedAt) / 60_000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60}`; };
const seenAgo = (s: Script) => { const sec = Math.floor((Date.now() - T0 + 9000) / 1000) % s.every; return sec < 60 ? `il y a ${sec} s` : `il y a ${Math.floor(sec / 60)} min`; };
const Prompt = () => <span className="bs-prompt" aria-hidden="true">›_</span>;

// ── A — one line per script under the row, opens in place ──
export function BsRowLines({ wsId }: { wsId: string }) {
  const { v, list } = useScripts(wsId);
  const [open, setOpen] = useState<string | null>(null);
  useTick();
  useEffect(() => { window.dispatchEvent(new Event('resize')); }, [open, v, list.length]); // SelectionFrame re-measures the taller row
  if (v !== 'A' || !list.length) return null;
  return (
    <div className="bs-a">
      {list.map((s) => (
        <div key={s.id} className="bs-a-item" data-open={open === s.id}>
          <button type="button" className="bs-a-line" title={s.title} aria-expanded={open === s.id} onClick={(e) => { e.stopPropagation(); setOpen(open === s.id ? null : s.id); }}>
            <Prompt /><span className="bs-a-title">{s.title}</span><span className="bs-num">{age(s)}</span>
          </button>
          {open === s.id && (
            <div className="bs-a-more">
              <code>{s.line}</code><span>{seenAgo(s)}</span>
              <button type="button" className="bs-stop" onClick={stop(s)}>Arrêter</button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ── B — count on the row, strip above the composer ──
export function BsRowCount({ wsId }: { wsId: string }) {
  const { v, list } = useScripts(wsId);
  if (v !== 'B' || !list.length) return null;
  const label = `${list.length} script${list.length > 1 ? 's' : ''} en arrière-plan : ${list.map((s) => s.title).join(', ')}`;
  return <span className="bs-b-count" title={label} aria-label={label}><Prompt />{list.length}</span>;
}
export function BsStrip({ wsId }: { wsId: string }) {
  const { v, list } = useScripts(wsId);
  const [open, setOpen] = useState<string | null>(null);
  useTick();
  if (v !== 'B' || !list.length) return null;
  return (
    <div className="bs-b" role="region" aria-label="Scripts en arrière-plan">
      {list.map((s) => (
        <div key={s.id}>
          <div className="bs-b-line">
            <button type="button" className="bs-b-main" aria-expanded={open === s.id} onClick={() => setOpen(open === s.id ? null : s.id)}>
              <Prompt /><span className="bs-b-title">{s.title}</span>
              <code className="bs-b-last">{s.line}</code>
              <span className="bs-num">{seenAgo(s)}</span>
            </button>
            <span className="bs-num">tourne depuis {age(s)}</span>
            <button type="button" className="bs-stop" onClick={stop(s)}>Arrêter</button>
          </div>
          {open === s.id && <pre className="bs-tail">{`$ ${s.command}\n${s.tail.slice(-8).join('\n')}`}</pre>}
        </div>
      ))}
    </div>
  );
}

// ── C — own glyph on the row, right column with the live output ──
export function BsGlyph({ wsId, children }: { wsId: string; children: React.ReactNode }) {
  const { v, list } = useScripts(wsId);
  if (v !== 'C' || !list.length) return <>{children}</>;
  return <span className="bs-c-glyph" role="img" aria-label="En veille : un script tourne" title={`En veille — ${list.map((s) => s.title).join(', ')}`}>›_</span>;
}
export function BsColumn({ wsId }: { wsId: string }) {
  const { v, list } = useScripts(wsId);
  useTick();
  if (v !== 'C' || !list.length) return null;
  return (
    <aside className="bs-c" aria-label="Scripts en arrière-plan">
      <h2>Scripts <span className="bs-num">{list.length}</span></h2>
      {list.map((s) => (
        <section key={s.id}>
          <div className="bs-c-title">{s.title}</div>
          <div className="bs-c-meta"><span>depuis {age(s)}</span><span>écrit {seenAgo(s)}</span><button type="button" className="bs-stop" onClick={stop(s)}>Arrêter</button></div>
          <pre className="bs-tail">{`$ ${s.command}\n${s.tail.join('\n')}`}</pre>
        </section>
      ))}
    </aside>
  );
}

// ── switcher ──
export function BsSwitcher() {
  useVersion();
  const v = variantNow();
  const i = VARIANTS.findIndex((x) => x.key === v);
  const go = (d: number) => setVariant(VARIANTS[(i + d + VARIANTS.length) % VARIANTS.length].key);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const el = document.activeElement as HTMLElement | null;
      if (!e.altKey && el?.closest('input, textarea, [contenteditable="true"]')) return;
      e.preventDefault();
      go(e.key === 'ArrowLeft' ? -1 : 1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  if (!(import.meta as { env?: { DEV?: boolean } }).env?.DEV) return null;
  return (
    <div className="bs-switcher" role="toolbar" aria-label="Variantes du prototype">
      <button type="button" onClick={() => go(-1)} aria-label="Variante précédente">←</button>
      <span>{v} — {VARIANTS[i].name}</span>
      <button type="button" onClick={() => go(1)} aria-label="Variante suivante">→</button>
      <button type="button" onClick={() => { stopped.clear(); bump(); }}>Relancer les scripts</button>
    </div>
  );
}
