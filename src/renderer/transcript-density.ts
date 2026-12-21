// Transcript reading settings — prose size and column width of the Agent view — set by the human in the "Aa"
// window (SidebarAppearanceSettings), persisted in localStorage like the sidebar density, applied as the
// --av-prose / --av-col knobs of agent-view-theme.css. Picked from the prototype branch prototype/transcript-inks.
import { useSyncExternalStore } from 'react';

export type TranscriptDensity = { font: number; col: number };
/** `col` at its maximum means "full width" (no column). */
export const TRANSCRIPT_LIMITS = {
  font: { min: 12, max: 17, step: 1 },
  col: { min: 600, max: 1600, step: 50 },
} as const;
export const COL_FULL = TRANSCRIPT_LIMITS.col.max;
export const DEFAULT_TRANSCRIPT: TranscriptDensity = { font: 14, col: COL_FULL };
export const TRANSCRIPT_KEY = 'orchestra.transcriptDensity';

const snap = (v: unknown, k: keyof TranscriptDensity): number => {
  const { min, max, step } = TRANSCRIPT_LIMITS[k];
  const n = typeof v === 'number' && Number.isFinite(v) ? v : DEFAULT_TRANSCRIPT[k];
  return Math.min(max, Math.max(min, Math.round(n / step) * step));
};
/** Clamp + snap every field; anything unreadable falls back to the default for that field. */
export function normalizeTranscript(v: unknown): TranscriptDensity {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return { font: snap(o.font, 'font'), col: snap(o.col, 'col') };
}
export function parseTranscript(raw: string | null): TranscriptDensity {
  if (!raw) return { ...DEFAULT_TRANSCRIPT };
  try { return normalizeTranscript(JSON.parse(raw)); } catch { return { ...DEFAULT_TRANSCRIPT }; }
}
/** The inline style `.av-view` carries; the theme reads these two knobs. */
export function transcriptVars(d: TranscriptDensity): Record<string, string> {
  return { '--av-prose': `${d.font}px`, '--av-col': d.col >= COL_FULL ? 'none' : `${d.col}px` };
}
export const colLabel = (col: number): string => (col >= COL_FULL ? 'Full' : `${col}px`);

// ── store (renderer only) ───────────────────────────────────────────────────
let current: TranscriptDensity | null = null;
const subs = new Set<() => void>();
function read(): TranscriptDensity {
  if (!current) {
    try { current = parseTranscript(localStorage.getItem(TRANSCRIPT_KEY)); } catch { current = { ...DEFAULT_TRANSCRIPT }; }
  }
  return current;
}
export function setTranscriptDensity(d: TranscriptDensity): void {
  current = normalizeTranscript(d);
  try { localStorage.setItem(TRANSCRIPT_KEY, JSON.stringify(current)); } catch { /* best-effort, like the other UI prefs */ }
  subs.forEach((f) => f());
}
export function useTranscriptDensity(): TranscriptDensity {
  return useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, read);
}
