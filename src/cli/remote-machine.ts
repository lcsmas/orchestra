// ADR 0021 — `orchestra --machine <name> <command…>`: the command runs with that machine's own CLI, over SSH. Nothing of this session is sent: over
// there the caller is the human, and every path is that machine's.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { readMachines } from '../main/machines-store.ts';
import { SSH_OPTS } from '../main/machine-tunnel.ts';

/** Anything a person could mean by the flag (`--machines`, `-machine`, an autocorrected dash): a command holding one is never run here by accident. */
const LOOKS_LIKE_MACHINE = /^(-{1,2}|[–—])machine/i;

/** Should this command line be counted as a command of THIS computer? Not when it names a machine. */
export const namesAMachine = (argv: readonly string[]): boolean => argv.some((a) => LOOKS_LIKE_MACHINE.test(a));

/**
 * `--machine <name>` / `--machine=<name>`, ANYWHERE on the line (before `--`): the name and the command without it; null when no argument looks like the
 * flag. Honoured or refused, never ignored: a verb that does not read it would act on THIS computer (`hostd stop --machine vps` stopped the local host).
 */
export function splitMachine(argv: readonly string[]): { name: string; rest: string[] } | null {
  const at = argv.flatMap((a, i) => (LOOKS_LIKE_MACHINE.test(a) ? [i] : []));
  if (!at.length) return null;
  const [i] = at;
  const flag = argv[i];
  const exact = flag === '--machine' || flag.startsWith('--machine=');
  if (!exact) throw new Error(`« ${flag} » is not a flag: write --machine <name>. Nothing was run.`);
  const name = flag === '--machine' ? (argv[i + 1] ?? '') : flag.slice('--machine='.length);
  const width = flag === '--machine' ? 2 : 1;
  if (!name || name.startsWith('-')) throw new Error('--machine needs a machine name (orchestra machine list). Nothing was run.');
  if (at.some((j) => j >= i + width)) throw new Error('--machine is given twice. Nothing was run.');
  const end = argv.indexOf('--');
  if (end >= 0 && i > end) throw new Error('--machine after `--` is read as text: write it before `--`. Nothing was run.');
  return { name, rest: [...argv.slice(0, i), ...argv.slice(i + width)] };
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
  // a silent cut (suspend, hard stop) must end a `watch` or an `agent wait`, not hang it
  const child = spawn(ssh, [...SSH_OPTS, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', machine.ssh, remoteCommand(args, machine.home)], { stdio: 'inherit' });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 1));
  });
}
