// #905 (spec #890, ADR 0016) — one test per acceptance criterion; the old CLI verb names (#902's measured aliases) are gone:
//  1. the `bus status` old-name counter read just before the removal is kept as evidence, and `bus status` no longer prints a counter;
//  2. every old verb name is an unknown command whose error names the new form; the alias table, the hint and the counter are gone;
//  3. a grep gate finds no old-name call in src, scripts, skill texts or docs/codebase-map, with must-FAIL arms.
// Must-FAIL: scripts/old-names-removed-mutants.mjs (`pnpm run test:old-names-removed-mutants`) puts each removed piece back and the owning test goes red.
// The host is a stub socket recording every route the BUILT CLI calls (Electron cannot start under `node --test`).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { VERB_ROUTES } from '../shared/cli-verb-routes.ts';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const CLI = path.join(repo, 'dist-electron', 'cli.js');
const needsBuild = { skip: fs.existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'old-names-removed-'));
const sock = path.join(home, 'h.sock');
const routesSeen: string[] = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.setEncoding('utf8');
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const msg = JSON.parse(raw || '{}') as Record<string, unknown>;
    routesSeen.push(req.url ?? '');
    let reply: unknown = {};
    // a host from BEFORE #905 still answers `aliasCalls`: the CLI must not print it
    if (req.url === '/busStatus') reply = { ok: true, counters: [], displayRunId: msg.runId, runExists: true, busAvailable: true, aliasCalls: [{ name: 'check', count: 3, lastAt: 1 }] };
    else if (req.url === '/peers') reply = { ok: true, peers: [] };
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

/** The 27 old names and the form each error must name — frozen HERE, independent of the tables (a name dropped from a table fails the test). */
const OLD_TO_NEW: Record<string, string> = {
  spawn: 'orchestra workspace spawn', peers: 'orchestra workspace peers', whoami: 'orchestra workspace whoami', status: 'orchestra workspace status',
  rename: 'orchestra workspace rename', 'set-base': 'orchestra workspace set-base', 'set-repo': 'orchestra workspace set-repo', 'adopt-repo': 'orchestra workspace adopt-repo',
  attach: 'orchestra workspace attach', detach: 'orchestra workspace detach', delete: 'orchestra workspace delete', 'verify-landed': 'orchestra workspace verify-landed',
  'reload-skills': 'orchestra workspace reload-skills', restart: 'orchestra agent restart', handoff: 'orchestra agent handoff',
  send: 'orchestra bus send', check: 'orchestra bus check', ack: 'orchestra bus ack', ask: 'orchestra bus ask', token: 'orchestra bus token', message: 'orchestra bus message',
  'bus-status': 'orchestra bus status', linear: 'orchestra ticket <verb>', accounts: 'orchestra account <verb>', repos: 'orchestra repo <verb>',
  'add-repo': 'orchestra repo add', 'migrate-account': 'orchestra account migrate',
};

// ── 1 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('1. the old-name counter read just before the removal is kept as evidence; `bus status` prints no counter any more', needsBuild, async () => {
  // the read taken on 2026-12-21, just before the removal (pasted in the PR): the line `orchestra bus status` printed, verbatim
  const evidence = fs.readFileSync(path.join(repo, 'docs/evidence/905-old-name-counter.txt'), 'utf8');
  const line = evidence.split('\n').find((l) => l.startsWith('old verb names:'));
  assert.ok(line, `the evidence holds the counter line:\n${evidence}`);
  assert.match(line, /^old verb names: (none called|([a-z-]+ ×\d+ \(last \d{4}-\d{2}-\d{2}\)(, )?)+) — removable once (this reads )?zero for 14 days$/);
  assert.match(evidence, /read 2026-12-21/);
  // after the removal: the built `bus status`, against a host that still sends `aliasCalls`, prints no counter line…
  const r = await cli(['bus', 'status', '--run', 'r1']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!/old verb names|removable once/.test(r.stdout), `bus status still prints the counter:\n${r.stdout}`);
  // …and the host has no counter: no module, no route, no field
  assert.ok(!fs.existsSync(path.join(repo, 'src/main/cli-alias-host.ts')), 'the host counter module is gone');
  const hs = fs.readFileSync(path.join(repo, 'src/main/hooks-server.ts'), 'utf8');
  assert.ok(!/aliasCall|aliasCalls/.test(hs), 'hooks-server.ts has no /aliasCall route nor aliasCalls field');
});

