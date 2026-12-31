import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAttachServer, type AttachServer } from './hostd-server.ts';
import { attachHostdClient, HostdLinkError, type HostdClient } from './hostd-client.ts';
import { bindDaemonBuild, clientHandshake, serverHandshake } from './hostd-handshake-wiring.ts';
import { HOSTD_PROTOCOL as MINE } from '../shared/hostd-protocol.ts';
import { HOSTD_PROTOCOL as THEIRS } from '../shared/hostd-handshake.ts';

// #457 open point from #846: the hello is the FIRST line of every (re)connect, nothing is forwarded unless the daemon's reply is ok, the daemon answers with answerHello, the build reaches the strip.
const tmp = fs.mkdtempSync(path.join(os.homedir(), '.cache', 'hs-wiring-'));
const open: Array<{ close: () => unknown }> = [];
test.after(async () => {
  for (const o of open) await Promise.resolve(o.close()).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});
let n = 0;
const daemon = async (protocol?: number, withHandshake = true): Promise<{ s: AttachServer; calls: string[] }> => {
  const calls: string[] = [];
  const s = await createAttachServer({
    socketPath: path.join(tmp, `d${n++}.sock`),
    methods: new Map([['listWorkspaces', () => (calls.push('listWorkspaces'), ['row'])]]),
    hostVersion: 'daemon-2',
    subscribe: () => () => {},
    ...(withHandshake ? { answerHello: serverHandshake('daemon-2', 4242, protocol) } : {}),
  });
  open.push(s);
  return { s, calls };
};
const until = async (f: () => boolean, ms = 3000) => {
  const t = Date.now();
  while (!f()) {
    if (Date.now() - t > ms) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('the two HOSTD_PROTOCOL constants agree (the transport\'s and #846\'s)', () => {
  assert.equal(MINE, THEIRS);
});

test('handshake ok — the app attaches, calls are forwarded, the daemon build is reported and dropped on disconnect, the daemon pid is the host pid', async () => {
  const builds: Array<string | null> = [];
  bindDaemonBuild((b) => builds.push(b));
  const { s, calls } = await daemon();
  const c: HostdClient = await attachHostdClient({ socketPath: s.socketPath, retryMinMs: 20, ...clientHandshake('app-1') });
  open.push(c);
  assert.deepEqual(await c.call('listWorkspaces', []), ['row']);
  assert.deepEqual(builds, ['daemon-2']);
  const l = c.link();
  assert.ok(l.state === 'attached' && l.hostPid === 4242);
  await s.close();
  await until(() => builds.length === 2);
  assert.equal(builds[1], null);
  assert.equal(calls.length, 1);
});

test('handshake refused (client protocol newer) — the message names the daemon to restart, no host call runs, no client stays attached', async () => {
  const { s, calls } = await daemon();
  const err = await attachHostdClient({ socketPath: s.socketPath, ...clientHandshake('app-9', process.pid, MINE + 1) }).catch((e) => e);
  assert.ok(err instanceof HostdLinkError && err.reason === 'refused', String(err));
  assert.match(err.message, /relancez le daemon/);
  assert.equal(s.clientCount(), 0);
  assert.deepEqual(calls, []);
});

test('handshake refused (client protocol older) — « relancez l’app »', async () => {
  const { s } = await daemon(MINE + 1);
  const err = await attachHostdClient({ socketPath: s.socketPath, ...clientHandshake('app-0') }).catch((e) => e);
  assert.ok(err instanceof HostdLinkError && /relancez l’app/.test(err.message), String(err));
  assert.equal(s.clientCount(), 0);
});

test('must-FAIL arm — a daemon that predates the handshake (no answerHello) is refused, never half-attached', async () => {
  const { s, calls } = await daemon(undefined, false);
  const err = await attachHostdClient({ socketPath: s.socketPath, ...clientHandshake('app-1') }).catch((e) => e);
  assert.ok(err instanceof HostdLinkError && err.reason === 'refused', String(err));
  assert.equal(s.clientCount(), 0);
  assert.deepEqual(calls, []);
});

test('a daemon restart: the app re-sends the hello on the reconnect, the new daemon judges it, calls flow again and the build is reported again', async () => {
  const builds: Array<string | null> = [];
  bindDaemonBuild((b) => builds.push(b));
  const first = await daemon();
  const c = await attachHostdClient({ socketPath: first.s.socketPath, retryMinMs: 20, retryMaxMs: 50, ...clientHandshake('app-1') });
  open.push(c);
  await first.s.close();
  await until(() => builds.includes(null));
  const calls: string[] = [];
  const again = await createAttachServer({
    socketPath: first.s.socketPath,
    methods: new Map([['listWorkspaces', () => (calls.push('x'), ['row2'])]]),
    hostVersion: 'daemon-3',
    subscribe: () => () => {},
    answerHello: serverHandshake('daemon-3', 5555),
  });
  open.push(again);
  await until(() => builds.includes('daemon-3'), 5000);
  assert.deepEqual(await c.call('listWorkspaces', []), ['row2']);
  const l = c.link();
  assert.ok(l.state === 'attached' && l.restarted && l.hostPid === 5555, JSON.stringify(l));
});

test('wired: the daemon\'s attach server answers with serverHandshake, the app attaches with clientHandshake', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  assert.match(fs.readFileSync(path.join(root, 'src/main/hostd-host.ts'), 'utf8'), /answerHello: serverHandshake\(platform\.getAppVersion\(\)\)/);
  assert.match(fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8'), /attachHostdClient\(\{ appVersion: app\.getVersion\(\), \.\.\.clientHandshake\(app\.getVersion\(\), process\.pid, undefined, attachIdentity\(orchestraHome\(\)\)\), onUnknownFrame: reverseClientSeam\(\)[,}]/);
});
