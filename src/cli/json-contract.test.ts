// #933 (spec #890, ADR 0016): EVERY command takes `--json` and prints ONE JSON value. The completeness test checks a verb is registered, not that it honours --json;
// this one runs every verb that has no side effect with --json and fails when stdout is not one parseable JSON value. Needs `pnpm run build:cli` (a missing bundle FAILS).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CLI_REGISTRY, type CliArg } from '../shared/cli-registry.ts';
import { CLI_ALIASES } from '../shared/cli-aliases.ts';
import { runGrammarCommand } from './grammar-cmd.ts';

const root = path.resolve(import.meta.dirname, '../..');
const cli = path.join(root, 'dist-electron/cli.js');

/** One parseable JSON value and nothing else (a second value or a text table fails `JSON.parse`). */
function oneJsonValue(stdout: string, who: string): unknown {
  assert.ok(stdout.endsWith('\n'), `${who}: stdout must end with a newline`);
  try {
    return JSON.parse(stdout);
  } catch (e) {
    assert.fail(`${who}: stdout is not one JSON value (${(e as Error).message}) — got: ${stdout.slice(0, 160)}`);
  }
}

const placeholder = (a: CliArg): string => (a.type === 'number' ? '1' : a.type === 'boolean' ? 'true' : 'abc12345');

// ---- 1. every registry verb that is a READ (`writes: false` — the journal's own definition of « no side effect »), over every result shape a host can answer with.
const RESULT_SHAPES: unknown[] = [{ id: 'a', n: 1 }, [{ id: 'a', name: 'x' }], ['a', 'b'], 'plain text', 7, null, undefined, []];
const reads = CLI_REGISTRY.filter((e) => !e.writes && e.noun !== 'watch');

test('#933: the registry has read verbs to run (the test is not vacuous)', () => {
  assert.ok(reads.length >= 40, `only ${reads.length} read verbs found`);
});

for (const e of reads) {
  test(`#933: orchestra ${e.noun} ${e.verb} --json prints one JSON value (every result shape)`, async () => {
    const argv = [e.verb, ...e.args.filter((a) => a.required && a.positional).map(placeholder), ...e.args.filter((a) => a.required && !a.positional).flatMap((a) => [`--${a.name}`, placeholder(a)]), '--json'];
    for (const shape of RESULT_SHAPES) {
      const out = await runGrammarCommand(e.noun, argv, { post: async () => ({ ok: true, result: shape }), env: {}, now: () => 0, home: os.tmpdir() });
      assert.equal(out.exit, 0, `${e.noun} ${e.verb}: ${out.stderr}`);
      oneJsonValue(out.stdout, `orchestra ${e.noun} ${e.verb} --json`);
    }
  });
}

// ---- 2. the verbs that predate the grammar and keep their own code (CLI_ALIASES): each is classified, so a NEW alias cannot ship unclassified.
/** Read-only legacy verbs → run through the BUILT CLI against a fake host, `--json` appended. */
const LEGACY_READS: Record<string, { args: string[]; route: string; reply: Record<string, unknown> }> = {
  whoami: {
    args: ['workspace', 'whoami'],
    route: '/whoami',
    reply: { ok: true, id: 'ws-1', name: 'my agent', branch: 'feat/x', kind: 'worktree', role: 'worker', runId: 'run-1', memberOfRunId: 'run-0', parentId: 'ws-0', repoPath: '/r', baseBranch: 'master', browserProfile: null },
  },
  peers: { args: ['workspace', 'peers'], route: '/peers', reply: { ok: true, peers: [{ id: 'p1', branch: 'b', repo: '/r', status: 'idle' }] } },
  'bus-status': { args: ['bus', 'status'], route: '/busStatus', reply: { ok: true, counters: [], busAvailable: true, runExists: true, displayRunId: 'run-1' } },
};
/** Verbs with a side effect (they write, send, delete, restart, mark mail…): never run by this test. */
const SIDE_EFFECTS = new Set(['spawn', 'status', 'rename', 'set-base', 'set-repo', 'adopt-repo', 'attach', 'detach', 'delete', 'reload-skills', 'restart', 'handoff', 'send', 'check', 'ack', 'ask', 'token', 'message', 'add-repo', 'migrate-account']);
/** `*` verbs: their reads are registry verbs of the noun (section 1). `verify-landed` is a read that needs a real git repo + a branch pair: NOT covered here (#933 follow-up: it still prints text under --json). */
const COVERED_ELSEWHERE = new Set(['linear', 'accounts', 'repos']);
const NOT_COVERED = new Set(['verify-landed']);

