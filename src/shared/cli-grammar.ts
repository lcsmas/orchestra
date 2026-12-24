// #904 — the grammar GENERATED from the registry (cli-registry.ts): `orchestra <noun> <verb> [target] [--flags]`, its help, its argument parsing and its output.
// Pure (no socket, no fs): the CLI (src/cli/index.ts) runs `parseNounInvocation` and posts `/call`; the host re-validates everything (call-route-host.ts).
import { CLI_REGISTRY, NOUN_HELP, type CliArg, type CliRegistryEntry } from './cli-registry.ts';
import { AGENT_WAIT_ENTRY } from './cli-registry-agent-wait.ts';

/** `orchestra log calls` reads the journal file, not a host method: it is in the grammar, not in the registry. */
export const LOG_CALLS_ARGS: readonly CliArg[] = [
  { name: 'ws', type: 'string', required: false, positional: false },
  { name: 'since', type: 'string', required: false, positional: false },
];
const LOG_CALLS_HELP = 'Read the call journal: every write an agent or the CLI made in the human\'s name';

export type ParsedNounCall =
  | { kind: 'help'; text: string }
  | { kind: 'error'; error: string }
  | { kind: 'call'; entry: CliRegistryEntry; target?: string; args: unknown[]; json: boolean }
  | { kind: 'log-calls'; ws?: string; since?: string; json: boolean };

export const nounsOf = (registry: readonly CliRegistryEntry[] = CLI_REGISTRY): string[] => [...new Set(registry.map((x) => x.noun)), 'log'];
export const isGrammarNoun = (word: string | undefined, registry: readonly CliRegistryEntry[] = CLI_REGISTRY): boolean => !!word && nounsOf(registry).includes(word);

const isHelp = (a: string | undefined): boolean => a === '--help' || a === '-h' || a === 'help';

const usageOf = (noun: string, verb: string, all: readonly CliArg[], secret = false): string => {
  const args = secret ? all.slice(0, -1) : all; // the last argument of a `secret` entry is read from stdin, never argv
  const parts = args.map((a) => {
    if (a.positional) return a.required ? `<${a.name}${a.type.endsWith('[]') ? '...' : ''}>` : `[${a.name}]`;
    const v = a.type === 'boolean' ? '' : ` <${a.type === 'workspace' ? 'workspace' : a.type}>`;
    return a.required ? `--${a.name}${v}` : `[--${a.name}${v}]`;
  });
  if (secret) parts.push('--stdin');
  return `orchestra ${noun} ${verb}${parts.length ? ` ${parts.join(' ')}` : ''} [--json]`;
};

interface VerbView { noun: string; verb: string; args: readonly CliArg[]; help: string; writes: boolean; secret?: boolean }
const verbsOf = (noun: string, registry: readonly CliRegistryEntry[]): VerbView[] => [
  ...registry.filter((x) => x.noun === noun).map((x) => ({ noun, verb: x.verb, args: x.args, help: x.help, writes: x.writes, secret: x.secret })),
  // #898: `agent wait` is a STREAM entry (POST /watch), not a host method: it is listed here, run by watch-cmd.ts
  ...(noun === 'agent' ? [{ noun, verb: AGENT_WAIT_ENTRY.verb, args: AGENT_WAIT_ENTRY.args, help: AGENT_WAIT_ENTRY.help, writes: false }] : []),
  ...(noun === 'log' ? [{ noun, verb: 'calls', args: LOG_CALLS_ARGS, help: LOG_CALLS_HELP, writes: false }] : []),
];

export function renderNounHelp(noun: string, registry: readonly CliRegistryEntry[] = CLI_REGISTRY): string {
  const verbs = verbsOf(noun, registry);
  const rows = verbs.map((v) => ({ left: usageOf(noun, v.verb, v.args, v.secret).replace(/^orchestra \S+ /, '').replace(' [--json]', ''), v }));
  const w = Math.max(...rows.map((r) => r.left.length)) + 2;
  return (
    `orchestra ${noun} — ${NOUN_HELP[noun] ?? noun}\n\nusage: orchestra ${noun} <verb> [target] [--flags]\n\nverbs:\n` +
    rows.map((r) => `  ${r.left.padEnd(w)}${r.v.help}${r.v.writes ? '' : ' (read)'}`).join('\n') +
    `\n\nA <target> is a workspace id, branch name or handle, resolved by the host. Every verb takes --json (one JSON value on stdout); a failure exits non-zero with the reason on stderr.\n`
  );
}

