// `orchestra <noun> --help` lists EVERY verb the noun runs, and `<noun> <verb> --help` never runs the verb: a new command cannot be left out of the help.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_REGISTRY, type CliRegistryEntry } from '../shared/cli-registry.ts';
import { verbsOfNoun, type DispatchTables } from '../shared/cli-dispatch.ts';
import { SETTINGS_FRONT_VERBS } from '../shared/cli-registry-settings.ts';
import { VERB_ROUTES } from '../shared/cli-verb-routes.ts';
import { ACCOUNT_VERBS, REPO_VERBS } from './accounts-cmd.ts';
import { nounPage } from './help.ts';

const here = import.meta.dirname;
const CLI = path.resolve(here, '../../dist-electron/cli.js');
const read = (f: string): string => fs.readFileSync(path.join(here, f), 'utf8');
const TABLES: DispatchTables = { registry: CLI_REGISTRY, routes: VERB_ROUTES };

/** Hook plumbing and help aliases: run by Orchestra itself, not commands to advertise. */
const INTERNAL = new Set(['fanout subagent-model-refused', 'fanout seat-help', 'fanout park-help', 'fanout loop-help']);

/** The verbs a hand-written `case '<noun>':` of main() compares its first word to. */
function switchVerbs(noun: string): string[] {
  const src = read('index.ts');
  const from = src.indexOf(`\n    case '${noun}': {`);
  assert.ok(from > 0, `case '${noun}' not found`);
  const next = src.slice(from + 1).search(/\n    (?:case '|default:)/);
  return [...src.slice(from, from + 1 + next).matchAll(/\b(?:args\[0\]|sub) [!=]== '([a-z][a-z-]*)'/g)].map((m) => m[1]);
}

/** noun → every verb it runs, whatever runs it. */
function allVerbs(t: DispatchTables = TABLES): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (noun: string, verbs: string[]): void => void out.set(noun, new Set([...(out.get(noun) ?? []), ...verbs.filter((v) => !INTERNAL.has(`${noun} ${v}`))]));
  for (const noun of new Set([...t.registry.map((e) => e.noun), ...Object.values(t.routes).map((r) => r.noun)])) add(noun, verbsOfNoun(noun, t).map((v) => v.verb));
  add('settings', [...SETTINGS_FRONT_VERBS.map((v) => v.verb), 'clear']);
  add('account', [...ACCOUNT_VERBS]);
  add('repo', [...REPO_VERBS]);
  for (const noun of ['slack', 'run', 'fanout']) add(noun, switchVerbs(noun));
  add('fanout', [...read('fanout-state.ts').matchAll(/\bsub === '([a-z][a-z-]*)'/g)].map((m) => m[1]));
  add('hostd', [...read('hostd-cmd.ts').matchAll(/^ {4}case '([a-z][a-z-]*)':/gm)].map((m) => m[1]));
  add('feature', [...read('feature-cmd.ts').matchAll(/\bverb [!=]== '([a-z][a-z-]*)'/g)].map((m) => m[1]));
  return out;
}

const missing = (page: string, verbs: Iterable<string>): string[] => [...verbs].filter((v) => !new RegExp(`(^|[^\\w-])${v}(?![\\w-])`, 'm').test(page));

function sandbox() {
  assert.ok(fs.existsSync(CLI), 'dist-electron/cli.js missing — run `pnpm run build:cli`');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'help-complete-'));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ORCHESTRA_HOME: home, ORCHESTRA_SOCK: path.join(home, 'no.sock') };
  const close = (): string[] => { const trace = fs.readdirSync(home); fs.rmSync(home, { recursive: true, force: true }); return trace; };
  return { env, close };
}

function run(...argv: string[]) {
  const s = sandbox();
  const r = spawnSync(process.execPath, [CLI, ...argv], { env: s.env, encoding: 'utf8', input: '', timeout: 30_000 });
  return { ...r, trace: s.close() };
}

const runAsync = (...argv: string[]): Promise<{ status: number; stdout: string; stderr: string; trace: string[] }> => new Promise((done) => {
  const s = sandbox();
  const child = execFile(process.execPath, [CLI, ...argv], { env: s.env, timeout: 30_000 }, (err, stdout, stderr) => done({ status: err ? Number(err.code ?? -1) || -1 : 0, stdout, stderr, trace: s.close() }));
  child.stdin?.end();
});

test('`<noun> --help` names every verb the noun runs — registry, routes, accounts, and the hand-written switches', () => {
  const all = allVerbs();
  for (const [noun, min] of [['slack', 7], ['run', 6], ['fanout', 12], ['hostd', 6], ['feature', 2], ['settings', 20]] as const) assert.ok((all.get(noun)?.size ?? 0) >= min, `${noun}: read only ${[...(all.get(noun) ?? [])]}`);
  for (const [noun, verbs] of all) {
    const r = run(noun, '--help');
    assert.equal(r.status, 0, `${noun}: ${r.stderr}`);
    assert.deepEqual(missing(r.stdout, verbs), [], `\`orchestra ${noun} --help\` does not name these verbs`);
    assert.equal(run('help', noun).stdout, r.stdout, `help ${noun}`);
  }
});

test('must-FAIL arm: a verb the page does not name is reported; a NEW registry verb is on its noun\'s page with no edit', () => {
  assert.deepEqual(missing(nounPage('run') ?? '', ['pause', 'zz-new']), ['zz-new']);
  for (const noun of ['run', 'settings', 'account', 'slack', 'gate']) {
    const extra: CliRegistryEntry = { ...CLI_REGISTRY[0], noun, verb: 'zz-new' };
    assert.deepEqual(missing(nounPage(noun, { ...TABLES, registry: [...CLI_REGISTRY, extra] }) ?? '', ['zz-new']), [], noun);
  }
});

test('`<noun> <verb> --help` prints a help naming the verb and runs nothing, for every registry verb', async () => {
  const queue = [...CLI_REGISTRY];
  const one = async (e: CliRegistryEntry): Promise<void> => {
    const r = await runAsync(e.noun, e.verb, '--help');
    assert.equal(r.status, 0, `${e.noun} ${e.verb}: ${r.stderr}`);
    assert.deepEqual(missing(r.stdout, [e.verb]), [], `${e.noun} ${e.verb}: ${r.stdout}`);
    assert.deepEqual(r.trace, [], `${e.noun} ${e.verb} --help wrote state`);
  };
  await Promise.all(Array.from({ length: 6 }, async () => { for (let e = queue.shift(); e; e = queue.shift()) await one(e); }));
});

test('a secret argument is shown as --stdin, never as an argv word', () => {
  assert.match(run('account', 'set-api-key', '--help').stdout, /^usage: orchestra account set-api-key <account> --stdin/);
});
