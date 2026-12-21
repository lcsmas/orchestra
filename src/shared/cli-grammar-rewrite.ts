// #902 / #905: the argv an `orchestra <noun> <verb>` spelling reaches the verb switch with — #904's `routeInvocation` decides (the registry wins). An old top-level name is refused (`renamed`).
// Kept out of cli-verb-routes.ts so the grep gate needs no registry module.
import { VERB_ROUTES } from './cli-verb-routes.ts';
import { CLI_REGISTRY } from './cli-registry.ts';
import { routeInvocation } from './cli-dispatch.ts';

export interface GrammarRewrite {
  /** The argv the verb switch runs; empty when the call is refused. */
  argv: string[];
  /** Set when the caller typed an OLD name: the call is an unknown command naming the new form. */
  renamed?: string;
}

/** `workspace spawn …` → `spawn …` (the switch case); `spawn …` → refused (`renamed`). #904's `routeInvocation` decides (the registry wins). */
export function rewriteGrammar(argv: readonly string[]): GrammarRewrite {
  const r = routeInvocation(argv, { registry: CLI_REGISTRY, routes: VERB_ROUTES });
  if (r.route === 'renamed') return { argv: [], renamed: r.old };
  if (r.route === 'legacy') return { argv: r.argv };
  return { argv: [...argv] };
}
