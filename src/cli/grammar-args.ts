// #902 / #905: a test calls a verb by its grammar spelling — the old top-level names are refused (src/cli/cli-verb-names.test.ts owns that).
import { VERB_ROUTES } from '../shared/cli-verb-routes.ts';

/** `['spawn', …]` → `['workspace', 'spawn', …]`; a `*` verb (`linear`) → `['ticket', …]`; anything else unchanged. */
export function grammarArgs(args: string[]): string[] {
  const a = args[0] !== undefined && Object.prototype.hasOwnProperty.call(VERB_ROUTES, args[0]) ? VERB_ROUTES[args[0]] : undefined;
  if (!a) return args;
  return a.verb === '*' ? [a.noun, ...args.slice(1)] : [a.noun, a.verb, ...args.slice(1)];
}
