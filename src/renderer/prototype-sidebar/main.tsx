// PROTOTYPE (throwaway): how should repos with no agent show in the sidebar? ?variant=0|A|B|C on the real <Sidebar>.
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import '../pause-ui.css';
import '../vague-endormie.css';
import '../boucle-phase.css';
import '../sidebar-orca.css';
import '../background-scripts.css';
import './empty-repos.css';
import { PrototypeSwitcher } from './PrototypeSwitcher';

(window as unknown as { __ORCH_PROTO__: boolean }).__ORCH_PROTO__ = true;

async function boot() {
  const store = await (await fetch('/__proto/store.json')).json();
  const answers: Record<string, unknown> = {
    listWorkspaces: store.workspaces, listRepos: store.repos, listAccounts: store.accounts,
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
  const say = (t: string) => window.dispatchEvent(new CustomEvent('proto-say', { detail: t }));
  useStore.setState({
    activeId: null,
    createWorkspace: async (i) => { say(`(stub) nouvel agent dans ${i.repoPath}`); },
  });
  createRoot(document.getElementById('root')!).render(
    <div className="app" style={{ gridTemplateColumns: '460px 1fr', height: '100vh' }}>
      <Sidebar onNewFromRepo={() => say('(stub) ajouter un repo')} onNewScratch={() => say('(stub) scratch')} onNewOrchestrator={() => say('(stub) orchestrator')} />
      <main className="main" style={{ background: '#1a1f26' }}><PrototypeSwitcher /></main>
    </div>,
  );
}
void boot();
