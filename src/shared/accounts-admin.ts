// #762 — the pure rules behind `orchestra accounts …` / `orchestra repos …`: every plan takes plain data and returns either the next
// account list or a NAMED refusal (reason + exit code). No fs, no store, no env read — the host glue (main/accounts-admin.ts) feeds it.
// The secret rules live here: a secret is never an argument, never a store.json field (an account env entry is exactly `${VAR}`),
// and an env file is read only when owner-only.
import {
  expandConfigDir,
  accountAgentEnv,
  sanitizeAccountInherit,
  type Account,
} from './accounts.ts';

// ---------- named refusals ----------

export type AdminReason =
  | 'usage'
  | 'secret-in-argv'
  | 'invalid-name'
  | 'invalid-template'
  | 'env-file-mode'
  | 'env-file-missing'
  | 'env-file-invalid'
  | 'unknown-account'
  | 'ambiguous-account'
  | 'unknown-repo'
  | 'ambiguous-repo'
  | 'in-use'
  | 'duplicate-label'
  | 'duplicate-config-dir'
  | 'unresolved-template'
  | 'no-credential'
  | 'no-ui'
  | 'failed';

/** Exit codes of the accounts/repos verbs. 0 ok · 1 other failure · 2 the command line (usage, a secret in argv, a bad name/template) ·
 *  3 the env file (mode / missing / unreadable lines) · 4 unknown or ambiguous account / repo · 5 a conflict (in use, duplicate) ·
 *  6 `accounts check` found no usable credential or an unresolved template. */
export const ADMIN_EXIT: Record<AdminReason, number> = {
  usage: 2,
  'secret-in-argv': 2,
  'invalid-name': 2,
  'invalid-template': 2,
  'env-file-mode': 3,
  'env-file-missing': 3,
  'env-file-invalid': 3,
  'unknown-account': 4,
  'ambiguous-account': 4,
  'unknown-repo': 4,
  'ambiguous-repo': 4,
  'in-use': 5,
  'duplicate-label': 5,
  'duplicate-config-dir': 5,
  'unresolved-template': 6,
  'no-credential': 6,
  'no-ui': 1,
  failed: 1,
};

export interface Refusal {
  ok: false;
  reason: AdminReason;
  error: string;
}
export const adminRefusal = (reason: AdminReason, error: string): Refusal => ({ ok: false, reason, error });

// ---------- secrets: never an argument ----------

/** Flags that would carry a secret VALUE — refused wherever they appear. */
export const SECRET_FLAGS: readonly string[] = [
  '--value', '--api-key', '--apikey', '--key', '--token', '--auth-token', '--secret', '--password', '--passphrase',
];

const SECRET_SHAPE_RE = /^(sk|pk|rk)[-_]|^(ghp|gho|ghs|ghu|github_pat|xox[abprs])[-_]|^eyJ[A-Za-z0-9_-]{8,}|^AKIA[0-9A-Z]{12,}|^Bearer\s/i;

/** True when `token` looks like a credential rather than a name or a path (`sk-ant-…`, `ghp_…`, a JWT, an AWS key id). */
export function looksLikeSecret(token: string): boolean {
  return SECRET_SHAPE_RE.test(token.trim());
}

