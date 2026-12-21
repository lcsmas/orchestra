// #904 open point 4 / #905: when the registry (/call) and a verb-switch route claim the same `<noun> <verb>`, the REGISTRY wins; a route covers no host method; an OLD top-level name is `renamed`.
// Pure tests over the registry AS #904 SHIPPED IT (the `workspace` noun: later tickets' nouns collide with the fixtures below) + a copy of the route table; the built-CLI half is src/cli/old-names-removed.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLI_REGISTRY, type CliRegistryEntry } from './cli-registry.ts';
import { CLOSURE_REGISTRY_ENTRIES } from './cli-registry-closure.ts';
import { registryProblems } from './cli-registry-check.ts';
import { HOST_API_METHODS, HOST_PUSH_SUBSCRIPTIONS } from './host-api-split.ts';
import { routeProblems, renderDispatchNounHelp, routeInvocation, type DispatchTables } from './cli-dispatch.ts';
import type { VerbRoute } from './cli-verb-routes.ts';

/** The registry as #904 shipped it (the `workspace` noun): the fixtures below describe #904's state. */
const R904 = CLI_REGISTRY.filter((e) => e.noun === 'workspace' && !CLOSURE_REGISTRY_ENTRIES.includes(e)); // #903's closure entries (`workspace delete`…) came after

const A = (noun: string, verb: string): VerbRoute => ({ noun, verb });
const ROUTES: Record<string, VerbRoute> = {
  spawn: A('workspace', 'spawn'), peers: A('workspace', 'peers'), whoami: A('workspace', 'whoami'), status: A('workspace', 'status'),
  'set-base': A('workspace', 'set-base'), 'set-repo': A('workspace', 'set-repo'), 'adopt-repo': A('workspace', 'adopt-repo'), attach: A('workspace', 'attach'),
  detach: A('workspace', 'detach'), 'verify-landed': A('workspace', 'verify-landed'), 'reload-skills': A('workspace', 'reload-skills'),
  handoff: A('agent', 'handoff'), send: A('bus', 'send'), check: A('bus', 'check'), ack: A('bus', 'ack'), ask: A('bus', 'ask'),
  token: A('bus', 'token'), message: A('bus', 'message'), 'bus-status': A('bus', 'status'), linear: A('ticket', '*'), accounts: A('account', '*'), repos: A('repo', '*'),
};
const OVER: Record<string, VerbRoute> = { rename: { ...A('workspace', 'rename'), overRegistry: true }, delete: { ...A('workspace', 'delete'), overRegistry: true }, restart: { ...A('agent', 'restart'), overRegistry: true }, 'add-repo': { ...A('repo', 'add'), overRegistry: true }, 'migrate-account': { ...A('account', 'migrate'), overRegistry: true } };

// A later ticket's registry: #900/#901 add `run pause`, `repo add`, `bus set-switches`… — nouns the legacy switch also owns.
const entry = (noun: string, verb: string, method: string): CliRegistryEntry => ({ noun, verb, method, args: [], writes: true, secret: false, targetRequired: false, help: `${noun} ${verb}` });
const LATER: CliRegistryEntry[] = [entry('run', 'pause', 'pausePause'), entry('repo', 'add', 'addRepo'), entry('bus', 'set-switches', 'setBusSwitches')];
const tables = (over: Partial<DispatchTables> = {}): DispatchTables => ({ registry: [...R904, ...LATER], routes: { ...ROUTES, ...OVER }, legacyCommands: new Set(['run', 'fanout', 'browser']), ...over });

test('a registry <noun> <verb> runs through /call a route never shadows it — except an `overRegistry` one (workspace rename → the switch case: its contract differs from the registry\'s)', () => {
  assert.deepEqual(routeInvocation(['workspace', 'rename', 'br', 'new'], tables()), { route: 'legacy', argv: ['rename', 'br', 'new'] });
  assert.deepEqual(routeInvocation(['workspace', 'rename', 'br', 'new'], tables({ routes: ROUTES })), { route: 'registry', noun: 'workspace', rest: ['rename', 'br', 'new'] }, 'without overRegistry the registry wins');
  assert.deepEqual(routeInvocation(['repo', 'add', '/p'], tables({ routes: ROUTES })), { route: 'registry', noun: 'repo', rest: ['add', '/p'] });
  assert.deepEqual(routeInvocation(['repo', 'add', '/p'], tables()), { route: 'legacy', argv: ['add-repo', '/p'] }, 'overRegistry: the case keeps the spelling');
  assert.deepEqual(routeInvocation(['bus', 'set-switches', 'wake=on'], tables()), { route: 'registry', noun: 'bus', rest: ['set-switches', 'wake=on'] });
});

test('a <noun> <verb> only a route claims rewrites to the switch case; the OLD top-level name is refused (`renamed`), whatever follows it', () => {
  assert.deepEqual(routeInvocation(['workspace', 'spawn', 'x'], tables()), { route: 'legacy', argv: ['spawn', 'x'] });
  assert.deepEqual(routeInvocation(['bus', 'send', 'a', 'b'], tables()), { route: 'legacy', argv: ['send', 'a', 'b'] });
  assert.deepEqual(routeInvocation(['repo', 'list'], tables()), { route: 'legacy', argv: ['repos', 'list'] }, 'the noun\'s `*` row');
  assert.deepEqual(routeInvocation(['spawn', 'x'], tables()), { route: 'renamed', old: 'spawn', args: ['x'] });
  assert.deepEqual(routeInvocation(['peers'], tables()), { route: 'renamed', old: 'peers', args: [] });
  assert.deepEqual(routeInvocation(['peers', '--help'], tables()), { route: 'renamed', old: 'peers', args: ['--help'] }, 'a help request on an old name is no help');
  for (const old of Object.keys(OVER)) assert.equal(routeInvocation([old], tables()).route, 'renamed', `${old}: the name is refused, its grammar spelling runs the case`);
  // an exact registry verb beats the noun's `*` row too
  assert.equal(routeInvocation(['repo', 'add', '/p'], tables({ routes: ROUTES })).route, 'registry');
});