export function renderVerbHelp(noun: string, verb: string, registry: readonly CliRegistryEntry[] = CLI_REGISTRY): string | undefined {
  const v = verbsOf(noun, registry).find((x) => x.verb === verb);
  if (!v) return undefined;
  const lines = (v.secret ? v.args.slice(0, -1) : v.args).map((a) => `  ${(a.positional ? `<${a.name}>` : `--${a.name}`).padEnd(18)}${a.type}${a.required ? ' (required)' : ''}${a.default !== undefined ? ` (default ${JSON.stringify(a.default)})` : ''}`);
  return `usage: ${usageOf(noun, verb, v.args, v.secret)}\n\n${v.help}\n${lines.length ? `\nargs:\n${lines.join('\n')}\n` : ''}`;
}

/** #935: the `nouns:` line of `orchestra --help` — every registry noun once, then the `extra` ones the registry does not own (alias nouns, verbs that are their own noun). Never hand-written. */
export function renderNounsLine(registry: readonly CliRegistryEntry[] = CLI_REGISTRY, extra: readonly string[] = []): string {
  return `nouns: ${[...new Set([...nounsOf(registry), ...extra])].join(', ')}`;
}

/** The generated block of `orchestra --help`: the grammar and its nouns. */
export function renderGrammarOverview(registry: readonly CliRegistryEntry[] = CLI_REGISTRY): string {
  const nouns = nounsOf(registry);
  const w = Math.max(...nouns.map((n) => n.length)) + 2;
  return (
    `Grammar — every host capability: orchestra <noun> <verb> [target] [--flags]  (--json on every command; \`orchestra <noun> --help\` lists its verbs)\n` +
    nouns.map((n) => `  ${n.padEnd(w)}${NOUN_HELP[n] ?? ''}`).join('\n')
  );
}

const TRUE = new Set(['true', '1', 'yes', 'on']);
const FALSE = new Set(['false', '0', 'no', 'off']);

function coerce(a: CliArg, raw: string, where: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (a.type === 'number') {
    const n = Number(raw);
    return raw.trim() !== '' && Number.isFinite(n) ? { ok: true, value: n } : { ok: false, error: `${where}: "${raw}" is not a number` };
  }
  if (a.type === 'boolean') {
    if (TRUE.has(raw.toLowerCase())) return { ok: true, value: true };
    if (FALSE.has(raw.toLowerCase())) return { ok: true, value: false };
    return { ok: false, error: `${where}: "${raw}" is not true/false` };
  }
  return { ok: true, value: raw };
}

