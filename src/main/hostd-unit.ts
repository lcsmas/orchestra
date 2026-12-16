// #460 / ADR 0013 — the fleet host's systemd USER unit. Pure node (no electron import): the CLI (`orchestra hostd …`), the app and the rigs all import it.
// The load-bearing line is `KillMode=process`: keepers, tool commands, Docker relays and Reliquats of a top-level / plain agent live in THIS unit's cgroup
// (only a member WITH a coordinator runs in its own scope, memory-scope.ts), so the default `control-group` would kill every session on stop/restart.
// Map: docs/codebase-map/hostd.md.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOSTD_UNIT_DEFAULT = 'orchestra-hostd.service';
/** The unit-name override only a rig may use: a test name can never be the real unit (`orchestra-hostd.service`). */
export const HOSTD_UNIT_TEST_RE = /^orchestra-hostd-test-[0-9a-f]{8}\.service$/;
export const HOSTD_UNIT_MARKER = '# managed by `orchestra hostd install` — edits are overwritten';
/** Variables a user manager may import from the compositor: a unit that must have NO display unsets them (a stale WAYLAND_DISPLAY makes Chromium dial a dead socket). */
export const HOSTD_UNSET_ENV = ['DISPLAY', 'WAYLAND_DISPLAY', 'WAYLAND_SOCKET', 'SWAYSOCK'] as const;
/** The daemon's ozone hint: src/main/index.ts relaunches itself when the hint != 'headless', so the unit / foreground env MUST carry it (f1: absent ⇒ the unit's main process exits at once, the host lives untracked). */
export const HOSTD_OZONE_ENV = { ELECTRON_OZONE_PLATFORM_HINT: 'headless' } as const;

export interface HostdUnitOpts {
  /** The binary that runs the host: the AppImage path, or an electron binary. */
  exec: string;
  /** Args before the ozone flag (dev: the app dir). */
  args?: string[];
  /** Extra `Environment=` pairs (ORCHESTRA_HOME of a rig, SHELL…). Never a secret: a unit file is world-readable on disk. */
  env?: Record<string, string>;
  /** `KillMode=`; ONLY a rig's must-FAIL arm passes `control-group`. */
  killMode?: 'process' | 'control-group';
  restartSec?: number;
  /** Seconds a stop waits for the main process before SIGKILL (KillMode=process: only the main process). */
  timeoutStopSec?: number;
  startLimit?: { burst: number; intervalSec: number };
  description?: string;
  /** The unit's own name, exported as ORCHESTRA_HOSTD_UNIT (default `orchestra-hostd.service`; installHostdUnit passes the resolved one). */
  unitName?: string;
}

const NO_NEWLINE = /[\r\n\0]/;

/** Boot race: hostd can start before PAM unlocks the login keyring; the password-store probe then sees `locked`, falls back to basic_text and
 *  every secret sealed via gnome-libsecret is undecryptable (2026-12-16). Wait ≤60 s for `Locked == false`; give up fast when no Secret Service answers. */
export const HOSTD_KEYRING_WAIT_SCRIPT = [
  'command -v gdbus >/dev/null || exit 0',
  'd=$(($(date +%s)+60)); n=0',
  'while [ $(date +%s) -lt $d ]; do',
  'r=$(gdbus call --session --timeout 5 --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets/aliases/default'
    + ' --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked 2>/dev/null)',
  'case "$r" in *"<false>"*) exit 0;; *"<true>"*) ;; *) n=$((n+1)); [ $n -ge 5 ] && exit 0;; esac',
  'sleep 1; done',
].join('; ').replace(/do; /, 'do ');
/** systemd quoting inside "…": backslash, quote, and the `%`/`$` specifiers/expansions. */
function q(s: string, forExec = false): string {
  if (NO_NEWLINE.test(s)) throw new Error('hostd unit: a value contains a newline');
  let o = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  if (forExec) o = o.replace(/\$/g, '$$$$');
  return `"${o}"`;
}

