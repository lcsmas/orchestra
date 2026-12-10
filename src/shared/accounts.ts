// Pure, dependency-free logic for the per-account usage feature. Accounts are
// identified by a Claude Code CONFIG DIRECTORY (`CLAUDE_CONFIG_DIR`): each
// account is a separate config dir with its own `.credentials.json`, so Claude
// Code logs in as that account when spawned with `CLAUDE_CONFIG_DIR=<dir>`, and
// the OAuth token in that dir auto-refreshes (Claude Code manages it) — no
// long-lived token to inject or expire. Orchestra never reads or moves the
// token except transiently to query the usage endpoint.
//
// Kept free of electron and of any `store`/`fs` import so it can be unit-tested
// in isolation (see accounts.test.ts) and imported cheaply by both processes.

/** One configured Claude account: a label plus the Claude Code config
 *  directory it logs in through. `configDir` is a path template — it may
 *  contain a leading `~` (home) and/or `${VAR}` references, expanded against the
 *  home dir + environment at use time, so the stored value stays portable and
 *  holds no secret (the secret lives in `<configDir>/.credentials.json`, which
 *  Orchestra never copies into store.json). */
export interface Account {
  id: string;
  label: string;
  /** Path to this account's Claude config dir (the `CLAUDE_CONFIG_DIR` value).
   *  May use `~` and `${VAR}`. */
  configDir: string;
  /** When true, NEW scratch/orchestrator sessions pin this account at creation
   *  (they have no repo to take an account from, so without this they always
   *  fall back to the default `~/.claude` login). At most one account carries
   *  the flag — `setAccounts` keeps only the first. Existing sessions keep
   *  their pin (same lifetime rule as a repo's `accountId`). */
  scratchDefault?: boolean;
  /** Which pieces of the GLOBAL `~/.claude` config this account's dir inherits.
   *  A login dir holds only `.credentials.json` by default, so an agent running
   *  as this account would otherwise lose the user's settings/skills/MCP. The
   *  selected items are materialized into the login dir on agent spawn (symlinks
   *  for files/skills, a selective merge for MCP servers — see
   *  src/main/account-inherit.ts). Absent → nothing inherited. */
  inherit?: AccountInherit;
  /** Extra env vars injected into every agent this account spawns, right after
   *  `CLAUDE_CONFIG_DIR`. Values are templates like `configDir` (`~`, `${VAR}`,
   *  expanded at spawn time against Orchestra's env, which carries the user's
   *  login-shell exports), so store.json holds `${ANTHROPIC_API_KEY}`, never
   *  the secret; an entry expanding to '' is skipped. Typical use: one account
   *  on an API key + proxy (`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`) while
   *  the others stay on their OAuth login — see {@link accountAgentEnv}. */
  env?: Record<string, string>;
  /** #762: absolute path (`~` ok) of an owner-only `NAME=value` file the HOST reads when it starts an agent of this account; its variables feed the
   *  `${VAR}` templates of {@link env} (never injected as such). The PATH is config, the content never reaches store.json. */
  envFile?: string;
  /** How this account authenticates. Absent → `oauth` (the login in
   *  `configDir`), which is what every pre-existing account is. `apiKey` means
   *  the agent runs on a stored Anthropic key instead; neither the key NOR its
   *  optional base URL is here (both live in secrets.json, keyed by account id)
   *  — only the mode. See {@link accountAgentEnv}. */
  auth?: AccountAuth;
  /** #700: `false` = the host does NOT set {@link ARTIFACT_ENV} for this account's agents (no Artifact tool in SDK mode). Absent = ON;
   *  only a literal `false` is stored. */
  artifact?: false;
}

/** Auth mode for an account. `oauth`: the `.credentials.json` login in
 *  `configDir` (Claude Code mints and refreshes it; Orchestra only reads it for
 *  usage). `apiKey`: an Anthropic API key from the keystore — as is its optional
 *  `ANTHROPIC_BASE_URL`, since a private proxy hostname names reachable
 *  infrastructure and belongs beside the key, not in store.json. */
export interface AccountAuth {
  mode: 'oauth' | 'apiKey';
}

