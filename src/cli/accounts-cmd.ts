// #762 — argv → socket request for `orchestra accounts …` / `orchestra repos …`, and the printing of the reply. Pure: no socket, no fs, so every
// refusal (a secret in argv, a bad name, a missing operand) is decided BEFORE anything is sent and is testable without an app.
import path from 'node:path';
import { ADMIN_EXIT, adminRefusal, scanArgvForSecrets, type AdminReason, type Refusal } from '../shared/accounts-admin.ts';

export type OutputMode = 'human' | 'json';

export interface AdminRequest {
  body: Record<string, unknown>;
}
export type Parsed = { ok: true; output: OutputMode; request: AdminRequest } | { ok: false; output: OutputMode; refusal: Refusal };

interface Spec {
  /** Flags that take a value. */
  value: readonly string[];
  /** Flags that take none. */
  bool: readonly string[];
  /** Exactly this many positionals (after the subcommand words). */
  positional: number;
  usage: string;
}

const SPECS: Record<string, Spec> = {
  list: { value: [], bool: [], positional: 0, usage: 'orchestra account list' },
  add: { value: ['--label', '--config-dir', '--inherit-from'], bool: ['--scratch-default'], positional: 0, usage: 'orchestra account add --label <label> --config-dir <dir> [--inherit-from <account>] [--scratch-default]' },
  set: { value: ['--label', '--config-dir', '--inherit-from'], bool: ['--scratch-default', '--no-scratch-default', '--inherit-none'], positional: 1, usage: 'orchestra account set <id|label> [--label <l>] [--config-dir <d>] [--scratch-default|--no-scratch-default] [--inherit-from <account>|--inherit-none]' },
  remove: { value: [], bool: [], positional: 1, usage: 'orchestra account remove <id|label>' },
  'env set': { value: ['--from-env'], bool: [], positional: 2, usage: 'orchestra account env set <id|label> <NAME> --from-env <VAR>' },
  'env unset': { value: [], bool: [], positional: 2, usage: 'orchestra account env unset <id|label> <NAME>' },
  'env show': { value: [], bool: [], positional: 1, usage: 'orchestra account env show <id|label>' },
  'env-file': { value: [], bool: ['--clear'], positional: -1, usage: 'orchestra account env-file <id|label> <path> | orchestra account env-file <id|label> --clear' },
  login: { value: [], bool: [], positional: 1, usage: 'orchestra account login <id|label>' },
  check: { value: [], bool: [], positional: 1, usage: 'orchestra account check <id|label>' },
  'repos list': { value: [], bool: [], positional: 0, usage: 'orchestra repo list' },
  'repos set-account': { value: [], bool: ['--default'], positional: -2, usage: 'orchestra repo set-account <repo> <id|label> | orchestra repo set-account <repo> --default' },
};

/** The first words `orchestra account …` / `orchestra repo …` accept here (help-complete.test.ts). */
export const ACCOUNT_VERBS: readonly string[] = [...new Set(Object.keys(SPECS).filter((k) => !k.startsWith('repos ')).map((k) => k.split(' ')[0]))];
export const REPO_VERBS: readonly string[] = Object.keys(SPECS).filter((k) => k.startsWith('repos ')).map((k) => k.slice(6));

const usageRefusal = (output: OutputMode, text: string): Parsed => ({ ok: false, output, refusal: adminRefusal('usage', text) });