/** The unit text. Deterministic (no clock, no env read) so a test can pin every line. */
export function renderHostdUnit(opts: HostdUnitOpts): string {
  if (!opts.exec || !path.isAbsolute(opts.exec)) throw new Error('hostd unit: exec must be an absolute path');
  const start = opts.startLimit ?? { burst: 5, intervalSec: 300 };
  // ORCHESTRA_HOSTD_UNIT = this unit's name: #846's relaunchApp restarts the unit only when INVOCATION_ID AND this are set (INVOCATION_ID alone leaks to a unit's children)
  const env: Record<string, string> = { ORCHESTRA_ROLE: 'hostd', ...HOSTD_OZONE_ENV, ORCHESTRA_HOSTD_UNIT: opts.unitName ?? HOSTD_UNIT_DEFAULT, ...(opts.env ?? {}) };
  const exec = [opts.exec, ...(opts.args ?? []), '--ozone-platform=headless'].map((a) => q(a, true)).join(' ');
  const lines = [
    HOSTD_UNIT_MARKER,
    '[Unit]',
    `Description=${(opts.description ?? 'Orchestra fleet host (no window)').replace(NO_NEWLINE, ' ')}`,
    `StartLimitIntervalSec=${start.intervalSec}`,
    `StartLimitBurst=${start.burst}`,
    '',
    '[Service]',
    'Type=simple',
    // an isolated instance (ORCHESTRA_HOME) uses `basic`, never the keyring
    ...(opts.env?.ORCHESTRA_HOME ? [] : [`ExecStartPre=-/bin/sh -c ${q(HOSTD_KEYRING_WAIT_SCRIPT, true)}`]),
    `ExecStart=${exec}`,
    ...Object.entries(env).map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`hostd unit: bad env name ${k}`);
      return `Environment=${q(`${k}=${v}`)}`;
    }),
    `UnsetEnvironment=${HOSTD_UNSET_ENV.join(' ')}`,
    // keepers survive a stop / restart: only the main process gets the signal, the rest of the cgroup is left alone
    `KillMode=${opts.killMode ?? 'process'}`,
    'SendSIGKILL=no',
    `TimeoutStopSec=${opts.timeoutStopSec ?? 30}`,
    // a crash restarts it; a clean exit (a second host that found the lock held, `systemctl stop`) does not
    'Restart=on-failure',
    `RestartSec=${opts.restartSec ?? 5}`,
    'StandardOutput=journal',
    'StandardError=journal',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ];
  return lines.join('\n');
}

// ─── unit location + the systemctl runner ──────────────────────────────────────

export type HostdEnv = Record<string, string | undefined>;

