// #462 (B7) — the production ports of bootAppAsClient. Two seams are NOT mine and are bound at CONNECT, not guessed here:
//  - `startHelper` = the #460 helper (default: the user unit `orchestra-hostd.service` of ADR 0013 through systemctl),
//  - `attach`      = #457's transport (default: refuses, so an unconnected build shows the prompt line instead of a blank fleet).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AppClientPorts, FleetView } from './app-client-boot';

export const HOSTD_UNIT = 'orchestra-hostd.service';

/** The pointer file the CLI reads too (hooks-server.ts `pointerFilePath`): the stable host socket. */
export function hostSocketPointer(env: NodeJS.ProcessEnv = process.env): string {
  return env.ORCHESTRA_HOME ? path.join(env.ORCHESTRA_HOME, 'sock') : path.join(os.homedir(), '.orchestra', 'sock');
}

/** True when something accepts a connection on the socket the pointer names. */
export function probeSocket(pointer: string, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    let target: string;
    try { target = fs.readFileSync(pointer, 'utf8').trim(); } catch { return resolve(false); }
    if (!target) return resolve(false);
    const s = net.connect(target);
    const done = (ok: boolean) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

export interface ProdPortsDeps {
  pointer?: string;
  startHelper?: () => Promise<{ ok: boolean; detail?: string }>;
  attach?: () => Promise<FleetView>;
}

export function createAppClientPorts(deps: ProdPortsDeps = {}): AppClientPorts {
  const pointer = deps.pointer ?? hostSocketPointer();
  return {
    manualStartHint: `systemctl --user start ${HOSTD_UNIT}`,
    probeHost: () => probeSocket(pointer),
    startDaemon: deps.startHelper ?? (() => new Promise((resolve) => {
      execFile('systemctl', ['--user', 'start', HOSTD_UNIT], { timeout: 20_000 }, (err, _o, stderr) =>
        resolve(err ? { ok: false, detail: (stderr || err.message).split('\n')[0] } : { ok: true }));
    })),
    attach: deps.attach ?? (() => Promise.reject(new Error('the attach transport (#457) is not connected in this build'))),
  };
}