// ── 2 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('2. every old verb name is an unknown command whose error names the new form; the alias table, the hint and the counter are gone', needsBuild, async () => {
  assert.deepEqual(Object.keys(VERB_ROUTES).sort(), Object.keys(OLD_TO_NEW).sort(), 'the route table lists exactly the 27 old names');
  for (const [old, form] of Object.entries(OLD_TO_NEW)) {
    for (const args of [[old], [old, '--help'], [old, '--x']]) {
      const r = await cli(args);
      assert.notEqual(r.code, 0, `${args.join(' ')}: exits non-zero`);
      assert.equal(r.stdout, '', `${args.join(' ')}: prints nothing on stdout`);
      assert.match(r.stderr, new RegExp(`^unknown command: ${old.replace(/-/g, '\\-')}$`, 'm'), `${args.join(' ')}: an unknown command`);
      assert.ok(r.stderr.includes(`renamed: use ${form}`), `${args.join(' ')}: the error names ${form}:\n${r.stderr}`);
      assert.deepEqual(r.routes, [], `${args.join(' ')}: nothing reached the host`);
    }
  }
  // `linear add` names the verb it was given
  assert.match((await cli(['linear', 'add', 'T-1'])).stderr, /renamed: use orchestra ticket add/);
  // the new spelling runs: no hint, the host is called
  const peers = await cli(['workspace', 'peers']);
  assert.equal(peers.code, 0, peers.stderr);
  assert.ok(!peers.stderr.includes('renamed:'), 'the grammar spelling prints no hint');
  assert.ok(peers.routes.includes('/peers') && !peers.routes.includes('/aliasCall'), `routes: ${peers.routes.join(',')}`);
  assert.ok(!(await cli(['workspace', 'spawn', '--help'])).stderr.includes('renamed:'));
  // `orchestra --help` and `help <old>` do not offer them
  const help = await cli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^ {2}workspace spawn /m);
  const viaHelp = await cli(['help', 'spawn']);
  assert.notEqual(viaHelp.code, 0);
  assert.match(viaHelp.stderr, /renamed: use orchestra workspace spawn/);
  // the alias table, the hint and the counter are gone: no module, no wording, no route in the BUILT bundle
  for (const gone of ['src/shared/cli-aliases.ts', 'src/main/cli-alias-host.ts']) assert.ok(!fs.existsSync(path.join(repo, gone)), `${gone} is gone`);
  const bundle = fs.readFileSync(CLI, 'utf8');
  for (const needle of ['stops working on', '/aliasCall', 'old verb names', 'CLI_ALIASES']) assert.ok(!bundle.includes(needle), `the built CLI still carries "${needle}"`);
});

// ── 3 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const GATE = path.join(repo, 'scripts', 'check-no-old-verbs-in-generated.mjs');
const gate = (root: string): { code: number; out: string } => {
  try {
    return { code: 0, out: execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', GATE, '--root', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    const x = e as { status?: number; stdout?: string; stderr?: string };
    return { code: x.status ?? -1, out: `${x.stdout ?? ''}${x.stderr ?? ''}` };
  }
};
/** A scratch root = a copy of src/ (minus tests) + the real docs/codebase-map and scripts the gate walks, plus the planted files. */
function scratch(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(home, 'gate-'));
  fs.cpSync(path.join(repo, 'src'), path.join(dir, 'src'), { recursive: true, filter: (s) => !/\.test\.tsx?$/.test(s) });
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  return dir;
}

