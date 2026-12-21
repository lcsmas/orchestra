// #904 open point 4 (raised by #902) — WHO WINS when a `<noun> <verb>` is claimed by both the registry (#904: `/call`, journaled, host-resolved target)
// and a verb-switch route (argv rewrite onto the switch case). ONE pure function decides, the CLI's `main` runs it first.
//   1. A `<noun> <verb>` that is a CLI_REGISTRY entry runs through `/call` — a route never shadows it, except a route marked `overRegistry` (its contract differs: #905 removes the old NAME, never the behaviour).
//   2. Else a route row for that `<noun> <verb>` rewrites to the switch case (`workspace spawn …` → `spawn …`).
//   3. Else, when the noun is also a top-level legacy command (`run`, `fanout`, `browser`…), the legacy switch gets argv unchanged.
//   4. Else the verb is unknown: the refusal lists the registry verbs AND the route verbs of the noun.
// #905: a route runs switch code and covers NO host method: every host member needs its registry entry (cli-registry-check.ts, no pending list). An OLD top-level name is `renamed` (unknown command naming the new form).
import { NOUN_HELP, type CliRegistryEntry } from './cli-registry.ts';
import type { VerbRoute } from './cli-verb-routes.ts';
import { renderNounHelp } from './cli-grammar.ts';

export interface DispatchTables {
  registry: readonly CliRegistryEntry[];
  /** Switch case → its grammar spelling (`VERB_ROUTES`). */
  routes: Readonly<Record<string, VerbRoute>>;
  /** First words the legacy switch owns whatever the verb (`run`, `fanout`…): a verb the registry and the routes do not claim falls through to it. */
  legacyCommands?: ReadonlySet<string>;
}

export type Route =
  | { route: 'none' }
  /** `argv` = what the verb switch runs. */
  | { route: 'legacy'; argv: string[] }
  /** `orchestra <noun> <verb> …` served by the registry: `rest` = argv after the noun (verb first). */
  | { route: 'registry'; noun: string; rest: string[] }
  /** #905: an OLD top-level name (`spawn`, `check`…): an unknown command whose error names the new form. `args` = what followed it. */
  | { route: 'renamed'; old: string; args: string[] }
  | { route: 'noun-help'; noun: string }
  | { route: 'unknown'; noun: string; verb: string; error: string };

const isHelp = (a: string | undefined): boolean => a === '--help' || a === '-h' || a === 'help';
const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const hasEntry = (r: readonly CliRegistryEntry[], noun: string, verb: string): boolean => r.some((x) => x.noun === noun && x.verb === verb);
const isRegistryVerb = (r: readonly CliRegistryEntry[], noun: string, verb: string): boolean => hasEntry(r, noun, verb) || (noun === 'log' && verb === 'calls');

export const registryNounSet = (registry: readonly CliRegistryEntry[]): Set<string> => new Set([...registry.map((x) => x.noun), 'log']);
export const routeNounSet = (routes: Readonly<Record<string, VerbRoute>>): Set<string> => new Set(Object.values(routes).map((a) => a.noun));

/** The verbs a noun answers to, registry first: what `<noun> --help` and the unknown-verb refusal list. */
export function verbsOfNoun(noun: string, t: DispatchTables): { verb: string; legacy: boolean }[] {
  const out: { verb: string; legacy: boolean }[] = t.registry.filter((x) => x.noun === noun).map((x) => ({ verb: x.verb, legacy: false }));
  if (noun === 'log') out.push({ verb: 'calls', legacy: false });
  for (const a of Object.values(t.routes)) {
    if (a.noun === noun && a.verb !== '*' && !out.some((o) => o.verb === a.verb)) out.push({ verb: a.verb, legacy: true });
  }
  return out;
}

/** The route row an `<noun> <verb>` argv reaches: exact verb first, then the noun's `*` row. */
function routeFor(noun: string, verb: string | undefined, routes: Readonly<Record<string, VerbRoute>>): { old: string; star: boolean } | undefined {
  for (const [old, a] of Object.entries(routes)) if (a.noun === noun && a.verb !== '*' && a.verb === verb) return { old, star: false };
  for (const [old, a] of Object.entries(routes)) if (a.noun === noun && a.verb === '*') return { old, star: true };
  return undefined;
}

export function routeInvocation(argv: readonly string[], t: DispatchTables): Route {
  const [first, second, ...rest] = argv;
  if (first === undefined) return { route: 'none' };
  const nouns = registryNounSet(t.registry);
  // #905: an OLD name typed as a top-level command is refused — whatever follows it (`--help` included).
  if (!nouns.has(first) && has(t.routes, first)) return { route: 'renamed', old: first, args: argv.slice(1) as string[] };

  const isNoun = nouns.has(first) || routeNounSet(t.routes).has(first);
  if (!isNoun) return { route: 'legacy', argv: [...argv] };

  if (second === undefined || isHelp(second)) return { route: 'noun-help', noun: first };
  const a = routeFor(first, second, t.routes);
  // a route marked `overRegistry` keeps the spelling: its contract differs from the registry's (see VerbRoute)
  if (a && !a.star && t.routes[a.old].overRegistry) return { route: 'legacy', argv: [a.old, ...rest] };
  if (isRegistryVerb(t.registry, first, second)) return { route: 'registry', noun: first, rest: [second, ...rest] };
  if (a) return { route: 'legacy', argv: a.star ? [a.old, second, ...rest] : [a.old, ...rest] };
  if (t.legacyCommands?.has(first)) return { route: 'legacy', argv: [...argv] };
  const verbs = verbsOfNoun(first, t).map((v) => v.verb);
  return { route: 'unknown', noun: first, verb: second, error: `orchestra ${first}: unknown verb "${second}" — verbs: ${verbs.join(', ')} (orchestra ${first} --help)` };
}

/** The route table must not contradict the registry. Pure; cli-dispatch.test.ts runs it over the real lists. */
export function routeProblems(t: Pick<DispatchTables, 'registry' | 'routes'>): string[] {
  const out: string[] = [];
  const nouns = registryNounSet(t.registry);
  for (const [old, a] of Object.entries(t.routes)) {
    if (nouns.has(old)) out.push(`verb name "${old}" is also a grammar noun — \`orchestra ${old}\` would be ambiguous`);
    if (!NOUN_HELP[a.noun]) out.push(`route ${old} → noun "${a.noun}" has no NOUN_HELP line (\`orchestra --help\` could not list it)`);
    if (a.verb !== '*' && hasEntry(t.registry, a.noun, a.verb) && !a.overRegistry) {
      out.push(`route ${old} → \`${a.noun} ${a.verb}\` collides with a CLI_REGISTRY entry (the registry wins, so the case is unreachable): delete the case, or mark the route overRegistry`);
    }
  }
  return out;
}

/** `orchestra <noun> --help` when the registry owns the noun: the generated page, then the verbs that still run the legacy way. Undefined = no registry verb (the route-only noun page is the CLI's own). */
export function renderDispatchNounHelp(noun: string, t: DispatchTables): string | undefined {
  if (!registryNounSet(t.registry).has(noun)) return undefined;
  const legacy = verbsOfNoun(noun, t).filter((v) => v.legacy).map((v) => v.verb);
  const page = renderNounHelp(noun, t.registry);
  return legacy.length ? `${page}\nAlso (run the older way, same names): ${legacy.join(', ')}\n` : page;
}
