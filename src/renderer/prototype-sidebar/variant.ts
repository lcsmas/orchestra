// PROTOTYPE (throwaway): null outside the proto harness = today's sidebar.
import { useEffect, useState } from 'react';
export type Variant = '0' | 'A' | 'B' | 'C';
export const VARIANTS: { key: Variant; name: string; note: string }[] = [
  { key: '0', name: 'Actuelle', note: 'Une section par repo, même vide.' },
  { key: 'A', name: 'Une ligne repliée', note: 'Les repos sans agent tiennent dans une ligne en bas ; un clic les déplie en lignes serrées.' },
  { key: 'B', name: 'Pastilles', note: 'Tous les noms restent visibles, côte à côte ; un clic sur un nom y lance un agent.' },
  { key: 'C', name: 'Cachés', note: 'Rien dans la liste ; on les retrouve dans le menu « + New ».' },
];
const read = (): Variant | null => {
  if (!(window as unknown as { __ORCH_PROTO__?: boolean }).__ORCH_PROTO__) return null;
  const v = new URLSearchParams(location.search).get('variant');
  return VARIANTS.some((x) => x.key === v) ? (v as Variant) : 'A';
};
export function useVariant() {
  const [v, setV] = useState(read);
  useEffect(() => {
    const f = () => setV(read());
    window.addEventListener('proto-variant', f);
    return () => window.removeEventListener('proto-variant', f);
  }, []);
  return v;
}
