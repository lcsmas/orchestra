// « Nouvelle version installée » (Lucas 2026-10-12): the running app keeps its code in memory, so a release that replaces the
// installed AppImage does nothing until Orchestra is relaunched — and nothing used to say so. PURE: identity compare, the version
// sidecar written by scripts/release.sh --install, the words, and the wait-then-exec relaunch script.

export interface InstalledIdentity {
  ino: number;
  size: number;
  mtimeMs: number;
}

/** `daemon` (#846): set when the strip compares against a RUNNING daemon (app role) that is older than the installed file — the version
 *  that daemon runs, the app's own `getAppVersion` would answer the app's. */
export type AppUpdateState = { kind: 'none' } | { kind: 'installed'; version: string | null; key: string; daemon?: string | null };

export const APP_UPDATE_NONE: AppUpdateState = { kind: 'none' };

export function identityKey(i: InstalledIdentity): string {
  return `${i.ino}:${i.size}:${Math.round(i.mtimeMs)}`;
}

/** The sidecar `<installed>.version` = `<version> <inode> <size>` of the file it describes (release.sh writes it AFTER the swap).
 *  A sidecar for another file — left by an install that did not write one — gives no version rather than a wrong one. */
export function parseVersionSidecar(text: string | null, now: InstalledIdentity): string | null {
  const m = /^(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s+(\d+)\s+(\d+)\s*$/.exec(String(text ?? '').trim());
  if (!m || Number(m[2]) !== now.ino || Number(m[3]) !== now.size) return null;
  return m[1];
}

/** `boot` = the installed file when this process started; `now` = the file on disk now (null: missing, e.g. mid-swap). */
export function decideAppUpdate(boot: InstalledIdentity | null, now: InstalledIdentity | null, sidecar: string | null): AppUpdateState {
  if (!boot || !now) return APP_UPDATE_NONE;
  if (identityKey(boot) === identityKey(now)) return APP_UPDATE_NONE;
  return { kind: 'installed', version: parseVersionSidecar(sidecar, now), key: identityKey(now) };
}

export function appUpdateStateKey(s: AppUpdateState): string {
  return s.kind === 'none' ? 'none' : `${s.key}|${s.version ?? ''}|${s.daemon ?? ''}`;
}

/** -1 | 0 | 1 on `x.y.z` (a prerelease suffix is ignored); null when either side is not a version. */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  const p = (v: string | null | undefined) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? '').trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const x = p(a), y = p(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** The strip of an APP attached to a daemon (#846): the installed file is compared against the version the DAEMON runs
 *  (`daemonBuild`, from the attach handshake), not against this app's. `boot` = today's decision (this process vs the file);
 *  `installed` = the file now (version from its sidecar, null when unknown). No daemon (in-app host, or the daemon role itself,
 *  whose `boot` already IS the daemon's image) ⇒ `boot` unchanged. */
export function decideStrip(i: { boot: AppUpdateState; installed: { version: string | null; key: string } | null; daemonBuild: string | null }): AppUpdateState {
  if (!i.daemonBuild) return i.boot;
  const daemonOlder = !!i.installed && compareVersions(i.installed.version, i.daemonBuild) === 1;
  if (i.boot.kind === 'installed') return daemonOlder ? { ...i.boot, daemon: i.daemonBuild } : i.boot;
  return daemonOlder && i.installed ? { kind: 'installed', version: i.installed.version, key: i.installed.key, daemon: i.daemonBuild } : i.boot;
}

/** What « relaunch » does here (#846). `exec` = quit, then exec the installed app (the app role and today's in-app host: the CLIENT only;
 *  a daemon run by hand in the foreground, which no supervisor restarts). `unit-restart` = a daemon under systemd: `systemctl --user
 *  restart`, never a detached `sh` — that child escapes the unit, MainPID dies and `Restart=` starts a SECOND daemon. */
export type RelaunchRole = 'host' | 'hostd' | 'app';
export function decideRelaunchMode(i: { role: RelaunchRole; systemdManaged: boolean }): 'exec' | 'unit-restart' {
  return i.role === 'hostd' && i.systemdManaged ? 'unit-restart' : 'exec';
}

export function appUpdateTitle(s: AppUpdateState): string {
  if (s.kind === 'none') return '';
  const base = s.version ? `Nouvelle version installée (v${s.version})` : 'Nouvelle version installée';
  return s.daemon ? `${base} — le daemon tourne encore en v${s.daemon}` : base;
}

/** argv for `sh -c`: wait until the quitting app (pid $1) is gone — the new one would otherwise hit the single-instance lock and
 *  just focus the old window — then exec the installed app ($2). Gives up waiting after 60 s and execs anyway. */
export const RELAUNCH_SCRIPT = 'i=0; while kill -0 "$1" 2>/dev/null && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i+1)); done; exec "$2"';
export function relaunchArgv(pid: number, target: string): string[] {
  return ['-c', RELAUNCH_SCRIPT, 'orchestra-relaunch', String(pid), target];
}

/** Why a relaunch is refused, or null. `requireUpdate` = the desktop banner (only for a newer install); the phone relaunches the
 *  installed app whatever its version (Lucas 2026-10-20). Checked BEFORE quitting: a refused relaunch must leave the app running. */
export type RelaunchRefusal = { ok: false; code: 'no-installed-app' | 'no-update' | 'not-executable' | 'no-unit-control'; error: string };
export function relaunchRefusal(i: { target: string; requireUpdate: boolean; update: AppUpdateState; executable: boolean }): RelaunchRefusal | null {
  if (!i.target) return { ok: false, code: 'no-installed-app', error: 'pas d’app installée à relancer (build de développement)' };
  if (i.requireUpdate && i.update.kind !== 'installed') return { ok: false, code: 'no-update', error: 'aucune nouvelle version installée' };
  if (!i.executable) return { ok: false, code: 'not-executable', error: `l’app installée est introuvable ou non exécutable (${i.target})` };
  return null;
}
