// #844 (B8) criteria 2, 4 and 5 for Accès mobile: a HOST WITH NO WINDOW — the real phone server process (src/acces-mobile/index.ts, spawned like
// acces-mobile-host.ts spawns it: private 0600 socket, fd 3 = the channel to the host) with this test playing the host over `serveRpc`, answering the
// phone's `/mobile/workspaces` with the real projection and taking its `/mobile/send` as the human. The daemon role (#456) is not importable here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { serveRpc, type RpcWire } from '../shared/acces-mobile-rpc.ts';
import { projectMobileWorkspaces } from '../shared/acces-mobile.ts';
import type { Workspace } from '../shared/types.ts';

const LOGIN = 'lucas.mas@mobile.club';
const TOKEN = 'tok_' + 'a'.repeat(40);
const AUTH = { 'Tailscale-User-Login': LOGIN, Authorization: `Bearer ${TOKEN}` };
const WS = [{ id: 'w1', name: 'fix-the-thing', branch: 'fix', status: 'waiting', repoPath: '/r', accountId: 'perso', archived: false }] as unknown as Workspace[];

interface Host {
  sock: string;
  sent: { id: string; text: string }[];
  channel: RpcWire & { destroy?: () => void };
  child: ChildProcess;
  exited: Promise<number | null>;
  close: () => void;
}

async function startHost(): Promise<Host> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-sidecars-phone-'));
  fs.chmodSync(dir, 0o700);
  const sock = path.join(dir, 'am.sock');
  const tokenFile = path.join(dir, 'token');
  fs.writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 });
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(import.meta.dirname, 'index.ts')], {
    env: { PATH: process.env.PATH ?? '', ACCES_MOBILE_SOCKET: sock, ACCES_MOBILE_LOGIN: LOGIN, ACCES_MOBILE_TOKEN_FILE: tokenFile },
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  });
  const sent: Host['sent'] = [];
  const channel = child.stdio[3] as unknown as Host['channel'] & { on(e: 'error', cb: () => void): unknown };
  channel.on('error', () => {});
  serveRpc(channel, {
    call: async (route, body) => {
      if (route === '/mobile/workspaces') return { ok: true, workspaces: projectMobileWorkspaces(WS, [], [{ id: 'perso', label: 'Perso' }] as never) };
      if (route === '/mobile/send') {
        sent.push({ id: String(body.id), text: String(body.text) });
        return { ok: true };
      }
      return { ok: false, error: 'unrouted' };
    },
    stream: () => null,
  });
  let out = '';
  child.stdout!.on('data', (c) => (out += c));
  child.stderr!.on('data', () => {});
  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error(`no listening line: ${out}`)), 10_000);
    child.stdout!.on('data', () => {
      if (out.includes('listening ')) {
        clearTimeout(to);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(to);
      reject(new Error(`exited ${code}`));
    });
  });
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { sock, sent, channel, child, exited, close: () => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function req(sock: string, method: string, p: string, body?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ socketPath: sock, path: p, method, headers: { ...AUTH, ...(body ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    r.on('error', reject);
    r.end(body ? JSON.stringify(body) : undefined);
  });
}

test('criterion 2: with no app, the phone lists the workspaces and sends as the human through the host', { timeout: 30_000 }, async () => {
  const h = await startHost();
  try {
    const list = await req(h.sock, 'GET', '/api/workspaces');
    assert.equal(list.status, 200);
    const rows = JSON.parse(list.body).workspaces as { id: string }[];
    assert.deepEqual(rows.map((r) => r.id), ['w1'], 'the list is the host\'s own projection');
    const send = await req(h.sock, 'POST', '/api/send?id=w1', { text: 'Bonjour' });
    assert.equal(send.status, 200);
    assert.deepEqual(h.sent, [{ id: 'w1', text: 'Bonjour' }], 'the host took the send as the human');
  } finally {
    h.close();
  }
});

test('criterion 5 must-FAIL: the same list and send, with the host stopped, do not answer', { timeout: 30_000 }, async () => {
  const h = await startHost();
  try {
    assert.equal((await req(h.sock, 'GET', '/api/workspaces')).status, 200, 'control: answered while hosted');
    h.child.stdin!.end(); // the host going away: the pipe the server lives on closes
    h.channel.destroy?.();
    await Promise.race([h.exited, new Promise((r) => setTimeout(r, 5000))]);
    const after = await req(h.sock, 'GET', '/api/workspaces').catch(() => ({ status: 0, body: '' }));
    assert.notEqual(after.status, 200, 'no list without a host');
    const send = await req(h.sock, 'POST', '/api/send?id=w1', { text: 'Bonjour' }).catch(() => ({ status: 0, body: '' }));
    assert.notEqual(send.status, 200, 'no send without a host');
    assert.equal(h.sent.length, 0, 'nothing reached a host');
  } finally {
    h.close();
  }
});

test('criterion 4: the phone server process lives exactly as long as its host — it ends when the host\'s pipe closes, and a new host starts a new one', { timeout: 30_000 }, async () => {
  const first = await startHost();
  try {
    first.child.stdin!.end();
    assert.equal(await Promise.race([first.exited, new Promise((r) => setTimeout(() => r('still running'), 5000))]), 0, 'stopped host ⇒ no process left');
  } finally {
    first.close();
  }
  const second = await startHost(); // the daemon starting again restarts an enabled sidecar
  try {
    assert.equal((await req(second.sock, 'GET', '/api/workspaces')).status, 200);
  } finally {
    second.close();
  }
});
