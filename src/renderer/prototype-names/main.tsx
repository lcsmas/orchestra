// PROTOTYPE (throwaway): what should a sidebar row print as the workspace's name, and does it move? ?variant=0|A|B|C&moment=0|1|2 on the real <Sidebar>.
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import '../pause-ui.css';
import '../vague-endormie.css';
import '../boucle-phase.css';
import '../sidebar-orca.css';
import '../background-scripts.css';
import './names.css';
import { PrototypeSwitcher } from './PrototypeSwitcher';

async function boot() {
  const store = await (await fetch('/__proto/store.json')).json();
  (window as unknown as { __ORCH_PROTO__: unknown }).__ORCH_PROTO__ = store.names;
  // Invented tree: one child per role (the live fleet only has `impl`).
  const base = store.workspaces.find((w: { parentId?: string }) => !w.parentId);
  const demo = (id: string, branch: string, title: string, status: string, parentId?: string) => {
    store.workspaces.unshift({ ...base, id, branch, name: branch, status, parentId, repoPath: store.repos[0].path, lastTurnStartAt: 1, statusText: undefined, hibernatedAt: undefined, loopingSince: undefined, autoUnread: false, markedUnread: false, unpushedAhead: 0, noAgent: branch.startsWith('boucle-') });
    store.names[id] = { title, history: [], now: '' };
  };
  // The real nesting: the agent that launched the Boucle > the Boucle > every agent of the Boucle.
  const B = 'demo-boucle';
  ([
    ['explo-plan-ab12cd34', 'Découper la vague paiement', 'idle', 2], ['accept-remboursement-901', 'Critères du remboursement', 'idle', 4],
    ['impl-remboursement-901', 'Bouton de remboursement', 'stopped', 5], ['review-remboursement-901', 'Bouton de remboursement', 'idle', 7],
    ['impl-remboursement-901', 'Bouton de remboursement, corrections', 'running', 10],
    ['impl-tarifs-902', 'Page des tarifs', 'stopped', 5.1, true], ['review-tarifs-902', 'Page des tarifs', 'stopped', 6, true],
    ['impl-export-903', 'Export comptable', 'waiting', 8],
  ] as [string, string, string, number, boolean?][]).map((x, i) => [x, i] as const).reverse().forEach(([[br, t, st, at, merged], i]) => {
    demo(`demo-${i}`, br, t, st, B);
    store.workspaces[0].createdAt = at;
    store.names[`demo-${i}`].merged = merged;
  });
  demo(B, 'boucle-paiement-900', 'Vague paiement', 'running', 'demo-root');
  store.workspaces[0].createdAt = 1;
  demo('demo-root', 'demo-lance-une-boucle', 'EXEMPLE : refonte du paiement', 'idle');
  const answers: Record<string, unknown> = {
    listWorkspaces: store.workspaces, listRepos: store.repos, listAccounts: store.accounts,
    noAgentPane: { phase: { kind: 'running', text: 'en cours — 1/3 fusionnés' } },
    listTickets: [], listRepoSyncStates: [], getAllAccountUsage: {}, getWorkspaceAccounts: {},
    busHumanGates: { gates: [] }, listSelfTuneRuns: [], getEnvStatus: [], getAppVersion: 'proto',
    getUsage: null, log: null, pauseOverview: null, memoryBanner: null, watchersStatus: null, blocHtmlEnabled: false, vagueMarks: null,
  };
  (window as unknown as { orchestra: unknown }).orchestra = new Proxy({}, {
    get: (_t, name: string) =>
      name.startsWith('on') ? () => () => {} : () => (name in answers ? Promise.resolve(answers[name]) : Promise.reject(new Error(`proto: no ${name}`))),
  });
  const { useStore } = await import('../store');
  const { Sidebar } = await import('../components/Sidebar');
  await useStore.getState().load();
  useStore.setState({ activeId: 'demo-root' });
  // Order replay: the Sidebar draws store order, so sorting the store is enough.
  const all = useStore.getState().workspaces;
  const STEP = ['boucle', 'ops', 'explo', 'impl', 'review', 'accept', 'verif', 'scribe'];
  const step = (b: string) => (b.startsWith('explo-plan') ? 1.5 : STEP.indexOf(b.split('-')[0]));
  const ticket = (b: string) => Number(/-(\d{3,5})$/.exec(b)?.[1] ?? 1e6);
  const URG: Record<string, number> = { waiting: 0, error: 0, running: 1 };
  const urg = (w: (typeof all)[number]) => (w.autoUnread ? 0 : URG[w.status] ?? 2);
  const applyOrder = () => {
    const o = Number(new URLSearchParams(location.search).get('order') ?? 0);
    const child = (f: (b: string) => number) => {
      const kids = all.filter((w) => w.parentId).sort((a, b) => f(a.branch) - f(b.branch));
      return [...all.filter((w) => !w.parentId), ...kids];
    };
    // Whole-vague rows first, then tickets by first agent; inside a ticket, the order things happened.
    const story = () => {
      const kids = all.filter((w) => w.parentId).sort((a, b) => a.createdAt - b.createdAt);
      const key = (w: (typeof all)[number]) => (step(w.branch) < 2 || ticket(w.branch) === 1e6 ? 0 : ticket(w.branch));
      const first = [0, ...new Set(kids.map(key).filter(Boolean))];
      return [...all.filter((w) => !w.parentId), ...first.flatMap((k) => kids.filter((w) => key(w) === k))];
    };
    useStore.setState({ workspaces: o === 1 ? child(step) : o === 2 ? story() : o === 3 ? [...all].sort((a, b) => urg(a) - urg(b)) : all });
  };
  applyOrder();
  window.addEventListener('proto-variant', applyOrder);
  createRoot(document.getElementById('root')!).render(
    <div className="app" style={{ gridTemplateColumns: '460px 1fr', height: '100vh' }}>
      <Sidebar onNewFromRepo={() => {}} onNewScratch={() => {}} onNewOrchestrator={() => {}} />
      <main className="main" style={{ background: '#1a1f26' }}><PrototypeSwitcher /></main>
    </div>,
  );
}
void boot();