export function hostdUnitName(env: HostdEnv = process.env): string {
  const n = env.ORCHESTRA_HOSTD_UNIT_NAME?.trim();
  if (!n) return HOSTD_UNIT_DEFAULT;
  if (!HOSTD_UNIT_TEST_RE.test(n)) throw new Error(`ORCHESTRA_HOSTD_UNIT_NAME must look like orchestra-hostd-test-<8 hex>.service (got ${n}): only a rig may rename the unit`);
  return n;
}
export function hostdUnitDir(env: HostdEnv = process.env): string {
  return path.join(env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config'), 'systemd', 'user');
}
export function hostdUnitPath(env: HostdEnv = process.env): string {
  return path.join(hostdUnitDir(env), hostdUnitName(env));
}

export type Systemctl = (args: string[]) => { status: number | null; stdout: string; stderr: string };
const realSystemctl: Systemctl = (args) => {
  // a CLI run from a keeper / cron may lack XDG_RUNTIME_DIR: without it `systemctl --user` cannot find the user manager's bus
  const env = { ...process.env };
  if (!env.XDG_RUNTIME_DIR && typeof process.getuid === 'function') env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`;
  const r = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 60_000, env });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.error ? String(r.error.message) : (r.stderr ?? '') };
};

/** Is there a systemd user manager to talk to? (no systemctl, or no user bus, e.g. a container → the foreground mode.) */
export function hasUserSystemd(sc: Systemctl = realSystemctl): boolean {
  const r = sc(['show', '--property=Version', '--value']);
  return r.status === 0 && /\S/.test(r.stdout);
}

/** Was OUR unit file written (the marker) — a file we did not write is never read as ours, overwritten or removed. */
export function hostdUnitInstalled(env: HostdEnv = process.env): 'ours' | 'foreign' | 'none' {
  try {
    return fs.readFileSync(hostdUnitPath(env), 'utf8').startsWith(HOSTD_UNIT_MARKER) ? 'ours' : 'foreign';
  } catch {
    return 'none';
  }
}

/** The `ORCHESTRA_HOME` the installed unit pins (undefined = the default instance). A CLI of ANOTHER instance (a dev build, a rig) must never start this unit. */
export function hostdUnitHome(env: HostdEnv = process.env): string | undefined {
  try {
    const m = /^Environment="ORCHESTRA_HOME=((?:[^"\\]|\\.)*)"$/m.exec(fs.readFileSync(hostdUnitPath(env), 'utf8'));
    return m ? m[1].replace(/\\(.)/g, '$1').replace(/%%/g, '%') : undefined;
  } catch {
    return undefined;
  }
}

export type HostdUnitResult = { ok: boolean; error?: string; note?: string };

/** Write the unit (0644, atomic), reload, enable; linger ON unless `linger: false`. Never touches a unit file it did not write. */
export function installHostdUnit(opts: HostdUnitOpts & { env?: Record<string, string> }, o: { sc?: Systemctl; envRead?: HostdEnv; linger?: boolean; start?: boolean } = {}): HostdUnitResult {
  const sc = o.sc ?? realSystemctl;
  const e = o.envRead ?? process.env;
  if (!hasUserSystemd(sc)) return { ok: false, error: 'no systemd user manager on this host — run the foreground mode instead: `orchestra hostd run`' };
  if (hostdUnitInstalled(e) === 'foreign') return { ok: false, error: `${hostdUnitPath(e)} exists and was not written by Orchestra — left untouched` };
  const file = hostdUnitPath(e);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, renderHostdUnit({ unitName: hostdUnitName(e), ...opts }), { mode: 0o644 });
  fs.renameSync(tmp, file);
  const name = hostdUnitName(e);
  const steps: Array<[string, string[]]> = [['daemon-reload', ['daemon-reload']], ['enable', ['enable', name]]];
  if (o.start !== false) steps.push(['start', ['start', name]]);
  for (const [what, args] of steps) {
    const r = sc(args);
    if (r.status !== 0) return { ok: false, error: `systemctl --user ${what} failed: ${(r.stderr || r.stdout).trim()}` };
  }
  let note: string | undefined;
  if (o.linger !== false && !e.ORCHESTRA_HOSTD_UNIT_NAME) {
    const l = spawnSync('loginctl', ['enable-linger'], { encoding: 'utf8', timeout: 30_000 });
    if (l.error || l.status !== 0) note = `could not enable linger (${(l.stderr || String(l.error?.message ?? '')).trim()}): the daemon stops at logout — run \`loginctl enable-linger\``;
  }
  return { ok: true, note };
}

export function uninstallHostdUnit(o: { sc?: Systemctl; envRead?: HostdEnv } = {}): HostdUnitResult {
  const sc = o.sc ?? realSystemctl;
  const e = o.envRead ?? process.env;
  const own = hostdUnitInstalled(e);
  if (own === 'foreign') return { ok: false, error: `${hostdUnitPath(e)} was not written by Orchestra — left untouched` };
  const name = hostdUnitName(e);
  sc(['stop', name]);
  sc(['disable', name]);
  fs.rmSync(hostdUnitPath(e), { force: true });
  sc(['daemon-reload']);
  sc(['reset-failed', name]);
  return { ok: true };
}

export function startHostdUnit(o: { sc?: Systemctl; envRead?: HostdEnv } = {}): HostdUnitResult {
  const r = (o.sc ?? realSystemctl)(['start', hostdUnitName(o.envRead ?? process.env)]);
  return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.stdout).trim() || 'systemctl --user start failed' };
}
export function stopHostdUnit(o: { sc?: Systemctl; envRead?: HostdEnv } = {}): HostdUnitResult {
  const r = (o.sc ?? realSystemctl)(['stop', hostdUnitName(o.envRead ?? process.env)]);
  return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.stdout).trim() || 'systemctl --user stop failed' };
}

