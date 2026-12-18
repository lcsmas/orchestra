// Browser tab memory when the host is the daemon (#843, producer half of #394): the panel — hence each tab's renderer pid — lives in
// the attached app, the samplers (Resources page, monitor, `bus-status`) run in the host and read ONE synchronous `BrowserTabSource`.
// This keeps a cached copy of the app's tab/pid list fresh over the host→client call and installs it only while an app is attached:
// no app (or a copy too old to trust) = no source = « no panel » (`undefined`), never a measured 0 MB. Electron-free.
import { onClientLinkChange, requestClient, clientAttached } from './hostd-reverse-call.ts';
import { getBrowserTabSource, setBrowserTabSource, type BrowserTabSource } from './browser-tab-memory.ts';
import type { BrowserTabProc } from '../shared/browser-tab-memory.ts';
import type { AppProcessMetric } from './platform/index.ts';
import { platform } from './platform/index.ts';

/** The method the app answers (browser-cdp-host.ts `browserHostRequestHandlers`). */
export const BROWSER_TAB_SOURCE_METHOD = 'browser.tabSource';

export interface TabSourceSnapshot {
  tabs: BrowserTabProc[];
  nonTabPids: number[];
  /** The app's own `app.getAppMetrics()` (#961): the daemon's list holds only ITS Electron processes, the tabs' renderers live here. Absent from an older app. */
  appProcs?: AppProcessMetric[];
}

const ownAppMetrics = (): AppProcessMetric[] => {
  try { return platform.getAppMetrics(); } catch { return []; } // no platform installed (a test) = nothing to add
};

/** The app's side: its live source as plain data (null source = this app has no panel module → an empty, honest snapshot is NOT sent: it throws). */
export function snapshotBrowserTabSource(src: BrowserTabSource | null, appProcs: () => AppProcessMetric[] = ownAppMetrics): TabSourceSnapshot {
  if (!src) throw new Error('this app has no browser panel to read');
  return { tabs: src.tabs(), nonTabPids: src.nonTabPids(), appProcs: appProcs() };
}

let attachedProcs: { at: number; procs: AppProcessMetric[] } | null = null;
const PROCS_MAX_AGE_MS = 10_000;

/** The attached app's Electron processes (#961), for the host's `app` list: [] with no app / a copy older than the follower's trust window. */
export function attachedAppProcs(now: number = Date.now()): AppProcessMetric[] {
  return attachedProcs && now - attachedProcs.at <= PROCS_MAX_AGE_MS ? attachedProcs.procs : [];
}

/** Re-read the attached app's processes NOW (the page's sample: a 3 s old working set would lag a page that is still filling). Never throws; no app = no-op. */
export async function refreshAttachedAppProcs(request: typeof requestClient = requestClient, timeoutMs = 1_000): Promise<void> {
  if (!clientAttached() || !attachedProcs) return; // only while the follower holds an app copy: an app with no panel module stays unlisted
  try {
    const v = await request(BROWSER_TAB_SOURCE_METHOD, {}, { timeoutMs });
    if (valid(v) && clientAttached() && attachedProcs) attachedProcs = { at: Date.now(), procs: Array.isArray(v.appProcs) ? v.appProcs : [] };
  } catch { /* the follower's copy (≤ 10 s) stands */ }
}

/** The host's own Electron processes + the attached app's (a pid the host also lists wins: never counted twice). */
export function withAttachedAppProcs(own: AppProcessMetric[], now: number = Date.now()): AppProcessMetric[] {
  const have = new Set(own.map((m) => m.pid));
  return [...own, ...attachedAppProcs(now).filter((m) => !have.has(m.pid))];
}

const valid = (v: unknown): v is TabSourceSnapshot => {
  const s = v as TabSourceSnapshot | null;
  return !!s && Array.isArray(s.tabs) && Array.isArray(s.nonTabPids);
};

export interface FollowDeps {
  request?: typeof requestClient;
  onChange?: typeof onClientLinkChange;
  attached?: () => boolean;
  set?: (s: BrowserTabSource | null) => void;
  /** The source currently registered: the follower only withdraws its OWN. */
  current?: () => BrowserTabSource | null;
  /** False in a process that owns its panels (app-host): the follower then never touches the source. */
  enabled?: () => boolean;
  intervalMs?: number;
  /** A copy older than this reads as not measurable (the app froze / stopped answering) rather than as the last known pids. */
  maxAgeMs?: number;
  timeoutMs?: number;
  now?: () => number;
  warn?: (msg: string, e: unknown) => void;
}

/** Follow the attached app: returns the stop function. `refreshNow()` is exposed for rigs/tests that do not wait for the interval. */
export function followBrowserTabSource(deps: FollowDeps = {}): { stop(): void; refreshNow(): Promise<boolean> } {
  const request = deps.request ?? requestClient;
  const onChange = deps.onChange ?? onClientLinkChange;
  const attached = deps.attached ?? clientAttached;
  const set = deps.set ?? setBrowserTabSource;
  const current = deps.current ?? getBrowserTabSource;
  const enabled = deps.enabled ?? (() => true);
  const intervalMs = deps.intervalMs ?? 3_000;
  const maxAgeMs = deps.maxAgeMs ?? 10_000;
  const timeoutMs = deps.timeoutMs ?? 2_000;
  const now = deps.now ?? Date.now;
  let snap: { at: number; v: TabSourceSnapshot } | null = null;
  let installed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let warnedEpoch = -1;
  let epoch = 0; // a reply that lands after a detach (or a newer attach) is dropped

  const source: BrowserTabSource = {
    tabs: () => fresh().tabs,
    nonTabPids: () => fresh().nonTabPids,
  };
  const fresh = (): TabSourceSnapshot => {
    if (!snap || now() - snap.at > maxAgeMs) throw new Error('the attached app has not reported its browser tabs recently');
    return snap.v;
  };
  const uninstall = (): void => {
    snap = null;
    if (installed) {
      installed = false;
      if (current() === source) set(null);
    }
    attachedProcs = null; // after the block: scripts/browser-forward-mutants.mjs anchors on the lines above
  };
  const refreshNow = async (): Promise<boolean> => {
    if (!enabled() || !attached()) return false;
    const my = epoch;
    try {
      const v = await request(BROWSER_TAB_SOURCE_METHOD, {}, { timeoutMs });
      if (my !== epoch || !attached()) return false;
      if (!valid(v)) throw new Error('the app answered the tab source with something that is not a snapshot');
      snap = { at: now(), v };
      attachedProcs = { at: Date.now(), procs: Array.isArray(v.appProcs) ? v.appProcs : [] };
      if (!installed) {
        installed = true;
        set(source);
      }
      return true;
    } catch (e) {
      if (warnedEpoch !== my) {
        warnedEpoch = my; // once per attach, not every tick: an app with no panel module fails each pull
        deps.warn?.('browser tab source: the attached app did not report its tabs', e);
      }
      return false;
    }
  };
  const unsubscribe = onChange((isAttached) => {
    epoch += 1;
    if (!enabled()) return;
    uninstall(); // a replaced app's copy is never billed under its successor: the new one re-installs on its first answer
    if (isAttached) void refreshNow();
  });
  timer = setInterval(() => void refreshNow(), intervalMs);
  timer.unref?.();
  if (attached()) void refreshNow();
  return {
    stop() {
      unsubscribe();
      if (timer) clearInterval(timer);
      timer = null;
      epoch += 1;
      if (enabled()) uninstall();
    },
    refreshNow,
  };
}