/** `orchestra <noun> …` → help, a refusal, or the call to post. `argv` is everything after the noun. */
export function parseNounInvocation(noun: string, argv: readonly string[], registry: readonly CliRegistryEntry[] = CLI_REGISTRY): ParsedNounCall {
  if (argv.length === 0 || isHelp(argv[0])) return { kind: 'help', text: renderNounHelp(noun, registry) };
  const verb = argv[0];
  const view = verbsOf(noun, registry).find((x) => x.verb === verb);
  if (!view) return { kind: 'error', error: `orchestra ${noun}: unknown verb "${verb}" — verbs: ${verbsOf(noun, registry).map((x) => x.verb).join(', ')} (orchestra ${noun} --help)` };
  const rest = argv.slice(1);
  if (rest.some((a) => a === '--help' || a === '-h')) return { kind: 'help', text: renderVerbHelp(noun, verb, registry) ?? '' };

  const where = `orchestra ${noun} ${verb}`;
  const flagArgs = view.args.filter((a) => !a.positional);
  const positionalArgs = view.args.filter((a) => a.positional);
  const flags = new Map<string, unknown>();
  const positionals: string[] = [];
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === '--') { positionals.push(...rest.slice(i + 1)); break; }
    if (!tok.startsWith('--')) { positionals.push(tok); continue; }
    if (tok === '--json') { json = true; continue; }
    const eq = tok.indexOf('=');
    let name = (eq >= 0 ? tok.slice(2, eq) : tok.slice(2));
    let inline: string | undefined = eq >= 0 ? tok.slice(eq + 1) : undefined;
    let negated = false;
    if (name.startsWith('no-') && flagArgs.some((a) => a.name === name.slice(3) && a.type === 'boolean')) { negated = true; name = name.slice(3); }
    const a = flagArgs.find((x) => x.name === name);
    if (!a) return { kind: 'error', error: `${where}: unknown flag --${name} (${renderFlagList(flagArgs)})` };
    if (a.type === 'boolean') {
      if (negated) flags.set(name, false);
      else if (inline !== undefined) { const c = coerce(a, inline, `${where} --${name}`); if (!c.ok) return { kind: 'error', error: c.error }; flags.set(name, c.value); }
      else flags.set(name, true);
      continue;
    }
    if (inline === undefined) inline = rest[++i];
    if (inline === undefined) return { kind: 'error', error: `${where}: --${name} needs a value` };
    const c = coerce(a, inline, `${where} --${name}`);
    if (!c.ok) return { kind: 'error', error: c.error };
    flags.set(name, c.value);
  }

  if (noun === 'log' && verb === 'calls') { // the journal reader; `log path|level|write` are registry verbs (host methods), not this branch
    if (positionals.length) return { kind: 'error', error: `${where}: unexpected argument "${positionals[0]}"` };
    return { kind: 'log-calls', ...(typeof flags.get('ws') === 'string' ? { ws: flags.get('ws') as string } : {}), ...(typeof flags.get('since') === 'string' ? { since: flags.get('since') as string } : {}), json };
  }

  const entry = registry.find((x) => x.noun === noun && x.verb === verb) as CliRegistryEntry;
  let pi = 0;
  const values = new Map<string, unknown>();
  let target: string | undefined;
  for (const a of positionalArgs) {
    if (a.type.endsWith('[]')) {
      const list = positionals.slice(pi);
      pi = positionals.length;
      if (list.length) values.set(a.name, list);
      continue;
    }
    if (pi < positionals.length) {
      const c = coerce(a, positionals[pi++], `${where} <${a.name}>`);
      if (!c.ok) return { kind: 'error', error: c.error };
      values.set(a.name, c.value);
    }
  }
  if (pi < positionals.length) return { kind: 'error', error: `${where}: unexpected argument "${positionals[pi]}" — usage: ${usageOf(noun, verb, view.args)}` };
  for (const [k, v] of flags) values.set(k, v);

  if (entry.targetRequired) {
    const t = values.get('target');
    if (typeof t !== 'string' || !t.trim()) return { kind: 'error', error: `${where}: <target> is required — a workspace id, branch name or handle (this command never defaults to yourself)` };
    target = t.trim();
    values.delete('target');
  }
  const args: unknown[] = [];
  for (const a of entry.args) {
    if (entry.targetRequired && a.name === 'target' && a === entry.args[0]) continue;
    if (!values.has(a.name)) {
      if (a.required) return { kind: 'error', error: `${where}: <${a.name}> is required — usage: ${usageOf(noun, verb, view.args)}` };
      args.push(a.default !== undefined ? a.default : null);
    } else args.push(values.get(a.name));
  }
  while (args.length && args[args.length - 1] === null) args.pop();
  return { kind: 'call', entry, ...(target !== undefined ? { target } : {}), args, json };
}

const renderFlagList = (flagArgs: readonly CliArg[]): string => (flagArgs.length ? `flags: ${flagArgs.map((a) => `--${a.name}`).join(', ')}, --json` : 'flags: --json');

/** Human-readable text of a host result (the `--json` form prints the value itself). */
export function renderResult(result: unknown): string {
  if (result === undefined || result === null) return 'ok';
  if (typeof result !== 'object') return String(result);
  const short = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  if (Array.isArray(result)) {
    if (result.length === 0) return '(none)';
    if (result.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
      const rows = result as Record<string, unknown>[];
      const cols = ['id', 'name', 'branch', 'status', 'text', 'kind'].filter((c) => rows.some((r) => r[c] !== undefined));
      const use = cols.length ? cols : Object.keys(rows[0]).slice(0, 4);
      const cell = (r: Record<string, unknown>, c: string) => (c === 'id' ? short(r[c]).slice(0, 8) : short(r[c]).replace(/\s+/g, ' ').slice(0, 60));
      const w = use.map((c) => Math.max(c.length, ...rows.map((r) => cell(r, c).length)));
      return [use.map((c, i) => c.padEnd(w[i])).join('  ').trimEnd(), ...rows.map((r) => use.map((c, i) => cell(r, c).padEnd(w[i])).join('  ').trimEnd())].join('\n');
    }
    return result.map(short).join('\n');
  }
  const o = result as Record<string, unknown>;
  const keys = Object.keys(o);
  const w = Math.max(...keys.map((k) => k.length));
  return keys.map((k) => `${k.padEnd(w)}  ${short(o[k])}`).join('\n');
}