/** Scan a whole argv for a secret: a value flag, `--flag=<secret-shaped>`, or a secret-shaped token. A refusal never echoes the offending text. */
export function scanArgvForSecrets(args: readonly string[]): Refusal | null {
  for (const a of args) {
    const bare = a.includes('=') && a.startsWith('--') ? a.slice(0, a.indexOf('=')) : a;
    if (SECRET_FLAGS.includes(bare)) {
      return adminRefusal('secret-in-argv', `${bare} is refused: a secret is never an argument. Put it in a 0600 file (NAME=value) and run 'orchestra account env-file <account> <path>', then map a name with 'orchestra account env set <account> <NAME> --from-env <VAR>'.`);
    }
    const val = a.startsWith('--') && a.includes('=') ? a.slice(a.indexOf('=') + 1) : a;
    if (looksLikeSecret(val)) {
      return adminRefusal('secret-in-argv', "an argument looks like a credential (not echoed): a secret is never an argument. Put it in a 0600 file and use 'orchestra account env-file <account> <path>'.");
    }
  }
  return null;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `CLAUDE_CONFIG_DIR` is owned by the account's `configDir`. */
const RESERVED_ENV = new Set(['CLAUDE_CONFIG_DIR']);

export const isEnvName = (s: string): boolean => ENV_NAME_RE.test(s);

/** The ONLY template an account env entry written by the CLI may take: exactly `${VAR}`. */
export const templateFor = (varName: string): string => '${' + varName + '}';
const ONLY_VAR_TEMPLATE_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
/** The VAR a stored template names, or null when it is anything else (a literal, a path, a mixed string). */
export function templateVar(template: string): string | null {
  return ONLY_VAR_TEMPLATE_RE.exec(template.trim())?.[1] ?? null;
}

// ---------- refs ----------

export type Found<T> = { ok: true; item: T } | Refusal;

/** An account by id, else by label (case-insensitive, must be unique). */
export function resolveAccount(accounts: readonly Account[], ref: string): Found<Account> {
  const r = ref.trim();
  if (!r) return adminRefusal('usage', 'an account id or label is required');
  const byId = accounts.find((a) => a.id === r);
  if (byId) return { ok: true, item: byId };
  const byLabel = accounts.filter((a) => a.label.toLowerCase() === r.toLowerCase());
  if (byLabel.length === 1) return { ok: true, item: byLabel[0] };
  if (byLabel.length > 1) return adminRefusal('ambiguous-account', `"${r}" names ${byLabel.length} accounts — use an id (${byLabel.map((a) => a.id).join(', ')})`);
  return adminRefusal('unknown-account', `no account "${r}" ('orchestra account list' lists them)`);
}

export interface RepoLite { path: string; name: string; defaultBranch?: string; accountId?: string }

/** A repo by absolute path, else by name (must be unique). */
export function resolveRepo<T extends RepoLite>(repos: readonly T[], ref: string): Found<T> {
  const r = ref.trim();
  if (!r) return adminRefusal('usage', 'a repo path or name is required');
  const byPath = repos.find((x) => x.path === r);
  if (byPath) return { ok: true, item: byPath };
  const byName = repos.filter((x) => x.name === r || x.path.split('/').pop() === r);
  if (byName.length === 1) return { ok: true, item: byName[0] };
  if (byName.length > 1) return adminRefusal('ambiguous-repo', `"${r}" names ${byName.length} repos — use the absolute path`);
  return adminRefusal('unknown-repo', `no repo "${r}" ('orchestra repo list' lists them)`);
}

// ---------- plans: account list in → account list out ----------

export interface Plan {
  ok: true;
  accounts: Account[];
  /** The account the command touched (after the change; absent for a removal). */
  account?: Account;
  /** What the change does NOT reach on its own — printed, never silent. */
  notes: string[];
  /** The account no longer exists after the change. */
  removed?: Account;
}
export type PlanOrRefusal = Plan | Refusal;

export interface UsageSnapshot {
  /** Non-archived workspaces pinned to the account. */
  pinnedWorkspaces: number;
  /** Repos whose default account it is. */
  repos: number;
}

const NEW_SESSIONS = 'applies to the NEXT session start of this account (spawn, restart, wake); a live session keeps the env it started with — `orchestra agent restart <id>` for each pinned workspace';

function labelClash(accounts: readonly Account[], label: string, exceptId?: string): Account | undefined {
  return accounts.find((a) => a.id !== exceptId && a.label.trim().toLowerCase() === label.trim().toLowerCase());
}
function dirClash(accounts: readonly Account[], configDir: string, exceptId?: string): Account | undefined {
  return accounts.find((a) => a.id !== exceptId && a.configDir.trim() === configDir.trim());
}

export function planAdd(
  accounts: readonly Account[],
  input: { id: string; label: string; configDir: string; inheritFrom?: string; scratchDefault?: boolean },
): PlanOrRefusal {
  const label = input.label.trim();
  const configDir = input.configDir.trim();
  if (!label) return adminRefusal('usage', '--label is required');
  if (!configDir) return adminRefusal('usage', '--config-dir is required');
  if (looksLikeSecret(label) || looksLikeSecret(configDir)) return adminRefusal('secret-in-argv', 'a label or directory looks like a credential (not echoed)');
  const lc = labelClash(accounts, label);
  if (lc) return adminRefusal('duplicate-label', `account ${lc.id} already has the label "${label}"`);
  const dc = dirClash(accounts, configDir);
  if (dc) return adminRefusal('duplicate-config-dir', `account "${dc.label}" already uses ${configDir} — two accounts on one login dir share one credential`);
  let inherit: Account['inherit'];
  if (input.inheritFrom) {
    const src = resolveAccount(accounts, input.inheritFrom);
    if (!src.ok) return src;
    inherit = sanitizeAccountInherit(src.item.inherit);
  }
  const account: Account = {
    id: input.id,
    label,
    configDir,
    ...(input.scratchDefault ? { scratchDefault: true } : {}),
    ...(inherit ? { inherit } : {}),
  };
  const next = [...accounts.map((a) => (input.scratchDefault ? withoutScratch(a) : a)), account];
  return { ok: true, accounts: next, account, notes: [`log in with 'orchestra account login ${label}'`] };
}

function withoutScratch(a: Account): Account {
  if (!a.scratchDefault) return a;
  const { scratchDefault: _drop, ...rest } = a;
  return rest;
}

export function planSet(
  accounts: readonly Account[],
  ref: string,
  change: { label?: string; configDir?: string; scratchDefault?: boolean; inheritFrom?: string; inheritNone?: boolean },
  usage: UsageSnapshot,
): PlanOrRefusal {
  const found = resolveAccount(accounts, ref);
  if (!found.ok) return found;
  const cur = found.item;
  if (change.label === undefined && change.configDir === undefined && change.scratchDefault === undefined && change.inheritFrom === undefined && !change.inheritNone) {
    return adminRefusal('usage', 'nothing to change: pass --label, --config-dir, --scratch-default / --no-scratch-default, --inherit-from <account> or --inherit-none');
  }
  const notes: string[] = [];
  let next: Account = { ...cur };
  if (change.label !== undefined) {
    const label = change.label.trim();
    if (!label) return adminRefusal('usage', '--label must not be empty');
    const lc = labelClash(accounts, label, cur.id);
    if (lc) return adminRefusal('duplicate-label', `account ${lc.id} already has the label "${label}"`);
    next.label = label;
  }
  if (change.configDir !== undefined) {
    const dir = change.configDir.trim();
    if (!dir) return adminRefusal('usage', '--config-dir must not be empty');
    const dc = dirClash(accounts, dir, cur.id);
    if (dc) return adminRefusal('duplicate-config-dir', `account "${dc.label}" already uses ${dir}`);
    next.configDir = dir;
    if (dir !== cur.configDir.trim() && usage.pinnedWorkspaces > 0) {
      notes.push(`${usage.pinnedWorkspaces} pinned workspace(s) resume from the NEW dir: their transcripts stay in the old one (move them with 'orchestra account migrate')`);
    }
  }
  if (change.inheritNone) {
    delete next.inherit;
  } else if (change.inheritFrom !== undefined) {
    const src = resolveAccount(accounts, change.inheritFrom);
    if (!src.ok) return src;
    const inherit = sanitizeAccountInherit(src.item.inherit);
    if (inherit) next.inherit = inherit;
    else delete next.inherit;
  }
  if (change.scratchDefault !== undefined) {
    if (change.scratchDefault) next.scratchDefault = true;
    else delete next.scratchDefault;
  }
  const list = accounts.map((a) => {
    if (a.id === cur.id) return next;
    return change.scratchDefault === true ? withoutScratch(a) : a;
  });
  if (usage.pinnedWorkspaces > 0 && (change.configDir !== undefined || change.inheritFrom !== undefined || change.inheritNone)) notes.push(NEW_SESSIONS);
  return { ok: true, accounts: list, account: next, notes };
}

export function planRemove(accounts: readonly Account[], ref: string, usage: UsageSnapshot): PlanOrRefusal {
  const found = resolveAccount(accounts, ref);
  if (!found.ok) return found;
  const a = found.item;
  if (usage.pinnedWorkspaces > 0) {
    return adminRefusal('in-use', `account "${a.label}" is still the login of ${usage.pinnedWorkspaces} workspace(s) — move them first ('orchestra account migrate <id> <account>')`);
  }
  if (usage.repos > 0) {
    return adminRefusal('in-use', `account "${a.label}" is the default account of ${usage.repos} repo(s) — change them first ('orchestra repo set-account <repo> <account>' or '--default')`);
  }
  return { ok: true, accounts: accounts.filter((x) => x.id !== a.id), removed: a, notes: ['its stored API key and base URL, if any, are dropped from the keystore'] };
}

/** `accounts env set <account> <NAME> --from-env <VAR>`: writes the template `${VAR}` and nothing else. */
export function planEnvSet(accounts: readonly Account[], ref: string, name: string, fromEnv: string, usage: UsageSnapshot): PlanOrRefusal {
  const found = resolveAccount(accounts, ref);
  if (!found.ok) return found;
  if (looksLikeSecret(name) || looksLikeSecret(fromEnv)) return adminRefusal('secret-in-argv', 'a name looks like a credential (not echoed): a secret is never an argument — name the VARIABLE that holds it with --from-env <VAR>');
  if (!isEnvName(name) || RESERVED_ENV.has(name)) return adminRefusal('invalid-name', `"${name}" is not a settable env name (letters, digits, _; not CLAUDE_CONFIG_DIR)`);
  if (!isEnvName(fromEnv)) return adminRefusal('invalid-name', `--from-env takes a variable NAME (letters, digits, _), not a value`);
  const cur = found.item;
  const next: Account = { ...cur, env: { ...(cur.env ?? {}), [name]: templateFor(fromEnv) } };
  const notes = [`${name} = ${templateFor(fromEnv)}; the value is read from the process env or the account's env file when a session starts`];
  if (usage.pinnedWorkspaces > 0) notes.push(NEW_SESSIONS);
  return { ok: true, accounts: accounts.map((a) => (a.id === cur.id ? next : a)), account: next, notes };
}

export function planEnvUnset(accounts: readonly Account[], ref: string, name: string, usage: UsageSnapshot): PlanOrRefusal {
  const found = resolveAccount(accounts, ref);
  if (!found.ok) return found;
  const cur = found.item;
  if (!cur.env || !(name in cur.env)) return adminRefusal('invalid-name', `account "${cur.label}" has no env entry ${name}`);
  const { [name]: _gone, ...rest } = cur.env;
  const next: Account = { ...cur };
  if (Object.keys(rest).length) next.env = rest;
  else delete next.env;
  const notes = usage.pinnedWorkspaces > 0 ? [NEW_SESSIONS] : [];
  return { ok: true, accounts: accounts.map((a) => (a.id === cur.id ? next : a)), account: next, notes };
}

/** `accounts env-file <account> <path>` (or `--clear`): the path is config, the file's content never is. `path` is already absolute (the CLI resolved it). */
export function planEnvFile(accounts: readonly Account[], ref: string, filePath: string | null, usage: UsageSnapshot): PlanOrRefusal {
  const found = resolveAccount(accounts, ref);
  if (!found.ok) return found;
  const cur = found.item;
  const next: Account = { ...cur };
  if (filePath === null) delete next.envFile;
  else {
    const p = filePath.trim();
    if (!p || !(p.startsWith('/') || p === '~' || p.startsWith('~/'))) return adminRefusal('usage', 'the env file path must be absolute');
    next.envFile = p;
  }
  const notes = usage.pinnedWorkspaces > 0 ? [NEW_SESSIONS] : [];
  return { ok: true, accounts: accounts.map((a) => (a.id === cur.id ? next : a)), account: next, notes };
}

export function planRepoAccount(
  accounts: readonly Account[],
  repos: readonly RepoLite[],
  repoRef: string,
  accountRef: string | null,
): { ok: true; repo: RepoLite; accountId: string | null; account?: Account; notes: string[] } | Refusal {
  const repo = resolveRepo(repos, repoRef);
  if (!repo.ok) return repo;
  if (accountRef === null) return { ok: true, repo: repo.item, accountId: null, notes: ['new workspaces of this repo use the default login; existing workspaces keep their pinned account'] };
  const acc = resolveAccount(accounts, accountRef);
  if (!acc.ok) return acc;
  return { ok: true, repo: repo.item, accountId: acc.item.id, account: acc.item, notes: ['only NEW workspaces of this repo take it; existing ones keep their pinned account (\'orchestra account migrate\' moves one)'] };
}

// ---------- env file ----------

export interface EnvFileParse {
  vars: Record<string, string>;
  /** 1-based line numbers of lines that are neither blank, a comment nor `NAME=value` — never the text of the line. */
  badLines: number[];
}

/** `NAME=value` lines (optional `export `, optional '…' / "…" quotes; blank lines and `#` comments skipped). */
export function parseEnvFile(text: string): EnvFileParse {
  const vars: Record<string, string> = {};
  const badLines: number[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) { badLines.push(i + 1); return; }
    let v = m[2].trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    vars[m[1]] = v;
  });
  return { vars, badLines };
}

