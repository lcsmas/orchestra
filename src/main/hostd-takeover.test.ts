// An app restarted while the daemon still holds its half-open link (a remote machine's daemon behind SSH) takes the lock back; anybody else is still refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createAttachServer, type AttachServer } from './hostd-server.ts';
import { attachHostdClient, attachIdentity, HostdLinkError, type HostdClient } from './hostd-client.ts';
import { clientHandshake, serverHandshake } from './hostd-handshake-wiring.ts';
import { isSameClient } from '../shared/hostd-protocol.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-'));
const open: Array<{ close: () => unknown }> = [];
test.after(async () => {
  for (const o of open) await Promise.resolve(o.close()).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
});
let n = 0;
async function daemon(withHandshake: boolean): Promise<AttachServer> {
  const s = await createAttachServer({
    socketPath: path.join(tmp, `d${n++}.sock`),
    methods: new Map([['listWorkspaces', () => ['row']]]),
    hostVersion: 'd1',
    subscribe: () => () => {},
    ...(withHandshake ? { answerHello: serverHandshake('d1', 4242) } : {}),
  });
  open.push(s);
  return s;
}

/** An app whose link never closes on our side: what a daemon sees of a laptop that vanished behind SSH. */
async function ghost(s: AttachServer, hello: Record<string, unknown>): Promise<{ closed: () => boolean }> {
  const sock = net.createConnection(s.socketPath);
  let closed = false;
  sock.on('close', () => { closed = true; });
  sock.on('error', () => {});
  open.push({ close: () => sock.destroy() });
  await new Promise<void>((resolve) => {
    sock.once('data', () => resolve());
    sock.once('connect', () => sock.write(`${JSON.stringify(hello)}\n`));
  });
  return { closed: () => closed };
}

async function app(s: AttachServer, pid: number, identity: { clientId?: string; since?: number }, handshake: boolean): Promise<HostdClient | HostdLinkError> {
  const hs = handshake ? clientHandshake('d1', pid, undefined, identity) : {};
  const r = await attachHostdClient({ socketPath: s.socketPath, pid, firstAttachWindowMs: 500, ...hs }).catch((e: HostdLinkError) => e);
  if (!(r instanceof Error)) open.push(r);
  return r;
}

test('isSameClient: the identity decides when both sides have one, the pid otherwise', () => {
  const held = { pid: 10, clientId: 'a', since: 100 };
  assert.equal(isSameClient(held, { pid: 11, clientId: 'a', since: 200 }), true, 'the app restarted');
  assert.equal(isSameClient(held, { pid: 10, clientId: 'a', since: 100 }), true, 'the same process reconnecting');
  assert.equal(isSameClient(held, { pid: 10, clientId: 'a', since: 50 }), false, 'an older process never takes it back');
  assert.equal(isSameClient(held, { pid: 10, clientId: 'b', since: 200 }), false, 'another install with the same pid (another machine)');
  assert.equal(isSameClient(held, { pid: 10 }), true, 'a client with no identity: the pid rule');
  assert.equal(isSameClient({ pid: 10 }, { pid: 11, clientId: 'a', since: 1 }), false);
  assert.equal(isSameClient({ pid: 0 }, { pid: 0 }), false, 'no pid, no identity: nobody is the same');
});

for (const handshake of [true, false]) {
  const kind = handshake ? 'build handshake' : 'built-in hello';

  test(`${kind}: the restarted app (new pid) replaces its own half-open link`, async () => {
    const s = await daemon(handshake);
    const hello = handshake
      ? { hello: { build: 'd1', protocol: 1 }, pid: 100, clientId: 'laptop', since: 1000 }
      : { t: 'hello', protocol: 1, pid: 100, appVersion: 'd1', hostPid: null, clientId: 'laptop', since: 1000 };
    const old = await ghost(s, hello);
    // the built-in hello carries no identity from attachHostdClient: drive it raw
    if (!handshake) {
      const again = await ghost(s, { ...hello, pid: 200, since: 2000 });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(old.closed(), true, 'the old link was dropped');
      assert.equal(again.closed(), false);
      return;
    }
    const c = await app(s, 200, { clientId: 'laptop', since: 2000 }, true);
    assert.ok(!(c instanceof Error), c instanceof Error ? c.message : '');
    assert.deepEqual(await c.call('listWorkspaces', []), ['row']);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(old.closed(), true, 'the old link was dropped');
  });
}

test('another install is still refused, even with the same pid; the holder keeps its link', async () => {
  const s = await daemon(true);
  const first = await app(s, 300, { clientId: 'laptop', since: 1000 }, true);
  assert.ok(!(first instanceof Error));
  const other = await app(s, 300, { clientId: 'another-laptop', since: 5000 }, true);
  assert.ok(other instanceof HostdLinkError && other.reason === 'refused', String(other));
  assert.match((other as Error).message, /already attached/);
  assert.deepEqual(await first.call('listWorkspaces', []), ['row']);
});

test('the replaced app does not take the link back (no ping-pong)', async () => {
  const s = await daemon(true);
  const first = await app(s, 400, { clientId: 'laptop', since: 1000 }, true);
  assert.ok(!(first instanceof Error));
  const second = await app(s, 401, { clientId: 'laptop', since: 2000 }, true);
  assert.ok(!(second instanceof Error));
  const t0 = Date.now();
  while (first.link().state !== 'refused' && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
  assert.equal(first.link().state, 'refused', 'the older process reconnects once, is refused and stops');
  assert.deepEqual(await second.call('listWorkspaces', []), ['row']);
});

test('attachIdentity: one id per home, kept in an owner-only file, `since` = when this process started', () => {
  const home = path.join(tmp, 'home');
  const a = attachIdentity(home);
  const b = attachIdentity(home);
  assert.match(a.clientId ?? '', /^[0-9a-f-]{36}$/);
  // `since` is what tells the newer of two processes of one install: a constant would let them steal the link from each other
  assert.ok(Math.abs(a.since - (Date.now() - process.uptime() * 1000)) < 5000, `since=${a.since}`);
  assert.equal(b.clientId, a.clientId);
  assert.ok(Math.abs(b.since - a.since) < 1000 && a.since <= Date.now());
  assert.equal(fs.statSync(path.join(home, 'attach-client-id')).mode & 0o777, 0o600);
  assert.notEqual(attachIdentity(path.join(tmp, 'home-2')).clientId, a.clientId);
});
