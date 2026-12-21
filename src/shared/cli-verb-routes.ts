// #905 (spec #890, ADR 0016): the verb switch's own names. `orchestra <noun> <verb>` is the ONLY spelling: the old top-level names (#902's measured aliases)
// are gone — typing one is an unknown command whose error names the new form (`renamedVerbMessage`). This table says which switch case a grammar
// spelling runs (`workspace spawn` → case 'spawn') and what to type instead of the old name.

export interface VerbRoute {
  noun: string;
  /** The grammar verb; `'*'` = the case's first argument IS the verb (`ticket add` → case 'linear' with `add`). */
  verb: string;
  /** The registry (`/call`) serves the same `<noun> <verb>` with ANOTHER contract (`workspace rename` takes the caller's `from` — the #383 matrix; the registry's is the human's; `agent restart` starts a no-agent command; `workspace delete` needs `--yes`…): the switch case keeps the grammar spelling, so removing the old NAME drops no behaviour (#905). */
  overRegistry?: boolean;
}

/** Switch case → its grammar spelling. A grammar spelling reaches the case; the case name typed as a top-level command is refused (see `renamedVerbMessage`). */
export const VERB_ROUTES: Readonly<Record<string, VerbRoute>> = {
  spawn: { noun: 'workspace', verb: 'spawn' },
  peers: { noun: 'workspace', verb: 'peers' },
  whoami: { noun: 'workspace', verb: 'whoami' },
  status: { noun: 'workspace', verb: 'status' },
  rename: { noun: 'workspace', verb: 'rename', overRegistry: true },
  delete: { noun: 'workspace', verb: 'delete', overRegistry: true },
  'set-base': { noun: 'workspace', verb: 'set-base' },
  'set-repo': { noun: 'workspace', verb: 'set-repo' },
  'adopt-repo': { noun: 'workspace', verb: 'adopt-repo' },
  attach: { noun: 'workspace', verb: 'attach' },
  detach: { noun: 'workspace', verb: 'detach' },
  'verify-landed': { noun: 'workspace', verb: 'verify-landed' },
  'reload-skills': { noun: 'workspace', verb: 'reload-skills' },
  restart: { noun: 'agent', verb: 'restart', overRegistry: true },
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
  'add-repo': { noun: 'repo', verb: 'add', overRegistry: true },
  'migrate-account': { noun: 'account', verb: 'migrate', overRegistry: true },
};

const has = (t: object, k: string): boolean => Object.prototype.hasOwnProperty.call(t, k);

/** /** Is `name` a switch case reached by a grammar spelling (`spawn` ← `workspace spawn`)? */
export const isRoutedVerb = (name: string): boolean => has(VERB_ROUTES, name);

/** Is `name` a top-level name the grammar replaced? Such a name is an unknown command, never run. */
export const isRenamedVerb = (name: string): boolean => has(VERB_ROUTES, name);

/** The nouns the routes introduced (the ones `orchestra <noun> --help` lists). */
export const ROUTE_NOUNS: readonly string[] = [...new Set(Object.values(VERB_ROUTES).map((a) => a.noun))];

/** `orchestra <noun> <verb>` for a renamed name; a `*` verb takes the call's first argument when it is a word. */
export function newFormOf(old: string, args: readonly string[] = []): string | undefined {
  const a = has(VERB_ROUTES, old) ? VERB_ROUTES[old] : undefined;
  if (!a) return undefined;
  if (a.verb !== '*') return `orchestra ${a.noun} ${a.verb}`;
  const sub = args[0];
  return `orchestra ${a.noun} ${sub && /^[a-z][a-z-]*$/.test(sub) ? sub : '<verb>'}`;
}

/** #905: what `orchestra <old name> …` answers — an unknown command that names the new form. */
export function renamedVerbMessage(old: string, args: readonly string[] = []): string {
  return `unknown command: ${old}\nrenamed: use ${newFormOf(old, args) ?? 'orchestra <noun> <verb>'} (run 'orchestra --help' for the list of commands)`;
}

/** The verbs of a noun that run a switch case, for a noun's help page. */
export function nounVerbs(noun: string): string[] {
  return Object.values(VERB_ROUTES)
    .filter((a) => a.noun === noun)
    .map((a) => a.verb)
    .filter((v, i, all) => all.indexOf(v) === i);
}

/** The line every session's startup notice carries (ADR 0016) — the one place its wording lives. */
export const GRAMMAR_NOTICE =
  '[orchestra] The whole app is driven by `orchestra <noun> <verb>` — see `orchestra --help`.';