/** Why an env file must not be read, or null when it may: a regular file, owned by the caller, no group/other permission bit at all. */
export function envFileModeProblem(st: { isFile: boolean; mode: number; uid: number }, myUid: number | undefined): string | null {
  if (!st.isFile) return 'not a regular file';
  if (myUid !== undefined && st.uid !== myUid) return `owned by uid ${st.uid}, not by you`;
  if ((st.mode & 0o077) !== 0) return `mode ${(st.mode & 0o777).toString(8).padStart(3, '0')} lets group/others in — chmod 600`;
  return null;
}

// ---------- check / show ----------

export interface EnvRow {
  name: string;
  /** `${VAR}` shown as is; anything else (a literal typed in the UI) is withheld. */
  template: string | null;
  kind: 'template' | 'literal';
  /** Variables the template reads that resolve to nothing. Names only. */
  missing: string[];
  resolved: boolean;
  source: 'env-file' | 'process-env' | 'literal' | 'unset';
}

const REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

export function envRows(
  account: Pick<Account, 'env'>,
  home: string,
  fileVars: Record<string, string> | null,
  ambient: Record<string, string | undefined>,
): EnvRow[] {
  return Object.entries(account.env ?? {}).map(([name, tmpl]) => {
    const refs = [...tmpl.matchAll(REF_RE)].map((m) => m[1] ?? m[2]);
    const onlyVar = templateVar(tmpl);
    const missing = refs.filter((v) => !((fileVars?.[v] ?? ambient[v]) ?? '').length);
    const value = expandConfigDir(tmpl, home, { ...ambient, ...(fileVars ?? {}) });
    const source: EnvRow['source'] = !refs.length
      ? 'literal'
      : missing.length
        ? 'unset'
        : refs.every((v) => (fileVars?.[v] ?? '') !== '') ? 'env-file' : 'process-env';
    return {
      name,
      template: onlyVar ? tmpl.trim() : null,
      kind: onlyVar ? 'template' : 'literal',
      missing,
      resolved: value !== '',
      source,
    };
  });
}

