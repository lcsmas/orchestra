// « Nouvelle version installée » — the HOST: watches the installed AppImage's directory (createWatcher, #330) + a 60 s poll, the
// `appUpdate:*` IPC, and the relaunch (wait for this process to exit, then exec the installed file — app.relaunch() would re-exec
// the OLD mounted binary). Logic: app-update.ts / shared/app-update.ts.
import { app, ipcMain } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APPIMAGE_PATH } from './app-image';
import { platform } from './platform';
import { scoped } from './logger';
import { createWatcher } from './watchers';
import { createAppUpdateMonitor, type AppUpdateMonitor } from './app-update';
import { createRelauncher } from './app-relaunch';
import { bindDaemonBuild } from './hostd-handshake-wiring';
import { appUpdateStateKey, decideStrip, type AppUpdateState, type RelaunchRole } from '../shared/app-update';

const log = scoped('app-update');
export const APP_UPDATE_PULL_CHANNEL = 'appUpdate:state';
export const APP_UPDATE_PUSH_CHANNEL = 'appUpdate:update';
export const APP_UPDATE_RELAUNCH_CHANNEL = 'appUpdate:relaunch';
const POLL_MS = 60_000;

/** The installed app to watch: the AppImage this process runs from. ORCHESTRA_INSTALLED_APP overrides it for the e2e rig (an
 *  unpackaged app has no AppImage); captured at module load like APPIMAGE_PATH, before the env is stripped. */
const INSTALLED_APP = process.env.ORCHESTRA_INSTALLED_APP || APPIMAGE_PATH;

/** Captured at module load, like INSTALLED_APP: ORCHESTRA_ROLE=hostd (the windowless daemon) and INVOCATION_ID (set by systemd for a unit's process). */
const BOOT_HOSTD = process.env.ORCHESTRA_ROLE === 'hostd';
// INVOCATION_ID alone is inherited by every child of a unit (a hand-run hostd in a unit's shell): the unit itself names ORCHESTRA_HOSTD_UNIT (#460).
const BOOT_SYSTEMD = !!process.env.INVOCATION_ID && !!process.env.ORCHESTRA_HOSTD_UNIT;

let monitor: AppUpdateMonitor | null = null;
let stopWatch: (() => void) | null = null;

function statOf(p: string) {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}
function readOf(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8').slice(0, 200);
  } catch {
    return null;
  }
}

/** The version the attached DAEMON runs (from the attach handshake, #846); null = no daemon (the in-app host, or this IS the daemon). */
let daemonBuild: string | null = null;
let hostdRestart: (() => Promise<{ ok: boolean; error?: string }>) | null = null;
let lastKey = 'none';

/** The strip: this process vs the installed file; in the app role, the installed file vs the RUNNING daemon (`getAppVersion` answers the app's). */
export function appUpdateState(): AppUpdateState {
  return decideStrip({ boot: monitor?.current() ?? { kind: 'none' }, installed: monitor?.installed() ?? null, daemonBuild });
}
function publish(): void {
  const s = appUpdateState();
  const k = appUpdateStateKey(s);
  if (k === lastKey) return;
  lastKey = k;
  platform.broadcast(APP_UPDATE_PUSH_CHANNEL, s);
}
/** Called by the attach client (#457) once the handshake said ok — and with null when the daemon goes away. */
export function setDaemonBuild(build: string | null): void {
  daemonBuild = build;
  publish();
}
bindDaemonBuild(setDaemonBuild); // #457's attach client reports the daemon's build after an ok hello, null on disconnect

/** Wire #460 `restartHostdUnit` — the daemon role's relaunch. */
export function setHostdUnitRestart(fn: (() => Promise<{ ok: boolean; error?: string }>) | null): void {
  hostdRestart = fn;
}
function relaunchRole(): RelaunchRole {
  return daemonBuild ? 'app' : BOOT_HOSTD ? 'hostd' : 'host';
}

export function startAppUpdate(): void {
  if (monitor || !INSTALLED_APP) return;
  monitor = createAppUpdateMonitor({
    path: INSTALLED_APP,
    stat: statOf,
    read: readOf,
    push: () => publish(),
    info: (m) => log.info(m),
  });
  const base = path.basename(INSTALLED_APP);
  const m = monitor;
  const watcher = createWatcher({
    name: 'app-update',
    label: 'Nouvelle version',
    dir: path.dirname(INSTALLED_APP),
    fallback: 'a 60 s poll',
    fallbackFr: 'un contrôle toutes les 60 s',
    filter: (f) => !f || f === base || f === `${base}.version`,
    onChange: () => m.check(),
    onRecover: () => m.check(),
  });
  watcher.start();
  publish(); // a daemon build that arrived before the monitor existed
  const poll = setInterval(() => m.check(), POLL_MS);
  poll.unref?.();
  stopWatch = () => {
    clearInterval(poll);
    watcher.stop();
  };
}

export function stopAppUpdate(): void {
  stopWatch?.();
  stopWatch = null;
}

/** This process: what the phone shows after a relaunch, and how it knows a NEW app answers (startedAt changed — not a stream blip). */
const STARTED_AT = Date.now();
export function appIdentity(): { version: string; startedAt: number } {
  return { version: app.getVersion(), startedAt: STARTED_AT };
}

function isExecutableFile(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Quit, then the installed app starts once this process is gone (the app role and the in-app host: the client only). A daemon under
 *  systemd is restarted through its unit instead — a detached `sh` would escape the unit and `Restart=` would start a second daemon.
 *  Every refusal is decided BEFORE anything quits; a second request within 60 s answers ok without a second relaunch.
 *  `quitDelayMs`: the phone's answer must leave before the quit. */
export const relaunchApp = createRelauncher({
  target: INSTALLED_APP,
  pid: process.pid,
  update: appUpdateState,
  executable: (p) => isExecutableFile(p),
  role: relaunchRole,
  systemdManaged: () => BOOT_SYSTEMD,
  restartUnit: () => hostdRestart,
  spawnExec: (argv) => {
    spawn('/bin/sh', argv, { detached: true, stdio: 'ignore', env: process.env }).unref();
  },
  quit: () => app.quit(),
  after: (fn, ms) => {
    if (ms > 0) setTimeout(fn, ms);
    else setImmediate(fn);
  },
  now: () => Date.now(),
  log: (m) => log.info(m),
});

/** The desktop banner's « Relancer »: only when a newer app is installed. */
export function relaunchInstalled(): { ok: boolean; error?: string } {
  return relaunchApp({ requireUpdate: true, quitDelayMs: 0, by: 'desktop' });
}

/** Called ONCE at module scope from index.ts. */
export function registerAppUpdateIpc(): void {
  ipcMain.handle(APP_UPDATE_PULL_CHANNEL, (): AppUpdateState => appUpdateState());
  ipcMain.handle(APP_UPDATE_RELAUNCH_CHANNEL, () => relaunchInstalled());
}
