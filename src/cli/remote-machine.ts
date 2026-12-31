// ADR 0021 — `orchestra --machine <name> <command…>`: the command runs with that machine's own CLI, over SSH. Nothing of this session is sent: over
// there the caller is the human, and every path is that machine's.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { readMachines } from '../main/machines-store.ts';
import { SSH_OPTS } from '../main/machine-tunnel.ts';

/** `--machine <name>` or `--machine=<name>` in FRONT of the command (further on it belongs to the command): the name and what is left, else null. */
export function splitMachine(argv: readonly string[]): { name: string; rest: string[] } | null {
  if (argv[0] === '--machine') return { name: argv[1] ?? '', rest: argv.slice(2) };
  if (argv[0]?.startsWith('--machine=')) return { name: argv[0].slice('--machine='.length), rest: argv.slice(1) };
  return null;
}

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** The line the far shell runs. `$HOME/.local/bin` is where its host installs the CLI; a non-interactive ssh does not have it on PATH. */
export function remoteCommand(args: readonly string[], home?: string): string {
  const env = home ? `ORCHESTRA_HOME=${quote(home)} ` : '';
  return `${env}"$HOME/.local/bin/orchestra" ${args.map(quote).join(' ')}`;
}

export interface RemoteDeps {
  home?: string;
  ssh?: string;
}

/** Run it there with our stdin / stdout / stderr; its exit code. Throws when there is no such machine or nothing to run. */
export async function runOnMachine(name: string, args: readonly string[], deps: RemoteDeps = {}): Promise<number> {
  const home = deps.home ?? (process.env.ORCHESTRA_HOME || path.join(os.homedir(), '.orchestra'));
  const machines = readMachines(home);
  const machine = machines.find((m) => m.name === name);
  if (!machine) throw new Error(`no machine named « ${name} » (${machines.length ? `known: ${machines.map((m) => m.name).join(', ')}` : 'none configured: orchestra machine add <name> <user@host>'})`);
  if (!args.length) throw new Error('usage: orchestra --machine <name> <noun> <verb> [target] [--flags]');
  const ssh = deps.ssh ?? (process.env.ORCHESTRA_SSH || 'ssh');
  const child = spawn(ssh, [...SSH_OPTS, '--', machine.ssh, remoteCommand(args, machine.home)], { stdio: 'inherit' });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}