/** Per-account selection of what to inherit from the global `~/.claude`.
 *  All fields optional; an omitted/false field inherits nothing for that item.
 *  `skills` / `mcpServers` are names (skill dir names under `~/.claude/skills`,
 *  mcpServer keys in `~/.claude.json`). The list is intentionally narrow — add
 *  fields here as more of `~/.claude` becomes inheritable. */
export interface AccountInherit {
  /** Symlink `~/.claude/settings.json` (model, hooks, statusline, editor mode). */
  settings?: boolean;
  /** Symlink `~/.claude/statusline-command.sh`. */
  statusline?: boolean;
  /** Skill dir names to symlink from `~/.claude/skills/<name>`. */
  skills?: string[];
  /** mcpServer keys to merge from `~/.claude.json` into the login dir's. */
  mcpServers?: string[];
}

/** Normalize an untrusted `inherit` value (e.g. from store.json or IPC) into a
 *  clean {@link AccountInherit}, or `undefined` when nothing is selected. Drops
 *  non-string / empty / duplicate names and coerces the booleans. Pure — no fs,
 *  so both processes can call it. */
export function sanitizeAccountInherit(v: unknown): AccountInherit | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const src = v as Record<string, unknown>;
  const names = (x: unknown): string[] => {
    if (!Array.isArray(x)) return [];
    const out: string[] = [];
    for (const item of x) {
      if (typeof item !== 'string') continue;
      const name = item.trim();
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  };
  const out: AccountInherit = {};
  if (src.settings === true) out.settings = true;
  if (src.statusline === true) out.statusline = true;
  const skills = names(src.skills);
  if (skills.length) out.skills = skills;
  const mcpServers = names(src.mcpServers);
  if (mcpServers.length) out.mcpServers = mcpServers;
  return Object.keys(out).length ? out : undefined;
}

/** True when `inherit` selects nothing — absent, `{}`, all-false / empty lists. Single-sourced on
 *  {@link sanitizeAccountInherit} so "empty" means what the store persists (#235 residual/C10). */
export function isEmptyAccountInherit(v: unknown): boolean {
  return sanitizeAccountInherit(v) === undefined;
}

/** #235 residual/C10: ids of accounts whose selection the user just took from NON-empty (`before`) to
 *  EMPTY (`after`) on an UNCHANGED config dir (`sameConfigDir`; default: the trimmed strings are equal and
 *  non-empty — main passes a resolved-path comparison). The Accounts UI setter is the only writer that can
 *  take a selection to empty (`seedAccountInheritDefaults` also writes `inherit`, but only absent →
 *  non-empty), so this transition is the one "de-select everything" that may prune a login dir to nothing;
 *  an account that was already empty, a new one, or one whose `configDir` changed in the same save (the
 *  cleared boxes belonged to the OLD dir) is not a de-selection of the dir it now names. Pure. */
export function deselectedAccountIds(
  before: readonly Account[],
  after: readonly Account[],
  sameConfigDir: (a: string, b: string) => boolean = (a, b) => a.trim() !== '' && a.trim() === b.trim(),
): Set<string> {
  const was = new Map(before.map((a) => [a.id, a]));
  const out = new Set<string>();
  for (const a of after) {
    const b = was.get(a.id);
    if (b && !isEmptyAccountInherit(b.inherit) && isEmptyAccountInherit(a.inherit) && sameConfigDir(b.configDir, a.configDir)) out.add(a.id);
  }
  return out;
}

/** A rolling usage window (5-hour session or 7-day weekly). Mirrors the
 *  `five_hour` / `seven_day` objects from `/api/oauth/usage`. */
export interface UsageWindowDetail {
  /** Percent of the window's quota consumed, 0–100. */
  utilization: number;
  /** ISO-8601 timestamp at which this window resets, or '' if unknown/null. */
  resetsAt: string;
}

/** Parsed, renderer-safe usage for one account at one instant. */
export interface UsageData {
  fiveHour: UsageWindowDetail;
  sevenDay: UsageWindowDetail;
  /** Extra-usage (pay-as-you-go) utilization 0–100 if the account has it
   *  enabled and the endpoint reported a number; otherwise null. */
  extraUtilization: number | null;
  /** The Fable-scoped weekly window (Claude Fable 5 has its own 7-day cap on
   *  top of the general one), or null when the plan has none. Comes from the
   *  endpoint's `limits[]` array, not a top-level window. Display-only: it
   *  deliberately does NOT feed {@link usageLimitedUntil} — a maxed Fable
   *  window only blocks Fable requests, every other model keeps answering. */
  fable: UsageWindowDetail | null;
}

