// #902 (spec #890, ADR 0016): every old CLI verb name is a deprecated alias of `orchestra <noun> <verb>`. ONE table feeds the argv rewrite
// (both spellings run the same code), the stderr hint, `orchestra --help` (new names only), the host's per-old-name counter and the grep gate.

export interface CliAlias {
  noun: string;
  /** The new verb; `'*'` = the old verb's first argument IS the new verb (`linear add` → `ticket add`). */
  verb: string;
  /** #904 open point 4: the old verb takes the SAME args as the registry entry of its new spelling — the old name then runs through `/call` (hint + count kept). */
  sameArgs?: boolean;
  /** The old verb keeps its own code although the registry serves its new spelling (see LegacyAlias.keepsLegacy). */
  keepsLegacy?: boolean;
}

/** Old verb name → its place in the grammar. Removal of a name is a later ticket, gated on the host counter reading zero for 14 days. */
export const CLI_ALIASES: Readonly<Record<string, CliAlias>> = {
  spawn: { noun: 'workspace', verb: 'spawn' },
  peers: { noun: 'workspace', verb: 'peers' },
  whoami: { noun: 'workspace', verb: 'whoami' },
  status: { noun: 'workspace', verb: 'status' },
  rename: { noun: 'workspace', verb: 'rename', keepsLegacy: true },
  'set-base': { noun: 'workspace', verb: 'set-base' },
  'set-repo': { noun: 'workspace', verb: 'set-repo' },
  'adopt-repo': { noun: 'workspace', verb: 'adopt-repo' },
  attach: { noun: 'workspace', verb: 'attach' },
  detach: { noun: 'workspace', verb: 'detach' },
  delete: { noun: 'workspace', verb: 'delete', keepsLegacy: true },
  'verify-landed': { noun: 'workspace', verb: 'verify-landed' },
  'reload-skills': { noun: 'workspace', verb: 'reload-skills' },
  restart: { noun: 'agent', verb: 'restart', keepsLegacy: true },
  handoff: { noun: 'agent', verb: 'handoff' },
  send: { noun: 'bus', verb: 'send' },
  check: { noun: 'bus', verb: 'check' },
  ack: { noun: 'bus', verb: 'ack' },
  ask: { noun: 'bus', verb: 'ask' },
  token: { noun: 'bus', verb: 'token' },
  message: { noun: 'bus', verb: 'message' },
  'bus-status': { noun: 'bus', verb: 'status' },
  linear: { noun: 'ticket', verb: '*' },
  accounts: { noun: 'account', verb: '*' },
  repos: { noun: 'repo', verb: '*' },
  'add-repo': { noun: 'repo', verb: 'add', keepsLegacy: true },
  'migrate-account': { noun: 'account', verb: 'migrate', keepsLegacy: true },
};

export const isOldVerb = (name: string): boolean => Object.prototype.hasOwnProperty.call(CLI_ALIASES, name);

/** The nouns the aliases introduced (the ones `orchestra <noun> --help` lists). */
export const ALIAS_NOUNS: readonly string[] = [...new Set(Object.values(CLI_ALIASES).map((a) => a.noun))];

/** `orchestra <noun> <verb>` for an old verb; a `*` verb takes the call's first argument when it is a word. */
export function newFormOf(old: string, args: readonly string[] = []): string | undefined {
  const a = CLI_ALIASES[old];
  if (!a || !isOldVerb(old)) return undefined;
  if (a.verb !== '*') return `orchestra ${a.noun} ${a.verb}`;
  const sub = args[0];
  return `orchestra ${a.noun} ${sub && /^[a-z][a-z-]*$/.test(sub) ? sub : '<verb>'}`;
}

/** #965: the day the old names stop working (#905) — the hint every old-name call prints says so. */
export const ALIAS_REMOVAL_DATE = '2026-12-21';

/** The stderr line an old name prints before it runs unchanged. */
export function aliasHint(old: string, args: readonly string[] = []): string {
  return `renamed: use ${newFormOf(old, args) ?? 'orchestra <noun> <verb>'} — the old name stops working on ${ALIAS_REMOVAL_DATE}`;
}

/** The old verbs and their new `<noun> <verb>` spelling, for a noun's help page. */
export function nounVerbs(noun: string): string[] {
  return Object.values(CLI_ALIASES)
    .filter((a) => a.noun === noun)
    .map((a) => a.verb)
    .filter((v, i, all) => all.indexOf(v) === i);
}

/** The line every session's startup notice carries (ADR 0016) — the one place its wording lives. */
export const GRAMMAR_NOTICE =
  '[orchestra] The whole app is driven by `orchestra <noun> <verb>` — see `orchestra --help`.';

// ── the host's per-old-name counter, as `orchestra bus-status` prints it ─────────────────────────────────────────────────────────
export interface AliasCallView {
  name: string;
  count: number;
  /** ms epoch of the last call. */
  lastAt: number;
}

/** `old names: spawn ×3 (last 2026-12-14), send ×1 (last …)` — or `none called`. Pure; the host's counter is the only input. */
export function formatAliasLine(calls: readonly AliasCallView[]): string {
  const live = calls.filter((c) => c.count > 0).sort((a, b) => a.name.localeCompare(b.name));
  if (live.length === 0) return 'old verb names: none called — removable once this reads zero for 14 days';
  return `old verb names: ${live.map((c) => `${c.name} ×${c.count} (last ${new Date(c.lastAt).toISOString().slice(0, 10)})`).join(', ')} — removable once zero for 14 days`;
}
