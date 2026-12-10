// #460 / ADR 0013 — `ensureHostd`: when no host answers the socket, start one BEFORE the CLI verb fails. Order: the systemd user unit if OUR unit is installed; else
// the foreground mode (a detached `ORCHESTRA_ROLE=hostd` process) when the setting says the fleet is hosted by the daemon; else nothing — the verb fails as it always did
// (`fleetHost = app`: the app is the host, a second host must never be started behind it). Map: docs/codebase-map/hostd.md.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { getSocketPath } from './host-socket.ts';
import { appStoreFile } from './store-file.ts';
import {
  hasUserSystemd,
  hostdForegroundEnv,
  hostdUnitHome,
  hostdUnitInstalled,
  resolveHostdCommand,
  startHostdUnit,
} from '../main/hostd-unit.ts';

export type HostdStartKind = 'answering' | 'unit' | 'foreground' | 'none';

export interface EnsureHostdDeps {
  env: NodeJS.ProcessEnv;
  /** Does a host answer the socket right now? */
  probe: () => Promise<boolean>;
  /** 'ours' = the unit file Orchestra wrote is there AND a systemd user manager exists. */
  unit: () => 'ours' | 'none';
  startUnit: () => { ok: boolean; error?: string };
  fleetHost: () => 'app' | 'daemon';
  /** Start the foreground host detached; returns false when nothing can host (no binary). */
  startForeground: () => { ok: boolean; error?: string };
  sleep: (ms: number) => Promise<void>;
  /** How long a started host gets to answer (Electron boot + keeper adoption). */
  waitMs: number;
  log: (line: string) => void;
}

/** One connect to the host socket: it answers = a host holds it. ECONNREFUSED / ENOENT / no pointer / a 1 s silence = nobody. */
export function probeHostSocket(env: NodeJS.ProcessEnv = process.env, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    let sock: string;
    try {
      sock = getSocketPath(env);
    } catch {
      resolve(false);
      return;
    }
    const c = net.connect(sock);
    const done = (ok: boolean): void => {
      c.destroy();
      resolve(ok);
    };
    c.setTimeout(timeoutMs, () => done(false));
    c.once('connect', () => done(true));
    c.once('error', () => done(false));
  });
}

/** `fleetHost` as the store records it (top-level key of store.json, default 'app'); unreadable ⇒ 'app' — never start a host on a guess. */
export function readFleetHost(env: NodeJS.ProcessEnv = process.env): 'app' | 'daemon' {
  try {
    const raw = JSON.parse(fs.readFileSync(appStoreFile(env), 'utf8')) as { fleetHost?: unknown };
    return raw.fleetHost === 'daemon' ? 'daemon' : 'app';
  } catch {
    return 'app';
  }
}

function defaultDeps(env: NodeJS.ProcessEnv): EnsureHostdDeps {
  return {
    env,
    probe: () => probeHostSocket(env),
    unit: () => (hostdUnitInstalled(env) === 'ours' && (hostdUnitHome(env) ?? '') === (env.ORCHESTRA_HOME?.trim() ?? '') && hasUserSystemd() ? 'ours' : 'none'),
    startUnit: () => startHostdUnit({ envRead: env }),
    fleetHost: () => readFleetHost(env),
    startForeground: () => startForegroundHost(env),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    waitMs: Number(env.ORCHESTRA_HOSTD_WAIT_MS) > 0 ? Number(env.ORCHESTRA_HOSTD_WAIT_MS) : 60_000,
    log: (l) => process.stderr.write(`${l}\n`),
  };
}

/** The agent shim's body (`~/.orchestra/bin/orchestra`) — the one place a plain `node cli.js` can learn which binary hosts. */
function readShim(env: NodeJS.ProcessEnv): string | null {
  const home = env.ORCHESTRA_HOME?.trim() || path.join(os.homedir(), '.orchestra');
  try {
    return fs.readFileSync(path.join(home, 'bin', 'orchestra'), 'utf8');
  } catch {
    return null;
  }
}

/** The foreground mode, detached: `<bin> --ozone-platform=headless` with ORCHESTRA_ROLE=hostd and no display, its own session, output to `<home>/hostd.log`.
 *  (`orchestra hostd run` is the same command in the FOREGROUND of a container.) */
export function startForegroundHost(env: NodeJS.ProcessEnv): { ok: boolean; error?: string } {
  const cmd = resolveHostdCommand(env, { execPath: process.execPath, electron: !!process.versions.electron, shimBody: readShim(env) });
  if (!cmd) return { ok: false, error: 'no Orchestra binary to host with (set ORCHESTRA_HOSTD_BIN, or run through the AppImage)' };
  const home = env.ORCHESTRA_HOME?.trim() || path.join(os.homedir(), '.orchestra');
  try {
    fs.mkdirSync(home, { recursive: true });
    const fd = fs.openSync(path.join(home, 'hostd.log'), 'a');
    const child = spawn(cmd.exec, [...cmd.args, '--ozone-platform=headless'], {
      detached: true,
      stdio: ['ignore', fd, fd],
      env: hostdForegroundEnv(env),
    });
    child.unref();
    fs.closeSync(fd);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** What would be started (no side effect) — the decision table, for `orchestra hostd status` and the tests. */
export function decideHostdStart(d: Pick<EnsureHostdDeps, 'unit' | 'fleetHost'>): HostdStartKind {
  if (d.unit() === 'ours') return 'unit';
  return d.fleetHost() === 'daemon' ? 'foreground' : 'none';
}

/** Start a host when none answers; resolves when one does, or when there is nothing to start (the caller's request then fails with its own message).
 *  Throws when it STARTED a host that never answered — the verb must say so instead of a bare « not running ». */
export async function ensureHostd(over: Partial<EnsureHostdDeps> = {}): Promise<HostdStartKind> {
  const d = { ...defaultDeps(over.env ?? process.env), ...over };
  if (d.env.ORCHESTRA_NO_AUTOSTART === '1') return 'none'; // a rig / dev instance that must never start a host behind its back
  if (await d.probe()) return 'answering';
  const kind = decideHostdStart(d);
  if (kind === 'none') return 'none';
  d.log(`orchestra: no host answers — starting it (${kind === 'unit' ? 'systemd user unit' : 'foreground mode'})`);
  const r = kind === 'unit' ? d.startUnit() : d.startForeground();
  if (!r.ok) throw new Error(`could not start the Orchestra host (${kind}): ${r.error ?? 'unknown error'}`);
  const deadline = Date.now() + d.waitMs;
  while (Date.now() < deadline) {
    if (await d.probe()) return kind;
    await d.sleep(250);
  }
  throw new Error(`started the Orchestra host (${kind}) but nothing answered within ${Math.round(d.waitMs / 1000)} s — see \`journalctl --user -u orchestra-hostd\` or ${path.join(d.env.ORCHESTRA_HOME?.trim() || path.join(os.homedir(), '.orchestra'), 'hostd.log')}`);
}