/** Why an account has no usable usage right now — surfaced on the badge instead
 *  of crashing.
 *  `no-dir`        = the account's config dir doesn't exist / isn't readable;
 *  `not-logged-in` = the dir has no `.credentials.json` with an OAuth token
 *                    (run the account's Login flow);
 *  `no-scope`      = the token lacks the `user:profile` OAuth scope (HTTP 403);
 *  `rate-limited`  = HTTP 429;
 *  `error`         = network/other failure. */
export type UsageErrorKind = 'no-dir' | 'not-logged-in' | 'no-scope' | 'rate-limited' | 'error';

/** The IPC-facing status for one account. Carries `fetchedAt` (epoch ms) for
 *  staleness display. */
export interface AccountUsageStatus {
  accountId: string;
  ok: boolean;
  data: UsageData | null;
  errorKind: UsageErrorKind | null;
  /** Short human reason when `!ok` (never contains a token). */
  errorMessage: string | null;
  fetchedAt: number;
  /** True when the account's token has expired. The token must be refreshed
   *  (re-login), but `data` may still carry the last good usage so the UI can
   *  show cached consumption alongside a "not logged in" marker. `fetchedAt`
   *  then refers to when that cached data was fetched, not when expiry was
   *  detected. */
  expired?: boolean;
  /** #766: the account's base URL is a GATEWAY (not api.anthropic.com). The unified headers it forwards are ONE upstream subscription's, not this account's quota, so `data` is null (no bars) and this names the route it reported. */
  gateway?: GatewayInfo;
  /** #766 part 2: the Dario pool read from `GET /accounts` (gateway accounts only; absent when the gateway is not a Dario or the read failed). Display-only — never a gate. */
  pool?: PoolUsage;
  /** #766: the probe got an HTTP 2xx — the account demonstrably serves, whatever the unified headers say; {@link gatingWindows} never gates on it. */
  served?: boolean;
  /** #766: a gateway probe REFUSED with a 429 — the one real refusal that gates a gateway account (`resetsAtMs` null = unknown). */
  refusal?: { resetsAtMs: number | null };
}

/** #766 part 2: the POOL behind a Dario gateway (`GET /accounts`) — never one seat as the account's quota. */
export interface PoolUsage {
  seats: number;
  /** Seats that can serve the next request. */
  serviceable: number;
  /** Seats parked at their limit (`status: rejected`). */
  overLimit: number;
  /** The least-used serviceable seat, or null when none can serve. `fiveHour` null = the seat has no 5h window. */
  best: { alias: string; fiveHour: UsageWindowDetail | null; sevenDay: UsageWindowDetail } | null;
  /** The pool is served through a PAID fallback (billed per token) — no seat serves, or the last call was routed `paid`. */
  paid: boolean;
  /** Every seat, coolest 7-day window first. A seat never routed to reads 0 (its window has not opened). */
  seatList?: PoolSeat[];
  /** Per-person spend: the ledger's last {@link usersDays} days (`GET /analytics/ledger`), else the gateway's in-memory request window (`GET /analytics` perClient); null = neither route gave one. */
  users?: PoolUser[] | null;
  /** Days `users` covers (ledger read); absent = the in-memory window of the last N requests. */
  usersDays?: number;
}

export interface PoolSeat {
  alias: string;
  /** 7-day window, percent 0–100. */
  sevenDay: number;
  /** Parked at its limit (`status: rejected`). */
  atLimit: boolean;
}

export interface PoolUser {
  /** The client's identity as the gateway names it (Tailscale login), else its address. */
  user: string;
  requests: number;
  /** API-equivalent USD of those requests. */
  cost: number;
  /** Per model, most expensive first (ledger read only). */
  models?: Array<{ model: string; requests: number; cost: number }>;
}

/** The routing a gateway reported on a probe (`x-dario-account` / `x-dario-routing`); null = header absent. */
export interface GatewayInfo {
  account: string | null;
  routing: string | null;
}

// ---- per-account env ----------------------------------------------------------

