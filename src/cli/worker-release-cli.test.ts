// #351 — the BUILT `orchestra` against a stub host socket: the delay setting is written and read from the CLI, `bus status` prints the finished workers still waiting for a Congé.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist-electron', 'cli.js');
const needsBuild = { skip: existsSync(CLI) ? false : 'dist-electron/cli.js not built — run `pnpm run build:cli`' };
const run = promisify(execFile);

async function withHost(reply: (body: Record<string, unknown>) => unknown, fn: (cli: (args: string[]) => Promise<string>, seen: Record<string, unknown>[]) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'conge-cli-'));
  const sock = path.join(dir, 's.sock');
  const seen: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>;
      seen.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply(body)));
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ORCHESTRA_SOCK: sock, ORCHESTRA_HOME: dir, HOME: dir, ORCHESTRA_NO_AUTOSTART: '1' };
  for (const k of ['ORCHESTRA_WS_ID', 'ORCHESTRA_WS_ID_IDENTITY', 'ORCHESTRA_RUN_ID', 'ORCHESTRA_SESSION_KEY']) delete env[k];
  try {
    await fn(async (args) => (await run(process.execPath, [CLI, ...args], { encoding: 'utf8', env, cwd: dir, timeout: 20_000 })).stdout, seen);
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#351 the Congé delay is readable and writable from the CLI (settings get / set conge.delay-hours)', needsBuild, async () => {
  let hours = 24;
  await withHost(
    (b) => {
      if (b.method === 'setCongeDelayHours') hours = (b.args as number[])[0];
      return { ok: true, result: b.method === 'setCongeDelayHours' ? { ok: true, hours } : hours };
    },
    async (cli, seen) => {
      assert.match(await cli(['settings', 'get', 'conge.delay-hours']), /24/);
      await cli(['settings', 'set', 'conge.delay-hours', '0']);
      assert.deepEqual(seen.filter((b) => b.method === 'setCongeDelayHours').map((b) => b.args), [[0]]);
      assert.match(await cli(['settings', 'get', 'conge.delay-hours']), /\b0\b/);
      await assert.rejects(cli(['settings', 'set', 'conge.delay-hours', '-1']));
      assert.equal(hours, 0);
    },
  );
});

test('#351 `orchestra bus status` counts the finished workers still waiting for a Congé', needsBuild, async () => {
  await withHost(
    () => ({ ok: true, busAvailable: true, counters: [], runExists: true, frozenFlags: '{}', liveFlags: '{}', conge: { total: 3, inRun: 1 } }),
    async (cli) => assert.match(await cli(['bus', 'status', '--run', 'some-run']), /^conge: 3 finished worker\(s\) waiting for a Congé \(1 in this run\)$/m),
  );
});
