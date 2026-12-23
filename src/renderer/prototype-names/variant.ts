// PROTOTYPE (throwaway): null outside the proto harness = today's sidebar.
import { useEffect, useState } from 'react';
export const VARIANTS = [
  { key: '0', name: 'Actuelle', note: 'La ligne affiche la branche git. Change le moment : les noms bougent.' },
  { key: 'A', name: 'Titre figé', note: 'Un titre lisible, écrit une fois. La branche reste dans l’infobulle.' },
  { key: 'B', name: 'Titre + ligne du moment', note: 'Le titre ne bouge pas ; la petite ligne dessous dit où en est l’agent.' },
  { key: 'C', name: 'Titre + rôle et ticket', note: 'Titre figé, rôle devant, numéro de ticket aligné à droite.' },
  { key: 'D', name: 'C sans « code »', note: 'Le rôle ne s’affiche que s’il est autre chose que « code ».' },
  { key: 'E', name: 'C en couleurs', note: 'Tous les rôles, une couleur par famille : organise, code, contrôle, explore.' },
] as const;
export const MOMENTS = ['Création', '1er message', 'Maintenant'] as const;
export const ORDERS = [
  { name: 'Actuel', note: 'Ordre de création, ou celui que tu as glissé à la souris.' },
  { name: 'Par étape', note: 'Enfants : organise, explore, code, contrôle, note. Rien ne saute.' },
  { name: 'Par ticket', note: 'Enfants : la vague d’abord, puis chaque ticket, du premier agent lancé au dernier.' },
  { name: 'Urgence', note: 'Tout : attend ta réponse, puis en cours, puis le reste. Les lignes bougent.' },
] as const;
export const GROUPS = [
  { name: 'Aucun', note: 'Les tickets se suivent sans séparation.' },
  { name: 'Espacés', note: 'Un espace entre les tickets, le numéro écrit une seule fois.' },
  { name: 'En-tête', note: 'Le ticket en titre, ses agents dessous sans répéter le nom.' },
  { name: 'Une ligne', note: 'Une ligne par ticket ; chaque étape est un bouton qui ouvre son agent.' },
] as const;
export interface NameInfo { title: string; history: string[]; now: string; merged?: boolean }
interface Proto { variant: string; moment: number; order: number; group: number; names: Record<string, NameInfo> }
const g = window as unknown as { __ORCH_PROTO__?: Record<string, NameInfo> };
const read = (): Proto | null => {
  if (!g.__ORCH_PROTO__) return null;
  const q = new URLSearchParams(location.search);
  const v = q.get('variant');
  return { variant: VARIANTS.some((x) => x.key === v) ? v! : 'E', group: Math.min(3, Number(q.get('group') ?? 0) || 0), order: Math.min(3, Number(q.get('order') ?? 0) || 0), moment: Math.min(2, Number(q.get('moment') ?? 2) || 0), names: g.__ORCH_PROTO__ };
};
export function setParam(k: string, v: string) {
  const url = new URL(location.href);
  url.searchParams.set(k, v);
  history.replaceState(null, '', url);
  window.dispatchEvent(new Event('proto-variant'));
}
export function useProto() {
  const [v, setV] = useState(read);
  useEffect(() => {
    const f = () => setV(read());
    window.addEventListener('proto-variant', f);
    return () => window.removeEventListener('proto-variant', f);
  }, []);
  return v;
}
