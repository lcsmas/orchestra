// PROTOTYPE, throwaway — « how long did this Boucle take? » Three variants inside the real NoAgentPane, switchable via ?variant=A|B|C (`pnpm run prototype:boucle`).
//   A « Tile + column »: the smallest change.  B « Timeline »: the table becomes a Gantt.  C « Against past Boucles »: one big number, where the time went, history.
import { useEffect, useState, type ReactNode } from 'react';
import type { BoardRow } from '../../shared/noagent-pane';

export type Phase = 'impl' | 'wait' | 'review' | 'fix' | 'merge';
export interface ProtoTiming {
  start: number; end: number; running: boolean;
  tickets: Record<string, { start: number; end: number; segs: Array<{ p: Phase; a: number; b: number }> }>;
  history: Array<{ id: string; at: number; ms: number; tickets: number; merged: number; current: boolean }>;
}
const PHASE: Record<Phase, string> = { impl: 'Implementation', wait: 'Waiting (CI or another ticket)', review: 'Review', fix: 'Corrections', merge: 'Approved, waiting to merge' };
const PHASES = Object.keys(PHASE) as Phase[];
export const dur = (ms: number): string => {
  const m = Math.round(ms / 60000);
  return m < 1 ? `${Math.round(ms / 1000)} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`;
};
const clock = (t: number): string => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const params = () => new URLSearchParams(location.search);

export function useProto(): { variant: string; timing: ProtoTiming | null } {
  const [variant, setVariant] = useState(params().get('variant') ?? 'A');
  const [timing, setTiming] = useState<ProtoTiming | null>(null);
  useEffect(() => {
    void fetch(`/proto/timing${location.search}`).then((r) => r.json()).then(setTiming);
    const on = () => setVariant(params().get('variant') ?? 'A');
    addEventListener('popstate', on);
    return () => removeEventListener('popstate', on);
  }, []);
  return { variant, timing };
}

const Legend = () => <div className="pt-legend">{PHASES.map((p) => <span key={p}><i className={`pt-${p}`} />{PHASE[p]}</span>)}</div>;
const State = ({ r }: { r: BoardRow }) => <span className={`av-noagent-state av-noagent-state-${r.state}`}>{r.state === 'nominated' ? 'in review' : r.state === 'started' ? 'in progress' : r.state}</span>;

/** A — a first tile, and « Since » replaced by « Took ». */
export function VariantATile({ t }: { t: ProtoTiming }) {
  return (
    <div className="av-noagent-tile" data-testid="pt-a">
      <span className="av-noagent-k">{t.running ? 'Running for' : 'Took'}</span>
      <span className="av-noagent-v">{dur(t.end - t.start)}</span>
      <span className="pt-sub">{clock(t.start)} → {t.running ? 'now' : clock(t.end)}</span>
    </div>
  );
}
export function VariantATable({ rows, t }: { rows: BoardRow[]; t: ProtoTiming }) {
  const max = Math.max(1, ...Object.values(t.tickets).map((x) => x.end - x.start));
  return (
    <div className="av-noagent-tablewrap"><table className="av-noagent-table">
      <thead><tr><th>Ticket</th><th>Title</th><th>State</th><th>Who has the turn</th><th>{t.running ? 'So far' : 'Took'}</th><th>PR</th></tr></thead>
      <tbody>{rows.map((r) => {
        const x = t.tickets[r.ticket];
        return (
          <tr key={r.ticket}>
            <td className="av-noagent-num">{r.ticket}</td><td>{r.title}</td><td><State r={r} /></td><td>{r.state === 'merged' ? '—' : r.turn}</td>
            <td className="av-noagent-num">{x && <>{dur(x.end - x.start)}<span className="pt-mini"><i style={{ width: `${((x.end - x.start) / max) * 100}%` }} /></span></>}</td>
            <td className="av-noagent-num">{r.pr ? `#${r.pr}` : ''}</td>
          </tr>
        );
      })}</tbody>
    </table></div>
  );
}