export interface CheckInput {
  account: Account;
  home: string;
  ambient: Record<string, string | undefined>;
  /** Variables read from the account's env file; null = no env file configured. */
  fileVars: Record<string, string> | null;
  /** The env file is configured but must not be read (mode / missing / unreadable lines). */
  envFileProblem?: { reason: 'env-file-mode' | 'env-file-missing' | 'env-file-invalid'; message: string };
  hasStoredKey: boolean;
  hasStoredBaseUrl: boolean;
  /** The config dir holds an OAuth login (`.credentials.json` with a token). */
  loginPresent: boolean;
}

export interface CheckProblem { reason: AdminReason; message: string }
export interface CheckResult {
  ok: boolean;
  account: string;
  label: string;
  /** What a NEW session of this account would authenticate with. */
  credential: 'api-key' | 'oauth' | 'none';
  /** Where the credential comes from. */
  via: 'env-template' | 'keystore' | 'login-dir' | 'none';
  baseUrl: 'custom' | 'default';
  env: EnvRow[];
  /** Ambient auth variables the session starts WITHOUT (the account does not re-supply them). */
  stripped: string[];
  envFile: { path: string; ok: boolean } | null;
  problems: CheckProblem[];
}

/** Which credential a NEW session of `account` would use — the same `accountAgentEnv` the launch runs, so the answer cannot drift from it.
 *  No model call, no secret read: a stored key is represented by a placeholder, a value is never in the result. */