/** `args` = what follows the verb (`accounts` / `repos`). `cwd` / `home` resolve a relative or `~` env-file path to the absolute one the host needs. */
export function parseAccountsArgs(verb: 'accounts' | 'repos', args: string[], cwd: string, home: string): Parsed {
  // Global flags first: --output json|human (alias --json). They are not part of any command's vocabulary below.
  let output: OutputMode = 'human';
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') output = 'json';
    else if (a === '--output' || a.startsWith('--output=')) {
      const v = a === '--output' ? args[++i] : a.slice('--output='.length);
      if (v !== 'json' && v !== 'human') return usageRefusal(output, '--output takes json or human');
      output = v;
    } else rest.push(a);
  }
  // A secret in argv is refused before anything else is looked at (and before the socket is touched).
  const secret = scanArgvForSecrets(rest);
  if (secret) return { ok: false, output, refusal: secret };

  // The subcommand words.
  let key: string;
  let operands = rest;
  if (verb === 'repos') {
    const sub = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'list';
    key = `repos ${sub}`;
    operands = rest[0] && !rest[0].startsWith('-') ? rest.slice(1) : rest;
  } else if (rest[0] === 'env') {
    key = `env ${rest[1] ?? ''}`;
    operands = rest.slice(2);
  } else if (!rest[0] || rest[0].startsWith('-')) {
    key = 'list';
  } else {
    key = rest[0];
    operands = rest.slice(1);
  }
  const spec = SPECS[key];
  if (!spec) {
    const known = Object.keys(SPECS).filter((k) => (verb === 'repos' ? k.startsWith('repos ') : !k.startsWith('repos '))).map((k) => SPECS[k].usage);
    return usageRefusal(output, `unknown ${verb} subcommand "${key.replace(/^repos /, '')}". Usage:\n  ${known.join('\n  ')}`);
  }

  // Flags / positionals.
  const flags = new Map<string, string | true>();
  const pos: string[] = [];
  for (let i = 0; i < operands.length; i++) {
    const a = operands[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (spec.bool.includes(name)) { flags.set(name, true); continue; }
    if (spec.value.includes(name)) {
      const v = eq > 0 ? a.slice(eq + 1) : operands[++i];
      if (v === undefined || v.startsWith('--')) return usageRefusal(output, `${name} needs a value\nusage: ${spec.usage}`);
      flags.set(name, v);
      continue;
    }
    return usageRefusal(output, `unknown option ${name}\nusage: ${spec.usage}`);
  }
  const want = spec.positional;
  // A value after NAME (`env set mc KEY sk-…`, `KEY=value`) is the shape of "a secret as an argument" — refused as such, not as a typo.
  if (key === 'env set' && (pos.length > 2 || pos.some((p, i) => i === 1 && p.includes('=')))) {
    return { ok: false, output, refusal: adminRefusal('secret-in-argv', 'env set takes no value: a secret is never an argument. Use --from-env <VAR> (the variable that holds it).') };
  }
  if (want >= 0 && pos.length !== want) return usageRefusal(output, `usage: ${spec.usage}`);

  const v = (n: string): string | undefined => (typeof flags.get(n) === 'string' ? (flags.get(n) as string) : undefined);
  const b = (n: string): boolean => flags.get(n) === true;
  const body = (b2: Record<string, unknown>): Parsed => ({ ok: true, output, request: { body: b2 } });

  switch (key) {
    case 'list': return body({ op: 'list' });
    case 'add': {
      if (!v('--label') || !v('--config-dir')) return usageRefusal(output, `usage: ${spec.usage}`);
      return body({ op: 'add', label: v('--label'), configDir: v('--config-dir'), ...(v('--inherit-from') ? { inheritFrom: v('--inherit-from') } : {}), ...(b('--scratch-default') ? { scratchDefault: true } : {}) });
    }
    case 'set': {
      if (b('--scratch-default') && b('--no-scratch-default')) return usageRefusal(output, '--scratch-default and --no-scratch-default exclude each other');
      if (b('--inherit-none') && v('--inherit-from') !== undefined) return usageRefusal(output, '--inherit-from and --inherit-none exclude each other');
      return body({
        op: 'set',
        account: pos[0],
        ...(v('--label') !== undefined ? { label: v('--label') } : {}),
        ...(v('--config-dir') !== undefined ? { configDir: v('--config-dir') } : {}),
        ...(b('--scratch-default') ? { scratchDefault: true } : b('--no-scratch-default') ? { scratchDefault: false } : {}),
        ...(v('--inherit-from') !== undefined ? { inheritFrom: v('--inherit-from') } : {}),
        ...(b('--inherit-none') ? { inheritNone: true } : {}),
      });
    }
    case 'remove': return body({ op: 'remove', account: pos[0] });
    case 'env set': {
      if (!v('--from-env')) return usageRefusal(output, `usage: ${spec.usage}`);
      return body({ op: 'envSet', account: pos[0], name: pos[1], fromEnv: v('--from-env') });
    }
    case 'env unset': return body({ op: 'envUnset', account: pos[0], name: pos[1] });
    case 'env show': return body({ op: 'envShow', account: pos[0] });
    case 'env-file': {
      if (b('--clear')) {
        if (pos.length !== 1) return usageRefusal(output, `usage: ${spec.usage}`);
        return body({ op: 'envFile', account: pos[0], clear: true });
      }
      if (pos.length !== 2) return usageRefusal(output, `usage: ${spec.usage}`);
      const p = pos[1] === '~' ? home : pos[1].startsWith('~/') ? path.join(home, pos[1].slice(2)) : path.resolve(cwd, pos[1]);
      return body({ op: 'envFile', account: pos[0], path: p });
    }
    case 'login': return body({ op: 'login', account: pos[0] });
    case 'check': return body({ op: 'check', account: pos[0] });
    case 'repos list': return body({ op: 'reposList' });
    case 'repos set-account': {
      if (b('--default')) {
        if (pos.length !== 1) return usageRefusal(output, `usage: ${spec.usage}`);
        return body({ op: 'reposSetAccount', repo: pos[0], default: true });
      }
      if (pos.length !== 2) return usageRefusal(output, `usage: ${spec.usage}`);
      return body({ op: 'reposSetAccount', repo: pos[0], account: pos[1] });
    }
    default: return usageRefusal(output, `usage: ${spec.usage}`);
  }
}