/** Ambient auth vars Claude Code honours OVER the login in `CLAUDE_CONFIG_DIR`
 *  (measured 2026-09-09 with a capture proxy: OAuth login present AND
 *  `ANTHROPIC_API_KEY` set → `claude` sends `x-api-key`, not the Bearer token).
 *  Orchestra inherits the login shell's exports, so a pinned account would
 *  otherwise be silently hijacked by whatever the user's rc exports. Removed
 *  from a pinned account's agent env unless its own `env` re-supplies them. */
export const ACCOUNT_AUTH_ENV_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
] as const;

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Normalize an untrusted `env` value (store.json / IPC) into clean
 *  `{KEY: template}` pairs, or `undefined` when nothing survives. Drops
 *  non-identifier keys, non-string or blank values, and `CLAUDE_CONFIG_DIR`
 *  (owned by `configDir`). Pure — no fs, usable from both processes. */
export function sanitizeAccountEnv(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const key = k.trim();
    if (!ENV_KEY_RE.test(key) || key === 'CLAUDE_CONFIG_DIR') continue;
    if (typeof val !== 'string') continue;
    const value = val.trim();
    if (!value) continue;
    out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** #762: normalize an untrusted `envFile` (store.json / IPC / CLI): a trimmed non-empty string, else undefined. */
export function sanitizeAccountEnvFile(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const p = v.trim();
  return p || undefined;
}

/** Normalize an untrusted `auth` value (store.json / IPC). Returns undefined
 *  for anything that isn't an explicit `apiKey` mode, so the stored shape stays
 *  minimal and an absent/garbage value reads as plain OAuth. */
export function sanitizeAccountAuth(v: unknown): AccountAuth | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const src = v as Record<string, unknown>;
  if (src.mode !== 'apiKey') return undefined;
  // A legacy `baseUrl` (v0.5.265 stored it here) is deliberately DROPPED: the
  // migration lifts it into the keystore, and keeping a copy here would leave
  // the private hostname in plain config. See legacyStoreBaseUrl.
  return { mode: 'apiKey' };
}

/** #700: Claude Code turns the Artifact tool off in SDK mode unless this env is set (the `enableArtifact` setting alone does not). */
export const ARTIFACT_ENV = 'CLAUDE_CODE_ARTIFACT';

/** Normalize an untrusted `artifact` value (store.json / IPC): only a literal `false` survives, so absent / garbage reads as ON. */
export function sanitizeAccountArtifact(v: unknown): false | undefined {
  return v === false ? false : undefined;
}

/** #700: the Accounts dialog checkbox for a stored account: checked unless `artifact === false`. */
export const artifactChecked = (a: Pick<Account, 'artifact'>): boolean => a.artifact !== false;
/** #700: the stored field for a checkbox state: `{ artifact: false }` when unchecked, nothing when checked. */
export const artifactFromChecked = (checked: boolean): { artifact?: false } => (checked ? {} : { artifact: false });

/** #700: set {@link ARTIFACT_ENV}=1 on `env` (a session's launch env) unless the account turned it off or `env` already carries a
 *  value (ambient or the account's own `env` — an explicit 0 wins). Call AFTER the account env is applied. Pure on `env` only. */
export function applyArtifactEnv(env: Record<string, string | undefined>, account: Pick<Account, 'artifact'> | undefined): void {
  if (account?.artifact === false) return;
  if ((env[ARTIFACT_ENV] ?? '').trim() !== '') return;
  env[ARTIFACT_ENV] = '1';
}

/** Read a legacy `auth.baseUrl` off a raw stored account, for the one-shot
 *  migration into the keystore. Returns '' when there is none. */
export function legacyStoreBaseUrl(v: unknown): string {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return '';
  const auth = (v as Record<string, unknown>).auth;
  if (!auth || typeof auth !== 'object') return '';
  const raw = (auth as Record<string, unknown>).baseUrl;
  return typeof raw === 'string' ? raw.trim() : '';
}

/** True when the account authenticates with a stored API key rather than the
 *  OAuth login in its config dir. */
export function isApiKeyAccount(account: Pick<Account, 'auth'> | undefined): boolean {
  return account?.auth?.mode === 'apiKey';
}

