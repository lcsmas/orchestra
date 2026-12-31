// ADR 0021 — `orchestra --machine <name> <command…>`: the command runs with that machine's own CLI, over SSH. Nothing of this session is sent: over
// there the caller is the human, and every path is that machine's.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readMachines } from '../main/machines-store.ts';
import { hostCliWord } from '../shared/machines.ts';
import { SSH_OPTS } from '../main/machine-tunnel.ts';

/** Anything a person could mean by the flag (`--machines`, `-machine`, an autocorrected dash): a command holding one is never run here by accident. */
const LOOKS_LIKE_MACHINE = /^[-–—]+mach/i;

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

/** A fleet member that is not a coordinator may not act on another computer: there it would be the human, with none of its role's limits. The role is
 *  the one its worktree holds (`.orchestra/role`, as the role guard reads it). This sees the real argv, which the guard's pattern cannot. */
export function machineRefusal(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | null {
  const reaches = namesAMachine(argv) || (argv[0] === 'machine' && argv[1] === 'update');
  // asking what a command does reaches nothing
  const help = argv[0] === 'help' || (!namesAMachine(argv) && (argv.includes('--help') || argv.includes('-h')));
  if (!reaches || help) return null;
  let role = '';
  try {
    role = fs.readFileSync(path.join(env.ORCHESTRA_WORKTREE || cwd, '.orchestra', 'role'), 'utf8').trim();
  } catch {
    return null; // no role: a human, the LEAD, a plain agent
  }
  if (!role || role === 'coordinator') return null;
  return `orchestra: a ${role} does not act on another machine (there it would be the human). Report what you need there to your coordinator. Nothing was run.`;
}

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** The line the far shell runs, through the CLI of that machine's host (`hostCliWord`). */
export function remoteCommand(args: readonly string[], home?: string): string {
  const env = home ? `ORCHESTRA_HOME=${quote(home)} ` : '';
  return `${env}${hostCliWord(home)} ${args.map(quote).join(' ')}`;
}

export interface RemoteDeps {
  home?: string;
  ssh?: string;
  /** Read what the command prints there (still printed here as it comes). */
  onStdout?: (chunk: string) => void;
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
  const child = spawn(ssh, [...SSH_OPTS, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', machine.ssh, remoteCommand(args, machine.home)], { stdio: ['inherit', deps.onStdout ? 'pipe' : 'inherit', 'inherit'] });
  child.stdout?.on('data', (d) => {
    process.stdout.write(d);
    deps.onStdout?.(String(d));
  });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** The workspace here that launches something there: a `workspace spawn` typed in a workspace, not `--detached`. */
export function launcherOfSpawn(args: readonly string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const end = args.indexOf('--');
  const own = end < 0 ? args : args.slice(0, end);
  if (own[0] !== 'workspace' || own[1] !== 'spawn' || own.includes('--detached') || own.includes('--help') || own.includes('-h')) return null;
  return env.ORCHESTRA_WS_ID?.trim() || null;
}

/** What `workspace spawn` printed there, or null. */
export function spawned(output: string): { id: string; branch: string } | null {
  const m = /^Spawned ([0-9a-f-]{36}) on branch ([^\s|]+)/m.exec(output);
  return m ? { id: m[1], branch: m[2] } : null;
}
