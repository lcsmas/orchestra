// PROTOTYPE (throwaway): variant + invented waits, in memory. Null outside the harness = today's sidebar.
import { useSyncExternalStore } from 'react';
export const VARIANTS = [
  { key: 'A', name: 'Liste', note: 'Une ligne par attente, la plus ancienne en haut. Clique pour ouvrir l’agent et répondre.' },
  { key: 'B', name: 'Une à la fois', note: 'La plus ancienne s’affiche avec la fin du message. Tu réponds dans la barre latérale.' },
  { key: 'C', name: 'Sur place', note: 'Pas de section : chaque agent dit ce qu’il attend, sous son nom. La barre du haut saute au suivant.' },
] as const;
export const COUNTS = [0, 1, 4, 9] as const;
export interface Wait { id: string; line: string; tail: string; min: number; doubt?: boolean }
interface S { variant: string; count: number; width: number; waits: Wait[]; log: string }
let all: Wait[] = [];
let state: S | null = null;
const subs = new Set<() => void>();
const emit = (p: Partial<S>) => { state = { ...state!, ...p }; subs.forEach((f) => f()); };
const query = (k: string, v: string) => { const u = new URL(location.href); u.searchParams.set(k, v); history.replaceState(null, '', u); };
const pick = (n: number) => all.slice(0, n).sort((a, b) => b.min - a.min);
export function initProto(waits: Wait[]) {
  all = waits;
  const q = new URLSearchParams(location.search);
  const v = q.get('variant') ?? '';
  const count = q.has('count') ? Number(q.get('count')) : 4;
  state = { variant: VARIANTS.some((x) => x.key === v) ? v : 'A', count, width: Number(q.get('width')) || 340, waits: pick(count), log: '' };
}
export const setVariant = (v: string) => { query('variant', v); emit({ variant: v, waits: pick(state!.count), log: '' }); };
export const setCount = (n: number) => { query('count', String(n)); emit({ count: n, waits: pick(n), log: '' }); };
export const setWidth = (n: number) => { query('width', String(n)); emit({ width: n }); };
export const settle = (id: string, log: string) => emit({ waits: state!.waits.filter((w) => w.id !== id), log });
export const useProto = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => state);
export const ageOf = (m: number) => (m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} j`);