test('3. a grep gate finds no old-name call in src, scripts, skill texts or docs/codebase-map, and can FAIL', () => {
  const real = gate(repo);
  assert.equal(real.code, 0, real.out);
  assert.match(real.out, /\b\d+ scripts \/ docs \/ skills files, 27 old verb names, none called/);
  assert.match(real.out, /\b[1-9]\d{2,} src argv sources/, 'the walk reaches the whole of src/');
  const hit = (files: Record<string, string>, re: RegExp): void => {
    const g = gate(scratch(files));
    assert.equal(g.code, 1, g.out);
    assert.match(g.out, re);
  };
  // must-FAIL: each place the criterion names, each spelling of a call
  hit({ 'scripts/rig.mjs': "execFileSync('sh', ['-c', 'orchestra send --type status hi']);\n" }, /scripts\/rig\.mjs:1: `orchestra send` → bus send/);
  hit({ 'scripts/rig.sh': 'orchestra check --run "$RUN"\n' }, /scripts\/rig\.sh:1: `orchestra check`/);
  hit({ 'scripts/rig2.mjs': "const r = await cli(ctx, W1, ['spawn', '--name', 'x']);\n" }, /scripts\/rig2\.mjs:1: argv `\['spawn', …\]` → workspace spawn/);
  hit({ 'scripts/rig3.mjs': "spawnSync(process.execPath, [CLI, 'bus-status']);\n" }, /scripts\/rig3\.mjs:1: argv `\['bus-status', …\]`/);
  hit({ 'docs/codebase-map/x.md': '# x\n\nRun `orchestra peers` to list them.\n' }, /docs\/codebase-map\/x\.md:3: `orchestra peers` → workspace peers/);
  hit({ 'src/shared/verified-fanout-refs/zz.md': 'then run `orchestra ack 3`\n' }, /src\/shared\/verified-fanout-refs\/zz\.md:1: `orchestra ack`/);
  hit({ 'src/shared/new-skill.ts': "export const t = 'run orchestra restart to reload';\n" }, /src\/shared\/new-skill\.ts:1: `orchestra restart`/);
  hit({ 'src/shared/loop.ts': "export const run = (d: { cli(a: string[]): void }) => d.cli(['ack', '3']);\n" }, /src\/shared\/loop\.ts:1: argv `\['ack', …\]` → bus ack \(a CLI call\)/);
  hit({ 'README.md': '```\norchestra spawn --name x\n```\n' }, /README\.md:2: `orchestra spawn` → workspace spawn/);
  hit({ 'docs/guide/cli.md': 'orchestra peers   # list\n' }, /docs\/guide\/cli\.md:1: `orchestra peers`/);
  hit({ 'CLAUDE.md': 'run `orchestra whoami`\n' }, /CLAUDE\.md:1: `orchestra whoami`/);
  hit({ 'GLOSSARY.md': 'see `orchestra attach`\n' }, /GLOSSARY\.md:1: `orchestra attach`/);
  hit({ '.claude/skills/verify/X.md': 'use `orchestra delete` here\n' }, /\.claude\/skills\/verify\/X\.md:1: `orchestra delete`/);
  hit({ 'src/shared/verified-fanout-files.ts': 'export const VERIFIED_FANOUT_FILES = [{ path: "references/working-with-agents.md", content: "run orchestra spawn --name x" }];\n' }, /verified-fanout-files\.ts:1: `orchestra spawn`/);
  hit({ 'scripts/rig4.mjs': "const r = await cli('accounts', 'add', '--label', 'x');\n" }, /scripts\/rig4\.mjs:1: argv `\['accounts', …\]`/);
  // not a call: the new spelling, a declared exemption, a verbatim capture (fixtures / json), another noun's verb
  const quiet = gate(scratch({
    'scripts/ok.mjs': "orch(['bus', 'send', '--type', 'status', 'x']); // orchestra bus send; orchestra workspace spawn; orchestra account list\n",
    'scripts/exempt.mjs': '// old-name-ok: the frozen v1 text\nconst legacy = "orchestra check --run r";\n',
    'scripts/fixtures/capture.md': 'Reply with: orchestra message 7d5e "<reply>"\n',
    'scripts/role-guard/cases.json': '{"command": "orchestra delete x"}\n',
    'docs/research/x.md': 'history: orchestra spawn was typed here\n',
    'docs/adr/0001-x.md': 'we replaced `orchestra check`\n',
    'scripts/git.mjs': "sh('git', ['status', '--porcelain']);\n",
    'docs/codebase-map/ok.md': 'Use `orchestra bus ack <lot>`; `orchestra browser check @e1` is a browser verb.\n',
  }));
  assert.equal(quiet.code, 0, quiet.out);
});