/** Expand an account's `env` templates (same rules as {@link expandConfigDir})
 *  into the literal pairs to inject. Entries expanding to '' are dropped, so an
 *  unset `${VAR}` injects nothing rather than an empty string. */
export function expandAccountEnv(
  env: Record<string, string> | undefined,
  home: string,
  source: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, tmpl] of Object.entries(sanitizeAccountEnv(env) ?? {})) {
    const value = expandConfigDir(tmpl, home, source);
    if (value) out[k] = value;
  }
  return out;
}

/** The agent env a pinned account dictates: `set` is injected (after
 *  `CLAUDE_CONFIG_DIR`), `strip` is deleted from the inherited process env
 *  FIRST — the {@link ACCOUNT_AUTH_ENV_VARS} this account's `env` does not
 *  re-supply. No account → nothing set, nothing stripped (the default login
 *  keeps the ambient env exactly as before). */
export function accountAgentEnv(
  account: Pick<Account, 'env' | 'auth'> | undefined,
  home: string,
  source: Record<string, string | undefined>,
  apiKey?: string,
  baseUrl?: string,
): { set: Record<string, string>; strip: string[] } {
  if (!account) return { set: {}, strip: [] };
  const set = expandAccountEnv(account.env, home, source);
  // apiKey mode: the stored key and proxy URL (both from the keystore) win over
  // `env`, which stays an escape hatch for anything else. A mode with no key on
  // hand sets nothing — the agent then hits a clear "not logged in" instead of
  // silently falling through to the ambient key, which is what `strip` prevents.
  if (isApiKeyAccount(account) && apiKey) {
    // The base URL rides on the KEY: without one the agent is unauthenticated,
    // and pointing it at a private proxy would leak that hostname to a process
    // that cannot use it. No key → set nothing, and `strip` clears both.
    set.ANTHROPIC_API_KEY = apiKey;
    if (baseUrl?.trim()) set.ANTHROPIC_BASE_URL = baseUrl.trim();
  }
  const strip = ACCOUNT_AUTH_ENV_VARS.filter((k) => !(k in set));
  return { set, strip };
}

/** `KEY=value` lines → env map (settings textarea). Blank lines and `#`
 *  comments are ignored; the first `=` splits; a line without `=` is dropped.
 *  Output still goes through {@link sanitizeAccountEnv} on save. */
export function parseEnvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

/** Inverse of {@link parseEnvLines}: one `KEY=value` per line, '' when empty. */
export function formatEnvLines(env: Record<string, string> | undefined): string {
  return Object.entries(env ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

// ---- config-dir expansion ----------------------------------------------------

/** Expand a config-dir path template: a leading `~` (or `~/`) becomes `home`,
 *  and `${VAR}` / `$VAR` references resolve from `source`. Returns '' for an
 *  empty template or one whose references all resolve to nothing AND yields an
 *  empty string, so callers treat the account as having no usable dir rather
 *  than pointing Claude at the filesystem root. Trailing whitespace is trimmed.
 *  No secret is involved — this is just a path. */
export function expandConfigDir(
  template: string | undefined,
  home: string,
  source: Record<string, string | undefined>,
): string {
  if (!template) return '';
  let out = template.trim();
  if (!out) return '';
  // Leading ~ → home (only as a path segment: `~` or `~/...`, not `~foo`).
  if (out === '~') out = home;
  else if (out.startsWith('~/')) out = home + out.slice(1);
  out = out.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (_m, braced, bare) => source[braced ?? bare] ?? '',
  );
  return out;
}

// ---- credentials parsing -----------------------------------------------------

/** The OAuth credentials we read out of an account's `.credentials.json`. */
export interface OAuthCreds {
  accessToken: string;
  expiresAt?: number;
}

/** Parse the JSON text of a Claude Code `.credentials.json` into the OAuth
 *  access token, or null when the file isn't OAuth-shaped (e.g. an API-key
 *  login, or a malformed/empty file). Mirrors what src/main/usage.ts reads. */
export function parseCredentials(raw: string | null | undefined): OAuthCreds | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      claudeAiOauth?: { accessToken?: string; expiresAt?: number };
    };
    const oauth = parsed.claudeAiOauth;
    if (!oauth?.accessToken) return null;
    return { accessToken: oauth.accessToken, expiresAt: oauth.expiresAt };
  } catch {
    return null;
  }
}

