// #762 — read an account's env file (`NAME=value` lines) for the host: only an owner-only regular file, opened ONCE and judged by fstat on
// that descriptor (no stat-then-open gap). Pure node:fs, no Electron: shared by the launch (agent-sdk.ts), the CLI ops and their tests.
import fs from 'node:fs';
import os from 'node:os';
import { envFileModeProblem, parseEnvFile, type AdminReason } from '../shared/accounts-admin.ts';
import { accountAgentEnv, type Account } from '../shared/accounts.ts';

export type EnvFileRead =
  | { ok: true; vars: Record<string, string> }
  | { ok: false; reason: Extract<AdminReason, 'env-file-mode' | 'env-file-missing' | 'env-file-invalid'>; message: string };

/** `~` / `~/…` → the home dir; anything else as is. */
export function expandEnvFilePath(p: string, home: string = os.homedir()): string {
  const t = p.trim();
  if (t === '~') return home;
  return t.startsWith('~/') ? home + t.slice(1) : t;
}

/** The variables of `file`, or the named refusal. A refusal carries the PATH and the mode, never a line of the file. */
export function readAccountEnvFile(file: string, home: string = os.homedir(), uid: number | undefined = process.getuid?.()): EnvFileRead {
  const p = expandEnvFilePath(file, home);
  let fd: number;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOCTTY);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: 'env-file-missing', message: `env file ${p}: ${code === 'ENOENT' ? 'does not exist' : `cannot be opened (${code ?? 'error'})`}` };
  }
  try {
    const st = fs.fstatSync(fd);
    const problem = envFileModeProblem({ isFile: st.isFile(), mode: st.mode, uid: st.uid }, uid);
    if (problem) return { ok: false, reason: 'env-file-mode', message: `env file ${p}: ${problem}` };
    const parsed = parseEnvFile(fs.readFileSync(fd, 'utf8'));
    if (parsed.badLines.length) return { ok: false, reason: 'env-file-invalid', message: `env file ${p}: line(s) ${parsed.badLines.slice(0, 10).join(', ')} are not NAME=value` };
    return { ok: true, vars: parsed.vars };
  } finally {
    fs.closeSync(fd);
  }
}

/** #762: the env a pinned account dictates at a session start — {@link accountAgentEnv} fed by the account's env file. An env file that cannot be
 *  read (mode / missing / bad line) FAILS CLOSED: no env entry of the account applies and the ambient env is not consulted, so the session starts
 *  unauthenticated instead of on another credential. `warn` is told why. */
export function accountLaunchEnv(
  account: Account | undefined,
  home: string,
  ambient: Record<string, string | undefined>,
  apiKey?: string,
  baseUrl?: string,
  warn: (msg: string) => void = () => {},
): { set: Record<string, string>; strip: string[] } {
  const file = account?.envFile ? readAccountEnvFile(account.envFile, home) : null;
  if (file && !file.ok) {
    warn(`env file of account ${account?.id} withheld (${file.reason}): ${file.message}`);
    return accountAgentEnv(account && { ...account, env: undefined }, home, {}, apiKey, baseUrl);
  }
  return accountAgentEnv(account, home, file ? { ...ambient, ...file.vars } : ambient, apiKey, baseUrl);
}