export function checkAccount(i: CheckInput): CheckResult {
  const problems: CheckProblem[] = [];
  const failClosed = !!i.envFileProblem;
  if (i.envFileProblem) problems.push({ reason: i.envFileProblem.reason, message: i.envFileProblem.message });
  // Fail closed like the launch: an env file that cannot be read contributes NO env entry (and never falls back to the ambient env).
  const acct: Pick<Account, 'env' | 'auth'> = failClosed ? { ...i.account, env: undefined } : i.account;
  const source = { ...i.ambient, ...(i.fileVars ?? {}) };
  const rows = envRows(i.account, i.home, failClosed ? null : i.fileVars, i.ambient);
  for (const r of rows) {
    if (r.missing.length) problems.push({ reason: 'unresolved-template', message: `${r.name}: ${r.missing.join(', ')} resolves to nothing (not in the env file${failClosed ? ' — unreadable' : ''}, not in the app's environment)` });
  }
  const { set, strip } = accountAgentEnv(acct, i.home, failClosed ? {} : source, i.hasStoredKey ? 'stored' : undefined, i.hasStoredBaseUrl ? 'stored' : undefined);
  const keyed = !!(set.ANTHROPIC_API_KEY || set.ANTHROPIC_AUTH_TOKEN);
  let credential: CheckResult['credential'] = 'none';
  let via: CheckResult['via'] = 'none';
  if (keyed) {
    credential = 'api-key';
    via = i.account.auth?.mode === 'apiKey' && i.hasStoredKey && !(i.account.env?.ANTHROPIC_API_KEY || i.account.env?.ANTHROPIC_AUTH_TOKEN) ? 'keystore' : 'env-template';
  } else if (i.loginPresent) {
    credential = 'oauth';
    via = 'login-dir';
  }
  if (i.account.auth?.mode === 'apiKey' && !i.hasStoredKey && !keyed) problems.push({ reason: 'no-credential', message: 'the account is in apiKey mode but no key is stored' });
  if (credential === 'none') problems.push({ reason: 'no-credential', message: "no API key resolves and no login is present in the config dir ('orchestra account login <account>')" });
  const ok = problems.length === 0;
  return {
    ok,
    account: i.account.id,
    label: i.account.label,
    credential,
    via,
    baseUrl: set.ANTHROPIC_BASE_URL ? 'custom' : 'default',
    env: rows,
    stripped: strip,
    envFile: i.account.envFile ? { path: i.account.envFile, ok: !i.envFileProblem } : null,
    problems,
  };
}

/** The refusal an unsuccessful check exits with: the first problem's reason (unresolved template before no-credential before env file). */
export function checkRefusal(r: CheckResult): Refusal | null {
  if (r.ok) return null;
  const order: AdminReason[] = ['env-file-mode', 'env-file-missing', 'env-file-invalid', 'unresolved-template', 'no-credential'];
  const p = [...r.problems].sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason))[0];
  return adminRefusal(p.reason, r.problems.map((x) => x.message).join('; '));
}