test('#933: every old verb (CLI_ALIASES) is classified read / side-effect / covered elsewhere — a new one cannot ship unclassified', () => {
  const known = new Set([...Object.keys(LEGACY_READS), ...SIDE_EFFECTS, ...COVERED_ELSEWHERE, ...NOT_COVERED]);
  assert.deepEqual(Object.keys(CLI_ALIASES).filter((k) => !known.has(k)), [], 'classify the new verb in src/cli/json-contract.test.ts (a read must be run with --json)');
  assert.deepEqual([...known].filter((k) => !(k in CLI_ALIASES)), [], 'a classified verb is no longer an alias');
});

/** A host that answers ONE route with a fixed reply on a scratch unix socket. */
async function withFakeHost<T>(route: string, reply: Record<string, unknown>, fn: (env: NodeJS.ProcessEnv, hits: string[]) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'json933-'));
  const sock = path.join(dir, 'h.sock');
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url === route ? reply : { ok: false, error: `unexpected route ${req.url}` }));
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    // Hermetic env: no ORCHESTRA_* of the running agent leaks in; the socket is this test's own.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ORCHESTRA_')));
    return await fn({ ...env, ORCHESTRA_SOCK: sock, ORCHESTRA_WS_ID: 'ws-1', ORCHESTRA_RUN_ID: 'run-1' }, hits);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const runCli = (argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...argv], { env });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });

for (const [verb, spec] of Object.entries(LEGACY_READS)) {
  test(`#933: orchestra ${spec.args.join(' ')} --json prints one JSON value (built CLI, fake host)`, async () => {
    assert.ok(fs.existsSync(cli), 'dist-electron/cli.js missing — run `pnpm run build:cli`');
    await withFakeHost(spec.route, spec.reply, async (env, hits) => {
      const r = await runCli([...spec.args, '--json'], env);
      assert.equal(r.code, 0, `${verb}: ${r.stderr}`);
      assert.ok(hits.includes(`POST ${spec.route}`), `${verb}: the host was not asked ${spec.route} (${hits.join(', ')})`);
      oneJsonValue(r.stdout, `orchestra ${spec.args.join(' ')} --json`);
    });
  });
}

test('#933: workspace whoami --json carries id, name, branch, role, run, parent, repo, base', async () => {
  assert.ok(fs.existsSync(cli), 'dist-electron/cli.js missing — run `pnpm run build:cli`');
  const spec = LEGACY_READS.whoami;
  await withFakeHost(spec.route, spec.reply, async (env) => {
    const r = await runCli(['workspace', 'whoami', '--json'], env);
    const v = oneJsonValue(r.stdout, 'whoami --json') as Record<string, unknown>;
    assert.deepEqual({ id: v.id, name: v.name, branch: v.branch, role: v.role, run: v.run, parent: v.parent, repo: v.repo, base: v.base }, { id: 'ws-1', name: 'my agent', branch: 'feat/x', role: 'worker', run: 'run-1', parent: 'ws-0', repo: '/r', base: 'master' });
    // The text form is unchanged without --json.
    const t = await runCli(['workspace', 'whoami'], env);
    assert.match(t.stdout, /^id\s+ws-1$/m);
  });
});

test('#933 (found by this test): `log write|path|level` reach the host as their registry verbs; only `log calls` reads the journal file', async () => {
  const posted: { route: string; body: Record<string, unknown> }[] = [];
  const deps = { post: async (route: string, body: Record<string, unknown>) => (posted.push({ route, body }), { ok: true, result: null }), env: {}, now: () => 0, home: os.tmpdir() };
  const w = await runGrammarCommand('log', ['write', 'info', 'hello'], deps);
  assert.equal(w.exit, 0, w.stderr);
  assert.deepEqual(posted.map((p) => [p.route, p.body.method, p.body.args]), [['/call', 'log', ['info', 'hello']]]);
  assert.equal((await runGrammarCommand('log', ['calls', '--json'], { ...deps, home: fs.mkdtempSync(path.join(os.tmpdir(), 'json933-home-')) })).stdout, '[]\n');
});
