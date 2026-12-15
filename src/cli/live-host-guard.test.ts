// #934 — the BUILT CLI refuses to reach a socket that belongs to another home than its ORCHESTRA_HOME. Arm 1 (the leak): scratch home + a spy named like the LIVE host's socket →
// refused, the spy is never called. Arm 2 (must-FAIL control): the same spy named for the scratch home → the call DOES arrive, so arm 1's silence is the guard, not a dead spy.
// Own sockets only: nothing here ever touches the running host. Needs `pnpm run build:cli` (a missing bundle FAILS).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { hostSocketName } from '../shared/host-socket-name.ts';

const cli = path.resolve(import.meta.dirname, '../../dist-electron/cli.js');

async function withSpy<T>(name: (home: string) => string, fn: (o: { home: string; sock: string; hits: string[] }) => Promise<T>): Promise<T> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'g934-'));
  const sock = path.join(home, name(home));
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      hits.push(`${req.method} ${req.url} ${body}`);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: 'spy' }));
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    return await fn({ home, sock, hits });
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

const run = (argv: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stderr: string; stdout: string }> =>
  new Promise((resolve) => {
    assert.ok(fs.existsSync(cli), 'dist-electron/cli.js missing — run `pnpm run build:cli`');
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ORCHESTRA_')));
    const p = spawn(process.execPath, [cli, ...argv], { env: { ...clean, ...env } });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });

test('#934 arm 1: scratch ORCHESTRA_HOME + a socket named for the LIVE home → refused, the host is never called (grammar verb)', async () => {
  await withSpy(() => hostSocketName('/home/someone/.orchestra'), async ({ home, sock, hits }) => {
    const r = await run(['workspace', 'archive', 'abc'], { ORCHESTRA_HOME: home, ORCHESTRA_SOCK: sock });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /ORCHESTRA_SOCK/);
    assert.match(r.stderr, /another Orchestra home|not this home/i);
    assert.deepEqual(hits, [], 'the spy must not have been reached');
  });
});

test('#934 arm 1b: a legacy verb (whoami) is refused the same way — every route goes through getSocketPath', async () => {
  await withSpy(() => hostSocketName('/home/someone/.orchestra'), async ({ home, sock, hits }) => {
    const r = await run(['workspace', 'whoami'], { ORCHESTRA_HOME: home, ORCHESTRA_SOCK: sock, ORCHESTRA_WS_ID: 'ws-1' });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /ORCHESTRA_SOCK/);
    assert.deepEqual(hits, []);
  });
});

test('#934 arm 2 (must-FAIL control): the SAME spy named for the scratch home IS reached — the call arrives with no id/key (a human\'s shell)', async () => {
  const state: { home?: string } = {};
  await withSpy((home) => ((state.home = home), hostSocketName(home)), async ({ home, sock, hits }) => {
    const r = await run(['workspace', 'archive', 'abc'], { ORCHESTRA_HOME: home, ORCHESTRA_SOCK: sock });
    assert.notEqual(r.code, 0); // the spy answers {ok:false}
    assert.equal(hits.length, 1, `the control must reach the spy (stderr: ${r.stderr})`);
    assert.match(hits[0], /^POST \/call .*"method":"archiveWorkspace".*"target":"abc"/);
    assert.doesNotMatch(hits[0], /"id"|"key"/);
  });
});
