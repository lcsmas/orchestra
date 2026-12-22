// PROTOTYPE — throwaway. Never merge.
//
// Question: Opus 5.6 can return a readable summary of its reasoning (`thinking.display: 'summarized'`);
// where does the agent view show it? Variants on the real transcript, `?variant=`:
//   0  Aujourd'hui        — « Thinking… » while the block is open, then nothing
//   A  Ligne repliée      — one line in the tool-line rhythm (duration + first words), a click opens the text
//   B  Narration          — the text itself, always readable, dimmed, clamped to 3 lines once finished
//   C  Colonne            — the transcript stays as it is; a right column holds the thread of thoughts
// Data = one real turn (turn.json, 5 thoughts, 13 tools). « Rejouer en direct » replays it at its real pace.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { AgentSession, RenderMessage } from '../../../../shared/types';
import { toolLine } from '../../../../shared/tool-line';
import { MarkdownView } from '../MarkdownView';
import './reasoning-prototype.css';

const VARIANTS = [
  { key: '0', name: "Aujourd'hui" },
  { key: 'A', name: 'Ligne repliée' },
  { key: 'B', name: 'Narration' },
  { key: 'C', name: 'Colonne' },
] as const;
type Key = (typeof VARIANTS)[number]['key'];

const subs = new Set<() => void>();
const variantNow = (): Key => {
  const v = new URLSearchParams(location.search).get('variant');
  return VARIANTS.some((x) => x.key === v) ? (v as Key) : 'A';
};
const setVariant = (v: Key) => {
  const u = new URL(location.href);
  u.searchParams.set('variant', v);
  history.replaceState(null, '', u);
  subs.forEach((f) => f());
};
export const useRsVariant = (): Key =>
  useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, variantNow);

const secs = (m: RenderMessage) => (m.thinkingMs ? `${Math.max(1, Math.round(m.thinkingMs / 1000))}s` : '');
const plain = (t: string) => t.replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();
/** While it streams: the sentence being written. */
const lastSentence = (t: string) => plain(t).split(/(?<=[.!?:])\s+/).at(-1) ?? '';

export function RsInline({ v, message }: { v: 'A' | 'B'; message: RenderMessage }) {
  return v === 'A' ? <VariantA message={message} /> : <VariantB message={message} />;
}

// ── A — a line among the tool lines ──
function VariantA({ message: m }: { message: RenderMessage }) {
  const [open, setOpen] = useState(false);
  const text = m.thinkingText ?? '';
  const live = !!m.thinking;
  return (
    <div className="rs-a" data-live={live}>
      <button type="button" className="rs-a-line" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="rs-a-glyph" aria-hidden="true">✻</span>
        <span className="rs-a-verb">{live ? 'Thinking' : `Thought ${secs(m)}`}</span>
        <span className="rs-a-text">{live ? lastSentence(text) : plain(text)}</span>
      </button>
      {open && <div className="rs-a-body av-md"><MarkdownView text={text.trim()} done={!live} /></div>}
    </div>
  );
}

// ── B — the reasoning reads as the agent talking to itself ──
function VariantB({ message: m }: { message: RenderMessage }) {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const live = !!m.thinking;
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open && !live) setLong(el.scrollHeight > el.clientHeight + 2);
  }, [m.thinkingText, open, live]);
  return (
    <div className="rs-b" data-live={live}>
      <div ref={ref} className="rs-b-text av-md" data-clamp={!open && !live}>
        {m.thinkingText ? <MarkdownView text={m.thinkingText.trim()} done={!live} /> : <span className="av-thinking-label">Thinking…</span>}
      </div>
      {!live && long && (
        <button type="button" className="rs-b-more" onClick={() => setOpen(!open)}>{open ? 'Show less' : 'Show all'}</button>
      )}
    </div>
  );
}

// ── C — a column: each thought, then what the agent did with it ──
interface Thought { m: RenderMessage; did: string[] }
function thoughtsOfLastTurn(session: AgentSession | undefined): Thought[] {
  const all = session?.messages ?? [];
  const from = all.map((m) => m.role).lastIndexOf('user');
  const out: Thought[] = [];
  for (const m of all.slice(from + 1)) {
    if (m.thinkingText || m.thinking) out.push({ m, did: [] });
    else if (m.role === 'tool' && out.length) out.at(-1)!.did.push(toolLine(m).label);
    else if (m.text && out.length) out.at(-1)!.did.push('Wrote to you');
  }
  return out;
}
export function RsColumn({ session }: { session: AgentSession | undefined }) {
  const v = useRsVariant();
  const ref = useRef<HTMLElement>(null);
  const list = v === 'C' ? thoughtsOfLastTurn(session) : [];
  const running = !!session?.running;
  const size = list.reduce((n, t) => n + (t.m.thinkingText?.length ?? 0) + t.did.length, 0);
  useEffect(() => { if (running && ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [size, running]);
  if (v !== 'C') return null;
  return (
    <aside className="rs-c" aria-label="Reasoning" ref={ref}>
      <h2>Reasoning</h2>
      {list.length === 0 && <p className="rs-c-empty">{running ? 'No thought yet in this turn.' : 'This turn had no reasoning to show.'}</p>}
      {list.map(({ m, did }) => (
        <section key={m.id} data-live={!!m.thinking}>
          <div className="rs-c-time">{m.thinking ? 'Thinking' : `Thought ${secs(m)}`}</div>
          <div className="rs-c-text av-md"><MarkdownView text={(m.thinkingText ?? '').trim()} done={!m.thinking} /></div>
          {did.length > 0 && <ul>{did.map((d, i) => <li key={i} title={d}>{d}</li>)}</ul>}
        </section>
      ))}
    </aside>
  );
}

// ── switcher ──
export function RsSwitcher() {
  const v = useRsVariant();
  const i = VARIANTS.findIndex((x) => x.key === v);
  const go = (d: number) => setVariant(VARIANTS[(i + d + VARIANTS.length) % VARIANTS.length].key);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (!e.altKey && document.activeElement?.closest('input, textarea, [contenteditable="true"]')) return;
      e.preventDefault();
      go(e.key === 'ArrowLeft' ? -1 : 1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  if (!(import.meta as { env?: { DEV?: boolean } }).env?.DEV) return null;
  return (
    <div className="rs-switcher" role="toolbar" aria-label="Variantes du prototype">
      <button type="button" onClick={() => go(-1)} aria-label="Variante précédente">←</button>
      <span>{v} — {VARIANTS[i].name}</span>
      <button type="button" onClick={() => go(1)} aria-label="Variante suivante">→</button>
      <button type="button" onClick={() => (window as unknown as { __rsPlay?: (live: boolean) => void }).__rsPlay?.(true)}>Rejouer en direct</button>
    </div>
  );
}
