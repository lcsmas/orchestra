// PROTOTYPE — throwaway. Do not ship; do not import outside StructuredView.
//
// Question: "la barre du bas prend trop de place" — what should the composer's
// bottom bar look like once the never-used items are gone?
// Four variants of the composer bar, switchable from a floating pill
// (localStorage `orchestra.proto.composerBar`), on the real agent view:
//   A  Actuel            — today's bar + strip, untouched
//   B  Une ligne + anneau — no strip; context = ring pill in the bar; rare items in ⋯
//   C  Jauge en bordure  — no strip; context = the card's inner edge, % beside send
//   D  Carte nue         — card = input + mic + send only; controls as a caption line
// Decided with the user: folder + branch never used (dropped in B/C/D); voice
// edit, remote control, account rarely used (⋯ menu); context gauge kept but
// must be more visible and nicer.
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { AgentSession } from '../../../../shared/types';
import { describeContextGauge } from '../../../../shared/context-usage';
import { ContextBreakdownPanel } from '../ContextBreakdownPanel';
import './composer-bar-prototype.css';

export type ComposerBarVariant = 'A' | 'B' | 'C' | 'D';
const VARIANTS: { key: ComposerBarVariant; name: string }[] = [
  { key: 'A', name: 'Actuel' },
  { key: 'B', name: 'Une ligne + anneau' },
  { key: 'C', name: 'Jauge en bordure' },
  { key: 'D', name: 'Carte nue' },
];
const KEY = 'orchestra.proto.composerBar';
const DEMO_KEY = 'orchestra.proto.composerBar.demoPct';
const EVT = 'orchestra-proto-composer-bar';

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* prototype: in-memory miss is fine */
  }
  window.dispatchEvent(new Event(EVT));
}
function subscribe(cb: () => void) {
  window.addEventListener(EVT, cb);
  return () => window.removeEventListener(EVT, cb);
}

export function useComposerBarVariant(): ComposerBarVariant {
  const raw = useSyncExternalStore(subscribe, () => read(KEY));
  return VARIANTS.some((v) => v.key === raw) ? (raw as ComposerBarVariant) : 'A';
}
function useDemoPct(): number | null {
  const raw = useSyncExternalStore(subscribe, () => read(DEMO_KEY));
  return raw ? Number(raw) : null;
}

/** The switcher shows in dev, or in a built app once the key was set by hand. */
export function prototypeEnabled(): boolean {
  return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV) || read(KEY) !== null;
}

// ── Context gauge, three looks ───────────────────────────────────────────────

type Level = 'ok' | 'low' | 'critical';
function useGauge(session: AgentSession | undefined) {
  const demo = useDemoPct();
  const rawTurn = session?.lastTurn;
  const turn = rawTurn && !rawTurn.isError ? rawTurn : undefined;
  const view = describeContextGauge(session?.contextUsage, turn);
  if (demo !== null) {
    const level: Level = demo >= 90 ? 'critical' : demo >= 75 ? 'low' : 'ok';
    return { pct: demo, label: `${demo}%`, level, title: 'DEMO value (prototype)', usage: undefined };
  }
  if (!view) return null;
  const level: Level = view.level === 'critical' ? 'critical' : view.level === 'low' ? 'low' : 'ok';
  return {
    pct: view.fillPct,
    label: view.label,
    level,
    title: view.title,
    usage: view.expandable ? session?.contextUsage : undefined,
  };
}

export function ProtoGauge({
  session,
  look,
}: {
  session: AgentSession | undefined;
  look: 'ring' | 'edge' | 'meter';
}) {
  const g = useGauge(session);
  const [open, setOpen] = useState(false);
  if (!g) return null;
  const panel = open && g.usage && (
    <ContextBreakdownPanel usage={g.usage} onDismiss={() => setOpen(false)} />
  );
  const common = {
    type: 'button' as const,
    title: g.title,
    'data-level': g.level,
    onClick: () => g.usage && setOpen((v) => !v),
  };
  if (look === 'ring') {
    const r = 7;
    const c = 2 * Math.PI * r;
    return (
      <span className="pt-gauge-anchor pt-ring-anchor">
        <button {...common} className="pt-ring">
          <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <circle cx="9" cy="9" r={r} className="pt-ring-track" />
            <circle
              cx="9"
              cy="9"
              r={r}
              className="pt-ring-fill"
              strokeDasharray={`${(c * g.pct) / 100} ${c}`}
              transform="rotate(-90 9 9)"
            />
          </svg>
          <span className="pt-ring-label">{g.label}</span>
        </button>
        {panel}
      </span>
    );
  }
  if (look === 'edge') {
    return (
      <>
        <span className="pt-edge" data-level={g.level} aria-hidden="true">
          <span className="pt-edge-fill" style={{ width: `${g.pct}%` }} />
        </span>
        <span className="pt-gauge-anchor pt-edge-anchor">
          <button {...common} className="pt-edge-label">
            {g.label} <span className="pt-edge-unit">ctx</span>
          </button>
          {panel}
        </span>
      </>
    );
  }
  const segs = 12;
  const lit = Math.round((g.pct / 100) * segs);
  return (
    <span className="pt-gauge-anchor pt-meter-anchor">
      <button {...common} className="pt-meter">
        <span className="pt-meter-segs" aria-hidden="true">
          {Array.from({ length: segs }, (_, i) => (
            <span key={i} className="pt-meter-seg" data-on={i < lit ? '1' : '0'} />
          ))}
        </span>
        <span className="pt-meter-label">{g.label}</span>
      </button>
      {panel}
    </span>
  );
}

// ── ⋯ overflow: the rarely-used controls ─────────────────────────────────────

export function ProtoOverflow({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="pt-more">
      <button
        type="button"
        className="pt-more-btn"
        aria-expanded={open}
        aria-label="More controls"
        title="Remote control · compte · édition vocale"
        onClick={() => setOpen((v) => !v)}
      >
        ⋯
      </button>
      {/* Kept mounted (hidden) so RemoteControl's own state survives a close. */}
      <div className="pt-more-pop" data-open={open ? '1' : '0'}>
        {children}
        <div className="pt-more-hint">Édition vocale : Ctrl+Shift+M</div>
      </div>
    </span>
  );
}

// ── Floating switcher ────────────────────────────────────────────────────────

export function ComposerBarSwitcher() {
  const variant = useComposerBarVariant();
  const demo = useDemoPct();
  const idx = VARIANTS.findIndex((v) => v.key === variant);
  const go = (d: number) => write(KEY, VARIANTS[(idx + d + VARIANTS.length) % VARIANTS.length].key);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      e.preventDefault();
      go(e.key === 'ArrowLeft' ? -1 : 1);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  if (!prototypeEnabled()) return null;
  const demos = [null, 42, 82, 96];
  const nextDemo = demos[(demos.indexOf(demo) + 1) % demos.length];
  return (
    <div className="pt-switcher" role="toolbar" aria-label="Prototype variants">
      <button type="button" onClick={() => go(-1)} aria-label="Previous variant">
        ←
      </button>
      <span className="pt-switcher-label">
        {variant} ({VARIANTS[idx].name})
      </span>
      <button type="button" onClick={() => go(1)} aria-label="Next variant">
        →
      </button>
      <button
        type="button"
        className="pt-switcher-demo"
        title="Cycle a fake context reading (real → 42 → 82 → 96 %)"
        onClick={() => write(DEMO_KEY, nextDemo === null ? null : String(nextDemo))}
      >
        ctx: {demo === null ? 'réel' : `${demo}%`}
      </button>
    </div>
  );
}