/** True when a token with this `expiresAt` (epoch ms, optional) is clearly
 *  expired as of `now` — used to skip a guaranteed-401 round-trip. A 60s grace
 *  matches usage.ts: the server is the real authority, we only skip the
 *  obviously-dead. */
export function isExpired(expiresAt: number | undefined, now: number): boolean {
  return typeof expiresAt === 'number' && expiresAt < now - 60_000;
}

// ---- usage-response parsing --------------------------------------------------

interface RawWindow {
  utilization?: number | null;
  resets_at?: string | null;
}
interface RawExtra {
  is_enabled?: boolean | null;
  utilization?: number | null;
}
/** One entry of the endpoint's `limits[]` array. Model-scoped windows (the
 *  Fable weekly cap) only appear here — there is no top-level
 *  `seven_day_fable`; the scope's `display_name` says which model. */
interface RawLimit {
  kind?: string | null;
  percent?: number | null;
  resets_at?: string | null;
  scope?: { model?: { display_name?: string | null } | null } | null;
}
/** The subset of `/api/oauth/usage` we read. Unknown keys are tolerated. */
export interface RawUsageResponse {
  five_hour?: RawWindow | null;
  seven_day?: RawWindow | null;
  extra_usage?: RawExtra | null;
  limits?: RawLimit[] | null;
}

function num(v: number | null | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function parseWindow(w: RawWindow | null | undefined): UsageWindowDetail {
  return { utilization: num(w?.utilization), resetsAt: w?.resets_at ?? '' };
}

// The Fable weekly cap is a `weekly_scoped` entry in `limits[]` whose scope
// names the model; match on the display name (case-insensitively — it's a
// human label, not an id) so an unrelated scoped limit is never misread as
// Fable usage. Absent/null percent reads as 0, mirroring parseWindow.
function parseFableWindow(limits: RawLimit[] | null | undefined): UsageWindowDetail | null {
  if (!Array.isArray(limits)) return null;
  const entry = limits.find(
    (l) =>
      l?.kind === 'weekly_scoped' &&
      l.scope?.model?.display_name?.toLowerCase() === 'fable',
  );
  if (!entry) return null;
  return { utilization: num(entry.percent), resetsAt: entry.resets_at ?? '' };
}

/** Parse a raw `/api/oauth/usage` body into renderer-safe {@link UsageData}.
 *  Tolerates null windows (a window simply reads 0% with no reset). Returns
 *  null only when the body has neither window at all — i.e. it isn't a usage
 *  payload (e.g. an error object slipped through). */
export function parseUsageResponse(raw: RawUsageResponse | null | undefined): UsageData | null {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.five_hour == null && raw.seven_day == null) return null;
  // `extra_usage` reports a pay-as-you-go pool. `extraUtilization` is null ONLY
  // when the pool is disabled/absent; an *enabled* pool always yields a number,
  // even freshly enabled with no spend yet — the endpoint then omits/nulls
  // `utilization`, which means "0% used", NOT "not enabled". Collapsing that
  // case to null would leave a maxed 5h/7d account looking limited even though
  // extra usage is absorbing the overflow (the queue banner would never clear).
  const extra = raw.extra_usage;
  const extraUtilization = extra && extra.is_enabled
    ? typeof extra.utilization === 'number' && Number.isFinite(extra.utilization)
      ? extra.utilization
      : 0
    : null;
  return {
    fiveHour: parseWindow(raw.five_hour),
    sevenDay: parseWindow(raw.seven_day),
    extraUtilization,
    fable: parseFableWindow(raw.limits),
  };
}

/** Classify a non-OK HTTP status from the usage endpoint into a typed error.
 *  403 → `no-scope` (the only 403 this endpoint returns is the scope error);
 *  429 → `rate-limited`; everything else → `error`. */
export function classifyHttpError(status: number, _body?: string): { kind: UsageErrorKind; message: string } {
  if (status === 403) return { kind: 'no-scope', message: 'token lacks user:profile scope' };
  if (status === 429) return { kind: 'rate-limited', message: 'rate limited' };
  // Don't echo arbitrary bodies (could be large/HTML); keep it to the status.
  return { kind: 'error', message: `HTTP ${status}` };
}

// ---- usage from rate-limit response headers ----------------------------------