/** `systemctl --user restart`: with `KillMode=process` every keeper and Reliquat keeps its pid + start time (c6). The app's relaunch (#846) calls this, never a respawn. */
export async function restartHostdUnit(o: { sc?: Systemctl; envRead?: HostdEnv } = {}): Promise<{ ok: boolean; error?: string }> {
  const e = o.envRead ?? process.env;
  if (hostdUnitInstalled(e) !== 'ours') return { ok: false, error: 'the orchestra-hostd unit is not installed (`orchestra hostd install`)' };
  // --no-block: the daemon calls this on ITS OWN unit; a blocking restart froze its loop until systemd's stop timeout + SIGABRT
  const r =(o.sc ?? realSystemctl)(['restart', '--no-block', hostdUnitName(e)]);
  return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.stdout).trim() || 'systemctl --user restart failed' };
}

export function hostdUnitActive(o: { sc?: Systemctl; envRead?: HostdEnv } = {}): string {
  return (o.sc ?? realSystemctl)(['is-active', hostdUnitName(o.envRead ?? process.env)]).stdout.trim() || 'unknown';
}

// ─── which binary hosts ─────────────────────────────────────────────────────────

/** The command that runs the host: `ORCHESTRA_HOSTD_BIN` (+ `ORCHESTRA_HOSTD_ARGS`, JSON array) > the AppImage this CLI runs from > this electron binary > the agent shim's target.
 *  null = nothing that could host (a plain `node cli.js` with no shim). */
export function resolveHostdCommand(env: HostdEnv, o: { execPath?: string; electron?: boolean; shimBody?: string | null } = {}): { exec: string; args: string[] } | null {
  const bin = env.ORCHESTRA_HOSTD_BIN?.trim();
  if (bin) {
    let args: string[] = [];
    if (env.ORCHESTRA_HOSTD_ARGS?.trim()) {
      try {
        const v = JSON.parse(env.ORCHESTRA_HOSTD_ARGS);
        if (Array.isArray(v) && v.every((x) => typeof x === 'string')) args = v;
      } catch {
        /* ignored: a bad args value is no args */
      }
    }
    return { exec: bin, args };
  }
  if (env.APPIMAGE?.trim()) return { exec: env.APPIMAGE.trim(), args: [] };
  if (o.electron && o.execPath) return { exec: o.execPath, args: [] };
  const m = o.shimBody ? /^exec "([^"]+)" cli\b/m.exec(o.shimBody) : null;
  return m ? { exec: m[1], args: [] } : null;
}

/** The env a FOREGROUND host runs with: the unit's own (role, no display) — the same facts the unit text states, so the two modes cannot drift. */
export function hostdForegroundEnv(base: HostdEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base, ORCHESTRA_ROLE: 'hostd', ...extra };
  for (const k of HOSTD_UNSET_ENV) delete out[k];
  Object.assign(out, HOSTD_OZONE_ENV);
  return out;
}

/** #846 open point: the daemon's boot hands `restartHostdUnit` to app-update-host (`setHostdUnitRestart`) so a relaunch under systemd is `systemctl --user restart`, never a respawn.
 *  The unit runs the daemon with ORCHESTRA_ROLE=hostd (renderHostdUnit); systemd sets INVOCATION_ID itself. Called once from runHostd (#456) — `set` is #846's setter. */
export function wireHostdUnitRestart(set: (fn: () => Promise<{ ok: boolean; error?: string }>) => void): void {
  set(() => restartHostdUnit());
}

/** The daemon's boot call: hands `restartHostdUnit` to `app-update-host`'s `setHostdUnitRestart` (#846) when that module has it — true = wired. Takes the module (namespace) so this branch builds with or without #846. */
export function wireHostdUnitRestartFrom(mod: object): boolean {
  const set = (mod as { setHostdUnitRestart?: unknown }).setHostdUnitRestart;
  if (typeof set !== 'function') return false;
  wireHostdUnitRestart(set as Parameters<typeof wireHostdUnitRestart>[0]);
  return true;
}
