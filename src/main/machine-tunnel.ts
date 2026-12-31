// ADR 0021 — the SSH tunnel to a Remote machine: its host's attach socket (a 0600 unix socket) forwarded to a local one, and its attach token read over SSH.
// No network port is opened anywhere: who holds the SSH key to the machine holds its agents. Pure node.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { machineProblem, type Machine } from '../shared/machines.ts';
import { HOSTD_ATTACH_SOCKET_NAME, HOSTD_ATTACH_TOKEN_NAME } from '../shared/hostd-protocol.ts';

export interface Tunnel {
  /** The local end of the forward. */
  socketPath: string;
  /** The host's attach token as read when the tunnel was opened (it changes at each start of that host). */
  token: string;
  close(): void;
  /** Called once when ssh ends on its own. */
  onExit(cb: (why: string) => void): void;
}

export interface TunnelOpts {
  /** A directory of ours (created 0700) for the local ends. */
  dir: string;
  /** The ssh binary (`ORCHESTRA_SSH` in a rig). */
  ssh?: string;
  /** How long ssh may take to bring the local socket up. */
  readyMs?: number;
}

// BatchMode: never a password prompt. -a -x: the far machine gets neither our SSH agent nor our display. ControlMaster/Path: a forward multiplexed on the user's master would exit at once. ServerAlive: a silent cut ends ssh in ~9 s.
export const SSH_OPTS = ['-a', '-x', '-o', 'BatchMode=yes', '-o', 'RemoteCommand=none', '-o', 'ConnectTimeout=10', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'];
const FORWARD_OPTS = ['-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=3', '-o', 'ServerAliveCountMax=3', '-o', 'StreamLocalBindUnlink=yes'];

/** What runs on the Remote machine: print its Orchestra home, then the token. `home` passed `machineProblem` (no quote or space in it). */
export function probeCommand(home?: string): string {
  const dir = home ? `'${home}'` : '"${ORCHESTRA_HOME:-$HOME/.orchestra}"';
  return `d=${dir}; printf '%s\\n' "$d"; cat "$d/${HOSTD_ATTACH_TOKEN_NAME}"`;
}

const lastLine = (text: string): string => text.trim().split('\n').pop() ?? '';

/** Read the Remote machine's Orchestra home and token. */
function probe(machine: Machine, ssh: string): Promise<{ home: string; token: string }> {
  return new Promise((resolve, reject) => {
    execFile(ssh, [...SSH_OPTS, '--', machine.ssh, probeCommand(machine.home)], { timeout: 20_000 }, (err, stdout, stderr) => {
      const [home, token] = stdout.split('\n').map((l) => l.trim());
      if (!err && home?.startsWith('/') && token) return resolve({ home, token });
      // never the command's stdout in an error: it holds the token
      const why = lastLine(stderr) || (err ? `ssh failed (${(err as NodeJS.ErrnoException).code ?? 'timeout'})` : 'no answer');
      reject(new Error(why.includes(HOSTD_ATTACH_TOKEN_NAME) ? 'no Orchestra host is running there (orchestra hostd start)' : why));
    });
  });
}

export async function openSshTunnel(machine: Machine, opts: TunnelOpts): Promise<Tunnel> {
  const problem = machineProblem(machine);
  if (problem) throw new Error(problem);
  const ssh = opts.ssh ?? 'ssh';
  const { home, token } = await probe(machine, ssh);
  fs.mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(opts.dir, 0o700);
  const socketPath = path.join(opts.dir, `${machine.name}.sock`);
  fs.rmSync(socketPath, { force: true });
  // not `-N`: the remote `cat` ends with our stdin, so a killed app never leaves its ssh behind
  const child = spawn(ssh, [...SSH_OPTS, ...FORWARD_OPTS, '-L', `${socketPath}:${path.posix.join(home, HOSTD_ATTACH_SOCKET_NAME)}`, '--', machine.ssh, 'cat >/dev/null'], { stdio: ['pipe', 'ignore', 'pipe'] });
  child.stdin?.on('error', () => {});
  let stderr = '';
  let exited: string | null = null;
  let closed = false;
  let onExit: ((why: string) => void) | null = null;
  const ended = (why: string): void => {
    if (exited !== null) return;
    exited = why;
    if (!closed) onExit?.(why);
  };
  child.stderr?.on('data', (d) => (stderr = `${stderr}${d}`.slice(-2000)));
  child.on('error', (e) => ended(e.message));
  child.on('exit', (code, signal) => ended(lastLine(stderr) || `ssh ended (${signal ?? code})`));
  const close = (): void => {
    closed = true;
    child.kill('SIGTERM');
    fs.rmSync(socketPath, { force: true });
  };
  const deadline = Date.now() + (opts.readyMs ?? 15_000);
  while (!fs.existsSync(socketPath)) {
    if (exited !== null || Date.now() > deadline) {
      close();
      throw new Error(exited ?? 'ssh did not open the link in time');
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return {
    socketPath,
    token,
    close,
    onExit(cb) {
      if (exited !== null && !closed) return cb(exited);
      onExit = cb;
    },
  };
}
