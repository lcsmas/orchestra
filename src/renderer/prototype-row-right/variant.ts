// PROTOTYPE (throwaway): null outside the proto harness = today's sidebar.
import { useEffect, useState } from 'react';
export const VARIANTS = [
  { key: '0', name: 'Actuelle', note: 'Chaque info se colle à la suivante : rien ne tombe au même endroit d’une ligne à l’autre.' },
  { key: 'A', name: 'Colonnes', note: 'Tout reste visible, chaque info a sa colonne. Le ticket est toujours au bord.' },
  { key: 'A2', name: 'Colonnes, sans scripts ni −', note: '↑ s’il reste à pousser, lignes ajoutées, ticket. Le détail est dans l’infobulle.' },
  { key: 'A3', name: 'Colonnes, + et − seulement', note: 'Lignes ajoutées, retirées, ticket. Ni scripts, ni commits à pousser.' },
  { key: 'A4', name: 'Scripts et ticket', note: 'Deux colonnes : les scripts qui tournent, le ticket. Plus de +/− ni de commits à pousser.' },
  { key: 'B', name: 'Ticket seul', note: 'Au repos, juste le ticket. Survole ou ouvre une ligne pour voir le reste.' },
  { key: 'C', name: 'Deuxième ligne', note: 'Rien à droite. Les infos passent sous le nom, en petit et en gris.' },
] as const;
const on = () => (window as unknown as { __ORCH_PROTO__?: boolean }).__ORCH_PROTO__ === true;
const read = () => {
  if (!on()) return null;
  const q = new URLSearchParams(location.search);
  const v = q.get('variant');
  return { variant: VARIANTS.some((x) => x.key === v) ? v! : 'A4', width: Number(q.get('width')) || 420 };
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