/** Anthropic returns the SAME rolling windows the OAuth usage endpoint reports
 *  as `anthropic-ratelimit-unified-*` response headers on every `/v1/messages`
 *  call (measured 2026-09-09 against a proxy: `…-5h-utilization: 0.43`,
 *  `…-7d-utilization: 0.37`, plus unix-epoch `…-reset`). That is the only usage
 *  channel an API-key account has — `/api/oauth/usage` needs an OAuth token and
 *  403s otherwise — so the bars for such an account are fed from here.
 *
 *  Utilization arrives as a FRACTION (0.43 = 43%), unlike the OAuth endpoint's
 *  percentage; this converts so both paths produce one {@link UsageData} shape.
 *  Returns null when neither window header is present, so a proxy that strips
 *  them is reported as "no usage" rather than a fabricated 0%. */
export function parseUsageHeaders(get: (name: string) => string | null | undefined): UsageData | null {
  const num = (v: string | null | undefined): number | null => {
    if (v == null || v.trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  // Epoch SECONDS → ISO, matching UsageWindowDetail.resetsAt from the OAuth path.
  const resetIso = (v: string | null | undefined): string => {
    const n = num(v);
    if (n == null || n <= 0) return '';
    const ms = n * 1000;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
  };
  const window = (prefix: string): UsageWindowDetail | null => {
    const util = num(get(`anthropic-ratelimit-unified-${prefix}-utilization`));
    if (util == null) return null;
    return {
      utilization: Math.max(0, Math.min(100, util * 100)),
      resetsAt: resetIso(get(`anthropic-ratelimit-unified-${prefix}-reset`)),
    };
  };
  const fiveHour = window('5h');
  const sevenDay = window('7d');
  if (!fiveHour && !sevenDay) return null;
  return {
    fiveHour: fiveHour ?? { utilization: 0, resetsAt: '' },
    sevenDay: sevenDay ?? { utilization: 0, resetsAt: '' },
    extraUtilization: null,
    fable: null,
  };
}

// ---- usage-limit detection -----------------------------------------------------

/** The slice of usage data the limit check needs. Both {@link UsageData}
 *  (per-account poller) and the global poller's UsageSnapshot satisfy it —
 *  the snapshot simply has no `extraUtilization` field. */
export interface UsageWindows {
  fiveHour: UsageWindowDetail;
  sevenDay: UsageWindowDetail;
  /** Pay-as-you-go utilization 0–100, or null/absent when not enabled. */
  extraUtilization?: number | null;
}

/** When `data` says the account is blocked by a usage limit, the epoch ms at
 *  which the LAST blocked window resets (both windows must clear before Claude
 *  answers again); null when the account is usable. A window blocks at
 *  utilization ≥ 100. Extra usage (pay-as-you-go) absorbs the overflow: while
 *  it's enabled and itself under 100%, a maxed 5h/7d window does NOT block.
 *  A blocked window whose `resetsAt` is missing/unparsable contributes
 *  `now` — i.e. "limited, reset time unknown, re-check on fresh data". */
export function usageLimitedUntil(data: UsageWindows, now: number): number | null {
  const extra = data.extraUtilization;
  if (typeof extra === 'number' && extra < 100) return null;
  let until: number | null = null;
  for (const w of [data.fiveHour, data.sevenDay]) {
    if (w.utilization < 100) continue;
    const reset = Date.parse(w.resetsAt);
    const at = Number.isFinite(reset) ? reset : now;
    until = until === null ? at : Math.max(until, at);
  }
  return until;
}

/** Whether a workspace's queued prompts may be auto-delivered, given the
 *  freshest usage reading for its account. Deliberately conservative:
 *  - `usage` null (no reading at all) → false; the user can still "Send now".
 *  - the reading must have been FETCHED AFTER the newest prompt was queued —
 *    the user queued because they watched Claude hit the wall, so any older
 *    snapshot predates the limit and would flush straight into it;
 *  - and it must show the account un-limited. */
export function canAutoFlushQueue(
  newestQueuedAt: number,
  usage: { fetchedAt: number; data: UsageWindows | null } | null,
  now: number,
): boolean {
  if (!usage?.data) return false;
  if (usage.fetchedAt <= newestQueuedAt) return false;
  return usageLimitedUntil(usage.data, now) === null;
}

// ---- workspace → account matching --------------------------------------------

/** The account id a workspace logs in as: its PINNED `accountId` (snapshotted
 *  at creation) if that names a still-configured account, else null (→ default
 *  login). Driven solely by the pin, never the repo's current account — Claude
 *  Code keeps a workspace's conversation inside the account's config dir, so an
 *  existing workspace must keep using the account it started under (reassigning
 *  the repo's account only affects NEW workspaces). A null/empty pin, or a pin
 *  to a deleted account, both resolve to null. `knownAccountIds` guards the
 *  dangling case. */
export function resolveWorkspaceAccountId(
  pinnedAccountId: string | undefined,
  knownAccountIds: ReadonlySet<string>,
): string | null {
  if (!pinnedAccountId) return null;
  return knownAccountIds.has(pinnedAccountId) ? pinnedAccountId : null;
}

/** The account id a NEW scratch/orchestrator session should pin, or null when
 *  none is flagged (→ default login). First flagged account wins — `setAccounts`
 *  enforces at-most-one, this just tolerates a store that predates it. */
export function scratchDefaultAccountId(accounts: readonly Account[]): string | null {
  return accounts.find((a) => a.scratchDefault === true)?.id ?? null;
}

// ---- account migration planning ----------------------------------------------

/** The decision for migrating a workspace's pinned account, computed purely from
 *  the request so it can be unit-tested without fs/electron. `kind`:
 *  - `error`     — the target names an account that isn't configured;
 *  - `noop`      — the workspace is already on the requested account (or already
 *                  on the default login when clearing) — nothing to move;
 *  - `migrate`   — proceed: re-pin to `targetAccountId` (undefined = default
 *                  login → clear the pin) and relocate the conversation. */
export type MigrationPlan =
  | { kind: 'error'; error: string }
  | { kind: 'noop'; targetAccountId: string | undefined }
  | { kind: 'migrate'; targetAccountId: string | undefined };

/** Decide what migrating a workspace from `currentAccountId` to `rawTarget`
 *  entails. A null/empty/whitespace `rawTarget` means "back to the default
 *  login" (clear the pin). Both `currentAccountId` and the resolved target are
 *  normalized so that undefined and '' compare equal (both = default login).
 *  `knownAccountIds` guards a request to an account that no longer exists. */
export function planAccountMigration(
  currentAccountId: string | undefined,
  rawTarget: string | null | undefined,
  knownAccountIds: ReadonlySet<string>,
): MigrationPlan {
  const targetAccountId = (rawTarget ?? '').trim() || undefined;
  if (targetAccountId && !knownAccountIds.has(targetAccountId)) {
    return { kind: 'error', error: `unknown account: ${targetAccountId}` };
  }
  const current = (currentAccountId ?? '').trim() || undefined;
  if (current === targetAccountId) return { kind: 'noop', targetAccountId };
  return { kind: 'migrate', targetAccountId };
}

// ---- account login browser routing ----------------------------------------------

/** Whether `url` is a Claude/Anthropic OAuth page that the per-account login
 *  browser window should host. Anything else an account login PTY tries to
 *  open (docs links, non-https schemes) belongs in the system browser instead.
 *  Deliberately host-anchored — a lookalike such as `claude.ai.evil.com` must
 *  not be granted the account's session partition.
 *
 *  `claude.com` is NOT optional: Anthropic migrated the interactive
 *  `claude /login` OAuth flow off `claude.ai` onto `claude.com`, so the
 *  installed CLI (verified in 2.1.233) opens
 *  `https://platform.claude.com/oauth/authorize` and
 *  `https://claude.com/cai/oauth/authorize`. While those hosts were missing
 *  here, every login fell through to `platform.openExternal` and opened the
 *  system browser — one window per redirect hop, each landing on the user's
 *  MAIN account session, which is exactly what this routing exists to prevent.
 *  Keep `claude.ai` for older CLIs still on the legacy host. */
export function isClaudeAuthUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return (
    host === 'claude.ai' ||
    host === 'claude.com' ||
    host === 'anthropic.com' ||
    host.endsWith('.claude.ai') ||
    host.endsWith('.claude.com') ||
    host.endsWith('.anthropic.com')
  );
}
