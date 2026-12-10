// « Nouvelle version installée » of an app ATTACHED to the daemon (#846): the strip state (monitor + the daemon's build from the hello), Electron-free so the chain
// hello → clientHandshake().onDaemonBuild → bindDaemonBuild → this → push is testable. Bound in app-update-host.ts.
import { appUpdateStateKey, decideStrip, type AppUpdateState } from '../shared/app-update.ts';
import type { AppUpdateMonitor } from './app-update.ts';

export function createAppStrip(d: { monitor(): AppUpdateMonitor | null; push(s: AppUpdateState): void }) {
  let daemonBuild: string | null = null;
  let lastKey = 'none';
  const state = (): AppUpdateState => {
    const m = d.monitor();
    return decideStrip({ boot: m?.current() ?? { kind: 'none' }, installed: m?.installed() ?? null, daemonBuild });
  };
  const publish = (): void => {
    const s = state();
    const k = appUpdateStateKey(s);
    if (k === lastKey) return;
    lastKey = k;
    d.push(s);
  };
  return {
    state,
    publish,
    /** The attach client reports the daemon's build after an ok hello, null when the daemon goes away. */
    setDaemonBuild(build: string | null): void {
      daemonBuild = build;
      publish();
    },
    /** `role: 'app'` once a daemon answered. */
    hasDaemon: (): boolean => !!daemonBuild,
  };
}
