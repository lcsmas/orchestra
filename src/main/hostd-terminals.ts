// #457 — the interactive PTYs of an app ATTACHED to the daemon: Run script, nvim and the account login run IN THE APP (ticket: « interactive PTYs stay in the app »), against the
// workspace / repo-script / account records the DAEMON owns (read through the forwarded host methods). The app's store is never loaded while attached and is never written here.
// Every collaborator is injected so the module is testable without Electron; index.ts binds the real pty / scripts / account helpers.
import type { Account, RepoScripts, Workspace } from '../shared/types';

export interface TerminalDeps {
  /** A forwarded host method (listWorkspaces, getRepoScripts, listAccounts, refreshAccounts). */
  call: (method: string, args: unknown[]) => Promise<unknown>;
  startPty: (o: { id: string; cwd: string; command: string; args: string[]; cols: number; rows: number; extraEnv?: Record<string, string> }) => Promise<unknown>;
  isRunning: (id: string) => boolean;
  stopPty: (id: string) => void;
  repaintPty: (id: string, cols?: number, rows?: number) => void;
  resizePty: (id: string, cols: number, rows: number) => void;
  readScrollback: (id: string) => string;
  buildScriptEnv: (ws: Workspace) => Record<string, string>;
  loginShellArgv: (script: string) => { command: string; args: string[] };
  accountConfigDir: (a: Account) => string;
  armLoginWatch: (a: Account, onLoggedIn: () => void) => void;
  cancelLoginWatch: (accountId: string) => void;
  installLoginBrowserShim: () => string | null;
  /** The daemon's hook socket (the login shim's open request goes there; the daemon asks THIS app to show the page with `host:open`). */
  hookSocketPath: () => string | null;
  closeAccountLogin: (accountId: string) => void;
  /** Push `accounts:loginDone` to the window. */
  loginDone: (accountId: string) => void;
  mkdir: (dir: string) => Promise<unknown>;
  /** Route a link clicked in the login terminal: a Claude auth page in the account's login surface, else the system browser. */
  openLoginUrl: (accountId: string, url: string, label: string) => Promise<void> | void;
  isClaudeAuthUrl: (url: string) => boolean;
  openExternal: (url: string) => Promise<unknown> | unknown;
  shellName: string;
  pathDelimiter: string;
  envPath: string;
}

const NO_AGENT_ATTACHED = 'A no-agent workspace runs its command on the daemon (host-vouched); starting it from an attached app is not available yet.';

/** The terminal members' implementations for an attached app, keyed by OrchestraAPI member name. */
export function createClientTerminals(d: TerminalDeps): Record<string, (...args: any[]) => Promise<unknown>> {
  const workspace = async (id: string): Promise<Workspace> => {
    const all = (await d.call('listWorkspaces', [])) as Workspace[];
    const ws = all.find((w) => w.id === id);
    if (!ws) throw new Error('workspace not found');
    return ws;
  };
  const account = async (id: string): Promise<Account> => {
    const all = (await d.call('listAccounts', [])) as Account[];
    const a = all.find((x) => x.id === id);
    if (!a) throw new Error('account not found');
    return a;
  };

  return {
    runScriptStart: async (id: string, cols: number, rows: number) => {
      const ws = await workspace(id);
      if (ws.noAgent === true) throw new Error(NO_AGENT_ATTACHED);
      const scripts = (await d.call('getRepoScripts', [ws.repoPath])) as RepoScripts;
      if (!scripts.run) throw new Error('no run script configured for this repo');
      const runId = `${id}:run`;
      if (d.isRunning(runId)) {
        d.resizePty(runId, Math.max(20, cols - 1), Math.max(5, rows));
        setTimeout(() => d.resizePty(runId, cols, rows), 40);
        return;
      }
      const { command, args } = d.loginShellArgv(scripts.run);
      await d.startPty({ id: runId, cwd: ws.worktreePath, command, args, cols, rows, extraEnv: d.buildScriptEnv(ws) });
    },
    runScriptStop: async (id: string) => {
      d.stopPty(`${id}:run`);
    },
    runScriptScrollback: async (id: string) => d.readScrollback(`${id}:run`),
    runScriptStatus: async (id: string) => d.isRunning(`${id}:run`),

    nvimStart: async (id: string, cols: number, rows: number) => {
      const ws = await workspace(id);
      const nvimId = `${id}:nvim`;
      if (d.isRunning(nvimId)) {
        d.repaintPty(nvimId, cols, rows);
        return;
      }
      await d.startPty({ id: nvimId, cwd: ws.worktreePath, command: 'nvim', args: ['.'], cols, rows });
    },

    accountLoginStart: async (accountId: string, cols: number, rows: number) => {
      const acct = await account(accountId);
      const dir = d.accountConfigDir(acct);
      if (!dir) throw new Error('account has no config dir');
      const ptyId = `account-login:${accountId}`;
      if (d.isRunning(ptyId)) {
        d.repaintPty(ptyId, cols, rows);
        return;
      }
      await d.mkdir(dir);
      d.armLoginWatch(acct, () => {
        if (d.isRunning(ptyId)) d.stopPty(ptyId);
        d.closeAccountLogin(accountId);
        d.loginDone(accountId);
        void d.call('refreshAccounts', []); // the daemon re-reads the account's token and re-evaluates its paused runs
      });
      const shimDir = d.installLoginBrowserShim();
      const sock = d.hookSocketPath();
      const loginScript = shimDir && d.shellName !== 'fish' ? `PATH=${JSON.stringify(shimDir)}:"$PATH" claude /login` : 'claude /login';
      const { command, args } = d.loginShellArgv(loginScript);
      await d.startPty({
        id: ptyId,
        cwd: dir,
        command,
        args,
        cols,
        rows,
        extraEnv: {
          CLAUDE_CONFIG_DIR: dir,
          ORCHESTRA_LOGIN_ACCOUNT: accountId,
          ...(sock ? { ORCHESTRA_SOCK: sock } : {}),
          ...(shimDir ? { PATH: `${shimDir}${d.pathDelimiter}${d.envPath}`, BROWSER: `${shimDir}/xdg-open` } : {}),
        },
      });
    },
    accountLoginStop: async (accountId: string) => {
      d.cancelLoginWatch(accountId);
      d.closeAccountLogin(accountId);
      const ptyId = `account-login:${accountId}`;
      if (d.isRunning(ptyId)) d.stopPty(ptyId);
    },
    accountLoginOpenUrl: async (accountId: string, url: string) => {
      if (!/^https?:\/\//i.test(url)) throw new Error('not a web url');
      const acct = await account(accountId).catch(() => null);
      if (acct && d.isClaudeAuthUrl(url)) await d.openLoginUrl(accountId, url, acct.label);
      else await d.openExternal(url);
    },
  };
}