// ---------- printing ----------

export interface Printed {
  /** Text for stdout (without the trailing newline). */
  stdout: string;
  /** Text for stderr, when a refusal needs a human line. */
  stderr?: string;
  exit: number;
}

type Reply = Record<string, unknown> & { ok?: boolean; reason?: AdminReason; error?: string; exit?: number };

const asArr = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? (v as Array<Record<string, unknown>>) : []);
const cell = (v: unknown): string => (v === undefined || v === null ? '' : String(v));

function columnsTable(rows: Array<Record<string, string>>, columns: string[]): string {
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => (r[c] ?? '').length)));
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(columns), line(columns.map((_, i) => '-'.repeat(widths[i]))), ...rows.map((r) => line(columns.map((c) => r[c] ?? '')))].join('\n');
}

/** The refusal of the CLI itself (nothing was sent). */
export function printRefusal(refusal: Refusal, output: OutputMode): Printed {
  const exit = ADMIN_EXIT[refusal.reason];
  if (output === 'json') return { stdout: JSON.stringify({ ok: false, reason: refusal.reason, error: refusal.error, exit }), exit };
  return { stdout: '', stderr: `orchestra: ${refusal.reason}: ${refusal.error}`, exit };
}

/** The host's reply → what to print and which status to exit with. `--output json` is ONE JSON document on stdout, success or refusal. */
export function printReply(key: string, reply: Reply, output: OutputMode): Printed {
  if (reply.ok !== true) {
    const reason = (reply.reason ?? 'failed') as AdminReason;
    const exit = typeof reply.exit === 'number' ? reply.exit : (ADMIN_EXIT[reason] ?? 1);
    if (output === 'json') return { stdout: JSON.stringify({ ...reply, ok: false, reason, exit }), exit };
    const lines = key === 'check' && reply.check ? [renderCheck(reply.check as Record<string, unknown>)] : [];
    return { stdout: lines.join('\n'), stderr: `orchestra: ${reason}: ${cell(reply.error)}`, exit };
  }
  if (output === 'json') return { stdout: JSON.stringify(reply), exit: 0 };
  return { stdout: renderHuman(key, reply), exit: 0 };
}

function renderCheck(c: Record<string, unknown>): string {
  const lines = [`account ${cell(c.label)} (${cell(c.account)}): ${c.ok ? 'OK' : 'NOT READY'}`];
  lines.push(`  credential: ${cell(c.credential)}${c.via && c.via !== 'none' ? ` (via ${cell(c.via)})` : ''}`);
  lines.push(`  base URL:   ${cell(c.baseUrl)}`);
  const ef = c.envFile as { path: string; ok: boolean } | null;
  if (ef) lines.push(`  env file:   ${ef.path} ${ef.ok ? '(readable)' : '(REFUSED)'}`);
  for (const r of asArr(c.env)) lines.push(`  env ${cell(r.name)}: ${r.resolved ? 'resolves' : 'DOES NOT RESOLVE'}${r.template ? ` (${cell(r.template)} ← ${cell(r.source)})` : ' (literal, hidden)'}`);
  const stripped = Array.isArray(c.stripped) ? (c.stripped as string[]) : [];
  if (stripped.length) lines.push(`  ambient not inherited: ${stripped.join(', ')}`);
  for (const p of asArr(c.problems)) lines.push(`  problem [${cell(p.reason)}]: ${cell(p.message)}`);
  return lines.join('\n');
}