/** B — the run on a time axis; replaces the tiles AND the table. */
export function VariantB({ rows, t }: { rows: BoardRow[]; t: ProtoTiming }) {
  const span = Math.max(1, t.end - t.start);
  const pc = (x: number) => `${((x - t.start) / span) * 100}%`;
  const step = [5, 10, 15, 30, 60, 120, 240].find((m) => span / (m * 60000) <= 7) ?? 480;
  const ticks: number[] = [];
  for (let m = 0; m * 60000 < span * 0.94; m += step) ticks.push(m);
  return (
    <section className="pt-b" data-testid="pt-b">
      <div className="pt-b-top"><b>{dur(span)}</b><span>{clock(t.start)} → {t.running ? 'now' : clock(t.end)}</span><Legend /></div>
      <div className="pt-b-row pt-b-axis"><span /><div className="pt-b-track">{ticks.map((m) => <span key={m} style={{ left: `${((m * 60000) / span) * 100}%` }}>{m === 0 ? '0' : dur(m * 60000)}</span>)}</div><span>{t.running ? 'So far' : 'Took'}</span></div>
      {rows.map((r) => {
        const x = t.tickets[r.ticket];
        return (
          <div className="pt-b-row" key={r.ticket}>
            <div className="pt-b-name"><span className="av-noagent-num">#{r.ticket}</span><span title={r.title}>{r.title}</span></div>
            <div className="pt-b-track">
              {ticks.map((m) => <em key={m} style={{ left: `${((m * 60000) / span) * 100}%` }} />)}
              {x?.segs.map((s, i) => <i key={i} className={`pt-${s.p}`} title={`${PHASE[s.p]}: ${dur(s.b - s.a)} (${clock(s.a)} → ${clock(s.b)})`} style={{ left: pc(s.a), width: `max(2px, calc(${((s.b - s.a) / span) * 100}% - 1px))` }} />)}
            </div>
            <span className="av-noagent-num">{x ? dur(x.end - x.start) : '—'}</span>
          </div>
        );
      })}
    </section>
  );
}

/** C — one number, where the tickets' time went, and this Boucle among the past ones. */
export function VariantC({ t, children }: { t: ProtoTiming; children: ReactNode }) {
  const total = t.end - t.start;
  const sum = Object.fromEntries(PHASES.map((p) => [p, 0])) as Record<Phase, number>;
  for (const x of Object.values(t.tickets)) for (const s of x.segs) sum[s.p] += s.b - s.a;
  const all = Math.max(1, PHASES.reduce((n, p) => n + sum[p], 0));
  const past = t.history.filter((h) => !h.current).map((h) => h.ms).sort((a, b) => a - b);
  const median = past.length ? (past[(past.length - 1) >> 1] + past[past.length >> 1]) / 2 : 0;
  const max = Math.max(total, ...t.history.map((h) => h.ms));
  return (
    <>
      <section className="pt-c" data-testid="pt-c">
        <div className="pt-c-hero">
          <span className="av-noagent-k">{t.running ? 'Running for' : 'This Boucle took'}</span>
          <strong>{dur(total)}</strong>
          <span className="pt-sub">{clock(t.start)} → {t.running ? 'now' : clock(t.end)}</span>
          {past.length > 0 && <span className="pt-sub">median of {past.length} other Boucles: {dur(median)}</span>}
        </div>
        <div className="pt-c-where">
          <span className="av-noagent-k">Where the tickets' time went</span>
          {PHASES.map((p) => <div key={p}><span>{PHASE[p]}</span><span className="pt-c-bar"><i className={`pt-${p}`} style={{ width: `${(sum[p] / all) * 100}%` }} /></span><b>{Math.round((sum[p] / all) * 100)} %</b></div>)}
        </div>
        <div className="pt-c-hist">
          <span className="av-noagent-k">Last {t.history.length} Boucles</span>
          <div className="pt-c-cols">{t.history.map((h) => <div key={h.id} className={h.current ? 'pt-now' : ''} title={`${new Date(h.at).toLocaleString('fr-FR')} — ${dur(h.ms)}, ${h.merged}/${h.tickets} merged`}><i style={{ height: `${Math.max(3, (h.ms / max) * 100)}%` }} /><span>{h.tickets}</span></div>)}</div>
          <span className="pt-sub">number under each bar = tickets in the run</span>
        </div>
      </section>
      {children}
    </>
  );
}

const NAMES: Record<string, string> = { A: 'Tile + column', B: 'Timeline', C: 'Against past Boucles' };
export function PrototypeSwitcher({ current }: { current: string }) {
  const go = (d: number) => {
    const k = Object.keys(NAMES);
    const q = params();
    q.set('variant', k[(k.indexOf(current) + d + k.length) % k.length]);
    history.replaceState(null, '', `?${q}`);
    dispatchEvent(new PopStateEvent('popstate'));
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest?.('input,textarea,select,[contenteditable]')) return;
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    addEventListener('keydown', on);
    return () => removeEventListener('keydown', on);
  });
  const mid = params().has('at');
  const toggle = () => { const q = params(); if (mid) q.delete('at'); else q.set('at', '0.5'); location.search = q.toString(); };
  return <div className="pt-switch"><button aria-label="Previous variant" onClick={() => go(-1)}>←</button><span>{current} ({NAMES[current]})</span><button aria-label="Next variant" onClick={() => go(1)}>→</button><button onClick={toggle}>{mid ? 'Show finished' : 'Show mid-run'}</button></div>;
}
