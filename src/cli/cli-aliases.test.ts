// #902 (spec #890, ADR 0016) — one test per acceptance criterion, driving the BUILT CLI the way an agent calls it:
//  1. every old verb runs unchanged with the stderr hint, its counter in `bus-status` moves by one per call;
//  2. the old names are absent from `orchestra --help`;
//  3. the grep gate: no generated hook, bundled skill text or startup notice calls an old name;
//  4. must-FAIL mutant: scripts/cli-aliases-mutants.mjs (`pnpm run test:cli-aliases-mutants`) runs this file with the counter not incremented → test 1 goes red.
// The host is a stub socket serving the PRODUCT's own counter module (`dispatchAliasCall` / `aliasCallsView`, src/main/cli-alias-host.ts) on the routes
// hooks-server.ts wires to it (pinned by the last test): Electron cannot start under `node --test`.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CLI_ALIASES, GRAMMAR_NOTICE, aliasHint, newFormOf } from '../shared/cli-aliases.ts';
import { aliasCallsView, dispatchAliasCall } from '../main/cli-alias-host.ts';
import { CLI_REGISTRY } from '../shared/cli-registry.ts';
import { routeInvocation } from '../shared/cli-dispatch.ts';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const CLI = path.join(repo, 'dist-electron', 'cli.js');
const needsBuild = { skip: fs.existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-aliases-'));
const sock = path.join(home, 'h.sock');
process.env.ORCHESTRA_HOME = home; // the counter module reads it at call time
const routesSeen: string[] = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const msg = JSON.parse(raw || '{}') as Record<string, unknown>;
    routesSeen.push(req.url ?? '');
    let reply: unknown = {};
    if (req.url === '/aliasCall') reply = dispatchAliasCall(msg);
    else if (req.url === '/addRepo') reply = { ok: true, repo: { path: '/x/y', name: 'y', defaultBranch: 'main' } };
    else if (req.url === '/rename') reply = { ok: true, branch: 'b' };
    else if (req.url === '/busStatus') reply = { ok: true, counters: [], displayRunId: msg.runId, runExists: true, busAvailable: true, aliasCalls: aliasCallsView() };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
});
const listening = needsBuild.skip ? Promise.resolve() : new Promise<void>((r) => server.listen(sock, r));
after(() => { server.closeAllConnections(); server.close(); fs.rmSync(home, { recursive: true, force: true }); });

interface Out { code: number; stdout: string; stderr: string; routes: string[] }
async function cli(args: string[]): Promise<Out> {
  await listening;
  const start = routesSeen.length;
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, ORCHESTRA_HOME: home, ORCHESTRA_SOCK: sock, ORCHESTRA_NO_AUTOSTART: '1' };
  try {
    const r = await run(process.execPath, [CLI, ...args], { env, timeout: 20000 });
    return { code: 0, stdout: r.stdout, stderr: r.stderr, routes: routesSeen.slice(start) };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof x.code === 'number' ? x.code : -1, stdout: x.stdout ?? '', stderr: x.stderr ?? '', routes: routesSeen.slice(start) };
  }
}
/** The counters `orchestra bus status` prints, by old name (read with the NEW spelling, which counts nothing). */
async function counters(): Promise<Record<string, number>> {
  const r = await cli(['bus', 'status', '--run', 'r1']);
  assert.equal(r.code, 0, r.stderr);
  const line = r.stdout.split('\n').find((l) => l.startsWith('old verb names:'));
  assert.ok(line, `bus-status prints the old verb names line:\n${r.stdout}`);
  return Object.fromEntries([...line.matchAll(/([a-z-]+) ×(\d+)/g)].map((m) => [m[1], Number(m[2])]));
}
/** Arguments that make each verb a harmless no-op against the stub host. */
const ARGS: Record<string, string[]> = { 'bus-status': ['--run', 'r1'], 'add-repo': ['/x/y'], rename: ['ws-1', 'b'] };
/** Verbs whose new spelling is served by #904's registry (another code path): the old name must still print ITS OWN output, byte for byte. */
const LEGACY_STDOUT: Record<string, string> = { 'add-repo': 'Added repo y (main) at /x/y\n', rename: 'Renamed to b\n' };
const argsOf = (old: string): string[] => ARGS[old] ?? [];
const OLD = Object.keys(CLI_ALIASES);
const grammarOf = (old: string): string[] => {
  const a = CLI_ALIASES[old];
  return a.verb === '*' ? [a.noun] : [a.noun, a.verb];
};
const noHint = (s: string): string => s.split('\n').filter((l) => !l.startsWith('renamed: use ')).join('\n');
/** `bus-status` prints the live counter, which differs between two reads by construction. */
const noCounter = (s: string): string => s.split('\n').filter((l) => !l.startsWith('old verb names:')).join('\n');

