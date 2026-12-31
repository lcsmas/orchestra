// #460 — `orchestra hostd <install|uninstall|start|stop|restart|status|run|print-unit>`: the daemon's lifecycle from a terminal. Thin: every decision lives in
// src/main/hostd-unit.ts (the unit) and src/cli/ensure-hostd.ts (what starts it); `run` is the FOREGROUND mode (a container's command, no systemd).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hasUserSystemd,
  hostdForegroundEnv,
  hostdUnitActive,
  hostdUnitInstalled,
  hostdUnitName,
  hostdUnitPath,
  installHostdUnit,
  renderHostdUnit,
  resolveHostdCommand,
  restartHostdUnit,
  startHostdUnit,
  stopHostdUnit,
  uninstallHostdUnit,
  type HostdUnitOpts,
} from '../main/hostd-unit.ts';
import { probeHostSocket } from './ensure-hostd.ts';

export const HOSTD_USAGE = `usage: orchestra hostd install [--no-linger] [--no-start]
       orchestra hostd print-unit
       orchestra hostd uninstall | start | stop | restart | status
       orchestra hostd run

The fleet host in a windowless daemon (ADR 0013). 'install' writes the systemd USER unit (KillMode=process: a stop or restart leaves every keeper and
Reliquat alive), enables it and turns linger ON so it survives logout. 'run' is the foreground mode — the same host in this terminal / a container.
A CLI verb with no host running starts the unit by itself; with no unit installed it uses the foreground mode when the settings say the daemon hosts the fleet.
The agents the daemon spawns get the login-shell env captured when the daemon STARTS: 'orchestra hostd restart' refreshes it.`;

function readShim(env: NodeJS.ProcessEnv): string | null {
  const home = env.ORCHESTRA_HOME?.trim() || path.join(os.homedir(), '.orchestra');
  try {
    return fs.readFileSync(path.join(home, 'bin', 'orchestra'), 'utf8');
  } catch {
    return null;
  }
}

/** The unit's options from THIS process's environment (no secret: a unit file is plain text). */
export function unitOptsFromEnv(env: NodeJS.ProcessEnv): HostdUnitOpts | { error: string } {
  const cmd = resolveHostdCommand(env, { execPath: process.execPath, electron: !!process.versions.electron, shimBody: readShim(env) });
  if (!cmd) return { error: 'no Orchestra binary to run the host with — run `orchestra hostd install` through the AppImage (or set ORCHESTRA_HOSTD_BIN)' };
  const pin: Record<string, string> = {};
  if (env.ORCHESTRA_HOME?.trim()) pin.ORCHESTRA_HOME = env.ORCHESTRA_HOME.trim();
  // the login shell the daemon re-reads its env from at start (shell-env `$SHELL -ilc env`): a user manager may not export it
  if (env.SHELL?.trim()) pin.SHELL = env.SHELL.trim();
  if (env.HOME?.trim()) pin.HOME = env.HOME.trim();
  return { exec: cmd.exec, args: cmd.args, env: pin };
}

export interface HostdCmdResult {
  stdout?: string;
  stderr?: string;
  exit: number;
}

export async function runHostdCmd(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<HostdCmdResult> {
  const [verb, ...rest] = args;
  const flag = (f: string): boolean => rest.includes(f);
  // these take nothing: an argument they would ignore was meant for something else (`hostd stop vps` must not stop THIS host)
  if (rest.length && ['uninstall', 'start', 'stop', 'restart', 'status', 'run'].includes(verb ?? '')) {
    return { stderr: `orchestra hostd ${verb} takes no argument: « ${rest.join(' ')} ». Nothing was done.\n${HOSTD_USAGE}`, exit: 2 };
  }
  switch (verb) {
    case 'print-unit': {
      const o = unitOptsFromEnv(env);
      return 'error' in o ? { stderr: o.error, exit: 1 } : { stdout: renderHostdUnit(o), exit: 0 };
    }
    case 'install': {
      const o = unitOptsFromEnv(env);
      if ('error' in o) return { stderr: o.error, exit: 1 };
      const r = installHostdUnit(o, { envRead: env, linger: !flag('--no-linger'), start: !flag('--no-start') });
      if (!r.ok) return { stderr: r.error, exit: 1 };
      return { stdout: `installed ${hostdUnitName(env)} at ${hostdUnitPath(env)}${r.note ? `\nwarning: ${r.note}` : ''}`, exit: 0 };
    }
    case 'uninstall': {
      const r = uninstallHostdUnit({ envRead: env });
      return r.ok ? { stdout: `removed ${hostdUnitName(env)} (keepers and Reliquats keep running)`, exit: 0 } : { stderr: r.error, exit: 1 };
    }
    case 'start': {
      const r = startHostdUnit({ envRead: env });
      return r.ok ? { stdout: `started ${hostdUnitName(env)}`, exit: 0 } : { stderr: r.error, exit: 1 };
    }
    case 'stop': {
      const r = stopHostdUnit({ envRead: env });
      return r.ok ? { stdout: `stopped ${hostdUnitName(env)} (keepers and Reliquats keep running)`, exit: 0 } : { stderr: r.error, exit: 1 };
    }
    case 'restart': {
      const r = await restartHostdUnit({ envRead: env });
      return r.ok ? { stdout: `restarted ${hostdUnitName(env)} (keepers and Reliquats keep their pid)`, exit: 0 } : { stderr: r.error, exit: 1 };
    }
    case 'status': {
      const installed = hostdUnitInstalled(env);
      const lingerOut = spawnSync('loginctl', ['show-user', os.userInfo().username, '-p', 'Linger', '--value'], { encoding: 'utf8' }).stdout?.trim() || 'unknown';
      const lines = [
        `unit: ${installed === 'ours' ? `${hostdUnitName(env)} ${hasUserSystemd() ? hostdUnitActive({ envRead: env }) : '(no systemd)'}` : installed === 'foreign' ? 'a unit file NOT written by Orchestra' : 'not installed'}`,
        `linger: ${lingerOut}`,
        `host answering: ${(await probeHostSocket(env)) ? 'yes' : 'no'}`,
      ];
      return { stdout: lines.join('\n'), exit: 0 };
    }
    case 'run': {
      const cmd = resolveHostdCommand(env, { execPath: process.execPath, electron: !!process.versions.electron, shimBody: readShim(env) });
      if (!cmd) return { stderr: 'no Orchestra binary to run the host with (set ORCHESTRA_HOSTD_BIN, or run through the AppImage)', exit: 1 };
      return new Promise<HostdCmdResult>((resolve) => {
        const child = spawn(cmd.exec, [...cmd.args, '--ozone-platform=headless'], { stdio: 'inherit', env: hostdForegroundEnv(env) });
        const fwd = (sig: NodeJS.Signals) => () => child.kill(sig);
        process.on('SIGTERM', fwd('SIGTERM'));
        process.on('SIGINT', fwd('SIGINT'));
        child.on('exit', (code, signal) => resolve({ exit: code ?? (signal ? 143 : 1) }));
        child.on('error', (e) => resolve({ stderr: `could not start the host: ${e.message}`, exit: 1 }));
      });
    }
    default:
      return { stderr: HOSTD_USAGE, exit: 2 };
  }
}
