// #1187 (ADR 0016: every action of the app has a command) — what the app does for each window verb, keyed by the OrchestraAPI member the window itself
// calls: the SAME service / function, so a command gives the same result and the same refusals, then tells the window to re-read what it shows.
// Electron-free: index.ts hands in the services; the daemon reuses the record half with no app (main/window-fallback.ts).
import { attachTargetFor, profileIdFor, windowFailure, type WindowCallReply, type WindowCommand } from '../shared/window-verbs.ts';
import type { BrowserProfilesService } from './browser-profiles.ts';
import type { ChromeSyncSettingsService } from './chrome-sync-settings.ts';
import type { BlocNavigationGate } from './bloc-html-guard.ts';
import type { DesignPick } from '../shared/design-mode.ts';

/** The panel functions a command reaches (browser-panel.ts). Navigation here never takes the keyboard. */
export interface PanelActions {
  state(wsId: string): object;
  navigate(wsId: string, url: string): Promise<object>;
  back(wsId: string): void;
  forward(wsId: string): void;
  reload(wsId: string): void;
  tabNew(wsId: string, url: string | undefined): object;
  tabActivate(wsId: string, tabId: string): object;
  tabClose(wsId: string, tabId: string): object;
}

export interface DesignActions {
  arm(wsId: string): Promise<void>;
  disarm(wsId: string): Promise<void>;
  armed(wsId: string): boolean;
  /** One poll of the page: the same call the window makes while armed. */
  poll(wsId: string): Promise<DesignPick | { cancelled: true } | null>;
  lastPick(wsId: string): DesignPick | null;
  /** Writes the pick's screenshot to a file → its path (a command never prints the image). */
  saveShot(wsId: string, png: string): string;
}

/** The login terminal the window draws (`account login <account>` starts it). */
export interface LoginActions {
  accountLoginStop(accountId: string): Promise<unknown>;
  accountLoginOpenUrl(accountId: string, url: string): Promise<unknown>;
}

export interface WindowActionDeps {
  profiles?: BrowserProfilesService;
  chromeSync?: ChromeSyncSettingsService;
  panel?: PanelActions;
  design?: DesignActions;
  bloc?: BlocNavigationGate;
  login?: LoginActions;
  /** An order to the window (window-commands.ts); absent with no app (the daemon's record-only fallback). */
  command?(c: WindowCommand): Promise<unknown>;
  /** account id or label → id (`account login-stop <account>`). */
  accountId?(ref: string): Promise<string>;
  agentBrowsing?(): unknown;
  openExternal?(url: string): Promise<unknown>;
  revealLogs?(): Promise<unknown>;
}

type Action = (...args: any[]) => unknown;

