// PROTOTYPE — throwaway, not production. Run: `pnpm proto:transcript`.
// Question: « les sorties de l'Agent view ne sont pas très lisibles — qu'est-ce qui les rendrait lisibles ? »
// Four renderings of the SAME transcript and the SAME structure (real components + real CSS): only highlight, palette and
// markdown formatting change, via `?variant=` (←/→). Two live settings: prose size (`?size=`) and column width (`?col=`).
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import '../agent-view-defaults.css';
import '../agent-view-structure.css';
import '../agent-view-theme.css';
import '../agent-view-flat.css';
import './variants.css';
import type { RenderMessage } from '../../shared/types';
import { buildRenderItems, type RenderItem } from '../../shared/agent-render-items';
import { AgentMessage } from '../components/agent/AgentMessage';
import { ToolGroup } from '../components/agent/ToolGroup';
import { messages as conversation } from './fixture';

const VARIANTS = [
  { key: 'A', name: 'Actuel' },
  { key: 'C1', name: 'Encres — ambre' },
  { key: 'C2', name: 'Encres — menthe' },
  { key: 'C3', name: 'Encres — lilas' },
  { key: 'C4', name: 'Encres — ambre en pastille' },
] as const;
type Key = (typeof VARIANTS)[number]['key'];
const COL_FULL = 1600;

function Item({ item, map }: { item: RenderItem; map?: (m: RenderMessage) => RenderMessage }) {
  if (item.kind === 'tool-group') return <ToolGroup rows={item.rows} />;
  if (item.kind !== 'message') return null;
  return (
    <>
      {item.divider ? (
        <div className="av-turn-divider">
          <span className="av-turn-divider-label">{item.divider.time}</span>
        </div>
      ) : null}
      <AgentMessage message={map ? map(item.message) : item.message} />
    </>
  );
}

// C, D: the « → » line of a bullet becomes a sub-line (a quote inside the item) — text-level, no new component.
const arrowsToSublines = (m: RenderMessage): RenderMessage =>
  m.role === 'assistant' && m.text ? { ...m, text: m.text.replace(/^(\s+)→ /gm, '$1> ') } : m;

function Transcript({ variant, messages }: { variant: Key; messages: RenderMessage[] }) {
  const map = variant === 'A' ? undefined : arrowsToSublines;
  return (
    <>
      {buildRenderItems(messages).map((it) => (
        <div className="av-row" key={it.id}>
          <Item item={it} map={map} />
        </div>
      ))}
    </>
  );
}

// ── state readout: what the reader's eye actually gets ──
function useProseStats(dep: string, listRef: React.RefObject<HTMLDivElement | null>) {
  const [stats, setStats] = useState('');
  useLayoutEffect(() => {
    const measure = () => {
      const list = listRef.current;
      if (!list) return;
      const ps = [...list.querySelectorAll<HTMLElement>('.av-message-assistant .av-md-p, .av-message-assistant .av-md li')];
      const p = ps.sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0))[0];
      if (!p) return;
      const cs = getComputedStyle(p);
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const text = p.textContent ?? '';
      const perChar = ctx.measureText(text).width / text.length;
      setStats(`prose ${cs.fontSize} · ~${Math.round(p.clientWidth / perChar)} car./ligne `);
    };
    measure();
    const t = setTimeout(measure, 300);
    window.addEventListener('resize', measure);
    return () => {
      clearTimeout(t);
      window.removeEventListener('resize', measure);
    };
  }, [dep, listRef]);
  return stats;
}

function App() {
  const read = (): Key => {
    const v = new URLSearchParams(location.search).get('variant')?.toUpperCase();
    return VARIANTS.some((x) => x.key === v) ? (v as Key) : 'A';
  };
  const [variant, setVariant] = useState<Key>(read);
  const listRef = useRef<HTMLDivElement>(null);
  const num = (k: string, d: number) => Number(new URLSearchParams(location.search).get(k)) || d;
  const [size, setSize] = useState(() => num('size', 13));
  const [col, setCol] = useState(() => num('col', COL_FULL));
  const [doc, setDoc] = useState<'conv' | 'md'>(() => (new URLSearchParams(location.search).get('doc') === 'md' ? 'md' : 'conv'));
  const [sink, setSink] = useState('');
  useEffect(() => {
    void fetch('/kitchen-sink.md').then((r) => r.text()).then(setSink);
  }, []);
  const shown: RenderMessage[] =
    doc === 'conv'
      ? conversation
      : [
          { id: 'ku', role: 'user', text: 'montre-moi tout le markdown', done: true },
          { id: 'ka', role: 'assistant', text: sink, done: true },
        ];
  const stats = useProseStats(`${variant}:${size}:${col}:${doc}:${sink.length}`, listRef);
  useEffect(() => {
    const u = new URL(location.href);
    u.searchParams.set('size', String(size));
    u.searchParams.set('col', String(col));
    u.searchParams.set('doc', doc);
    history.replaceState(null, '', u);
  }, [size, col, doc]);
  const idx = VARIANTS.findIndex((v) => v.key === variant);
  const go = (d: number) => {
    const next = VARIANTS[(idx + d + VARIANTS.length) % VARIANTS.length].key;
    const u = new URL(location.href);
    u.searchParams.set('variant', next);
    history.replaceState(null, '', u);
    setVariant(next);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest('input, textarea, [contenteditable]')) return;
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className="proto-app">
      <aside className="proto-sidebar">
        <div className="proto-sidebar-title">orchestra</div>
        {['mutants-rouges-daemon', 'verdict-impl-NMC-8074', 'boucle-fanout-771', 'acces-mobile-fu'].map((w, i) => (
          <div key={w} className={`proto-ws ${i === 0 ? 'is-active' : ''}`}>
            <span className="proto-ws-dot" />
            {w}
          </div>
        ))}
      </aside>
      <main className="proto-pane">
        <div className="proto-toolbar">mutants-rouges-daemon · Agent</div>
        <div
          className="av-view active"
          data-proto={variant}
          data-ink={variant === 'A' ? undefined : '1'}
          style={{ '--av-fs-body': `${size}px`, '--proto-col': col >= COL_FULL ? 'none' : `${col}px` } as React.CSSProperties}
        >
          <div className="av-message-list" ref={listRef}>
            <div className="av-message-list-inner">
              <Transcript variant={variant} messages={shown} />
            </div>
          </div>
          <div className="proto-composer">Message…</div>
        </div>
      </main>
      <div className="proto-switcher">
        <button type="button" onClick={() => go(-1)} aria-label="Variante précédente">←</button>
        <span className="proto-switcher-label">
          <b>{variant}</b> ({VARIANTS[idx].name})<small>{stats}</small>
        </span>
        <button type="button" onClick={() => go(1)} aria-label="Variante suivante">→</button>
        <button type="button" className="proto-doc" onClick={() => setDoc(doc === 'conv' ? 'md' : 'conv')}>
          {doc === 'conv' ? 'conversation' : 'tout le markdown'}
        </button>
        <label>
          prose {size}px
          <input type="range" min={12} max={17} step={1} value={size} onChange={(e) => setSize(Number(e.target.value))} />
        </label>
        <label>
          colonne {col >= COL_FULL ? 'pleine' : `${col}px`}
          <input type="range" min={600} max={COL_FULL} step={50} value={col} onChange={(e) => setCol(Number(e.target.value))} />
        </label>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