test('1. every old verb runs unchanged with the stderr hint; its counter in bus-status moves by one per call', needsBuild, async () => {
  assert.ok(OLD.length >= 25, `${OLD.length} old verbs`);
  assert.deepEqual(await counters(), {}, 'nothing counted yet');
  const first: Record<string, Out> = {};
  for (const old of OLD) first[old] = await cli([old, ...argsOf(old)]);
  assert.deepEqual(await counters(), Object.fromEntries(OLD.map((o) => [o, 1])), 'one call each → 1 each');
  const second: Record<string, Out> = {};
  const viaGrammar: Record<string, Out> = {};
  for (const old of OLD) {
    second[old] = await cli([old, ...argsOf(old)]);
    viaGrammar[old] = await cli([...grammarOf(old), ...argsOf(old)]); // the new spelling: same verb, no hint, no count
  }
  assert.deepEqual(await counters(), Object.fromEntries(OLD.map((o) => [o, 2])), 'a second call each → 2 each; the grammar spelling counted nothing');
  for (const old of OLD) {
    const hint = aliasHint(old, argsOf(old));
    assert.match(hint, /^renamed: use orchestra [a-z]+ [a-z<>-]+ — the old name stops working on 2026-12-21$/, old);
    for (const r of [first[old], second[old]]) assert.ok(r.stderr.split('\n').includes(hint), `${old}: stderr carries "${hint}":\n${r.stderr}`);
    const g = viaGrammar[old];
    assert.ok(!g.stderr.includes('renamed:'), `${old}: the grammar spelling prints no hint`);
    // a spelling #904's registry owns (`ticket list`, `repo list`) is the generated `/call` route, unlike the old name's own code: only the hint + counter are compared there
    if (routeInvocation([...grammarOf(old), ...argsOf(old)], { registry: CLI_REGISTRY, aliases: CLI_ALIASES }).route !== 'legacy') {
      // the old name ran its OWN code (never /call), whatever the registry does for the new spelling — and prints what it always printed
      for (const r of [first[old], second[old]]) assert.ok(!r.routes.includes('/call'), `${old}: ran the legacy code, not /call (${r.routes.join(',')})`);
      if (LEGACY_STDOUT[old] !== undefined) for (const r of [first[old], second[old]]) assert.equal(r.stdout, LEGACY_STDOUT[old], `${old}: unchanged stdout`);
      continue;
    }
    // « unchanged »: the same exit, stdout and stderr (minus the hint) and the same host routes as the grammar spelling
    assert.equal(first[old].code, g.code, `${old}: exit`);
    assert.equal(noCounter(first[old].stdout), noCounter(g.stdout), `${old}: stdout`);
    assert.equal(noHint(first[old].stderr), g.stderr, `${old}: stderr minus the hint`);
    assert.deepEqual(first[old].routes.filter((r) => r !== '/aliasCall'), g.routes, `${old}: same host routes`);
    assert.equal(first[old].routes.filter((r) => r === '/aliasCall').length, 1, `${old}: announced to the host exactly once`);
  }
  assert.equal(newFormOf('linear', ['add']), 'orchestra ticket add');
});

test('2. old names are absent from `orchestra --help`', needsBuild, async () => {
  const before = await counters();
  const r = await cli(['--help']);
  assert.equal(r.code, 0);
  const rows = r.stdout.split('\n').filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim());
  assert.ok(rows.length >= 15, `${rows.length} command rows parsed`);
  for (const old of OLD) {
    assert.ok(!rows.some((row) => row === old || row.startsWith(`${old} `)), `\`${old}\` is a row of --help`);
    assert.ok(!new RegExp(`orchestra ${old}(?![\\w-])`).test(r.stdout), `\`orchestra ${old}\` is named in --help`);
  }
  for (const grammar of ['workspace spawn', 'bus send', 'bus status', 'agent restart', 'ticket <verb>', 'account migrate']) assert.ok(rows.some((row) => row.startsWith(`${grammar} `)), `--help lists ${grammar}`);
  assert.match(r.stdout, /usage: orchestra <noun> <verb>/);
  // a noun page lists its verbs; a help request on an old name is not a call (nothing counted, nothing run)
  const noun = await cli(['workspace', '--help']);
  assert.equal(noun.code, 0);
  assert.match(noun.stdout, /Also \(run the older way[^\n]*\bspawn\b/);
  const oldHelp = await cli(['spawn', '--help']);
  assert.equal(oldHelp.code, 0);
  assert.ok(oldHelp.stdout.startsWith('usage: orchestra workspace spawn'), oldHelp.stdout.slice(0, 80));
  assert.ok(!oldHelp.stderr.includes('renamed:') && oldHelp.routes.length === 0, 'asking for help runs nothing');
  assert.deepEqual(await counters(), before, 'help requests moved no counter');
  const bad = await cli(['bus', 'bogus']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /unknown verb "bogus"/);
  assert.match(bad.stderr, /send/, 'the refusal lists the verbs the noun still serves the older way');
});