export function windowActions(d: WindowActionDeps): Record<string, Action> {
  const out: Record<string, Action> = {};
  /** A refresh the window does not answer is not a failure of the command that changed the record. */
  const tell = (c: WindowCommand): Promise<unknown> => d.command?.(c).catch(() => null) ?? Promise.resolve(null);
  const order = (c: WindowCommand): Promise<unknown> => {
    if (!d.command) throw new Error('there is no window');
    return d.command(c);
  };

  const { profiles, chromeSync, panel, design, bloc, login } = d;
  if (profiles) {
    const changed = async (result: Promise<object>): Promise<object> => {
      const r = await result;
      await tell({ kind: 'refresh', what: 'browser-profiles' });
      return r;
    };
    out.browserProfiles = () => profiles.list();
    out.browserProfileCreate = (name) => changed(profiles.create(name));
    out.browserProfileRename = (ref, name) => changed(profiles.rename(profileIdFor(String(ref), profiles.list()), name));
    out.browserProfileDelete = (ref) => changed(profiles.remove(profileIdFor(String(ref), profiles.list())));
    out.browserProfileAttach = (wsId, ref) => changed(profiles.assign(wsId, attachTargetFor(String(ref), profiles.list())));
  }
  if (chromeSync) {
    out.chromeSyncState = () => chromeSync.view();
    out.chromeSyncSetEnabled = (on) => chromeSync.setEnabled(on);
    out.chromeSyncExclude = (site) => chromeSync.exclude(site);
    out.chromeSyncInclude = (site) => chromeSync.include(site);
  }
  if (panel) {
    out.browserShow = async (wsId) => {
      await order({ kind: 'panel', wsId, open: true });
      return { open: true };
    };
    out.browserHide = async (wsId) => {
      await order({ kind: 'panel', wsId, open: false });
      return { open: false };
    };
    out.browserState = async (wsId) => ({ open: (await tell({ kind: 'panel-open', wsId })) === true, ...panel.state(wsId) });
    out.browserNavigate = (wsId, url) => panel.navigate(wsId, url);
    out.browserBack = (wsId) => panel.back(wsId);
    out.browserForward = (wsId) => panel.forward(wsId);
    out.browserReload = (wsId) => panel.reload(wsId);
    out.browserTabNew = (wsId, url) => panel.tabNew(wsId, url ?? undefined);
    out.browserTabActivate = (wsId, tabId) => panel.tabActivate(wsId, tabId);
    out.browserTabClose = (wsId, tabId) => panel.tabClose(wsId, tabId);
  }
  if (d.agentBrowsing) out.browserAgentBrowsing = d.agentBrowsing;
  if (design) {
    out.browserDesignArm = async (wsId) => {
      await design.arm(wsId);
      await tell({ kind: 'design', wsId, armed: true });
      return { armed: true };
    };
    out.browserDesignDisarm = async (wsId) => {
      await design.disarm(wsId);
      await tell({ kind: 'design', wsId, armed: false });
      return { armed: false };
    };
    out.browserDesignPoll = async (wsId) => {
      if (design.armed(wsId)) {
        const got = await design.poll(wsId);
        // the command took what the window's own poll would have: the window gets it all the same
        if (got && !('cancelled' in got)) await tell({ kind: 'design-picked', wsId, pick: got });
        else if (got) await tell({ kind: 'design', wsId, armed: false });
      }
      const last = design.lastPick(wsId);
      if (!last) return { armed: design.armed(wsId), pick: null };
      const { screenshotBase64, ...pick } = last;
      return { armed: design.armed(wsId), pick: { ...pick, ...(screenshotBase64 ? { screenshotPath: design.saveShot(wsId, screenshotBase64) } : {}) } };
    };
  }
  if (bloc) {
    out.blocNavigationPending = () => bloc.pending();
    out.answerBlocNavigation = (id, confirmed) => bloc.answer(String(id), confirmed === true);
  }
  if (login) {
    const account = async (ref: unknown): Promise<string> => (d.accountId ? d.accountId(String(ref)) : String(ref));
    out.accountLoginStop = async (ref) => login.accountLoginStop(await account(ref));
    out.accountLoginOpenUrl = async (ref, url) => login.accountLoginOpenUrl(await account(ref), String(url));
  }
  if (d.openExternal) {
    out.openExternal = (url) => {
      // the handler drops any other scheme silently: a command must not answer « ok » for nothing opened
      if (!/^https?:\/\//i.test(String(url))) throw new Error('not a web url');
      return d.openExternal!(String(url));
    };
  }
  if (d.revealLogs) out.revealLogs = () => d.revealLogs!();
  if (d.command) {
    out.windowPrefs = () => order({ kind: 'prefs-get' });
    out.setWindowPref = async (key, value) => {
      await order({ kind: 'prefs-set', key: String(key), value: value as string | number });
      return { ok: true };
    };
  }
  return out;
}

/** The app's answer to the daemon's `window.call`: the action's result, or the refusal in the window's words. */
export async function serveWindowCall(actions: Readonly<Record<string, Action>>, payload: unknown): Promise<WindowCallReply> {
  const p = (payload ?? {}) as { method?: unknown; args?: unknown };
  const method = typeof p.method === 'string' ? p.method : '';
  const action = Object.hasOwn(actions, method) ? actions[method] : undefined;
  if (!action) return { ok: false, error: `the Orchestra app cannot do ${method || '(no method)'} — update the app` };
  try {
    const result = await action(...(Array.isArray(p.args) ? p.args : []));
    const failure = windowFailure(method, result);
    if (failure) return { ok: false, error: failure };
    return { ok: true, result: result === undefined ? null : result };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
