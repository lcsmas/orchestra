// PROTOTYPE: invented content, built by the REAL prompt builders so the parsing is honest.
import { buildDemandePrompt } from '../../shared/slack-thread-prompt';
import { buildWakeOrder } from '../../shared/bus-wake';
import type { AgentQueuedPrompt } from '../../shared/types';
const T = 1798016582;
const ts = (n: number) => `${T + n}.000100`;
const names = { UOWNER: 'Lucas', UMATE: 'Camille', UBOT: 'orchestra' };
const thread = [
  { ts: ts(0), user: 'UOWNER', text: '<@UBOT> vas-y, fais-le' },
  { ts: ts(115), user: 'UOWNER', text: 'et du coup <@UMATE> on accepte le cache temporaire ? vu que la file de jobs attend encore' },
  { ts: ts(170), user: 'UMATE', text: '<@UOWNER> La file est sur Postgres de toute façon.\nLe cache, on peut le rendre permanent au pire ? C’est le moment de le faire proprement.' },
  { ts: ts(217), user: 'UOWNER', text: 'ah bah ouais c’est vrai' },
];
const slack = (request: string, messages: typeof thread, at: number) =>
  buildDemandePrompt({ request, requestTs: ts(at), ownerId: 'UOWNER', messages, lastReplyTs: ts(-10), names });
export const fixtureQueue: AgentQueuedPrompt[] = [
  { id: 'q1', text: slack('vas-y, fais-le', [], 0), coalesceWithNext: true },
  { id: 'q2', text: buildWakeOrder(['90d69cf1-c149-430c-b185-fb53d2de8d85'], { newCount: 1, unackedCount: 1, oldestAt: (T + 220) * 1000 }), coalesceWithNext: true },
  { id: 'q3', text: slack('ok on garde le cache permanent, mets à jour la PR', thread, 240), coalesceWithNext: true },
  { id: 'q4', text: 'et pense à relancer les tests d’intégration avant de pousser, la dernière fois ils étaient rouges sur la partie cache', coalesceWithNext: false },
];
export const fixtureMessages = [
  { id: 'm1', role: 'user', done: true, text: 'Compare un cache temporaire et un cache permanent pour les produits.' },
  { id: 'm2', role: 'assistant', done: true, text: 'Le cache temporaire suffit pour débloquer la file, mais il faudra le refaire.\n\n- **Temporaire** : une demi-journée, à jeter ensuite.\n- **Permanent** : invalidation à écrire, mais utile aussi pour le catalogue.\n\nJe recommande le permanent si personne n’attend la livraison cette semaine.' },
  { id: 'm3', role: 'user', done: true, text: 'Montre-moi où brancher l’invalidation.' },
  { id: 'm4', role: 'assistant', done: true, text: 'Je parcours les écritures sur `products` pour trouver le point commun.\n\nTrois chemins écrivent un produit : l’admin, l’import nocturne et la synchronisation des stocks. Les trois passent par `ProductRepository.save`, c’est donc là que l’invalidation doit vivre.' },
];
