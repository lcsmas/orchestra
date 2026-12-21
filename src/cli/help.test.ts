import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS, displayName, overview, suggest, wantsCommandHelp } from './help.ts';
import { ROUTE_NOUNS, VERB_ROUTES, isRoutedVerb } from '../shared/cli-verb-routes.ts';
import { CLI_REGISTRY, type CliRegistryEntry } from '../shared/cli-registry.ts';

/** The `usage:` head of a command: its grammar form (#902); a `*` verb (ticket/account/repo) carries its sub-verb after the noun. */
const usageHead = (name: string): string => (VERB_ROUTES[name]?.verb === '*' ? VERB_ROUTES[name].noun : displayName(name));

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, '..', '..', 'dist-electron', 'cli.js');
const needsBuild = {
  skip: existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`',
};

/** Top-level verbs dispatched by main(): the 4-space-indented `case` labels. */
function dispatchedVerbs(): string[] {
  const src = readFileSync(path.join(here, 'index.ts'), 'utf8');
  const body = src.slice(src.indexOf('async function main('));
  return [...body.matchAll(/^ {4}case '([a-z-]+)':/gm)].map((m) => m[1]);
}

test('every dispatched verb has a help entry, and every entry is dispatched', () => {
  const verbs = dispatchedVerbs();
  assert.ok(verbs.length >= 25, `parsed only ${verbs.length} verbs — parser broken?`);
  const documented = COMMANDS.map((c) => c.name);
  assert.deepEqual([...verbs].sort(), [...documented].sort());
});

test('each detail starts with its own usage line', () => {
  for (const c of COMMANDS) assert.ok(c.detail.startsWith(`usage: orchestra ${usageHead(c.name)}`), c.name);
});

test('help flag is honoured only at the head, never inside free text', () => {
  assert.equal(wantsCommandHelp(['--help']), true);
  assert.equal(wantsCommandHelp(['-h']), true);
  assert.equal(wantsCommandHelp(['open', '--help']), true);
  assert.equal(wantsCommandHelp(['some-id', 'see', '--help']), false);
  assert.equal(wantsCommandHelp(['working', '--help']), false);
  assert.equal(wantsCommandHelp([]), false);
});

test('#228 `restart` help no longer says terminal vs structured', () => {
  const c = COMMANDS.find((x) => x.name === 'restart');
  assert.ok(c, 'restart has a help entry');
  assert.doesNotMatch(`${c.summary}\n${c.detail}`, /terminal|structured/i);
  assert.match(c.detail, /--fresh/, 'the --fresh flag stays documented');
});

test('typo suggestions', () => {
  assert.deepEqual(suggest('sttaus')[0], 'workspace status');
  assert.ok(suggest('verify').includes('workspace verify-landed'));
  assert.deepEqual(suggest('zzzzzzzz'), []);
});

function run(args: string[]): { code: number; stdout: string; stderr: string; home: string } {
  // Isolated home + dead socket: any verb that ACTS (socket or bus write) fails
  // or leaves a trace under `home`, instead of touching real state.
  const home = mkdtempSync(path.join(os.tmpdir(), 'orch-help-'));
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    ORCHESTRA_HOME: home,
    ORCHESTRA_SOCK: path.join(home, 'no.sock'),
    ORCHESTRA_WS_ID: 'help-test-ws',
    ORCHESTRA_RUN_ID: 'help-test-run',
  };
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, stdout, stderr: '', home };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { code: err.status ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', home };
  }
}

test('control: a verb that acts fails against the dead socket', needsBuild, () => {
  const r = run(['workspace', 'status', 'hello']);
  rmSync(r.home, { recursive: true, force: true });
  assert.notEqual(r.code, 0, 'rig broken: status reached a live socket');
});

test('`<cmd> --help` prints that command\'s help and does nothing else', needsBuild, () => {
  for (const c of COMMANDS) {
    for (const flag of ['--help', '-h']) {
      const star = VERB_ROUTES[c.name]?.verb === '*'; // a `*` route keeps its own sub-verb: `ticket add`, `account list`
      const r = run([...(star ? [VERB_ROUTES[c.name].noun, c.name === 'linear' ? 'add' : 'list'] : displayName(c.name).split(' ')), flag]);
      const trace = readdirSync(r.home);
      rmSync(r.home, { recursive: true, force: true });
      assert.equal(r.code, 0, `${c.name} ${flag}: rc=${r.code} stderr=${r.stderr}`);
      assert.ok(r.stdout.startsWith(`usage: orchestra ${usageHead(c.name)}`), `${c.name} ${flag}: ${r.stdout}`);
      assert.deepEqual(trace, [], `${c.name} ${flag} wrote state: ${trace.join(',')}`);
    }
  }
});

test('`help <cmd>` and subcommand `--help`', needsBuild, () => {
  for (const args of [['help', 'bus', 'send'], ['gate', 'open', '--help'], ['ticket', 'add', '-h']]) {
    const r = run(args);
    rmSync(r.home, { recursive: true, force: true });
    assert.equal(r.code, 0, args.join(' '));
    assert.match(r.stdout, /^usage: orchestra (bus send|gate|ticket)/, args.join(' '));
  }
});

test('overview is grouped and lists every command', needsBuild, () => {
  const r = run(['--help']);
  rmSync(r.home, { recursive: true, force: true });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^Fleet bus:$/m);
  for (const c of COMMANDS.filter((x) => !['login-url'].includes(x.name))) assert.match(r.stdout, new RegExp(`^  ${displayName(c.name)} `, 'm'), c.name);
});

test('unknown command suggests and exits 1', needsBuild, () => {
  const r = run(['sttaus']);
  rmSync(r.home, { recursive: true, force: true });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /did you mean: workspace status/);
  const h = run(['help', 'sttaus']);
  rmSync(h.home, { recursive: true, force: true });
  assert.equal(h.code, 1);
  assert.match(h.stderr, /did you mean: workspace status/);
});

test('#378 `orchestra read` is retired: an unknown command, no help entry, nothing sent to the socket', needsBuild, () => {
  assert.equal(COMMANDS.some((c) => c.name === 'read'), false, 'no help entry for `read`');
  for (const args of [['read', 'some-id'], ['read', 'some-id', '--lines', '5']]) {
    const r = run(args);
    const trace = readdirSync(r.home);
    rmSync(r.home, { recursive: true, force: true });
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.stderr, /unknown command: read\b/, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /run 'orchestra --help'/);
    assert.deepEqual(trace, [], 'nothing was written');
  }
  // control: a surviving workspace verb still dispatches (it reaches the dead socket instead of "unknown command")
  const peers = run(['workspace', 'peers']);
  rmSync(peers.home, { recursive: true, force: true });
  assert.notEqual(peers.code, 0, 'peers cannot reach the dead socket');
  assert.doesNotMatch(peers.stderr, /unknown command/);
});

// #935 — the `nouns:` line of `orchestra --help` is GENERATED (registry ∪ alias nouns ∪ the verbs that are their own noun), never hand-written.
const nounsLineOf = (help: string): string[] => {
  const line = help.split('\n').find((l) => l.startsWith('nouns: '));
  assert.ok(line, 'no `nouns:` line in the help');
  return line.slice('nouns: '.length).split(', ');
};

test('#935: the nouns: line names every registry noun exactly once (and every alias noun, and every verb that is its own noun)', () => {
  const nouns = nounsLineOf(overview());
  assert.equal(new Set(nouns).size, nouns.length, `a noun is listed twice: ${nouns.join(', ')}`);
  const registryNouns = [...new Set(CLI_REGISTRY.map((e) => e.noun)), 'log'];
  for (const n of registryNouns) assert.ok(nouns.includes(n), `registry noun "${n}" missing from the nouns: line (${nouns.join(', ')})`);
  for (const n of ROUTE_NOUNS) assert.ok(nouns.includes(n), `alias noun "${n}" missing`);
  for (const c of COMMANDS.filter((x) => !isRoutedVerb(x.name) && !x.summary.startsWith('Removed') && x.name !== 'login-url')) assert.ok(nouns.includes(c.name), `own-noun verb "${c.name}" missing`);
});

test('#935: a noun added to the registry shows up in the line with no edit to help.ts (generated, not hand-written)', () => {
  const extra: CliRegistryEntry = { ...CLI_REGISTRY[0], noun: 'zz-new-noun', verb: 'x' };
  assert.ok(nounsLineOf(overview([...CLI_REGISTRY, extra])).includes('zz-new-noun'));
  assert.ok(!nounsLineOf(overview()).includes('zz-new-noun'));
});

test('#935: the built `orchestra --help` carries the same complete line', needsBuild, () => {
  const out = execFileSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', env: { ...process.env, ORCHESTRA_HOME: mkdtempSync(path.join(os.tmpdir(), 'help-935-')) } });
  const nouns = nounsLineOf(out);
  for (const n of ['settings', 'review', 'resources', 'insights', 'sandbox', 'app', 'log', 'watch']) assert.ok(nouns.includes(n), `${n} missing from the built help's nouns: line`);
});
