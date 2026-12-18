// #960 — the Run / nvim / login terminals run in the ATTACHED APP (#462), so the daemon's own pty registry never holds them: the Veille (hibernation) read « no live Run terminal »
// and stopped a session whose Run script was running. The app tells the daemon which terminal ids it owns; the daemon forgets them when the app detaches.
export const APP_TERMINALS_REPORT = 'hostd.terminals.report';

let live = new Set<string>();

/** Daemon: is `id` (e.g. `<ws>:run`) a terminal the attached app currently runs? */
export const appTerminalLive = (id: string): boolean => live.has(id);
/** Daemon: the app detached — its terminals are not ours to vouch for any more. */
export const clearAppTerminals = (): void => { live = new Set(); };

/** Daemon: the attach-server method the app calls with the FULL list of its live terminal ids (replace, never merge: a missed exit heals on the next report). */
export function appTerminalsHostMethods(): [string, (event: unknown, ...args: any[]) => unknown][] {
  return [[APP_TERMINALS_REPORT, (_e, ids) => {
    if (!Array.isArray(ids)) return Promise.reject(new Error('terminals: a list of ids is required'));
    live = new Set(ids.filter((x): x is string => typeof x === 'string'));
  }]];
}

/** App: report the live terminal ids now, and on every change (`subscribe` = pty.ts `onPtyChange`) — a failed report is retried by the next change / attach. */
export function bindTerminalReports(call: (method: string, args: unknown[]) => Promise<unknown>, subscribe: (cb: () => void) => () => void, list: () => string[]): { report: () => void; stop: () => void } {
  const report = (): void => { void call(APP_TERMINALS_REPORT, [list()]).catch(() => {}); };
  const stop = subscribe(report);
  report();
  return { report, stop };
}
