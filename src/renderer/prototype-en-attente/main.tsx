// PROTOTYPE (throwaway): what should « T'attend » look like? `pnpm proto:attente`, ?variant=A|B|C&count=0|1|4|9&width=340 on the real <Sidebar>.
// Rows are invented; an untracked rows.local.json beside this file replaces them with real names.
import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import '../pause-ui.css';
import '../vague-endormie.css';
import '../boucle-phase.css';
import '../sidebar-orca.css';
import '../space-name.css';
import '../background-scripts.css';
import '../slack-ecoute.css';
import './proto.css';
import { COUNTS, VARIANTS, initProto, setCount, setVariant, setWidth, useProto, type Wait } from './state';

type Row = { id: string; name: string; repo: string; status: string; parent?: string; role?: string; wait?: Omit<Wait, 'id'> };
const INVENTED: Row[] = [
  { id: 'a', name: 'Relance des webhooks', repo: 'orchestra', status: 'idle', wait: { line: 'Valider la publication de la version', tail: 'La CI est verte.\n\nJe publie ?', min: 12 } },
  { id: 'b', name: 'Export comptable', repo: 'orchestra', status: 'idle', wait: { line: 'Choisir la variante A ou B', tail: 'Les deux variantes sont prêtes. Dis-moi laquelle garder.', min: 95, doubt: true } },
  { id: 'c', name: 'Congés', repo: 'orchestra', status: 'running' },
];
// @ts-expect-error vite only
const local = import.meta.glob('./rows.local.json', { eager: true, import: 'default' }) as Record<string, Row[]>;
const ROWS = Object.values(local)[0] ?? INVENTED;

function Switcher() {
  const p = useProto()!;
  const i = VARIANTS.findIndex((x) => x.key === p.variant);
  const go = (d: number) => setVariant(VARIANTS[(i + d + VARIANTS.length) % VARIANTS.length].key);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest?.('input, textarea, [contenteditable]')) return;
      if (e.key === 'ArrowLeft') go(-1);
      if (e.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <div className="proto-switcher">
      <button onClick={() => go(-1)} aria-label="Variante précédente">←</button>
      <div>
        <b>{p.variant} — {VARIANTS[i].name}</b>
        <small>{VARIANTS[i].note}</small>
        <span>{COUNTS.map((n) => <button key={n} aria-pressed={n === p.count} onClick={() => setCount(n)}>{n} attente{n > 1 ? 's' : ''}</button>)}</span>{' '}
        <span>{[280, 340, 420].map((n) => <button key={n} aria-pressed={n === p.width} onClick={() => setWidth(n)}>{n} px</button>)}</span>
      </div>
      <button onClick={() => go(1)} aria-label="Variante suivante">→</button>
    </div>
  );
}

async function boot() {
  initProto(ROWS.flatMap((r) => (r.wait ? [{ id: r.id, ...r.wait }] : [])));
  const repos = [...new Set(ROWS.map((r) => r.repo))];
  const workspaces = ROWS.map((r, i) => ({ id: r.id, name: r.id, branch: r.id, spaceName: r.name, status: r.status, spawnRole: r.role, parentId: r.parent, repoPath: `/demo/${r.repo}`, worktreePath: `/demo/wt/${r.id}`, baseBranch: 'master', createdAt: i + 1, lastTurnStartAt: 1 }));
  const answers: Record<string, unknown> = {
    listWorkspaces: workspaces, listRepos: repos.map((n) => ({ path: `/demo/${n}`, name: n, defaultBranch: 'master' })), listAccounts: [],
    listTickets: [], listRepoSyncStates: [], getAllAccountUsage: {}, getWorkspaceAccounts: {}, busHumanGates: { gates: [] },
    listSelfTuneRuns: [], getEnvStatus: [], getAppVersion: 'proto', getUsage: null, log: null, pauseOverview: null,
    memoryBanner: null, watchersStatus: null, blocHtmlEnabled: false, vagueMarks: null,
  };
  (window as unknown as { orchestra: unknown }).orchestra = new Proxy({}, {
    get: (_t, name: string) => name.startsWith('on') ? () => () => {} : () => (name in answers ? Promise.resolve(answers[name]) : Promise.reject(new Error(`proto: no ${name}`))),
  });
  const { useStore } = await import('../store');
  const { Sidebar } = await import('../components/Sidebar');
  await useStore.getState().load();
  useStore.setState({ activeId: ROWS.find((r) => !r.wait)?.id ?? null } as never);
  const Page = () => {
    const p = useProto()!;
    const active = useStore((s) => s.activeId);
    const row = ROWS.find((r) => r.id === active);
    const waiting = p.waits.some((w) => w.id === active);
    // The rows' own glyph follows the stub: a settled wait is idle again.
    useEffect(() => { useStore.setState((s) => ({ workspaces: s.workspaces.map((w) => { const r = ROWS.find((x) => x.id === w.id); return r?.wait ? { ...w, status: p.waits.some((x) => x.id === w.id) ? 'waiting' : 'idle' } : w; }) }) as never); }, [p.waits]);
    return (
      <div className="app" style={{ gridTemplateColumns: `${p.width}px 1fr`, height: '100vh' }}>
        <Sidebar onNewFromRepo={() => {}} onNewScratch={() => {}} onNewOrchestrator={() => {}} />
        <main className="main" style={{ background: '#1a1f26' }}>
          <div className="pw-pane"><h2>{row?.name}</h2>{waiting ? row?.wait?.tail : 'La conversation de l’agent s’affiche ici.'}<div className="pw-log" role="status">{p.log}</div></div>
          <Switcher />
        </main>
      </div>
    );
  };
  createRoot(document.getElementById('root')!).render(<Page />);
}
void boot();
