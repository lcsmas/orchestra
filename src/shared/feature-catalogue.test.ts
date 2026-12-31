// #1045 — criterion 6: every host method, frontend method, CLI verb and phone / Slack operation belongs to a feature (or is declared plumbing).
// The member lists are read from the code that serves them, so a new one turns this red until the catalogue names it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FEATURE_CATALOGUE, PLUMBING_PARTS, partOf, unattachedMembers, type FeatureSurface } from './feature-catalogue.ts';
import { FRONTEND_ONLY_API_METHODS, HOST_API_METHODS } from './host-api-split.ts';
import { CLI_REGISTRY } from './cli-registry.ts';
import { VERB_ROUTES } from './cli-verb-routes.ts';
import { COMMANDS } from '../cli/help.ts';

const src = path.resolve(import.meta.dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(src, file), 'utf8');
const found = (text: string, re: RegExp): string[] => [...new Set([...text.matchAll(re)].map((m) => m[1]))];
/** The text of one `case '<name>':` block of the CLI's verb switch. */
const caseBlock = (name: string): string => {
  const index = read('cli/index.ts');
  const main = index.slice(index.indexOf('async function main('));
  const at = main.indexOf(`\n    case '${name}':`);
  assert.ok(at > 0, `no case '${name}' in cli/index.ts`);
  const next = main.slice(at + 1).search(/\n {4}(case '|default:)/);
  return main.slice(at, at + 1 + next);
};

/** The verbs of the commands the registry and the routes do not list, read from the parsers that run them. */
function legacyVerbs(): Record<string, string[]> {
  return {
    fanout: [
      ...found(caseBlock('fanout'), /args\[0\] === '([a-z][a-z-]*)'/g),
      ...found(read('cli/fanout-state.ts'), /sub === '([a-z][a-z-]*)'/g),
      ...found(read('cli/fanout-open.ts'), /args\[0\] === '([a-z][a-z-]*)'/g),
    ],
    run: found(caseBlock('run'), /sub [!=]== '([a-z][a-z-]*)'/g),
    gate: found(read('cli/bus-verbs.ts').slice(read('cli/bus-verbs.ts').indexOf('function verbGate(')).split('\n}\n')[0], /sub === '([a-z][a-z-]*)'/g),
    slack: [...found(caseBlock('slack'), /args\[0\] === '([a-z][a-z-]*)'/g), 'read'],
    hostd: found(read('cli/hostd-cmd.ts'), /case '([a-z][a-z-]*)':/g),
    settings: found(read('cli/settings-cmd.ts'), /verb === '([a-z][a-z-]*)'/g).filter((v) => v !== 'help' && v !== 'clear-base-url'), // that one is `account`'s, below
    account: [...found(read('cli/accounts-cmd.ts'), /^ {2}'?([a-z][a-z-]*)(?: [a-z-]+)?'?: \{ value:/gm).filter((v) => v !== 'repos'), 'clear-base-url'],
    repo: found(read('cli/accounts-cmd.ts'), /^ {2}'repos ([a-z-]+)': \{ value:/gm),
    ticket: found(caseBlock('linear'), /case '([a-z][a-z-]*)':/g).filter((v) => v !== 'linear'),
  };
}

function cliVerbs(): string[] {
  const legacy = legacyVerbs();
  for (const [noun, verbs] of Object.entries(legacy)) assert.ok(verbs.length >= 2, `parsed ${verbs.length} verbs of \`${noun}\` — parser broken?`);
  const routed = Object.values(VERB_ROUTES).filter((r) => r.verb !== '*').map((r) => `${r.noun} ${r.verb}`);
  // every top-level command of the switch: a grammar route, a noun with verbs above, the browser pass-through, or a single word
  const rest = COMMANDS.map((c) => c.name).filter((n) => !VERB_ROUTES[n] && !(n in legacy) && n !== 'bus-status');
  return [...new Set([
    ...CLI_REGISTRY.map((e) => `${e.noun} ${e.verb}`),
    ...routed,
    ...Object.entries(legacy).flatMap(([noun, verbs]) => verbs.map((v) => `${noun} ${v}`)),
    ...rest.flatMap((n) => (n === 'browser' ? ['browser *'] : n === 'feature' ? ['feature report', 'feature import'] : [n])),
    'log calls', 'agent wait',
  ])];
}

const members = (): { surface: FeatureSurface; name: string }[] => [
  ...HOST_API_METHODS.map((name) => ({ surface: 'host' as const, name })),
  ...FRONTEND_ONLY_API_METHODS.map((name) => ({ surface: 'frontend' as const, name })),
  ...cliVerbs().map((name) => ({ surface: 'cli' as const, name })),
  ...found(read('main/acces-mobile-routes.ts'), /'(\/mobile\/[a-z-]+)'/g).map((name) => ({ surface: 'phone' as const, name })),
  ...found(read('main/slack-routes.ts'), /case '(\/slack\/[a-z-]+)'/g).map((name) => ({ surface: 'slack' as const, name })),
];

test('6. every host method, frontend method, CLI verb and phone / Slack operation belongs to a feature or is plumbing', () => {
  const all = members();
  assert.ok(all.filter((m) => m.surface === 'phone').length >= 16 && all.filter((m) => m.surface === 'slack').length >= 10, 'route parser broken?');
  assert.deepEqual(unattachedMembers(all), []);
  // and one that the catalogue does not name is reported, on every surface
  const invented = (['host', 'frontend', 'cli', 'phone', 'slack'] as const).map((surface) => ({ surface, name: `invented-${surface}` }));
  assert.deepEqual(unattachedMembers([...all, ...invented]), invented.map((m) => `${m.surface} ${m.name}`));
});

test('the catalogue names only real members, each once', () => {
  const real = new Set(members().map((m) => `${m.surface} ${m.name}`));
  // synthetic: `fanout run` with --not-before / --after-closed
  real.add('cli fanout run-deferred');
  real.add('frontend jumpPalette'); // synthetic: a window gesture that calls no method
  const declared = [...FEATURE_CATALOGUE.flatMap((f) => f.parts), ...PLUMBING_PARTS].map((p) => `${p.surface} ${p.name}`);
  assert.deepEqual(declared.filter((d) => !real.has(d)), []);
  assert.deepEqual(declared.filter((d, i) => declared.indexOf(d) !== i), []);
});

test('56 features; a mécanisme has no `act` part; filets de sécurité are mécanismes', () => {
  assert.equal(FEATURE_CATALOGUE.length, 56);
  assert.equal(new Set(FEATURE_CATALOGUE.map((f) => f.id)).size, 56);
  assert.equal(FEATURE_CATALOGUE.filter((f) => f.mechanism).length, 11);
  assert.equal(FEATURE_CATALOGUE.filter((f) => f.safetyNet).length, 4);
  for (const f of FEATURE_CATALOGUE.filter((x) => x.mechanism)) assert.deepEqual(f.parts.filter((p) => p.kind === 'act'), [], f.id);
  assert.ok(FEATURE_CATALOGUE.filter((f) => f.safetyNet).every((f) => f.mechanism));
});

test('partOf: act, background, plumbing and unknown', () => {
  assert.deepEqual(partOf('phone', '/mobile/send'), { feature: 'send-message', part: '/mobile/send', kind: 'act' });
  assert.deepEqual(partOf('slack', '/slack/start'), { feature: 'create-workspace', part: '/slack/start', kind: 'act' });
  assert.equal(partOf('host', 'agentSdkRewindPreview')?.kind, 'background');
  assert.equal(partOf('host', 'listWorkspaces')?.kind, 'plumbing');
  assert.equal(partOf('cli', 'nothing here'), undefined);
});
