// #873 — the BUILT CLI's `orchestra slack edit <ts> "<text>"`: what it sends to the host, what it refuses before sending, what it prints.
// A stub host on a real unix socket (ORCHESTRA_SOCK); REBUILD (`pnpm run build:cli`) after touching src/cli.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = process.env.ORCHESTRA_TEST_CLI || path.join(here, '..', '..', 'dist-electron', 'cli.js');
const needsBuild = { skip: existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };
const TS = '1733740800.000100';

async function run(args: string[], reply: Record<string, unknown>): Promise<{ code: number; stdout: string; stderr: string; seen: Record<string, unknown>[] }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-slack-edit-'));
  const sock = path.join(dir, 's.sock');
  const seen: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ route: req.url, ...JSON.parse(raw || '{}') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  const env: NodeJS.ProcessEnv = { ...process.env, ORCHESTRA_SOCK: sock, ORCHESTRA_WS_ID: 'ws-edit-1' };
  delete env.ORCHESTRA_SESSION_KEY;
  try {
    return await new Promise((resolve) => {
      execFile(process.execPath, [CLI, 'slack', ...args], { encoding: 'utf8', env, timeout: 15_000 }, (err, stdout, stderr) => {
        resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr, seen });
      });
    });
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('edit <ts> "<text>": sends only {id, key, ts, text} to /slackEdit and prints "edited <ts>"', needsBuild, async () => {
  const r = await run(['edit', TS, 'Recap: fixed typo'], { ok: true });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), `edited ${TS}`);
  assert.equal(r.seen.length, 1);
  assert.equal(r.seen[0].route, '/slackEdit');
  assert.equal(r.seen[0].id, 'ws-edit-1');
  assert.equal(r.seen[0].ts, TS);
  assert.equal(r.seen[0].text, 'Recap: fixed typo');
  assert.deepEqual(Object.keys(r.seen[0]).sort(), ['id', 'key', 'route', 'text', 'ts']);
});

test('edit with --body-file: the file is the text; a body after `--` keeps a leading dash', needsBuild, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orch-slack-edit-body-'));
  try {
    const f = path.join(dir, 'b.md');
    writeFileSync(f, '**bold** fix\n');
    const a = await run(['edit', TS, '--body-file', f], { ok: true });
    assert.equal(a.code, 0, a.stderr);
    assert.equal(a.seen[0].text, '**bold** fix');
    const b = await run(['edit', TS, '--', '--dashed text'], { ok: true });
    assert.equal(b.code, 0, b.stderr);
    assert.equal(b.seen[0].text, '--dashed text');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('edit refuses before sending: no ts / a ts that is not one / no text / an unknown option', needsBuild, async () => {
  for (const args of [['edit'], ['edit', 'hello', 'world'], ['edit', TS], ['edit', TS, '--bogus', 'x']]) {
    const r = await run(args, { ok: true });
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.seen.length, 0, `nothing sent for: ${args.join(' ')}`);
    assert.match(r.stderr, /orchestra slack edit/);
  }
});

test('the host\'s refusal is printed and exits 1', needsBuild, async () => {
  const r = await run(['edit', TS, 'x'], { ok: false, error: 'this workspace did not post that message' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /orchestra slack edit: this workspace did not post that message/);
});