test('a noun the legacy switch owns falls through for a verb nobody claims (`run status`); a noun it does not own is refused naming registry AND route verbs', () => {
  assert.deepEqual(routeInvocation(['run', 'status', '--run', 'x'], tables()), { route: 'legacy', argv: ['run', 'status', '--run', 'x'] });
  assert.deepEqual(routeInvocation(['run', 'pause'], tables()), { route: 'registry', noun: 'run', rest: ['pause'] });
  const u = routeInvocation(['workspace', 'bogus'], tables());
  assert.ok(u.route === 'unknown' && /list, create-scratch/.test(u.error) && /spawn/.test(u.error) && /peers/.test(u.error), JSON.stringify(u));
  assert.deepEqual(routeInvocation(['workspace'], tables()), { route: 'noun-help', noun: 'workspace' });
  assert.deepEqual(routeInvocation(['workspace', '--help'], tables()), { route: 'noun-help', noun: 'workspace' });
  assert.deepEqual(routeInvocation([], tables()), { route: 'none' });
});

test('`<noun> --help` lists the registry verbs, then the verbs that still run the older way', () => {
  const page = renderDispatchNounHelp('workspace', tables()) ?? '';
  assert.match(page, /archive/);
  assert.match(page, /Also \(run the older way[^)]*\): [^\n]*spawn[^\n]*peers/);
  assert.equal(renderDispatchNounHelp('ticket', tables({ registry: R904 })), undefined, 'a route-only noun page is the CLI\'s own');
});

test('routeProblems: the real tables agree; a route that collides with a registry entry is RED unless it is overRegistry', () => {
  assert.deepEqual(routeProblems({ registry: R904, routes: {} }), []);
  assert.deepEqual(routeProblems({ registry: R904, routes: ROUTES }), []);
  assert.deepEqual(routeProblems({ registry: CLI_REGISTRY, routes: { ...ROUTES, ...OVER } }), []);
  // a route into `workspace rename` is unreachable (the registry wins) unless it says the spelling is its own
  assert.match(routeProblems({ registry: R904, routes: { ...ROUTES, rename: A('workspace', 'rename') } }).join(), /route rename → `workspace rename` collides with a CLI_REGISTRY entry/);
  assert.deepEqual(routeProblems({ registry: R904, routes: { ...ROUTES, ...OVER } }), []);
  // a verb name that is also a grammar noun, and a route into a noun `orchestra --help` cannot list
  assert.match(routeProblems({ registry: R904, routes: { workspace: A('agent', 'x') } }).join(), /also a grammar noun/);
  assert.match(routeProblems({ registry: R904, routes: { zap: A('nonoun', 'x') } }).join(), /no NOUN_HELP line/);
});

test('a route covers no host method: dropping the entry of a method an old verb serves (addRepo ← add-repo) is RED — there is no pending list (#903)', () => {
  const real = { hostMethods: HOST_API_METHODS, pushSubscriptions: HOST_PUSH_SUBSCRIPTIONS, registry: CLI_REGISTRY };
  assert.deepEqual(registryProblems(real), []);
  const dropped = registryProblems({ ...real, registry: CLI_REGISTRY.filter((e) => e.method !== 'addRepo') });
  assert.ok(dropped.some((x) => x.includes('addRepo') && /no CLI_REGISTRY entry/.test(x)), dropped.join('\n'));
});

// #905: the REAL tables (src/shared/cli-verb-routes.ts × the registry as it is now) agree; an old name is `renamed`, the grammar spelling reaches its case (or the registry).
test('#905 real tables: routeProblems is empty; every old name is refused; the five overRegistry spellings run their case, the rest of the registry is served by /call', async () => {
  const { VERB_ROUTES } = await import('./cli-verb-routes.ts');
  const real: DispatchTables = { registry: CLI_REGISTRY, routes: VERB_ROUTES, legacyCommands: new Set(['run', 'fanout', 'browser']) };
  assert.deepEqual(routeProblems(real), []);
  for (const old of Object.keys(VERB_ROUTES)) assert.equal(routeInvocation([old, 'x'], real).route, 'renamed', old);
  assert.deepEqual(routeInvocation(['workspace', 'rename', 'br', 'new'], real), { route: 'legacy', argv: ['rename', 'br', 'new'] });
  assert.deepEqual(routeInvocation(['repo', 'add', '/p'], real), { route: 'legacy', argv: ['add-repo', '/p'] });
  assert.deepEqual(routeInvocation(['account', 'migrate', 'w', 'a'], real), { route: 'legacy', argv: ['migrate-account', 'w', 'a'] });
  assert.equal(routeInvocation(['workspace', 'archive', 'w'], real).route, 'registry');
  assert.deepEqual(routeInvocation(['workspace', 'spawn', 'x'], real), { route: 'legacy', argv: ['spawn', 'x'] });
});