const GATE = path.join(repo, 'scripts', 'check-no-old-verbs-in-generated.mjs');
const gate = (root: string): { code: number; out: string } => {
  try {
    return { code: 0, out: execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', GATE, '--root', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string };
    return { code: x.status ?? -1, out: `${x.stdout ?? ''}${x.stderr ?? ''}` };
  }
};
/** A scratch copy of the files the gate reads, so a planted old name can be tried without touching the tree. */
function gateTree(mutate: (rel: string, text: string) => string): string {
  const dir = fs.mkdtempSync(path.join(home, 'gate-'));
  const rels = ['src/shared/cli-aliases.ts', 'src/main/workspaces.ts', ...['bloc-html-instruction', 'bus-switches', 'browser-skill', 'fanout-implementer-skill', 'fanout-reviewer-skill', 'fanout-run-skill', 'loop-member-skills', 'verified-fanout-skill', 'verified-fanout-files', 'fanout-loop-roles', 'fanout-implementer-brief', 'fanout-loop-live-fleet', 'peer-messages'].map((n) => `src/shared/${n}.ts`),
    ...fs.readdirSync(path.join(repo, 'src/shared/verified-fanout-refs')).map((n) => `src/shared/verified-fanout-refs/${n}`)];
  for (const rel of rels) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), mutate(rel, fs.readFileSync(path.join(repo, rel), 'utf8')));
  }
  return dir;
}

test('3. grep gate: no generated hook, bundled skill text or startup notice calls an old name', () => {
  const real = gate(repo);
  assert.equal(real.code, 0, real.out);
  assert.match(real.out, /none called/);
  // the gate can fail: an old name planted in a hook script, a skill reference, and the notice's removal are each caught, by file:line
  const inHook = gate(gateTree((rel, t) => (rel === 'src/main/workspaces.ts' ? t.replace('orchestra bus send --type status', 'orchestra send --type status') : t)));
  assert.equal(inHook.code, 1);
  assert.match(inHook.out, /src\/main\/workspaces\.ts:\d+: `orchestra send`/);
  const inSkill = gate(gateTree((rel, t) => (rel.endsWith('fleet-bus.md') ? `${t}\nthen run \`orchestra check\`\n` : t)));
  assert.equal(inSkill.code, 1);
  assert.match(inSkill.out, /fleet-bus\.md:\d+: `orchestra check`/);
  const noNotice = gate(gateTree((rel, t) => (rel === 'src/main/workspaces.ts' ? t.replace("echo '${GRAMMAR_NOTICE}'", '') : t)));
  assert.equal(noNotice.code, 1);
  assert.match(noNotice.out, /does not print GRAMMAR_NOTICE/);
  // the startup notice a session reads: the REAL script text of workspaces.ts, run by bash — it names the grammar with and without a switch file
  const src = fs.readFileSync(path.join(repo, 'src/main/workspaces.ts'), 'utf8');
  const at = src.indexOf('const BUS_SWITCHES_INSTRUCTION_SCRIPT = `');
  const body = src.slice(at + 'const BUS_SWITCHES_INSTRUCTION_SCRIPT = `'.length, src.indexOf('`;', at));
  const script = new Function('GRAMMAR_NOTICE', `return \`${body}\`;`)(GRAMMAR_NOTICE) as string;
  const wt = fs.mkdtempSync(path.join(home, 'wt-'));
  const printed = execFileSync('bash', ['-c', script], { env: { PATH: process.env.PATH, ORCHESTRA_WORKTREE: wt }, encoding: 'utf8' });
  assert.match(printed, /driven by `orchestra <noun> <verb>`/);
  assert.match(printed, /see `orchestra --help`/);
});

test('the host wires the counter: /aliasCall → dispatchAliasCall, /busStatus carries aliasCalls (hooks-server.ts cannot start under node --test)', () => {
  const hs = fs.readFileSync(path.join(repo, 'src/main/hooks-server.ts'), 'utf8');
  assert.match(hs, /route === '\/aliasCall'\)[\s\S]{0,300}send\(200, dispatchAliasCall\(msg\)\)/);
  assert.match(hs, /aliasCalls: aliasCallsView\(\)/);
  assert.deepEqual(dispatchAliasCall({ name: 'not-a-verb' }), { ok: false, error: 'not an old verb name' });
});
