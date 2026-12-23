// PROTOTYPE (throwaway): how to tidy the right side of a sidebar row? ?variant=0|A|B|C&width=420 on the real <Sidebar>, invented rows.
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import '../pause-ui.css';
import '../vague-endormie.css';
import '../boucle-phase.css';
import '../sidebar-orca.css';
import '../space-name.css';
import '../background-scripts.css';
import './row-right.css';
import { PrototypeSwitcher } from './PrototypeSwitcher';
import { useProto } from './variant';

(window as unknown as { __ORCH_PROTO__: boolean }).__ORCH_PROTO__ = true;
const repo = '/demo/orchestra';
type Row = { id: string; name: string; status: string; ticket?: string; role?: string; parent?: string; scripts?: number; push?: number; diff?: [number, number]; ci?: boolean };
const ROWS: Row[] = [
  { id: 'root', name: 'Congés des workers', status: 'idle', diff: [42, 7] },
  { id: 'c1', name: 'Congé : archiver le worker libéré', status: 'running', ticket: '350', role: 'implementer', parent: 'root', scripts: 1, push: 1, diff: [286, 2] },
  { id: 'c2', name: 'Congé : rappel puis archive à 24 h', status: 'idle', ticket: '351', role: 'implementer', parent: 'root', scripts: 1 },
  { id: 'c3', name: 'Congé : supprimer le worktree à 7 j', status: 'running', ticket: '352', role: 'implementer', parent: 'root', diff: [1177, 33] },
  { id: 'c4', name: 'Congé : compter les jours fériés', status: 'waiting', ticket: '1353', role: 'implementer', parent: 'root', scripts: 3, push: 12, diff: [12480, 1904], ci: true },
  { id: 'c5', name: 'Lire les anciens congés', status: 'stopped', role: 'explorer', parent: 'root' },
  { id: 's1', name: 'Relance des webhooks', status: 'running', push: 2, diff: [64, 18] },
  { id: 's2', name: 'Export comptable', status: 'idle' },
];

function Page({ Sidebar }: { Sidebar: React.ComponentType<{ onNewFromRepo: () => void; onNewScratch: () => void; onNewOrchestrator: () => void }> }) {
  const p = useProto()!;
  return (
    <div className="app" data-proto-row={p.variant} style={{ gridTemplateColumns: `${p.width}px 1fr`, height: '100vh' }}>
      <Sidebar onNewFromRepo={() => {}} onNewScratch={() => {}} onNewOrchestrator={() => {}} />
      <main className="main" style={{ background: '#1a1f26' }}><PrototypeSwitcher /></main>
    </div>
  );
}

async function boot() {
  const workspaces = ROWS.map((r, i) => ({
    id: r.id, name: r.id, branch: r.id, spaceName: r.name, status: r.status, ticket: r.ticket, spawnRole: r.role, parentId: r.parent,
    repoPath: repo, worktreePath: `/demo/${r.id}`, baseBranch: 'master', createdAt: i + 1, lastTurnStartAt: 1, unpushedAhead: r.push ?? 0,
  }));
  const answers: Record<string, unknown> = {
    listWorkspaces: workspaces, listRepos: [{ path: repo, name: 'orchestra', defaultBranch: 'master' }], listAccounts: [],
    listTickets: [], listRepoSyncStates: [], getAllAccountUsage: {}, getWorkspaceAccounts: {}, busHumanGates: { gates: [] },
    listSelfTuneRuns: [], getEnvStatus: [], getAppVersion: 'proto', getUsage: null, log: null, pauseOverview: null,
    memoryBanner: null, watchersStatus: null, blocHtmlEnabled: false, vagueMarks: null,
  };
  (window as unknown as { orchestra: unknown }).orchestra = new Proxy({}, {
    get: (_t, name: string) =>
      name.startsWith('on') ? () => () => {} : () => (name in answers ? Promise.resolve(answers[name]) : Promise.reject(new Error(`proto: no ${name}`))),
  });
  const { useStore } = await import('../store');
  const { Sidebar } = await import('../components/Sidebar');
  await useStore.getState().load();
  const pick = <T,>(f: (r: Row) => T | undefined) => Object.fromEntries(ROWS.flatMap((r) => { const v = f(r); return v === undefined ? [] : [[r.id, v]]; }));
  useStore.setState({
    activeId: 'root',
    stats: pick((r) => r.diff && { files: 3, additions: r.diff[0], deletions: r.diff[1] }),
    checks: pick((r) => (r.ci ? { state: 'fail', name: 'suite' } : undefined)),
    agentSessions: pick((r) => r.scripts && { tasks: Object.fromEntries(Array.from({ length: r.scripts }, (_, k) => [`t${k}`, { id: `t${k}`, status: 'running', description: `Script ${k + 1}`, startedAt: 1 }])) }),
  } as never);
  createRoot(document.getElementById('root')!).render(<Page Sidebar={Sidebar as never} />);
}
void boot();
