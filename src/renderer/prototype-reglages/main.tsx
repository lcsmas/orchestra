// PROTOTYPE (throwaway). Question: where do the 13 settings icons go once Diff, Run and nvim leave the window?
// Three variants + today's, `?variant=0|A|B|C`, on the real <App> with invented data. Nothing is saved.
import React from 'react';
import { createRoot } from 'react-dom/client';
import '../styles.css';
import '../pause-ui.css';
import '../vague-endormie.css';
import '../boucle-phase.css';
import '../sidebar-orca.css';
import '../space-name.css';
import '../agent-view-defaults.css';
import '../agent-view-structure.css';
import '../agent-view-theme.css';
import '../agent-view-flat.css';
import '../background-scripts.css';
import '../slack-ecoute.css';
import './reglages.css';
import { messages } from './fixture';
import { DEFAULT_ACCES_MOBILE_SETTINGS } from '../../shared/acces-mobile';
import { DEFAULT_BUS_SWITCHES } from '../../shared/bus-switches';
import { emptySession } from '../../shared/agent-events';

const repo = '/demo/orchestra';
const ROWS = [
  ['root', 'Rigs mutants rouges', 'idle'],
  ['c1', 'Rig du daemon à corriger', 'running', 'root'],
  ['c2', 'Rig bloc HTML', 'waiting', 'root'],
  ['s1', 'Relance des webhooks', 'running'],
  ['s2', 'Export comptable', 'idle'],
];
const workspaces = ROWS.map(([id, name, status, parentId], i) => ({
  id, name: id, branch: id === 'root' ? 'mutants-rouges-daemon' : id, spaceName: name, status, parentId,
  repoPath: repo, worktreePath: `/demo/${id}`, baseBranch: 'master', createdAt: i + 1, lastTurnStartAt: 1,
}));
const GB = 1024 ** 3;
const answers: Record<string, unknown> = {
  listWorkspaces: workspaces, listRepos: [{ path: repo, name: 'orchestra', defaultBranch: 'master' }], listTickets: [], listRepoSyncStates: [],
  listAccounts: [], getAllAccountUsage: {}, getWorkspaceAccounts: {}, busHumanGates: { gates: [] }, listSelfTuneRuns: [], getEnvStatus: [],
  getAppVersion: 'proto', getUsage: null, log: null, pauseOverview: null, memoryBanner: null, watchersStatus: null, vagueMarks: null, slackEcoutes: null,
  agentSdkHistory: [], listHumanWaits: [], blocHtmlEnabled: true, waitJudgeEnabled: true, waitJudgeModel: 'claude-haiku-5-5',
  modelDefaults: { workspace: 'claude-opus-5-6', spawned: 'claude-sonnet-5-6' }, effortDefaults: { workspace: 'medium', spawned: 'high' }, agentModels: [],
  vagueDelays: { asleepMin: 10, humanMin: 15 }, busSwitches: { ...DEFAULT_BUS_SWITCHES }, browserProfiles: [], getLinearKeySource: 'stored',
  memoryGuard: {
    settings: { admissionGb: 6, criticalGb: 3, admissionEnabled: true, capSoftGb: 3, capHardGb: 6, reliquatWaitMin: 30 },
    snapshot: { level: 'ok', availBytes: 21 * GB }, liveAvailBytes: 21 * GB, totalBytes: 32 * GB,
  },
  accesMobile: {
    settings: { ...DEFAULT_ACCES_MOBILE_SETTINGS, enabled: false, allowedLogin: 'moi@exemple.fr' }, health: { state: 'off' },
    serveCommand: 'sudo tailscale serve --bg --https=8445 unix:/demo/mobile.sock', socketPath: '/demo/mobile.sock', pairingFragment: null, pairingUrl: null,
  },
  slackBot: { settings: { enabled: false, slackUserId: '', defaultRepo: repo }, health: { state: 'off' }, tokens: { bot: false, app: false, user: false }, directMessages: { covered: false, reason: 'no user token' }, lastDemandeAt: null },
  listGlobalInheritables: { skills: [], mcpServers: [] }, listAccountApiKeyIds: [], isSecretStorageEncrypted: true, listAccountBaseUrlIds: [],
};
(window as unknown as { orchestra: unknown }).orchestra = new Proxy({}, {
  get: (_t, name: string) =>
    name.startsWith('on') ? () => () => {} : (..._a: unknown[]) => (name in answers ? Promise.resolve(answers[name]) : Promise.reject(new Error(`proto: no ${name}`))),
});
window.addEventListener('unhandledrejection', (e) => { if (String(e.reason).includes('proto: no')) e.preventDefault(); });

async function boot() {
  const { useStore } = await import('../store');
  const { App } = await import('../App');
  const { Reglages } = await import('./Reglages');
  createRoot(document.getElementById('root')!).render(<App />);
  const seed = () => useStore.setState({
    activeId: 'root',
    agentSessions: { root: { ...emptySession('root'), sessionId: 's', model: 'claude-opus-5-6', effort: 'medium', messages } },
  } as never);
  const wait = setInterval(() => {
    if (!useStore.getState().loaded || !document.querySelector('.sidebar-footer')) return;
    clearInterval(wait);
    seed();
    createRoot(document.getElementById('proto-root')!).render(<Reglages />);
  }, 50);
}
void boot();