function notesOf(reply: Reply): string {
  const notes = Array.isArray(reply.notes) ? (reply.notes as string[]) : [];
  return notes.map((n) => `  note: ${n}`).join('\n');
}

function renderHuman(key: string, r: Reply): string {
  const withNotes = (head: string): string => [head, notesOf(r)].filter(Boolean).join('\n');
  switch (key) {
    case 'list': {
      const accounts = asArr(r.accounts);
      if (!accounts.length) return 'No accounts configured (all workspaces use the default login).';
      return columnsTable(accounts.map((a) => ({
        id: cell(a.id), label: cell(a.label), configDir: cell(a.configDir), auth: cell(a.auth),
        env: (a.envNames as string[]).join(',') || '-', envFile: cell(a.envFile) || '-', scratch: a.scratchDefault ? 'yes' : '', ws: cell(a.pinnedWorkspaces), repos: cell(a.repos),
      })), ['id', 'label', 'configDir', 'auth', 'env', 'envFile', 'scratch', 'ws', 'repos']);
    }
    case 'add': return withNotes(`Added account ${cell((r.account as Record<string, unknown>).label)} (${cell((r.account as Record<string, unknown>).id)})`);
    case 'set': return withNotes(`Updated account ${cell((r.account as Record<string, unknown>).label)} (${cell((r.account as Record<string, unknown>).id)})`);
    case 'remove': return withNotes(`Removed account ${cell((r.removed as Record<string, unknown>).label)}`);
    case 'env set': case 'env unset': case 'env-file': return withNotes(`${key === 'env-file' ? 'Env file' : 'Env'} of ${cell((r.account as Record<string, unknown>).label)} updated${Array.isArray(r.names) ? ` — defines: ${(r.names as string[]).join(', ') || '(nothing)'}` : ''}`);
    case 'env show': {
      const ef = r.envFile as { path: string; ok: boolean; reason?: string; names?: string[] } | null;
      const head = `account ${cell(r.label)} — env file: ${ef ? `${ef.path} ${ef.ok ? `(defines: ${(ef.names ?? []).join(', ') || 'nothing'})` : `(REFUSED: ${cell(ef.reason)})`}` : 'none'}`;
      const rows = asArr(r.env).map((e) => ({ name: cell(e.name), template: cell(e.template) || '(literal, hidden)', resolves: e.resolved ? 'yes' : 'NO', source: cell(e.source) }));
      return rows.length ? `${head}\n${columnsTable(rows, ['name', 'template', 'resolves', 'source'])}` : `${head}\n(no env entries)`;
    }
    case 'check': return renderCheck(r.check as Record<string, unknown>);
    case 'login': return withNotes(`Login requested for ${cell(r.label)}`);
    case 'repos list': {
      const repos = asArr(r.repos);
      if (!repos.length) return 'No repos registered.';
      return columnsTable(repos.map((x) => ({ name: cell(x.name), account: cell(x.accountLabel) || (x.accountId ? `${cell(x.accountId)} (dangling)` : 'default login'), path: cell(x.path) })), ['name', 'account', 'path']);
    }
    case 'repos set-account': {
      const repo = r.repo as Record<string, unknown>;
      return withNotes(`Repo ${cell(repo.name)} → ${cell(repo.accountLabel) || 'default login'}`);
    }
    default: return JSON.stringify(r);
  }
}

/** The key `printReply` renders by, from the parsed request. */
export function keyOf(body: Record<string, unknown>): string {
  const op = String(body.op);
  return ({ envSet: 'env set', envUnset: 'env unset', envShow: 'env show', envFile: 'env-file', reposList: 'repos list', reposSetAccount: 'repos set-account' } as Record<string, string>)[op] ?? op;
}
